/**
 * What was just asked of the companion in a group, and what it answered, for the next member who talks to it.
 *
 * The companion's Hermes session is keyed per chat AND per sender (`group_sessions_per_user`), so in a family group each member
 * talks to a different session of the same assistant. When the companion asks a question in its answer to one member, a second
 * member's "yes, the same one" - or a third member's quoted reply - reaches a session that never saw the question, and the
 * companion asks "which one do you mean?" (2026-12-04). The relay is the one place that sees every turn and every reply of
 * the chat, so it carries the missing exchange along, as text, the way group-context.ts carries overheard chatter:
 *
 *   - **Text only, in memory, never logged.** A relay restart forgets it, which is the right direction to fail in. The log
 *     line that says an exchange was carried counts them and says nothing else.
 *   - **A short window and hard caps.** A few exchanges per chat for ~15 minutes, every line truncated, so it can neither
 *     become a transcript nor grow without bound (the number of chats is capped too).
 *   - **One chat, one trip.** Every record is stamped with the chat AND the trip the chat was bound to when it was made, and is
 *     read back only for that same pair. A group moved to another trip, or a chat id that is not this one, finds nothing.
 *   - **Groups only.** The gate records and reads only for a group on a platform whose sessions are per sender; a direct
 *     message is never recorded, so there is nothing a DM's reply could be paired with, and nothing from a DM can be carried.
 *   - **Only what was delivered.** The reply is recorded by the connector after the silence verdict, the leak guard and the
 *     moment guard, and only once the send succeeded: a suppressed or failed reply is never stored.
 *   - **Not for its own author.** An exchange is carried to a DIFFERENT member than the one it belongs to; that member's own
 *     session already holds it.
 *   - **Read, not taken.** Unlike overheard chatter, the same exchange may ride on two consecutive turns of the same member (a
 *     quoted fragment, then "answer A"): their session may have missed it entirely and the turn that needs it is not known in
 *     advance. The window and the two-exchange cap bound that repetition.
 *
 * Everything carried is neutralised first (`carriedText`): one line, no square brackets or double quotes, so a member's words
 * can neither close the fence they are carried in nor forge one of the relay's own marks, and a chat-binding code is never
 * carried, in either direction.
 */
import { extractChatBindingCode } from "../chat-binding-codes.js";

/** How long an exchange stays worth carrying. The same window as the overheard chatter beside it. */
export const GROUP_EXCHANGE_TTL_MS = 15 * 60 * 1000;
/** Records kept per chat (the newest win); the block carries at most `GROUP_EXCHANGE_CARRIED` of them. */
export const GROUP_EXCHANGE_KEPT_PER_CHAT = 6;
export const GROUP_EXCHANGE_CARRIED = 2;
/** Distinct chats held at once, so a busy relay cannot grow without bound. */
export const GROUP_EXCHANGE_CHATS_MAX = 1000;
/** Characters of one line a member wrote, of one reply the companion sent, of a quoted message, and of a first name. */
export const EXCHANGE_ASK_CHARS = 300;
export const EXCHANGE_REPLY_CHARS = 500;
export const QUOTE_CHARS = 300;
const NAME_CHARS = 30;

/**
 * Text as it may ride inside a bracketed line: one line, no square brackets (they would close the fence or forge one of the
 * relay's marks), no double quotes (they would close the quotation), control characters out, bounded. A chat-binding code in it
 * makes the whole text unusable: null.
 */
export function carriedText(text: string, max: number): string | null {
  if (extractChatBindingCode(text) !== null) return null;
  const flat = text
    // Control characters and line/paragraph separators become spaces; any opening bracket (Ps) becomes "(" and any closing one
    // (Pe) ")", full-width and CJK included; any double or typographic quote (Pi, Pf) becomes a plain apostrophe.
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/\p{Ps}/gu, "(")
    .replace(/\p{Pe}/gu, ")")
    .replace(/["\p{Pi}\p{Pf}]/gu, "'")
    .replace(/\s+/g, " ")
    .trim();
  if (!flat) return null;
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

/** A person's first name, as the line may carry it; "someone" when there is none. */
export function firstNameOf(name: string | null | undefined): string {
  return carriedText((name ?? "").trim().split(/\s+/)[0] ?? "", NAME_CHARS) ?? "someone";
}

/** `[replying to your message: "…"]` / `[replying to Maya: "…"]` for a message that replies to another; null when nothing may be carried. */
export function quoteLine(quotedText: string | undefined, whose: "assistant" | { name: string | null }): string | null {
  const text = carriedText(quotedText ?? "", QUOTE_CHARS);
  if (text === null) return null;
  const who = whose === "assistant" ? "your message" : whose.name ? firstNameOf(whose.name) : "an earlier message";
  return `[replying to ${who}: "${text}"]`;
}

/** Message ids remembered per reply (a long reply goes out in a few chunks). */
const SENT_IDS_KEPT = 8;

interface Entry {
  tripId: string;
  /** The inbound message id of the forwarded turn, to pair the companion's reply to it. */
  turnId: string | undefined;
  senderId: string | null;
  sender: string;
  ask: string;
  reply?: string;
  /** The turn was answered with nothing a member reads (a silence, a held-back reply): no later message is its answer. */
  closed?: boolean;
  /** The harness sent a system notice that NAMED this turn (`noticed`): its answer must name the turn too, so a send that names
   *  nothing is never filed as it. Not a closure: the answer that names the turn still pairs. */
  replyToRequired?: boolean;
  /** The ids of the messages the reply went out as (bounded), so a streamed reply's edit can update it and a quote of it can be
   *  read back from the relay's own record instead of the quoting client's claim. */
  sentIds: string[];
  at: number;
}

export interface CarriedExchange {
  sender: string;
  ask: string;
  reply: string;
}

export class GroupExchanges {
  private readonly chats = new Map<string, Entry[]>();

  constructor(private readonly now: () => number = Date.now) {}

  /**
   * A line of a member's that the gate is forwarding to the companion in this group. Called with the member's own words, before
   * any mark or block is put on them.
   */
  asked(chatId: string, tripId: string, turn: { messageId?: string; senderId: string | null; sender: string | null; text: string }): void {
    const ask = carriedText(turn.text, EXCHANGE_ASK_CHARS);
    if (ask === null) return;
    const records = this.fresh(chatId);
    records.push({ tripId, turnId: turn.messageId || undefined, senderId: turn.senderId, sender: firstNameOf(turn.sender), ask, sentIds: [], at: this.now() });
    while (records.length > GROUP_EXCHANGE_KEPT_PER_CHAT) records.shift();
    // Re-insert so the map's order is least-recently-used first; oldest chat out first, and only when over the cap.
    this.chats.delete(chatId);
    this.chats.set(chatId, records);
    while (this.chats.size > GROUP_EXCHANGE_CHATS_MAX) {
      const oldest = this.chats.keys().next();
      if (oldest.done) break;
      this.chats.delete(oldest.value);
    }
  }

  /**
   * The companion's reply, once it reached the chat. Paired to the turn it replies to: by `replyTo` when the gateway names it
   * (a reply to a turn we did not record, such as a trip-moment turn, is dropped), otherwise to the latest turn that has no
   * reply yet and was not closed (`closed`). A second message for the same turn is appended, within the same bound.
   *
   * Returns what became of it: `paired`; `unpaired` (this chat has live records and the reply fits none - worth a counted log
   * line, since a reply that stops being paired is the silent way this feature stops working); `none` (nothing recorded for the
   * chat, which is every direct message).
   */
  answered(chatId: string, tripId: string, replyTo: string | undefined, text: string, sentId?: string): "paired" | "unpaired" | "none" {
    const cutoff = this.now() - GROUP_EXCHANGE_TTL_MS;
    const records = (this.chats.get(chatId) ?? []).filter((r) => r.at >= cutoff);
    if (records.length === 0) return "none";
    const target = replyTo
      ? records.find((r) => r.turnId === replyTo)
      : [...records].reverse().find((r) => r.reply === undefined && !r.closed && !r.replyToRequired);
    if (!target || target.tripId !== tripId) return "unpaired";
    const reply = carriedText(text, EXCHANGE_REPLY_CHARS);
    if (reply === null) return "unpaired";
    target.reply = target.reply === undefined ? reply : carriedText(`${target.reply} ${reply}`, EXCHANGE_REPLY_CHARS) ?? target.reply;
    if (sentId && !target.sentIds.includes(sentId) && target.sentIds.length < SENT_IDS_KEPT) target.sentIds.push(sentId);
    return "paired";
  }

  /**
   * The companion answered a turn with nothing a member will read (the silence sentinel, or a reply the leak or moment guard held
   * back): that turn will never have an answer, and a LATER message sent without a `reply_to` (a proactive post, a second chunk)
   * must not be filed as it. Paired the same way as `answered`.
   */
  closed(chatId: string, tripId: string, replyTo: string | undefined): void {
    const records = this.chats.get(chatId);
    if (!records) return;
    const target = replyTo
      ? records.find((r) => r.turnId === replyTo)
      : [...records].reverse().find((r) => r.reply === undefined && !r.closed);
    if (target && target.tripId === tripId && target.reply === undefined) target.closed = true;
  }

  /**
   * The harness sent a system notice (a gateway notice, internal-leak.ts) that names this turn while it is still running. The turn
   * stays open, but from here on only a send that names it by `reply_to` is its answer: a notice shows the turn is slow or noisy,
   * and a later send that names nothing is as likely a proactive post as the answer, which would then be carried to the next
   * member as this one's. The conservative side of that doubt: a real answer that fails to name its turn is not carried (logged as
   * `unpaired`), which costs a line of context, not a wrong one. A notice that names no turn changes nothing (the caller does not
   * call this): it cannot say which turn it belongs to.
   */
  noticed(chatId: string, tripId: string, replyTo: string | undefined): void {
    if (!replyTo) return;
    const target = this.chats.get(chatId)?.find((r) => r.turnId === replyTo);
    if (target && target.tripId === tripId && target.reply === undefined) target.replyToRequired = true;
  }

  /** A streamed reply finishing: the message the companion sent is rewritten, so what is carried is the final text. */
  edited(chatId: string, tripId: string, sentId: string, text: string): void {
    const target = this.chats.get(chatId)?.find((r) => r.sentIds.includes(sentId) && r.tripId === tripId);
    if (!target) return;
    const reply = carriedText(text, EXCHANGE_REPLY_CHARS);
    if (reply !== null) target.reply = reply;
  }

  /**
   * The answered, still fresh exchanges of THIS chat and THIS trip that belong to someone other than `senderId`, oldest first,
   * the newest `GROUP_EXCHANGE_CARRIED` of them. Does not forget them. An exchange whose author is unknown is carried to
   * everyone, and so is every exchange to a sender who is unknown: extra context costs a line, a missing one costs the answer.
   */
  recent(chatId: string, tripId: string, senderId: string | null): CarriedExchange[] {
    const cutoff = this.now() - GROUP_EXCHANGE_TTL_MS;
    return (this.chats.get(chatId) ?? [])
      .filter((r) => r.reply !== undefined && r.tripId === tripId && r.at >= cutoff && !(senderId !== null && r.senderId === senderId))
      .slice(-GROUP_EXCHANGE_CARRIED)
      .map((r) => ({ sender: r.sender, ask: r.ask, reply: r.reply! }));
  }

  /**
   * What the companion said in the message `sentId` of THIS chat and THIS trip, as the relay recorded it on delivery; null when
   * the relay holds no such reply (a notice or intro the relay posted itself, an expired or unknown message). A quote of the
   * companion's message is read from here, never from the quoting client, which on WhatsApp can claim any text.
   */
  replyBySent(chatId: string, tripId: string, sentId: string | undefined): string | null {
    if (!sentId) return null;
    const cutoff = this.now() - GROUP_EXCHANGE_TTL_MS;
    const hit = (this.chats.get(chatId) ?? []).find((r) => r.tripId === tripId && r.at >= cutoff && r.reply !== undefined && r.sentIds.includes(sentId));
    return hit?.reply ?? null;
  }

  /**
   * Who the companion answered last in THIS chat and THIS trip, while fresh: the one member whose next message is the expected
   * answer to a question the companion just asked them. Null when unknown.
   */
  lastAnswered(chatId: string, tripId: string): string | null {
    const cutoff = this.now() - GROUP_EXCHANGE_TTL_MS;
    const last = [...(this.chats.get(chatId) ?? [])].reverse().find((r) => r.tripId === tripId && r.at >= cutoff && r.reply !== undefined);
    return last?.senderId ?? null;
  }

  /** Forget everything held for this chat (the group was bound to another trip). */
  clear(chatId: string): void {
    this.chats.delete(chatId);
  }

  private fresh(chatId: string): Entry[] {
    const cutoff = this.now() - GROUP_EXCHANGE_TTL_MS;
    return (this.chats.get(chatId) ?? []).filter((r) => r.at >= cutoff);
  }
}

/**
 * The block ahead of a turn: one bracketed line per exchange, DISTINCT from the overheard block (that is what the family said
 * among themselves; this is what was asked of the companion and what it answered). Empty when there is nothing to carry.
 */
export function exchangeBlock(exchanges: readonly CarriedExchange[]): string {
  return exchanges
    .map((e) => `[recent exchange in this group: ${e.sender} asked you: "${e.ask}" — you answered: "${e.reply}"]`)
    .join("\n");
}
