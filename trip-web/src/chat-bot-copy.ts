// How the trip chat speaks ABOUT the trip's bot: by its name when the trip has one, and in the grammatical gender the organizer gave it
// (docs/specs/sprint-9/x-web-group-chat.md, D11 and the "bot's name and gender in the copy" decision of 2026-12-09).
//
// Nothing here holds state. A string is derived from `who` every time it is drawn, so a name or a gender that changes in the trip's
// config changes every label on the next render; there is no copy of it to go stale.
//
// Gender: the site serves `agent.gender` as "male", "female" or "neutral" (shared/agent-schema.js). Hebrew has no neuter, so "neutral",
// an unknown value and a missing one all read as masculine ("use masculine if defined, if not use male"). A bot with NO name is "הבוט",
// a masculine noun, so its verbs are masculine whatever the gender says. Hebrew in this file is flagged for a native review.

export type BotGender = "male" | "female";

/** "female" is the only value that gives feminine forms: an unknown or missing value must never change the wording. */
export function normalizeBotGender(value: unknown): BotGender {
  return value === "female" ? "female" : "male";
}

/** The bot as the chat copy sees it. `name` is "" when the trip has none: the old generic wording is used then. */
export type BotWho = { name: string; gender: BotGender };

export function botWho(name: string | undefined | null, gender?: unknown): BotWho {
  const trimmed = (name ?? "").trim();
  return { name: trimmed, gender: trimmed ? normalizeBotGender(gender) : "male" };
}

/** A Hebrew form that depends on the bot's gender: the masculine one, or the feminine one for a female bot with a name. */
export const heBot = (who: BotWho, masculine: string, feminine: string): string => (who.gender === "female" ? feminine : masculine);

/** The bot as the subject or object of a Hebrew sentence: its name, or "הבוט". */
export const heName = (who: BotWho): string => who.name || "הבוט";

/** "To the bot": ל before a Hebrew name, ל- before a Latin one, "לבוט" when it has no name. */
export function heTo(who: BotWho): string {
  if (!who.name) return "לבוט";
  return /^[֐-׿]/.test(who.name) ? `ל${who.name}` : `ל-${who.name}`;
}

/** "From the bot": מ before a Hebrew name, מ- before a Latin one, "מהבוט" when it has no name. */
export function heFrom(who: BotWho): string {
  if (!who.name) return "מהבוט";
  return /^[֐-׿]/.test(who.name) ? `מ${who.name}` : `מ-${who.name}`;
}

/** The bot in an English sentence: its name, or "the companion" ("The companion" at the start of a sentence). */
export const enName = (who: BotWho, sentenceStart = false): string => who.name || (sentenceStart ? "The companion" : "the companion");

/** The label of the switch that sends a message to the bot. The old wording when the bot has no name. */
export function askLabel(lang: "he" | "en", who: BotWho): string {
  return lang === "he" ? `שאל את ${heName(who)}` : `Ask ${enName(who)}`;
}
