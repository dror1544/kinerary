/**
 * What keeps a private conversation's turn out of the room, and the room out of it (docs/specs/sprint-10/x-web-chat-private-conversations.md,
 * "The companion"; S3).
 *
 * The gate keeps its overheard lines per CHAT, and every session of a trip shares one chat id. Left alone, a line said in a private
 * conversation that nobody addressed to the companion would be prefixed onto the next ROOM turn as "overheard in the group", and the room's
 * small talk onto the next private one. So a conversation's lines live under a key of their own: the same store, a different key.
 */
import { GroupContext, type HeldLine, type OverheardMessage } from "../group-context.js";
import { defangLocation, webDisplayName } from "./text.js";

/**
 * A private conversation's session (S3): Hermes keys a group session by `<profile>:telegram:group:<chat_id>:<thread_id>` (`build_session_key`,
 * gateway/session.py; a thread is shared by every sender and gets no per-user suffix), so a thread of its own is a session of its own: not the
 * room's (`room`) and not another conversation's. No ":" in it: the key is joined on ":" and read back by position (run.py).
 */
/** The constant thread that makes every member's message in the room one Hermes session (spike lever 1). */
export const ROOM_THREAD = "room";
export const WEB_PRIVATE_THREAD_PREFIX = "conv-";
export const webThreadFor = (conversationId: number): string => `${WEB_PRIVATE_THREAD_PREFIX}${conversationId}`;
/** The conversation a session thread names, or null for any other thread (the room's, none, anything this relay never made). */
export function conversationOfThread(thread: unknown): number | null {
  if (typeof thread !== "string") return null;
  const m = /^conv-([1-9]\d{0,14})$/.exec(thread);
  return m ? Number(m[1]) : null;
}
/** The key a conversation's overheard lines are held under: the room's chat id with the conversation's own thread after it. */
export const scopeKey = (chatId: string, thread: string): string => `${chatId}#${thread}`;

/**
 * A view of one shared store through which every chat id reads and writes ONE conversation's key. The gate is handed this in place of the
 * store for a private turn, so nothing it holds or takes can be the room's (or another conversation's).
 */
export class ScopedGroupContext extends GroupContext {
  constructor(private readonly base: GroupContext, private readonly thread: string) { super(); }
  override hold(chatId: string, sender: string, text: string, senderId?: string | null): void { this.base.hold(scopeKey(chatId, this.thread), sender, text, senderId); }
  override take(chatId: string): OverheardMessage[] { return this.base.take(scopeKey(chatId, this.thread)); }
  override window(chatId: string, fromMs: number, toMs: number): HeldLine[] { return this.base.window(scopeKey(chatId, this.thread), fromMs, toMs); }
  override clear(chatId: string): void { this.base.clear(scopeKey(chatId, this.thread)); }
}

/**
 * The ONE line that tells the companion whom it is talking to in a private conversation, put on every turn of it (the people by name, as
 * the gate's other lines name the sender). Bracketed and fenced like the gate's own lines; the names went through `webDisplayName` (no
 * bracket, no control character) and the line is built here, never from a member's words. The same words say what the SOUL's rules for the
 * room say less sharply: this is not the group, and nothing said in it is for the group, another conversation, or a message it starts later.
 */
export function privateLine(names: readonly string[]): string {
  const clean = names.map((n) => defangLocation(webDisplayName(n) ?? "someone"));
  const who = clean.length === 1 ? `only ${clean[0]} and you` : `${clean.slice(0, -1).join(", ")} and ${clean[clean.length - 1]}, and you`;
  return `[private conversation: ${who} are in it. It is not the trip's group chat. Answer here only; do not repeat anything said here in the group, in another conversation, or in a message you send or schedule later]`;
}
