/**
 * Is the trip's companion working? (docs/specs/sprint-9/x-dashboard-people-and-status.md, P1)
 *
 * READS ONLY, from this database, and says so: the answer carries an `asOf` time (the last worker sweep that looked), never claims
 * to be live, and is `unknown` wherever the database does not know. Nothing here reaches the relay, the bridge or the host.
 *
 * Two halves, so the rule is one pure function a table test can pin:
 *   readCompanionStatusFacts(db, tripId, now)  the database reads (companion_gateways, the worker's SWEEP heartbeat, trips.reachability,
 *                                              runtime_routes.state, assistant_events, open chat bindings)
 *   computeCompanionStatus(facts, now)         facts in, `{ state, line, asOf, rows }` out
 *
 * WHAT NEVER LEAVES. Every string in the answer is a literal in this file, or a literal with a number made from a timestamp. No column
 * value is copied into it: not the profile name, not a reason code (`companion_gateways.reason`, `trips.unreachable_reason`), not a
 * failure count, not a chat id, not a host. A reason code is READ, to choose between two literal sentences, and dropped. The test
 * (dashboard-v2-companion-status.test.ts) plants each of those in the database and greps the whole response body.
 *
 * THE FOUR SIGNALS, and what each one can and cannot say:
 *   gateway   `companion_gateways` (one row per profile; the worker's reconciler writes it). `observed_at` moves only when the
 *             observation CHANGES, so it is no heartbeat: freshness comes from the reconciler's SWEEP event, written every sweep
 *             (about every five minutes), whatever it found. No ok sweep in FRESH_MS means the whole gateway signal is stale.
 *   trip      `trips.reachability` (the trip-connector probe) and `runtime_routes.state`. The probe's reason is a closed code: only
 *             the bridge failure says the companion cannot read the site; the others are setup states of the organizer's chat.
 *   chats     open `telegram_chat_bindings`, Telegram and WhatsApp. An open WhatsApp binding says the chat was set up, not that the
 *             bridge is connected NOW (nothing in the database knows): it is shown as "unknown", never as a tick.
 *   turns     `assistant_events`, written only when the relay runs with ASSISTANT_EVENTS_ENABLED=1. When the whole fleet has recorded
 *             none lately the flag is presumed off, and "online" is not claimed (`unknown`): a quiet companion and an unrecorded one
 *             look the same per trip, so the question is asked of the fleet.
 */
import type pg from "pg";

/** A sweep, or a start, older than this is not "now". The reconciler runs about every five minutes; three missed sweeps are stale. */
export const FRESH_MS = 15 * 60_000;
/** A turn the relay lost this long ago is history, not state: a companion nobody has asked since should not read "not answering" for ever. */
export const LOST_TURN_WINDOW_MS = 24 * 60 * 60_000;
/** "Events are recorded" means the fleet wrote at least one in this long. */
export const EVENTS_RECENT_MS = 7 * 24 * 60 * 60_000;

export type CompanionStatusState = "online" | "resting" | "starting" | "chat" | "trip" | "offline" | "unknown";
export type CompanionRowMark = "ok" | "warn" | "unknown";
export interface CompanionStatusRow {
  /** Which of the three questions: "Awake", "In your chats", "Connected to the trip". */
  key: "awake" | "chats" | "trip";
  title: string;
  mark: CompanionRowMark;
  /** One short line. */
  line: string;
  /** What to do, said only when something is wrong. */
  todo: string | null;
}
export interface CompanionStatus {
  state: CompanionStatusState;
  line: string;
  /** When the evidence was last gathered (the last ok sweep), ISO-8601. Null when no sweep has been seen. Never "now". */
  asOf: string | null;
  rows: CompanionStatusRow[];
}

export interface GatewayFacts {
  desired: "running" | "stopped";
  observed: "running" | "duplicate" | "stopped" | "absent" | null;
  lastAction: "start" | "stop" | null;
  lastResult: "ok" | "failed" | "refused" | "not_converged" | null;
  lastActionAt: Date | null;
}
export interface StatusFacts {
  /** Null when the trip has no companion gateway row at all. */
  gateway: GatewayFacts | null;
  /** The newest SWEEP event whose result was ok, from any time (the age is judged here). */
  lastOkSweepAt: Date | null;
  reachability: string;
  /** Read to choose a sentence, never copied out. */
  unreachableReason: string | null;
  routeState: string | null;
  openTelegramBindings: number;
  openWhatsAppBindings: number;
  /** True when the fleet has recorded any assistant event within EVENTS_RECENT_MS. */
  eventsRecorded: boolean;
  lastReplyAt: Date | null;
  lastLostTurnAt: Date | null;
}

/** `trips.unreachable_reason` codes that mean the organizer's chat is not set up (provisioner.py `UNREACHABLE_REASONS`). Anything else is not one. */
const CHAT_SETUP_REASONS = new Set(["ORGANIZER_UNRESOLVED", "ASSISTANT_UNCONFIGURED", "NO_ORGANIZER_CHAT", "BINDING_REFUSED", "BINDING_FAILED"]);
/** The one code that says the companion cannot read the trip's site. */
const BRIDGE_FAILED_REASON = "TRIP_MCP_BRIDGE_FAILED";

const SENTENCES = {
  online: "Online",
  resting: "Resting · wakes when someone writes",
  starting: "Starting up",
  chat: "Waiting for the chat app",
  trip: "Can't read the trip site",
  offline: "Not answering · we're looking into it",
  unknown: "Status unavailable",
} as const satisfies Record<CompanionStatusState, string>;

/** "just now", "12 min ago", "3 h ago", "2 days ago". Whole units, rounded down. */
export function agoPhrase(from: Date, now: Date): string {
  const minutes = Math.max(0, Math.floor((now.getTime() - from.getTime()) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.floor(hours / 24);
  return days === 1 ? "1 day ago" : `${days} days ago`;
}

type Awake = "awake" | "resting" | "starting" | "broken" | "unknown";

/** What the gateway row, the sweep heartbeat and the relay's lost turns say about whether the companion is up. */
function awakeOf(f: StatusFacts, now: Date): Awake {
  const g = f.gateway;
  const sweepFresh = f.lastOkSweepAt !== null && now.getTime() - f.lastOkSweepAt.getTime() <= FRESH_MS;
  if (!g || !sweepFresh || g.observed === null) return "unknown";
  // Dormant: stopped on purpose and the host confirmed it (the reconciler's own definition, as `gateway-wait.ts` reads it). Never an alert,
  // and a message that reached it while it slept (a lost turn) is what wakes it, so a lost turn is not read against it.
  const dormant = g.desired === "stopped" && g.lastAction === "stop" && g.lastResult === "ok" && (g.observed === "stopped" || g.observed === "absent");
  if (dormant) return "resting";
  if (g.observed === "duplicate") return "broken";
  const okStartAt = g.lastAction === "start" && g.lastResult === "ok" ? g.lastActionAt : null;
  const startedRecently = okStartAt !== null && now.getTime() - okStartAt.getTime() <= FRESH_MS;
  if (g.observed === "stopped" || g.observed === "absent") {
    // Meant to be stopped but nobody has confirmed it (the reconciler observes only): not on, and not shown as broken either.
    if (g.desired === "stopped") return "unknown";
    return startedRecently ? "starting" : "broken";
  }
  // Running. A turn lost after the last reply, with no start since, is a companion that is up but not taking turns.
  const lost = f.lastLostTurnAt;
  if (lost !== null && now.getTime() - lost.getTime() <= LOST_TURN_WINDOW_MS
      && (f.lastReplyAt === null || lost > f.lastReplyAt) && (okStartAt === null || lost > okStartAt)) return "broken";
  return startedRecently ? "starting" : "awake";
}

type TripSide = "ok" | "bad" | "unknown";
function tripSideOf(f: StatusFacts): TripSide {
  if (f.reachability === "unreachable") return f.unreachableReason === BRIDGE_FAILED_REASON ? "bad" : "unknown";
  if (f.routeState === "pending" || f.routeState === "suspended") return "bad";
  return f.reachability === "reachable" ? "ok" : "unknown";
}
const chatSetupWrong = (f: StatusFacts): boolean =>
  (f.reachability === "unreachable" && f.unreachableReason !== null && CHAT_SETUP_REASONS.has(f.unreachableReason))
  || (f.openTelegramBindings === 0 && f.openWhatsAppBindings === 0);

function rowsOf(f: StatusFacts, awake: Awake, tripSide: TripSide, chatBad: boolean): CompanionStatusRow[] {
  const awakeRow: CompanionStatusRow = { key: "awake", title: "Awake", mark: "unknown", line: "Can't check right now", todo: null };
  if (awake === "awake") Object.assign(awakeRow, { mark: "ok", line: "Awake and ready" });
  else if (awake === "resting") Object.assign(awakeRow, { mark: "ok", line: "Resting · wakes when someone writes" });
  else if (awake === "starting") Object.assign(awakeRow, { mark: "unknown", line: "Starting up" });
  else if (awake === "broken") Object.assign(awakeRow, { mark: "warn", line: "Not answering right now", todo: "We're looking into it. There is nothing you need to do; try again in a few minutes." });

  const hasTelegram = f.openTelegramBindings > 0;
  const hasWhatsApp = f.openWhatsAppBindings > 0;
  const chatsRow: CompanionStatusRow = { key: "chats", title: "In your chats", mark: "warn", line: "Not linked to a chat yet", todo: "Open the companion's chat in Telegram and press Start, or add the companion to a group." };
  if (!chatBad && hasTelegram) Object.assign(chatsRow, { mark: "ok", line: hasWhatsApp ? "Telegram linked · WhatsApp: unknown" : "Telegram linked", todo: null });
  // A WhatsApp chat that was set up is not a WhatsApp chat that is connected: no tick, a dash.
  else if (!chatBad && hasWhatsApp) Object.assign(chatsRow, { mark: "unknown", line: "WhatsApp set up · connection unknown", todo: null });

  const tripRow: CompanionStatusRow = { key: "trip", title: "Connected to the trip", mark: "unknown", line: "Not checked yet", todo: null };
  if (tripSide === "ok") Object.assign(tripRow, { mark: "ok", line: "Can read the trip" });
  else if (tripSide === "bad") Object.assign(tripRow, { mark: "warn", line: "Can't read the trip site", todo: "This usually clears up on its own. If it is still like this in an hour, let us know." });
  return [awakeRow, chatsRow, tripRow];
}

/** Facts in, status out. Precedence of the state, first match wins: unknown (no fresh gateway signal) > resting > offline > starting > chat > trip > unknown (events not recorded) > online. */
export function computeCompanionStatus(f: StatusFacts, now: Date): CompanionStatus {
  const awake = awakeOf(f, now);
  const tripSide = tripSideOf(f);
  const chatBad = chatSetupWrong(f);
  const rows = rowsOf(f, awake, tripSide, chatBad);
  // Only a sweep that is still fresh is an "as of": a stale one is never shown as when the companion was last checked.
  const asOf = f.lastOkSweepAt && now.getTime() - f.lastOkSweepAt.getTime() <= FRESH_MS ? f.lastOkSweepAt.toISOString() : null;
  const out = (state: CompanionStatusState, line: string): CompanionStatus => ({ state, line, asOf, rows });

  if (awake === "unknown") return out("unknown", SENTENCES.unknown);
  if (awake === "resting") return out("resting", SENTENCES.resting);
  if (awake === "broken") return out("offline", SENTENCES.offline);
  if (awake === "starting") return out("starting", SENTENCES.starting);
  if (chatBad) return out("chat", SENTENCES.chat);
  if (tripSide === "bad") return out("trip", SENTENCES.trip);
  if (!f.eventsRecorded) return out("unknown", SENTENCES.unknown);
  return out("online", f.lastReplyAt ? `${SENTENCES.online} · answered ${agoPhrase(f.lastReplyAt, now)}` : `${SENTENCES.online} · hasn't been asked yet`);
}

/** The reads. No write, no network. A trip with no gateway row, or a database without the reconciler's tables filled, yields facts that compute to `unknown`. */
export async function readCompanionStatusFacts(db: pg.Pool, tripId: string, now: Date): Promise<StatusFacts> {
  const eventsSince = new Date(now.getTime() - EVENTS_RECENT_MS);
  const gateway = await db.query<{
    desired: GatewayFacts["desired"]; observed: GatewayFacts["observed"]; last_action: GatewayFacts["lastAction"];
    last_result: GatewayFacts["lastResult"]; last_action_at: Date | null;
  }>(
    // The trip's own companion row: named for this trip, justified by it, or the profile one of its open chats is bound to. One row only:
    // a profile several trips share is one process, and the trip's own row wins.
    `SELECT g.desired, g.observed, g.last_action, g.last_result, g.last_action_at
       FROM control_plane.companion_gateways g
      WHERE g.kind = 'companion'
        AND (g.trip_id = $1 OR $1 = ANY (g.justified_by)
             OR g.hermes_profile IN (SELECT b.hermes_profile FROM control_plane.telegram_chat_bindings b
                                      WHERE b.trip_id = $1 AND b.closed_at IS NULL AND b.hermes_profile IS NOT NULL))
      ORDER BY (g.trip_id = $1) IS TRUE DESC, g.updated_at DESC LIMIT 1`, [tripId]);
  const sweep = await db.query<{ at: Date | null }>(
    "SELECT max(occurred_at) AS at FROM control_plane.companion_gateway_events WHERE event = 'SWEEP' AND result = 'ok'");
  const trip = await db.query<{ reachability: string; unreachable_reason: string | null }>(
    "SELECT reachability, unreachable_reason FROM control_plane.trips WHERE id = $1", [tripId]);
  const route = await db.query<{ state: string }>("SELECT state FROM control_plane.runtime_routes WHERE trip_id = $1", [tripId]);
  const bindings = await db.query<{ platform: string; n: string }>(
    `SELECT platform, count(*)::text AS n FROM control_plane.telegram_chat_bindings
      WHERE trip_id = $1 AND closed_at IS NULL AND platform IN ('telegram', 'whatsapp') GROUP BY platform`, [tripId]);
  const recorded = await db.query("SELECT 1 FROM control_plane.assistant_events WHERE occurred_at > $1 LIMIT 1", [eventsSince]);
  const turns = await db.query<{ last_reply: Date | null; last_lost: Date | null }>(
    `SELECT max(occurred_at) FILTER (WHERE event_type = 'reply_sent' AND outcome = 'reply_delivered') AS last_reply,
            max(occurred_at) FILTER (WHERE event_type = 'turn_lost') AS last_lost
       FROM control_plane.assistant_events WHERE trip_id = $1`, [tripId]);
  const count = (platform: string) => Number(bindings.rows.find((row) => row.platform === platform)?.n ?? 0);
  const g = gateway.rows[0];
  return {
    gateway: g ? { desired: g.desired, observed: g.observed, lastAction: g.last_action, lastResult: g.last_result, lastActionAt: g.last_action_at } : null,
    lastOkSweepAt: sweep.rows[0]?.at ?? null,
    reachability: trip.rows[0]?.reachability ?? "unknown",
    unreachableReason: trip.rows[0]?.unreachable_reason ?? null,
    routeState: route.rows[0]?.state ?? null,
    openTelegramBindings: count("telegram"),
    openWhatsAppBindings: count("whatsapp"),
    eventsRecorded: recorded.rowCount !== null && recorded.rowCount > 0,
    lastReplyAt: turns.rows[0]?.last_reply ?? null,
    lastLostTurnAt: turns.rows[0]?.last_lost ?? null,
  };
}

/** What the panel shows when the read itself failed: three dashes, no claim. */
export function unreadableCompanionStatus(): CompanionStatus {
  const dash = (key: CompanionStatusRow["key"], title: string): CompanionStatusRow => ({ key, title, mark: "unknown", line: "Can't check right now", todo: null });
  return { state: "unknown", line: SENTENCES.unknown, asOf: null, rows: [dash("awake", "Awake"), dash("chats", "In your chats"), dash("trip", "Connected to the trip")] };
}

export async function readCompanionStatus(db: pg.Pool, tripId: string, now: Date = new Date()): Promise<CompanionStatus> {
  return computeCompanionStatus(await readCompanionStatusFacts(db, tripId, now), now);
}
