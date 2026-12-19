import { outboxGroupChatSql } from "./trip-audience.js";
import type pg from "pg";
import { z } from "zod";
import { findSwitch } from "../../../shared/feature-switches.js";
import { structuredLog } from "./redaction.js";
import { runtimeUpstreamFor } from "./runtime-upstream.js";
import { enqueueTripMessage } from "./trip-audience.js";
import { readCapped } from "./plan-change-poller.js";
import { FLIGHT_CHANGE_KINDS } from "./flight-change-line.js";

/**
 * The flight line's trigger (docs/specs/sprint-9/x-flight-status-watch.md). Modelled on plan-change-poller.ts.
 *
 * Once a minute, for each trip whose switch `flight_status_watch` is on and that has an open Telegram group, it asks the trip's
 * own site "what flight changes are there after the newest one the group has heard about?" through the runtime gateway
 * (`GET <runtimeOrigin>/internal/t/<trip id>/flight-changes?since=<id>`, the control-plane exchange key; the gateway reads the
 * site with that trip's own key). The site watches the flights; this only carries the news. ONE targeted outbox row is written per
 * flight, in the same transaction as the cursor move; the chat is resolved at the moment of sending (trip-audience.ts).
 *
 * THE GATE. A line is sent only when ALL hold, and anything uncertain counts as off: the switch is on (a failed read is "unknown",
 * never "on"); the trip has an open Telegram group; the site answered with a body that fits the schema; and the organizer's own
 * settings on the site allow it (`flight_status_check` and `flight_group_report`). When a setting is off the cursor still moves,
 * so turning it back on starts from then and never replays a backlog.
 *
 * WHAT IS NOT NEWS. A change seen more than two hours after it was observed, and a change on a flight that landed more than an
 * hour ago. They are skipped, and the cursor moves past them: a gateway that was down for an afternoon does not catch up with it.
 *
 * NO NIGHT HOLD, on purpose: a gate change at 05:00 before a 07:00 flight is the news. (The plan-change line waits for 08:00; this
 * differs deliberately, and the spec records it as a decision for the owner.)
 *
 * It keeps one cursor row per trip: the id of the newest change it has seen, and no flight data. It does not use the relay.
 */

export const FLIGHT_SWITCH = "flight_status_watch";
export const FLIGHT_CHANGED_TYPE = "trip_flight_changed";
export const FLIGHT_POLL_INTERVAL_MS = 60_000;
/** A change older than this when it is first seen is not sent. */
export const MAX_CHANGE_AGE_MS = 2 * 60 * 60_000;
/** A flight that landed longer ago than this is not news. */
export const MAX_LANDED_AGE_MS = 60 * 60_000;
const SITE_TIMEOUT_MS = 5_000;
const MAX_BODY_BYTES = 512 * 1024;
const ROUTE = "/flight-changes";
export const MAX_FLIGHT_CHANGES = 50;
/** What reaches the group by default: a time change, a cancellation, a diversion. Everything else is the site's. */
export const GROUP_KINDS: readonly string[] = ["departure_time", "arrival_time", "status"];

const text = (max: number) => z.string().max(max);
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const instant = z.string().refine((value) => !Number.isNaN(Date.parse(value)), "not a time");

export const flightChangeSchema = z.object({
  id: z.number().int().min(1),
  flight_key: text(40),
  flight_name: text(80),
  identifier: text(8),
  date_from: day,
  kind: z.enum(FLIGHT_CHANGE_KINDS),
  previous: text(40).nullable(),
  current: text(40).nullable(),
  observed_at: instant,
  origin_code: text(4).nullable(),
  destination_code: text(4).nullable(),
  origin_tz: text(64).nullable(),
  destination_tz: text(64).nullable(),
  effective_departure: instant.nullable(),
  effective_arrival: instant.nullable(),
});
export type FlightChangeEntry = z.infer<typeof flightChangeSchema>;

const envelope = {
  last_change_id: z.number().int().min(0),
  flight_status_check: z.boolean(),
  flight_group_report: z.boolean(),
  /** Gate, terminal and baggage changes go to the group only when this is on. A site that does not send it is off. */
  flight_gate_report: z.boolean().default(false),
  time_zone: text(64),
  language: z.enum(["he", "en"]),
  today: day,
  now_local: z.string().regex(/^\d{2}:\d{2}$/),
  changes_omitted: z.number().int().min(0).default(0),
};

/** The site's answer, STRICT: this is the contract the site's route is held to (a fixture of the real route is parsed in tests). */
export const flightChangesSchema = z.object({ ...envelope, changes: z.array(flightChangeSchema).max(MAX_FLIGHT_CHANGES) });
export type FlightChangesResponse = z.infer<typeof flightChangesSchema>;
const envelopeSchema = z.object({ ...envelope, changes: z.array(z.unknown()).max(1000) });

export interface FlightChangePollerDeps {
  db: pg.Pool;
  exchangeKey: string;
  runtimeOrigin: string;
  upstreamHostSuffixes: readonly string[];
  upstreamAllowedHosts?: readonly string[];
  fetchImpl?: typeof fetch;
  now?: () => Date;
  log?: (line: string) => void;
  /** Overrides the switch read (tests). Absent: the control plane's own resolver, which fails to off. */
  switchOn?: (tripId: string) => Promise<boolean>;
}

export interface FlightPollSummary { polled: number; enqueued: number; failed: number }

type SiteResult = { ok: true; body: FlightChangesResponse; invalid: number } | { ok: false; code: string };

async function readSite(deps: FlightChangePollerDeps, tripId: string, since: number | null): Promise<SiteResult> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const url = `${deps.runtimeOrigin.replace(/\/$/, "")}/internal/t/${encodeURIComponent(tripId)}${ROUTE}${since === null ? "" : `?since=${since}`}`;
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "GET",
      headers: { "x-api-key": deps.exchangeKey, accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(SITE_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, code: "SITE_UNREACHABLE" };
  }
  if (!response.ok) return { ok: false, code: `SITE_HTTP_${response.status}` };
  const raw = await readCapped(response, MAX_BODY_BYTES);
  if (raw === "unreachable") return { ok: false, code: "SITE_UNREACHABLE" };
  if (raw === "too_large") return { ok: false, code: "SITE_BODY_INVALID" };
  let json: unknown;
  try { json = JSON.parse(raw); } catch { return { ok: false, code: "SITE_BODY_INVALID" }; }
  const parsed = envelopeSchema.safeParse(json);
  if (!parsed.success) return { ok: false, code: "SITE_BODY_INVALID" };
  // One entry that does not fit is dropped on its own; the rest is still the flight's news.
  const kept: FlightChangeEntry[] = [];
  let invalid = 0;
  for (const entry of parsed.data.changes) {
    const one = flightChangeSchema.safeParse(entry);
    if (one.success && kept.length < MAX_FLIGHT_CHANGES) kept.push(one.data); else invalid++;
  }
  return { ok: true, body: { ...parsed.data, changes: kept }, invalid };
}

async function pollTrip(deps: FlightChangePollerDeps, tripId: string, now: Date, log: (line: string) => void): Promise<"enqueued" | "ok" | "failed"> {
  const { db } = deps;
  const fail = (code: string) => {
    log(structuredLog("warn", "flight_change_poll.failed", { trip_id: tripId, safe_error_code: code }));
    return "failed" as const;
  };
  const ready = await runtimeUpstreamFor(db, tripId, deps.upstreamHostSuffixes, deps.upstreamAllowedHosts);
  if (!ready.ok) return fail(ready.error);

  const cursorRow = await db.query<{ last_change_id: number }>("SELECT last_change_id FROM control_plane.flight_change_cursors WHERE trip_id = $1", [tripId]);
  const cursor = cursorRow.rows[0] ?? null;
  const site = await readSite(deps, tripId, cursor ? cursor.last_change_id : null);
  if (!site.ok) return fail(site.code); // the cursor does not move: the next good poll sends what is still new
  const plan = site.body;
  if (site.invalid > 0) log(structuredLog("warn", "flight_change_poll.entries_dropped", { trip_id: tripId, safe_error_code: "ENTRY_INVALID", invalid: site.invalid }));

  const moveCursor = (client: Pick<pg.Pool, "query">, to: number, sent: boolean) => client.query(
    `INSERT INTO control_plane.flight_change_cursors (trip_id, last_change_id, last_polled_at, last_sent_at, updated_at)
     VALUES ($1, $2, $3::timestamptz, CASE WHEN $4::boolean THEN $3::timestamptz ELSE NULL END, $3::timestamptz)
     ON CONFLICT (trip_id) DO UPDATE
       SET last_change_id = EXCLUDED.last_change_id, last_polled_at = EXCLUDED.last_polled_at,
           last_sent_at = CASE WHEN $4::boolean THEN EXCLUDED.last_polled_at ELSE control_plane.flight_change_cursors.last_sent_at END,
           updated_at = EXCLUDED.updated_at`,
    [tripId, to, now.toISOString(), sent],
  );

  // 1. First sight: start from the changes as they are now. Nothing is replayed.
  if (!cursor) { await moveCursor(db, plan.last_change_id, false); return "ok"; }
  // 2. A site whose changes start over (a restored database) has ids below the cursor: say nothing, start again from here.
  if (plan.last_change_id < cursor.last_change_id) {
    log(structuredLog("info", "flight_change_poll.cursor_reset", { trip_id: tripId }));
    await moveCursor(db, plan.last_change_id, false);
    return "ok";
  }
  // 3. Nothing new.
  if (plan.changes.length === 0) return "ok";
  const newest = Math.max(...plan.changes.map((change) => change.id));
  // 4. The organizer turned the check or the group line off: follow the changes without saying anything.
  if (!plan.flight_status_check || !plan.flight_group_report) { await moveCursor(db, newest, false); return "ok"; }

  // 5. What is still news, per flight.
  const fresh = plan.changes.filter((change) => {
    if (!plan.flight_gate_report && !GROUP_KINDS.includes(change.kind)) return false;
    if (now.getTime() - Date.parse(change.observed_at) > MAX_CHANGE_AGE_MS) return false;
    if (change.effective_arrival && now.getTime() - Date.parse(change.effective_arrival) > MAX_LANDED_AGE_MS) return false;
    return true;
  });
  const byFlight = new Map<string, FlightChangeEntry[]>();
  for (const change of fresh) byFlight.set(change.flight_key, [...(byFlight.get(change.flight_key) ?? []), change]);

  const client = await db.connect();
  try {
    await client.query("BEGIN");
    let written = 0;
    for (const [flightKey, list] of byFlight) {
      const last = list[list.length - 1]!;
      written += await enqueueTripMessage(client, {
        tripId,
        type: FLIGHT_CHANGED_TYPE,
        target: "trip_group",
        channels: ["telegram", "web"],
        dedupeKey: `flight-change:${tripId}:${flightKey}:${Math.max(...list.map((c) => c.id))}`,
        payload: {
          language: plan.language,
          time_zone: plan.time_zone,
          as_of: now.toISOString(),
          flight: {
            name: last.flight_name, identifier: last.identifier, date_from: last.date_from,
            origin_code: last.origin_code, destination_code: last.destination_code, origin_tz: last.origin_tz, destination_tz: last.destination_tz,
          },
          changes: list.map((change) => ({ kind: change.kind, previous: change.previous, current: change.current, observed_at: change.observed_at })),
        },
      });
    }
    await moveCursor(client, newest, written > 0);
    await client.query("COMMIT");
    if (written > 0) log(structuredLog("info", "flight_change_poll.enqueued", { trip_id: tripId, groups: written, flights: byFlight.size }));
    return written > 0 ? "enqueued" : "ok";
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    log(structuredLog("error", "flight_change_poll.enqueue_failed", { trip_id: tripId, safe_error_code: error instanceof Error ? error.name : "UNKNOWN" }));
    return "failed";
  } finally {
    client.release();
  }
}

/** The switch as a THREE-way answer: "on" (the literal true), "off" (read, and not true) and "unknown" (the read failed). */
async function readSwitch(deps: FlightChangePollerDeps, tripId: string, log: (line: string) => void): Promise<"on" | "off" | "unknown"> {
  try {
    if (deps.switchOn) {
      const answer = await deps.switchOn(tripId);
      return answer === true ? "on" : answer === false ? "off" : "unknown";
    }
    if (!findSwitch(FLIGHT_SWITCH)) return "off";
    const result = await deps.db.query<{ enabled: unknown }>("SELECT control_plane.feature_enabled($1, $2) AS enabled", [tripId, FLIGHT_SWITCH]);
    const enabled = result.rows[0]?.enabled;
    return enabled === true ? "on" : enabled === false ? "off" : "unknown";
  } catch (error) {
    log(structuredLog("warn", "feature_switch.read_failed", { switch: FLIGHT_SWITCH, safe_error_code: error instanceof Error ? error.name : "UNKNOWN" }));
    return "unknown";
  }
}

/** One tick over every trip that could have a line. Never throws: a failure is a log line and the trip is tried again next tick. */
export async function pollFlightChangesOnce(deps: FlightChangePollerDeps): Promise<FlightPollSummary> {
  const log = deps.log ?? (() => {});
  const now = (deps.now ?? (() => new Date()))();
  const summary: FlightPollSummary = { polled: 0, enqueued: 0, failed: 0 };
  const eligible: string[] = [];
  try {
    // A trip with a Telegram group or a web chat room (`outboxGroupChatSql()`; the audience itself still follows the policy and the transports): a WhatsApp group's alias matches neither, so a trip whose only group is one is not polled.
    const candidates = await deps.db.query<{ trip_id: string }>(
      `SELECT DISTINCT trip_id FROM control_plane.telegram_chat_bindings WHERE closed_at IS NULL AND ${outboxGroupChatSql()} ORDER BY trip_id`,
    );
    let everyReadSucceeded = true;
    for (const { trip_id: tripId } of candidates.rows) {
      const state = await readSwitch(deps, tripId, log);
      if (state === "on") eligible.push(tripId);
      else if (state === "unknown") everyReadSucceeded = false;
    }
    // Only a tick in which EVERY read succeeded may delete a cursor: a failed read looks like "off", and cleaning up on it would lose every trip's place.
    if (everyReadSucceeded) await deps.db.query("DELETE FROM control_plane.flight_change_cursors WHERE trip_id <> ALL($1::text[])", [eligible]);
    else log(structuredLog("warn", "flight_change_poll.cleanup_skipped", { safe_error_code: "SWITCH_READ_FAILED" }));
  } catch (error) {
    log(structuredLog("error", "flight_change_poll.tick_failed", { safe_error_code: error instanceof Error ? error.name : "UNKNOWN" }));
    return summary;
  }
  for (const tripId of eligible) {
    summary.polled++;
    try {
      const outcome = await pollTrip(deps, tripId, now, log);
      if (outcome === "enqueued") summary.enqueued++;
      if (outcome === "failed") summary.failed++;
    } catch (error) {
      summary.failed++;
      log(structuredLog("warn", "flight_change_poll.failed", { trip_id: tripId, safe_error_code: error instanceof Error ? error.name : "UNKNOWN" }));
    }
  }
  return summary;
}

/** Starts the loop beside the plan-change poller: every minute, one tick at a time, `unref`'d. Returns the function that stops it. */
export function startFlightChangePoller(deps: FlightChangePollerDeps, intervalMs = FLIGHT_POLL_INTERVAL_MS): () => void {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    pollFlightChangesOnce(deps).catch(() => { /* never throws; the last line of defence for the loop */ }).finally(() => { running = false; });
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
