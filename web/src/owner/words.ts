// Small words shared by the owner pages: a count with its noun, a trip's state in words, a time the way people say it, and the
// registry's switch names and summaries made readable. Pure functions, so every page says these things one way.
import { whenText } from "./provider-status-api";

/** "1 trip", "2 trips", "0 trips". The plural is given when it is not the singular with an s ("1 person", "2 people"). */
export function plural(count: number, singular: string, many: string = `${singular}s`): string {
  return `${count.toLocaleString("en-US")} ${count === 1 ? singular : many}`;
}

const STATE_WORDS: Record<string, string> = {
  pending_signup_approval: "Waiting for sign-up approval",
  draft: "Draft",
  intake_in_progress: "Interview in progress",
  intake_confirmed: "Interview confirmed",
  planned: "Planned",
  provisioning_approved: "Build approved",
  provisioning: "Building",
  provisioning_failed: "Build failed",
  ready_private: "Ready, private",
  ready_public: "Ready, public",
  activation_approved: "Activation approved",
  active: "Active",
  completed: "Completed",
  sealed: "Sealed",
  retired: "Retired",
};

/** A trip's state for the owner: "Ready, private". A state this file does not know is its raw word with spaces for underscores. */
export function tripStateWords(state: string | null | undefined): string {
  if (!state) return "Unknown";
  const known = STATE_WORDS[state];
  if (known) return known;
  const spaced = state.replace(/_/g, " ");
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/** The states in which the trip's site has been built, so "retry" would replace a plan that exists: it reads "Rebuild". */
export const BUILT_TRIP_STATES = ["ready_private", "ready_public", "activation_approved", "active", "completed", "sealed"];
export const isBuiltTripState = (state: string): boolean => BUILT_TRIP_STATES.includes(state);

/** "today 22:56" for today, "26 Dec 22:56" for any other day; "never" for no time at all. */
export function whenOrNever(value: string | null | undefined, now: Date = new Date()): string {
  if (!value || Number.isNaN(Date.parse(value))) return "never";
  return whenText(value, now);
}

/** Product names keep their own spelling wherever they stand in a switch name. */
const PROPER_WORDS: Record<string, string> = { whatsapp: "WhatsApp", telegram: "Telegram" };

/** "web_chat" becomes "Web chat", "whatsapp" becomes "WhatsApp". The raw name stays the identifier, shown beside it. */
export function switchTitle(name: string): string {
  const words = name.replace(/_/g, " ").trim().split(" ").map((word) => (Object.hasOwn(PROPER_WORDS, word) ? PROPER_WORDS[word] : word)).join(" ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * The registry's summary is a developer note. This keeps its first sentence and removes a parenthesised spec reference (a hyphenated slug such
 * as "(x-dashboard-user-pages)"); any other parenthesis is content ("(off: the keyboard's own dictation is used)") and stays.
 */
export function firstSentence(summary: string): string {
  const cleaned = summary.replace(/\s*\((?:x-)?[a-z0-9]+(?:-[a-z0-9]+)+\)/g, "").trim();
  const match = /^[\s\S]*?[.!?](?=\s+[A-Z"]|$)/.exec(cleaned);
  return (match ? match[0] : cleaned).trim();
}
