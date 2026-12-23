// Reply to a message in the trip chat (docs/specs/sprint-10/x-web-chat-private-conversations.md, slice S0, owner decision D-7):
// a swipe on a phone or a reply button (hover, focus, keyboard) starts a reply; the composer shows a quote bar with a cancel; the sent
// message shows a short quote of the original above its own text, and activating the quote jumps to the original.
//
// What lives here: the switch (`web_chat_reply`, off unless the literal true), the words, and four small views. What does not: whether a
// reply may be sent (the site decides, and a refusal is its own state in chat-room.ts), and where the quote comes from (the site builds it
// from the original at read time, for the viewer: chat-api.ts `readQuote`). A quote is text from other people and is only ever drawn as text.
//
// Swipe is an enhancement and never the only way: the reply button is a real <button>, in the page for keyboard and screen readers on every
// device (it is only invisible until hover or focus), and a touch swipe does the same thing. The swipe follows the reading direction: to
// the right in English, to the left in Hebrew. Reduced motion: the message follows the finger (that is the hand's own movement) but
// nothing animates back or in.
import { useRef, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { CornerUpLeft, X } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { getConfig } from "./api";
import type { ChatQuote, ChatRow } from "./chat-api";
import { featureOn } from "./features";

type Lang = "he" | "en";
const copy = (lang: Lang, en: string, he: string) => (lang === "he" ? he : en);

export const CHAT_REPLY_SWITCH = "web_chat_reply";
/** The id of the bar's text: the message box points at it while a reply is being written, so a screen reader reads who is being answered. */
export const REPLY_TEXT_ID = "chat-reply-text";

/** The trip's `web_chat_reply` switch. Only the literal `true` is on; unknown or unreadable is off (nothing is drawn, nothing is sent). */
export function useChatReplySwitch(): boolean {
  const config = useQuery({ queryKey: ["config"], queryFn: getConfig });
  return featureOn(config.data, CHAT_REPLY_SWITCH);
}

/**
 * A message that may be replied to: the room's rows, and a private row the site resolved to a conversation (S2: the reply is for that conversation).
 * One that is not for everyone (an organizers-only row) is not: the site refuses it.
 */
export const canReplyTo = (row: ChatRow) => (row.private ? row.private.conversationId !== null : !row.audience || row.audience === "all");

/** What the composer holds while a reply is being written: the original, as the quote will show it. */
export type ReplyTarget = Extract<ChatQuote, { seq: number }> & { name: string };

export function targetOf(row: ChatRow, name: string): ReplyTarget {
  const line = row.text.split(/\r?\n/).find((part) => part.trim()) ?? "";
  return { seq: row.seq, author_kind: row.author_kind, author: row.author, text: line.trim().slice(0, 200), attached: row.attachments.length > 0, name };
}

// ── The words. Hebrew is singular and gender-neutral (a noun phrase, no verb addressed to a person); native review pending. ──
export const replyLabel = (lang: Lang, name: string) => name
  ? copy(lang, `Reply to ${name}`, `תגובה להודעה של ${name}`)
  : copy(lang, "Reply to this message", "תגובה להודעה");
export const cancelReplyLabel = (lang: Lang) => copy(lang, "Cancel reply", "ביטול התגובה");
export const goToLabel = (lang: Lang, name: string, line: string) => (name
  ? copy(lang, `Go to the message from ${name}: ${line}`, `מעבר להודעה של ${name}: ${line}`)
  : copy(lang, `Go to the message: ${line}`, `מעבר להודעה: ${line}`));
export const unavailableLabel = (lang: Lang) => copy(lang, "Message not available", "ההודעה אינה זמינה");
export const attachedLabel = (lang: Lang) => copy(lang, "Photo or file", "תמונה או קובץ");
export const notFoundLabel = (lang: Lang) => copy(lang, "The original message could not be found.", "ההודעה המקורית לא נמצאה.");
export const refusedLabel = (lang: Lang) => copy(lang, "Not sent: the message it replies to is not available", "לא נשלחה: ההודעה שהיא מגיבה לה אינה זמינה");
export const sendWithoutLabel = (lang: Lang) => copy(lang, "Send without the quote", "שליחה בלי ציטוט");

const lineOf = (lang: Lang, quote: { text: string; attached: boolean }) => quote.text || (quote.attached ? attachedLabel(lang) : "");

/** The short quote above a reply's own text. The original is one tap away; a quote that is not available is a plain note, not a button. */
export function QuoteView({ quote, name, lang, onJump }: { quote: ChatQuote; name: string; lang: Lang; onJump?: (seq: number) => void }) {
  if (quote.unavailable) {
    return <div className="chat-quote is-unavailable"><span className="chat-quote-line">{unavailableLabel(lang)}</span></div>;
  }
  const line = lineOf(lang, quote);
  return (
    <button type="button" className="chat-quote" aria-label={goToLabel(lang, name, line)} onClick={() => onJump?.(quote.seq)}>
      {name ? <small className="chat-quote-name">{name}</small> : null}
      <span className="chat-quote-line" dir="auto">{line}</span>
    </button>
  );
}

/** The bar above the composer while a reply is being written: who, the quoted line, and a cancel. */
export function ReplyBar({ target, lang, onCancel }: { target: ReplyTarget; lang: Lang; onCancel: () => void }) {
  const line = lineOf(lang, target);
  return (
    <div className="chat-replybar" role="group" aria-label={replyLabel(lang, target.name)}>
      <CornerUpLeft size={16} aria-hidden="true" className="chat-replybar-icon" />
      <div className="chat-replybar-text" id={REPLY_TEXT_ID}>
        <small>{replyLabel(lang, target.name)}</small>
        <span dir="auto">{line}</span>
      </div>
      <button type="button" className="chat-replybar-x" aria-label={cancelReplyLabel(lang)} onClick={onCancel}><X size={16} aria-hidden="true" /></button>
    </div>
  );
}

/** The message's reply button: in the page for every device, drawn on hover and on focus. `type="button"`: the composer is a form, and so is nothing here. */
export function ReplyButton({ lang, name, onClick }: { lang: Lang; name: string; onClick: () => void }) {
  return (
    <button type="button" className="chat-reply-btn" aria-label={replyLabel(lang, name)} onClick={onClick}>
      <CornerUpLeft size={15} aria-hidden="true" />
    </button>
  );
}

const SWIPE_LOCK = 10; // px of movement before the direction is decided
const SWIPE_DONE = 56; // px the message must travel to count as a reply
const SWIPE_MAX = 76; // px it can be pulled at most (the finger goes on, the message stops)

type Gesture = { id: number; x: number; y: number; axis: "x" | "y" | null; pulled: number };

/**
 * Something under the finger that has a horizontal gesture of its own: a text field (selecting text), anything marked `data-no-swipe` (the
 * map, which pans sideways) and a strip that scrolls sideways. Links and buttons are NOT in this list: a picture is a button and most of a
 * photo message is that picture, so a swipe must be able to start there; the click that ends a swipe is swallowed instead (`SwipeRow`).
 */
function ownsHorizontal(target: EventTarget | null, stop: Element | null): boolean {
  for (let el = target instanceof Element ? target : null; el && el !== stop; el = el.parentElement) {
    if (el.matches("input, textarea, select, [data-no-swipe]")) return true;
    const style = window.getComputedStyle(el);
    if ((style.overflowX === "auto" || style.overflowX === "scroll") && el.scrollWidth > el.clientWidth) return true;
  }
  return false;
}

/**
 * A message row that can be swiped to reply: a touch only (a mouse has the button), in the reading direction. The row follows the finger up
 * to SWIPE_MAX and a pull past SWIPE_DONE, let go, starts the reply. A mostly vertical movement is the thread's scroll and is left alone; a press that began on a picture, a link or a button still starts a swipe, and its click is swallowed;
 * `touch-action: pan-y` (styles.css) is what keeps the browser from taking the sideways part away.
 */
export function SwipeRow({ enabled, rtl, onReply, children }: { enabled: boolean; rtl: boolean; onReply: () => void; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const gesture = useRef<Gesture | null>(null);
  const sign = rtl ? -1 : 1; // toward the end of a line: right in English, left in Hebrew

  const show = (pulled: number) => {
    const el = box.current;
    if (!el) return;
    el.style.setProperty("--swipe", String(Math.min(1, pulled / SWIPE_DONE)));
    el.classList.toggle("is-swiping", pulled > 0);
    el.classList.toggle("is-armed", pulled >= SWIPE_DONE);
    const row = el.firstElementChild as HTMLElement | null;
    if (row) row.style.transform = pulled > 0 ? `translateX(${sign * pulled}px)` : "";
  };
  const end = () => { gesture.current = null; show(0); };

  const onDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!enabled || event.pointerType !== "touch" || !event.isPrimary || gesture.current) return;
    if (ownsHorizontal(event.target, box.current)) return;
    gesture.current = { id: event.pointerId, x: event.clientX, y: event.clientY, axis: null, pulled: 0 };
  };
  const onMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const g = gesture.current;
    if (!g || g.id !== event.pointerId) return;
    const dx = (event.clientX - g.x) * sign; // positive: toward the reading direction
    const dy = event.clientY - g.y;
    if (g.axis === null) {
      if (Math.abs(event.clientX - g.x) < SWIPE_LOCK && Math.abs(dy) < SWIPE_LOCK) return;
      // Decided once: sideways in the reading direction and more sideways than up or down, or it is not ours.
      g.axis = dx > 0 && Math.abs(dx) > Math.abs(dy) * 1.5 ? "x" : "y";
      if (g.axis === "x") event.currentTarget.setPointerCapture?.(event.pointerId);
    }
    if (g.axis !== "x") return;
    g.pulled = Math.max(0, Math.min(SWIPE_MAX, dx));
    show(g.pulled);
  };
  const onUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const g = gesture.current;
    if (!g || g.id !== event.pointerId) return;
    const done = g.axis === "x" && g.pulled >= SWIPE_DONE;
    // A drag that began on a picture, a link or a button must not also press it: the click this lift would make is swallowed, once.
    if (g.axis === "x") {
      // Only a click on THIS row is held back, and only the first: a tap elsewhere a moment later is a tap.
      const swallow = (click: Event) => {
        if (!(click.target instanceof Node) || !box.current?.contains(click.target)) return;
        window.removeEventListener("click", swallow, { capture: true });
        click.stopPropagation();
        click.preventDefault();
      };
      window.addEventListener("click", swallow, { capture: true });
      window.setTimeout(() => window.removeEventListener("click", swallow, { capture: true }), 400);
    }
    end();
    if (done) onReply();
  };
  const onCancel = (event: ReactPointerEvent<HTMLDivElement>) => { if (gesture.current?.id === event.pointerId) end(); };

  // Not replyable (the switch is off, or the row is for organizers only): the row is exactly what it was, with no wrapper and no touch rule.
  if (!enabled) return <>{children}</>;
  return (
    <div ref={box} className="chat-swipe is-replyable"
      onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onCancel}>
      {children}
      <span className="chat-swipe-hint" aria-hidden="true"><CornerUpLeft size={16} /></span>
    </div>
  );
}
