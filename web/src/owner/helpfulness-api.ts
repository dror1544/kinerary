// The helpfulness pages' client (docs/specs/sprint-10/x-owner-f5-helpfulness.md, sections 3 to 5). It calls `/v1/owner/helpfulness*` and nothing
// else, through owner-api.ts's `call`, so it carries the owner's own session cookie and exists only on the owner host. Both calls are GETs.
//
// Everything on the wire is a count, a closed-set word, a tool name or a model service: no name, no phone, no chat id, no message text.
import { call, OwnerApiError } from "./owner-api";
import { SERVICE_LABEL, type LimitService } from "./strategy-api";

/** A rate with the two counts it was divided from. `value` is a fraction (0 to 1), or null when there is nothing to divide: "no data", never 0%. For a reply time `value` is milliseconds and `denominator` the number of replies. */
export interface Rate { value: number | null; numerator: number; denominator: number }

export interface Scorecard {
  asked: number; forwarded: number; toRelay: number; lost: number;
  replyDelivered: Rate; noReply: Rate; lostRate: Rate;
  replyP50Ms: Rate; replyP95Ms: Rate;
  silentWhenNamed: number; repliesRefused: number; repliesDelivered: number;
  groupAddressed: Rate;
  toolGrounded: Rate; toolMissing: Rate; toolFailed: number; toolOutcomes: number;
  missingByTool: Array<{ tool: string; count: number }>;
  backupModel: { recorded: boolean; overall: Rate; byService: Array<{ service: string; rate: Rate }> };
  judgeNoAnswer: Rate; askedAgain: Rate;
  correctionsProposed: number; documentReads: number;
  proactiveLowered: number; proactiveRaised: number;
}

export interface HelpfulnessTrip { tripId: string; slug: string; state: string; retired: boolean }
export interface HelpfulnessNotes {
  notMeasurable: Array<{ key: string; reason: string }>;
  caveats: string[];
}
export interface HelpfulnessFleet extends HelpfulnessNotes {
  timeZone: string; from: string; until: string; recorded: boolean;
  trips: Array<HelpfulnessTrip & { days: number; total: Scorecard }>;
}
export interface HelpfulnessTripView extends HelpfulnessNotes {
  timeZone: string; from: string; until: string; recorded: boolean;
  trip: HelpfulnessTrip;
  total: Scorecard;
  /** Newest first, recorded days only. */
  days: Array<{ day: string; card: Scorecard }>;
}

/** The range and the zone, as the page keeps them in the URL: both days inclusive, `tz` an IANA name. */
export interface HelpfulnessQuery { from: string; until: string; tz: string }

const base = "/v1/owner/helpfulness";
/** The query string for the API, and for a link that keeps the range and the zone. */
export const rangeSearch = (query: HelpfulnessQuery) => new URLSearchParams({ from: query.from, until: query.until, tz: query.tz }).toString();
export const fleetKey = (query: HelpfulnessQuery) => ["owner-helpfulness", "fleet", query.from, query.until, query.tz];
export const tripKey = (id: string, query: HelpfulnessQuery) => ["owner-helpfulness", "trip", id, query.from, query.until, query.tz];

export const helpfulnessApi = {
  fleet: (query: HelpfulnessQuery) => call<HelpfulnessFleet>("GET", `${base}?${rangeSearch(query)}`),
  trip: (id: string, query: HelpfulnessQuery) => call<HelpfulnessTripView>("GET", `${base}/trips/${encodeURIComponent(id)}?${rangeSearch(query)}`),
};

// ── The range ────────────────────────────────────────────────────────────────

export const defaultTimeZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

/** The calendar day it is in `tz` at `now`, as YYYY-MM-DD. A zone the browser does not know reads as UTC here; the server then refuses it in words. */
export function todayIn(tz: string, now: Date = new Date()): string {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

export function addDays(day: string, delta: number): string {
  const [year = 0, month = 1, date = 1] = day.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, date + delta)).toISOString().slice(0, 10);
}

/** The last seven days, ending today in `tz`. */
export function defaultRange(tz: string, now: Date = new Date()): { from: string; until: string } {
  const until = todayIn(tz, now);
  return { from: addDays(until, -6), until };
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "Thu 24 Dec": a local day as a person says it. */
export function dayLabel(day: string): string {
  const [year = 0, month = 1, date = 1] = day.split("-").map(Number);
  const when = new Date(Date.UTC(year, month - 1, date));
  return `${WEEKDAYS[when.getUTCDay()]} ${date} ${MONTHS[when.getUTCMonth()]}`;
}

// ── Numbers in words ─────────────────────────────────────────────────────────

export const NO_DATA = "no data";
export const NOT_RECORDED = "not recorded";
export const formatCount = (value: number) => value.toLocaleString("en-US");

/**
 * "93% · 42 of 45": the percentage and the two counts it was divided from. A rate with nothing to divide is "no data", never 0%. A rate that is
 * not quite 0 or 100 never reads as 0 or 100: it is "<1%" or ">99%".
 */
export function formatRate(rate: Rate): string {
  if (rate.value === null) return NO_DATA;
  const percent = Math.round(rate.value * 100);
  const words = rate.value > 0 && percent < 1 ? "<1%" : rate.value < 1 && percent > 99 ? ">99%" : `${percent}%`;
  return `${words} · ${formatCount(rate.numerator)} of ${formatCount(rate.denominator)}`;
}

/** A reply time in seconds, one decimal; "no data" when no reply was timed. */
export const formatSeconds = (rate: Rate): string => (rate.value === null ? NO_DATA : `${(rate.value / 1000).toFixed(1)} s`);
/** "4.2 s · 42 replies": the time and how many replies it was taken from. */
export const formatLatency = (rate: Rate): string =>
  rate.value === null ? NO_DATA : `${formatSeconds(rate)} · ${formatCount(rate.denominator)} ${rate.denominator === 1 ? "reply" : "replies"}`;

/** A service name from the usage ledger, in the owner's words; an id this page does not know is shown as it is, never hidden. */
export const serviceName = (service: string) => SERVICE_LABEL[service as LimitService] ?? service;

// ── Refusals ─────────────────────────────────────────────────────────────────

/** The sentence for a refusal: the three 400 words, a missing trip, and one for the rest. The server's word itself is never shown. */
export function describeHelpfulnessError(error: unknown, scope: "trip" | "fleet" = "trip"): string {
  if (!(error instanceof OwnerApiError)) return "The request could not be completed.";
  if (error.status === 404 && scope === "trip") return "No such trip.";
  switch (error.code) {
    case "range_too_long": return "Choose at most 31 days.";
    case "too_many_events": return "That is too much to show at once. Choose fewer days.";
    case "bad_time_zone": return "That time zone is not known.";
    case "bad_range": return "Those days are not valid. Choose a first day that is not after the last day.";
    default: return "The request could not be completed.";
  }
}
