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
 * A LINE of the message is a notice only when it equals a known notice line in full (`{placeholders}` aside), or, for the explainer,
 * when it STARTS with Hermes's "No reply" lead-in. Never a substring anywhere: a model answer that says "there was no reply from the
 * hotel" or quotes the word "failed" is not touched, because it neither starts a line with the lead-in nor equals a notice.
 * Hermes appends its notices LAST, as separate paragraphs (and stacks them: explainer, then the failed-turn line), so everything
 * from the first notice line to the end of the message is the notice; what precedes it is the companion's own text.
 *
 * TEXT IS COMPARED THE WAY IT ARRIVES. The relay advertises MarkdownV2, so Hermes escapes reserved characters ("File\-mutation",
 * "edit\(s\)", "processed\."): the comparison undoes the escapes, drops the emoji variation selector (Hermes is not consistent about
 * U+FE0F) and folds whitespace runs (French and CJK locales use no-break spaces). Same reading `leakVerdictFor` gives the web room.
 *
 * FAILING. This module is pure and does not throw on any string; `classifyHermesNotice` still guards it. If the matcher DID throw,
 * text that does not look like a notice at all is delivered as before (open), and text that opens a line with a warning or timer
 * emoji, or with "No reply:", is treated as a notice (closed): a matcher fault must not be how an operator notice reaches a family.
 */
import { HERMES_NOTICES } from "./hermes-notice-copy.js";

/** The relay's own words, said in place of a notice to someone who needs to know the companion did not answer (a private chat, the web room). */
export const HERMES_NOTICE_REPLACEMENT: Readonly<Record<"he" | "en", string>> = {
  // Hebrew is gender-neutral on purpose: the past-tense first person has one form for both genders, and "אפשר לנסות" names no one.
  // No tool, provider, model or command; nothing a family member cannot act on.
  he: "סליחה, לא הצלחתי לענות על זה כרגע. אפשר לנסות שוב בעוד רגע.",
  en: "Sorry, I couldn't answer that just now. Please try again in a moment.",
};

export type NoticeVerdict =
  | { kind: "none" }
  | {
      kind: "notice";
      /** The catalogue key of the matched notice (`explainer.no_reply_prefix`, `gateway.errors.generic_failed`, ...): for the count, never the text. */
      key: string;
      /** False for a notice about a message Hermes did not take while another turn runs: dropping it changes nothing about that turn. */
      settles: boolean;
      /** The companion's own text that came BEFORE the notice, already trimmed; "" when the message was only the notice. */
      keep: string;
    };

type Anchor = { key: string; settles: boolean; explainer: boolean; suffix: boolean; test: (line: string) => boolean };

/** `{label}`, `{attempts}`, `{tokens:,}`: a placeholder in a Hermes string, with or without a format spec. */
const PLACEHOLDER = /\{[A-Za-z_]+(?::[^}]*)?\}/;

const MARKDOWN_V2_ESCAPE = /\\([_*[\]()~`>#+\-=|{}.!\\])/g;

/** One line as it is compared: escapes undone, variation selectors dropped, whitespace folded, ends trimmed. */
function normaliseLine(line: string): string {
  return line.replace(MARKDOWN_V2_ESCAPE, "$1").replace(/\uFE0F/g, "").replace(/\s+/g, " ").trim();
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function buildAnchors(): Anchor[] {
  const anchors: Anchor[] = [];
  for (const [key, entry] of Object.entries(HERMES_NOTICES)) {
    for (const texts of Object.values(entry.text)) {
      for (const raw of texts) {
        const text = normaliseLine(raw);
        // A degenerate entry would match far too much (an empty line, a lone emoji): refused at load, loudly, not skipped.
        if (text.length < 5) throw new Error(`hermes-notice-copy: entry for ${key} is too short to anchor on`);
        if (entry.mode === "prefix") {
          anchors.push({ key, settles: entry.settles, explainer: true, suffix: entry.suffix === true, test: (line) => line.startsWith(text) });
        } else {
          const pattern = new RegExp(`^${text.split(PLACEHOLDER).map(escapeRegExp).join("[^\\n]*?")}$`, "u");
          anchors.push({ key, settles: entry.settles, explainer: false, suffix: entry.suffix === true, test: (line) => pattern.test(line) });
        }
      }
    }
  }
  return anchors;
}

const ANCHORS: readonly Anchor[] = buildAnchors();

/** Hermes only wraps its "No reply" explainer around an EMPTY reply or a short unfinished fragment; such a fragment is not an answer. */
const FRAGMENT_MAX = 24;
const SENTENCE_END = /[.!?…。！？)\]"'”»]$/u;
const isFragment = (text: string): boolean => text.length <= FRAGMENT_MAX && !SENTENCE_END.test(text);

/** The matcher itself. Pure; never throws on a string. */
export function matchHermesNotice(text: string): NoticeVerdict {
  if (typeof text !== "string" || text.length === 0) return { kind: "none" };
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = normaliseLine(lines[i]!);
    if (line === "") continue;
    const hit = ANCHORS.find((anchor) => anchor.test(line));
    if (!hit) continue;
    const before = lines.slice(0, i).join("\n").trim();
    // What precedes a notice is the companion's answer, with two exceptions. A SUFFIX notice (the failed-turn line, "Provider said:") follows
    // Hermes's own failure copy, so what precedes it is Hermes's too. The "No reply" explainer is wrapped around an empty reply or a short
    // unfinished fragment, which is not an answer either; a short answer ahead of any other notice ("Done") is the companion's own words.
    const notAnAnswer = hit.suffix || (hit.explainer && isFragment(before));
    return { kind: "notice", key: hit.key, settles: hit.settles, keep: notAnAnswer ? "" : before };
  }
  return { kind: "none" };
}

/** Text that reads like an operator notice whether or not the table knows it: a line opening with a warning or timer emoji, or with "No reply:". */
const LOOKS_LIKE_NOTICE = /(?:^|\n)\s*(?:[\u26A0\u23F1\u23F3]|No reply:)/u;

/** The matcher behind a guard: a throw is a notice if the text looks like one, and plain text otherwise. See the file's header. */
export function classifyHermesNotice(text: string, matcher: (text: string) => NoticeVerdict = matchHermesNotice): NoticeVerdict {
  try {
    return matcher(text);
  } catch {
    return typeof text === "string" && LOOKS_LIKE_NOTICE.test(text)
      ? { kind: "notice", key: "matcher_error", settles: true, keep: "" }
      : { kind: "none" };
  }
}

/** Every anchor's catalogue key, for a test that must render each notice. */
export function hermesNoticeKeys(): string[] {
  return Object.keys(HERMES_NOTICES);
}
