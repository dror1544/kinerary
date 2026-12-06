/**
 * The assistant-event contract, in TypeScript — issue #177, Track 2's first
 * slice of the outcome-event pipeline, extended by a later slice (the Hermes
 * plugin + ingest route) to carry the assistant's OWN tool-outcome facts.
 *
 * The language-neutral source is `analytics/schemas/tripbot-event.v1.json`;
 * this file mirrors it so the relay can validate without reading a file that
 * a deployed container may not carry. `test/assistant-events-contract.test.ts`
 * fails if the two disagree — the property list, every enum, the per-type
 * rules — so a field added to one and not the other cannot ship.
 *
 * **An allow-list, never a deny-list.** Every field that may be stored is named
 * below and anything else is refused. `sanitizeConfig()` is the cautionary tale
 * (#156): a deny-list passes whatever it was never told to remove. Nothing here
 * can carry text, a chat id, a Telegram user id, a name, a filename, a URL, a
 * digest of any of those, or a tool argument/result — there is no field for
 * them, and `metadata` accepts only bounded numbers, booleans, a fixed set of
 * failure reasons and one model identifier (see METADATA_FIELDS).
 *
 * **The relay never claims `answered`, and neither does this contract — on
 * purpose, for anyone.** It sees whether a reply reached Telegram; it cannot
 * see whether the tool behind that reply worked. Design doc §6.3 (commit
 * 9554da8): `failed_tool` beats `answered`, so an emitter blind to tools must
 * not write `answered` at all. `test/assistant-events-contract.test.ts` pins
 * this with a literal string check ("there is no `answered` anywhere in the
 * relay's vocabulary") that is NOT scoped to `source_service: "relay"` — it
 * checks the shared `OUTCOMES` list itself, so the word stays banned even now
 * that a second source (`hermes`, below) can see the tool it ran. The Hermes
 * plugin's success outcome is named `grounded_answer` instead: narrower and
 * more honest than "answered" would be (it names what was verified — real
 * data came back — not a claim that the organizer's actual question was
 * satisfied), and it lines up with `grounded_answer_rate`, one of the four
 * rates `analytics/rates.ts` has carried as `not_measurable` since #326
 * pending exactly this slice. A forwarded turn with a delivered reply is
 * still "reply delivered, substantive outcome unknown" on the relay's own
 * event; `tool_call_completed` is a DIFFERENT event, from a DIFFERENT
 * source_service, about a fact only the assistant that ran the tool can see.
 */

export const EVENT_TYPES = [
  "ignored_not_addressed",
  "request_forwarded",
  "request_to_relay",
  "turn_lost",
  "reply_sent",
  "relay_tool_completed",
  "tool_call_completed",
  // The group judge's decision on one unaddressed group message, and — later,
  // about an earlier decision — whether it turned out to be a miss (below).
  "group_judged",
  // An organizer set a group's proactive level (/proactive N). Counts only.
  "proactive_level_changed",
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export const SOURCE_SERVICES = ["relay", "hermes"] as const;
export type SourceService = (typeof SOURCE_SERVICES)[number];

export const CHANNEL_TYPES = ["group", "organizer_dm", "other", "unclassified"] as const;
export type ChannelType = (typeof CHANNEL_TYPES)[number];

/**
 * WHERE the conversation happened: which of the relay's three transports carried the message. Added for the owner's live view
 * (docs/specs/sprint-10/x-owner-dashboard.md, S4). `channel_type` says what KIND of chat it was (a group, an organizer's private
 * chat) and cannot say this. Optional on every event and null where the source does not know it: rows written before the column
 * existed, and everything a Hermes plugin writes. A closed list: a new transport is a reviewed change here, in the schema and in
 * the table's CHECK, never a free string.
 */
export const PLATFORMS = ["telegram", "whatsapp", "web"] as const;
export type Platform = (typeof PLATFORMS)[number];

export const TRIGGER_TYPES = [
  "dm",
  "mention",
  "name",
  "reply_to_bot",
  "reply_window",
  "conversation_window",
  // Admitted only by the group judge (relay/group-judge.ts): none of the rules above applied.
  "judge",
  "not_addressed",
  "unclassified",
] as const;
export type TriggerType = (typeof TRIGGER_TYPES)[number];

export const REQUESTER_ROLES = ["organizer", "participant", "unknown", "unclassified"] as const;
export type RequesterRole = (typeof REQUESTER_ROLES)[number];

export const OUTCOMES = [
  "ignored_not_addressed",
  "dispatched",
  "lost_gateway_unavailable",
  "lost_companion_unreachable",
  "reply_delivered",
  "failed_delivery",
  "reply_suppressed",
  "failed_tool",
  "blocked_by_policy",
  "correction_proposed",
  "no_new_information",
  "grounded_answer",
  "missing_data",
  // group_judged only. yes: judged for the assistant (and forwarded). no: judged
  // not for it, or yes below the confidence threshold. fallback: no usable
  // answer (timeout, error, unparseable, rate limited) - handled as no.
  // missed: a LATER event about an earlier judge_no, see EVENT_RULES.
  "judge_yes",
  "judge_no",
  "judge_fallback",
  "judge_missed",
  // proactive_level_changed only: which way the organizer moved the level.
  "level_raised",
  "level_lowered",
] as const;
export type Outcome = (typeof OUTCOMES)[number];

/**
 * The closed set of trip-mcp/trip-control tools a `tool_call_completed`
 * event may name — the missing-information control loop's "which fact was
 * missing" dimension (Sprint 6 build list, docs/sprint6-tracks.md decision
 * 22: "detect a missing fact, record it, show the top missing items").
 * Mirrors `.agents/hermes-plugins/assistant-events/__init__.py`'s
 * `KNOWN_TOOL_NAMES` literally — that file cannot import this one (it loads
 * inside a Python Hermes process), so the two lists are kept in sync by
 * convention, the same way as every other duplicated-not-imported constant
 * in this codebase (see admin-mutations.ts's `TRIP_ID_FORMAT`). A tool added
 * to `mcp/mcp.js`/`companion-mcp.ts` and not here simply gets no
 * `tool_call_completed` event — safe by omission, not a crash.
 */
export const TOOL_NAMES = [
  // mcp/mcp.js (the trip SITE bridge)
  "health_check", "get_config", "get_agent_brief", "get_photos", "add_photo",
  "delete_photo", "set_participant_avatar", "add_participant",
  "reset_participant_password", "bind_participant_telegram", "remove_participant",
  "set_telegram_group", "get_today", "get_companion_inbox", "publish_companion_reply",
  "publish_companion_group_update", "set_companion_connection", "set_trip_timezone",
  "publish_daily_message", "get_budget", "add_budget_item", "update_budget_item",
  "delete_budget_item", "get_rsvps", "get_ratings", "get_tasks", "get_lost_found",
  "post_lost_found", "resolve_lost_found", "get_venue_comments", "post_venue_comment",
  "get_photo_comments", "post_photo_comment", "get_bookings", "add_booking",
  "update_booking", "delete_booking", "upload_booking_confirmation",
  "get_booking_confirmation", "get_trivia_state", "trivia_control", "get_trivia_scores",
  "get_trivia_questions", "add_trivia_question", "get_phase_plan", "swap_plan_days",
  "set_plan_day_label", "add_plan_item", "update_plan_item", "delete_plan_item",
  "import_plan_from_bookings",
  "get_stops", "update_stop", "split_stop", "set_stop_from_booking", "move_plan_day",
  "plan_open_days",
  // control-plane/api/src/companion-mcp.ts (the trip CONTROL server)
  "get_assistant_names", "set_assistant_names", "report_bug",
] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

export const LENGTH_BUCKETS = ["none", "1_40", "41_160", "161_640", "641_plus"] as const;
export type LengthBucket = (typeof LENGTH_BUCKETS)[number];

export const MEDIA_KINDS = ["none", "photo", "document", "audio", "other", "unclassified"] as const;
export type MediaKindClass = (typeof MEDIA_KINDS)[number];

/**
 * Every field an event may carry — and every column the table has. The
 * migration, the JSON Schema and this list are held equal by tests; adding a
 * column without adding it here (and there) fails one of them.
 */
export const EVENT_FIELDS = [
  "event_id",
  "trip_id",
  "occurred_at",
  "source_service",
  "event_type",
  "turn_id",
  "channel_type",
  "trigger_type",
  "requester_role",
  "outcome",
  "response_latency_ms",
  "message_length_bucket",
  "media_kind",
  "metadata",
  "tool_name",
  "platform",
] as const;
export type EventField = (typeof EVENT_FIELDS)[number];

export const REQUIRED_FIELDS = ["event_id", "occurred_at", "source_service", "event_type", "outcome"] as const;

/**
 * The only keys `metadata` may hold, with their bounds. Whole numbers and
 * booleans, plus two judge keys that are text-shaped but closed: a fixed set of
 * failure reasons, and the configured model id (deployment configuration - a
 * short identifier from an alphabet with no space in it, so nothing a traveller
 * typed can ride in it). Never a free string.
 */
export const JUDGE_FALLBACK_REASONS = ["timeout", "error", "unparseable", "rate_limited", "circuit_open", "queue_full"] as const;
export type JudgeFallbackReason = (typeof JUDGE_FALLBACK_REASONS)[number];

/** Same expression as the migration's CHECK on `metadata.judge_model`. */
export const JUDGE_MODEL_PATTERN = "^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,79}$";
const JUDGE_MODEL = new RegExp(JUDGE_MODEL_PATTERN);

/** Whether a model id may be recorded as `metadata.judge_model`; one that may not is left out, not the event. */
export function isJudgeModelId(value: string): boolean {
  return JUDGE_MODEL.test(value);
}

export const METADATA_FIELDS = {
  attachments_joined: { type: "integer", min: 0, max: 20 },
  documents: { type: "integer", min: 0, max: 20 },
  document_held: { type: "boolean" },
  judge_confidence_pct: { type: "integer", min: 0, max: 100 },
  judge_model: { type: "string", pattern: JUDGE_MODEL_PATTERN },
  judge_fallback_reason: { type: "enum", values: JUDGE_FALLBACK_REASONS },
  judge_below_threshold: { type: "boolean" },
  // proactive_level_changed: the NEW level (1 only when called, 2 follows the conversation, 3 joins in).
  proactive_level: { type: "integer", min: 1, max: 3 },
  // reply_sent / reply_suppressed: the companion stayed silent on a turn that
  // named it (name, @mention, reply to it) - a defect the daily report counts.
  silent_on_addressed: { type: "boolean" },
} as const;
export type MetadataField = keyof typeof METADATA_FIELDS;

export interface EventMetadata {
  attachments_joined?: number;
  documents?: number;
  document_held?: boolean;
  judge_confidence_pct?: number;
  judge_model?: string;
  judge_fallback_reason?: JudgeFallbackReason;
  judge_below_threshold?: boolean;
  proactive_level?: number;
  silent_on_addressed?: boolean;
}

export const MAX_LATENCY_MS = 86_400_000;

/** The facts an inbound message contributes: required non-null for these types. */
const INBOUND_DIMENSIONS = [
  "trip_id",
  "channel_type",
  "trigger_type",
  "requester_role",
  "message_length_bucket",
  "media_kind",
] as const;

/**
 * Per event type: which outcomes it may carry and which fields must be present
 * and non-null. Mirrors the JSON Schema's `allOf` if/then blocks.
 */
export const EVENT_RULES: Record<EventType, { outcomes: readonly Outcome[]; required: readonly EventField[] }> = {
  ignored_not_addressed: { outcomes: ["ignored_not_addressed"], required: INBOUND_DIMENSIONS },
  request_forwarded: { outcomes: ["dispatched"], required: [...INBOUND_DIMENSIONS, "turn_id"] },
  request_to_relay: { outcomes: ["dispatched"], required: [...INBOUND_DIMENSIONS, "turn_id"] },
  turn_lost: {
    outcomes: ["lost_gateway_unavailable", "lost_companion_unreachable"],
    required: INBOUND_DIMENSIONS,
  },
  reply_sent: {
    outcomes: ["reply_delivered", "failed_delivery", "reply_suppressed"],
    required: ["trip_id", "message_length_bucket"],
  },
  relay_tool_completed: {
    outcomes: ["failed_tool", "blocked_by_policy", "correction_proposed", "no_new_information"],
    required: ["trip_id", "turn_id"],
  },
  // The assistant's own fact about one trip-mcp tool call (Hermes plugin,
  // the `post_tool_call` hook — see .agents/hermes-plugins/assistant-events
  // for why `api_request_error` is NOT a source here: it carries no
  // `tool_name`/`result`, so it cannot be attributed to a specific tool
  // call). No `turn_id`: that id is the relay's in-memory hand-off key,
  // created and spent inside emitter.ts and never handed to the assistant,
  // so Hermes has no turn to name — and none of the relay's inbound
  // dimensions apply to a fact the relay never saw. `trip_id` alone,
  // resolved server-side at the ingest route from the caller's Hermes
  // profile (never a trip id in the request body — see hermes-ingest.ts),
  // is what ties the row to a trip.
  // `missing_data` (added for the missing-information control loop, decision
  // 22): the tool call itself succeeded — no error, this is not `failed_tool`
  // — but the trip's own data had nothing to answer with. `tool_name` is
  // required for this event type specifically (not the others) because the
  // control loop's whole point is "the TOP missing items", which needs to
  // know which tool kept coming back empty; no other event type has a
  // comparable "which thing" dimension to name.
  tool_call_completed: {
    outcomes: ["grounded_answer", "failed_tool", "missing_data"],
    required: ["trip_id", "tool_name"],
  },
  // The group judge (relay/group-judge.ts) - a fact about a message NO rule had
  // addressed to the assistant. judge_yes / judge_no / judge_fallback describe
  // that message (response_latency_ms is the judge's own); judge_yes carries the
  // turn_id of the request_forwarded row it caused, which is how the report ties
  // it to the reply that followed. judge_missed is written later, about an earlier
  // judge_no: the same sender's next message in that chat, within three minutes,
  // was addressed by name, @mention or reply (response_latency_ms = the gap).
  // The dimensions are those of the message the event is written on.
  group_judged: {
    outcomes: ["judge_yes", "judge_no", "judge_fallback", "judge_missed"],
    required: INBOUND_DIMENSIONS,
  },
  // /proactive N (dispatch.ts): the trip, which way it moved (the outcome) and the
  // new level (metadata.proactive_level, required - validateAssistantEvent and the
  // table's CHECK both insist). No chat, no person, no message: how many groups turn
  // the assistant down is a KPI, who did it is not recorded.
  proactive_level_changed: {
    outcomes: ["level_raised", "level_lowered"],
    required: ["trip_id", "channel_type", "requester_role", "metadata"],
  },
};

export interface AssistantEvent {
  event_id: string;
  trip_id: string | null;
  occurred_at: string;
  source_service: SourceService;
  event_type: EventType;
  turn_id: string | null;
  channel_type: ChannelType | null;
  trigger_type: TriggerType | null;
  requester_role: RequesterRole | null;
  outcome: Outcome;
  response_latency_ms: number | null;
  message_length_bucket: LengthBucket | null;
  media_kind: MediaKindClass | null;
  metadata: EventMetadata;
  tool_name: ToolName | null;
  platform: Platform | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TRIP_ID = /^trip_[A-Za-z0-9]{8,64}$/;
/**
 * `occurred_at`: RFC 3339 in its strict form — `T`, `Z` or `±hh:mm`, at most six
 * fractional digits (what Postgres keeps). The SAME pattern is the JSON
 * Schema's `occurred_at.pattern`, and the schema's `format: date-time` adds the
 * calendar check `validCalendar` does here; the contract test holds the two
 * equal. The schema is the authoritative side: it was tightened to this
 * pattern rather than this validator loosened to ajv's `date-time`, which
 * also accepts a space separator, `+0900` and `+09` — shapes nothing here
 * emits and that a later non-JS emitter should not be invited to.
 */
export const OCCURRED_AT_PATTERN =
  "^\\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\\d|3[01])T([01]\\d|2[0-3]):[0-5]\\d:[0-5]\\d(\\.\\d{1,6})?(Z|[+-]([01]\\d|2[0-3]):[0-5]\\d)$";
const DATE_TIME = new RegExp(OCCURRED_AT_PATTERN);

/** The day exists in its month (2026-02-30 does not). The pattern has already bounded every other field. */
function validCalendar(value: string): boolean {
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return day >= 1 && day <= daysInMonth;
}

export type ValidationResult =
  | { ok: true; event: AssistantEvent }
  | { ok: false; reason: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype;
}

function inSet<T extends string>(set: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (set as readonly string[]).includes(value);
}

/**
 * Validates one event against the contract.
 *
 * Refuses rather than repairs: an unknown field, an unknown event type, a value
 * outside its set, a missing required dimension. The reason is a fixed code
 * plus, at most, the name of a field from THIS contract — never the offending
 * value, so a refusal cannot echo whatever a bad caller put in.
 *
 * Whether `trip_id` names a real trip is a database question; the writer
 * answers it (`writeAssistantEvents`).
 *
 * The input is SNAPSHOTTED once, and only the snapshot is checked and
 * returned. An accessor property is read exactly once, so a getter cannot pass
 * the check with one value and hand the writer another.
 */
export function validateAssistantEvent(raw: unknown): ValidationResult {
  if (!isPlainObject(raw)) return { ok: false, reason: "NOT_AN_OBJECT" };
  let input: Record<string, unknown>;
  try {
    input = { ...raw };
  } catch {
    return { ok: false, reason: "INVALID" };
  }
  for (const key of Object.keys(input)) {
    if (!(EVENT_FIELDS as readonly string[]).includes(key)) return { ok: false, reason: "UNKNOWN_FIELD" };
  }
  for (const key of REQUIRED_FIELDS) {
    if (input[key] === undefined || input[key] === null) return { ok: false, reason: `MISSING:${key}` };
  }

  if (typeof input.event_id !== "string" || !UUID.test(input.event_id)) return { ok: false, reason: "BAD:event_id" };
  if (typeof input.occurred_at !== "string" || !DATE_TIME.test(input.occurred_at) || !validCalendar(input.occurred_at)) {
    return { ok: false, reason: "BAD:occurred_at" };
  }
  if (!inSet(SOURCE_SERVICES, input.source_service)) return { ok: false, reason: "BAD:source_service" };
  if (!inSet(EVENT_TYPES, input.event_type)) return { ok: false, reason: "BAD:event_type" };
  if (!inSet(OUTCOMES, input.outcome)) return { ok: false, reason: "BAD:outcome" };

  const nullableString = (field: EventField, check: (v: string) => boolean): string | null => {
    const value = input[field];
    if (value === undefined || value === null) return null;
    if (typeof value !== "string" || !check(value)) throw new ContractError(`BAD:${field}`);
    return value;
  };

  try {
    const event: AssistantEvent = {
      event_id: input.event_id,
      trip_id: nullableString("trip_id", (v) => TRIP_ID.test(v)),
      occurred_at: input.occurred_at,
      source_service: input.source_service,
      event_type: input.event_type,
      turn_id: nullableString("turn_id", (v) => UUID.test(v)),
      channel_type: nullableString("channel_type", (v) => inSet(CHANNEL_TYPES, v)) as ChannelType | null,
      trigger_type: nullableString("trigger_type", (v) => inSet(TRIGGER_TYPES, v)) as TriggerType | null,
      requester_role: nullableString("requester_role", (v) => inSet(REQUESTER_ROLES, v)) as RequesterRole | null,
      outcome: input.outcome,
      response_latency_ms: validLatency(input.response_latency_ms),
      message_length_bucket: nullableString("message_length_bucket", (v) => inSet(LENGTH_BUCKETS, v)) as LengthBucket | null,
      media_kind: nullableString("media_kind", (v) => inSet(MEDIA_KINDS, v)) as MediaKindClass | null,
      metadata: validMetadata(input.metadata),
      tool_name: nullableString("tool_name", (v) => inSet(TOOL_NAMES, v)) as ToolName | null,
      platform: nullableString("platform", (v) => inSet(PLATFORMS, v)) as Platform | null,
    };

    const rules = EVENT_RULES[event.event_type];
    if (!rules.outcomes.includes(event.outcome)) return { ok: false, reason: "OUTCOME_NOT_ALLOWED_FOR_TYPE" };
    for (const field of rules.required) {
      if (event[field] === null || event[field] === undefined) return { ok: false, reason: `MISSING:${field}` };
    }
    if (event.event_type === "proactive_level_changed" && event.metadata.proactive_level === undefined) {
      return { ok: false, reason: "MISSING:metadata.proactive_level" };
    }
    return { ok: true, event };
  } catch (error) {
    if (error instanceof ContractError) return { ok: false, reason: error.message };
    return { ok: false, reason: "INVALID" };
  }
}

class ContractError extends Error {}

function validLatency(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_LATENCY_MS) {
    throw new ContractError("BAD:response_latency_ms");
  }
  return value;
}

function validMetadata(value: unknown): EventMetadata {
  // Absent is `{}`; present must be an object — `null` included, as the schema says.
  if (value === undefined) return {};
  if (!isPlainObject(value)) throw new ContractError("BAD:metadata");
  const out: Record<string, number | boolean | string> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (!Object.hasOwn(METADATA_FIELDS, key)) throw new ContractError("UNKNOWN_METADATA_FIELD");
    const rule: MetadataRule = METADATA_FIELDS[key as MetadataField];
    const bad = () => new ContractError(`BAD:metadata.${key}`);
    switch (rule.type) {
      case "boolean":
        if (typeof raw !== "boolean") throw bad();
        break;
      case "integer":
        if (typeof raw !== "number" || !Number.isInteger(raw) || raw < rule.min || raw > rule.max) throw bad();
        break;
      case "string":
        if (typeof raw !== "string" || !JUDGE_MODEL.test(raw)) throw bad();
        break;
      case "enum":
        if (typeof raw !== "string" || !(rule.values as readonly string[]).includes(raw)) throw bad();
        break;
    }
    out[key] = raw as number | boolean | string;
  }
  return out as EventMetadata;
}

type MetadataRule =
  | { readonly type: "integer"; readonly min: number; readonly max: number }
  | { readonly type: "boolean" }
  | { readonly type: "string"; readonly pattern: string }
  | { readonly type: "enum"; readonly values: readonly string[] };

// ── Mapping relay facts onto the vocabulary — unknown resolves to `unclassified` ──

/**
 * Every mapper below fails SAFE in the analytics sense: an input it does not
 * recognise becomes `unclassified`, never a real bucket. A new Telegram chat
 * type, a new person-link role, a new attachment kind — each shows up as a
 * visible `unclassified` count rather than being folded silently into
 * "group" or "organizer" and making a number look better than it is.
 */

/**
 * Telegram's OWN `chat.type`, as the update carried it, + the sender's role → channel.
 *
 * Deliberately the raw Telegram value and not `WireSessionSource.chat_type`:
 * normalize.ts's `mapChatType` folds every unrecognised Telegram type into
 * `group` (the safe reading for ROUTING), which would make `unclassified`
 * unreachable here and count a new chat kind as family-group traffic. A forum
 * topic arrives as `supergroup`, so it is `group` either way.
 *
 * `other` covers a DM from anyone the trip has not linked as its organizer,
 * and a channel (which the poll loop does not subscribe to today).
 *
 * WHATSAPP (spec 625): the relay passes the chat's kind from the SHAPE of its id (`chatKind`, identity.ts), `"private"` or
 * `"group"`, and both classify here as they do for Telegram. An id of no accepted shape is passed as nothing and lands in
 * `unclassified`, so a new kind of chat is never counted as family-group traffic.
 */
export function channelTypeOf(telegramChatType: string | null | undefined, role: RequesterRole): ChannelType {
  switch (telegramChatType) {
    case "private":
      return role === "organizer" ? "organizer_dm" : "other";
    case "group":
    case "supergroup":
      return "group";
    case "channel":
      return "other";
    default:
      return "unclassified";
  }
}

/**
 * A `trip_person_links.role` (or its absence) → requester role.
 *
 * No link is `unknown`, not `participant`: only organizers are linked today
 * (migration 0051), so an unlinked sender might be a family member or an
 * organizer on an account the trip never linked. Guessing either would be a
 * number that looks better than it is.
 */
export function requesterRoleOf(linkRole: string | null | undefined): RequesterRole {
  if (linkRole === null || linkRole === undefined) return "unknown";
  // A secondary organizer (#523) is still an organizer asking, for counting; the role value differs so authority can tell them apart.
  if (linkRole === "organizer" || linkRole === "secondary_organizer") return "organizer";
  if (linkRole === "participant") return "participant";
  return "unclassified";
}

/** A relay attachment kind (`MediaKind` in media-store.ts), or none. */
export function mediaKindOf(kind: string | null | undefined): MediaKindClass {
  switch (kind) {
    case null:
    case undefined:
      return "none";
    case "image":
      return "photo";
    case "document":
      return "document";
    case "voice":
    case "audio":
      return "audio";
    case "video":
      return "other";
    default:
      return "unclassified";
  }
}

/** Length of what the person wrote, never the text itself. */
export function lengthBucketOf(length: number): LengthBucket {
  if (!Number.isFinite(length) || length <= 0) return "none";
  if (length <= 40) return "1_40";
  if (length <= 160) return "41_160";
  if (length <= 640) return "161_640";
  return "641_plus";
}

/** Clamp a count into metadata's bounds, so a burst of 30 files cannot make an event invalid. */
export function boundedCount(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.min(Math.floor(value), METADATA_FIELDS.documents.max);
}
