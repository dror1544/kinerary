/**
 * Strategy profiles and usage limits (docs/specs/sprint-10/x-owner-f4-strategy-profiles.md): the store.
 *
 * A profile holds a model chain per task and usage limits. It is applied to accounts one by one, or is the default for every
 * account with no assignment ("no assignment" is resolved when read; nothing is written when an account is created). An account
 * may carry limits of its own over its profile's. The relay loads all of it on its poll (`loadStrategy`), works out what applies
 * to a call (`resolveFor`), reads what was used this period from the cost ledger (`usageTotals`) and records each limit reached
 * (`recordLimitEvent`). The owner's pages read and write through the rest.
 *
 * Nothing here decides whether a call is served: that is model-limits.ts.
 */
import { randomBytes } from "node:crypto";
import type pg from "pg";
import { fallbacksFromJson, MAX_CHAIN, RUNNER_KINDS, SWITCHABLE_TASKS, type RunnerKind, type SwitchableTask, type TaskBinding } from "./model-task-settings.js";
import { PRICED_SQL } from "./owner-usage-queries.js";
import { NOT_RETIRED_SQL } from "./trip-retirement.js";

// ── Shapes ───────────────────────────────────────────────────────────────────

/** What a limit counts: one ledger service, or `all` of them. The ledger records the service, not the task. */
export const LIMIT_SERVICES = ["all", "relay.interpret", "relay.extract", "relay.vision", "relay.judge", "companion"] as const;
export type LimitService = (typeof LIMIT_SERVICES)[number];
export const LIMIT_SUBJECTS = ["user", "trip"] as const;
export type LimitSubject = (typeof LIMIT_SUBJECTS)[number];
export const LIMIT_UNITS = ["tokens", "cost"] as const;
export type LimitUnit = (typeof LIMIT_UNITS)[number];
export const LIMIT_PERIODS = ["day", "month"] as const;
export type LimitPeriod = (typeof LIMIT_PERIODS)[number];

export const MAX_PROFILES = 20;
export const MAX_LIMITS = 40;
export const MAX_LIMIT_AMOUNT = 1_000_000_000_000;
export const MAX_UNPRICED_USD_PER_MILLION = 10_000;
export const PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,39}$/;
export const PROFILE_ID = /^prof_[a-f0-9]{24}$/;

export interface LimitKey {
  service: LimitService;
  subject: LimitSubject;
  unit: LimitUnit;
  period: LimitPeriod;
}

export interface StrategyLimit extends LimitKey {
  /** Null: an account switching its profile's limit for this key off. Never null on a profile. */
  amount: number | null;
  atLimit: "stop" | "switch";
  /** For `switch`: the chain calls are served by from `amount` on. */
  switchChain?: TaskBinding;
  /** For `switch`: where calls stop. Absent: the cheaper chain has no ceiling. */
  stopAmount?: number;
}

export interface StrategyProfile {
  id: string;
  name: string;
  isDefault: boolean;
  /** N4: what a call with tokens and no known cost counts as. Null: left out of a cost limit, and reported. */
  unpricedUsdPerMillion: number | null;
  chains: Partial<Record<SwitchableTask, TaskBinding>>;
  limits: StrategyLimit[];
  changedAt?: Date;
  /** Accounts assigned to it one by one (the default's unassigned accounts are not counted here). */
  assignedAccounts?: number;
}

export type ProfileDocument = Pick<StrategyProfile, "name" | "isDefault" | "unpricedUsdPerMillion" | "chains" | "limits">;

/** Everything the relay needs, in one read. */
export interface Strategy {
  profiles: ReadonlyMap<string, StrategyProfile>;
  defaultProfileId: string | null;
  /** Account → the profile assigned to it. */
  assigned: ReadonlyMap<string, string>;
  /** Account → its own limits. */
  accountLimits: ReadonlyMap<string, readonly StrategyLimit[]>;
  /** Live trip → its owner account. */
  tripOwner: ReadonlyMap<string, string>;
}

export const NO_STRATEGY: Strategy = { profiles: new Map(), defaultProfileId: null, assigned: new Map(), accountLimits: new Map(), tripOwner: new Map() };

export const limitKeyOf = (key: LimitKey): string => `${key.service}|${key.subject}|${key.unit}|${key.period}`;

export class TooManyProfilesError extends Error { constructor() { super("too many strategy profiles"); this.name = "TooManyProfilesError"; } }
export class DuplicateProfileNameError extends Error { constructor() { super("a profile with this name exists"); this.name = "DuplicateProfileNameError"; } }
export class ProfileNotFoundError extends Error { constructor() { super("no such profile"); this.name = "ProfileNotFoundError"; } }
export class InvalidLimitsError extends Error { constructor(readonly reason: string) { super(`invalid limits: ${reason}`); this.name = "InvalidLimitsError"; } }

/**
 * The shape rules every saved set of limits meets, as one reason word or null. The database's CHECKs say the same; this exists
 * so a route can answer 400 with the reason instead of 500 from a constraint. Chains are validated by the route (`validateChain`).
 */
export function checkLimits(limits: readonly StrategyLimit[], ownerKind: "profile" | "user"): string | null {
  if (limits.length > MAX_LIMITS) return "too_many_limits";
  const seen = new Set<string>();
  for (const limit of limits) {
    if (!(LIMIT_SERVICES as readonly string[]).includes(limit.service)) return "bad_service";
    if (!(LIMIT_SUBJECTS as readonly string[]).includes(limit.subject)) return "bad_subject";
    if (!(LIMIT_UNITS as readonly string[]).includes(limit.unit)) return "bad_unit";
    if (!(LIMIT_PERIODS as readonly string[]).includes(limit.period)) return "bad_period";
    const key = limitKeyOf(limit);
    if (seen.has(key)) return "duplicate_limit";
    seen.add(key);
    // The judge and the companion never know the person (spec section 4).
    if (limit.subject === "user" && (limit.service === "relay.judge" || limit.service === "companion")) return "service_has_no_person";
    if (limit.amount === null) {
      if (ownerKind !== "user") return "bad_amount";
      if (limit.atLimit !== "stop" || limit.switchChain || limit.stopAmount !== undefined) return "bad_off_limit";
      continue;
    }
    if (!Number.isFinite(limit.amount) || limit.amount <= 0 || limit.amount > MAX_LIMIT_AMOUNT) return "bad_amount";
    if (limit.unit === "tokens" && !Number.isInteger(limit.amount)) return "bad_amount";
    if (limit.atLimit === "stop") {
      if (limit.switchChain || limit.stopAmount !== undefined) return "bad_stop_limit";
    } else if (limit.atLimit === "switch") {
      // A companion's chain changes only through a rollout (F2): the relay cannot switch it.
      if (limit.service === "companion") return "companion_cannot_switch";
      // The judge shares one clock and one breaker across every trip: a slower chain for one trip would degrade the judge for all (F4-8).
      if (limit.service === "relay.judge") return "judge_cannot_switch";
      if (!limit.switchChain) return "switch_needs_chain";
      if (1 + (limit.switchChain.fallbacks?.length ?? 0) > MAX_CHAIN) return "bad_chain";
      if (limit.stopAmount !== undefined) {
        if (!Number.isFinite(limit.stopAmount) || limit.stopAmount <= limit.amount || limit.stopAmount > MAX_LIMIT_AMOUNT) return "bad_stop_amount";
        if (limit.unit === "tokens" && !Number.isInteger(limit.stopAmount)) return "bad_stop_amount";
      }
    } else return "bad_at_limit";
  }
  return null;
}

// ── Reading ──────────────────────────────────────────────────────────────────

interface ProfileRow { id: string; name: string; is_default: boolean; unpriced_usd_per_million: string | null; changed_at: Date; assigned?: number }
interface ChainRow { profile_id: string; task: string; runner: RunnerKind; model: string; fallbacks: unknown }
interface LimitRow {
  owner_kind: "profile" | "user"; owner_id: string; service: LimitService; subject: LimitSubject; unit: LimitUnit; period: LimitPeriod;
  amount: string | null; at_limit: "stop" | "switch"; switch_runner: RunnerKind | null; switch_model: string | null; switch_fallbacks: unknown; stop_amount: string | null;
}

const LIMIT_COLUMNS = "owner_kind, owner_id, service, subject, unit, period, amount, at_limit, switch_runner, switch_model, switch_fallbacks, stop_amount";

function limitOf(row: LimitRow): StrategyLimit | null {
  if (!(LIMIT_SERVICES as readonly string[]).includes(row.service)) return null;
  const amount = row.amount === null ? null : Number(row.amount);
  if (amount !== null && !(amount > 0)) return null;
  const out: StrategyLimit = { service: row.service, subject: row.subject, unit: row.unit, period: row.period, amount, atLimit: row.at_limit };
  if (row.at_limit === "switch") {
    if (!row.switch_runner || !row.switch_model || !(RUNNER_KINDS as readonly string[]).includes(row.switch_runner)) return null;
    const fallbacks = fallbacksFromJson(row.switch_fallbacks);
    out.switchChain = { runner: row.switch_runner, model: row.switch_model, ...(fallbacks.length ? { fallbacks } : {}) };
    if (row.stop_amount !== null) out.stopAmount = Number(row.stop_amount);
  }
  return out;
}

const ORDER_LIMITS = "ORDER BY owner_kind, owner_id, service, subject, unit, period";

async function readProfiles(db: Pick<pg.Pool, "query">): Promise<Map<string, StrategyProfile>> {
  const profiles = new Map<string, StrategyProfile>();
  const rows = await db.query<ProfileRow>(
    `SELECT p.id, p.name, p.is_default, p.unpriced_usd_per_million, p.changed_at,
            (SELECT count(*)::int FROM control_plane.account_strategy a JOIN control_plane.users u ON u.id = a.user_id
              WHERE a.profile_id = p.id AND u.status <> 'deleted') AS assigned
       FROM control_plane.strategy_profiles p
      ORDER BY lower(p.name), p.id
      LIMIT ${MAX_PROFILES}`,
  );
  for (const row of rows.rows) {
    profiles.set(row.id, {
      id: row.id, name: row.name, isDefault: row.is_default,
      unpricedUsdPerMillion: row.unpriced_usd_per_million === null ? null : Number(row.unpriced_usd_per_million),
      chains: {}, limits: [], changedAt: row.changed_at, assignedAccounts: row.assigned ?? 0,
    });
  }
  if (!profiles.size) return profiles;
  const chains = await db.query<ChainRow>(
    `SELECT profile_id, task, runner, model, fallbacks FROM control_plane.strategy_profile_chains ORDER BY profile_id, task LIMIT ${MAX_PROFILES * SWITCHABLE_TASKS.length}`,
  );
  for (const row of chains.rows) {
    const profile = profiles.get(row.profile_id);
    if (!profile || !(SWITCHABLE_TASKS as readonly string[]).includes(row.task) || !(RUNNER_KINDS as readonly string[]).includes(row.runner)) continue;
    const fallbacks = fallbacksFromJson(row.fallbacks);
    profile.chains[row.task as SwitchableTask] = { runner: row.runner, model: row.model, ...(fallbacks.length ? { fallbacks } : {}) };
  }
  const limits = await db.query<LimitRow>(
    `SELECT ${LIMIT_COLUMNS} FROM control_plane.strategy_limits WHERE owner_kind = 'profile' ${ORDER_LIMITS} LIMIT ${MAX_PROFILES * MAX_LIMITS}`,
  );
  for (const row of limits.rows) {
    const limit = limitOf(row);
    if (limit) profiles.get(row.owner_id)?.limits.push(limit);
  }
  return profiles;
}

/** Every profile with its chains and limits, by name. */
export async function listProfiles(db: Pick<pg.Pool, "query">): Promise<StrategyProfile[]> {
  return [...(await readProfiles(db)).values()];
}

/** How many accounts may carry limits of their own, and how many live trips the relay maps to an owner: the poll reads them all. */
export const MAX_ACCOUNTS_WITH_LIMITS = 500;
export const MAX_STRATEGY_TRIPS = 5000;

/**
 * What the relay serves from. With no profile and no account limit it is `NO_STRATEGY` after two small reads, and the trips are
 * never looked at. A deleted account's assignment and limits and a retired trip are left out.
 */
export async function loadStrategy(db: Pick<pg.Pool, "query">): Promise<Strategy> {
  const profiles = await readProfiles(db);
  const limitRows = await db.query<LimitRow>(
    `SELECT l.owner_kind, l.owner_id, l.service, l.subject, l.unit, l.period, l.amount, l.at_limit, l.switch_runner, l.switch_model, l.switch_fallbacks, l.stop_amount
       FROM control_plane.strategy_limits l JOIN control_plane.users u ON u.id = l.user_id
      WHERE l.owner_kind = 'user' AND u.status <> 'deleted'
      ORDER BY l.owner_id, l.service, l.subject, l.unit, l.period
      LIMIT ${MAX_ACCOUNTS_WITH_LIMITS * MAX_LIMITS}`,
  );
  if (!profiles.size && !limitRows.rowCount) return NO_STRATEGY;
  const accountLimits = new Map<string, StrategyLimit[]>();
  for (const row of limitRows.rows) {
    const limit = limitOf(row);
    if (!limit) continue;
    const list = accountLimits.get(row.owner_id);
    if (list) list.push(limit); else accountLimits.set(row.owner_id, [limit]);
  }
  const assigned = new Map<string, string>();
  const assignments = await db.query<{ user_id: string; profile_id: string }>(
    `SELECT a.user_id, a.profile_id FROM control_plane.account_strategy a JOIN control_plane.users u ON u.id = a.user_id
      WHERE u.status <> 'deleted' ORDER BY a.user_id LIMIT 100000`,
  );
  for (const row of assignments.rows) if (profiles.has(row.profile_id)) assigned.set(row.user_id, row.profile_id);
  const tripOwner = new Map<string, string>();
  const owners = await db.query<{ trip_id: string; user_id: string }>(
    `SELECT DISTINCT ON (m.trip_id) m.trip_id, m.user_id
       FROM control_plane.trip_memberships m
       JOIN control_plane.trips t ON t.id = m.trip_id
       JOIN control_plane.users u ON u.id = m.user_id
      WHERE m.role = 'owner' AND m.status = 'active' AND u.status <> 'deleted' AND ${NOT_RETIRED_SQL}
      ORDER BY m.trip_id, m.created_at, m.id
      LIMIT ${MAX_STRATEGY_TRIPS}`,
  );
  for (const row of owners.rows) tripOwner.set(row.trip_id, row.user_id);
  let defaultProfileId: string | null = null;
  for (const profile of profiles.values()) if (profile.isDefault) defaultProfileId = profile.id;
  return { profiles, defaultProfileId, assigned, accountLimits, tripOwner };
}

// ── What applies to one call ─────────────────────────────────────────────────

export type ProfileSource = "assigned" | "default" | "none";

export interface AppliedLimit {
  limit: StrategyLimit & { amount: number };
  /** The person or the trip whose usage it counts. */
  subjectId: string;
  /** Where the value comes from: the account's own limit, or its profile's. */
  source: "account" | "profile";
  /** The account whose profile or own limit this is: the person, or the trip's owner. */
  accountId: string;
  profileId: string | null;
  /** The governing profile's ceiling price for calls with no known cost (N4). */
  unpricedUsdPerMillion: number | null;
}

export interface ResolvedStrategy {
  /** The profile whose chains serve the call: the person's, or with no person the trip owner's. */
  profile: StrategyProfile | null;
  profileSource: ProfileSource;
  chains: Partial<Record<SwitchableTask, TaskBinding>>;
  limits: AppliedLimit[];
}

export function profileOf(strategy: Strategy, userId: string | undefined): { profile: StrategyProfile | null; source: ProfileSource } {
  if (!userId) return { profile: null, source: "none" };
  const assigned = strategy.assigned.get(userId);
  const own = assigned ? strategy.profiles.get(assigned) : undefined;
  if (own) return { profile: own, source: "assigned" };
  const fallback = strategy.defaultProfileId ? strategy.profiles.get(strategy.defaultProfileId) : undefined;
  return fallback ? { profile: fallback, source: "default" } : { profile: null, source: "none" };
}

/** One account's limits for one subject: its profile's, with its own laid over them key by key (an own limit with no amount removes the key). */
function limitsOfAccount(strategy: Strategy, accountId: string, subject: LimitSubject, subjectId: string): AppliedLimit[] {
  const { profile } = profileOf(strategy, accountId);
  const byKey = new Map<string, AppliedLimit>();
  const ceiling = profile?.unpricedUsdPerMillion ?? null;
  for (const limit of profile?.limits ?? []) {
    if (limit.subject !== subject || limit.amount === null) continue;
    byKey.set(limitKeyOf(limit), { limit: limit as StrategyLimit & { amount: number }, subjectId, source: "profile", accountId, profileId: profile!.id, unpricedUsdPerMillion: ceiling });
  }
  for (const limit of strategy.accountLimits.get(accountId) ?? []) {
    if (limit.subject !== subject) continue;
    const key = limitKeyOf(limit);
    if (limit.amount === null) byKey.delete(key);
    else byKey.set(key, { limit: limit as StrategyLimit & { amount: number }, subjectId, source: "account", accountId, profileId: profile?.id ?? null, unpricedUsdPerMillion: ceiling });
  }
  return [...byKey.values()];
}

/**
 * What applies to a call attributed to `who`. A per-person limit and the chains come from the person's profile; a per-trip limit
 * (and, for a call with no person, the chains) from the profile of the trip's owner account. A trip with no owner has no trip limits.
 */
export function resolveFor(strategy: Strategy, who: { tripId?: string; userId?: string } | undefined): ResolvedStrategy {
  if (strategy === NO_STRATEGY || (!strategy.profiles.size && !strategy.accountLimits.size)) return { profile: null, profileSource: "none", chains: {}, limits: [] };
  const ownerId = who?.tripId ? strategy.tripOwner.get(who.tripId) : undefined;
  const chosen = profileOf(strategy, who?.userId ?? ownerId);
  const limits: AppliedLimit[] = [];
  if (who?.userId) limits.push(...limitsOfAccount(strategy, who.userId, "user", who.userId));
  if (who?.tripId && ownerId) limits.push(...limitsOfAccount(strategy, ownerId, "trip", who.tripId));
  return { profile: chosen.profile, profileSource: chosen.source, chains: chosen.profile?.chains ?? {}, limits };
}

// ── Usage this period ────────────────────────────────────────────────────────

export interface UsageBucket {
  /** Input plus output tokens, or the row's total where only a total was recorded. */
  tokens: number;
  /** Known cost in US dollars: reported, else computed from the price table. */
  costUsd: number;
  /** Tokens of calls with no known cost (N4 counts them at the profile's ceiling). */
  unpricedTokens: number;
  /** Calls with no known cost. */
  unpricedCalls: number;
  /** Calls with no token count at all: a token limit cannot count them, and neither can a ceiling price. */
  noTokenCalls: number;
}

export interface UsageTotals {
  day: ReadonlyMap<string, UsageBucket>;
  month: ReadonlyMap<string, UsageBucket>;
}

const EMPTY_BUCKET: UsageBucket = { tokens: 0, costUsd: 0, unpricedTokens: 0, unpricedCalls: 0, noTokenCalls: 0 };

/** The first instant of the UTC day or month `now` is in (F4-4). */
export function periodStart(period: LimitPeriod, now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), period === "day" ? now.getUTCDate() : 1));
}

/** `YYYY-MM-DD` of the period's first day, the form `limit_events.period_start` holds. */
export const periodStartDate = (period: LimitPeriod, now: Date): string => periodStart(period, now).toISOString().slice(0, 10);

/**
 * What one person or one trip used this UTC month and this UTC day, per ledger service. Built on the Cost page's priced rows, so a
 * limit and the page cannot disagree about a call's cost. A `deferred` companion row is not "unpriced": a later reading books it.
 */
export async function usageTotals(db: Pick<pg.Pool, "query">, subject: LimitSubject, subjectId: string, now: Date): Promise<UsageTotals> {
  const monthStart = periodStart("month", now);
  const dayStart = periodStart("day", now);
  const until = new Date(now.getTime() + 60_000);
  const res = await db.query<{ service: string; today: boolean; tokens: string; cost: string | null; unpriced_tokens: string; unpriced_calls: string; no_token_calls: string }>(
    `WITH priced AS (${PRICED_SQL}),
          counted AS (
            SELECT service, calls, cost, cost_source, occurred_at >= $6 AS today,
                   cost IS NULL AND cost_source IS DISTINCT FROM 'deferred' AS unpriced,
                   CASE WHEN input_tokens IS NOT NULL OR output_tokens IS NOT NULL THEN coalesce(input_tokens, 0) + coalesce(output_tokens, 0)
                        ELSE total_tokens END AS tok
              FROM priced)
     SELECT service, today,
            coalesce(sum(tok), 0)::text AS tokens,
            sum(cost)::text AS cost,
            coalesce(sum(tok) FILTER (WHERE unpriced), 0)::text AS unpriced_tokens,
            coalesce(sum(calls) FILTER (WHERE unpriced), 0)::text AS unpriced_calls,
            coalesce(sum(calls) FILTER (WHERE tok IS NULL AND cost IS NULL AND cost_source IS DISTINCT FROM 'deferred'), 0)::text AS no_token_calls
       FROM counted
      GROUP BY service, today`,
    [monthStart, until, subject === "trip" ? subjectId : null, subject === "user" ? subjectId : null, null, dayStart],
  );
  const day = new Map<string, UsageBucket>();
  const month = new Map<string, UsageBucket>();
  const add = (into: Map<string, UsageBucket>, service: string, more: UsageBucket) => {
    const have = into.get(service) ?? EMPTY_BUCKET;
    into.set(service, {
      tokens: have.tokens + more.tokens, costUsd: have.costUsd + more.costUsd, unpricedTokens: have.unpricedTokens + more.unpricedTokens,
      unpricedCalls: have.unpricedCalls + more.unpricedCalls, noTokenCalls: have.noTokenCalls + more.noTokenCalls,
    });
  };
  for (const row of res.rows) {
    const bucket: UsageBucket = {
      tokens: Number(row.tokens), costUsd: row.cost === null ? 0 : Number(row.cost), unpricedTokens: Number(row.unpriced_tokens),
      unpricedCalls: Number(row.unpriced_calls), noTokenCalls: Number(row.no_token_calls),
    };
    for (const service of [row.service, "all"]) {
      add(month, service, bucket);
      if (row.today) add(day, service, bucket);
    }
  }
  return { day, month };
}

export interface LimitUse {
  /** In the limit's unit. */
  used: number;
  /** Part of `used` is tokens counted at the ceiling price. */
  estimated: boolean;
  /** Calls the figure could not count: no cost and no ceiling, or no token count at all. */
  leftOutCalls: number;
}

/** How much of one limit is used, from the totals of its subject. */
export function usedOf(totals: UsageTotals, key: LimitKey, unpricedUsdPerMillion: number | null): LimitUse {
  const bucket = (key.period === "day" ? totals.day : totals.month).get(key.service) ?? EMPTY_BUCKET;
  if (key.unit === "tokens") return { used: bucket.tokens, estimated: false, leftOutCalls: bucket.noTokenCalls };
  if (unpricedUsdPerMillion === null) return { used: bucket.costUsd, estimated: false, leftOutCalls: bucket.unpricedCalls };
  const atCeiling = (bucket.unpricedTokens * unpricedUsdPerMillion) / 1_000_000;
  return { used: bucket.costUsd + atCeiling, estimated: bucket.unpricedTokens > 0, leftOutCalls: bucket.noTokenCalls };
}

// ── Writing ──────────────────────────────────────────────────────────────────

const chainJson = (binding: TaskBinding | undefined): string =>
  JSON.stringify((binding?.fallbacks ?? []).map((entry) => ({ runner: entry.runner, model: entry.model })));

async function inTransaction<T>(db: pg.Pool, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const out = await work(client);
    await client.query("COMMIT");
    return out;
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { /* ignore */ }
    throw error;
  } finally {
    client.release();
  }
}

const history = (client: pg.PoolClient, what: "profile" | "account_profile" | "account_limits", subjectId: string, document: unknown, changedBy: string) =>
  client.query(
    "INSERT INTO control_plane.strategy_history (id, what, subject_id, document, changed_by) VALUES ($1, $2, $3, $4::jsonb, $5)",
    [`sth_${randomBytes(16).toString("hex")}`, what, subjectId, document === null ? null : JSON.stringify(document), changedBy],
  );

async function writeLimits(client: pg.PoolClient, ownerKind: "profile" | "user", ownerId: string, limits: readonly StrategyLimit[], changedBy: string): Promise<void> {
  await client.query("DELETE FROM control_plane.strategy_limits WHERE owner_kind = $1 AND owner_id = $2", [ownerKind, ownerId]);
  for (const limit of limits) {
    await client.query(
      `INSERT INTO control_plane.strategy_limits
         (owner_kind, owner_id, service, subject, unit, period, amount, at_limit, switch_runner, switch_model, switch_fallbacks, stop_amount, changed_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13)`,
      [
        ownerKind, ownerId, limit.service, limit.subject, limit.unit, limit.period, limit.amount, limit.atLimit,
        limit.switchChain?.runner ?? null, limit.switchChain?.model ?? null, chainJson(limit.switchChain), limit.stopAmount ?? null, changedBy,
      ],
    );
  }
}

const documentOf = (doc: ProfileDocument) => ({
  name: doc.name, isDefault: doc.isDefault, unpricedUsdPerMillion: doc.unpricedUsdPerMillion, chains: doc.chains, limits: doc.limits,
});

/**
 * Save a whole profile: create it (`id` null) or replace it. One transaction, one history row. Making it the default takes the
 * default from whichever profile had it. Throws `InvalidLimitsError`, `TooManyProfilesError`, `DuplicateProfileNameError` or
 * `ProfileNotFoundError`; the chains are the caller's to validate.
 */
export async function saveProfile(db: pg.Pool, id: string | null, doc: ProfileDocument, changedBy: string): Promise<string> {
  const reason = !PROFILE_NAME.test(doc.name) ? "bad_name"
    : doc.unpricedUsdPerMillion !== null && !(doc.unpricedUsdPerMillion > 0 && doc.unpricedUsdPerMillion <= MAX_UNPRICED_USD_PER_MILLION) ? "bad_ceiling"
    : Object.keys(doc.chains).some((task) => !(SWITCHABLE_TASKS as readonly string[]).includes(task)) ? "bad_task"
    : checkLimits(doc.limits, "profile");
  if (reason) throw new InvalidLimitsError(reason);
  try {
    return await inTransaction(db, async (client) => {
      // One writer at a time, so two saves cannot both count 19 or both become the default.
      await client.query("LOCK TABLE control_plane.strategy_profiles IN SHARE ROW EXCLUSIVE MODE");
      let profileId = id;
      if (profileId) {
        const existing = await client.query("SELECT 1 FROM control_plane.strategy_profiles WHERE id = $1", [profileId]);
        if (!existing.rowCount) throw new ProfileNotFoundError();
      } else {
        const count = await client.query<{ count: number }>("SELECT count(*)::int AS count FROM control_plane.strategy_profiles");
        if ((count.rows[0]?.count ?? 0) >= MAX_PROFILES) throw new TooManyProfilesError();
        profileId = `prof_${randomBytes(12).toString("hex")}`;
      }
      if (doc.isDefault) await client.query("UPDATE control_plane.strategy_profiles SET is_default = false WHERE is_default AND id <> $1", [profileId]);
      await client.query(
        `INSERT INTO control_plane.strategy_profiles (id, name, is_default, unpriced_usd_per_million, changed_by)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (id) DO UPDATE
           SET name = EXCLUDED.name, is_default = EXCLUDED.is_default, unpriced_usd_per_million = EXCLUDED.unpriced_usd_per_million,
               changed_by = EXCLUDED.changed_by, changed_at = now()`,
        [profileId, doc.name, doc.isDefault, doc.unpricedUsdPerMillion, changedBy],
      );
      await client.query("DELETE FROM control_plane.strategy_profile_chains WHERE profile_id = $1", [profileId]);
      for (const task of SWITCHABLE_TASKS) {
        const binding = doc.chains[task];
        if (!binding) continue;
        await client.query(
          "INSERT INTO control_plane.strategy_profile_chains (profile_id, task, runner, model, fallbacks) VALUES ($1, $2, $3, $4, $5::jsonb)",
          [profileId, task, binding.runner, binding.model, chainJson(binding)],
        );
      }
      await writeLimits(client, "profile", profileId, doc.limits, changedBy);
      await history(client, "profile", profileId, documentOf(doc), changedBy);
      return profileId;
    });
  } catch (error) {
    if ((error as { code?: string }).code === "23505" && String((error as { constraint?: string }).constraint).includes("name")) throw new DuplicateProfileNameError();
    throw error;
  }
}

/** Delete a profile. Refused (`in_use`) while any account is assigned to it. */
export async function deleteProfile(db: pg.Pool, id: string, changedBy: string): Promise<"deleted" | "not_found" | "in_use"> {
  return inTransaction(db, async (client) => {
    await client.query("LOCK TABLE control_plane.strategy_profiles IN SHARE ROW EXCLUSIVE MODE");
    // A deleted account no longer holds a profile in place: its assignment goes first (its row only goes with a hard delete).
    await client.query(
      "DELETE FROM control_plane.account_strategy a USING control_plane.users u WHERE u.id = a.user_id AND u.status = 'deleted' AND a.profile_id = $1", [id],
    );
    const used = await client.query("SELECT 1 FROM control_plane.account_strategy WHERE profile_id = $1 LIMIT 1", [id]);
    if (used.rowCount) return "in_use";
    const removed = await client.query("DELETE FROM control_plane.strategy_profiles WHERE id = $1", [id]);
    if (!removed.rowCount) return "not_found";
    await history(client, "profile", id, null, changedBy);
    return "deleted";
  });
}

/**
 * Assign a profile to an account, or with `null` return it to the default. False: nothing changed (already so). An unknown account
 * or profile fails on its foreign key: the caller checks both first.
 */
export async function setAccountProfile(db: pg.Pool, userId: string, profileId: string | null, changedBy: string): Promise<boolean> {
  return inTransaction(db, async (client) => {
    if (profileId === null) {
      const removed = await client.query("DELETE FROM control_plane.account_strategy WHERE user_id = $1", [userId]);
      if (!removed.rowCount) return false;
    } else {
      const same = await client.query("SELECT 1 FROM control_plane.account_strategy WHERE user_id = $1 AND profile_id = $2", [userId, profileId]);
      if (same.rowCount) return false;
      await client.query(
        `INSERT INTO control_plane.account_strategy (user_id, profile_id, changed_by) VALUES ($1, $2, $3)
         ON CONFLICT (user_id) DO UPDATE SET profile_id = EXCLUDED.profile_id, changed_by = EXCLUDED.changed_by, changed_at = now()`,
        [userId, profileId, changedBy],
      );
    }
    await history(client, "account_profile", userId, profileId === null ? null : { profileId }, changedBy);
    return true;
  });
}

/** Replace an account's own limits (an empty list removes them all). Throws `InvalidLimitsError`. */
export async function setAccountLimits(db: pg.Pool, userId: string, limits: readonly StrategyLimit[], changedBy: string): Promise<void> {
  const reason = checkLimits(limits, "user");
  if (reason) throw new InvalidLimitsError(reason);
  await inTransaction(db, async (client) => {
    await writeLimits(client, "user", userId, limits, changedBy);
    await history(client, "account_limits", userId, { limits }, changedBy);
  });
}

/** One account's assignment and own limits, as stored (the pages show them even for an account the relay no longer serves). */
export async function accountStrategy(db: Pick<pg.Pool, "query">, userId: string): Promise<{ profileId: string | null; limits: StrategyLimit[] }> {
  const assigned = await db.query<{ profile_id: string }>("SELECT profile_id FROM control_plane.account_strategy WHERE user_id = $1", [userId]);
  const rows = await db.query<LimitRow>(
    `SELECT ${LIMIT_COLUMNS} FROM control_plane.strategy_limits WHERE owner_kind = 'user' AND owner_id = $1 ${ORDER_LIMITS} LIMIT ${MAX_LIMITS}`,
    [userId],
  );
  return { profileId: assigned.rows[0]?.profile_id ?? null, limits: rows.rows.map(limitOf).filter((limit): limit is StrategyLimit => limit !== null) };
}

// ── Limits reached ───────────────────────────────────────────────────────────

export type LimitAction = "stop" | "switch" | "unenforced";

export interface LimitEvent {
  id: string;
  periodStart: string;
  subject: LimitSubject;
  subjectId: string;
  service: string;
  unit: LimitUnit;
  period: LimitPeriod;
  action: LimitAction;
  amount: number;
  used: number;
  estimated: boolean;
  userId: string | null;
  tripId: string | null;
  profileId: string | null;
  callsRefused: number;
  firstAt: Date;
  lastAt: Date;
  toldAt: Date | null;
}

/**
 * Record that a limit was met by a call: one row per limit and period, however many calls meet it. A later `stop` overwrites an
 * earlier `switch` on the same row; `refused` counts a call that was not made. Returns the row's id and whether the person was
 * already told.
 */
export async function recordLimitEvent(
  db: Pick<pg.Pool, "query">,
  input: {
    key: LimitKey; subjectId: string; now: Date; action: LimitAction; amount: number; used: number; estimated: boolean;
    userId?: string | null; tripId?: string | null; profileId?: string | null; refused: boolean;
  },
): Promise<{ id: string; told: boolean }> {
  const res = await db.query<{ id: string; told_at: Date | null }>(
    `INSERT INTO control_plane.limit_events
       (id, period_start, subject, subject_id, service, unit, period, action, amount, used, estimated, user_id, trip_id, profile_id, calls_refused)
     VALUES ($1, $2::date, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
     ON CONFLICT ON CONSTRAINT limit_events_once_per_period DO UPDATE
       SET action = CASE WHEN EXCLUDED.action = 'stop' OR limit_events.action = 'stop' THEN 'stop'
                         WHEN EXCLUDED.action = 'switch' OR limit_events.action = 'switch' THEN 'switch' ELSE 'unenforced' END,
           amount = EXCLUDED.amount,
           used = GREATEST(limit_events.used, EXCLUDED.used),
           estimated = limit_events.estimated OR EXCLUDED.estimated,
           calls_refused = limit_events.calls_refused + EXCLUDED.calls_refused,
           last_at = now()
     RETURNING id, told_at`,
    [
      `lev_${randomBytes(12).toString("hex")}`, periodStartDate(input.key.period, input.now), input.key.subject, input.subjectId, input.key.service,
      input.key.unit, input.key.period, input.action, input.amount, input.used, input.estimated,
      input.userId ?? null, input.tripId ?? null, input.profileId ?? null, input.refused ? 1 : 0,
    ],
  );
  const row = res.rows[0]!;
  return { id: row.id, told: row.told_at !== null };
}

/** Take the one notice of a limit event. True for exactly one caller, ever: that caller tells the person. */
export async function claimLimitNotice(db: Pick<pg.Pool, "query">, eventId: string): Promise<boolean> {
  const res = await db.query("UPDATE control_plane.limit_events SET told_at = now() WHERE id = $1 AND told_at IS NULL", [eventId]);
  return (res.rowCount ?? 0) > 0;
}

/** The limit events of one event id: its period, for choosing the day or the month wording. */
export async function limitEventPeriod(db: Pick<pg.Pool, "query">, eventId: string): Promise<LimitPeriod | null> {
  const res = await db.query<{ period: LimitPeriod }>("SELECT period FROM control_plane.limit_events WHERE id = $1", [eventId]);
  return res.rows[0]?.period ?? null;
}

interface EventRow {
  id: string; period_start: string; subject: LimitSubject; subject_id: string; service: string; unit: LimitUnit; period: LimitPeriod; action: LimitAction;
  amount: string; used: string; estimated: boolean; user_id: string | null; trip_id: string | null; profile_id: string | null; calls_refused: number;
  first_at: Date; last_at: Date; told_at: Date | null;
}

/** The latest limit events: all of them, or those of one account (it was the person, or the subject) or one trip. */
export async function listLimitEvents(db: Pick<pg.Pool, "query">, filter: { userId?: string; tripId?: string; limit?: number } = {}): Promise<LimitEvent[]> {
  const limit = Math.min(Math.max(1, Math.trunc(filter.limit ?? 100)), 500);
  const res = await db.query<EventRow>(
    `SELECT id, to_char(period_start, 'YYYY-MM-DD') AS period_start, subject, subject_id, service, unit, period, action, amount, used, estimated,
            user_id, trip_id, profile_id, calls_refused, first_at, last_at, told_at
       FROM control_plane.limit_events
      WHERE ($1::text IS NULL OR user_id = $1 OR (subject = 'user' AND subject_id = $1))
        AND ($2::text IS NULL OR trip_id = $2 OR (subject = 'trip' AND subject_id = $2))
      ORDER BY last_at DESC, id
      LIMIT $3`,
    [filter.userId ?? null, filter.tripId ?? null, limit],
  );
  return res.rows.map((row) => ({
    id: row.id, periodStart: row.period_start, subject: row.subject, subjectId: row.subject_id, service: row.service, unit: row.unit, period: row.period,
    action: row.action, amount: Number(row.amount), used: Number(row.used), estimated: row.estimated, userId: row.user_id, tripId: row.trip_id,
    profileId: row.profile_id, callsRefused: row.calls_refused, firstAt: row.first_at, lastAt: row.last_at, toldAt: row.told_at,
  }));
}

// ── Is any of this being enforced ────────────────────────────────────────────

/** How old the relay's word may be before the pages read it as "off". */
export const ENFORCEMENT_STALE_MS = 2 * 60_000;
const REASON_WORD = /^[a-z][a-z0-9_]{0,47}$/;

/** The relay's own word, written at each poll: is the switch on, is the ledger on, and the last reason a limit could not be checked. */
export async function writeEnforcementState(
  db: Pick<pg.Pool, "query">, process: string, state: { enabled: boolean; ledgerOn: boolean; error?: string | null },
): Promise<void> {
  const error = state.error && REASON_WORD.test(state.error) ? state.error : state.error ? "unknown" : null;
  await db.query(
    `INSERT INTO control_plane.limit_enforcement_state (process, checked_at, enabled, ledger_on, last_error, last_error_at)
     VALUES ($1, now(), $2, $3, $4, CASE WHEN $4::text IS NULL THEN NULL ELSE now() END)
     ON CONFLICT (process) DO UPDATE
       SET checked_at = now(), enabled = EXCLUDED.enabled, ledger_on = EXCLUDED.ledger_on,
           last_error = coalesce(EXCLUDED.last_error, limit_enforcement_state.last_error),
           last_error_at = coalesce(EXCLUDED.last_error_at, limit_enforcement_state.last_error_at)`,
    [process, state.enabled, state.ledgerOn, error],
  );
}

export type Enforcement =
  | { state: "on" }
  | { state: "off"; reason: "switch_off" | "no_report" }
  | { state: "not_enforced"; reason: string };

/** What the pages say about enforcement: on, off, or switched on and not working (the ledger is off, or a read failed lately). */
export async function readEnforcement(db: Pick<pg.Pool, "query">, now: Date): Promise<Enforcement> {
  const res = await db.query<{ checked_at: Date; enabled: boolean; ledger_on: boolean; last_error: string | null; last_error_at: Date | null }>(
    "SELECT checked_at, enabled, ledger_on, last_error, last_error_at FROM control_plane.limit_enforcement_state WHERE process = 'relay'",
  );
  const row = res.rows[0];
  if (!row || now.getTime() - row.checked_at.getTime() > ENFORCEMENT_STALE_MS) return { state: "off", reason: "no_report" };
  if (!row.enabled) return { state: "off", reason: "switch_off" };
  if (!row.ledger_on) return { state: "not_enforced", reason: "ledger_off" };
  if (row.last_error && row.last_error_at && now.getTime() - row.last_error_at.getTime() <= ENFORCEMENT_STALE_MS) return { state: "not_enforced", reason: row.last_error };
  return { state: "on" };
}
