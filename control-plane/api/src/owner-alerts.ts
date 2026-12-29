/**
 * Owner dashboard F6, budget and provider alerts (docs/specs/sprint-10/x-owner-f6-provider-status-alerts.md, sections 2 to 6):
 * `GET /v1/owner/alerts`, `PUT /v1/owner/alerts/settings`, and the evaluation that raises them.
 *
 * WHO MAY DO WHAT (F6-3)   read: a session or any owner key. Thresholds: a session or an `act` key (a number is not a credential).
 *
 * AN ALERT IS ONE ROW, UNIQUE ON KIND, SUBJECT AND UTC DAY (the migration's `owner_alerts_once_per_day`). The row is written FIRST and only the
 * writer of a NEW row queues the operator notice, in the same transaction: a second evaluation the same day, in this process or another,
 * changes nothing and sends nothing (AC-26).
 *
 * THE COST IS THE COST PAGE'S COST. The figure is `sum(cost)` over `PRICED_SQL` (owner-usage-queries.ts), the query behind every number on that
 * page, so a price entered on the Cost page and an alert can never disagree. The calls with no known cost (`cost IS NULL`) are counted the way
 * `unpricedCalls` counts them and said in the text: the figure is then a floor (AC-F6-4).
 *
 * WHAT THE NOTICE SAYS (rule 8): an id, a figure, a threshold and "UTC". No slug, name, address, message text, credential or provider answer:
 * the words come from `ownerAlertText`, which takes only closed fields and prints an id only if it has the shape of one.
 *
 * WHERE IT GOES. An `operator_owner_alert` outbox row, with no trip. The outbox dispatcher (outbox-dispatcher.ts) selects that type beside
 * trip rows, words it with `ownerAlertText`, and `chatForOutboxRow` (operator-chats.ts) sends it to the operator notices chat, or to the row's
 * own recipient (the super-admin chat) when none is configured. With neither chat the alert is still written and shown as "not sent".
 */
import { randomBytes } from "node:crypto";
import type { FastifyReply } from "fastify";
import type pg from "pg";
import { PRICED_SQL } from "./owner-usage-queries.js";
import { catalogueLabel, shownProviderId, utcDayOf, utcDayStart } from "./owner-provider-status.js";
import { REPORTABLE_SERVICES } from "./usage-ledger.js";
import type { OwnerModelsContext, Who } from "./owner-models.js";
import { structuredLog } from "./redaction.js";

export const OWNER_ALERT_NOTICE_TYPE = "operator_owner_alert";
export const ALERT_KINDS = ["trip_cost", "account_cost", "backup_rate", "credential_refused"] as const;
export type AlertKind = (typeof ALERT_KINDS)[number];
export type AlertDestination = "notices_chat" | "owner_chat" | "none";

/** Recommended defaults (N6), used until the owner saves a row. */
export const DEFAULT_THRESHOLDS = { tripDailyUsd: 5, accountDailyUsd: 10, backupRatePercent: 20 } as const;
export const MAX_DOLLARS = 10_000;
export const MAX_PERCENT = 100;
/** F6-6: a backup rate means nothing over a handful of calls. */
export const BACKUP_RATE_MIN_CALLS = 20;
/** The Alerts section shows this many UTC days (today and the 13 before it), at most this many rows. */
export const ALERT_LIST_DAYS = 14;
export const ALERT_LIST_MAX = 200;
export const EVALUATE_INTERVAL_MS = 5 * 60_000;
const DAY_MS = 86_400_000;

export interface Thresholds { tripDailyUsd: number | null; accountDailyUsd: number | null; backupRatePercent: number | null }

// ── Pure ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Thresholds from a request body: each of the three keys present, each a finite number or null. Zero and null are the same, "off" (rule 9).
 * Dollars 0 to 10000, percent 0 to 100. Anything else (a missing key, a string, a negative, NaN) is refused.
 */
export function parseThresholds(body: unknown): { ok: true; value: Thresholds } | { ok: false } {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false };
  const raw = body as Record<string, unknown>;
  const one = (key: string, max: number): number | null | undefined => {
    const v = raw[key];
    if (v === null) return null;
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > max) return undefined;
    return v === 0 ? null : v;
  };
  const trip = one("tripDailyUsd", MAX_DOLLARS);
  const account = one("accountDailyUsd", MAX_DOLLARS);
  const backup = one("backupRatePercent", MAX_PERCENT);
  if (trip === undefined || account === undefined || backup === undefined) return { ok: false };
  return { ok: true, value: { tripDailyUsd: trip, accountDailyUsd: account, backupRatePercent: backup } };
}

/** Whether a day's backup rate is an alert: over the threshold, and over enough calls to mean something. */
export const backupRateBreached = (backupCalls: number, calls: number, thresholdPercent: number | null): boolean =>
  thresholdPercent !== null && calls >= BACKUP_RATE_MIN_CALLS && (backupCalls / calls) * 100 > thresholdPercent;

const ID_SHAPE = /^(trip|user)_[A-Za-z0-9]{8,64}$/;
const PROVIDER_SHAPE = /^[a-z0-9][a-z0-9_.-]{0,39}$/;
const DAY_SHAPE = /^\d{4}-\d{2}-\d{2}$/;
const money = (n: number): string => `$${n.toFixed(2)}`;
const percent = (n: number): string => `${Number.isInteger(n) ? n : n.toFixed(1)}%`;

/** What the notice carries (it is also the outbox row's payload). Every field is a closed word, an id or a number. */
export interface AlertNotice {
  kind: AlertKind; subject: string; day: string; value: number; threshold: number | null; unknown_cost_calls: number; calls?: number;
}

/**
 * The operator's message, or null for a payload it cannot word. A subject is printed only if it has the shape of a trip id, a user id or a
 * provider id; nothing else in the payload is printed at all.
 */
export function ownerAlertText(payload: Record<string, unknown> | null): string | null {
  if (!payload) return null;
  const kind = payload.kind;
  const day = payload.day;
  const subject = payload.subject;
  const value = payload.value;
  const threshold = payload.threshold;
  const unknown = typeof payload.unknown_cost_calls === "number" && payload.unknown_cost_calls > 0 ? Math.floor(payload.unknown_cost_calls) : 0;
  if (typeof day !== "string" || !DAY_SHAPE.test(day) || typeof subject !== "string" || typeof value !== "number" || !Number.isFinite(value)) return null;
  const limit = typeof threshold === "number" && Number.isFinite(threshold) ? threshold : null;
  const when = `UTC day ${day}`;
  if (kind === "trip_cost" || kind === "account_cost") {
    if (!ID_SHAPE.test(subject) || limit === null) return null;
    const lines = [
      kind === "trip_cost" ? "Budget alert: a trip is over its daily limit" : "Budget alert: an account is over its daily limit",
      `${kind === "trip_cost" ? "Trip" : "Account"} ${subject} cost ${money(value)} so far (${when}), over the ${money(limit)} limit.`,
    ];
    if (unknown > 0) {
      lines.push(`${unknown} ${unknown === 1 ? "call has" : "calls have"} no known cost and ${unknown === 1 ? "is" : "are"} left out, so the real cost is at least ${money(value)}.`);
    }
    return lines.join("\n");
  }
  if (kind === "backup_rate") {
    const calls = typeof payload.calls === "number" && Number.isFinite(payload.calls) ? Math.floor(payload.calls) : null;
    if (limit === null || calls === null) return null;
    return [
      "Backup model alert: backups are answering too often",
      `A backup model answered ${percent(value)} of ${calls} calls so far (${when}), over the ${percent(limit)} limit.`,
    ].join("\n");
  }
  if (kind === "credential_refused") {
    // Only a provider the catalogue names is printed, by its label. No count: the row is written at the first refusal of the day.
    const label = catalogueLabel(subject);
    if (!label) return null;
    return [
      "Credential alert: a provider refused its key",
      `${label} refused its key (${when}). Replace the key on the Models page.`,
    ].join("\n");
  }
  return null;
}

// ── Reading and saving thresholds ────────────────────────────────────────────────────────────────────────────────────────────

interface SettingsRow { trip_daily_usd: string | null; account_daily_usd: string | null; backup_rate_percent: string | null; changed_at: Date; username: string | null }
const num = (v: string | null): number | null => (v === null ? null : Number(v));

export async function readThresholds(db: Pick<pg.Pool, "query">): Promise<Thresholds & { changedAt: string | null; changedBy: string | null }> {
  const res = await db.query<SettingsRow>(
    `SELECT s.trip_daily_usd::text, s.account_daily_usd::text, s.backup_rate_percent::text, s.changed_at, o.username
       FROM control_plane.owner_alert_settings s LEFT JOIN control_plane.owner_accounts o ON o.id = s.changed_by WHERE s.singleton`,
  );
  const row = res.rows[0];
  if (!row) return { ...DEFAULT_THRESHOLDS, changedAt: null, changedBy: null };
  return {
    tripDailyUsd: num(row.trip_daily_usd), accountDailyUsd: num(row.account_daily_usd), backupRatePercent: num(row.backup_rate_percent),
    changedAt: row.changed_at.toISOString(), changedBy: row.username,
  };
}

// ── Evaluation ───────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** How long into a new UTC day the day before is still evaluated (three passes). */
const CARRY_OVER_MS = 15 * 60_000;

interface Candidate { kind: AlertKind; subject: string; value: number; threshold: number | null; unknown: number; calls?: number }

export interface EvaluateDeps {
  db: pg.Pool;
  now: () => number;
  /** The chat the notice is addressed to (the notices chat, else the super-admin's), or absent: the alert is written and not sent. */
  recipientChatId?: string | undefined;
  log?: ((line: string) => void) | undefined;
}

/** The alerts that hold for the UTC day `nowMs` is in, as they stand now. Pure reads; nothing is written here. */
export async function candidatesFor(db: Pick<pg.Pool, "query">, nowMs: number, thresholds: Thresholds): Promise<Candidate[]> {
  const from = new Date(utcDayStart(nowMs));
  const until = new Date(from.getTime() + DAY_MS);
  const out: Candidate[] = [];
  for (const [kind, column, limit] of [["trip_cost", "trip_id", thresholds.tripDailyUsd], ["account_cost", "user_id", thresholds.accountDailyUsd]] as const) {
    if (limit === null) continue;
    // The column name is one of two literals above, never input.
    const res = await db.query<{ subject: string; value: string; unknown: string }>(
      `WITH priced AS (${PRICED_SQL})
       SELECT ${column} AS subject, sum(cost)::text AS value, coalesce(sum(calls) FILTER (WHERE cost IS NULL), 0)::bigint AS unknown
         FROM priced WHERE ${column} IS NOT NULL GROUP BY ${column} HAVING sum(cost) > $6::numeric ORDER BY ${column}`,
      [from, until, null, null, null, limit],
    );
    for (const r of res.rows) out.push({ kind, subject: r.subject, value: Number(r.value), threshold: limit, unknown: Number(r.unknown) });
  }
  if (thresholds.backupRatePercent !== null) {
    const res = await db.query<{ calls: string; backup: string }>(
      `SELECT coalesce(sum(calls), 0)::bigint AS calls, coalesce(sum(calls) FILTER (WHERE used_fallback), 0)::bigint AS backup
         FROM control_plane.model_usage_events WHERE occurred_at >= $1 AND occurred_at < $2 AND service <> ALL($3::text[])`, [from, until, [...REPORTABLE_SERVICES]],
    );
    const calls = Number(res.rows[0]?.calls ?? 0); const backup = Number(res.rows[0]?.backup ?? 0);
    if (backupRateBreached(backup, calls, thresholds.backupRatePercent)) {
      out.push({ kind: "backup_rate", subject: "fleet", value: Math.round((backup / calls) * 10_000) / 100, threshold: thresholds.backupRatePercent, unknown: 0, calls });
    }
  }
  // A refused key: a check that said so today, or a call the provider answered 401 or 403 today. No threshold: once is enough.
  const refusals = new Map<string, number>();
  const calls = await db.query<{ provider: string; n: string }>(
    `SELECT coalesce(provider, 'unknown') AS provider, sum(calls)::bigint AS n FROM control_plane.model_usage_events
      WHERE occurred_at >= $1 AND occurred_at < $2 AND outcome = 'unauthorized' AND service <> ALL($3::text[]) GROUP BY 1`, [from, until, [...REPORTABLE_SERVICES]],
  );
  for (const r of calls.rows) { const id = shownProviderId(r.provider); refusals.set(id, (refusals.get(id) ?? 0) + Number(r.n)); }
  const checks = await db.query<{ provider: string }>(
    "SELECT provider FROM control_plane.model_provider_checks WHERE outcome = 'rejected' AND checked_at >= $1 AND checked_at < $2", [from, until],
  );
  for (const r of checks.rows) refusals.set(r.provider, (refusals.get(r.provider) ?? 0) + 1);
  // Only a provider the catalogue names can raise this: a ledger name nobody chose here is counted on the page, never alerted on.
  for (const [id, n] of [...refusals].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (catalogueLabel(id) !== null) out.push({ kind: "credential_refused", subject: id, value: n, threshold: null, unknown: 0 });
  }
  return out;
}

/** Writes the alert row; if it is new, queues its notice in the same transaction. Returns whether this call raised it. */
async function raise(deps: EvaluateDeps, candidate: Candidate, day: string): Promise<boolean> {
  const client = await deps.db.connect();
  try {
    await client.query("BEGIN");
    const alertId = `alr_${randomBytes(12).toString("hex")}`;
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO control_plane.owner_alerts (id, kind, subject, day, value, threshold, unknown_cost_calls, raised_at)
       VALUES ($1, $2, $3, $4::date, $5, $6, $7, $8)
       ON CONFLICT (kind, subject, day) DO NOTHING RETURNING id`,
      [alertId, candidate.kind, candidate.subject, day, candidate.value, candidate.threshold, candidate.unknown, new Date(deps.now())],
    );
    if (inserted.rows.length === 0) { await client.query("ROLLBACK"); return false; }
    if (deps.recipientChatId) {
      const notice: AlertNotice = {
        kind: candidate.kind, subject: candidate.subject, day, value: candidate.value, threshold: candidate.threshold, unknown_cost_calls: candidate.unknown,
        ...(candidate.calls !== undefined ? { calls: candidate.calls } : {}),
      };
      const outboxId = `notif_${randomBytes(16).toString("hex")}`;
      await client.query(
        `INSERT INTO control_plane.notification_outbox (id, trip_id, kind, recipient, payload, signup_request_id, notification_type, adapter, state)
         VALUES ($1, NULL, $2, $3, $4::jsonb, NULL, $2, 'control-plane', 'pending')`,
        [outboxId, OWNER_ALERT_NOTICE_TYPE, deps.recipientChatId, JSON.stringify(notice)],
      );
      await client.query("UPDATE control_plane.owner_alerts SET outbox_id = $2 WHERE id = $1", [alertId, outboxId]);
    }
    await client.query("COMMIT");
    return true;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** One pass. Returns how many alerts it raised (0 on a second pass the same day). */
export async function evaluateAlerts(deps: EvaluateDeps): Promise<number> {
  const nowMs = deps.now();
  const thresholds = await readThresholds(deps.db);
  const day = utcDayOf(nowMs);
  let raised = 0;
  // In the first minutes of a UTC day the day before is looked at once more, so a limit crossed just before midnight is not lost
  // between two passes. The unique row makes a repeat harmless.
  const earlier = nowMs - CARRY_OVER_MS;
  if (utcDayOf(earlier) !== day) {
    const lastMoment = utcDayStart(nowMs) - 1;
    for (const candidate of await candidatesFor(deps.db, lastMoment, thresholds)) {
      if (await raise(deps, candidate, utcDayOf(lastMoment))) raised++;
    }
  }
  for (const candidate of await candidatesFor(deps.db, nowMs, thresholds)) {
    if (await raise(deps, candidate, day)) raised++;
  }
  if (raised > 0) (deps.log ?? (() => {}))(structuredLog("info", "owner_alerts.raised", { count: raised }));
  return raised;
}

export interface AlertLoopDeps extends EvaluateDeps { env: NodeJS.ProcessEnv; intervalMs?: number }

/** Starts the evaluation, or starts nothing: `OWNER_ALERTS_ENABLED` must be exactly "1" (spec 3). A failed pass is logged with a code and the next one runs. */
export function startAlertLoop(deps: AlertLoopDeps): NodeJS.Timeout | null {
  const log = deps.log ?? (() => {});
  const raw = deps.env.OWNER_ALERTS_ENABLED;
  if (raw !== "1") {
    if (raw) log(structuredLog("warn", "owner_alerts.not_enabled", { effect: "OWNER_ALERTS_ENABLED is set but is not exactly 1: no alert is evaluated" }));
    return null;
  }
  log(structuredLog("info", "owner_alerts.enabled", { sends: Boolean(deps.recipientChatId) }));
  let running = false;
  const tick = (): void => {
    if (running) return;
    running = true;
    evaluateAlerts(deps)
      .catch((error) => {
        log(structuredLog("error", "owner_alerts.evaluate_failed", { safe_error_code: typeof (error as { code?: unknown })?.code === "string" ? (error as { code: string }).code : error instanceof Error ? error.name : "UNKNOWN" }));
      })
      .finally(() => { running = false; });
  };
  tick();
  const timer = setInterval(tick, deps.intervalMs ?? EVALUATE_INTERVAL_MS);
  timer.unref();
  return timer;
}

// ── Routes ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────

export interface AlertRouteDeps { enabled: boolean; destination: AlertDestination }
export interface AlertsContext extends OwnerModelsContext { alerts: AlertRouteDeps; log: (line: string) => void }

export async function alertsBody(db: pg.Pool, deps: AlertRouteDeps, nowMs: number) {
  const settings = await readThresholds(db);
  const firstDay = utcDayOf(utcDayStart(nowMs) - (ALERT_LIST_DAYS - 1) * DAY_MS);
  const res = await db.query<{ id: string; kind: string; subject: string; day: string; value: string; threshold: string | null; unknown_cost_calls: string; raised_at: Date; state: string | null; label: string | null }>(
    // The label is for the owner's page only (the trip's slug, the account's given name, as the Trips and Accounts pages show them).
    // The notice in the chat never carries it.
    `SELECT a.id, a.kind, a.subject, to_char(a.day, 'YYYY-MM-DD') AS day, a.value::text, a.threshold::text, a.unknown_cost_calls::text, a.raised_at, o.state,
            CASE a.kind WHEN 'trip_cost' THEN t.slug WHEN 'account_cost' THEN u.given_name END AS label
       FROM control_plane.owner_alerts a LEFT JOIN control_plane.notification_outbox o ON o.id = a.outbox_id
       LEFT JOIN control_plane.trips t ON a.kind = 'trip_cost' AND t.id = a.subject
       LEFT JOIN control_plane.users u ON a.kind = 'account_cost' AND u.id = a.subject
      WHERE a.day >= $1::date ORDER BY a.day DESC, a.raised_at DESC, a.id LIMIT $2`,
    [firstDay, ALERT_LIST_MAX],
  );
  return {
    enabled: deps.enabled,
    destination: deps.destination,
    settings: {
      tripDailyUsd: settings.tripDailyUsd, accountDailyUsd: settings.accountDailyUsd, backupRatePercent: settings.backupRatePercent,
      changedAt: settings.changedAt, changedBy: settings.changedBy,
    },
    alerts: res.rows.map((r) => ({
      id: r.id, kind: r.kind, subject: r.subject, label: r.kind === "credential_refused" ? catalogueLabel(r.subject) : r.label, day: r.day, value: Number(r.value), threshold: r.threshold === null ? null : Number(r.threshold),
      unknownCostCalls: Number(r.unknown_cost_calls), raisedAt: r.raised_at.toISOString(),
      sent: r.state === "sent" ? "sent" : r.state === "pending" ? "queued" : "not_sent",
    })),
  };
}

export function registerAlertRoutes(ctx: AlertsContext): void {
  const { scope, db, guard, audit, now, log } = ctx;
  const via = (who: Who) => ({ via: who.via, ...(who.keyId ? { keyRef: who.keyId } : {}) });
  const unavailable = (reply: FastifyReply, error: unknown) => {
    log(structuredLog("error", "owner.alerts_failed", { code: typeof (error as { code?: unknown })?.code === "string" ? (error as { code: string }).code : "unknown" }));
    return reply.code(500).send({ error: "unavailable" });
  };

  scope.get("/v1/owner/alerts", async (request, reply) => {
    const who = await guard(request, reply, "read", false);
    if (!who) return reply;
    try { return await alertsBody(db, ctx.alerts, now()); } catch (error) { return unavailable(reply, error); }
  });

  scope.put("/v1/owner/alerts/settings", async (request, reply) => {
    const who = await guard(request, reply, "act", true);
    if (!who) return reply;
    const parsed = parseThresholds(request.body);
    if (!parsed.ok) return reply.code(400).send({ error: "bad_threshold" });
    const t = parsed.value;
    try {
      await db.query(
        `INSERT INTO control_plane.owner_alert_settings (singleton, trip_daily_usd, account_daily_usd, backup_rate_percent, changed_by, changed_at)
         VALUES (true, $1, $2, $3, $4, $5)
         ON CONFLICT (singleton) DO UPDATE SET trip_daily_usd = EXCLUDED.trip_daily_usd, account_daily_usd = EXCLUDED.account_daily_usd,
           backup_rate_percent = EXCLUDED.backup_rate_percent, changed_by = EXCLUDED.changed_by, changed_at = EXCLUDED.changed_at`,
        [t.tripDailyUsd, t.accountDailyUsd, t.backupRatePercent, who.owner.id, new Date(now())],
      );
      // Zero is "off", as it is on the way in: the audit row has numbers only.
      await audit("owner.alerts.settings", who.owner.id, "thresholds", { ...via(who), tripDailyUsd: t.tripDailyUsd ?? 0, accountDailyUsd: t.accountDailyUsd ?? 0, backupRatePercent: t.backupRatePercent ?? 0 });
      return await alertsBody(db, ctx.alerts, now());
    } catch (error) { return unavailable(reply, error); }
  });
}
