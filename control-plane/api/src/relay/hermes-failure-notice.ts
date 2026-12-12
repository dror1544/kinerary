/**
 * Recognises the failure and explainer notices the Hermes gateway puts in a companion's reply, so the relay can keep them out of
 * the family's group (owner, 2026-12-10: "try to make this messages off the group").
 *
 * A failed companion turn does not end in silence: Hermes writes its own operator-language notice into the reply - "⚠️ No reply:
 * every provider in the fallback chain kept failing over, so the turn stopped instead of retrying forever. Send `continue` or
 * switch provider." - or appends one to whatever text the turn did produce ("…\n\nYour request was not processed. Send it again…").
 * Both reach the relay as an ordinary `send`, with no marker on the frame (an outbound frame carries only profile, scope_id and
 * user_id), so the words are the only handle there is. They name the model, a provider, a command a family cannot run.
 *
 * WHAT MATCHES, AND WHY IT IS NARROW. The strings are Hermes's own, from its locale tables (hermes-notice-copy.ts, the one source).
 *   - A LINE is a notice line only when it equals a catalogue line IN FULL (`{placeholders}` aside). Never a substring, and never a
 *     lead-in alone: "⚠️ No reply: the hotel has not answered" is not a notice, because the text after the lead-in is not one of
 *     Hermes's exit texts. A notice this table does not know is DELIVERED; that is accepted over dropping a real answer.
 *   - A NOTICE is a TAIL: Hermes appends its notices last, as separate paragraphs, and stacks them (explainer, then the failed-turn
 *     line). So the notice is the longest run of notice lines that reaches the END of the message and starts with a line that may start
 *     one. If ANY other line follows a notice line - a model explaining the notice it quotes, a plan that continues - the message is not
 *     a notice and is delivered whole. What precedes the run is the companion's own text and is always kept.
 *
 * TEXT IS COMPARED THE WAY IT ARRIVES. The relay advertises MarkdownV2, so Hermes escapes reserved characters ("File\-mutation",
 * "edit\(s\)", "processed\."): the comparison undoes the escapes, drops the emoji and text variation selectors and the zero-width and
 * direction marks (Hermes is not consistent about U+FE0F), folds curly apostrophes and whitespace runs (French and CJK locales use no-break
 * spaces). Same reading `leakVerdictFor` gives the web room.
 *
 * COST IS BOUNDED. The matching is linear: a catalogue line is split at its placeholders and its literal pieces are found in order with
 * indexOf, never a backtracking pattern, and a line longer than any catalogue line is not looked at (the longest is about 700
 * characters). A message is read from its END, at most MAX_REGION_LINES lines. A 100 000-character line costs a length check.
 *
 * FAILING. This module is pure and does not throw on any string; `classifyHermesNotice` still guards it. If the matcher DID throw,
 * text that does not look like a notice at all is delivered as before (open), and text that opens a line with a warning or timer
 * emoji, or with "No reply:", is treated as a notice (closed): a matcher fault must not be how an operator notice reaches a family.
 */
import { HERMES_NOTICES, HERMES_PROVIDER_LABELS } from "./hermes-notice-copy.js";

/** The relay's own words, said in place of a notice to someone who needs to know the companion did not answer (a private chat, the web room). */
export const HERMES_NOTICE_REPLACEMENT: Readonly<Record<"he" | "en", string>> = {
  // Hebrew is gender-neutral on purpose: the past-tense first person has one form for both genders, and "אפשר לנסות" names no one.
  // No tool, provider, model or command; nothing a family member cannot act on.
  he: "סליחה, לא הצלחתי לענות על זה כרגע. אפשר לנסות שוב בעוד רגע.",
  en: "Sorry, I couldn't answer that just now. Please try again in a moment.",
};

/** Said in place of a notice that a message was NOT TAKEN (refused while another turn runs, or while the gateway drains): the person has to send it again. */
export const HERMES_NOTICE_NOT_TAKEN: Readonly<Record<"he" | "en", string>> = {
  he: "ההודעה לא נקלטה. אפשר לשלוח אותה שוב בעוד רגע.",
  en: "That message didn't go through. Please send it again in a moment.",
};

export type NoticeVerdict =
  | { kind: "none" }
  | {
      kind: "notice";
      /** The catalogue key of the matched notice (`explainer.exit.budget_exhausted`, `gateway.errors.generic_failed`, ...): for the count, never the text. */
      key: string;
      /** True for a notice about a message Hermes did not take: the turn that is running is not the one it names. */
      refused: boolean;
      /** The companion's own text that came BEFORE the notice, already trimmed; "" when the message was only the notice. */
      keep: string;
    };

type Anchor = { key: string; refused: boolean; tail: boolean; test: (line: string) => boolean };

/** `{label}`, `{attempts}`, `{tokens:,}`: a placeholder in a Hermes string, with or without a format spec. */
const PLACEHOLDER = /\{[A-Za-z_]+(?::[^}]*)?\}/;

const MARKDOWN_V2_ESCAPE = /\\([_*[\]()~`>#+\-=|{}.!\\])/g;
/** Variation selectors, zero-width space and joiner, soft hyphen, direction marks and the word joiner: invisible, and not reliably present. */
const INVISIBLE = /[\u00AD\u200B\u200D\u200E\u200F\u2060\uFE0E\uFE0F]/g;
const CURLY_APOSTROPHE = /[\u2018\u2019\u02BC]/g;

/** A line longer than this (raw, before the escapes are undone) is not looked at: no catalogue line is anywhere near it. */
const MAX_RAW_LINE = 3_000;
/** Longer than this once normalised: not a catalogue line (the longest is about 700 characters). */
const MAX_LINE = 1_600;
/** A notice is a few lines (a file-mutation footer is at most a dozen); a longer run is not read. */
const MAX_REGION_LINES = 60;

/** One line as it is compared: escapes undone, invisible marks dropped, apostrophes and whitespace folded, ends trimmed. */
function normaliseLine(line: string): string {
  return line.replace(MARKDOWN_V2_ESCAPE, "$1").replace(INVISIBLE, "").replace(CURLY_APOSTROPHE, "'").replace(/\s+/g, " ").trim();
}

const KNOWN_LABELS: ReadonlySet<string> = new Set(HERMES_PROVIDER_LABELS.map(normaliseLine));
/** A provider slug or a model id: one token. Hermes labels a provider by its raw id when it has no label, and names models this way. */
const ONE_TOKEN = /^[A-Za-z0-9._:/@+-]{1,80}$/;

/**
 * What a leading placeholder may stand for: a provider label Hermes ships, EXACTLY, or one token (a slug or a model id). Not a count of
 * words: "ChatGPT or Codex Subscription" is four, and a sentence ("The bot said OpenRouter") is neither a label nor a token.
 */
function isName(text: string): boolean {
  return KNOWN_LABELS.has(text) || ONE_TOKEN.test(text);
}

/** A catalogue line as a linear matcher: its literal pieces, in order, between the placeholders. */
function lineMatcher(template: string): (line: string) => boolean {
  const pieces = template.split(PLACEHOLDER);
  const last = pieces.length - 1;
  const first = pieces[0]!;
  const final = pieces[last]!;
  if (last === 0) return (line) => line === first;
  const leading = first === "";
  return (line) => {
    if (!line.startsWith(first) || !line.endsWith(final)) return false;
    const end = line.length - final.length;
    let pos = first.length;
    if (pos > end) return false;
    for (let i = 1; i < last; i += 1) {
      const piece = pieces[i]!;
      const at = line.indexOf(piece, pos);
      if (at < 0 || at + piece.length > end) return false;
      if (i === 1 && leading && !isName(line.slice(0, at))) return false;
      pos = at + piece.length;
    }
    return !(leading && last === 1) || isName(line.slice(0, end));
  };
}

function buildAnchors(): Anchor[] {
  const anchors: Anchor[] = [];
  for (const [key, entry] of Object.entries(HERMES_NOTICES)) {
    for (const texts of Object.values(entry.text)) {
      for (const raw of texts) {
        const text = normaliseLine(raw);
        // A degenerate entry would match far too much (an empty line, a lone emoji): refused at load, loudly, not skipped.
        if (text.length < 5) throw new Error(`hermes-notice-copy: entry for ${key} is too short to anchor on`);
        anchors.push({ key, refused: entry.refused === true, tail: entry.tail === true, test: lineMatcher(text) });
      }
    }
  }
  return anchors;
}

const ANCHORS: readonly Anchor[] = buildAnchors();

/** The matcher itself. Pure; never throws on a string. */
export function matchHermesNotice(text: string): NoticeVerdict {
  if (typeof text !== "string" || text.length === 0) return { kind: "none" };
  const lines = text.split("\n");
  // From the END: the notice is a tail. `run` is the notice lines of the longest all-notice run that reaches the end, last line first.
  const run: Array<{ index: number; anchor: Anchor }> = [];
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const raw = lines[i]!;
    if (raw.length > MAX_RAW_LINE) break;
    const line = normaliseLine(raw);
    if (line === "") continue;
    if (line.length > MAX_LINE) break;
    const anchor = ANCHORS.find((candidate) => candidate.test(line));
    if (!anchor) break;
    run.push({ index: i, anchor });
    if (run.length > MAX_REGION_LINES) return { kind: "none" };
  }
  // The notice starts at the first line of the run that may start one; tail-only lines ahead of it belong to the companion's own text.
  for (let r = run.length - 1; r >= 0; r -= 1) {
    const { index, anchor } = run[r]!;
    if (anchor.tail) continue;
    return { kind: "notice", key: anchor.key, refused: anchor.refused, keep: lines.slice(0, index).join("\n").trim() };
  }
  return { kind: "none" };
}

/**
 * Text that reads like an operator notice whether or not the table knows it: a line opening with a warning or timer emoji, or with
 * "No reply:". One pass, no backtracking (it was `/(?:^|\n)\s*(?:[\u26A0\u23F1\u23F3]|No reply:)/u`, quadratic on a run of newlines:
 * 5.7 s on 60 000, #878). A line "opens" with the mark when only whitespace stands between the mark and the previous line break
 * or the start of the text, which is what `\s*` after `(?:^|\n)` meant.
 */
function looksLikeNotice(text: string): boolean {
  let lineStart = true;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0x0a) {
      lineStart = true;
    } else if (NOTICE_WHITESPACE.test(text[i]!)) {
      // still before the first real character of the line
    } else {
      if (lineStart && (code === 0x26a0 || code === 0x23f1 || code === 0x23f3 || text.startsWith("No reply:", i))) return true;
      lineStart = false;
    }
  }
  return false;
}
/** `\s`, one character at a time (the same set the old pattern skipped). */
const NOTICE_WHITESPACE = /^\s$/u;

/** The matcher behind a guard: a throw is a notice if the text looks like one, and plain text otherwise. See the file's header. */
export function classifyHermesNotice(text: string, matcher: (text: string) => NoticeVerdict = matchHermesNotice): NoticeVerdict {
  try {
    return matcher(text);
  } catch {
    return typeof text === "string" && looksLikeNotice(text)
      ? { kind: "notice", key: "matcher_error", refused: false, keep: "" }
      : { kind: "none" };
  }
}

/** Every anchor's catalogue key, for a test that must render each notice. */
export function hermesNoticeKeys(): string[] {
  return Object.keys(HERMES_NOTICES);
}
