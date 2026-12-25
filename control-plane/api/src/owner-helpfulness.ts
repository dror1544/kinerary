/**
 * Owner dashboard F5, the server half (docs/specs/sprint-10/x-owner-f5-helpfulness.md, sections 3 to 5.1): the helpfulness scorecard.
 * `GET /v1/owner/helpfulness` (every trip with an assistant event in the range) and `GET /v1/owner/helpfulness/trips/:id` (one trip, a card per
 * recorded day). Both are `read` scope, registered on the owner plugin's own host gate and `guard` (owner-routes.ts).
 *
 * PURE COMPOSITION. The counts are `rollupAssistantEvents`'s (analytics/store.ts) and every rate is `deriveRates`'s (analytics/rates.ts); the one
 * thing read besides is the usage ledger, once, for the "backup model answered" line. Nothing here is a new fact, a new column or a write.
 *
 * A TOTAL OVER SEVERAL DAYS IS NEVER AN AVERAGE OF DAILY RATES. `sumRollups` adds the days' counts and pools their latencies into one
 * `DayRollup`, and `deriveRates` runs once over that. The sums are pure and exported so the test can hold them without a database.
 *
 * THE DAY IS A LOCAL DAY IN A ZONE THE CALLER NAMES (F5-1). `from` and `until` are both inclusive local days; Postgres turns them into the
 * two UTC instants (`$1::date::timestamp AT TIME ZONE $3`), so a day with a clock change is 23 or 25 hours long and still one day. The same zone cuts
 * the event timestamps into days, in the rollup and in the ledger query, so the two always agree on which day a row belongs to.
 * A zone is checked by shape, then by `Intl`, then by Postgres; a range, a date and a zone that fail are 400 with a reason word before any data
 * query runs. A day with no event for a trip is absent. A ledger day with no event is absent from `days` too, but its calls are in the trip's
 * `total.backupModel` (the ledger is independent of the events, spec section 4), so that one line can exceed the sum of the day cards.
 *
 * NO PERSON IS IN ANY ANSWER. The rollup holds counts, closed words and tool names; the ledger query selects no user id; the only strings served are
 * a trip's id, slug and lifecycle state, a service name and a tool name. No database error text is ever sent: an unexpected failure is a fixed 500.
 */
import type { FastifyInstance, FastifyReply } from "fastify";
import type pg from "pg";
import { deriveRates, type Rate } from "./analytics/rates.js";
import { rollupAssistantEvents, type ChannelRoleCounts, type DayRollup } from "./analytics/store.js";
import type { Guard, Who } from "./owner-models.js";
import { structuredLog } from "./redaction.js";
import type { OwnerAuditAction } from "./owner-auth.js";
import { RETIRED_SLUG_PREFIX } from "./trip-retirement.js";

export type { Rate };

export const HELPFULNESS_MAX_DAYS = 31;
export const HELPFULNESS_DEFAULT_DAYS = 7;
const TOP_MISSING_TOOLS = 5;
const DAY_MS = 86_400_000;
const TRIP_ID = /^trip_[A-Za-z0-9]{8,64}$/;
/** An IANA name by shape: letters first, then letters, digits, `_`, `+`, `-`; one to three segments. No colon, space, dot or quote can pass. */
const ZONE_SHAPE = /^[A-Za-z][A-Za-z0-9_+-]{0,31}(\/[A-Za-z0-9_+-]{1,32}){0,2}$/;

// ── The answer's shapes (spec 5.1: the web page is built against these names) ─────

export interface BackupModel { recorded: boolean; overall: Rate; byService: { service: string; rate: Rate }[] }

export interface Scorecard {
  asked: number; forwarded: number; toRelay: number; lost: number;
  replyDelivered: Rate; noReply: Rate; lostRate: Rate;
  replyP50Ms: Rate; replyP95Ms: Rate;
  silentWhenNamed: number; repliesRefused: number; repliesDelivered: number;
  groupAddressed: Rate;
  toolGrounded: Rate; toolMissing: Rate; toolFailed: number; toolOutcomes: number;
  missingByTool: { tool: string; count: number }[];
  backupModel: BackupModel;
  judgeNoAnswer: Rate; askedAgain: Rate;
  correctionsProposed: number; documentReads: number;
  proactiveLowered: number; proactiveRaised: number;
}

/** One ledger group: a trip's calls on one local day for one service. `calls` is `sum(calls)`: a companion's row stands for many. */
export interface LedgerRow { tripId: string; day: string; service: string; calls: number; fallbackCalls: number }

export const HELPFULNESS_NOT_MEASURABLE: readonly { key: string; reason: string }[] = [
  { key: "traveller_self_service_rate", reason: "Nothing the relay or the assistant records says that a person got an answer without asking a human." },
  { key: "post_write_trust_rate", reason: "Nothing records whether a person checked or redid what the assistant wrote for them." },
  { key: "person_corrected_assistant", reason: "A correction is something a person says in a message, and message text is never recorded." },
  { key: "repeat_question", reason: "The same question asked twice can only be seen by reading the messages, which are never recorded; the nearest fact is the count of being asked again after being ignored." },
  { key: "reply_solved_it", reason: "The relay sees that a reply was delivered, not whether it helped the person who asked." },
];

export const HELPFULNESS_CAVEATS: readonly string[] = [
  // The rollup's own caveat (`RELAY_RESTART_CAVEAT`, analytics/rates.ts), in words for the person reading the page.
  "On a day the relay was restarted, \"No reply\" and \"Lost\" can read too high: a reply to a question asked before the restart is not matched to it.",
  "Reply time and no reply are counted per day over every channel together, because the relay records them once per day and not per channel.",
];

// ── The sums ──────────────────────────────────────────────────────────────────────

const add = (a: number, b: number) => a + b;
function mergeCounts(into: Record<string, number>, from: Record<string, number>): void {
  for (const [key, value] of Object.entries(from)) into[key] = (into[key] ?? 0) + value;
}

/**
 * One `DayRollup` standing for all of `days`: counts added, latencies pooled (concatenated; `deriveRates` sorts), per-key counts merged. The
 * inputs are left as they were. `proactive.groups_by_level` is a snapshot of today's bindings, not an event count, and is not carried.
 */
export function sumRollups(tripId: string, days: readonly DayRollup[]): DayRollup {
  const total: DayRollup = {
    trip_id: tripId,
    local_day: days.length > 0 ? `${days[0]!.local_day}..${days[days.length - 1]!.local_day}` : "",
    group: { addressed: 0, not_addressed: 0 },
    by_channel_role: [],
    requests_forwarded: 0,
    requests_to_relay: 0,
    turns: { reply_delivered_substantive_outcome_unknown: 0, unanswered: 0, lost: 0 },
    reply_latency_ms: [],
    replies: { delivered: 0, failed: 0, suppressed: 0, unattributed_delivered: 0, silent_on_addressed: 0 },
    documents: { held: 0, joined: 0, forwarded: 0, forwarded_reply_delivered_substantive_outcome_unknown: 0, forwarded_unanswered: 0, relay_read: {} },
    assistant_tool_outcomes: { grounded_answer: 0, failed_tool: 0, missing_data: 0, missing_data_by_tool: {} },
    judge: { yes: 0, no: 0, below_threshold: 0, fallback: 0, fallback_by_reason: {}, missed: 0, over_eager: 0, latency_ms: [], by_model: {} },
    proactive: { raised: 0, lowered: 0, groups_by_level: {} },
  };
  const cells = new Map<string, ChannelRoleCounts>();
  for (const d of days) {
    total.group.addressed += d.group.addressed;
    total.group.not_addressed += d.group.not_addressed;
    for (const cell of d.by_channel_role) {
      const key = `${cell.channel_type}\u0000${cell.requester_role}`;
      const into = cells.get(key) ?? { channel_type: cell.channel_type, requester_role: cell.requester_role, not_addressed: 0, forwarded: 0, to_relay: 0, lost: 0 };
      into.not_addressed += cell.not_addressed; into.forwarded += cell.forwarded; into.to_relay += cell.to_relay; into.lost += cell.lost;
      cells.set(key, into);
    }
    total.requests_forwarded += d.requests_forwarded;
    total.requests_to_relay += d.requests_to_relay;
    total.turns.reply_delivered_substantive_outcome_unknown += d.turns.reply_delivered_substantive_outcome_unknown;
    total.turns.unanswered += d.turns.unanswered;
    total.turns.lost += d.turns.lost;
    total.reply_latency_ms.push(...d.reply_latency_ms);
    for (const key of Object.keys(total.replies) as (keyof DayRollup["replies"])[]) total.replies[key] = add(total.replies[key], d.replies[key]);
    for (const key of ["held", "joined", "forwarded", "forwarded_reply_delivered_substantive_outcome_unknown", "forwarded_unanswered"] as const) {
      total.documents[key] += d.documents[key];
    }
    mergeCounts(total.documents.relay_read, d.documents.relay_read);
    total.assistant_tool_outcomes.grounded_answer += d.assistant_tool_outcomes.grounded_answer;
    total.assistant_tool_outcomes.failed_tool += d.assistant_tool_outcomes.failed_tool;
    total.assistant_tool_outcomes.missing_data += d.assistant_tool_outcomes.missing_data;
    mergeCounts(total.assistant_tool_outcomes.missing_data_by_tool, d.assistant_tool_outcomes.missing_data_by_tool);
    for (const key of ["yes", "no", "below_threshold", "fallback", "missed", "over_eager"] as const) total.judge[key] += d.judge[key];
    mergeCounts(total.judge.fallback_by_reason, d.judge.fallback_by_reason);
    mergeCounts(total.judge.by_model, d.judge.by_model);
    total.judge.latency_ms.push(...d.judge.latency_ms);
    total.proactive.raised += d.proactive.raised;
    total.proactive.lowered += d.proactive.lowered;
  }
  total.by_channel_role = [...cells.values()].sort((a, b) => a.channel_type.localeCompare(b.channel_type) || a.requester_role.localeCompare(b.requester_role));
  return total;
}

/** The ledger's rows, summed into one line: calls with `used_fallback` over calls, overall and per service. No row means "not recorded", not 0. */
export function backupModelOf(rows: readonly LedgerRow[]): BackupModel {
  const byService = new Map<string, { calls: number; fallback: number }>();
  let calls = 0; let fallback = 0;
  for (const row of rows) {
    calls += row.calls; fallback += row.fallbackCalls;
    const into = byService.get(row.service) ?? { calls: 0, fallback: 0 };
    into.calls += row.calls; into.fallback += row.fallbackCalls;
    byService.set(row.service, into);
  }
  return {
    recorded: rows.length > 0,
    overall: ratio(fallback, calls),
    byService: [...byService.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([service, s]) => ({ service, rate: ratio(s.fallback, s.calls) })),
  };
}

function ratio(numerator: number, denominator: number): Rate {
  return { value: denominator > 0 ? numerator / denominator : null, numerator, denominator };
}

/** The scorecard of one rollup (a day, or `sumRollups`'s total) with the ledger rows that belong to the same trip and days. */
export function buildScorecard(rollup: DayRollup, ledger: readonly LedgerRow[]): Scorecard {
  const rates = deriveRates(rollup);
  const tools = rollup.assistant_tool_outcomes;
  const reads = rollup.documents.relay_read;
  return {
    asked: rollup.requests_forwarded + rollup.requests_to_relay + rollup.turns.lost,
    forwarded: rollup.requests_forwarded,
    toRelay: rollup.requests_to_relay,
    lost: rollup.turns.lost,
    replyDelivered: rates.response_rate,
    noReply: rates.unanswered_rate,
    lostRate: rates.lost_turn_rate,
    replyP50Ms: rates.reply_latency_p50_ms,
    replyP95Ms: rates.reply_latency_p95_ms,
    silentWhenNamed: rollup.replies.silent_on_addressed,
    repliesRefused: rollup.replies.failed,
    repliesDelivered: rollup.replies.delivered,
    groupAddressed: rates.group_addressed_share,
    toolGrounded: rates.grounded_answer_rate,
    toolMissing: rates.missing_data_rate,
    toolFailed: tools.failed_tool,
    toolOutcomes: tools.grounded_answer + tools.failed_tool + tools.missing_data,
    missingByTool: Object.entries(tools.missing_data_by_tool)
      .sort(([ta, ca], [tb, cb]) => cb - ca || (ta < tb ? -1 : ta > tb ? 1 : 0)).slice(0, TOP_MISSING_TOOLS).map(([tool, count]) => ({ tool, count })),
    backupModel: backupModelOf(ledger),
    judgeNoAnswer: rates.judge.fallback_rate,
    askedAgain: rates.judge.missed_proxy,
    correctionsProposed: reads.correction_proposed ?? 0,
    documentReads: Object.values(reads).reduce(add, 0),
    proactiveLowered: rollup.proactive.lowered,
    proactiveRaised: rollup.proactive.raised,
  };
}

// ── The question ──────────────────────────────────────────────────────────────────

export type HelpfulnessError = "bad_range" | "range_too_long" | "bad_time_zone";

/**
 * The most assistant events one read will roll up. The 31-day limit bounds days, not rows, and the rollup holds every row of the window in memory
 * on a pool the whole API shares: past this the read is refused with `too_many_events` and the caller is told to choose a shorter range.
 */
export const HELPFULNESS_MAX_EVENTS = 50_000;

function parseDay(value: unknown): number | null {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  // Years Postgres and this page can both mean: `0000-01-01` has the shape and is no date there.
  const year = Number(value.slice(0, 4));
  if (year < 2000 || year > 2100) return null;
  const at = Date.parse(`${value}T00:00:00Z`);
  return Number.isNaN(at) || new Date(at).toISOString().slice(0, 10) !== value ? null : at;
}

const dayString = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** True for a name `Intl` knows. Only called with a string that already has the IANA shape. */
function intlKnows(timeZone: string): boolean {
  try { new Intl.DateTimeFormat("en-CA", { timeZone }); return true; } catch { return false; }
}

/** Today's date in `timeZone`, from the injected clock. */
function localToday(timeZone: string, nowMs: number): number {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(nowMs));
  const get = (type: string) => parts.find((p) => p.type === type)!.value;
  return Date.parse(`${get("year")}-${get("month")}-${get("day")}T00:00:00Z`);
}

/**
 * The zone, then the days, with every refusal decided before anything is queried. Defaults: UTC and the last seven local days ending today
 * (the only read of the clock). A `from` alone runs to today; an `until` alone starts six days earlier. Both ends are inclusive, at most 31 days.
 */
export function parseHelpfulnessQuery(raw: Record<string, unknown>, nowMs: number):
  { ok: true; timeZone: string; from: string; until: string } | { ok: false; error: HelpfulnessError } {
  const timeZone = raw.tz === undefined ? "UTC" : raw.tz;
  if (typeof timeZone !== "string" || !ZONE_SHAPE.test(timeZone) || !intlKnows(timeZone)) return { ok: false, error: "bad_time_zone" };
  const untilMs = raw.until === undefined ? localToday(timeZone, nowMs) : parseDay(raw.until);
  const fromMs = raw.from === undefined ? (untilMs === null ? null : untilMs - (HELPFULNESS_DEFAULT_DAYS - 1) * DAY_MS) : parseDay(raw.from);
  if (untilMs === null || fromMs === null || fromMs > untilMs) return { ok: false, error: "bad_range" };
  if ((untilMs - fromMs) / DAY_MS + 1 > HELPFULNESS_MAX_DAYS) return { ok: false, error: "range_too_long" };
  return { ok: true, timeZone, from: dayString(fromMs), until: dayString(untilMs) };
}

// ── The reads ─────────────────────────────────────────────────────────────────────

type Db = Pick<pg.Pool, "query">;

/** The UTC instants of the first local day's start and of the day after the last. Throws (22023) for a zone Postgres does not know. */
async function windowOf(db: Db, from: string, until: string, timeZone: string): Promise<{ from: Date; to: Date }> {
  const res = await db.query<{ from_at: Date; to_at: Date }>(
    "SELECT ($1::date::timestamp AT TIME ZONE $3::text) AS from_at, (($2::date + 1)::timestamp AT TIME ZONE $3::text) AS to_at", [from, until, timeZone],
  );
  return { from: res.rows[0]!.from_at, to: res.rows[0]!.to_at };
}

async function ledgerRows(db: Db, window: { from: Date; to: Date }, timeZone: string, tripId: string | null): Promise<LedgerRow[]> {
  const res = await db.query<{ trip_id: string; day: string; service: string; calls: number; fallback_calls: number }>(
    `SELECT trip_id, to_char(occurred_at AT TIME ZONE $3::text, 'YYYY-MM-DD') AS day, service,
            sum(calls)::float8 AS calls, coalesce(sum(calls) FILTER (WHERE used_fallback), 0)::float8 AS fallback_calls
       FROM control_plane.model_usage_events
      WHERE trip_id IS NOT NULL AND occurred_at >= $1 AND occurred_at < $2 AND ($4::text IS NULL OR trip_id = $4)
      GROUP BY trip_id, 2, service
      ORDER BY trip_id, 2, service`,
    [window.from, window.to, timeZone, tripId],
  );
  return res.rows.map((r) => ({ tripId: r.trip_id, day: r.day, service: r.service, calls: Number(r.calls), fallbackCalls: Number(r.fallback_calls) }));
}

interface TripRow { tripId: string; slug: string; state: string; retired: boolean }

async function tripRows(db: Db, ids: readonly string[]): Promise<Map<string, TripRow>> {
  if (ids.length === 0) return new Map();
  const res = await db.query<{ id: string; slug: string; lifecycle_state: string }>(
    "SELECT id, slug, lifecycle_state FROM control_plane.trips WHERE id = ANY($1::text[])", [[...ids]],
  );
  return new Map(res.rows.map((r) => [r.id, { tripId: r.id, slug: r.slug, state: r.lifecycle_state, retired: r.slug.startsWith(RETIRED_SLUG_PREFIX) }]));
}

export interface FleetAnswer {
  timeZone: string; from: string; until: string; recorded: boolean;
  trips: (TripRow & { days: number; total: Scorecard })[];
  notMeasurable: { key: string; reason: string }[]; caveats: string[];
}
export interface TripAnswer {
  timeZone: string; from: string; until: string; recorded: boolean;
  trip: TripRow; total: Scorecard; days: { day: string; card: Scorecard }[];
  notMeasurable: { key: string; reason: string }[]; caveats: string[];
}

const byTrip = <T extends { tripId?: string; trip_id?: string }>(items: readonly T[]): Map<string, T[]> => {
  const map = new Map<string, T[]>();
  for (const item of items) {
    const key = (item.tripId ?? item.trip_id)!;
    map.set(key, [...(map.get(key) ?? []), item]);
  }
  return map;
};

/** True when the window holds more assistant events than one read rolls up. One indexed probe: it stops at the first row past the limit. */
export async function tooManyEvents(db: Db, window: { from: Date; to: Date }, tripId: string | null, limit: number = HELPFULNESS_MAX_EVENTS): Promise<boolean> {
  const res = await db.query(
    `SELECT 1 FROM control_plane.assistant_events
      WHERE trip_id IS NOT NULL AND ($3::text IS NULL OR trip_id = $3) AND occurred_at >= $1 AND occurred_at < $2
      OFFSET $4 LIMIT 1`,
    [window.from, window.to, tripId, limit],
  );
  return res.rows.length > 0;
}

/** Every trip with an assistant event in the window, most asked first (ties by trip id). Events with no trip are in no rollup. */
export async function fleetHelpfulness(db: Db, window: { from: Date; to: Date }, q: { timeZone: string; from: string; until: string }): Promise<FleetAnswer> {
  const rollups = await rollupAssistantEvents(db, { timeZone: q.timeZone, from: window.from, to: window.to });
  const ledger = byTrip(await ledgerRows(db, window, q.timeZone, null));
  const events = byTrip(rollups);
  const known = await tripRows(db, [...events.keys()]);
  const trips = [...events.entries()].flatMap(([tripId, days]) => {
    const trip = known.get(tripId);
    // Unreachable while the table's foreign key holds; skipped rather than served with a made-up name.
    if (!trip) return [];
    return [{ ...trip, days: days.length, total: buildScorecard(sumRollups(tripId, days), ledger.get(tripId) ?? []) }];
  }).sort((a, b) => b.total.asked - a.total.asked || (a.tripId < b.tripId ? -1 : a.tripId > b.tripId ? 1 : 0));
  return { timeZone: q.timeZone, from: q.from, until: q.until, recorded: trips.length > 0, trips, notMeasurable: HELPFULNESS_NOT_MEASURABLE.map((n) => ({ ...n })), caveats: [...HELPFULNESS_CAVEATS] };
}

/** One trip: the total, and a card for each local day that has an assistant event, newest first. Null for a trip that does not exist; the refusal word when the window holds too many events. */
export async function tripHelpfulness(db: Db, tripId: string, window: { from: Date; to: Date }, q: { timeZone: string; from: string; until: string }): Promise<TripAnswer | "too_many_events" | null> {
  const trip = (await tripRows(db, [tripId])).get(tripId);
  if (!trip) return null;
  // After the trip is known to exist: a trip that is not there costs no read of the events.
  if (await tooManyEvents(db, window, tripId)) return "too_many_events";
  const rollups = await rollupAssistantEvents(db, { tripId, timeZone: q.timeZone, from: window.from, to: window.to });
  const ledger = await ledgerRows(db, window, q.timeZone, tripId);
  const days = rollups.map((d) => ({ day: d.local_day, card: buildScorecard(d, ledger.filter((r) => r.day === d.local_day)) }))
    .sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : 0));
  return {
    timeZone: q.timeZone, from: q.from, until: q.until, recorded: rollups.length > 0, trip,
    total: buildScorecard(sumRollups(tripId, rollups), ledger), days,
    notMeasurable: HELPFULNESS_NOT_MEASURABLE.map((n) => ({ ...n })), caveats: [...HELPFULNESS_CAVEATS],
  };
}

// ── The routes ────────────────────────────────────────────────────────────────────

export interface HelpfulnessContext {
  scope: FastifyInstance;
  db: pg.Pool;
  guard: Guard;
  audit: (action: OwnerAuditAction, ownerId: string | null, target: string, evidence?: Record<string, string | boolean | number>) => Promise<void>;
  now: () => number;
  log?: (line: string) => void;
}

export function registerHelpfulnessRoutes(ctx: HelpfulnessContext): void {
  const { scope, db, guard, audit, now } = ctx;
  const log = ctx.log ?? (() => {});
  const via = (who: Who) => ({ via: who.via, ...(who.keyId ? { keyRef: who.keyId } : {}) });

  /** The one place a database failure is turned into an answer: a fixed body, never the driver's text. */
  const unavailable = (reply: FastifyReply, error: unknown) => {
    log(structuredLog("error", "owner.helpfulness_failed", { code: typeof (error as { code?: unknown })?.code === "string" ? (error as { code: string }).code : "unknown" }));
    return reply.code(500).send({ error: "unavailable" });
  };

  /** The window, or the reason it cannot be had. A zone Postgres rejects (it and `Intl` do not list exactly the same names) is a bad zone, not a 500. */
  async function windowFor(q: { timeZone: string; from: string; until: string }): Promise<{ from: Date; to: Date } | "bad_time_zone"> {
    try { return await windowOf(db, q.from, q.until, q.timeZone); } catch (error) {
      if ((error as { code?: string }).code === "22023") return "bad_time_zone";
      throw error;
    }
  }

  scope.get("/v1/owner/helpfulness", async (request, reply) => {
    const who = await guard(request, reply, "read", false);
    if (!who) return reply;
    const q = parseHelpfulnessQuery((request.query ?? {}) as Record<string, unknown>, now());
    if (!q.ok) return reply.code(400).send({ error: q.error });
    try {
      const window = await windowFor(q);
      if (window === "bad_time_zone") return reply.code(400).send({ error: window });
      if (await tooManyEvents(db, window, null)) return reply.code(400).send({ error: "too_many_events" });
      const answer = await fleetHelpfulness(db, window, q);
      await audit("owner.read.usage", who.owner.id, "helpfulness", via(who));
      return answer;
    } catch (error) { return unavailable(reply, error); }
  });

  scope.get("/v1/owner/helpfulness/trips/:id", async (request, reply) => {
    const who = await guard(request, reply, "read", false);
    if (!who) return reply;
    const q = parseHelpfulnessQuery((request.query ?? {}) as Record<string, unknown>, now());
    if (!q.ok) return reply.code(400).send({ error: q.error });
    const tripId = String((request.params as { id?: unknown }).id ?? "");
    if (!TRIP_ID.test(tripId)) return reply.code(404).send({ error: "not_found" });
    try {
      const window = await windowFor(q);
      if (window === "bad_time_zone") return reply.code(400).send({ error: window });
      const answer = await tripHelpfulness(db, tripId, window, q);
      if (!answer) return reply.code(404).send({ error: "not_found" });
      if (answer === "too_many_events") return reply.code(400).send({ error: answer });
      await audit("owner.read.usage", who.owner.id, `helpfulness:trip:${tripId}`, via(who));
      return answer;
    } catch (error) { return unavailable(reply, error); }
  });
}
