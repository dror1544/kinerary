/**
 * The words of the flight line (docs/specs/sprint-9/x-flight-status-watch.md, AC-22).
 *
 * Pure: one flight and its new changes in, one plain-text message out. Fixed templates, English and Hebrew, written here and
 * not by a model. Everything that arrives is data and is checked again here, whatever the site already checked: a gate or
 * terminal is a short plain value or it is left out, a time is an instant or it is left out, the flight's name is cleaned as the
 * plan-change line cleans a title. The input type has no field for a confirmation, a passenger or a note, so a caller cannot
 * pass one by mistake. Plain text: no parse mode, so nothing in it can be markup.
 *
 * Times are the AIRPORT's own clock (departure in the origin's zone, arrival in the destination's), because that is the clock on
 * the board the family reads; a time on another day than the flight's says its day. Days are written as the day, never ISO.
 */
import { cleanTitle, type LineLanguage } from "./plan-change-line.js";

export const FLIGHT_CHANGE_KINDS = [
  "gate_origin", "gate_destination", "terminal_origin", "terminal_destination", "baggage_claim", "departure_time", "arrival_time", "status",
] as const;
export type FlightChangeKind = (typeof FLIGHT_CHANGE_KINDS)[number];

export interface FlightLineChange {
  kind: FlightChangeKind;
  previous: string | null;
  current: string | null;
}

export interface FlightLineFlight {
  name: string;
  /** YYYY-MM-DD: the flight's day. */
  date_from: string;
  origin_tz: string | null;
  destination_tz: string | null;
}

const WEEKDAYS: Record<LineLanguage, readonly string[]> = {
  en: ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"],
  he: ["יום ראשון", "יום שני", "יום שלישי", "יום רביעי", "יום חמישי", "יום שישי", "יום שבת"],
};
const MONTHS: Record<LineLanguage, readonly string[]> = {
  en: ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"],
  he: ["ינואר", "פברואר", "מרץ", "אפריל", "מאי", "יוני", "יולי", "אוגוסט", "ספטמבר", "אוקטובר", "נובמבר", "דצמבר"],
};
const PLACE = /^[A-Za-z0-9 /-]{1,12}$/;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const DASH = " — ";

const WORDS = {
  en: {
    heading: "Flight update", was: "was", cancelled: "Cancelled", diverted: "Diverted",
    departure: "Departure", arrival: "Arrival", now: "now",
    gate_origin: "Departure gate", gate_destination: "Arrival gate", terminal_origin: "Departure terminal", terminal_destination: "Arrival terminal", baggage_claim: "Baggage claim",
  },
  he: {
    heading: "עדכון טיסה", was: "במקום", cancelled: "בוטלה", diverted: "הוסטה",
    departure: "המראה", arrival: "נחיתה", now: "עכשיו",
    gate_origin: "שער עלייה", gate_destination: "שער בנחיתה", terminal_origin: "טרמינל יציאה", terminal_destination: "טרמינל נחיתה", baggage_claim: "קרוסלת מזוודות",
  },
} as const;

const place = (value: string | null): string | null => (typeof value === "string" && PLACE.test(value) ? value : null);

function parts(ms: number, timeZone: string | null): { day: string; time: string } | null {
  try {
    const p = new Intl.DateTimeFormat("en-CA", { timeZone: timeZone || "UTC", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(ms));
    const pick = (type: string) => p.find((x) => x.type === type)?.value;
    return { day: `${pick("year")}-${pick("month")}-${pick("day")}`, time: `${pick("hour")}:${pick("minute")}` };
  } catch {
    return null;
  }
}

function dayText(day: string, language: LineLanguage): string {
  const [y, m, d] = day.split("-").map(Number);
  const weekday = WEEKDAYS[language][new Date(Date.UTC(y!, m! - 1, d!)).getUTCDay()]!;
  const month = MONTHS[language][m! - 1] ?? "";
  return language === "he" ? `${weekday}, ${d} ב${month}` : `${weekday}, ${month} ${d}`;
}

/** An instant as the airport's clock shows it: "06:40", or "Thursday, Dec 3, 00:20" when it is not the flight's own day. */
function clock(value: string | null, timeZone: string | null, flightDay: string, language: LineLanguage): string | null {
  const ms = typeof value === "string" ? Date.parse(value) : NaN;
  if (!Number.isFinite(ms)) return null;
  const p = parts(ms, timeZone);
  if (!p) return null;
  return p.day === flightDay ? p.time : `${dayText(p.day, language)}, ${p.time}`;
}

function lineFor(change: FlightLineChange, flight: FlightLineFlight, language: LineLanguage): string | null {
  const w = WORDS[language];
  const he = language === "he";
  switch (change.kind) {
    case "gate_origin": case "gate_destination": case "terminal_origin": case "terminal_destination": case "baggage_claim": {
      const now = place(change.current);
      if (!now) return null;
      const before = place(change.previous);
      return `${w[change.kind]} ${now}${before ? ` (${w.was} ${before})` : ""}`;
    }
    case "departure_time": case "arrival_time": {
      const zone = change.kind === "departure_time" ? flight.origin_tz : flight.destination_tz;
      const now = clock(change.current, zone, flight.date_from, language);
      if (!now) return null;
      const before = clock(change.previous, zone, flight.date_from, language);
      const label = change.kind === "departure_time" ? w.departure : w.arrival;
      return he ? `${label} ${w.now} ב-${now}${before ? ` (${w.was} ${before})` : ""}` : `${label} ${w.now} ${now}${before ? ` (${w.was} ${before})` : ""}`;
    }
    case "status":
      return change.current === "cancelled" ? w.cancelled : change.current === "diverted" ? w.diverted : null;
    default:
      return null;
  }
}

/** The message for one flight, or null when nothing in it can be put into words (the row is then skipped, not sent empty). */
export function renderFlightChangeLine(flight: FlightLineFlight, changes: readonly FlightLineChange[], language: LineLanguage): string | null {
  const name = cleanTitle(flight.name);
  if (!name || !ISO_DAY.test(flight.date_from)) return null;
  const lines = changes.map((change) => lineFor(change, flight, language)).filter((line): line is string => line !== null);
  if (lines.length === 0) return null;
  const heading = `${WORDS[language].heading}: ${name}${DASH}${dayText(flight.date_from, language)}`;
  return lines.length === 1 ? `${heading}${DASH}${lines[0]}` : [heading, ...lines.map((line) => `• ${line}`)].join("\n");
}
