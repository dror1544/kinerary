/**
 * "Start a fresh conversation" - `/new`, and the plain words for it - for a chat
 * bound to a trip (owner's request, 2026-11-28).
 *
 * WHY THE RELAY FORWARDS THIS ONE. Every other slash command is the router's to
 * answer or refuse (dispatch.ts, "A command is answered HERE"), because the rest
 * of Hermes's command surface is the controls of the runtime. `/new` is the
 * exception: it is the only way a family can make the companion drop the
 * conversation it has been carrying (the 04:00 UTC plugin resets lazily and
 * silently; #710). Hermes's own handler does the reset, so the relay's job is to
 * deliver the command, never to imitate it.
 *
 * WHAT GOES ON THE WIRE. Exactly `/new` (SESSION_RESET_WIRE_TEXT) and nothing
 * else: no argument (Hermes would take it as a session title), no `@bot`
 * suffix, `/reset` and the plain phrases all collapse to it. The gate adds none
 * of its marks to it - a mark in front would leave Hermes a sentence that merely
 * mentions "/new", and the model would answer it instead of the gateway acting.
 *
 * WHOSE SESSION. In a group Hermes keys a session by chat AND sender
 * (`build_session_key`, `group_sessions_per_user` defaults to true), so the
 * sender resets only their own conversation with the assistant. A forum topic is
 * keyed by thread and shared (`thread_sessions_per_user` defaults to false), so
 * there it resets the topic for everyone in it.
 *
 * "WORDS" ARE A CLOSED LIST, like open-trip.ts: after the assistant's name(s) and
 * the bot's @mention are removed, what is left must BE one of a few whole
 * phrases, and callers also require the message to be addressed to the assistant
 * (a DM is). A sentence that merely contains "start over" is not a match. A
 * bare "from the beginning" is deliberately NOT on the list: in a trip chat it is
 * an ordinary request ("go through the plan from the beginning"), and a reset is
 * not undoable.
 */
import { mentionsName, mentionsUsername } from "./addressing.js";

/** The one text this feature ever sends to the gateway. */
export const SESSION_RESET_WIRE_TEXT = "/new";

const COMMAND_PATTERN = /^\/(new|reset)(?:@([A-Za-z0-9_]{1,32}))?(?:\s[\s\S]*)?$/i;

/** What a message is, when it is a request to start fresh. */
export interface StartFreshRequest {
  /** The slash command (or its `/reset` alias), or one of the plain phrases. */
  via: "command" | "words";
  /**
   * True when the message was addressed to the assistant by what it SAYS: a name or an @mention was in it. A bare
   * command is not (Telegram shows a command's addressee in its menu, not in the text).
   */
  namedAssistant: boolean;
}

export interface StartFreshContext {
  assistantNames: readonly string[];
  /** The bot's own @username, with or without the @. */
  botUsername?: string;
}

/**
 * `/new` or `/reset`, possibly with an `@bot` suffix and an argument. `null` when it is neither, or when it is addressed
 * to ANOTHER bot (`/new@OtherBot`): another bot's command is not ours to act on, least of all a destructive one. A suffix
 * is accepted only when it is this bot's own.
 */
function commandOf(text: string, botUsername: string | undefined): boolean {
  const match = COMMAND_PATTERN.exec(text.trim());
  if (!match) return false;
  const suffix = match[2];
  if (suffix === undefined) return true;
  const own = (botUsername ?? "").trim().replace(/^@/, "").toLowerCase();
  return own !== "" && suffix.toLowerCase() === own;
}

function wordsOf(text: string): string[] {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim().split(" ").filter(Boolean);
}

/** Politeness and glue that may surround a request without changing it. */
const FILLER = new Set([
  "please", "pls", "plz", "can", "you", "could", "would", "lets", "let", "s", "us", "we", "i", "want", "to", "now", "again",
  "hey", "hi", "hello", "a", "an", "the", "this", "that", "our", "my", "it",
  "בבקשה", "אפשר", "הי", "היי", "שלום", "נא", "את", "הזאת", "הזו", "הזה", "שלנו", "עכשיו", "שוב", "אנא",
]);

const OBJECTS_EN = ["conversation", "chat"];
const OBJECTS_HE = ["שיחה", "השיחה", "מהשיחה"];

/** Every whole phrase that asks to start fresh, as the word sequences left after filler is removed. */
const PHRASES: ReadonlySet<string> = (() => {
  const phrases = new Set<string>();
  const add = (...words: string[]) => phrases.add(words.join(" "));

  // English.
  add("start", "fresh");
  add("start", "over");
  add("fresh", "start");
  add("start", "from", "scratch");
  for (const kind of ["new", "fresh"]) {
    for (const object of OBJECTS_EN) {
      add(kind, object);
      for (const verb of ["start", "begin", "open"]) add(verb, kind, object);
    }
  }
  for (const verb of ["forget", "reset", "clear", "restart", "end"]) {
    for (const object of OBJECTS_EN) add(verb, object);
  }

  // Hebrew. "A new conversation" and the verbs that open one, then the verbs that drop one.
  add("שיחה", "חדשה");
  add("התחלה", "חדשה");
  for (const verb of ["להתחיל", "נתחיל", "תתחיל", "תתחילי", "תתחילו", "התחל", "התחילי", "התחילו", "לפתוח", "נפתח", "תפתח", "תפתחי"]) {
    add(verb, "שיחה", "חדשה");
  }
  for (const verb of [
    "תשכח", "תשכחי", "תשכחו", "שכח", "שכחי", "לשכוח",
    "תנקה", "תנקי", "תנקו", "נקה", "נקי", "לנקות",
    "תאפס", "תאפסי", "תאפסו", "אפס", "אפסי", "לאפס",
  ]) {
    for (const object of OBJECTS_HE) add(verb, object);
  }
  return phrases;
})();

/** Words that can appear in a phrase above and in hardly any other message: the cheap pre-check. */
const TRIGGERS = new Set<string>([
  "new", "reset", "fresh", "over", "scratch", "conversation", "chat",
  "שיחה", "השיחה", "מהשיחה", "חדשה",
]);

/**
 * Cheap, pure pre-check: could this message be a request to start fresh at all? Lets the dispatcher skip the route lookup
 * for every ordinary sentence.
 */
export function couldAskToStartFresh(text: string): boolean {
  const words = wordsOf(text);
  if (words.length === 0 || words.length > 12) return false;
  return words.some((w) => TRIGGERS.has(w));
}

function removeNamesAndMention(text: string, context: StartFreshContext): { rest: string; named: boolean } {
  let rest = text;
  let named = false;
  if (mentionsUsername(rest, context.botUsername)) {
    const handle = (context.botUsername ?? "").replace(/^@/, "");
    rest = rest.replace(new RegExp(`@${handle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9_])`, "gi"), " ");
    named = true;
  }
  for (const name of context.assistantNames) {
    const trimmed = name.trim();
    if (!trimmed || !mentionsName(rest, trimmed)) continue;
    const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    rest = rest.replace(new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, "giu"), " ");
    named = true;
  }
  return { rest, named };
}

/**
 * Is this message a request to start a fresh conversation? A request, not yet a permission: the caller still decides
 * whether the message was addressed to the assistant (a DM always is; in a group a name, an @mention or a reply to the
 * assistant makes it so) and whether the chat is bound to a trip.
 *
 * `/new` and `/reset` are recognised with or without a name in front of them (a WhatsApp mention is rewritten to the
 * assistant's name), and refused when addressed to another bot. The plain phrases must be the WHOLE message.
 */
export function asksToStartFresh(text: string, context: StartFreshContext): StartFreshRequest | null {
  const trimmed = text.trim();
  // Another bot's command is nothing of ours, however it is spelled.
  const commandHead = COMMAND_PATTERN.exec(trimmed);
  if (commandHead) {
    return commandOf(trimmed, context.botUsername) ? { via: "command", namedAssistant: false } : null;
  }
  const { rest, named } = removeNamesAndMention(trimmed, context);
  // After a name the command must stand alone: "Rio /new and also the weather" is a sentence, not a command.
  if (named && /^\S+$/.test(rest.trim()) && commandOf(rest, context.botUsername)) return { via: "command", namedAssistant: true };
  const words = wordsOf(rest).filter((w) => !FILLER.has(w));
  if (words.length === 0 || words.length > 4) return null;
  return PHRASES.has(words.join(" ")) ? { via: "words", namedAssistant: named } : null;
}
