import { z } from "zod";

/**
 * The dates part of Edit trip (docs/specs/sprint-9/x-dashboard-user-pages.md, S4: D2, AC-13 to AC-16).
 *
 * The control plane sends the trip site the TARGET days, never an offset: the site works out the move against the dates it has now, so a
 * retry after "the site took it but the row write failed" moves nothing a second time. A return date may be empty (stored NULL, shown as
 * "no return date yet"); what an open-ended trip DOES is another spec's (x-backpacker-open-end), and this one only accepts the empty value.
 * The site's answer is read through a schema, so a site that is too old to know dates (it answers a name-only 400) is a sentence, not
 * a silent no-op.
 */

const DAY = /^\d{4}-\d{2}-\d{2}$/;
export function isRealDay(value: unknown): value is string {
  if (typeof value !== "string" || !DAY.test(value)) return false;
  const t = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === value;
}

export interface TripDatesRequest { startDate: string | null; endDate: string | null; changed: boolean }

/**
 * What the owner asked, against what the trip row holds. `startDate` may not be cleared; `endDate` may be empty (`null` or ""). The end
 * has to follow the start when both are set. An unchanged pair is `changed: false`, which the route answers without touching anything.
 */
export function parseDatesChange(
  fields: Record<string, unknown>,
  row: { start_date: string | null; end_date: string | null },
): { ok: true; value: TripDatesRequest } | { ok: false; sentence: string } {
  let startDate = row.start_date;
  let endDate = row.end_date;
  if (Object.hasOwn(fields, "startDate")) {
    if (!isRealDay(fields.startDate)) return { ok: false, sentence: "The departure date has to be a real day. It cannot be left empty." };
    startDate = fields.startDate;
  }
  if (Object.hasOwn(fields, "endDate")) {
    const value = fields.endDate;
    if (value === null || value === "") endDate = null;
    else if (isRealDay(value)) endDate = value;
    else return { ok: false, sentence: "The return date has to be a real day, or left empty." };
  }
  if (startDate === null) return { ok: false, sentence: "Set the departure date first: the return date follows it." };
  if (endDate !== null && endDate < startDate) return { ok: false, sentence: "The return date is before the departure date." };
  return { ok: true, value: { startDate, endDate, changed: startDate !== row.start_date || endDate !== row.end_date } };
}

const count = z.number().int().min(0).max(100_000);
const day = z.string().regex(DAY).nullable();
const siteSummarySchema = z.object({
  offset_days: z.number().int().min(-36_500).max(36_500),
  running: z.boolean(),
  today: day,
  old_range: z.object({ start: day, end: day }),
  new_range: z.object({ start: day, end: day }),
  days_moved: count,
  items_moved: count,
  items_unscheduled: count,
  headlines_removed: count,
  days_kept_as_they_are: count,
  new_empty_days: count,
  flagged: z.array(z.object({
    booking_id: z.number().int(),
    name: z.string().max(300),
    type: z.string().max(40),
    date_from: day,
    date_to: day,
    reason: z.enum(["outside_trip_dates", "plan_item_moved"]),
  })).max(500),
});

/** What the panel shows before Save and after it: how many days move, what "today" is, what stays, which reservations no longer fit. */
export interface TripDatesSummary {
  offsetDays: number;
  running: boolean;
  today: string | null;
  oldRange: { start: string | null; end: string | null };
  newRange: { start: string | null; end: string | null };
  daysMoved: number;
  itemsMoved: number;
  itemsUnscheduled: number;
  headlinesRemoved: number;
  daysKeptAsTheyAre: number;
  newEmptyDays: number;
  flagged: Array<{ bookingId: number; name: string; type: string; from: string | null; to: string | null; reason: "outside_trip_dates" | "plan_item_moved" }>;
}

export type SiteDatesOutcome =
  | { kind: "ok"; dates: TripDatesSummary }
  | { kind: "running"; dates: TripDatesSummary };

/** The site answered, but not in a way that proves it changed dates (an older site). Never retried into silence. */
export class SiteTooOldForDatesError extends Error {
  constructor() { super("RUNTIME_TRIP_DATES_NOT_SUPPORTED"); }
}

function summaryFrom(raw: unknown): TripDatesSummary {
  const parsed = siteSummarySchema.safeParse(raw);
  if (!parsed.success) throw new SiteTooOldForDatesError();
  const s = parsed.data;
  return {
    offsetDays: s.offset_days, running: s.running, today: s.today, oldRange: s.old_range, newRange: s.new_range,
    daysMoved: s.days_moved, itemsMoved: s.items_moved, itemsUnscheduled: s.items_unscheduled, headlinesRemoved: s.headlines_removed,
    daysKeptAsTheyAre: s.days_kept_as_they_are, newEmptyDays: s.new_empty_days,
    flagged: s.flagged.map((f) => ({ bookingId: f.booking_id, name: f.name, type: f.type, from: f.date_from, to: f.date_to, reason: f.reason })),
  };
}

/** One call to the trip's site through the runtime gateway (`POST /internal/t/<trip>/trip-details`, the same route the name uses). */
export async function postTripDates(
  runtimeOrigin: string,
  apiKey: string,
  input: { tripId: string; updatedBy: string; startDate: string; endDate: string | null; preview: boolean; confirmRunning: boolean },
): Promise<SiteDatesOutcome> {
  const response = await fetch(`${runtimeOrigin}/internal/t/${encodeURIComponent(input.tripId)}/trip-details`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": apiKey },
    body: JSON.stringify({
      tripId: input.tripId, updatedBy: input.updatedBy, dates: { departure: input.startDate, returnDate: input.endDate },
      ...(input.preview ? { preview: true } : {}), ...(input.confirmRunning ? { confirmRunning: true } : {}),
    }),
    redirect: "manual",
    signal: AbortSignal.timeout(15_000),
  });
  const answer = await response.json().catch(() => null) as { error?: unknown; dates?: unknown; applied?: unknown } | null;
  if (response.status === 409 && answer?.error === "running_needs_confirm") return { kind: "running", dates: summaryFrom(answer.dates) };
  // A site from before dates answers a name-only 400: that is "not updated yet", not an outage.
  if (response.status === 400 && answer?.error === "invalid_title") throw new SiteTooOldForDatesError();
  if (!response.ok) throw new Error(`RUNTIME_TRIP_DATES_FAILED_${response.status}`);
  if (!answer || typeof answer.dates !== "object" || answer.dates === null) throw new SiteTooOldForDatesError();
  const dates = answer.dates as { applied?: unknown };
  // A real change must say it was applied: a 200 that does not is not trusted.
  if (!input.preview && dates.applied !== true) throw new SiteTooOldForDatesError();
  return { kind: "ok", dates: summaryFrom(answer.dates) };
}
