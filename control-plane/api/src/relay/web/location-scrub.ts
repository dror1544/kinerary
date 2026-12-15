/**
 * Coordinates never leave the relay on the way INTO the room (docs/specs/sprint-9/x-web-group-chat.md, AC-41; boundary review of
 * PR #741, M1). The companion is told, in the turn, "never write coordinates in the chat" and in its SOUL; that is a request. This is
 * the relay's own check, on the text the room will show, before it is sent or edited:
 *
 *   - a latitude/longitude pair, both numbers with at least three decimals and in range, in either order, separated by a comma
 *     and/or spaces (with an optional degree sign and hemisphere letter on each);
 *   - the same pair when a semicolon, a vertical bar, a full-width comma or semicolon or bar, or an ideographic comma stands between
 *     the two numbers (#903). A run of numbers joined that way, with commas and spaces among them, is hidden whole when any two
 *     neighbours in it are in range, so no third number of "1.234; 48.079; 7.358" is left behind. A slash or a tilde between two
 *     numbers in a sentence is a ratio or a range, and is not read;
 *   - a URL that carries such a pair in its path or query (`?q=`, `/@lat,lng,17z`, `ll=`, `query=`, `daddr=`, `lat=&lon=`,
 *     `!3d!4d`; OpenStreetMap's `?mlat=&mlon=` and `#map=zoom/lat/lon`; Bing's `cp=lat~lon`, `sp=point.lat_lon_title`,
 *     `rtp=pos.lat_lon_name`), judged on its percent-decoded form and replaced WHOLE; inside a URL a slash, a tilde and the separators
 *     above are all read between the two numbers. Whatever follows the last coordinate in the URL's token (a
 *     full-width or CJK closing mark, a Markdown mark, the next word of unspaced text) is not read: it does not keep the URL from being
 *     hidden (#900 L1);
 *   - a line that starts with `[location of`: the shape of the relay's own location line (poller.ts `locationLine`), which the model
 *     must not repeat, whatever its numbers.
 *
 * What is left alone on purpose: a number with fewer than three decimals (prices, times, versions), a number with more than three
 * integer digits, a pair that is out of range both ways. The cost of that choice is that two unrelated three-decimal numbers that
 * happen to sit side by side and in range ("1.234, 2.345", a table row "| 1.234 | 2.345 |") are hidden too; the other way round, a
 * coordinate gets through.
 *
 * Pure. Never throws. Never logs, and never returns the value it found: `kinds` is a set of fixed words.
 */

export const LOCATION_HIDDEN_EN = "(location hidden)";
export const LOCATION_HIDDEN_HE = "(המיקום הוסתר)";

export type ScrubKind = "pair" | "url" | "line";
export interface Scrubbed { text: string; scrubbed: boolean; kinds: Set<ScrubKind> }

const SP = "[^\\S\\r\\n]"; // whitespace that is not a line break
const NUM = "[-\\u2212+]?\\d{1,3}\\.\\d{3,}";
const SUFFIX = `(?:${SP}*\\u00b0)?(?:${SP}*[NSEWnsew](?![A-Za-z]))?`;
const PAIR = new RegExp(`(?<![\\d.])(${NUM})${SUFFIX}(?:${SP}*,${SP}*|${SP}+)(${NUM})${SUFFIX}(?!\\d|\\.\\d)`, "gu");
// #903: the separators a person or a map service puts between the two numbers besides a comma and spaces: `;` `|`, and their full-width
// forms, the full-width comma and the ideographic comma. In a sentence these only; in a URL a slash and a tilde too (below).
const FREE_SEP = "[;|\\uff0c\\u3001\\uff1b\\uff5c]";
const ANY_SEP = `(?:${SP}*[,;|\\uff0c\\u3001\\uff1b\\uff5c]${SP}*|${SP}+)`;
// A run of numbers joined by ANY_SEP, read before PAIR so that "1.234; 48.079, 7.358" is hidden whole and not stolen from by either pass.
// Each repetition starts at an explicit separator, and a run is cut at a number that is not one (`1.234.567`), so it is linear.
const RUN = new RegExp(`(?<![\\d.])${NUM}${SUFFIX}(?:${ANY_SEP}${NUM}${SUFFIX})+(?!\\d|\\.\\d)`, "gu");
const RUN_NEW_SEP = new RegExp(FREE_SEP, "u");
const NUM_G = new RegExp(NUM, "gu");
// Inside a URL, after percent-decoding: `/` (`#map=17/48.123/7.456`, `/place/48.123/7.456`) and `~` (Bing's `cp=48.123~7.456`) as well. A look-ahead
// takes the second number so that it also starts the next pair: `95.123/100.123/7.456` is judged on `100.123/7.456` too.
const URL_SEP = "[,;|/~\\uff0c\\u3001\\uff1b\\uff5c\\uff5e]";
const URL_PAIR = new RegExp(`(?<![\\d.])(${NUM})${SUFFIX}(?:${SP}*${URL_SEP}${SP}*|${SP}+)(?=(${NUM})${SUFFIX}(?!\\d|\\.\\d))`, "gu");
// Bing's `sp=point.lat_lon_title`, `rtp=pos.lat_lon_name`, `sp=Polyline.lat_lon_...`: an underscore is read only straight after those words, not as a separator in general.
const BING_POINT = new RegExp(`(?<![A-Za-z])(?:point|pos|polyline|polygon)\\.(${NUM})_(?=(${NUM})(?!\\d|\\.\\d))`, "giu");
const LOCATION_LINE = /^[ \t\u00a0\ue000-\uf8ff\u200b-\u200d\u2060\ufeff]*[[\uff3b]\s*location\s+of\b.*$/gimu;
const URL_CANDIDATE = /https?:\/\/[^\s<>"'«»]+/giu;
// The punctuation a URL may end in without it being the URL's own (`/[).,;:!?\]}’”]+$/u`): taken off by `trailingPunctuation` below, because as a
// pattern it was tried from every character of a long run of `)` and scanned to the end of the match each time (1.4 s at 30 000, #893).
const TRAILING_PUNCTUATION = new Set([")", ".", ",", ";", ":", "!", "?", "]", "}", "’", "”"]);

/** The longest run of the punctuation above at the end of `text`, or "". */
function trailingPunctuation(text: string): string {
  let start = text.length;
  while (start > 0 && TRAILING_PUNCTUATION.has(text[start - 1]!)) start -= 1;
  return start === text.length ? "" : text.slice(start);
}

const inRange = (a: number, b: number): boolean => (Math.abs(a) <= 90 && Math.abs(b) <= 180) || (Math.abs(b) <= 90 && Math.abs(a) <= 180);
const toNumber = (s: string): number => Number(s.replace("\u2212", "-"));

function hasPair(text: string): boolean {
  PAIR.lastIndex = 0;
  for (let m = PAIR.exec(text); m; m = PAIR.exec(text)) {
    if (inRange(toNumber(m[1]!), toNumber(m[2]!))) { PAIR.lastIndex = 0; return true; }
  }
  PAIR.lastIndex = 0;
  return false;
}

/** Any two neighbours in `text` (numbers read with NUM, overlapping) in range? */
function anyNeighboursInRange(re: RegExp, text: string): boolean {
  re.lastIndex = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (inRange(toNumber(m[1]!), toNumber(m[2]!))) { re.lastIndex = 0; return true; }
  }
  re.lastIndex = 0;
  return false;
}

/** The URL as a person's browser would read it: percent-decoded (twice at most), `+` a space. */
function decoded(url: string): string {
  let out = url;
  for (let i = 0; i < 2; i += 1) {
    try {
      const next = decodeURIComponent(out.replace(/\+/g, " "));
      if (next === out) break;
      out = next;
    } catch { break; }
  }
  return out.replace(/\+/g, " ");
}

const THREE_D = /!3d(-?\d{1,3}\.\d{3,})!4d(-?\d{1,3}\.\d{3,})/iu;
const COORD = /-?\d{1,3}\.\d{3,}/y;
const LAT_KEYS = new Set(["lat", "latitude", "mlat"]);
const LNG_KEYS = new Set(["lng", "lon", "long", "longitude", "mlon"]);

/**
 * A query value that STARTS with a coordinate (`-?\d{1,3}\.\d{3,}`) and whose number then ends. What comes after is not the coordinate's
 * business: a URL in a sentence is read to the next blank, so its last value carries whatever the sentence put next to it (`7.456）`,
 * `7.456。`, `7.456**`, `7.456_`, `7.456です`), and a value that counted only when it was the whole of the text let every one of
 * those through (#900 L1). The number is continued by a digit, an ASCII letter or a `.` and a digit (`48.123abc` and `48.123.5` are
 * not coordinates); any other character ends it, however odd: when unsure, hide. One sticky match from the start and one look at the next
 * character, so it is linear however long the value is.
 */
function coordinateAtStart(value: string): number | undefined {
  COORD.lastIndex = 0;
  const m = COORD.exec(value);
  if (!m) return undefined;
  const next = value.charAt(m[0].length);
  if (/[0-9A-Za-z]/.test(next)) return undefined;
  if (next === "." && /\d/.test(value.charAt(m[0].length + 1))) return undefined;
  return Number(m[0]);
}

/**
 * `lat=..&lon=..` (either order, anything between) read by splitting the query once: linear however long the URL is. A key may come more
 * than once; the pair is judged on the value of each nearest the origin, so that an out-of-range `lat=` before an in-range one does not
 * hide the second from the answer, and the answer does not depend on the order.
 */
function paramsCarryPair(text: string): boolean {
  let lat = Infinity;
  let lng = Infinity;
  for (const part of text.split(/[?&;#]/u)) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq).toLowerCase();
    const isLat = LAT_KEYS.has(key);
    if (!isLat && !LNG_KEYS.has(key)) continue;
    const value = coordinateAtStart(part.slice(eq + 1));
    if (value === undefined) continue;
    if (isLat) lat = Math.min(lat, Math.abs(value));
    else lng = Math.min(lng, Math.abs(value));
  }
  return lat !== Infinity && lng !== Infinity && inRange(lat, lng);
}

function urlCarriesPair(url: string): boolean {
  const text = decoded(url);
  if (hasPair(text) || paramsCarryPair(text) || anyNeighboursInRange(URL_PAIR, text) || anyNeighboursInRange(BING_POINT, text)) return true;
  const m = THREE_D.exec(text);
  return m !== null && inRange(Number(m[1]), Number(m[2]));
}

export function scrubLocation(input: string, replacement: string): Scrubbed {
  const kinds = new Set<ScrubKind>();
  if (!input) return { text: input, scrubbed: false, kinds };
  try {
    let text = input.replace(LOCATION_LINE, () => { kinds.add("line"); return replacement; });
    text = text.replace(URL_CANDIDATE, (match) => {
      const tail = trailingPunctuation(match);
      const url = tail ? match.slice(0, -tail.length) : match;
      if (!urlCarriesPair(url)) return match;
      kinds.add("url");
      return `${replacement}${tail}`;
    });
    text = text.replace(RUN, (match) => {
      if (!RUN_NEW_SEP.test(match)) return match; // only commas and spaces: PAIR reads it below, exactly as before
      const numbers = match.match(NUM_G) ?? [];
      for (let i = 0; i + 1 < numbers.length; i += 1) {
        if (inRange(toNumber(numbers[i]!), toNumber(numbers[i + 1]!))) { kinds.add("pair"); return replacement; }
      }
      return match;
    });
    text = text.replace(PAIR, (match, a: string, b: string) => {
      if (!inRange(toNumber(a), toNumber(b))) return match;
      kinds.add("pair");
      return replacement;
    });
    return { text, scrubbed: kinds.size > 0, kinds };
  } catch {
    // A text this code cannot read is not sent as it was: it is the one thing this function exists to prevent.
    return { text: replacement, scrubbed: true, kinds: new Set<ScrubKind>(["line"]) };
  }
}
