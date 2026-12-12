/**
 * The line-shaped checks the three outbound converters share (Telegram MarkdownV2, WhatsApp, the web room), as linear scans.
 *
 * They were regular expressions, and each had two adjacent `[ \t]*` (or a lazy `.+?` followed by `[ \t]*#*[ \t]*$`) around
 * something optional. On a companion reply with a long run of spaces that backtracks without limit: `# a` + 3 000 spaces + `x`
 * took 15 s in the heading pattern, a table row of two runs of 3 000 spaces took 48 s, and 60 000 characters of spaces and one
 * letter took 6 s in the plain `[ \t]+$` trimmer (#878). The relay is one event loop, so one such line stalled every chat on it.
 *
 * Each function answers exactly what its pattern did (the old patterns are kept as comments, and the tests hold the two to the same
 * answers on random text), in time proportional to the line.
 */

const isBlank = (character: string | undefined): boolean => character === " " || character === "\t";
/** What `.` does not match, and what `$` stops before under the `m` flag. */
const LINE_TERMINATOR = /[\n\r\u2028\u2029]/;

/** `line.replace(/[ \t]+$/g, "")` */
export function trimTrailingBlanks(line: string): string {
  let end = line.length;
  while (end > 0 && isBlank(line[end - 1])) end -= 1;
  return end === line.length ? line : line.slice(0, end);
}

/** `/^[ \t]*(```)?[ \t]*$/.test(line)`: nothing on the line but blanks and at most one fence marker. */
export function isBlankOrFenceLine(line: string): boolean {
  let start = 0;
  let end = line.length;
  while (start < end && isBlank(line[start])) start += 1;
  while (end > start && isBlank(line[end - 1])) end -= 1;
  return end === start || (end - start === 3 && line.startsWith("```", start));
}

/**
 * `/^[ \t]*\|?[ \t]*:?-+:?[ \t]*(\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/.test(line)`: a markdown table's separator row.
 */
export function isTableSeparator(line: string): boolean {
  const n = line.length;
  let i = 0;
  const skipBlanks = () => {
    while (i < n && isBlank(line[i])) i += 1;
  };
  // `:?-+:?`, returns where it ends or -1
  const cell = (from: number): number => {
    let at = from;
    if (line[at] === ":") at += 1;
    const dashes = at;
    while (line[at] === "-") at += 1;
    if (at === dashes) return -1;
    if (line[at] === ":") at += 1;
    return at;
  };
  skipBlanks();
  if (line[i] === "|") i += 1;
  skipBlanks();
  i = cell(i);
  if (i < 0) return false;
  skipBlanks();
  while (i < n && line[i] === "|") {
    i += 1;
    skipBlanks();
    if (i >= n) return true; // the closing `\|?`
    i = cell(i);
    if (i < 0) return false;
    skipBlanks();
  }
  return i === n;
}

/**
 * What the pattern `^[ \t]*#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$` captured on ONE line segment (no line terminator in it), or null.
 *
 * The lazy `(.+?)` stops at the earliest point from which only `[ \t]*#*[ \t]*` is left, so it is the text with that trailing
 * run taken off, and never empty. When nothing but blanks follows the hashes, the pattern gave one blank back to the capture
 * ("#  " is a heading whose text is a blank; "# " is not one).
 */
function headingCapture(segment: string): string | null {
  const n = segment.length;
  let i = 0;
  while (i < n && isBlank(segment[i])) i += 1;
  let hashes = 0;
  while (i < n && segment[i] === "#" && hashes < 6) {
    i += 1;
    hashes += 1;
  }
  if (hashes === 0 || !isBlank(segment[i])) return null;
  let textStart = i;
  while (textStart < n && isBlank(segment[textStart])) textStart += 1;
  if (textStart === n) return textStart - i >= 2 ? segment.slice(n - 1) : null;
  // where the longest tail of the form [ \t]*#*[ \t]* begins
  let tail = n;
  while (tail > 0 && isBlank(segment[tail - 1])) tail -= 1;
  while (tail > 0 && segment[tail - 1] === "#") tail -= 1;
  while (tail > 0 && isBlank(segment[tail - 1])) tail -= 1;
  return segment.slice(textStart, Math.max(tail, textStart + 1));
}

/**
 * `HEADING.exec(line)?.[1]` for the pattern `^[ \t]*#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$` (no `m` flag: the whole line, which
 * cannot hold a line terminator).
 */
export function headingText(line: string): string | null {
  return LINE_TERMINATOR.test(line) ? null : headingCapture(line);
}

/** Where the line that holds `from` ends: the first `\n`, `\r`, U+2028 or U+2029 at or after it, or the end of the text. */
export function lineEnd(text: string, from: number): number {
  const terminator = /[\n\r\u2028\u2029]/g;
  terminator.lastIndex = from;
  const found = terminator.exec(text);
  return found ? found.index : text.length;
}

/**
 * The heading on the line that STARTS at `from` (and runs to its terminator), as `findHeading` would take it if `from` began the
 * text; null when that line is not one. The cheap tests come first and read only the hashes: a line that is plainly not a heading
 * costs a few characters, however long the line is, so a caller that asks at every entity of a long line stays linear.
 */
export function headingAtLineStart(text: string, from: number): { index: number; 0: string; 1: string } | null {
  const n = text.length;
  let i = from;
  while (i < n && isBlank(text[i])) i += 1;
  let hashes = 0;
  while (i < n && text[i] === "#" && hashes < 6) {
    i += 1;
    hashes += 1;
  }
  if (hashes === 0 || !isBlank(text[i])) return null;
  const line = text.slice(from, lineEnd(text, i));
  const capture = headingCapture(line);
  return capture === null ? null : { index: from, 0: line, 1: capture };
}

/**
 * The first heading in a text, as the same pattern with the `m` flag found it: `{ index, 0, 1 }` like a RegExp match. Each line
 * (up to a `\n`, `\r`, U+2028 or U+2029) is tried once. `from` is where the text starts: that position counts as the start of a
 * line (as `^` does for the first character of a string) and `index` is in the whole text; the default reads all of it.
 */
export function findHeading(text: string, from = 0): { index: number; 0: string; 1: string } | null {
  const terminator = /[\n\r\u2028\u2029]/g;
  let start = from;
  while (start <= text.length) {
    terminator.lastIndex = start;
    const found = terminator.exec(text);
    const end = found ? found.index : text.length;
    // Only a line whose first character after the blanks is "#" can be a heading: look before cutting the line out of the text.
    let first = start;
    while (first < end && isBlank(text[first])) first += 1;
    if (text[first] === "#" && first < end) {
      const line = text.slice(start, end);
      const capture = headingCapture(line);
      if (capture !== null) return { index: start, 0: line, 1: capture };
    }
    start = end + 1;
  }
  return null;
}
