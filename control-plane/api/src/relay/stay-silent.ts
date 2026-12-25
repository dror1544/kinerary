import { RELAY_LOCATION_LINE } from "./location.js";

/**
 * The sender's trip username, as one fenced line on the text of an inbound message (the only field that reaches the model, #122).
 *
 * Why. The wire carries the sender's DISPLAY name (`user_name`) on every channel, never the participant username the site knows
 * them by, and `add_moment` takes `author` = that username (a name that is not a participant is refused). Without it the companion
 * guessed an author from a display name that the sender wrote themself. The line is put on a turn ONLY when the control plane's own
 * record resolves the sender (resolveTripPerson / resolveWhatsAppPerson, or the trip site's authenticated username on the web
 * room), never invented: an unresolved sender has no USERNAME line and gets `senderNotLinkedLine` instead.
 *
 * The username is the one thing it carries. No sender id, phone number, `wa_` alias or display name rides in it: a value that could
 * not sit inside the brackets as written (a space, a bracket, a quote, a control character, over 64 characters) gives NO username line
 * (the "not linked" line instead), never a repaired one. Starts with `[sender's trip username:` - the companion's skills name that exact prefix, so the two change
 * together (tests/trip-moments-skill.test.js).
 */
export function senderUsernameLine(username: string | null | undefined): string | null {
  if (typeof username !== "string" || !USERNAME_IN_A_LINE.test(username)) return null;
  return `[sender's trip username: ${username}]`;
}
/**
 * The other half of the same fact (boundary review F3): a turn whose sender the trip cannot place says so, in the relay's own line, so
 * "no sender line" is never the ONLY signal of "nobody" (an absent line could be a stripped one, or a path that forgot to write it).
 * Put on a turn when NOTHING places the sender: no record, a suspended or unlinked person, no sender id. A sender the trip does place but
 * whose username cannot be a line (none: an owner connected with no traveller; or one that breaks the username rule) carries no line, as
 * before: "not linked" would be false of them. It carries no value, so it cannot leak one. It does not start with
 * `[sender's trip username:`, so nothing that reads the username line takes it for one; the companion's rule for a message with no
 * username line (no moment as anyone) already covers it.
 */
export function senderNotLinkedLine(): string {
  return "[sender not linked to this trip]";
}
/**
 * What a username may be inside the line: the broadest rule the trip site itself accepts (server/server.js: participants are made
 * with /^[a-z0-9_-]+$/, and the sender routes take /^[A-Za-z0-9._-]{1,64}$/, a leading `.`, `_` or `-` included), so a real one
 * always fits. Nothing else: no space, bracket, quote or control character.
 */
const USERNAME_IN_A_LINE = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * AUTHORITY IS POSITIONAL. The one sender line a companion may trust is the first line of the member's block: nothing a member typed
 * precedes it, because every line of member-typed text that STARTS with an opening bracket or angle is turned into a parenthesis here,
 * whatever word follows: `[sender's ...]`, `<sender's ...>`, `[trip username of the sender: x]`, a Cyrillic look-alike letter or a
 * zero-width character inside a word all end up as "(" text, never as a line, because the word is never read.
 *
 * What IS read is "where does the line start". Before the first real character the scan looks through everything that draws nothing:
 * blanks (Z), controls and format characters (C), combining marks (M), every Default_Ignorable_Code_Point, and the blank-drawing letters
 * and symbols that none of those classes holds - the Hangul fillers U+115F, U+1160, U+3164, U+FFA0 and the Braille blank U+2800 (all
 * Lo/So). The first real character is compared after Unicode NFKC folding, so full-width `［` `＜` and the CJK brackets count.
 *
 * THE LIMIT, stated so it is not read as a wall: the rule is only as good as that list of what draws nothing. A character that draws
 * nothing in some font and is in none of those classes would still let a bracket be a line start; the wording fence below catches only
 * `[sender...` spelled in plain letters. Adding to the list is the fix, so the list is the thing to keep complete. A bracket that follows
 * a VISIBLE character is no line start at all and is left alone. Only the opening character changes; the rest of the line is left exactly
 * as typed. Line breaks are \n, \r, \v, \f, NEL, LS and PS. The relay's own shared-location line (location.ts) is relay text and is kept.
 */
export function defuseMemberLines(text: string): string {
  return text.split(/(\r\n|[\n\r\v\f\x1c\x1d\x1e\u0085\u2028\u2029])/).map((part, index) => (index % 2 === 1 ? part : defuseLineStart(part))).join("");
}
const DRAWS_NOTHING = /^[\p{Z}\p{C}\p{M}\p{Default_Ignorable_Code_Point}\p{White_Space}\u2800\u115F\u1160\u3164\uFFA0]$/u;
/** Draws nothing, also after NFKC folding (U+FFA0 folds to U+1160, other compatibility characters to a space). */
const drawsNothing = (ch: string): boolean => DRAWS_NOTHING.test(ch) || [...ch.normalize("NFKC")].every((folded) => DRAWS_NOTHING.test(folded));
// Opening brackets by class (Ps) and by shape: the corner and bracket-piece symbols are Sm/So, not Ps, and still DRAW a line start - the
// corners U+231C-231F (⌜ ⌝ ⌞ ⌟) and the bracket/parenthesis/brace pieces U+239B-23AD (⎛ ⎜ ⎝ ⎞ ⎟ ⎠ ⎡ ⎢ ⎣ ⎤ ⎥ ⎦ ⎧ ⎨ ⎩ ⎪ ⎫ ⎬ ⎭: left- and right-hand pieces alike, since a model may read either as a bracket and a right-hand piece costs nothing to defuse at a line start).
const OPENING_CHARACTER = /^[\p{Ps}<\u2039\u00ab\u2329\u3008\u300a\u231C-\u231F\u239B-\u23AD]/u;
function defuseLineStart(line: string): string {
  if (RELAY_LOCATION_LINE.test(line)) return line;
  let at = 0;
  for (const ch of line) {
    if (drawsNothing(ch)) { at += ch.length; continue; }
    return OPENING_CHARACTER.test(ch.normalize("NFKC")) ? `${line.slice(0, at)}(${line.slice(at + ch.length)}` : line;
  }
  return line;
}

/**
 * The older, wording-based guard, kept as a second fence for a look-alike in the MIDDLE of a line (where it is no line at all, but a
 * reader might still take it for one): an opening bracket followed by optional space and `sender` becomes "(". The positional rule above
 * is what carries authority; this one is not a wall (it knows the zero-width characters and the few look-alike letters listed in
 * SENDER_AFTER_BRACKET, no more) and is widened only by that list.
 */
export function neutraliseSenderLine(text: string): string {
  return text.replace(SENDER_AFTER_BRACKET, "(");
}
// An opening bracket (a Ps one, or a corner / bracket piece; the angles stay out, they are common in prose) followed, through blanks and invisible format characters, by the word "sender" with
// invisible characters (ZWSP, ZWJ, soft hyphen ...) between its letters or a Cyrillic/Armenian look-alike for one of them.
const INVISIBLE = "\\p{Cf}";
const SENDER_AFTER_BRACKET = new RegExp(
  "[\\p{Ps}\\u231C-\\u231F\\u239B-\\u23AD](?=[\\s" + INVISIBLE + "]*"
  + ["[s\\u0455]", "[e\\u0435]", "[n\\u0578]", "[d\\u0501]", "[e\\u0435]", "[r\\u0433]"].join("[" + INVISIBLE + "]*") + ")",
  "giu",
);

/** Everything a member typed, before it is put under the relay's own lines: positional first, then the wording guard. */
export function defuseMemberText(text: string): string {
  return neutraliseSenderLine(defuseMemberLines(text));
}

/**
 * Letting the companion stay silent on a message that was not addressed to it.
 *
 * The per-person conversation window forwards a member's untagged messages to
 * the companion (dispatch.ts). Some of those are the family talking among
 * themselves, so the companion is told so — `conversationMark` is prefixed to
 * the message text, the only field that reaches the model (#122) — and given
 * one way to say nothing: a reply that is exactly `SILENCE_SENTINEL`.
 *
 * WHY A SENTINEL OF OUR OWN. Hermes has native silence markers
 * (`[SILENT]`, `NO_REPLY`, … in gateway/response_filters.py), but it honours
 * them on a human turn only when the event's `reply_expected` is false, and the
 * relay lane's `_event_from_wire` never reads that from the wire. On this lane
 * Hermes would replace its own marker with a visible fallback sentence — a
 * message to the family, the opposite of silence. The sentinel below is
 * deliberately NOT one of Hermes's markers (nor a "silence narration" its
 * delivery layer drops), so it travels through Hermes untouched as ordinary
 * text, and the connector — the last hop before Telegram — is where it is
 * recognised and dropped.
 */

/** The whole reply that means "I have nothing to say to this". */
export const SILENCE_SENTINEL = "[[KINERARY_STAY_SILENT]]";

/**
 * The line prefixed to a message admitted ONLY by the conversation window. A
 * message that named the assistant, @mentioned it, replied to it or answered
 * its "?" never gets this mark: a name, @mention or reply gets `addressedMark`, an answer to its "?" gets `windowAnswerMark`.
 */
export function conversationMark(): string {
  return (
    `[not addressed to you by name — sent in an ongoing conversation with you; ` +
    `reply only if it is meant for you, otherwise reply with exactly ${SILENCE_SENTINEL} and nothing else]`
  );
}

/**
 * The opposite fence: the line prefixed to a GROUP message that addressed the
 * assistant explicitly - by name, by @mention of the bot, or as a reply to one of
 * its messages (never the windows, never the judge).
 *
 * It exists because the companion cannot otherwise tell. On 2026-10-17 a member
 * wrote "@<bot> where is the hotel relative to the centre?" and the companion,
 * whose prompt contained neither the bot's @handle nor its name, answered with
 * the sentinel both times: it had learnt the sentinel from the window mark and
 * read a mention it did not recognise as meant for someone else. So the line says it plainly, forbids the sentinel for this
 * turn, and tells the companion its own Telegram handle - which differs per
 * deployment, so it comes from the bot's identity (getMe), never from a constant.
 * The handle goes in this line rather than being substituted into the member's
 * text: the words reach the model exactly as typed, and the handle is learnt from
 * any explicit turn, whichever way it was addressed.
 *
 * Starts with `[addressed to you directly` - profile-templates' SOUL names that
 * exact prefix, so the two change together.
 */
export function addressedMark(botUsername?: string, platform: "telegram" | "whatsapp" | "web" = "telegram", options: { private?: boolean } = {}): string {
  if (platform === "web" && options.private === true) {
    // A private conversation inside the trip website's chat (x-web-chat-private-conversations.md, S3): not the group's room. Same prefix.
    return (
      `[addressed to you directly — this message is for you; answer it. ` +
      `Never reply with ${SILENCE_SENTINEL} to it. This chat is a private conversation on the trip website, not the group's chat room: ` +
      `answer in plain text, with no Markdown headings, tables or [label](url) links. ` +
      `The chat draws the site's own cards and buttons from id-only tokens such as [[item:<uid>]] and [[action:navigate item:<uid>]] ` +
      `(ids from your tools; never a URL, address or phone number).]`
    );
  }
  if (platform === "web") {
    // The trip website's own chat room (docs/specs/sprint-9/x-web-group-chat.md, S6). One shared room: every member's message is
    // in the same conversation, each prefixed by Hermes with the sender's name. The relay stamps the gateway's primary platform
    // (Telegram) on the wire, so this line is where the companion learns where it is, and that the room shows plain text
    // (S8: and that the site can draw cards and buttons from id-only tokens, which its SOUL explains). Same prefix: profile-templates'
    // SOUL names it.
    return (
      `[addressed to you directly — this message is for you; answer it. ` +
      `Never reply with ${SILENCE_SENTINEL} to it. This chat is the trip website's chat room, shared by the whole group: ` +
      `answer in plain text, with no Markdown headings, tables or [label](url) links. ` +
      `The room draws the site's own cards and buttons from id-only tokens such as [[item:<uid>]] and [[action:navigate item:<uid>]] ` +
      `(ids from your tools; never a URL, address or phone number).]`
    );
  }
  if (platform === "whatsapp") {
    // WhatsApp (#625 S3): no @handle to learn (the number's own mention reaches the
    // model rewritten to the assistant's first name), and the companion's prompt says
    // Telegram (the relay stamps the gateway's primary platform, AC-0), so this line
    // is where it learns which chat app it is in and that WhatsApp shows plain text.
    // Same prefix: profile-templates' SOUL names it.
    return (
      `[addressed to you directly — this message is for you; answer it. ` +
      `Never reply with ${SILENCE_SENTINEL} to it. This chat is on WhatsApp: answer in plain text, ` +
      `with no Markdown headings, tables or links in brackets.]`
    );
  }
  // Telegram usernames are [A-Za-z0-9_]; anything else is dropped, not trusted into a prompt.
  const handle = (botUsername ?? "").trim().replace(/^@/, "").replace(/[^A-Za-z0-9_]/g, "");
  const who = handle ? ` In Telegram you are @${handle}.` : "";
  return (
    `[addressed to you directly — this message is for you; answer it. ` +
    `Never reply with ${SILENCE_SENTINEL} to it.${who}]`
  );
}

/**
 * WhatsApp only (#625 S3, spec Behaviour 8): the line on EVERY turn forwarded from a WhatsApp chat that does not already
 * carry the WhatsApp addressed mark - a private turn, and a group turn let in by the conversation window, the judge or
 * the "?" window. The companion's own prompt says Telegram (the relay stamps the gateway's primary platform, AC-0), so
 * this is where it learns the chat is WhatsApp and that WhatsApp shows plain text. It says nothing about being
 * addressed: the conversation and reaction marks, which keep their place at the front, still say that.
 */
export function whatsappMark(): string {
  return `[this chat is on WhatsApp: answer in plain text, with no Markdown headings, tables or links in brackets]`;
}

/**
 * The line prefixed to a GROUP message that took the one-shot "?" window: the assistant's last message asked something, and
 * this is the next message in the chat, from whoever sent it. It may be the answer - and then the companion answers it - or it
 * may be the family talking among themselves, which the window cannot tell; the companion can, and may say nothing.
 *
 * Until 2026-12-04 these turns went unmarked, on the reasoning that an answer to the assistant's own question is addressed to it.
 * That held while the window opened only on a message ENDING in a question mark. Since it also opens on a question in the
 * middle of a reply, and on one followed by an emoji, a false positive is likelier, and the cost of one must be a silent
 * sentinel and not a reply nobody wanted. Starts with `[not addressed to you by name`, the prefix the companion's SOUL already
 * knows for "reached you only because the conversation was open: answer only if it is meant for you".
 */
export function windowAnswerMark(): string {
  return (
    `[not addressed to you by name — sent right after a question of yours, so it may be the answer to it; ` +
    `if it is, answer it, otherwise reply with exactly ${SILENCE_SENTINEL} and nothing else]`
  );
}

/**
 * The line prefixed to a bare reaction (an emoji, a "?") that took the one-shot
 * "?" window: the assistant's last message ended in a question, and a thumbs-up
 * to "Should I update the site?" is the answer. Without it the companion sees
 * "👍" with no sign of what it answers. Not an explicit address - the reaction
 * might be any member's - so a silence stays allowed.
 */
export function reactionAnswerMark(): string {
  return (
    `[a reaction sent right after your last question — read it as a reply to that question ` +
    `(a thumbs-up is yes), and act on it]`
  );
}

/** How long a forwarded turn is remembered for the "was it explicit?" question. */
const TURN_MEMORY_MS = 30 * 60_000;
const TURNS_PER_CHAT = 8;
const MAX_CHATS = 500;

/**
 * Which forwarded group turns were explicit, per chat, so the connector can tell
 * "the companion stayed silent on a message that was not for it" (fine) from "the
 * companion stayed silent on one that named it" (a defect we cannot repair - there
 * is no answer to invent - but must count).
 *
 * Correlation: the reply's `reply_to` names the inbound message id when the
 * gateway sends it, so that exact turn is looked up; without it (or with an id we
 * no longer hold) the LATEST forwarded turn in the chat decides. The latest-turn
 * fallback can only err towards "explicit" when an explicit turn is followed by a
 * window turn the companion then silences - an over-count of one defect, never a
 * dropped or invented answer. In memory only, bounded, keyed by chat id exactly as
 * the emitter's reply attribution is; no text is ever stored.
 */
export class ExplicitTurns {
  private readonly chats = new Map<string, Array<{ messageId: string | undefined; explicit: boolean; at: number }>>();

  constructor(private readonly now: () => number = Date.now) {}

  note(chatId: string, messageId: string | undefined, explicit: boolean): void {
    const list = this.chats.get(chatId) ?? [];
    list.push({ messageId, explicit, at: this.now() });
    while (list.length > TURNS_PER_CHAT) list.shift();
    // Re-insert so the map's order is least-recently-noted first.
    this.chats.delete(chatId);
    this.chats.set(chatId, list);
    while (this.chats.size > MAX_CHATS) {
      const oldest = this.chats.keys().next().value;
      if (oldest === undefined) break;
      this.chats.delete(oldest);
    }
  }

  /** The id of the latest live turn forwarded to this chat, if it had one. */
  latestMessageId(chatId: string): string | undefined {
    const list = this.chats.get(chatId);
    if (!list) return undefined;
    const cutoff = this.now() - TURN_MEMORY_MS;
    const live = list.filter((t) => t.at >= cutoff);
    return live.length > 0 ? live[live.length - 1]!.messageId : undefined;
  }

  /** Whether the turn a reply answers was explicit; false when nothing is known. */
  wasExplicit(chatId: string, replyTo?: string): boolean {
    const list = this.chats.get(chatId);
    if (!list) return false;
    const cutoff = this.now() - TURN_MEMORY_MS;
    const live = list.filter((t) => t.at >= cutoff);
    if (replyTo) {
      const hit = live.find((t) => t.messageId === replyTo);
      if (hit) return hit.explicit;
    }
    return live.length > 0 ? live[live.length - 1]!.explicit : false;
  }
}

export type SilenceVerdict =
  | { kind: "silent" }
  | { kind: "deliver"; content: string };

/**
 * What to do with a companion send or edit.
 *
 * - Exactly the sentinel (surrounding whitespace ignored, case-sensitive): stay
 *   silent. So is a bare prefix of it that starts with `[[` — a streaming
 *   adapter sends the first words of a reply before the rest exists, and
 *   half a sentinel must not reach the chat either.
 * - Text that merely CONTAINS the sentinel is delivered with the token removed,
 *   not unchanged: the token is control syntax, never something to say to a
 *   family, and not dropping the rest means a real answer is never swallowed
 *   because the model appended the token to it.
 * - Everything else is delivered as it came.
 */
export function silenceVerdict(content: string): SilenceVerdict {
  const trimmed = content.trim();
  if (trimmed === SILENCE_SENTINEL) return { kind: "silent" };
  if (trimmed.length >= 2 && trimmed.startsWith("[[") && SILENCE_SENTINEL.startsWith(trimmed)) {
    return { kind: "silent" };
  }
  if (!content.includes(SILENCE_SENTINEL)) return { kind: "deliver", content };
  const stripped = content.split(SILENCE_SENTINEL).join("").trim();
  return stripped.length === 0 ? { kind: "silent" } : { kind: "deliver", content: stripped };
}
