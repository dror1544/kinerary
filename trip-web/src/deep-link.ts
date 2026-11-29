// The addresses the trip site gives a day, a plan item, a booking and the chat, so a link from the chat,
// Telegram or WhatsApp can open the right place (docs/specs/sprint-9/x-web-group-chat.md, S2).
//
//   #/plan/<YYYY-MM-DD>    a day on the Plan
//   #/plan/item/<uid>      one plan item, scrolled into view and marked
//   #/bookings/<id>        one booking on the Bookings page, marked
//   #/chat                 the group chat
//   #/chat/m/<id>          the group chat, at one message
//
// A pure module: no DOM, no React. The older hashes (`#journey`, `#bookings`, `#companion`,
// `#enroll=<token>`, …) are not deep links and stay with the router in App.tsx; `parseDeepLink`
// answers null for them, and for anything malformed, so a caller can never be handed a half-valid
// address. It never throws: an address arrives from a message somebody else wrote.
//
// Validation is strict on purpose. A date must be a real calendar date, a uid is the characters the
// server mints (`itm_…`, `cfg_…`, `legacy_…`) and nothing else, and an id is a positive integer of at
// most nine digits with no sign, no leading zero, no exponent and no decimal point.

export type DeepLink =
  | { kind: "day"; date: string }
  | { kind: "item"; uid: string }
  | { kind: "booking"; id: number }
  | { kind: "chat"; messageId?: number };

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const UID = /^[A-Za-z0-9_-]{1,64}$/;
const ID = /^[1-9]\d{0,8}$/;

function validDate(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = DATE.exec(value);
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (year < 1) return false;
  const parsed = new Date(Date.UTC(year, month - 1, day));
  // Round-trip: a day that overflowed its month (2026-02-30) comes back as another date.
  return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day;
}

function validUid(value: unknown): value is string {
  return typeof value === "string" && UID.test(value);
}

function validId(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && ID.test(String(value));
}

function idFrom(segment: string): number | null {
  return ID.test(segment) ? Number(segment) : null;
}

/** True when `link` is one `hrefFor` can write and `parseDeepLink` will read back. */
export function isValidDeepLink(link: DeepLink): boolean {
  if (!link || typeof link !== "object") return false;
  switch (link.kind) {
    case "day": return validDate(link.date);
    case "item": return validUid(link.uid);
    case "booking": return validId(link.id);
    case "chat": return link.messageId === undefined || validId(link.messageId);
    default: return false;
  }
}

/** The deep link a hash names, or null: not a deep link, malformed, or unknown. The leading `#` is optional. */
export function parseDeepLink(hash: string): DeepLink | null {
  if (typeof hash !== "string") return null;
  const path = hash.startsWith("#") ? hash.slice(1) : hash;
  if (!path.startsWith("/")) return null;
  const parts = path.slice(1).split("/");
  const [head, second, third] = parts;
  if (head === "plan") {
    if (parts.length === 2 && validDate(second)) return { kind: "day", date: second };
    if (parts.length === 3 && second === "item") {
      let uid: string;
      try { uid = decodeURIComponent(third!); } catch { return null; }
      return validUid(uid) ? { kind: "item", uid } : null;
    }
    return null;
  }
  if (head === "bookings") {
    const id = parts.length === 2 ? idFrom(second!) : null;
    return id === null ? null : { kind: "booking", id };
  }
  if (head === "chat") {
    if (parts.length === 1) return { kind: "chat" };
    const id = parts.length === 3 && second === "m" ? idFrom(third!) : null;
    return id === null ? null : { kind: "chat", messageId: id };
  }
  return null;
}

/** The canonical hash for a link, with its leading `#`. Throws on a link the parser would refuse: check `isValidDeepLink` first. */
export function hrefFor(link: DeepLink): string {
  if (!isValidDeepLink(link)) throw new RangeError("not a valid deep link");
  switch (link.kind) {
    case "day": return `#/plan/${link.date}`;
    case "item": return `#/plan/item/${encodeURIComponent(link.uid)}`;
    case "booking": return `#/bookings/${link.id}`;
    case "chat": return link.messageId === undefined ? "#/chat" : `#/chat/m/${link.messageId}`;
  }
}
