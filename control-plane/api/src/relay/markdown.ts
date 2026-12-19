/**
 * Agent markdown → Telegram MarkdownV2, without losing the message.
 *
 * THE PROBLEM. MarkdownV2 requires `_ * [ ] ( ) ~ \` > # + - = | { } . !` to be
 * backslash-escaped everywhere they are not part of an entity. Ordinary prose
 * is full of them: a full stop, a hyphen, "(FCO)". So the agent writes a
 * perfectly good `[Fushimi Inari](https://…)`, Telegram rejects the whole
 * message with "can't parse entities", and `telegram-api.ts` re-sends it with
 * `parse_mode` deleted — a designed fallback that delivers the text and loses
 * every link in it. The organizer sees literal brackets and concludes the bot
 * cannot make links.
 *
 * Escaping everything would fix the rejection and break the links too, which is
 * the same outcome by a different route. So this escapes the PROSE and leaves
 * the entities alone: links, inline code and code fences are recognised first,
 * their inner text escaped by their own rules, and everything between them
 * escaped wholesale.
 *
 * Deliberately supports a small set — links, code, bold, italic, and headings
 * (which Telegram has no entity for, so they become bold lines). An agent
 * writing a table or a blockquote gets it escaped into visible punctuation,
 * which is legible and safe. The alternative, a full CommonMark translator,
 * is a large surface for a chat message and would still not cover everything
 * Telegram means by "entity".
 */

import { findHeading, headingAtLineStart, lineEnd } from "./line-patterns.js";

/** Every character MarkdownV2 reserves outside an entity. */
const SPECIALS = "_*[]()~`>#+-=|{}.!\\";

/** Escape a run of plain text so Telegram treats every character literally. */
export function escapeMarkdownV2(text: string): string {
  let out = "";
  for (const ch of text) out += SPECIALS.includes(ch) ? `\\${ch}` : ch;
  return out;
}

/**
 * Inside `(...)` of a link, only `)` and `\` may be escaped — escaping a dot
 * or dash there would put a backslash into the URL itself and break it. This
 * is the rule that makes "escape everything" wrong rather than merely ugly.
 */
function escapeUrl(url: string): string {
  return url.replace(/([\\)])/g, "\\$1");
}

/** Inside code, only the backtick and backslash are special. */
function escapeCode(code: string): string {
  return code.replace(/([\\`])/g, "\\$1");
}

// Ordered: a fenced block must win over inline code, and a link over emphasis,
// or a URL containing an underscore would be read as italic.
// The links are found by a linear scan, `findLink` below. As one pattern,
// /\[([^\]\n]*)\]\((https?:\/\/[^\s)]+)\)/, it rescanned the rest of the line from every `[` of a run of them (1.6 s at 30 000
// characters, 15 s at 100 000) and the rest of the text from every `](https://` that had no closer (#893).
/**
 * A markdown heading, which Telegram has no entity for.
 *
 * Escaped as prose it renders as a literal "# Day 1" — the hash and all — so a
 * companion that organises a day-by-day answer under headings produced worse
 * output than one that wrote a wall of text. Telegram's idiom for a heading is
 * a bold line, so that is what a heading becomes. Closing hashes (`## Day 1 ##`)
 * are dropped with the opening ones; a hash that is not followed by a space
 * ("#1 priority") is not a heading and is left as prose.
 */
// The heading is found by a linear scan, `findHeading` (line-patterns.ts), which answers as /^[ \t]*#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$/m did:
// that pattern took 15 s on "# a", 3 000 spaces and a letter (#878).

const BLANK = /\s/;

/** Where the url that starts at `from` stops: the first whitespace or `)` at or after it, or the end of the text. */
function urlEnd(text: string, from: number): number {
  let at = from;
  while (at < text.length && text[at] !== ")" && !BLANK.test(text[at]!)) at += 1;
  return at;
}

/** Where the url after `https://` or `http://` begins, when `text` has that at `at`; otherwise -1. */
function afterScheme(text: string, at: number): number {
  if (!text.startsWith("http", at)) return -1;
  let i = at + 4;
  if (text[i] === "s") i += 1;
  return text.startsWith("://", i) ? i + 3 : -1;
}

/**
 * The first link in `text` from `from` on, as /\[([^\]\n]*)\]\((https?:\/\/[^\s)]+)\)/ found it: `{ index, 0, 1: label, 2: url }`.
 *
 * A label cannot hold a `]` or a newline, so every `[` between one break (a `]`, a newline, or `from`) and the next `]` closes on
 * that one `]`, and the first of them is where the match starts: if the `](url)` after it is not a link, none of them is. One pass,
 * and the end of a url is looked for once per run of url characters, not once per `](`.
 */
function findLink(text: string, from: number): { index: number; 0: string; 1: string; 2: string } | null {
  let open = -1; // the first `[` since the last break
  let runStart = -1;
  let runEnd = -1; // the first whitespace or `)` at or after runStart (the end of the text when there is none)
  for (let i = from; i < text.length; i += 1) {
    const c = text[i];
    if (c === "[") {
      if (open < 0) open = i;
    } else if (c === "\n") {
      open = -1;
    } else if (c === "]") {
      if (open >= 0 && text[i + 1] === "(") {
        const url = afterScheme(text, i + 2);
        if (url >= 0) {
          if (url < runStart || url > runEnd) {
            runStart = url;
            runEnd = urlEnd(text, url);
          }
          if (runEnd > url && text[runEnd] === ")") {
            return { index: open, 0: text.slice(open, runEnd + 1), 1: text.slice(open + 1, i), 2: text.slice(i + 2, runEnd) };
          }
        }
      }
      open = -1;
    }
  }
  return null;
}

/** The longest input that is converted. A reply is a few thousand characters (Telegram takes 4 096); past this it goes out escaped, as text. */
export const MAX_TELEGRAM_CONVERT_CHARS = 64_000;

type Found = { index: number; 0: string; 1?: string; 2?: string };
/** The earliest match at or after `pos`, found as /pattern/.exec(text.slice(pos)) would have found it. */
type Scanner = (pos: number) => Found | null;

/**
 * A scanner for a pattern that reads nothing before the character it starts at (no look-behind, no `^`): its answer for one position
 * holds for every later one, until the position passes the match. It is remembered, so each pattern scans the text about once however
 * many entities there are, not once per entity (#893, A1).
 */
function scanner(search: (from: number) => Found | null): Scanner {
  let cached: Found | null | undefined;
  return (pos) => {
    if (cached === null) return null; // nothing from an earlier position on, so nothing from this one
    if (cached === undefined || cached.index < pos) cached = search(pos);
    return cached;
  };
}

/**
 * A scanner for a pattern that does look back or anchor (the italic's `(?<![*\w])`, a heading's start of line). On the text that is
 * left, the first character counts as the start of the text, so a match AT `pos` is asked with that reading (`atStart`) and one
 * LATER than `pos` with the text's own (`after`), which is the same on the slice. Only the second is remembered.
 */
function contextScanner(atStart: (pos: number) => Found | null, after: (pos: number) => Found | null): Scanner {
  let cached: Found | null | undefined;
  return (pos) => {
    const here = atStart(pos);
    if (here) return here;
    if (cached === null) return null;
    if (cached === undefined || cached.index <= pos) cached = after(pos);
    return cached;
  };
}

/** `re` (global or sticky) run on `text` from `from`, as a `Found`. */
const run = (re: RegExp, text: string) => (from: number): Found | null => {
  re.lastIndex = from;
  const m = re.exec(text);
  return m ? { index: m.index, 0: m[0], 1: m[1], 2: m[2] } : null;
};

/**
 * Convert one message. Never throws and never returns something Telegram will
 * reject: anything unrecognised ends up escaped, which renders as itself.
 */
export function toTelegramMarkdownV2(text: string): string {
  if (!text) return "";
  // Too long to be worth reading for entities, and not one Telegram message either: the words, escaped, whole.
  if (text.length > MAX_TELEGRAM_CONVERT_CHARS) return escapeMarkdownV2(text);
  try {
    return convert(text);
  } catch {
    // A reply is never lost to the formatting of it.
    return escapeMarkdownV2(text);
  }
}

function convert(text: string): string {
  // Ordered: a fenced block must win over inline code, and a link over emphasis, or a URL containing an underscore would be read as
  // italic. The regular expressions are made for this text: they are global (or sticky) and `lastIndex` is theirs alone.
  const fence = run(/```([\s\S]*?)```/g, text);
  const inlineCode = run(/`([^`\n]+)`/g, text);
  const bold = run(/\*\*([^*\n]+)\*\*/g, text);
  const italicLater = run(/(?<![*\w])\*([^*\n]+)\*(?!\w)/g, text);
  const italicAtStart = run(/\*([^*\n]+)\*(?!\w)/y, text);

  const patterns: { find: Scanner; render: (m: Found) => string }[] = [
    { find: scanner(fence), render: (m) => "```" + escapeCode(m[1] ?? "") + "```" },
    { find: scanner(inlineCode), render: (m) => "`" + escapeCode(m[1] ?? "") + "`" },
    // A link's LABEL is prose and escapes as prose; its URL escapes by the
    // narrower rule above. An empty label would render as a bare `[](url)`,
    // so it falls back to showing the URL.
    {
      find: scanner((from) => findLink(text, from)),
      render: (m) => {
        const label = (m[1] ?? "").trim();
        const url = m[2] ?? "";
        return label
          ? `[${escapeMarkdownV2(label)}](${escapeUrl(url)})`
          : `[${escapeMarkdownV2(url)}](${escapeUrl(url)})`;
      },
    },
    // Before BOLD, and it does not matter which wins a tie: a heading is a whole
    // line and bold is inside one.
    {
      find: contextScanner((pos) => headingAtLineStart(text, pos), (pos) => findHeading(text, lineEnd(text, pos) + 1)),
      render: (m) => `*${escapeMarkdownV2(m[1] ?? "")}*`,
    },
    { find: scanner(bold), render: (m) => `*${escapeMarkdownV2(m[1] ?? "")}*` },
    {
      find: contextScanner(italicAtStart, (pos) => italicLater(pos + 1)),
      render: (m) => `_${escapeMarkdownV2(m[1] ?? "")}_`,
    },
  ];

  // Find the earliest entity, escape everything before it, render it, go on with the rest. It cannot nest an entity inside another
  // entity's escaped text, which is what keeps a URL out of the emphasis parser. A loop, not a recursion: one call per entity ran
  // out of stack at about 5 000 of them, and the reply with it.
  const out: string[] = [];
  let pos = 0;
  while (pos < text.length) {
    let earliest: { found: Found; render: (m: Found) => string } | null = null;
    for (const { find, render } of patterns) {
      const m = find(pos);
      if (!m) continue;
      if (earliest === null || m.index < earliest.found.index) earliest = { found: m, render };
    }
    if (!earliest || earliest.found[0].length === 0) {
      out.push(escapeMarkdownV2(text.slice(pos)));
      break;
    }
    out.push(escapeMarkdownV2(text.slice(pos, earliest.found.index)), earliest.render(earliest.found));
    pos = earliest.found.index + earliest.found[0].length;
  }
  return out.join("");
}
