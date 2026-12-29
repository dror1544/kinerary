// The provider status client and its words (docs/specs/sprint-10/x-owner-f6-provider-status-alerts.md, sections 5.1, 5.2 and 7). It calls
// `/v1/owner/models/status*` and nothing else, through owner-api.ts's `call`, so it carries the owner's own session cookie and CSRF header.
//
// Nothing on the wire is a credential or a provider's answer: an outcome word, a time, a count and a service name. The page says each
// of them in words and never shows the stored value; an outcome this file does not know is said in one general sentence.
import { call, OwnerApiError } from "./owner-api";

export type CheckOutcome = "accepted" | "rejected" | "unreachable" | "not_checkable";

export interface ProviderStatusEntry {
  id: string;
  label: string;
  known: boolean;
  credential: { configured: boolean; source: "saved" | "environment" | "none" | "unknown" };
  check: { outcome: string; checkedAt: string; by: "daily" | "owner" } | null;
  credit: { remainingUsd: number; checkedAt: string } | null;
  lastFailure: { outcome: string; at: string; service: string } | null;
  lastDay: { calls: number; failed: number; backupCalls: number; backupRate: number | null };
}
export interface ProviderStatus { checksEnabled: boolean; generatedAt: string; providers: ProviderStatusEntry[] }

export const PROVIDER_STATUS_KEY = ["owner-models-status"];
/** The block is read again this often while the page is open. */
export const PROVIDER_STATUS_REFRESH_MS = 30_000;

export const providerStatusApi = {
  get: () => call<ProviderStatus>("GET", "/v1/owner/models/status"),
  /** Checks every saved key now and answers the same body as `get`. A signed-in session only; the server answers 429 inside 30 seconds. */
  check: () => call<ProviderStatus>("POST", "/v1/owner/models/status/check", {}),
};

// ── Words ────────────────────────────────────────────────────────────────────

/** How a call failed, as the usage ledger stored it, in the owner's words. A word this page does not know reads as a plain "failed". */
const FAILURE_WORDS: Record<string, string> = {
  rate_limited: "usage limit reached",
  unauthorized: "the provider refused the key",
  timed_out: "timed out",
  upstream_error: "the provider had an error",
  bad_output: "an unusable answer",
  failed: "failed",
};
export const failureWords = (outcome: string): string => FAILURE_WORDS[outcome] ?? "failed";

/** "just now", "5 minutes ago", "2 hours ago", "3 days ago". A time in the future (a clock a little ahead) reads as "just now". */
export function relativeTime(value: string, now: Date): string {
  const minutes = Math.max(0, Math.floor((now.getTime() - new Date(value).getTime()) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} ${minutes === 1 ? "minute" : "minutes"} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} ${hours === 1 ? "hour" : "hours"} ago`;
  const days = Math.floor(hours / 24);
  return `${days} days ago`;
}

const clock = (zone?: string) => new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", ...(zone ? { timeZone: zone } : {}) });
const dayOf = (zone?: string) => new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", ...(zone ? { timeZone: zone } : {}) });
const dayMonth = (zone?: string) => new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", ...(zone ? { timeZone: zone } : {}) });

/** "today 09:41" for a time on today's date, "25 Dec 09:41" for any other, in the zone given (the browser's own when none is). */
export function whenText(value: string, now: Date, zone?: string): string {
  const at = new Date(value);
  const time = clock(zone).format(at);
  return dayOf(zone).format(at) === dayOf(zone).format(now) ? `today ${time}` : `${dayMonth(zone).format(at)} ${time}`;
}

/** A share (0 to 1) as a whole percent; anything above nothing and under one percent is "less than 1%", never "0%". */
export function percentText(rate: number): string {
  const percent = rate * 100;
  if (percent > 0 && percent < 1) return "less than 1%";
  return `${Math.round(percent)}%`;
}

export const usd = (amount: number) => `$${amount.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export type LineTone = "calm" | "warn" | "danger";
export interface StatusLine { key: "check" | "failure" | "usage"; tone: LineTone; text: string }

/**
 * The lines a card shows, at most three, each only when it has something to say. A check that could not be made, a day with no backup
 * answer and a provider reporting no credit say nothing: no line reads "none" or "not reported". Only a refused key is the danger colour,
 * and a refusal seen on a call counts only while no newer accepted check has cleared it.
 */
export function statusLines(entry: ProviderStatusEntry, now: Date, zone?: string): StatusLine[] {
  const lines: StatusLine[] = [];
  const check = entry.check;
  if (check && check.outcome === "accepted") lines.push({ key: "check", tone: "calm", text: `Key accepted, checked ${relativeTime(check.checkedAt, now)}` });
  else if (check && check.outcome === "rejected") lines.push({ key: "check", tone: "danger", text: `Key refused, checked ${relativeTime(check.checkedAt, now)}` });
  else if (check && check.outcome === "unreachable") lines.push({ key: "check", tone: "warn", text: `Could not reach the provider, checked ${relativeTime(check.checkedAt, now)}` });

  const failure = entry.lastFailure;
  if (failure) {
    const cleared = check?.outcome === "accepted" && new Date(check.checkedAt).getTime() > new Date(failure.at).getTime();
    // One refused key is one red line: when the check already says so, the call that met the same refusal is said quietly.
    const tone: LineTone = failure.outcome === "unauthorized" && !cleared && check?.outcome !== "rejected" ? "danger" : failure.outcome === "rate_limited" ? "warn" : "calm";
    lines.push({ key: "failure", tone, text: `Last failed call: ${failureWords(failure.outcome)}, ${whenText(failure.at, now, zone)}` });
  }

  const usage: string[] = [];
  if (entry.lastDay.backupCalls > 0 && entry.lastDay.calls > 0) {
    const share = entry.lastDay.backupRate ?? entry.lastDay.backupCalls / entry.lastDay.calls;
    // The ledger marks the call the BACKUP answered, so on this provider's card the share is how often it stepped in for another.
    usage.push(`Stepped in as the backup on ${percentText(share)} of its ${entry.lastDay.calls.toLocaleString("en-US")} ${entry.lastDay.calls === 1 ? "call" : "calls"} in the last 24 hours`);
  }
  // A credit of nothing is something to say; a credit the provider does not report is `null` and is not a line.
  if (entry.credit) usage.push(`Left on this key: ${usd(entry.credit.remainingUsd)}`);
  if (usage.length > 0) lines.push({ key: "usage", tone: entry.credit && entry.credit.remainingUsd <= 0 ? "warn" : "calm", text: usage.join(" · ") });
  return lines;
}

// ── Refusals ─────────────────────────────────────────────────────────────────

/** The sentence for a "Check keys now" that did not run. The server's word itself is never shown. */
export function describeCheckError(error: unknown): string {
  if (error instanceof OwnerApiError) {
    if (error.status === 429 || error.code === "too_soon") return "Checked a moment ago. Try again in half a minute.";
    if (error.status === 503 || error.code === "unavailable") return "Keys cannot be checked here: no key storage is set up.";
    if (error.status === 401 || error.status === 403) return "Only a signed-in owner session can check keys.";
  }
  return "The keys could not be checked just now.";
}
