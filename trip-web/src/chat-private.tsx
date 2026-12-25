// Private conversations in the trip chat, the browser's half (docs/specs/sprint-10/x-web-chat-private-conversations.md, slice S2; D-1, D-2, D-3,
// D-7, AC-1, AC-14, AC-16, AC-21). The site decides who may read what (server/trip-chat.js, S1); this file only asks it and draws what it served.
//
// What lives here: the switch (`web_chat_private`, off unless the literal true), the words, the people sheet, the line above the composer that
// says who the next message is for, and the mark a private message carries in the thread. What does not: the audience of a message. The browser
// never infers one. An audience is a conversation object the site gave (POST /conversations, GET /conversations, or a served row's own
// `conversation_id`), and a send names exactly its id.
//
// Hebrew is singular and gender-neutral (infinitives and impersonal forms, no slash forms, nothing addressed to "you" as a pronoun); native review pending.
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Check, Lock, Sparkles, X } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { ApiError, getConfig } from "./api";
import { getConversations, openConversation, type ChatConversation, type ChatParty, type ChatRow } from "./chat-api";
import { featureOn } from "./features";

type Lang = "he" | "en";
const copy = (lang: Lang, en: string, he: string) => (lang === "he" ? he : en);

export const CHAT_PRIVATE_SWITCH = "web_chat_private";
/** The id of the audience line: the message box points at it, so a screen reader reads who the next message is for. */
export const AUDIENCE_ID = "chat-audience-text";

/** The trip's `web_chat_private` switch. Only the literal `true` is on; unknown or unreadable is off (no button, no call, no private row drawn). */
export function useChatPrivateSwitch(): boolean {
  const config = useQuery({ queryKey: ["config"], queryFn: getConfig });
  return featureOn(config.data, CHAT_PRIVATE_SWITCH);
}

/** Who the next message is for, as the site gave it. Never built by the page. */
export type Audience = Pick<ChatConversation, "id" | "parties" | "with_bot">;

/** The audience a served private row stands for (D-7: a reply to it is for the same people), or null when the site did not resolve it. */
export function audienceOfRow(row: ChatRow): Audience | null {
  const mark = row.private;
  if (!mark || mark.conversationId === null) return null;
  return { id: mark.conversationId, parties: mark.parties, with_bot: mark.withBot };
}

/** What the page needs to name people: the trip's participants by username. */
export type Person = { username: string; name?: string; name_en?: string };

const pick = (lang: Lang, he: string | null | undefined, en: string | null | undefined, fallback: string) => (lang === "he" ? he || en || fallback : en || he || fallback);

/** A person's name in the page's language: the trip's own roster first, the name the site served for the conversation after it. */
export function partyName(party: ChatParty, people: Map<string, Person>, lang: Lang): string {
  const known = people.get(party.username);
  return known ? pick(lang, known.name, known.name_en, party.username) : pick(lang, party.name, party.name_en, party.username);
}

/** Who is in a conversation besides the member, by name: the people first, the companion last. */
export function namesIn(conversation: Pick<Audience, "parties" | "with_bot">, opts: { me?: string; lang: Lang; people: Map<string, Person>; botLabel: string }): string[] {
  const names = conversation.parties.filter((party) => party.username !== opts.me).map((party) => partyName(party, opts.people, opts.lang));
  return conversation.with_bot ? [...names, opts.botLabel] : names;
}

// ── The words ──
const list = (names: string[]) => names.join(", ");
export const peopleButtonLabel = (lang: Lang) => copy(lang, "People in this chat: choose who to write to", "האנשים בצ'אט: בחירת הנמענים");
export const sheetTitle = (lang: Lang) => copy(lang, "Who is this for?", "למי לשלוח?");
const sheetIntro = (lang: Lang) => copy(lang,
  "Untick people to write privately to the ones left. Everyone ticked means the whole trip.",
  "להסיר סימון ממי שלא אמור לקרוא. ההודעות יגיעו רק למי שנשאר מסומן. כולם מסומנים: כל הטיול.");
// D-2, in words: organizers know a conversation exists and who is in it, and read none of it. And, since S4a (the owner's 2026-12-23 change to D-6):
// files and photos sent here stay in the conversation, and a photo reaches the trip album only when its sender chooses to share it.
const sheetNotice = (lang: Lang) => copy(lang,
  "Only the people ticked, and you, will read these messages and see the files and photos in them. Organizers can see that a private conversation exists and who is in it, but not what it says. A photo reaches the trip album only if the person who sent it shares it.",
  "ההודעות, הקבצים והתמונות בשיחה גלויים רק למסומנים ולך. מארגנים רואים שקיימת שיחה פרטית ומי נמצא בה, אבל לא את תוכנה. תמונה מגיעה לאלבום הטיול רק אם בוחרים לשתף אותה.");
const botRole = (lang: Lang) => copy(lang, "The trip companion", "בוט הטיול");
const writeTo = (lang: Lang, names: string[], everyone: boolean) => (everyone
  ? copy(lang, "Write to everyone", "כתיבה לכולם")
  : names.length ? copy(lang, `Write to ${list(names)}`, `כתיבה אל ${list(names)}`) : copy(lang, "Choose who to write to", "בחירת נמענים"));
const cancelWords = (lang: Lang) => copy(lang, "Cancel", "ביטול");
const closeWords = (lang: Lang) => copy(lang, "Close", "סגירה");
const yoursHeading = (lang: Lang) => copy(lang, "Private conversations", "שיחות פרטיות");
const tickedLabel = (lang: Lang, name: string) => copy(lang, `${name}: include in this conversation`, `${name}: לכלול בשיחה`);
export const audienceTo = (lang: Lang, names: string[]) => copy(lang, `To: ${list(names)}`, `אל: ${list(names)}`);
export const backToEveryone = (lang: Lang) => copy(lang, "Back to everyone", "חזרה לכולם");
export const privateInputHint = (lang: Lang) => copy(lang, "Private message…", "הודעה פרטית…");
/** S4a: a file sent in a private conversation is read by its people; the companion does not receive it yet (S4b), and the sender is told rather than left to wonder. */
export const filesNotForBotNote = (lang: Lang, bot: string) => copy(lang,
  `${bot} can't open files in a private conversation yet. The people in it can.`,
  `קבצים בשיחה פרטית עדיין לא מגיעים אל ${bot}. האנשים שבשיחה כן רואים אותם.`);
export const privateRefusedLabel = (lang: Lang) => copy(lang, "Not sent: this private conversation is not available", "לא נשלחה: השיחה הפרטית אינה זמינה");
export const announcePrivate = (lang: Lang, names: string[]) => copy(lang, `Writing privately to ${list(names)}`, `כתיבה פרטית אל ${list(names)}`);
export const announceEveryone = (lang: Lang) => copy(lang, "Writing to everyone", "כתיבה לכולם");
export const privateGoneNote = (lang: Lang) => copy(lang, "Private conversations are no longer available. The next message goes to everyone.", "שיחות פרטיות כבר אינן זמינות. ההודעה הבאה תישלח לכולם.");
/** Owner, 2026-12-24: in a private conversation the room's messages are seen; replying to one needs a switch back to everyone first. */
export const replyNeedsEveryone = (lang: Lang) => copy(lang, "To reply to a message for everyone, tap “Back to everyone” first", "כדי להגיב להודעה לכולם, יש ללחוץ קודם על ”חזרה לכולם”");
const markWords = (lang: Lang, names: string[]) => (names.length
  ? copy(lang, `Only you, ${list(names)}`, `פרטית: ${list(names)}`)
  : copy(lang, "Private", "פרטית"));
const openFailed = (lang: Lang, error: unknown) => {
  if (error instanceof ApiError && error.status === 400) return copy(lang, "A private message can't go to one of these people. Please choose again.", "אי אפשר לכתוב בפרטי לאחד מהאנשים האלה. לבחור שוב.");
  if (error instanceof ApiError && (error.status === 403 || error.status === 404 || error.status === 409)) return copy(lang, "Private conversations are not available now.", "שיחות פרטיות אינן זמינות כרגע.");
  return copy(lang, "Could not open the conversation. Please try again.", "פתיחת השיחה נכשלה. לנסות שוב.");
};

/** Names in a line: each name is its own bidi island, so a Hebrew name in an English line (and the reverse) keeps its place. */
function Names({ names }: { names: string[] }) {
  return <>{names.map((name, index) => <span key={`${index}-${name}`}>{index ? ", " : ""}<bdi>{name}</bdi></span>)}</>;
}

/** The mark on a private message in the thread (AC-16): a lock and who it is for. `names` empty: the site did not resolve the conversation. */
export function PrivateMark({ lang, names }: { lang: Lang; names: string[] }) {
  return (
    <small className="chat-from chat-private-mark">
      <Lock size={12} aria-hidden="true" />
      <span>
        {names.length ? (lang === "he" ? <>פרטית: <Names names={names} /></> : <>Only you, <Names names={names} /></>) : markWords(lang, [])}
      </span>
    </small>
  );
}

/** The line above the composer while the next message is private: the lock, who it is for, and one tap back to everyone. */
export function AudienceBar({ lang, names, onEveryone }: { lang: Lang; names: string[]; onEveryone: () => void }) {
  return (
    <div className="chat-audience" role="group" aria-label={announcePrivate(lang, names)}>
      <Lock size={14} aria-hidden="true" />
      <span className="chat-audience-text" id={AUDIENCE_ID}>
        {lang === "he" ? <>אל: <Names names={names} /></> : <>To: <Names names={names} /></>}
      </span>
      <button type="button" className="chat-audience-back" onClick={onEveryone}>{backToEveryone(lang)}</button>
    </div>
  );
}

function initials(name: string) {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const letters = words.length > 1 ? [words[0]![0], words[1]![0]] : [...(words[0] ?? "?")].slice(0, 2);
  return letters.join("").toUpperCase();
}

function lastUsed(value: string, lang: Lang): string {
  const date = new Date(value);
  if (!value || Number.isNaN(date.getTime())) return "";
  return date.toLocaleString(lang === "he" ? "he-IL" : "en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

const FOCUSABLE = "button:not([disabled]), input:not([disabled]), [href], [tabindex]:not([tabindex='-1'])";

/**
 * The people sheet. The bot and every participant, each with a real checkbox; all ticked at first ("Everyone" is the room), or as the current
 * private audience when one is set. Confirming opens or finds the conversation (the site's POST, the object it answers is the audience), or
 * sets everyone. Below, the member's own conversations, most recent first; choosing one sets the audience to the object the site listed.
 * It is a dialog inside the chat's own panel (the page's touch lock lets a touch through only inside it), keeps Tab inside, and the chat
 * closes it on Escape and gives focus back to the people button.
 */
export function PeopleSheet({ lang, me, participants, botLabel, current, onChoose, onClose }: {
  lang: Lang;
  me?: string;
  participants: Person[];
  botLabel: string;
  current: Audience | null;
  /** null: everyone (the room). */
  onChoose: (audience: Audience | null) => void;
  onClose: () => void;
}) {
  const others = useMemo(() => participants.filter((person) => person.username !== me), [participants, me]);
  const people = useMemo(() => new Map(participants.map((person) => [person.username, person])), [participants]);
  const [ticked, setTicked] = useState<Set<string>>(() => (current ? new Set(current.parties.map((party) => party.username)) : new Set(others.map((person) => person.username))));
  const [botTicked, setBotTicked] = useState(() => (current ? current.with_bot : true));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const root = useRef<HTMLDivElement>(null);
  const titleId = "chat-sheet-title";
  const noticeId = "chat-sheet-notice";

  useEffect(() => { root.current?.querySelector<HTMLElement>("input[type='checkbox']")?.focus({ preventScroll: true }); }, []);

  const conversations = useQuery({ queryKey: ["chat", "conversations"], queryFn: getConversations, refetchOnMount: "always", retry: false });

  const name = (person: Person) => pick(lang, person.name, person.name_en, person.username);
  const everyoneTicked = botTicked && others.every((person) => ticked.has(person.username));
  const chosen = others.filter((person) => ticked.has(person.username));
  const chosenNames = [...chosen.map(name), ...(botTicked ? [botLabel] : [])];
  const nobody = chosen.length === 0 && !botTicked;

  const flip = (username: string) => setTicked((now) => { const next = new Set(now); if (next.has(username)) next.delete(username); else next.add(username); return next; });

  const confirm = async () => {
    if (nobody || busy) return;
    setError("");
    if (everyoneTicked) { onChoose(null); return; }
    setBusy(true);
    try {
      // The others only (the site always adds the caller); the answer is the conversation, and its id is what every send names.
      const conversation = await openConversation(chosen.map((person) => person.username), botTicked);
      onChoose({ id: conversation.id, parties: conversation.parties, with_bot: conversation.with_bot });
    } catch (failure) {
      setError(openFailed(lang, failure));
      setBusy(false);
    }
  };

  // Tab stays inside the sheet: the chat behind it is not reachable while it is open.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Tab") return;
    const items = [...(root.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])];
    if (!items.length) return;
    const first = items[0]!;
    const last = items[items.length - 1]!;
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  };

  return (
    <div className="chat-sheet-scrim" onClick={onClose}>
      <div ref={root} className="chat-sheet" role="dialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={noticeId}
        onClick={(event) => event.stopPropagation()} onKeyDown={onKeyDown}>
        <div className="chat-sheet-head">
          <h2 id={titleId}>{sheetTitle(lang)}</h2>
          <button type="button" className="chat-sheet-x" aria-label={closeWords(lang)} onClick={onClose}><X size={18} aria-hidden="true" /></button>
        </div>
        <p className="chat-sheet-intro">{sheetIntro(lang)}</p>
        <ul className="chat-sheet-people">
          <li>
            <label>
              <span className="chat-av seat-bot" aria-hidden="true"><Sparkles size={15} aria-hidden="true" /></span>
              <span className="chat-sheet-who"><b>{botLabel}</b><small>{botRole(lang)}</small></span>
              <input type="checkbox" checked={botTicked} aria-label={tickedLabel(lang, botLabel)} onChange={() => setBotTicked(!botTicked)} />
            </label>
          </li>
          {others.map((person, index) => (
            <li key={person.username}>
              <label>
                <span className={`chat-av ${(["", "c2", "c3"] as const)[index % 3]}`} aria-hidden="true">{initials(name(person))}</span>
                <span className="chat-sheet-who"><b>{name(person)}</b></span>
                <input type="checkbox" checked={ticked.has(person.username)} aria-label={tickedLabel(lang, name(person))} onChange={() => flip(person.username)} />
              </label>
            </li>
          ))}
        </ul>
        <p className="chat-sheet-notice" id={noticeId}><Lock size={12} aria-hidden="true" /><span>{sheetNotice(lang)}</span></p>
        {error ? <p className="chat-notice" role="alert">{error}</p> : null}
        <div className="chat-sheet-actions">
          <button type="button" className="chat-sheet-cancel" onClick={onClose}>{cancelWords(lang)}</button>
          <button type="button" className="chat-sheet-go" disabled={nobody || busy} onClick={() => void confirm()}>
            {everyoneTicked ? <Check size={15} aria-hidden="true" /> : <Lock size={14} aria-hidden="true" />}
            <span>{writeTo(lang, chosenNames, everyoneTicked)}</span>
          </button>
        </div>
        {conversations.data?.length ? (
          <section className="chat-sheet-yours" aria-label={yoursHeading(lang)}>
            <h3>{yoursHeading(lang)}</h3>
            <ul>
              {conversations.data.map((conversation) => {
                const names = namesIn(conversation, { me, lang, people, botLabel });
                const at = lastUsed(conversation.last_used_at, lang);
                return (
                  <li key={conversation.id}>
                    <button type="button" className={conversation.id === current?.id ? "is-current" : undefined} aria-current={conversation.id === current?.id ? "true" : undefined}
                      onClick={() => onChoose({ id: conversation.id, parties: conversation.parties, with_bot: conversation.with_bot })}>
                      <Lock size={13} aria-hidden="true" />
                      <span className="chat-sheet-names"><Names names={names.length ? names : [botLabel]} /></span>
                      {at ? <small>{at}</small> : null}
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>
        ) : null}
      </div>
    </div>
  );
}
