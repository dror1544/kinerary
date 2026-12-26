// The Cost page's "cost per day" chart, as pure functions: which days are drawn, how tall the scale is, which day names are written and
// what each bar says. The component (CostChart.tsx) only draws what these return. Days are UTC calendar days, the same as the server's
// day grouping, so every date here is read from the text "YYYY-MM-DD" and never through a local time zone.
import { money } from "./money";

/** The shape of one `by=day` row of the usage report that the chart reads. */
export interface DayRowInput { key: string | null; calls: number; costUsd: string | null; unpricedCalls: number }

export interface DaySlot {
  day: string;
  calls: number;
  /** Dollars as a number for the bar's height; null when no call of the day has a cost (unknown, never drawn as zero). */
  cost: number | null;
  /** The exact decimal string the server sent, for the words. */
  costText: string | null;
  /** Calls of the day that have no known cost. */
  unpriced: number;
}

/** The server refuses a longer range, so the chart never draws more slots than this. */
export const MAX_SLOTS = 400;
/** The least distance, in pixels, between the middles of two day names. A name is about 36 px wide; the rest keeps a clamped end name off its neighbour. */
export const LABEL_GAP = 54;
const DAY_MS = 86_400_000;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const DAY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

function parseDay(text: string): number | null {
  const match = DAY_PATTERN.exec(text);
  if (!match) return null;
  const time = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return new Date(time).toISOString().slice(0, 10) === text ? time : null;
}

/** "2026-12-26" -> "26 Dec". Text it cannot read comes back as it was. */
export function dayLabel(day: string): string {
  const match = DAY_PATTERN.exec(day);
  const month = match ? MONTHS[Number(match[2]) - 1] : undefined;
  return match && month ? `${Number(match[3])} ${month}` : day;
}

/**
 * One slot for every day from `from` to `to`, oldest first, with the day's row where there is one. A day with no usage is a slot with no
 * calls, so the days keep their place. A cleared, reversed or over-long range gives no slots, and so no chart.
 */
export function buildSlots(from: string, to: string, rows: DayRowInput[]): DaySlot[] {
  const first = parseDay(from);
  const last = parseDay(to);
  if (first === null || last === null || last < first) return [];
  const length = Math.round((last - first) / DAY_MS) + 1;
  if (length > MAX_SLOTS) return [];
  const byDay = new Map<string, DayRowInput>();
  for (const row of rows) if (row.key !== null) byDay.set(row.key, row);
  const slots: DaySlot[] = [];
  for (let index = 0; index < length; index += 1) {
    const day = new Date(first + index * DAY_MS).toISOString().slice(0, 10);
    const row = byDay.get(day);
    const cost = row && row.costUsd !== null ? Number(row.costUsd) : null;
    slots.push({
      day, calls: row?.calls ?? 0, cost: cost !== null && Number.isFinite(cost) ? cost : null,
      costText: row?.costUsd ?? null, unpriced: row?.unpricedCalls ?? 0,
    });
  }
  return slots;
}

const roundTo = (value: number) => Number(value.toFixed(10));

/**
 * A round top for the value axis: a step of 1, 2 or 5 times a power of ten, the smallest that needs no more than four steps above zero,
 * so the axis has three to five gridlines counting the zero line. No cost at all still gets a scale (never a division by zero).
 */
export function niceScale(max: number): { step: number; max: number; ticks: number[] } {
  const top = Number.isFinite(max) && max > 0 ? max : 1;
  const start = Math.floor(Math.log10(top)) - 1;
  for (let exponent = start; exponent < start + 12; exponent += 1) {
    for (const multiple of [1, 2, 5]) {
      const step = roundTo(multiple * Math.pow(10, exponent));
      const steps = Math.ceil(top / step - 1e-9);
      if (steps <= 4) return { step, max: roundTo(step * steps), ticks: Array.from({ length: steps + 1 }, (_, i) => roundTo(i * step)) };
    }
  }
  return { step: top, max: top, ticks: [0, top] };
}

/** "$0", "$10", "$1,500", "$0.05": whole dollars when the step is whole, and as many places as the step needs when it is not. */
export function axisLabel(value: number, step: number): string {
  if (value === 0) return "$0";
  const places = step >= 1 ? 0 : Math.max(2, Math.ceil(-Math.log10(step) - 1e-9));
  return `$${value.toLocaleString("en-US", { minimumFractionDigits: places, maximumFractionDigits: places })}`;
}

/**
 * The slots whose day name is written. Every slot when there are ten or fewer and the names fit; otherwise about six, evenly spaced and
 * ending on the first and last, and fewer when the chart is too narrow for six (a phone) so two names never touch.
 */
export function labelIndexes(count: number, plotWidth: number): number[] {
  if (count <= 0) return [];
  if (count === 1) return [0];
  const perSlot = plotWidth / count;
  for (let wanted = count <= 10 ? count : 6; wanted > 1; wanted -= 1) {
    const picked = Array.from({ length: wanted }, (_, i) => Math.round((i * (count - 1)) / (wanted - 1)));
    const tightest = Math.min(...picked.slice(1).map((index, i) => (index - picked[i]!) * perSlot));
    if (tightest >= LABEL_GAP) return picked;
  }
  return [0];
}

const plural = (n: number, word: string) => `${n.toLocaleString("en-US")} ${word}${n === 1 ? "" : "s"}`;

/** What one day says, for the readout and for the bar's accessible name: "26 Dec: $6.20, 412 calls, 3 with unknown cost". */
export function slotName(slot: Pick<DaySlot, "day" | "calls" | "cost" | "costText" | "unpriced">): string {
  const label = dayLabel(slot.day);
  if (slot.calls === 0) return `${label}: no calls`;
  if (slot.cost === null || slot.costText === null) return `${label}: cost unknown, ${plural(slot.calls, "call")}`;
  const parts = [money(slot.costText), plural(slot.calls, "call")];
  if (slot.unpriced > 0) parts.push(`${slot.unpriced.toLocaleString("en-US")} with unknown cost`);
  return `${label}: ${parts.join(", ")}`;
}
