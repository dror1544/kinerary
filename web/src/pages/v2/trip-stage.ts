import type { TripSummary } from "../../api";

/**
 * What stage a trip is in, said once for the organizer dashboard's new look (docs/specs/sprint-9/x-dashboard-user-pages.md, S1):
 * the one status pill on a My trips row and the one on the trip page's header read the same answer, and "step n of 4" is counted
 * the same way as the four setup steps the trip page shows (ProductApp.tsx, TripSetup).
 */
export type TripStage = { kind: "live" | "ended" | "setup" | "attention"; label: string; step?: number };

/** From `ready_private` on, the four setup steps are done. Any state this list does not know is NOT done: the steps stay on screen. */
const SETUP_DONE = new Set(["ready_private", "activation_approved", "active", "completed", "sealed"]);
const ENDED = new Set(["completed", "sealed"]);

export const humanize = (value: string) => value.replaceAll("_", " ").replace(/^./, (letter) => letter.toUpperCase());

export const setupIsComplete = (trip: Pick<TripSummary, "lifecycleState">) => SETUP_DONE.has(trip.lifecycleState);

/** How many of the four setup steps are done (0 to 4): the same four tests as the page's WorkflowSteps. */
export function stepsDone(trip: TripSummary): number {
  const paused = trip.interview?.paused === true;
  return [
    Boolean(trip.interview) && !paused,
    trip.lifecycleState !== "draft" && trip.lifecycleState !== "intake_in_progress",
    Boolean(trip.provisioning),
    Boolean(trip.provisioning) && trip.provisioning!.planStatus !== "pending_approval",
  ].filter(Boolean).length;
}

export function tripStage(trip: TripSummary): TripStage {
  if (ENDED.has(trip.lifecycleState)) return { kind: "ended", label: "Ended" };
  if (trip.nextAction === "retry_provisioning" || trip.provisioning?.safeErrorCode) return { kind: "attention", label: "Needs attention" };
  if (trip.runtimeReady) return { kind: "live", label: "Live" };
  const step = Math.min(4, stepsDone(trip) + 1);
  return { kind: "setup", step, label: `${step <= 2 ? "Interview" : "Setup"} · step ${step} of 4` };
}

/** "Mar 28 – Apr 12, 2027" from two ISO dates, in the page's language; one date alone, or "Dates are flexible". */
export function dateRange(start: string | null, end: string | null, language = document.documentElement.lang || "en"): string {
  const parse = (value: string | null) => {
    const date = value ? new Date(`${value.slice(0, 10)}T00:00:00Z`) : null;
    return date && !Number.isNaN(date.getTime()) ? date : null;
  };
  const from = parse(start), to = parse(end);
  const format = (date: Date, options: Intl.DateTimeFormatOptions) => {
    try { return date.toLocaleDateString(language, { ...options, timeZone: "UTC" }); } catch { return date.toLocaleDateString("en", { ...options, timeZone: "UTC" }); }
  };
  if (from && to) {
    const sameYear = from.getUTCFullYear() === to.getUTCFullYear();
    const sameMonth = sameYear && from.getUTCMonth() === to.getUTCMonth();
    // "Dec 2 – 6, 2026", "Mar 28 – Apr 12, 2027", "Dec 28, 2026 – Jan 3, 2027"
    const first = format(from, sameYear ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" });
    // Intl has no "day and year" pattern ("2026 (day: 6)" in English), so the shared month is left out by hand.
    const last = sameMonth ? `${to.getUTCDate()}, ${to.getUTCFullYear()}` : format(to, { month: "short", day: "numeric", year: "numeric" });
    return `${first} – ${last}`;
  }
  const only = from ?? to;
  return only ? format(only, { month: "short", day: "numeric", year: "numeric" }) : "Dates are flexible";
}

/** Two letters for a trip's tile: the first letters of its first two words ("Alsace Christmas markets" is AC). */
export function initials(title: string): string {
  const words = title.trim().split(/\s+/).filter(Boolean);
  const letters = words.length > 1 ? `${words[0]![0]}${words[1]![0]}` : (words[0] ?? "").slice(0, 2);
  return (letters || "?").toLocaleUpperCase();
}
