// What the site says about a flight's changes (docs/specs/sprint-9/x-flight-status-watch.md, AC-24, AC-25). The SERVER decides what
// changed (it kept the earlier values); this only words it, in one place, for the Flights tab and the Trip anchors alike.
// Nothing here infers a change from a value: a gate is shown as a gate, and "was" appears only when the server sent a change.
type Lang = "en" | "he";
const copy = (lang: Lang, en: string, he: string) => (lang === "he" ? he : en);

export type FlightChangeKind =
  | "gate_origin" | "gate_destination" | "terminal_origin" | "terminal_destination" | "baggage_claim" | "departure_time" | "arrival_time" | "status";

/** One change the server recorded: GET /api/operations/flights `changes`. */
export type FlightChangeRow = { id: number; kind: FlightChangeKind; previous: string | null; current: string | null; observed_at: string };

/** The parts of the provider's observation the site shows. Every one may be absent: unknown is never a value. */
export type FlightObservation = {
  status?: string | null; cancelled?: boolean; diverted?: boolean;
  gate_origin?: string | null; gate_destination?: string | null; terminal_origin?: string | null; terminal_destination?: string | null; baggage_claim?: string | null;
  scheduled_out?: string | null; estimated_out?: string | null; actual_out?: string | null;
  scheduled_in?: string | null; estimated_in?: string | null; actual_in?: string | null;
  origin_code?: string | null; destination_code?: string | null; origin_tz?: string | null; destination_tz?: string | null;
};

const asObservation = (status: unknown): FlightObservation | null => (status && typeof status === "object" && !Array.isArray(status) ? (status as FlightObservation) : null);

/** "06:40" on the airport's own clock; null for a value that is not an instant. */
export function airportTime(value: string | null | undefined, timeZone: string | null | undefined): string | null {
  const ms = typeof value === "string" ? Date.parse(value) : NaN;
  if (!Number.isFinite(ms)) return null;
  try {
    return new Intl.DateTimeFormat("en-GB", { timeZone: timeZone || "UTC", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(ms));
  } catch {
    return null;
  }
}

const LABELS: Record<Exclude<FlightChangeKind, "departure_time" | "arrival_time" | "status">, { en: string; he: string }> = {
  gate_origin: { en: "Departure gate", he: "שער עלייה" },
  gate_destination: { en: "Arrival gate", he: "שער בנחיתה" },
  terminal_origin: { en: "Departure terminal", he: "טרמינל יציאה" },
  terminal_destination: { en: "Arrival terminal", he: "טרמינל נחיתה" },
  baggage_claim: { en: "Baggage claim", he: "קרוסלת מזוודות" },
};

/** One change in words: "Departure gate B42 (was B12)", "Departure now 06:40 (was 06:00)", "Cancelled". */
export function describeChange(change: FlightChangeRow, observation: FlightObservation | null, lang: Lang): string {
  const was = (value: string | null | undefined) => (value ? ` (${copy(lang, "was", "במקום")} ${value})` : "");
  switch (change.kind) {
    case "departure_time": case "arrival_time": {
      const zone = change.kind === "departure_time" ? observation?.origin_tz : observation?.destination_tz;
      const now = airportTime(change.current, zone) ?? "";
      const before = airportTime(change.previous, zone);
      const label = change.kind === "departure_time" ? copy(lang, "Departure", "המראה") : copy(lang, "Arrival", "נחיתה");
      return lang === "he" ? `${label} עכשיו ב-${now}${was(before)}` : `${label} now ${now}${was(before)}`;
    }
    case "status":
      return change.current === "cancelled" ? copy(lang, "Cancelled", "בוטלה") : change.current === "diverted" ? copy(lang, "Diverted", "הוסטה") : copy(lang, "Status changed", "המצב השתנה");
    default:
      return `${LABELS[change.kind][lang]} ${change.current ?? ""}${was(change.previous)}`;
  }
}

/** The facts a row shows under the flight's name: the departure gate and terminal, the baggage claim, and the departure time. */
export function flightFacts(status: unknown, lang: Lang): string[] {
  const o = asObservation(status);
  if (!o) return [];
  const facts: string[] = [];
  if (o.gate_origin) facts.push(`${copy(lang, "Gate", "שער")} ${o.gate_origin}`);
  if (o.terminal_origin) facts.push(`${copy(lang, "Terminal", "טרמינל")} ${o.terminal_origin}`);
  if (o.baggage_claim) facts.push(`${copy(lang, "Baggage", "מזוודות")} ${o.baggage_claim}`);
  const departs = airportTime(o.actual_out || o.estimated_out || o.scheduled_out, o.origin_tz);
  if (departs) facts.push(`${copy(lang, "Departs", "המראה")} ${departs}`);
  return facts;
}

export const hasChanges = (changes: readonly FlightChangeRow[] | undefined): boolean => Array.isArray(changes) && changes.length > 0;
