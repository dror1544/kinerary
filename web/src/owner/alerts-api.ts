// The budget alerts client and its words (docs/specs/sprint-10/x-owner-f6-provider-status-alerts.md, sections 5.3, 5.4 and 7). It calls
// `/v1/owner/alerts*` and nothing else, through owner-api.ts's `call`.
//
// An alert names its subject by id only (spec 4.8), so everything here is an id, a figure and a word. A kind or a state this file does
// not know is said in one general sentence; the stored word is never shown.
import { call, OwnerApiError } from "./owner-api";
import { percentText, usd } from "./provider-status-api";

export type AlertDestination = "notices_chat" | "owner_chat" | "none";
export type AlertSent = "sent" | "queued" | "not_sent";
export interface AlertSettings {
  tripDailyUsd: number | null; accountDailyUsd: number | null; backupRatePercent: number | null;
  changedAt: string | null; changedBy: string | null;
}
export interface OwnerAlert {
  id: string; kind: string; subject: string; label?: string | null; day: string; value: number | null; threshold: number | null;
  unknownCostCalls: number; raisedAt: string; sent: string;
}
export interface AlertsBody { enabled: boolean; destination: AlertDestination; settings: AlertSettings; alerts: OwnerAlert[] }
export interface AlertThresholds { tripDailyUsd: number | null; accountDailyUsd: number | null; backupRatePercent: number | null }

export const ALERTS_KEY = ["owner-alerts"];

export const alertsApi = {
  get: () => call<AlertsBody>("GET", "/v1/owner/alerts"),
  save: (input: AlertThresholds) => call<AlertsBody>("PUT", "/v1/owner/alerts/settings", input),
};

// ── Words ────────────────────────────────────────────────────────────────────

/** A UTC day ("2026-12-26") as "26 Dec". Read from the string, so no time zone can move it to another day. */
export function dayText(day: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) return day;
  return new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" }).format(new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))));
}

export type AlertSubject = { kind: "trip" | "account"; id: string; text: string } | { kind: "plain"; id: string; text: string };
export interface AlertLine { day: string; subject: AlertSubject | null; before: string; after: string; state: string }

const SENT_WORDS: Record<string, string> = { sent: "sent", queued: "waiting to send", not_sent: "not sent" };

const figure = (value: number | null, render: (n: number) => string) => (value === null || !Number.isFinite(value) ? null : render(value));

/**
 * One alert as one line: the day, then `before`, the subject (a link for a trip or an account, plain text otherwise) and `after`, then
 * whether it was sent. A cost alert over calls with no known cost says how many were left out: its figure is then a floor.
 */
export function alertLine(alert: OwnerAlert): AlertLine {
  const state = SENT_WORDS[alert.sent] ?? "";
  const unpriced = alert.unknownCostCalls > 0 ? `, ${alert.unknownCostCalls} ${alert.unknownCostCalls === 1 ? "call" : "calls"} with unknown cost` : "";
  // The name the server gives for the page (a trip's short name, an account's given name), else the id.
  const text = typeof alert.label === "string" && alert.label.trim() !== "" ? alert.label : alert.subject;
  const day = dayText(alert.day);
  switch (alert.kind) {
    case "trip_cost":
    case "account_cost": {
      const cost = figure(alert.value, usd);
      const limit = figure(alert.threshold, usd);
      const kind = alert.kind === "trip_cost" ? "trip" : "account";
      const words = cost ? ` cost ${cost}${limit ? `, over ${limit}` : ""}` : " went over its daily limit";
      return { day, subject: { kind, id: alert.subject, text }, before: kind === "trip" ? "Trip " : "Account ", after: `${words}${unpriced}`, state };
    }
    case "backup_rate": {
      // The threshold is a percent (5.4), and a rate that crossed it is a percent too.
      const share = figure(alert.value, (n) => percentText(n / 100));
      const limit = figure(alert.threshold, (n) => `${n}%`);
      const words = [share ? `${share} of calls` : "many calls", limit ? `over ${limit}` : null].filter(Boolean).join(", ");
      return { day, subject: null, before: `All trips: backup models answered ${words}`, after: "", state };
    }
    case "credential_refused":
      return { day, subject: { kind: "plain", id: alert.subject, text }, before: "", after: " refused its key", state };
    default:
      return { day, subject: { kind: "plain", id: alert.subject, text }, before: "An alert was raised for ", after: "", state };
  }
}

/** The alerts raised in the last seven days, counted by their raised time. */
export function alertsThisWeek(alerts: OwnerAlert[], now: Date): number {
  const from = now.getTime() - 7 * 86_400_000;
  return alerts.filter((alert) => new Date(alert.raisedAt).getTime() >= from).length;
}

/** The summary line, closed: the state in a few words. */
export function alertsSummary(body: AlertsBody, now: Date): string {
  if (!body.enabled) return "Alerts: off";
  const week = alertsThisWeek(body.alerts, now);
  if (body.destination === "none") return week > 0 ? `Alerts: on, not sent anywhere, ${week} this week` : "Alerts: on, not sent anywhere";
  return week > 0 ? `Alerts: on, ${week} this week` : "Alerts: on";
}

// ── The fields ───────────────────────────────────────────────────────────────

export type ThresholdDraft = { tripDailyUsd: string; accountDailyUsd: string; backupRatePercent: string };
export const draftFrom = (settings: AlertSettings): ThresholdDraft => ({
  tripDailyUsd: settings.tripDailyUsd === null ? "" : String(settings.tripDailyUsd),
  accountDailyUsd: settings.accountDailyUsd === null ? "" : String(settings.accountDailyUsd),
  backupRatePercent: settings.backupRatePercent === null ? "" : String(settings.backupRatePercent),
});
export const sameDraft = (a: ThresholdDraft, b: ThresholdDraft) =>
  a.tripDailyUsd.trim() === b.tripDailyUsd.trim() && a.accountDailyUsd.trim() === b.accountDailyUsd.trim() && a.backupRatePercent.trim() === b.backupRatePercent.trim();

/**
 * The three fields as the body of the save: an empty field is `null` (that alert off), a number is a number. Text that is not a plain
 * non-negative number is refused here, never sent: `JSON.stringify(NaN)` is `null`, which would switch an alert off without a word.
 */
export function thresholdsFrom(draft: ThresholdDraft): AlertThresholds | null {
  const one = (text: string): number | null | undefined => {
    const trimmed = text.trim();
    if (trimmed === "") return null;
    if (!/^\d+(\.\d+)?$/.test(trimmed)) return undefined;
    const value = Number(trimmed);
    return Number.isFinite(value) ? value : undefined;
  };
  const tripDailyUsd = one(draft.tripDailyUsd);
  const accountDailyUsd = one(draft.accountDailyUsd);
  const backupRatePercent = one(draft.backupRatePercent);
  if (tripDailyUsd === undefined || accountDailyUsd === undefined || backupRatePercent === undefined) return null;
  return { tripDailyUsd, accountDailyUsd, backupRatePercent };
}

export const NOT_A_NUMBER = "Enter a plain number, or leave the field empty.";

/** The sentence for a refusal of the save or of the read. The server's word itself is never shown. */
export function describeAlertsError(error: unknown): string {
  if (error instanceof OwnerApiError) {
    if (error.code === "bad_threshold") return "A dollar limit goes from 0 to 10,000 and the percent limit from 0 to 100.";
    if (error.status === 401 || error.status === 403) return "These limits cannot be changed with this sign-in.";
  }
  return "The limits could not be saved just now.";
}
