/**
 * The owner dashboard's live view (slice S4, docs/specs/sprint-10/x-owner-dashboard.md section C): what is being said on each trip and
 * through which channel, what changed on each trip, and whether the relay, the gateways and the WhatsApp bridge are up. Served as a
 * server-sent stream (`GET /v1/owner/live`) and as one snapshot (`GET /v1/owner/live/snapshot`). Mounted only when OWNER_LIVE_ENABLED=1
 * (owner-live-health.ts); off, both paths answer the same 404 as any path that was never there.
 *
 * NOTHING HERE CARRIES WHAT A PERSON SAID OR WHO THEY ARE. A stream event is BUILT FIELD BY FIELD from the columns below, never spread
 * from a row, so a column added to a table later cannot reach the wire by accident. The vocabulary is ids (a trip id, a release id, a
 * sequence number), closed words (a channel, a direction, an event type and outcome from the assistant-event contract, a lifecycle state),
 * counts and times. No message text, no sender, name, phone number, chat id, WhatsApp alias or Hermes profile name exists in any table
 * this file reads from; the one text it serves is a trip's slug, in the SNAPSHOT only (the owner's /v1/owner/trips already serves it, to
 * tell one trip from another), never on the stream. test/owner-live-leak.test.ts seeds sentinels in every place such a value rests and
 * reads the raw bytes of both.
 *
 * ONE POLLER PER PROCESS, NOT ONE QUERY LOOP PER SUBSCRIBER, AND NO CONNECTION HELD. The relay and the API are separate processes that
 * share only the database. Two fan-outs were weighed:
 *   - LISTEN/NOTIFY needs one connection held for ever per API process, outside the pool's accounting, and a notification missed while
 *     that connection is down is gone: the relay would also have to NOTIFY after every flush. The cursor below needs a replay path anyway.
 *   - Polling a cursor needs no change to the relay's write path, replays by the same query, and costs one short statement a second.
 * So: ONE shared timer per API process, which runs while at least one stream is open and stops 30 s after the last one closes. Each tick
 * borrows ONE pooled connection for a bounded transaction (statement and lock timeouts, owner-live-health.ts `withBoundedClient`), reads,
 * and gives it back, whatever the number of subscribers; a tick never starts while the last one is still running; and the number of
 * streams is capped. A stream holds no database connection between ticks. The cost is latency: the relay flushes its queue every 2 s and
 * this reads every second, so a message shows within ~3 s (AC-7 asks for 5).
 *
 * THE CURSOR IS `assistant_events.seq`, assigned by the database at insert, and ONLY MESSAGE EVENTS CARRY AN `id:`. A reconnecting
 * EventSource sends it back as Last-Event-ID and gets what it missed from the table (bounded: more than REPLAY_MAX rows, or a cursor
 * ahead of the table, is a `resync` event and the page reloads the snapshot). Trip changes and health are state, not history: they have no
 * id, and a reconnect gets the current health at once and the page refetches the snapshot for the timeline. WHY A LOWER `seq` CANNOT
 * COMMIT AFTER A HIGHER ONE AND BE MISSED: the rows the stream surfaces (MESSAGE_TYPES) are written only by the relay's emitter, which
 * has ONE write outstanding at a time (analytics/emitter.ts), so they commit in `seq` order; the Hermes ingest route writes the same
 * table concurrently, but only `tool_call_completed` rows, which are not surfaced. The cursor advances to the last SURFACED row it
 * read and never to the table's head, so a row of the other writer committing early cannot move it past an uncommitted one.
 */
import type { FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import { EVENT_TYPES, OUTCOMES, type EventType, type Outcome, PLATFORMS } from "./analytics/contract.js";
import { sha256, type OwnerAuditAction } from "./owner-auth.js";
import { ACTIVE_STATES_SQL } from "./owner-queries.js";
import { RELAY_HEALTH_STALE_MS, withBoundedClient } from "./owner-live-health.js";
import { structuredLog } from "./redaction.js";
import { NOT_RETIRED_SQL } from "./trip-retirement.js";

export const LIVE_POLL_MS = 1_000;
export const LIVE_HEARTBEAT_MS = 15_000;
export const LIVE_IDLE_STOP_MS = 30_000;
export const LIVE_MAX_STREAMS = 20;
export const REPLAY_MAX = 500;
/** A stream whose socket has this many bytes queued is not reading: it is closed, and its page reconnects with its cursor. */
const MAX_QUEUED_BYTES = 1_000_000;
const QUERY_MS = 5_000;
const CHANGE_OVERLAP_MS = 10_000;
const KNOWN_CHANGES_MAX = 2_000;

export const LIVE_CHANNELS = [...PLATFORMS, "unknown"] as const;
export type LiveChannel = (typeof LIVE_CHANNELS)[number];

/** The event types that are a message in or a message out. Everything else the table holds (judge verdicts, tool outcomes, level changes) is not a message. */
export const MESSAGE_TYPES = ["ignored_not_addressed", "request_forwarded", "request_to_relay", "turn_lost", "reply_sent"] as const satisfies readonly EventType[];

/**
 * WHO spoke, as a role and never a person. It is the assistant event's own `requester_role` (analytics/contract.ts `requesterRoleOf`: the
 * sender's `trip_person_links.role` on that trip, `unknown` when the sender is not linked, never a guess) under the owner's words:
 * organizer (and secondary organizer) -> organizer, participant -> member, anything else -> unknown. No new recorded fact: the relay
 * already resolves this per message. A reply is the companion, not a person: its role is null. A web chat member is always `unknown`
 * today, because the control plane has no link record for a site's room members (relay/web/poller.ts `resolvePerson`).
 */
export const LIVE_ROLES = ["organizer", "member", "unknown"] as const;
export type LiveRole = (typeof LIVE_ROLES)[number];
export function liveRoleOf(requesterRole: string | null): LiveRole {
  return requesterRole === "organizer" ? "organizer" : requesterRole === "participant" ? "member" : "unknown";
}

export interface LiveMessage {
  seq: number;
  at: string;
  trip: string;
  channel: LiveChannel;
  direction: "in" | "out";
  /** The sender's role on the trip for a message in; null for a reply (the companion is not a person). */
  role: LiveRole | null;
  kind: EventType;
  outcome: Outcome;
}

export type LiveChange =
  | { kind: "lifecycle"; at: string; trip: string; state: string; suspended: boolean }
  | { kind: "plan_change"; at: string; trip: string }
  | { kind: "release_rolled"; at: string; trip: string; from: string | null; to: string; result: "running" | "ok" | "failed"; failedStep: string | null }
  | { kind: "admin_action"; at: string; trip: string; action: "suspend" | "resume" | "retry" | "clear" }
  /** A feature switch changed (`feature_switch_history`). `trip` is the trip id for the `trip` scope and null for `all_trips` and `new_trips`. No `by`. */
  | { kind: "switch_changed"; at: string; trip: string | null; switch: string; on: boolean; scope: "trip" | "all_trips" | "new_trips" };

export type HealthStatus = "ok" | "degraded" | "down" | "stale" | "unknown";
export interface LiveHealth {
  at: string;
  relay: { status: HealthStatus; state: string | null; observedAt: string | null };
  whatsappBridge: { status: HealthStatus; state: string | null; observedAt: string | null };
  gateways: { status: HealthStatus; running: number; stopped: number; duplicate: number; absent: number; unobserved: number; wantedButNotRunning: number; failing: number; lastSweepAt: string | null };
  database: { status: HealthStatus };
  /** Whether messages are arriving at all: the live view's own source. `silent` with the view on means the relay is not recording (ASSISTANT_EVENTS_ENABLED). */
  events: { status: HealthStatus; lastEventAt: string | null };
  /** The relay's last document store check, in codes (never a path): null when the relay never recorded one, or this database does not have the columns. */
  documentStore: { state: string; reason: string | null; at: string } | null;
  /** System-started sends the relay refused because that service is off, per UTC day (counts only): null when the table cannot be read. Zeros are an answer. */
  systemSendRefusals: { today: number; last7Days: number; byChannel: Array<{ channel: string; today: number; last7Days: number }> } | null;
}

export interface RoleCounts { organizer: number; member: number; unknown: number }

export interface ChannelActivity {
  channel: LiveChannel;
  lastInAt: string | null;
  lastOutAt: string | null;
  in5m: number;
  out5m: number;
  inToday: number;
  outToday: number;
  /** The messages in, split by the sender's role (they add up to in5m and inToday). Messages out have no role. */
  in5mByRole: RoleCounts;
  inTodayByRole: RoleCounts;
}

export interface LiveTripRow {
  id: string;
  slug: string;
  state: string;
  release: { id: string; revision: string; status: string } | null;
  /** Any message on any channel in the last five minutes. */
  activeNow: boolean;
  lastMessageAt: string | null;
  channels: ChannelActivity[];
}

export interface LiveSnapshot {
  generatedAt: string;
  /** The stream cursor at the moment of this read: connect the stream with `?after=<cursor>` and nothing between the two is lost. */
  cursor: number;
  /** "Today" and "the last five minutes" are counted from these instants. Today is the UTC day: the events carry no trip time zone. */
  windows: { fiveMinutesSince: string; todaySince: string };
  trips: LiveTripRow[];
  changes: LiveChange[];
  /** The slug, by id, of each trip that changed in the last day and is not retired: `trips` holds the active ones only. */
  tripSlugs: Record<string, string>;
  health: LiveHealth;
}

const iso = (value: Date | null | undefined): string | null => (value ? value.toISOString() : null);
const OUTCOME_SET = new Set<string>(OUTCOMES);
const TYPE_SET = new Set<string>(EVENT_TYPES);
const TRIP_ID = /^trip_[A-Za-z0-9]{8,64}$/;

/** Builds the wire shape from a row, field by field. A value outside the closed vocabularies drops the event: a count is lost, never a leak. */
export function messageFromRow(row: { seq: string | number; occurred_at: Date; trip_id: string | null; platform: string | null; event_type: string; outcome: string; requester_role: string | null }): LiveMessage | null {
  if (!row.trip_id || !TRIP_ID.test(row.trip_id) || !TYPE_SET.has(row.event_type) || !OUTCOME_SET.has(row.outcome)) return null;
  const channel: LiveChannel = row.platform && (PLATFORMS as readonly string[]).includes(row.platform) ? (row.platform as LiveChannel) : "unknown";
  return {
    seq: Number(row.seq),
    at: row.occurred_at.toISOString(),
    trip: row.trip_id,
    channel,
    direction: row.event_type === "reply_sent" ? "out" : "in",
    role: row.event_type === "reply_sent" ? null : liveRoleOf(row.requester_role),
    kind: row.event_type as EventType,
    outcome: row.outcome as Outcome,
  };
}

// ── Reads ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

type Client = Pick<pg.PoolClient, "query">;

async function messagesAfter(client: Client, after: number, limit: number, upTo?: number): Promise<LiveMessage[]> {
  const result = await client.query<{ seq: string; occurred_at: Date; trip_id: string | null; platform: string | null; event_type: string; outcome: string; requester_role: string | null }>(
    `SELECT seq, occurred_at, trip_id, platform, event_type, outcome, requester_role
       FROM control_plane.assistant_events
      WHERE seq > $1 AND ($3::bigint IS NULL OR seq <= $3) AND event_type = ANY($2::text[])
      ORDER BY seq LIMIT $4`,
    [after, [...MESSAGE_TYPES], upTo ?? null, limit],
  );
  return result.rows.flatMap((row) => { const message = messageFromRow(row); return message ? [message] : []; });
}

async function headSeq(client: Client): Promise<number> {
  const result = await client.query<{ head: string | null }>("SELECT max(seq)::text AS head FROM control_plane.assistant_events");
  return Number(result.rows[0]?.head ?? 0);
}

const ADMIN_ACTIONS: Record<string, "suspend" | "resume" | "retry" | "clear"> = {
  "admin.suspend_trip": "suspend", "admin.resume_trip": "resume", "admin.retry_trip": "retry", "operator.clear_trip": "clear",
};

/** Trip changes since `since`, from the tables that already record them. Each carries a `key` so an overlapping read is not delivered twice. */
async function changesSince(client: Client, since: Date, limit: number): Promise<Array<{ key: string; change: LiveChange }>> {
  const out: Array<{ key: string; change: LiveChange }> = [];
  // An admin action, from the audit table. Only the action's NAME and the trip it names are read: `actor_ref` (an operator or a user id)
  // and `evidence` (a suspend carries its free-text reason) are never selected. A refused attempt (`ok: false`) is not a change.
  const audit = await client.query<{ id: string; action: string; target_ref: string; occurred_at: Date }>(
    `SELECT id, action, target_ref, occurred_at FROM control_plane.audit_events
      WHERE occurred_at > $1 AND action = ANY($2::text[]) AND target_ref ~ '^trip_[A-Za-z0-9]{8,64}$'
        AND (evidence->>'ok') IS DISTINCT FROM 'false'
      ORDER BY occurred_at LIMIT $3`,
    [since, Object.keys(ADMIN_ACTIONS), limit],
  );
  for (const row of audit.rows) {
    const action = ADMIN_ACTIONS[row.action];
    if (action) out.push({ key: `audit:${row.id}`, change: { kind: "admin_action", at: row.occurred_at.toISOString(), trip: row.target_ref, action } });
  }
  // A feature switch changed. `changed_by` (a person's digest) is never selected: the change is the switch, its value and its scope.
  const switches = await client.query<{ id: string; switch: string; scope: string; trip_id: string | null; new_enabled: boolean; changed_at: Date }>(
    `SELECT id, switch, scope, trip_id, new_enabled, changed_at FROM control_plane.feature_switch_history
      WHERE changed_at > $1 AND scope IN ('trip', 'all_trips', 'new_trips') AND switch ~ '^[a-z][a-z0-9_]{2,40}$'
        AND (trip_id IS NULL OR trip_id ~ '^trip_[A-Za-z0-9]{8,64}$')
      ORDER BY changed_at LIMIT $2`,
    [since, limit],
  );
  for (const row of switches.rows) {
    out.push({ key: `switch:${row.id}`, change: { kind: "switch_changed", at: row.changed_at.toISOString(), trip: row.trip_id, switch: row.switch, on: row.new_enabled, scope: row.scope as "trip" | "all_trips" | "new_trips" } });
  }
  // A release rolled to a trip: when the rollout started, and again when it closed.
  const rollouts = await client.query<{ id: string; trip_id: string; from_release_id: string | null; to_release_id: string; result: "running" | "ok" | "failed"; failed_step: string | null; at: Date }>(
    `SELECT id, trip_id, from_release_id, to_release_id, result, failed_step, GREATEST(started_at, COALESCE(finished_at, started_at)) AS at
       FROM control_plane.trip_rollouts
      WHERE GREATEST(started_at, COALESCE(finished_at, started_at)) > $1
      ORDER BY at LIMIT $2`,
    [since, limit],
  );
  for (const row of rollouts.rows) {
    out.push({ key: `rollout:${row.id}:${row.result}`, change: { kind: "release_rolled", at: row.at.toISOString(), trip: row.trip_id, from: row.from_release_id, to: row.to_release_id, result: row.result, failedStep: row.failed_step } });
  }
  // A plan change the group was told about: one outbox row per audience binding, so a minute of one trip is one change.
  const plans = await client.query<{ trip_id: string; at: Date }>(
    `SELECT trip_id, date_trunc('minute', created_at) AS at, count(*) FROM control_plane.notification_outbox
      WHERE notification_type = 'trip_plan_changed' AND trip_id IS NOT NULL AND created_at > $1
      GROUP BY trip_id, date_trunc('minute', created_at) ORDER BY at LIMIT $2`,
    [since, limit],
  );
  for (const row of plans.rows) out.push({ key: `plan:${row.trip_id}:${row.at.toISOString()}`, change: { kind: "plan_change", at: row.at.toISOString(), trip: row.trip_id } });
  return out.sort((a, b) => a.change.at.localeCompare(b.change.at));
}

async function tripStates(client: Client, since: Date | null, limit: number): Promise<Array<{ id: string; state: string; suspended: boolean; updatedAt: Date }>> {
  const result = await client.query<{ id: string; lifecycle_state: string; suspended: boolean; updated_at: Date }>(
    `SELECT t.id, t.lifecycle_state, (t.suspended_at IS NOT NULL) AS suspended, t.updated_at
       FROM control_plane.trips t WHERE ${NOT_RETIRED_SQL} AND ($1::timestamptz IS NULL OR t.updated_at > $1) ORDER BY t.updated_at LIMIT $2`,
    [since, limit],
  );
  return result.rows.map((r) => ({ id: r.id, state: r.lifecycle_state, suspended: r.suspended, updatedAt: r.updated_at }));
}

export async function readHealth(client: Client, now: Date): Promise<LiveHealth> {
  // The age is computed by the database, against its own clock: the relay stamps `observed_at` with `now()` there too, so no two hosts' clocks are compared.
  const beats = await client.query<{ component: string; state: string; observed_at: Date; age_ms: string }>(
    "SELECT component, state, observed_at, (extract(epoch FROM (now() - observed_at)) * 1000)::bigint AS age_ms FROM control_plane.relay_health",
  );
  const beat = (component: string) => beats.rows.find((r) => r.component === component);
  const relayRow = beat("relay");
  const relayAge = relayRow ? Number(relayRow.age_ms) : null;
  const relay: LiveHealth["relay"] = !relayRow
    ? { status: "unknown", state: null, observedAt: null }
    : { status: relayAge! > RELAY_HEALTH_STALE_MS ? "stale" : "ok", state: relayRow.state, observedAt: relayRow.observed_at.toISOString() };
  const bridgeRow = beat("whatsapp_bridge");
  const bridgeAge = bridgeRow ? Number(bridgeRow.age_ms) : null;
  const whatsappBridge: LiveHealth["whatsappBridge"] = !bridgeRow
    ? { status: "unknown", state: null, observedAt: null }
    // A bridge whose own heartbeat is stale says nothing about the bridge: the relay that reports it is the thing that stopped.
    : { status: bridgeAge! > RELAY_HEALTH_STALE_MS ? "stale" : bridgeRow.state === "connected" ? "ok" : "down", state: bridgeRow.state, observedAt: bridgeRow.observed_at.toISOString() };

  const gateways = await client.query<{ running: number; stopped: number; duplicate: number; absent: number; unobserved: number; wanted_not_running: number; failing: number }>(
    `SELECT count(*) FILTER (WHERE observed = 'running')::int AS running, count(*) FILTER (WHERE observed = 'stopped')::int AS stopped,
            count(*) FILTER (WHERE observed = 'duplicate')::int AS duplicate, count(*) FILTER (WHERE observed = 'absent')::int AS absent,
            count(*) FILTER (WHERE observed IS NULL)::int AS unobserved,
            count(*) FILTER (WHERE desired = 'running' AND observed IS DISTINCT FROM 'running')::int AS wanted_not_running,
            count(*) FILTER (WHERE failures > 0)::int AS failing
       FROM control_plane.companion_gateways WHERE kind = 'companion'`,
  );
  const sweep = await client.query<{ at: Date | null }>("SELECT max(occurred_at) AS at FROM control_plane.companion_gateway_events WHERE event = 'SWEEP'");
  const g = gateways.rows[0]!;
  const lastSweep = sweep.rows[0]?.at ?? null;
  const gatewayStatus: HealthStatus = lastSweep === null && g.running + g.stopped + g.duplicate + g.absent + g.unobserved === 0
    ? "unknown"
    : g.duplicate > 0 || g.wanted_not_running > 0 || g.failing > 0 ? "degraded" : "ok";

  const documentStore = await readDocumentStore(client);
  const systemSendRefusals = await readSystemSendRefusals(client);
  const last = await client.query<{ at: Date | null }>(
    "SELECT max(occurred_at) AS at FROM control_plane.assistant_events WHERE event_type = ANY($1::text[])", [[...MESSAGE_TYPES]],
  );
  const lastEvent = last.rows[0]?.at ?? null;
  return {
    at: now.toISOString(),
    relay,
    whatsappBridge,
    gateways: {
      status: gatewayStatus, running: g.running, stopped: g.stopped, duplicate: g.duplicate, absent: g.absent, unobserved: g.unobserved,
      wantedButNotRunning: g.wanted_not_running, failing: g.failing, lastSweepAt: iso(lastSweep),
    },
    database: { status: "ok" },
    // "unknown", not "down": a quiet hour is normal. The page words it; this only reports how old the newest message is.
    events: { status: lastEvent === null ? "unknown" : "ok", lastEventAt: iso(lastEvent) },
    documentStore,
    systemSendRefusals,
  };
}

/**
 * The document store's last recorded check (F7, section 6). Read through `to_jsonb(row)` so a database that has not had the migration
 * answers null instead of failing on a missing column: an error inside this transaction would spoil every later read in it. A value that
 * is not a code (a state word or a reason that does not look like one) is not shown.
 */
async function readDocumentStore(client: Client): Promise<LiveHealth["documentStore"]> {
  const result = await client.query<{ j: Record<string, unknown> }>("SELECT to_jsonb(h) AS j FROM control_plane.relay_health h WHERE component = 'relay'");
  const j = result.rows[0]?.j;
  const state = j?.document_store_state;
  const reason = j?.document_store_reason ?? null;
  const at = j?.document_store_checked_at;
  if (typeof state !== "string" || !/^[a-z][a-z_]{1,23}$/.test(state) || typeof at !== "string") return null;
  if (reason !== null && (typeof reason !== "string" || !/^[A-Z][A-Z_]{1,39}$/.test(reason))) return null;
  const when = new Date(at);
  if (Number.isNaN(when.getTime())) return null;
  return { state, reason, at: when.toISOString() };
}

/**
 * Refused system sends: today (UTC) and the last seven UTC days including today, in total and per channel. `byChannel` lists the
 * channels that have a count in those seven days, in the order telegram, whatsapp, web, other. The day is the database's own. Null when
 * the table is not there (an older database): `to_regclass` answers without raising, so the transaction stays usable.
 */
async function readSystemSendRefusals(client: Client): Promise<LiveHealth["systemSendRefusals"]> {
  const exists = await client.query<{ ok: boolean }>("SELECT to_regclass('control_plane.system_send_refusals') IS NOT NULL AS ok");
  if (!exists.rows[0]?.ok) return null;
  const rows = await client.query<{ channel: string; today: string; last7: string }>(
    `SELECT channel,
            COALESCE(sum(count) FILTER (WHERE day = (now() AT TIME ZONE 'utc')::date), 0)::text AS today,
            COALESCE(sum(count), 0)::text AS last7
       FROM control_plane.system_send_refusals
      WHERE day > (now() AT TIME ZONE 'utc')::date - 7 AND day <= (now() AT TIME ZONE 'utc')::date
      GROUP BY channel`,
  );
  const order = ["telegram", "whatsapp", "web", "other"];
  const byChannel = rows.rows
    .map((r) => ({ channel: order.includes(r.channel) ? r.channel : "other", today: Number(r.today), last7Days: Number(r.last7) }))
    .reduce<Array<{ channel: string; today: number; last7Days: number }>>((acc, row) => {
      const same = acc.find((a) => a.channel === row.channel);
      if (same) { same.today += row.today; same.last7Days += row.last7Days; } else acc.push(row);
      return acc;
    }, [])
    .sort((a, b) => order.indexOf(a.channel) - order.indexOf(b.channel));
  return {
    today: byChannel.reduce((n, c) => n + c.today, 0),
    last7Days: byChannel.reduce((n, c) => n + c.last7Days, 0),
    byChannel,
  };
}

export async function buildSnapshot(db: Pick<pg.Pool, "connect">, now: Date): Promise<LiveSnapshot> {
  const fiveMinutesSince = new Date(now.getTime() - 5 * 60_000);
  const todaySince = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  return withBoundedClient(db, QUERY_MS, async (client) => {
    const cursor = await headSeq(client);
    const trips = await client.query<{ id: string; slug: string; lifecycle_state: string; rel_id: string | null; rel_rev: string | null; rel_status: string | null }>(
      `SELECT t.id, t.slug, t.lifecycle_state, r.id AS rel_id, left(r.source_revision, 12) AS rel_rev, r.status AS rel_status
         FROM control_plane.trips t LEFT JOIN control_plane.releases r ON r.id = t.current_release_id
        WHERE ${NOT_RETIRED_SQL} AND t.lifecycle_state IN ${ACTIVE_STATES_SQL} AND t.suspended_at IS NULL
        ORDER BY t.created_at, t.id LIMIT 500`,
    );
    const ids = trips.rows.map((r) => r.id);
    const activity = await client.query<{
      trip_id: string; channel: string; last_in: Date | null; last_out: Date | null; in_5m: number; out_5m: number; in_today: number; out_today: number;
      in5_org: number; in5_mem: number; in5_unk: number; ind_org: number; ind_mem: number; ind_unk: number;
    }>(
      `SELECT trip_id, COALESCE(platform, 'unknown') AS channel,
              max(occurred_at) FILTER (WHERE event_type <> 'reply_sent') AS last_in,
              max(occurred_at) FILTER (WHERE event_type = 'reply_sent' AND outcome = 'reply_delivered') AS last_out,
              count(*) FILTER (WHERE event_type <> 'reply_sent' AND occurred_at > $2)::int AS in_5m,
              count(*) FILTER (WHERE event_type = 'reply_sent' AND outcome = 'reply_delivered' AND occurred_at > $2)::int AS out_5m,
              count(*) FILTER (WHERE event_type <> 'reply_sent' AND occurred_at >= $3)::int AS in_today,
              count(*) FILTER (WHERE event_type = 'reply_sent' AND outcome = 'reply_delivered' AND occurred_at >= $3)::int AS out_today,
              count(*) FILTER (WHERE event_type <> 'reply_sent' AND occurred_at > $2 AND requester_role = 'organizer')::int AS in5_org,
              count(*) FILTER (WHERE event_type <> 'reply_sent' AND occurred_at > $2 AND requester_role = 'participant')::int AS in5_mem,
              count(*) FILTER (WHERE event_type <> 'reply_sent' AND occurred_at > $2 AND requester_role IS DISTINCT FROM 'organizer' AND requester_role IS DISTINCT FROM 'participant')::int AS in5_unk,
              count(*) FILTER (WHERE event_type <> 'reply_sent' AND occurred_at >= $3 AND requester_role = 'organizer')::int AS ind_org,
              count(*) FILTER (WHERE event_type <> 'reply_sent' AND occurred_at >= $3 AND requester_role = 'participant')::int AS ind_mem,
              count(*) FILTER (WHERE event_type <> 'reply_sent' AND occurred_at >= $3 AND requester_role IS DISTINCT FROM 'organizer' AND requester_role IS DISTINCT FROM 'participant')::int AS ind_unk
         FROM control_plane.assistant_events
        WHERE trip_id = ANY($1::text[]) AND event_type = ANY($4::text[]) AND occurred_at > now() - interval '90 days'
        GROUP BY trip_id, COALESCE(platform, 'unknown')`,
      [ids, fiveMinutesSince, todaySince, [...MESSAGE_TYPES]],
    );
    const byTrip = new Map<string, ChannelActivity[]>();
    for (const row of activity.rows) {
      const list = byTrip.get(row.trip_id) ?? [];
      list.push({ channel: row.channel as LiveChannel, lastInAt: iso(row.last_in), lastOutAt: iso(row.last_out), in5m: row.in_5m, out5m: row.out_5m, inToday: row.in_today, outToday: row.out_today,
        in5mByRole: { organizer: row.in5_org, member: row.in5_mem, unknown: row.in5_unk },
        inTodayByRole: { organizer: row.ind_org, member: row.ind_mem, unknown: row.ind_unk } });
      byTrip.set(row.trip_id, list);
    }
    const rows: LiveTripRow[] = trips.rows.map((t) => {
      const channels = (byTrip.get(t.id) ?? []).sort((a, b) => LIVE_CHANNELS.indexOf(a.channel) - LIVE_CHANNELS.indexOf(b.channel));
      const stamps = channels.flatMap((c) => [c.lastInAt, c.lastOutAt]).filter((v): v is string => v !== null).sort();
      return {
        id: t.id, slug: t.slug, state: t.lifecycle_state,
        release: t.rel_id ? { id: t.rel_id, revision: t.rel_rev ?? "", status: t.rel_status ?? "" } : null,
        activeNow: channels.some((c) => c.in5m + c.out5m > 0),
        lastMessageAt: stamps.length ? stamps[stamps.length - 1]! : null,
        channels,
      };
    }).sort((a, b) => Number(b.activeNow) - Number(a.activeNow) || (b.lastMessageAt ?? "").localeCompare(a.lastMessageAt ?? "") || a.id.localeCompare(b.id));
    const changesFrom = new Date(now.getTime() - 24 * 3_600_000);
    const changes = (await changesSince(client, changesFrom, 100)).map((c) => c.change);
    const changedIds = [...new Set(changes.map((c) => c.trip).filter((id): id is string => id !== null))];
    // A trip whose state moved is named too: the stream announces that move, and this list of changes does not hold it. A retired trip
    // is not named, as on the Trips page (`/v1/owner/trips`), so this serves no slug that page does not.
    const named = await client.query<{ id: string; slug: string }>(
      `SELECT t.id, t.slug FROM control_plane.trips t
        WHERE ${NOT_RETIRED_SQL} AND (t.id = ANY($1::text[]) OR t.updated_at > $2)
        ORDER BY (t.id = ANY($1::text[])) DESC, t.updated_at DESC LIMIT 600`,
      [changedIds, changesFrom],
    );
    const tripSlugs = Object.fromEntries(named.rows.map((r) => [r.id, r.slug]));
    const health = await readHealth(client, now);
    return { generatedAt: now.toISOString(), cursor, windows: { fiveMinutesSince: fiveMinutesSince.toISOString(), todaySince: todaySince.toISOString() }, trips: rows, changes, tripSlugs, health };
  }, true);
}

// ── The feed ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────

export function frame(event: string, data: unknown, id?: number): string {
  // JSON.stringify never emits a raw newline, so one `data:` line is always enough and the data cannot inject a field.
  return `${id !== undefined ? `id: ${id}\n` : ""}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/** What the feed needs of one open stream. */
export interface LiveSink {
  write(chunk: string): void;
  /** Bytes the socket has not yet taken. */
  queued(): number;
  end(): void;
}

interface Subscriber {
  sink: LiveSink;
  replaying: boolean;
  buffer: LiveMessage[];
  closed: boolean;
}

export interface LiveFeedOptions {
  db: Pick<pg.Pool, "connect">;
  log?: (line: string) => void;
  now?: () => number;
  pollMs?: number;
  idleStopMs?: number;
  maxStreams?: number;
}

export class LiveFeed {
  private readonly db: Pick<pg.Pool, "connect">;
  private readonly log: (line: string) => void;
  private readonly now: () => number;
  private readonly pollMs: number;
  private readonly idleStopMs: number;
  readonly maxStreams: number;
  private readonly subs = new Set<Subscriber>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private idleSince: number | null = null;
  private ticking = false;
  private tickCount = 0;
  private cursor = 0;
  private changesSinceAt = new Date(0);
  private readonly knownChanges = new Set<string>();
  private readonly lifecycle = new Map<string, string>();
  private lastHealthJson = "";
  private lastHealth: LiveHealth | null = null;
  private closed = false;
  private failing = false;
  /** False while no stream is open: the timer idles then (a tick with nobody to tell reads nothing), so `cursor` is behind the table until the next stream joins. */
  private cursorCurrent = false;

  constructor(options: LiveFeedOptions) {
    this.db = options.db;
    this.log = options.log ?? (() => {});
    this.now = options.now ?? Date.now;
    this.pollMs = options.pollMs ?? LIVE_POLL_MS;
    this.idleStopMs = options.idleStopMs ?? LIVE_IDLE_STOP_MS;
    this.maxStreams = options.maxStreams ?? LIVE_MAX_STREAMS;
  }

  get size(): number { return this.subs.size; }
  get running(): boolean { return this.timer !== null; }
  /** The newest message sequence number this feed has read. */
  get position(): number { return this.cursor; }

  /**
   * Opens a stream: replays what `after` missed (from the table, at most REPLAY_MAX rows), then joins the live fan-out with no gap and no
   * repeat. `after` null is a fresh connection: it gets the current health and then only what happens next.
   */
  async subscribe(sink: LiveSink, after: number | null): Promise<{ resumed: boolean; resync: boolean; cursor: number } | null> {
    if (this.closed || this.subs.size >= this.maxStreams) return null;
    const sub: Subscriber = { sink, replaying: true, buffer: [], closed: false };
    this.subs.add(sub);
    this.idleSince = null;
    try {
      await this.ensureStarted();
      if (!this.cursorCurrent) {
        // Nobody was listening, so nothing was read: catch the cursor up to the table. What happened meanwhile is not lost to a stream that
        // asks for it: its own replay below reads from its `after` to this point, from the table.
        // The trip changes are state too: those of the quiet gap are not announced as if they were happening now (the snapshot has them).
        const head = await withBoundedClient(this.db, QUERY_MS, async (client) => {
          for (const t of await tripStates(client, null, 100_000)) this.lifecycle.set(t.id, `${t.state}|${t.suspended}`);
          return headSeq(client);
        }, true);
        this.cursor = Math.max(this.cursor, head);
        this.changesSinceAt = new Date(this.now());
        this.cursorCurrent = true;
      }
      const joinedAt = this.cursor;
      let resync = false;
      let resumed = false;
      if (after !== null) {
        if (after > joinedAt) resync = true; // a cursor from a different database, or one the table has been reset under
        else if (after < joinedAt) {
          const missed = await withBoundedClient(this.db, QUERY_MS, (client) => messagesAfter(client, after, REPLAY_MAX + 1, joinedAt), true);
          if (missed.length > REPLAY_MAX) resync = true;
          else {
            resumed = true;
            for (const message of missed) sink.write(frame("message", message, message.seq));
          }
        } else resumed = true;
      }
      // What the poller broadcast while this stream was replaying, minus what the replay already sent.
      for (const message of sub.buffer) if (message.seq > joinedAt) sink.write(frame("message", message, message.seq));
      sub.buffer = [];
      sub.replaying = false;
      // The current health, read now: the poller's copy can be five seconds old, and a page that connects should not open on yesterday's word.
      const health = await withBoundedClient(this.db, QUERY_MS, (client) => readHealth(client, new Date(this.now())), true);
      this.lastHealth = health;
      this.lastHealthJson = JSON.stringify({ ...health, at: "" });
      sink.write(frame("health", health));
      return { resumed, resync, cursor: joinedAt };
    } catch (error) {
      this.unsubscribe(sink);
      throw error;
    }
  }

  unsubscribe(sink: LiveSink): void {
    for (const sub of this.subs) if (sub.sink === sink) { sub.closed = true; this.subs.delete(sub); }
    if (this.subs.size === 0) { this.idleSince = this.now(); this.cursorCurrent = false; }
  }

  /** Ends every stream and stops the timer. The app's onClose hook calls it, or `app.close()` would wait on the open sockets for ever. */
  close(): void {
    this.closed = true;
    for (const sub of [...this.subs]) { sub.closed = true; try { sub.sink.end(); } catch { /* the socket is already gone */ } }
    this.subs.clear();
    this.stopTimer();
  }

  private async ensureStarted(): Promise<void> {
    if (this.timer) return;
    // Starting reads the head ONCE: the feed shows what happens from now, and a reconnecting stream replays its own gap from the table.
    await withBoundedClient(this.db, QUERY_MS, async (client) => {
      this.cursor = await headSeq(client);
      this.cursorCurrent = true;
      this.changesSinceAt = new Date(this.now());
      for (const t of await tripStates(client, null, 100_000)) this.lifecycle.set(t.id, `${t.state}|${t.suspended}`);
      this.lastHealth = await readHealth(client, new Date(this.now()));
      this.lastHealthJson = JSON.stringify({ ...this.lastHealth, at: "" });
    }, true);
    if (this.timer || this.closed) return;
    this.tickCount = 0;
    this.timer = setInterval(() => { void this.tick(); }, this.pollMs);
    this.timer.unref?.();
  }

  private stopTimer(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private broadcast(chunk: string, message?: LiveMessage): void {
    for (const sub of [...this.subs]) {
      if (message && sub.replaying) { sub.buffer.push(message); if (sub.buffer.length > REPLAY_MAX * 2) this.drop(sub); continue; }
      if (sub.replaying) continue;
      if (sub.sink.queued() > MAX_QUEUED_BYTES) { this.drop(sub); continue; }
      try { sub.sink.write(chunk); } catch { this.drop(sub); }
    }
  }

  /** A stream that cannot keep up is closed; EventSource reconnects with the last id it had and the table replays the rest. */
  private drop(sub: Subscriber): void {
    sub.closed = true;
    this.subs.delete(sub);
    try { sub.sink.end(); } catch { /* gone */ }
  }

  /** One round. Never overlaps itself, never throws; a failure is logged once per run of failures and the next tick tries again. */
  private async tick(): Promise<void> {
    if (this.ticking || this.closed) return;
    if (this.subs.size === 0) {
      if (this.idleSince !== null && this.now() - this.idleSince >= this.idleStopMs) this.stopTimer();
      return;
    }
    this.ticking = true;
    this.tickCount += 1;
    try {
      const now = new Date(this.now());
      const everyThird = this.tickCount % 3 === 0;
      const everyFifth = this.tickCount % 5 === 0;
      const result = await withBoundedClient(this.db, QUERY_MS, async (client) => {
        // Up to five full batches in one tick (a burst), then the rest on the next.
        const messages: LiveMessage[] = [];
        let from = this.cursor;
        for (let batch = 0; batch < 5; batch += 1) {
          const got = await messagesAfter(client, from, REPLAY_MAX);
          if (got.length === 0) break;
          messages.push(...got);
          from = got[got.length - 1]!.seq;
          if (got.length < REPLAY_MAX) break;
        }
        const changes = everyThird ? await changesSince(client, new Date(this.changesSinceAt.getTime() - CHANGE_OVERLAP_MS), 200) : [];
        const states = everyThird ? await tripStates(client, new Date(this.changesSinceAt.getTime() - CHANGE_OVERLAP_MS), 500) : [];
        const health = everyFifth ? await readHealth(client, now) : null;
        return { messages, changes, states, health };
      }, true);
      if (this.failing) { this.failing = false; this.log(structuredLog("info", "owner_live.poll_recovered", {})); }

      for (const message of result.messages) {
        this.cursor = Math.max(this.cursor, message.seq);
        this.broadcast(frame("message", message, message.seq), message);
      }
      const fresh: LiveChange[] = [];
      for (const { key, change } of result.changes) {
        if (this.knownChanges.has(key)) continue;
        this.knownChanges.add(key);
        fresh.push(change);
      }
      // A trip's lifecycle: told only when its state or suspension differs from the last one seen. `updated_at` moves for other reasons.
      for (const state of result.states) {
        const value = `${state.state}|${state.suspended}`;
        if (this.lifecycle.get(state.id) === value) continue;
        this.lifecycle.set(state.id, value);
        fresh.push({ kind: "lifecycle", at: state.updatedAt.toISOString(), trip: state.id, state: state.state, suspended: state.suspended });
      }
      if (everyThird) this.changesSinceAt = now;
      if (this.knownChanges.size > KNOWN_CHANGES_MAX) { for (const key of [...this.knownChanges].slice(0, KNOWN_CHANGES_MAX / 2)) this.knownChanges.delete(key); }
      for (const change of fresh) this.broadcast(frame("change", change));
      if (result.health) {
        const json = JSON.stringify({ ...result.health, at: "" });
        this.lastHealth = result.health;
        if (json !== this.lastHealthJson) { this.lastHealthJson = json; this.broadcast(frame("health", result.health)); }
      }
    } catch (error) {
      if (!this.failing) this.log(structuredLog("warn", "owner_live.poll_failed", { safe_error_code: error instanceof Error ? error.name : "UNKNOWN", effect: "the stream is quiet until the next successful read" }));
      this.failing = true;
    } finally {
      this.ticking = false;
    }
  }
}

// ── The routes ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────

export interface LiveDeps {
  /** Poll interval in ms (tests). */
  pollMs?: number;
  heartbeatMs?: number;
  maxStreams?: number;
  /** The bound on each heartbeat's credential check, in ms (tests; default 2000). */
  authCheckMs?: number;
}

interface Who { owner: { id: string }; via: "session" | "key"; keyId?: string }
type Guard = (request: FastifyRequest, reply: FastifyReply, need: "read" | "act" | "session", mutation: boolean) => Promise<Who | null>;

export interface LiveRouteContext {
  scope: import("fastify").FastifyInstance;
  db: pg.Pool;
  deps: LiveDeps;
  guard: Guard;
  audit: (action: OwnerAuditAction, ownerId: string | null, target: string, evidence?: Record<string, string | boolean | number>) => Promise<void>;
  now: () => number;
  log: (line: string) => void;
  cookieName: string;
}

function parseParts(header: unknown): Record<string, string> {
  if (typeof header !== "string") return {};
  return Object.fromEntries(header.split(";").flatMap((part) => {
    const index = part.indexOf("=");
    if (index < 1) return [];
    try { return [[part.slice(0, index).trim(), decodeURIComponent(part.slice(index + 1).trim())]]; } catch { return []; }
  }));
}

/** `Last-Event-ID` (or `?after=` for the page's first connection, so a snapshot hands over to the stream with no gap). Garbage is "no cursor". */
function cursorFrom(request: FastifyRequest): number | null {
  const query = (request.query ?? {}) as Record<string, unknown>;
  const raw = request.headers["last-event-id"] ?? query.after;
  if (typeof raw !== "string" || !/^[0-9]{1,15}$/.test(raw)) return null;
  return Number(raw);
}

export function registerLiveRoutes(ctx: LiveRouteContext): void {
  const { scope, db, deps, guard, audit, now, log } = ctx;
  const feed = new LiveFeed({ db, log, now, ...(deps.pollMs ? { pollMs: deps.pollMs } : {}), ...(deps.maxStreams ? { maxStreams: deps.maxStreams } : {}) });
  const heartbeatMs = deps.heartbeatMs ?? LIVE_HEARTBEAT_MS;
  const authCheckMs = deps.authCheckMs ?? AUTH_CHECK_MS;
  // Without this, app.close() waits for hijacked sockets that never end.
  scope.addHook("onClose", async () => { feed.close(); });

  const evidence = (who: Who) => ({ via: who.via, ...(who.keyId ? { keyRef: who.keyId } : {}) });

  scope.get("/v1/owner/live/snapshot", async (request, reply) => {
    const who = await guard(request, reply, "read", false);
    if (!who) return reply;
    await audit("owner.read.live_snapshot", who.owner.id, "live_snapshot", evidence(who));
    return buildSnapshot(db, new Date(now()));
  });

  scope.get("/v1/owner/live", async (request, reply) => {
    // THE CLOSE LISTENER COMES FIRST, before any await. A client that aborts while `guard` or the audit write is still running has
    // already had its `close` event by the time the code below reaches the stream; a listener added later never hears it, the
    // subscriber then holds a slot against a dead socket, and its heartbeat timer would run for ever (boundary review of S4, F1).
    const res = reply.raw;
    let gone = false;
    let beat: ReturnType<typeof setInterval> | null = null;
    const sink: LiveSink = {
      write: (chunk) => { if (!res.writableEnded && !res.destroyed) res.write(chunk); },
      queued: () => res.writableLength,
      end: () => { if (!res.writableEnded && !res.destroyed) res.end(); },
    };
    /** Releases everything this stream holds: its slot in the feed and its heartbeat timer. Safe to call twice, and from any path. */
    const finish = () => { gone = true; if (beat) clearInterval(beat); beat = null; feed.unsubscribe(sink); };
    res.on("close", finish);
    res.on("error", finish);

    const who = await guard(request, reply, "read", false);
    if (!who) return reply;
    if (feed.size >= feed.maxStreams) return reply.code(429).send({ error: "TOO_MANY_STREAMS" });
    // What re-proves this caller on every heartbeat: the same credential `guard` just accepted, read again from the same place.
    const authorization = request.headers.authorization;
    const presentedKey = authorization !== undefined ? /^Bearer (\S+)$/.exec(authorization)?.[1] ?? "" : null;
    const sessionToken = presentedKey === null ? parseParts(request.headers.cookie)[ctx.cookieName] ?? "" : null;
    await audit("owner.read.live", who.owner.id, "live_stream", evidence(who));

    // From here the reply is ours: Fastify's onSend (which adds no-store) does not run for a hijacked reply, so every header is set here.
    reply.hijack();
    if (gone || res.destroyed) { finish(); return reply; } // the client left while it was being let in
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      "x-accel-buffering": "no",
      "x-content-type-options": "nosniff",
      connection: "keep-alive",
    });
    sink.write("retry: 3000\n\n");
    try {
      const joined = await feed.subscribe(sink, cursorFrom(request));
      // The client may have left during the subscribe too: its `close` has fired and `finish` ran BEFORE the subscriber was registered
      // (subscribe re-adds it), so look again, and release the slot ourselves.
      if (gone || res.destroyed || res.writableEnded) { finish(); return reply; }
      if (!joined) { sink.write(frame("closed", { reason: "busy" })); sink.end(); finish(); return reply; }
      sink.write(frame("hello", { cursor: joined.cursor, resumed: joined.resumed, heartbeatMs }));
      if (joined.resync) sink.write(frame("resync", { cursor: joined.cursor }));
    } catch {
      sink.write(frame("closed", { reason: "unavailable" }));
      sink.end();
      finish();
      return reply;
    }
    let checking = false;
    let failedChecks = 0;
    beat = setInterval(() => {
      if (gone || res.destroyed) { finish(); return; }
      // One check at a time per stream: a slow database costs this stream beats, never a pile of connections.
      if (checking) return;
      checking = true;
      void (async () => {
        try {
          const verdict = await credentialStillValid(db, presentedKey, sessionToken, authCheckMs);
          if (gone) return;
          if (verdict === "revoked") { sink.write(frame("closed", { reason: "auth" })); sink.end(); finish(); return; }
          if (verdict === "unknown") {
            // Can't tell yet is not "still valid" and not "revoked": three in a row and the stream is closed (EventSource reconnects and is re-checked by `guard`).
            failedChecks += 1;
            if (failedChecks >= MAX_FAILED_CHECKS) { sink.write(frame("closed", { reason: "unavailable" })); sink.end(); finish(); }
            return;
          }
          failedChecks = 0;
          sink.write(frame("heartbeat", { at: new Date(now()).toISOString() }));
        } finally {
          checking = false;
        }
      })();
    }, heartbeatMs);
    beat.unref?.();
    return reply;
  });
}

/** Failed credential checks in a row after which a stream is closed. */
export const MAX_FAILED_CHECKS = 3;
export const AUTH_CHECK_MS = 2_000;

/**
 * Whether the credential a stream was opened with still stands: `valid`, `revoked`, or `unknown` (the check itself failed or timed out).
 * Read-only and bounded: a statement and lock timeout through `withBoundedClient`, so a stall on the owner tables costs one connection for
 * `ms` at most. It asks what `guard` asks (the same predicates as `authenticateOwnerKey` and `loadOwnerSession`) but WRITES nothing: a
 * stream is not "activity" worth a `last_used_at` or `last_seen_at` write every beat.
 */
export async function credentialStillValid(
  db: Pick<pg.Pool, "connect">, key: string | null, sessionToken: string | null, ms: number,
): Promise<"valid" | "revoked" | "unknown"> {
  try {
    if (key !== null) {
      if (!/^kok_[A-Za-z0-9_-]{43}$/.test(key)) return "revoked";
      const found = await withBoundedClient(db, ms, (client) => client.query(
        `SELECT 1 FROM control_plane.owner_api_keys k JOIN control_plane.owner_accounts a ON a.id = k.owner_id
          WHERE k.key_digest = $1 AND k.revoked_at IS NULL AND a.disabled_at IS NULL`, [sha256(key)]), true);
      return found.rowCount ? "valid" : "revoked";
    }
    if (!sessionToken) return "revoked";
    const found = await withBoundedClient(db, ms, (client) => client.query(
      `SELECT 1 FROM control_plane.owner_sessions s JOIN control_plane.owner_accounts a ON a.id = s.owner_id
        WHERE s.token_digest = $1 AND s.revoked_at IS NULL AND s.expires_at > now() AND a.disabled_at IS NULL`, [sha256(sessionToken)]), true);
    return found.rowCount ? "valid" : "revoked";
  } catch {
    return "unknown";
  }
}
