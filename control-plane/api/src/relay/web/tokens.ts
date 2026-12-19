/**
 * The companion's id-only tokens (`[[item:<uid>]]`, `[[action:navigate item:<uid>]]`, ...; shared/chat-blocks.js) for the two
 * platforms that cannot draw a card (docs/specs/sprint-9/x-web-group-chat.md, slice S8; AC-32).
 *
 * - The web room passes tokens through untouched: the trip site lifts them into blocks and draws its own cards.
 * - Telegram and WhatsApp get each RECOGNISED token as a Markdown link to the trip site's address for that place
 *   (`[Open in the plan](https://<site>/#/plan/item/<uid>)`), which the platform's own converter then turns into its dialect
 *   (both start from the model's Markdown). The link is built here from the trip's own site URL and the registry's own address
 *   writer (`hashFor`), never from text the model wrote: a token holds ids only, and an id that is not exactly well-formed is
 *   not a token and is left as written. The label is a fixed phrase in the trip's language, never the model's.
 *   The one exception is a `place` target (a place the trip does not store): its link is a map search built by the registry
 *   (`placeSearchUrl`) from the token's own percent-encoded text, which is validated and re-encoded, never a URL the model wrote.
 * - A repeated token becomes one link, and a token past the registry's cap stays text, as on the site.
 * - With no usable site URL a recognised token is REMOVED (never a guessed host, never the raw token in a family chat) and the
 *   caller says so in the log; see `RewriteResult.stripped`.
 *
 * Pure; never throws.
 */
import { trimTrailingBlanks } from "../line-patterns.js";
import { hashFor, placeSearchUrl, scanTokens, type ChatBlock } from "../../../../../shared/chat-blocks.js";

export type TokenLanguage = "en" | "he";

export interface RewriteResult {
  text: string;
  /** Tokens turned into links. */
  linked: number;
  /** Recognised tokens removed because there was no usable site URL. */
  stripped: number;
}

/**
 * The trip site's address as a base for a hash, or null: `https://host/` or `https://host/path/`. Only http(s), no credentials; a
 * query and a fragment are dropped. Whatever the trip row holds that is not a plain site address is not used.
 */
export function siteBaseUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim() || raw.length > 2000) return null;
  let url: URL;
  try { url = new URL(raw.trim()); } catch { return null; }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username || url.password || !url.hostname) return null;
  const path = url.pathname.endsWith("/") ? url.pathname : `${url.pathname}/`;
  // Only characters that cannot end or open a Markdown link destination.
  if (/[\s()[\]\\<>"'`]/.test(`${url.origin}${path}`)) return null;
  return `${url.origin}${path}`;
}

const WORDS = {
  en: {
    item: "Open in the plan", booking: "Open the booking",
    navigate: "Navigate", ride: "Ride", call: "Call", open_booking: "Open the booking",
    open_confirmation: "Open the confirmation", show_day: "Show the day",
    dayOpen: (date: string) => `Open ${date} in the plan`,
  },
  he: {
    item: "פתיחה בתוכנית", booking: "פתיחת ההזמנה",
    navigate: "ניווט", ride: "הסעה", call: "התקשרות", open_booking: "פתיחת ההזמנה",
    open_confirmation: "פתיחת האישור", show_day: "הצגת היום",
    dayOpen: (date: string) => `פתיחת ${date} בתוכנית`,
  },
} as const;

function dayLabel(date: string, language: TokenLanguage): string {
  const parsed = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return date;
  return parsed.toLocaleDateString(language === "he" ? "he-IL" : "en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
}

function labelFor(block: ChatBlock, language: TokenLanguage): string {
  const words = WORDS[language];
  if (block.type === "action") {
    // An action aimed at a day is the day's label too ("show the day"): the words name the action, not the date.
    return words[block.action];
  }
  if (block.type === "day") return words.dayOpen(dayLabel(block.id, language));
  return block.type === "place" ? words.navigate : words[block.type];
}

/**
 * A model that writes Markdown may escape the underscore or hyphen inside an id (`[[item:itm\\_8f2c]]`). The web path unescapes
 * such text before the site reads it (`toWebText`); the same tolerance here, only for a token that is recognised once unescaped.
 */
function unescapeTokens(markdown: string): string {
  return markdown.replace(/\[\[([^[\]\r\n]{1,240})\]\]/g, (whole, inner: string) => {
    if (!/\\[_-]/.test(inner)) return whole;
    const clean = `[[${inner.replace(/\\([_-])/g, "$1")}]]`;
    return scanTokens(clean).length === 1 ? clean : whole;
  });
}

/** `markdown` with every recognised token replaced by a link (or removed, with no site URL). Text that is not a token is untouched. */
export function rewriteChatTokens(raw: string, options: { siteUrl: string | null | undefined; language?: TokenLanguage }): RewriteResult {
  const markdown = unescapeTokens(raw);
  const language: TokenLanguage = options.language === "he" ? "he" : "en";
  const base = siteBaseUrl(options.siteUrl);
  let tokens: ReturnType<typeof scanTokens>;
  try { tokens = scanTokens(markdown); } catch { return { text: raw, linked: 0, stripped: 0 }; }
  if (!tokens.length) return { text: raw, linked: 0, stripped: 0 };

  // The text so far, as pieces: the trailing blanks come off the last piece(s) once per stripped token, and a piece is not joined to
  // the rest to do it. Taking them off the whole string with a pattern, `/[ \t]+$/`, was tried from every blank of a long run
  // each time (a 4 000-character message took over a second, #893), and reading its last character flattened the string each time.
  const parts: string[] = [];
  const push = (piece: string) => { if (piece) parts.push(piece); };
  const trimEnd = () => {
    while (parts.length) {
      const piece = parts[parts.length - 1]!;
      const trimmed = trimTrailingBlanks(piece);
      if (trimmed === piece) return;
      if (trimmed) { parts[parts.length - 1] = trimmed; return; }
      parts.pop();
    }
  };
  let last = 0;
  let linked = 0;
  let stripped = 0;
  for (const token of tokens) {
    push(markdown.slice(last, token.start));
    last = token.end;
    // A place the trip does not store has no address in the site: its channel gets a map search link instead (no site needed).
    const search = token.repeat ? null : placeSearchUrl(token.block);
    if (search) {
      push(`[${labelFor(token.block, language)}](${search})`);
      linked += 1;
      continue;
    }
    const hash = base && !token.repeat ? hashFor(token.block) : null;
    if (hash && base) {
      push(`[${labelFor(token.block, language)}](${base}${hash})`);
      linked += 1;
      continue;
    }
    // A repeat or an unusable site: the token goes, and so does the space it leaves.
    if (!base && !(token.block.type === "action" && token.block.target.type === "place")) stripped += 1;
    trimEnd();
    while (markdown[last] === " " || markdown[last] === "\t") last += 1;
    const before = parts[parts.length - 1];
    const prev = before === undefined ? undefined : before[before.length - 1];
    const next = markdown[last];
    const edge = prev === undefined || prev === "\n" || next === undefined || next === "\n" || /[.,;:!?)\]]/.test(next);
    if (!edge) push(" ");
  }
  push(markdown.slice(last));
  return { text: parts.join("").replace(/\n{3,}/g, "\n\n").trim(), linked, stripped };
}
