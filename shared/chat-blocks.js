// The blocks a companion message can carry: a day, a plan item, a booking, and actions on them
// (docs/specs/sprint-9/x-web-group-chat.md, slice S8; AC-28).
//
// The companion writes ID-ONLY tokens in its text:
//
//   [[day:2026-12-03]]   [[item:itm_ab12]]   [[booking:17]]
//   [[action:<navigate|ride|call|open_booking|open_confirmation|show_day> <item|booking|day>:<id>]]
//   [[action:navigate place:<percent-encoded name and address>]]   (a place the trip does not store; text only, see placeText)
//
// A token never holds a URL, a phone number or HTML, and a token a message's author is not allowed to make is not a token:
// the site calls `parseBlocks` for the companion's rows only (server/trip-chat.js), never for a member's text.
//
// CLOSED on purpose. A type, an action or a pairing that is not in the tables below, or an id that is not exactly what the
// site's own address accepts (trip-web/src/deep-link.ts: a real calendar date, a uid of `[A-Za-z0-9_-]{1,64}`, a booking id
// of `[1-9]\d{0,8}`), is not a block: the token stays in the text, byte for byte (fail safe). trip-web cannot import this
// CommonJS file, so it re-validates with deep-link.ts; tests/chat-blocks.test.js and trip-web/src/chat-blocks.test.tsx hold
// the two to the same accept/reject lists.
//
// POSITION. A recognised block also carries `at`, the one optional key a block may have: the offset (UTF-16 code units, like a JS
// string index) in the CLEANED text where its token stood, so the page can draw a block under the place it belongs to. It is a hint
// for layout and nothing else: a bad `at` (not a safe integer >= 0, or past the text) makes the block drawn without a position, as
// before; it never drops the block and it is never used for anything but where in the message a button is drawn.
//
// CommonJS, like the other shared/ modules: the trip site (`require`) and the control plane's relay (`import`, through
// chat-blocks.d.ts) read the same registry.

const MAX_BLOCKS = 8; // per message; a ninth recognised token stays in the text

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const UID = /^[A-Za-z0-9_-]{1,64}$/;
const BOOKING_ID = /^[1-9]\d{0,8}$/;
// A place the companion names in a chat message that the trip does not store (a supermarket, a petrol station): the id is the place's
// name and address, percent-encoded, so a token still holds no URL or markup. Only `navigate` may be aimed at one (below); it is never
// a card on its own. The button's address is built from the decoded text by the page (and the relay), never taken from the message.
const PLACE_ID = /^[A-Za-z0-9%._~-]{1,200}$/;
const MAX_PLACE_CHARS = 90;

function validDate(value) {
  if (typeof value !== 'string') return false;
  const match = DATE.exec(value);
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (year < 1) return false;
  const parsed = new Date(Date.UTC(year, month - 1, day));
  // Round-trip: a day that overflowed its month (2026-02-30) comes back as another date.
  return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day;
}

/** The text a `place` id stands for, or null: strictly decoded, 2 to 90 characters, no control, format or bidi characters, no markup. */
function placeText(value) {
  if (typeof value !== 'string' || !PLACE_ID.test(value)) return null;
  let text;
  try { text = decodeURIComponent(value); } catch { return null; }
  if (/[\p{C}\p{Zl}\p{Zp}<>]/u.test(text)) return null;
  text = text.replace(/\s+/g, ' ').trim();
  const length = [...text].length;
  return length >= 2 && length <= MAX_PLACE_CHARS ? text : null;
}

/** The kinds of thing a token can name, each with the test its id must pass. */
const TARGET_TYPES = Object.freeze({
  day: validDate,
  item: (value) => typeof value === 'string' && UID.test(value),
  booking: (value) => typeof value === 'string' && BOOKING_ID.test(value),
  place: (value) => placeText(value) !== null,
});

/** The actions, each with the kinds of target it may be aimed at. */
const ACTIONS = Object.freeze({
  navigate: Object.freeze(['item', 'booking', 'place']),
  ride: Object.freeze(['item', 'booking']),
  call: Object.freeze(['item', 'booking']),
  open_booking: Object.freeze(['booking', 'item']),
  open_confirmation: Object.freeze(['booking', 'item']),
  show_day: Object.freeze(['day', 'item']),
});

const own = (table, key) => typeof key === 'string' && Object.prototype.hasOwnProperty.call(table, key);

function validTarget(target) {
  return Boolean(target) && typeof target === 'object' && own(TARGET_TYPES, target.type) && TARGET_TYPES[target.type](target.id);
}

/** A usable `at`: a safe integer, zero or more. Where it falls against the text is checked by whoever holds the text. */
const validAt = (value) => Number.isSafeInteger(value) && value >= 0;

/** True for a block exactly as `parseBlocks` writes it, and for nothing else (a stored block is read back through this). */
function isValidBlock(block) {
  if (!isValidCore(block)) return false;
  return !Object.prototype.hasOwnProperty.call(block, 'at') || block.at === undefined || validAt(block.at);
}

/** The block's type, action, target and ids, which is all a block IS; `at` is only where it was drawn. */
function isValidCore(block) {
  if (!block || typeof block !== 'object') return false;
  if (block.type === 'action') {
    return own(ACTIONS, block.action) && validTarget(block.target) && ACTIONS[block.action].includes(block.target.type)
      && block.id === block.target.id;
  }
  return block.type !== 'place' && own(TARGET_TYPES, block.type) && TARGET_TYPES[block.type](block.id) && block.action === undefined && block.target === undefined;
}

/** The block one token's inner text names, or null. Strict: lower case, one space in an action, nothing else. */
function blockFromToken(inner) {
  const colon = inner.indexOf(':');
  if (colon < 1) return null;
  const type = inner.slice(0, colon);
  const rest = inner.slice(colon + 1);
  if (type === 'action') {
    const parts = rest.split(' ');
    if (parts.length !== 2) return null;
    const [action, targetText] = parts;
    const split = targetText.indexOf(':');
    if (split < 1) return null;
    const target = { type: targetText.slice(0, split), id: targetText.slice(split + 1) };
    const block = { type: 'action', action, id: target.id, target };
    return isValidBlock(block) ? block : null;
  }
  const block = { type, id: rest };
  return isValidBlock(block) ? block : null;
}

const sameBlock = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Every RECOGNISED token in the text, in order: `{ start, end, block, repeat }`. A token past the MAX_BLOCKS cap is not listed (it
 * stays text), and `repeat` marks a second occurrence of a block already listed. The one scanner the site (which lifts the tokens
 * into `blocks`) and the relay (which rewrites them into links for Telegram and WhatsApp) both read, so they never disagree about
 * what a token is.
 */
function scanTokens(text) {
  if (typeof text !== 'string') return [];
  const found = [];
  const seen = [];
  const pattern = /\[\[([^[\]\r\n]{1,240})\]\]/g;
  let match;
  while ((match = pattern.exec(text)) !== null) {
    const block = blockFromToken(match[1]);
    if (!block) continue;
    const repeat = seen.some((other) => sameBlock(other, block));
    if (!repeat && seen.length >= MAX_BLOCKS) continue;
    if (!repeat) seen.push(block);
    found.push({ start: match.index, end: match.index + match[0].length, block, repeat });
  }
  return found;
}

/**
 * `{ text, blocks }`. `blocks` are the recognised tokens, in order, each once, at most MAX_BLOCKS, each with `at`: the offset in
 * `text` (the cleaned text) where its token stood. `text` is the input with
 * those tokens taken out and the spaces they leave tidied; a token that is not recognised (and a recognised one past the cap)
 * stays exactly as written, and when nothing is recognised `text` is the input, unchanged. Never throws.
 */
function parseBlocks(text) {
  if (typeof text !== 'string') return { text: '', blocks: [] };
  const found = scanTokens(text);
  if (!found.length) return { text, blocks: [] };

  // `out` as pieces and a length. Its trailing blanks come off once per token, and a pattern for that (`/[ \t]+$/`, with `/[ \t]$/` to
  // ask whether there were any) is tried from every blank of a run and read the whole string each time: 7 500 characters took 7.8 s
  // (#893). Here each token costs the blanks it removes, and `out` is not joined, or its last character read, until the end.
  const parts = [];
  let length = 0;
  const push = (piece) => { if (piece) { parts.push(piece); length += piece.length; } };
  const isBlank = (ch) => ch === ' ' || ch === '\t';
  /** Takes the trailing blanks off `out`; true when there were any. */
  const trimEnd = () => {
    let trimmed = false;
    while (parts.length) {
      const piece = parts[parts.length - 1];
      let end = piece.length;
      while (end > 0 && isBlank(piece[end - 1])) end -= 1;
      if (end === piece.length) break;
      trimmed = true;
      length -= piece.length - end;
      if (end > 0) { parts[parts.length - 1] = piece.slice(0, end); break; }
      parts.pop();
    }
    return trimmed;
  };
  let last = 0;
  const stood = []; // where each token stood in `out`, before the final tidy
  for (const token of found) {
    push(text.slice(last, token.start));
    last = token.end;
    const spaceBefore = trimEnd();
    stood.push(length);
    let spaceAfter = 0;
    while (isBlank(text[last + spaceAfter])) spaceAfter += 1;
    last += spaceAfter;
    const before = parts[parts.length - 1];
    const prev = before === undefined ? undefined : before[before.length - 1];
    const next = text[last];
    const edge = prev === undefined || prev === '\n' || next === undefined || next === '\n' || /[.,;:!?)\]]/.test(next);
    if (!edge && (spaceBefore || spaceAfter)) push(' ');
  }
  push(text.slice(last));
  const tidy = tidyText(parts.join(''), stood);
  const blocks = [];
  found.forEach((token, i) => { if (!token.repeat) blocks.push({ ...token.block, at: tidy.positions[i] }); });
  return { text: tidy.text, blocks };
}

/**
 * `out` with three or more newlines made two and the ends trimmed, and each of `positions` (offsets into `out`) moved to the same
 * place in the result, so an offset recorded before the tidy still points at the same spot in the text that is stored.
 */
function tidyText(out, positions) {
  const map = new Array(out.length + 1);
  let collapsed = '';
  for (let i = 0; i < out.length;) {
    if (out[i] !== '\n') { map[i] = collapsed.length; collapsed += out[i]; i += 1; continue; }
    let end = i;
    while (end < out.length && out[end] === '\n') end += 1;
    const keep = Math.min(end - i, end - i >= 3 ? 2 : end - i);
    for (let k = 0; k < end - i; k += 1) map[i + k] = collapsed.length + Math.min(k, keep);
    collapsed += '\n'.repeat(keep);
    i = end;
  }
  map[out.length] = collapsed.length;
  const lead = collapsed.length - collapsed.trimStart().length;
  const text = collapsed.trim();
  return { text, positions: positions.map((p) => Math.min(Math.max(map[p] - lead, 0), text.length)) };
}

/**
 * The site address (a hash, as trip-web/src/deep-link.ts `hrefFor` writes it) of the place a block opens: a day, an item or a
 * booking. An action opens its target's place (for `open_booking` / `open_confirmation` / `show_day` aimed at an item, the
 * item: only the viewer's own data knows its booking or its day). Null for anything `isValidBlock` refuses.
 */
function hashFor(block) {
  if (!isValidBlock(block)) return null;
  const place = block.type === 'action' ? block.target : block;
  if (place.type === 'place') return null; // a place the trip does not store has no address in the site
  if (place.type === 'day') return `#/plan/${place.id}`;
  if (place.type === 'item') return `#/plan/item/${encodeURIComponent(place.id)}`;
  return `#/bookings/${place.id}`;
}

/**
 * A fresh copy of a valid block with only the registry's keys, or null (boundary review of S8, L1). What is served is always
 * rebuilt from these keys, so a value that reached the column some other way cannot carry extra properties out.
 */
function canonicalBlock(block) {
  if (!isValidCore(block)) return null;
  const out = block.type === 'action'
    ? { type: 'action', action: block.action, id: block.id, target: { type: block.target.type, id: block.target.id } }
    : { type: block.type, id: block.id };
  if (validAt(block.at)) out.at = block.at; // a bad `at` is left off, never a reason to drop the block
  return out;
}

/**
 * Stored blocks as served: canonical, each once (whatever its `at`), at most MAX_BLOCKS. Anything else becomes []. When the length
 * of the message's text is given, an `at` past it is left off too.
 */
function canonicalBlocks(list, textLength) {
  if (!Array.isArray(list)) return [];
  const out = []; const seen = new Set();
  for (const item of list) {
    const block = canonicalBlock(item);
    if (!block) continue;
    if (block.at !== undefined && Number.isSafeInteger(textLength) && block.at > textLength) delete block.at;
    const { at, ...rest } = block;
    const key = JSON.stringify(rest);
    if (seen.has(key)) continue;
    seen.add(key); out.push(block);
    if (out.length >= MAX_BLOCKS) break;
  }
  return out;
}

/**
 * A navigation address for a `place` block, for the channels that cannot draw a button (Telegram, WhatsApp): Google's documented
 * search link, built here from the decoded text. Null for any other block. The web page builds its own, in the viewer's chosen app.
 */
// encodeURIComponent leaves ! ' ( ) * raw; a `)` would end a Markdown link on Telegram and WhatsApp, so they are encoded too.
const encodePlace = (text) => encodeURIComponent(text).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

function placeSearchUrl(block) {
  if (!isValidBlock(block) || block.type !== 'action' || block.target.type !== 'place') return null;
  const text = placeText(block.target.id);
  return text ? `https://www.google.com/maps/search/?api=1&query=${encodePlace(text)}` : null;
}

module.exports = { encodePlace, placeText, placeSearchUrl, canonicalBlock, canonicalBlocks, MAX_BLOCKS, TARGET_TYPES, ACTIONS, scanTokens, parseBlocks, isValidBlock, hashFor, validDate };
