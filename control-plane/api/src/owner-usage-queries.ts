/**
 * What the owner dashboard reads from the usage ledger (slice S2): calls, tokens and cost, grouped by trip, service, user, model or
 * day, over a date range, optionally inside one trip or one user. Counts, ids, closed words and decimal strings only: the ledger
 * itself holds nothing else (usage-ledger.ts), and the only free text joined in is a trip's slug and an account's display name, as
 * owner-queries.ts already serves them.
 *
 * A ROW'S COST COMES FROM ONE OF THREE PLACES, in this order (a cost is only ever what the provider's own report says, or
 * a plain figure from a price table the owner keeps):
 *   1. `reported` / `estimated`: `reported_cost_usd`: what the provider said the call cost (OpenRouter's `usage.cost`), or an estimate (a
 *      companion Hermes's own, or the Claude CLI's `total_cost_usd`, which is what the call would cost at API prices). It is STORED when the call is recorded, so a price entered or changed
 *      later never rewrites it.
 *   2. `computed`: where nothing was reported, the call is priced at the latest `model_prices` row for its provider and model whose
 *      `effective_from` is at or before the call's own time (a price change does not rewrite history), but only when the call has both
 *      input and output token counts. The price table is the FALLBACK, for providers that report no cost.
 *   3. unknown: neither. A companion row marked `deferred` is unknown by design and is never priced from the table: its cost is booked
 *      with the next reading (companion_usage.py), and pricing it here as well would count those calls twice. Its cost is NULL, never 0.
 * NULL is never summed as 0: a group's cost is the sum of the calls that HAVE a cost, `unpricedCalls` says how many it leaves out (the
 * UNKNOWN calls), and a group with no costed call at all has `costUsd: null`. The page shows that as "unknown", never "$0.00". Each
 * group also says how many of its costed calls were reported, estimated or computed, so a total is never read as more certain than it is.
 *
 * A ROW IS `calls` CALLS. A relay call is one row of one call; a companion's row (the worker's sweep of its Hermes session counters)
 * stands for every call made since the last sweep, so every count below is `sum(calls)`, never `count(*)`: a companion's turns are
 * not understated, and the slices still add up (AC-4).
 *
 * ONE ROW SET, FIVE SLICES. Every slice reads the same filtered, priced rows, so the grand total (calls, tokens, cost, unpriced) is
 * the same whichever slice the owner picks (AC-4), and `totals` is computed over ALL rows of the range, not just the page of groups
 * returned. A NULL trip, user or model is its own group (key null), the "unattributed" calls, never dropped.
 */
import type pg from "pg";
import { OWNER_LIST_DEFAULT_LIMIT, OWNER_LIST_MAX_LIMIT } from "./owner-queries.js";

export const USAGE_GROUPS = ["trip", "service", "user", "model", "day"] as const;
export type UsageGroup = (typeof USAGE_GROUPS)[number];

/** A request's range cannot exceed this many days, so one query stays bounded. */
export const USAGE_MAX_RANGE_DAYS = 400;
export const USAGE_DEFAULT_RANGE_DAYS = 30;

const DAY_MS = 86_400_000;
const TRIP_ID = /^trip_[A-Za-z0-9]{8,64}$/;
const USER_ID = /^user_[A-Za-z0-9]{8,64}$/;
const SERVICE = /^[a-z][a-z0-9_.]{0,47}$/;

export interface UsageQuery {
  by: UsageGroup;
  /** Inclusive start, UTC midnight. */
  from: Date;
  /** Exclusive end, UTC midnight (the day after the `to` the caller named). */
  until: Date;
  tripId: string | null;
  userId: string | null;
  service: string | null;
  limit: number;
}

export type UsageQueryError = "INVALID_GROUP" | "INVALID_DATE" | "INVALID_RANGE" | "INVALID_FILTER" | "INVALID_LIMIT";

/** A strict YYYY-MM-DD that is a real calendar day (2026-02-30 is refused, not rolled over). */
function parseDay(value: unknown): Date | null {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value ? null : date;
}

export function parseUsageQuery(raw: Record<string, unknown>, now: Date): { ok: true; query: UsageQuery } | { ok: false; error: UsageQueryError } {
  const by = raw.by === undefined ? "service" : raw.by;
  if (typeof by !== "string" || !(USAGE_GROUPS as readonly string[]).includes(by)) return { ok: false, error: "INVALID_GROUP" };
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const lastDay = raw.to === undefined ? today : parseDay(raw.to);
  const firstDay = raw.from === undefined ? (lastDay ? new Date(lastDay.getTime() - (USAGE_DEFAULT_RANGE_DAYS - 1) * DAY_MS) : null) : parseDay(raw.from);
  if (!lastDay || !firstDay) return { ok: false, error: "INVALID_DATE" };
  const until = new Date(lastDay.getTime() + DAY_MS);
  if (firstDay >= until || (until.getTime() - firstDay.getTime()) / DAY_MS > USAGE_MAX_RANGE_DAYS) return { ok: false, error: "INVALID_RANGE" };
  const filter = (value: unknown, re: RegExp): string | null | undefined =>
    value === undefined ? null : typeof value === "string" && re.test(value) ? value : undefined;
  const tripId = filter(raw.trip, TRIP_ID);
  const userId = filter(raw.user, USER_ID);
  const service = filter(raw.service, SERVICE);
  if (tripId === undefined || userId === undefined || service === undefined) return { ok: false, error: "INVALID_FILTER" };
  let limit = OWNER_LIST_DEFAULT_LIMIT;
  if (raw.limit !== undefined) {
    if (typeof raw.limit !== "string" || !/^[0-9]{1,4}$/.test(raw.limit) || Number(raw.limit) < 1) return { ok: false, error: "INVALID_LIMIT" };
    limit = Math.min(Number(raw.limit), OWNER_LIST_MAX_LIMIT);
  }
  return { ok: true, query: { by: by as UsageGroup, from: firstDay, until, tripId, userId, service, limit } };
}

/**
 * The ledger's rows in range, each with its cost and where the cost came from (`cost_kind`: reported, estimated, computed, or NULL for
 * unknown). A reported cost wins; the price at the call's own time is looked at only for a call that reported none.
 */
export const PRICED_SQL = `
  SELECT r.*,
         coalesce(r.reported_cost_usd, r.computed_cost) AS cost,
         CASE WHEN r.reported_cost_usd IS NOT NULL THEN coalesce(r.cost_source, 'reported')
              WHEN r.computed_cost IS NOT NULL THEN 'computed' END AS cost_kind
    FROM (
      SELECT e.*,
             p.input_usd_per_million AS in_price,
             CASE WHEN p.provider IS NOT NULL AND e.input_tokens IS NOT NULL AND e.output_tokens IS NOT NULL
                       AND e.cost_source IS DISTINCT FROM 'deferred'
                  THEN (e.input_tokens * p.input_usd_per_million + e.output_tokens * p.output_usd_per_million) / 1000000 END AS computed_cost
        FROM control_plane.model_usage_events e
        LEFT JOIN LATERAL (
          SELECT mp.provider, mp.input_usd_per_million, mp.output_usd_per_million
            FROM control_plane.model_prices mp
           WHERE mp.provider = e.provider AND mp.model = e.model AND mp.effective_from <= e.occurred_at
           ORDER BY mp.effective_from DESC LIMIT 1
        ) p ON true
       WHERE e.occurred_at >= $1 AND e.occurred_at < $2
         AND ($3::text IS NULL OR e.trip_id = $3) AND ($4::text IS NULL OR e.user_id = $4) AND ($5::text IS NULL OR e.service = $5)
    ) r`;

/** A fixed expression per slice: the request chooses a name from a closed list, never a column. */
const GROUP_KEY_SQL: Readonly<Record<UsageGroup, string>> = {
  trip: "trip_id",
  service: "service",
  user: "user_id",
  model: "CASE WHEN model IS NULL THEN NULL ELSE coalesce(provider, '') || '/' || model END",
  day: "to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD')",
};

const MEASURES_SQL = `
  coalesce(sum(calls), 0)::bigint AS calls,
  coalesce(sum(calls) FILTER (WHERE outcome = 'ok'), 0)::bigint AS ok_calls,
  coalesce(sum(calls) FILTER (WHERE used_fallback), 0)::bigint AS fallback_calls,
  coalesce(sum(input_tokens), 0)::text AS input_tokens,
  coalesce(sum(output_tokens), 0)::text AS output_tokens,
  coalesce(sum(total_tokens), 0)::text AS total_tokens,
  coalesce(sum(calls) FILTER (WHERE input_tokens IS NULL AND output_tokens IS NULL AND total_tokens IS NULL), 0)::bigint AS no_token_calls,
  sum(cost)::text AS cost_usd,
  coalesce(sum(calls) FILTER (WHERE cost_kind = 'reported'), 0)::bigint AS reported_calls,
  coalesce(sum(calls) FILTER (WHERE cost_kind = 'estimated'), 0)::bigint AS estimated_calls,
  coalesce(sum(calls) FILTER (WHERE cost_kind = 'computed'), 0)::bigint AS computed_calls,
  coalesce(sum(calls) FILTER (WHERE cost IS NULL), 0)::bigint AS unpriced_calls`;

export interface UsageMeasures {
  calls: number;
  okCalls: number;
  fallbackCalls: number;
  inputTokens: number;
  outputTokens: number;
  /** Totals reported by providers that give only a total (a subscription CLI); not added to the two above. */
  totalTokens: number;
  /** Calls that reported no token count at all. */
  noTokenCalls: number;
  /** Dollars as an exact decimal string, summed over the calls that HAVE a cost only; null when none of the calls has one. */
  costUsd: string | null;
  /** Where `costUsd` comes from: `reported` (the providers said so), `estimated` (an estimate, not a billed figure), `computed` (the price table), `mixed` (more than one), or null with no cost at all. */
  costSource: CostSourceLabel | null;
  /** Calls whose cost the provider reported / a companion estimated / the price table computed. With `unpricedCalls` they add up to `calls`. */
  reportedCalls: number;
  estimatedCalls: number;
  computedCalls: number;
  /** The UNKNOWN calls, left out of `costUsd`: the provider reported no cost, and there is no price for their model at their time or no token counts. */
  unpricedCalls: number;
}

export type CostSourceLabel = "reported" | "estimated" | "computed" | "mixed";

/** One word for a group's cost: the single source of every costed call, `mixed` for more than one, null when none is costed. */
export function costSourceLabel(reported: number, estimated: number, computed: number): CostSourceLabel | null {
  const present = [reported > 0 ? "reported" : null, estimated > 0 ? "estimated" : null, computed > 0 ? "computed" : null].filter((x): x is Exclude<CostSourceLabel, "mixed"> => x !== null);
  return present.length === 0 ? null : present.length === 1 ? present[0]! : "mixed";
}

export interface UsageRow extends UsageMeasures {
  /** The trip id, user id, service, `provider/model` or day; null for calls with no trip, user or model (shown "unattributed"). */
  key: string | null;
  /** A trip's slug or an account's display name, when the key has one. */
  label: string | null;
}

export interface UsageReport {
  by: UsageGroup;
  range: { from: string; to: string };
  filters: { trip: string | null; user: string | null; service: string | null };
  totals: UsageMeasures;
  rows: UsageRow[];
  /** More groups than `limit`: the rows are the first `limit` by cost; `totals` still covers every group. */
  truncated: boolean;
  /** Provider/model pairs with calls in range that have no cost at all (nothing reported, no price row), so the owner knows what to price. */
  unpricedModels: { provider: string | null; model: string | null; calls: number }[];
  /** Earliest call in the whole ledger: when recording began, or null while nothing has been recorded. */
  firstRecordedAt: string | null;
}

// Counts of calls come back from Postgres as bigint, which the driver hands over as a string: they are summed over `calls`, which a
// companion row sets to many, so an int cast would fail the whole page (and a JS number stays exact to 2^53).
type MeasureRow = {
  calls: string | number; ok_calls: string | number; fallback_calls: string | number; input_tokens: string; output_tokens: string; total_tokens: string;
  no_token_calls: string | number; cost_usd: string | null; reported_calls: string | number; estimated_calls: string | number;
  computed_calls: string | number; unpriced_calls: string | number;
};

function measures(r: MeasureRow): UsageMeasures {
  return {
    calls: Number(r.calls), okCalls: Number(r.ok_calls), fallbackCalls: Number(r.fallback_calls),
    inputTokens: Number(r.input_tokens), outputTokens: Number(r.output_tokens), totalTokens: Number(r.total_tokens),
    noTokenCalls: Number(r.no_token_calls), costUsd: r.cost_usd,
    costSource: costSourceLabel(Number(r.reported_calls), Number(r.estimated_calls), Number(r.computed_calls)),
    reportedCalls: Number(r.reported_calls), estimatedCalls: Number(r.estimated_calls), computedCalls: Number(r.computed_calls),
    unpricedCalls: Number(r.unpriced_calls),
  };
}

export async function usageReport(db: pg.Pool, q: UsageQuery): Promise<UsageReport> {
  const params = [q.from, q.until, q.tripId, q.userId, q.service];
  const totals = await db.query<MeasureRow>(`WITH priced AS (${PRICED_SQL}) SELECT ${MEASURES_SQL} FROM priced`, params);
  const groups = await db.query<MeasureRow & { key: string | null; label: string | null }>(
    `WITH priced AS (${PRICED_SQL}),
          grouped AS (SELECT ${GROUP_KEY_SQL[q.by]} AS key, ${MEASURES_SQL} FROM priced GROUP BY 1)
     SELECT g.*,
            CASE WHEN $6 = 'trip' THEN (SELECT t.slug FROM control_plane.trips t WHERE t.id = g.key)
                 WHEN $6 = 'user' THEN (SELECT u.display_name FROM control_plane.users u WHERE u.id = g.key) END AS label
       FROM grouped g
      ORDER BY ${q.by === "day" ? "g.key ASC" : "g.cost_usd::numeric DESC NULLS LAST, g.calls DESC, g.key"}
      LIMIT $7`,
    [...params, q.by, q.limit + 1],
  );
  const unpriced = await db.query<{ provider: string | null; model: string | null; calls: string }>(
    `WITH priced AS (${PRICED_SQL})
     SELECT provider, model, sum(calls)::bigint AS calls FROM priced WHERE in_price IS NULL AND cost IS NULL
      GROUP BY provider, model ORDER BY calls DESC, provider, model LIMIT 50`,
    params,
  );
  const first = await db.query<{ first: Date | null }>("SELECT min(occurred_at) AS first FROM control_plane.model_usage_events");
  const lastDay = new Date(q.until.getTime() - DAY_MS);
  return {
    by: q.by,
    range: { from: q.from.toISOString().slice(0, 10), to: lastDay.toISOString().slice(0, 10) },
    filters: { trip: q.tripId, user: q.userId, service: q.service },
    totals: measures(totals.rows[0]!),
    rows: groups.rows.slice(0, q.limit).map((r) => ({ key: r.key, label: r.label, ...measures(r) })),
    truncated: groups.rows.length > q.limit,
    unpricedModels: unpriced.rows.map((r) => ({ provider: r.provider, model: r.model, calls: Number(r.calls) })),
    firstRecordedAt: first.rows[0]?.first ? first.rows[0].first.toISOString() : null,
  };
}

// ── Coverage (owner dashboard F1, docs/specs/sprint-10/x-owner-f1-ledger-coverage.md) ──────────────────────────────────────────

/** Why the usage sweep could not read a companion: the host's own closed words, less `ok`. */
export const COMPANION_NOT_READ_REASONS = ["absent", "refused", "unsupported", "unreadable"] as const;
export type CompanionNotReadReason = (typeof COMPANION_NOT_READ_REASONS)[number];

/** The companions' counters are swept every few minutes: an answer older than this means the sweep is not running or cannot ask. */
export const COMPANION_CHECK_STALE_MS = 30 * 60_000;

/** What is recorded and how. Fixed: it describes the code, not the data. */
export const USAGE_SOURCES = [
  { id: "relay", label: "Relay tasks and plan review", how: "Recorded as each call ends, with the tokens and the cost the provider reported." },
  { id: "companion", label: "Companions", how: "Read from each companion every few minutes: the calls, tokens and cost since the last reading." },
  { id: "interview", label: "Interview service", how: "Reported by the service with tokens and no cost figure; priced from the price table." },
  { id: "one_shot", label: "Hermes one-shot calls (document fallback, web searches)", how: "Recorded as calls. Tokens and the model are recorded only where HERMES_ONESHOT_USAGE is switched on; the model is the one the profile is set to, so a call answered by a fallback inside Hermes is booked under the first model's name." },
] as const;

export interface UsageCoverage {
  range: { from: string; to: string };
  filters: { trip: string | null; user: string | null };
  /** The calls of the range with no cost, by why. The three add up to `total`, which is the usage report's `unpricedCalls`. */
  noCost: { total: number; noPrice: number; deferred: number; noTokens: number };
  companions: {
    /** When the sweep last had an answer about ANY companion (never narrowed by the trip filter); null when it never has. */
    lastCheckedAt: string | null;
    stale: boolean;
    /** With a trip filter: whether the sweep knows a companion for that trip at all. Without one: true. */
    known: boolean;
    read: number;
    /** One per trip. The Hermes profile's own name is never served: it is an internal identifier. */
    notRead: { tripId: string; slug: string | null; reason: CompanionNotReadReason; since: string; checkedAt: string }[];
    /** Not-read profiles that belong to no single live trip: counted, not named. */
    notReadUnassigned: number;
  };
  sources: { id: string; label: string; how: string }[];
}

export async function usageCoverage(db: pg.Pool, q: Pick<UsageQuery, "from" | "until" | "tripId" | "userId">, now: Date): Promise<UsageCoverage> {
  const split = await db.query<{ total: string; deferred: string; no_tokens: string; no_price: string }>(
    `WITH priced AS (${PRICED_SQL})
     SELECT coalesce(sum(calls), 0)::bigint AS total,
            coalesce(sum(calls) FILTER (WHERE cost_source = 'deferred'), 0)::bigint AS deferred,
            coalesce(sum(calls) FILTER (WHERE cost_source IS DISTINCT FROM 'deferred' AND (input_tokens IS NULL OR output_tokens IS NULL)), 0)::bigint AS no_tokens,
            coalesce(sum(calls) FILTER (WHERE cost_source IS DISTINCT FROM 'deferred' AND input_tokens IS NOT NULL AND output_tokens IS NOT NULL), 0)::bigint AS no_price
       FROM priced WHERE cost IS NULL`,
    // The page's own filters, so the split is over exactly the calls its totals are over.
    [q.from, q.until, q.tripId, q.userId, null],
  );
  const reads = await db.query<{ trip_id: string | null; slug: string | null; status: string; checked_at: Date; changed_at: Date }>(
    `SELECT r.trip_id, t.slug, r.status, r.checked_at, r.changed_at
       FROM control_plane.companion_usage_reads r
       LEFT JOIN control_plane.trips t ON t.id = r.trip_id
      WHERE $1::text IS NULL OR r.trip_id = $1
      ORDER BY r.changed_at, r.trip_id`,
    [q.tripId],
  );
  // Whether the sweep is alive is a fact about the sweep, not about one trip: a trip with no companion must not read as
  // "nothing has ever been checked".
  const last = await db.query<{ last: Date | null }>("SELECT max(checked_at) AS last FROM control_plane.companion_usage_reads");
  const lastChecked = last.rows[0]?.last ?? null;
  const notRead = reads.rows.filter((row) => (COMPANION_NOT_READ_REASONS as readonly string[]).includes(row.status));
  const row = split.rows[0]!;
  return {
    range: { from: q.from.toISOString().slice(0, 10), to: new Date(q.until.getTime() - DAY_MS).toISOString().slice(0, 10) },
    filters: { trip: q.tripId, user: q.userId },
    noCost: { total: Number(row.total), noPrice: Number(row.no_price), deferred: Number(row.deferred), noTokens: Number(row.no_tokens) },
    companions: {
      lastCheckedAt: lastChecked ? lastChecked.toISOString() : null,
      stale: !lastChecked || now.getTime() - lastChecked.getTime() > COMPANION_CHECK_STALE_MS,
      known: q.tripId === null || reads.rows.length > 0,
      read: reads.rows.filter((r) => r.status === "ok").length,
      notRead: notRead.filter((r) => r.trip_id !== null).map((r) => ({
        tripId: r.trip_id!, slug: r.slug, reason: r.status as CompanionNotReadReason, since: r.changed_at.toISOString(), checkedAt: r.checked_at.toISOString(),
      })),
      notReadUnassigned: notRead.filter((r) => r.trip_id === null).length,
    },
    sources: USAGE_SOURCES.map((source) => ({ ...source })),
  };
}
