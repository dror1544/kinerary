/**
 * Text and ids on the web chat's wire (docs/specs/sprint-9/x-web-group-chat.md, S6).
 *
 * - `toWebText`: the companion's Markdown as the room shows it. The room renders text as TEXT (the site never turns a message
 *   into markup), so every Markdown marker is dropped and what is left reads as itself: a link is "label (url)", a heading is its
 *   line, a table is its rows joined with " | ". The input is the model's own Markdown (the connector's `action.content`, which
 *   Telegram and WhatsApp convert from too), NOT Telegram's MarkdownV2; a MarkdownV2 backslash escape is unescaped as a
 *   defence, so a gateway that did send escaped prose still reads right. Pure, never throws.
 * - `webSenderId`: a member's opaque, stable id for the wire (`user_id`), derived from the trip and the username under the room
 *   key, so a username never travels to the model's host and no one can compute another member's id without the key.
 * - `webDisplayName`: the name the companion sees, one line, bounded.
 * - `splitForWeb`: a long answer as several room messages, none past the site's cap.
 */
import { createHmac } from "node:crypto";
import { WEB_ROOM_MIN_KEY_BYTES } from "../../identity.js";
import { headingText, isTableSeparator, trimTrailingBlanks } from "../line-patterns.js";

// Private-use sentinels, stripped from the input first so a message cannot forge one.
const PUA = /[-]/g;
const SLOT_OPEN = "";
const SLOT_CLOSE = "";

/**
 * The one character that marks the relay's own location line (poller.ts `locationLine`; the SOUL says the genuine line starts with
 * it). It is in the private-use block, and EVERY private-use character is stripped from what a member sends (`stripPrivateUse`:
 * their words, a display name, a file name), so no member can write it. `toWebText` strips U+E000-U+E0FF from the companion's own
 * output as well, so the model cannot send it back into the room either.
 */
export const LOCATION_MARK = "\ue0a1";
const MEMBER_PUA = /[\ue000-\uf8ff]/g;
/** What a member sent, with no private-use character in it: nothing a member writes can carry the relay's marks. */
export const stripPrivateUse = (text: string): string => text.replace(MEMBER_PUA, "");

// A character that reads as nothing (zero-width, bidi, soft hyphen, a combining mark, a control that is not whitespace).
const IGNORABLE = /[\p{Default_Ignorable_Code_Point}\p{Cf}\p{M}\p{Cc}]/u;
const WHITESPACE = /\s/u;
const BRACKET_OPEN = /[[\uff3b]/gu;
const LOCATION_OF = "location of";
const LOCATION_LOOKAHEAD_CHARS = 512;

/** Whether the text after an opening bracket, read as a person would read it, starts with "location of". */
function readsLocationOf(text: string, from: number): boolean {
  let out = "";
  let i = from;
  const end = Math.min(text.length, from + LOCATION_LOOKAHEAD_CHARS);
  while (i < end && out.length < LOCATION_OF.length) {
    const cp = text.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    i += ch.length;
    for (const c of ch.normalize("NFKC")) {
      if (WHITESPACE.test(c)) { if (out !== "" && !out.endsWith(" ")) out += " "; continue; }
      if (IGNORABLE.test(c)) continue;
      out += c.toLowerCase();
    }
  }
  return out.startsWith(LOCATION_OF);
}

/**
 * A member's words may not forge the relay's location line: a `[location of` in what they wrote (however it is spelled: a second
 * space, a no-break space or a tab, a zero-width character inside, a fullwidth bracket, a compatibility letter) reads as ordinary
 * parentheses. Only the bracket is rewritten, and the rest of their text is kept as typed (a zero-width joiner in an emoji stays).
 * Private-use characters are removed first, so the relay's marker cannot be written either. This is the second line of defence: the
 * first is the marker itself, which the genuine line carries and nothing a member sends can.
 */
export function defangLocation(text: string): string {
  const clean = stripPrivateUse(text);
  let out = "";
  let last = 0;
  BRACKET_OPEN.lastIndex = 0;
  for (let m = BRACKET_OPEN.exec(clean); m; m = BRACKET_OPEN.exec(clean)) {
    if (!readsLocationOf(clean, m.index + m[0].length)) continue;
    out += `${clean.slice(last, m.index)}(`;
    last = m.index + m[0].length;
  }
  return last === 0 ? clean : out + clean.slice(last);
}

/** The site's cap on one companion message (`COMPANION_TEXT_MAX` in server/trip-chat.js is 8000), with headroom. */
export const WEB_MESSAGE_LIMIT = 7500;
/** Past this the text is passed through as written (and split): a run of brackets cannot hold the relay's loop. */
const MAX_CONVERT_CHARS = 64_000;

const FENCE = /```(?:[\w+#.-]*[ \t]*\n)?([\s\S]*?)```/g;
const INLINE_CODE = /`([^`\n]+)`/g;
const IMAGE = /!\[([^\]\n]{0,500})\]\(\s*(https?:\/\/[^\s)]{1,2000})(?:\s[^)]{0,300})?\)/g;
const LINK = /\[([^\]\n]{0,500})\]\(\s*(https?:\/\/[^\s)]{1,2000})(?:\s[^)]{0,300})?\)/g;
const BARE_URL = /https?:\/\/[^\s<>()[\]]{1,2000}[^\s<>()[\].,;:!?'"»”’)]/g;
const RULE = /^[ \t]*([-*_])([ \t]*\1){2,}[ \t]*$/;
// HEADING and TABLE_SEPARATOR are linear scans (../line-patterns.ts): as patterns they backtracked without limit on a long run of spaces (#878).
const BULLET = /^([ \t]*)[*+-][ \t]+/;
const LD = "\\p{L}\\p{N}";

function lift(text: string, pattern: RegExp, slots: string[], render: (match: string[]) => string): string {
  return text.replace(pattern, (...args: unknown[]) => {
    const end = args.findIndex((a) => typeof a === "number");
    slots.push(render(args.slice(0, end) as string[]));
    return `${SLOT_OPEN}${slots.length - 1}${SLOT_CLOSE}`;
  });
}

function lift1(value: string, slots: string[]): string {
  slots.push(value);
  return `${SLOT_OPEN}${slots.length - 1}${SLOT_CLOSE}`;
}

function restore(text: string, slots: string[]): string {
  let out = text;
  for (let i = 0; i < 4 && out.includes(SLOT_OPEN); i += 1) {
    out = out.replace(new RegExp(`${SLOT_OPEN}(\\d+)${SLOT_CLOSE}`, "g"), (_m, n: string) => slots[Number(n)] ?? "");
  }
  return out;
}

function convertLine(line: string): string {
  const heading = headingText(line);
  if (heading !== null) return heading;
  if (RULE.test(line)) return "";
  if (line.trimStart().startsWith("|") && line.includes("|")) {
    if (isTableSeparator(line)) return "";
    return line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim()).join(" | ");
  }
  return line.replace(BULLET, "$1- ");
}

/** Emphasis markers removed, their words kept. The same boundaries as the WhatsApp converter (Unicode letters, not `\w`). */
function stripEmphasis(text: string): string {
  let out = text;
  const before = `(?<![*${LD}])`;
  const after = `(?![*${LD}])`;
  out = out.replace(/\*\*\*(?!\s)([^\n]{1,2000}?)(?<!\s)\*\*\*/gu, "$1");
  out = out.replace(/\*\*(?!\s)([^\n]{1,2000}?)(?<!\s)\*\*/gu, "$1");
  out = out.replace(new RegExp(`(?<![_${LD}])__(?!\\s)([^\\n]{1,2000}?)(?<!\\s)__(?![_${LD}])`, "gu"), "$1");
  out = out.replace(/~~(?!\s)([^\n]{1,2000}?)(?<!\s)~~/gu, "$1");
  out = out.replace(new RegExp(`${before}\\*(?!\\s)([^*\\n]{1,2000}?)(?<!\\s)\\*${after}`, "gu"), "$1");
  out = out.replace(new RegExp(`(?<![_${LD}])_(?!\\s)([^_\\n]{1,2000}?)(?<!\\s)_(?![_${LD}])`, "gu"), "$1");
  return out;
}

/** A MarkdownV2 escape (a backslash before one of its reserved characters) read as the character itself. */
const unescapeMarkdownV2 = (text: string): string => text.replace(/\\([_*[\]()~`>#+\-=|{}.!\\])/g, "$1");

export function toWebText(markdown: string): string {
  if (!markdown) return "";
  if (markdown.length > MAX_CONVERT_CHARS) return markdown.replace(/\r\n?/g, "\n").trim();
  try {
    const slots: string[] = [];
    let text = markdown.replace(/\r\n?/g, "\n").replace(PUA, "");
    // Code first: nothing inside it is touched, and its language tag is dropped.
    text = lift(text, FENCE, slots, (m) => (m[1] ?? "").replace(/^\n+|\n+$/g, ""));
    text = lift(text, INLINE_CODE, slots, (m) => m[1] ?? "");
    // Links and images: the URL is lifted whole (no emphasis rule reaches into it), the label stays as prose.
    text = text.replace(IMAGE, (_m, alt: string, url: string) => (alt.trim() ? `${alt.trim()} (${lift1(url, slots)})` : lift1(url, slots)));
    text = text.replace(LINK, (_m, label: string, url: string) => {
      const l = label.trim();
      return !l || l === url ? lift1(url, slots) : `${l} (${lift1(url, slots)})`;
    });
    text = lift(text, BARE_URL, slots, (m) => m[0] ?? "");
    text = text.split("\n").map(convertLine).filter((line) => line !== "").join("\n");
    text = unescapeMarkdownV2(stripEmphasis(text));
    return restore(text, slots)
      .split("\n")
      .map((line) => trimTrailingBlanks(line))
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  } catch {
    return markdown.trim();
  }
}

/** Cut at a code-point boundary at or before `index`. */
function safeCut(text: string, index: number): number {
  if (index <= 0 || index >= text.length) return index;
  const code = text.charCodeAt(index);
  return code >= 0xdc00 && code <= 0xdfff ? index - 1 : index;
}

/** A companion token ([[item:<uid>]], [[action:call item:<uid>]]...). The cap is the registry's own: a token never reaches 244 characters. */
const TOKEN_SPAN = /\[\[[^[\]\r\n]{1,240}\]\]/g;

/** `cut` moved back to the start of the token it would fall inside, so a split never separates a token's halves (S8). */
function outsideToken(text: string, cut: number): number {
  const window = text.slice(0, cut + 244);
  TOKEN_SPAN.lastIndex = 0;
  for (let match = TOKEN_SPAN.exec(window); match; match = TOKEN_SPAN.exec(window)) {
    if (match.index < cut && match.index + match[0].length > cut) return match.index > 0 ? match.index : cut;
    if (match.index >= cut) break;
  }
  return cut;
}

/** Splits at a blank line, a newline, a space, or (last) the limit itself. Nothing is dropped. */
export function splitForWeb(text: string, max: number = WEB_MESSAGE_LIMIT): string[] {
  const out: string[] = [];
  let rest = text.trim();
  while (rest.length > max) {
    const window = rest.slice(0, max);
    let cut = Math.max(window.lastIndexOf("\n\n"), window.lastIndexOf("\n"), window.lastIndexOf(" "));
    if (cut < max / 2) cut = max;
    cut = outsideToken(rest, safeCut(rest, cut));
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out.filter(Boolean);
}

/**
 * A member's opaque id on the wire: `webu_` plus 32 hex of HMAC-SHA256(key, "web-user:" + trip + ":" + username). Domain-separated
 * from the room id (`web-room:`), so one key serves both. Stable for a trip and username; a different trip gives a different id.
 * THE KEY IS PASSED IN and must be at least 32 bytes.
 */
export function webSenderId(key: string | Buffer, tripId: string, username: string): string {
  if (!key || Buffer.byteLength(key) < WEB_ROOM_MIN_KEY_BYTES) throw new Error(`webSenderId: the key must be at least ${WEB_ROOM_MIN_KEY_BYTES} bytes`);
  if (!tripId || !username) throw new Error("webSenderId: a trip and a username are required");
  return `webu_${createHmac("sha256", key).update(`web-user:${tripId}:${username}`).digest("hex").slice(0, 32)}`;
}

/** The name the companion sees: one line, no control characters, bounded; empty reads as null. */
export function webDisplayName(name: unknown): string | null {
  if (typeof name !== "string") return null;
  // eslint-disable-next-line no-control-regex
  // Square brackets go too: Hermes wraps a shared session's sender as "[name]" and the relay's own marks are bracketed, so
  // a name must not be able to close one and open another (boundary review of S6, Low 2).
  // Fullwidth brackets and private-use characters go as well: the first can open a forged line that reads as a bracket, the second
  // is where the relay's own marker lives (L1 of the boundary review of PR #741).
  const clean = stripPrivateUse(name).replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").replace(/[[\]\uff3b\uff3d\u3010\u3011\u3014\u3015]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80).trim();
  return clean || null;
}
