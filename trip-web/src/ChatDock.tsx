// The trip's group chat in the site: one button on every page and the dock it opens
// (docs/specs/sprint-9/x-web-group-chat.md, slice S3 — D1 look, D3 addressing, D6 the button, AC-6/8/11/12/13).
//
// Mounted by App only for a signed-in member of a trip whose `web_chat` switch is on; it renders nothing until the room has
// loaded, and nothing at all when the server says the switch is off (409 feature_off), so a failure is a missing button,
// never a half-built one. A message's text is drawn as text and never as markup (only an http(s) address becomes a link, chat-text.tsx); the companion's `blocks` (cards, actions: chat-blocks.tsx, S8) are drawn from the
// viewer's own data, and a card that opens a place folds the dock to a small bar on a phone.
//
// The button never hides the page (D6): the page reserves room under its last content for it (styles.css, `.has-chat`),
// it shrinks and fades while the page scrolls and returns 600 ms after, and the new-message card goes away on scroll.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { ArrowDown, ArrowUp, Lock, MessageCircle, Sparkles, X } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { getMe } from "./api";
import type { BotBehavior, ChatRow } from "./chat-api";
import { useBotBehavior } from "./chat-behavior";
import { AttachButton, ComposerFiles, MessageFiles, PendingFiles, hasMedia, isInlineImage, useComposerFiles, useQueueVersion } from "./chat-attachments";
import { ChatBlocks, PlacedBlocks } from "./chat-blocks";
import { ChatMapBubble, useChatMapSwitch } from "./chat-map";
import { placeBlocks } from "./chat-actions";
import { outboxTrip } from "./chat-outbox-store";
import { ChatText } from "./chat-text";
import { LocationSwitch, useLocationSwitch } from "./chat-location-switch";
import ChatOrganizerStrip from "./ChatOrganizerStrip";
import type { DeepLink } from "./deep-link";
import { useChatRoom, type Outgoing } from "./chat-room";
import { useWorking } from "./chat-working";
import { MAX_TEXT, useDictation, useVoiceLang } from "./voice";
import { MicButton, voiceStatus } from "./voice-controls";
import { SettingsButton, SettingsPanel } from "./chat-settings";
import { askLabel, botWho, enName, heBot, heName, heTo, type BotWho } from "./chat-bot-copy";
import {
  AUDIENCE_ID, AudienceBar, PeopleSheet, PrivateMark, announceEveryone, announcePrivate, audienceOfRow, filesLockedNote, namesIn, peopleButtonLabel, privateInputHint, privateRefusedLabel,
  privateGoneNote, removeFilesNote, replyNeedsEveryone, useChatPrivateSwitch, type Audience,
} from "./chat-private";
import { QuoteView, REPLY_TEXT_ID, ReplyBar, ReplyButton, SwipeRow, canReplyTo, notFoundLabel, refusedLabel, sendWithoutLabel, targetOf, useChatReplySwitch, type ReplyTarget } from "./chat-reply";

type Lang = "he" | "en";
const copy = (lang: Lang, en: string, he: string) => (lang === "he" ? he : en);

export type ChatPerson = { username: string; name?: string; name_en?: string; color?: string };
export type ChatDockProps = {
  lang: Lang;
  /** The signed-in member's username: which messages are mine. */
  me?: string;
  participants?: ChatPerson[];
  companionName: string;
  /** The bot as the chat speaks of it: its name (empty: none, so "the companion" / "הבוט") and its grammatical gender. Read fresh on every render. */
  bot?: BotWho;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** `#/chat/m/<id>`: the message to scroll to once the dock is open and the message is loaded. */
  focusSeq?: number;
  /** Told whether the button is on the page, so the page reserves room for it only then. */
  onPresent?: (present: boolean) => void;
  /** A card or action in a companion message asks to open a place in the site (App's own openers). On a phone the dock then folds. */
  onOpenPlace?: (link: DeepLink) => void;
  /**
   * The trip's `web_chat_dictation` switch (App passes `featureOn(config, "web_chat_dictation")`). Only the literal `true` turns the
   * browser's dictation on: the microphone, the dictation settings in the Preferences panel (the gear and the panel are always there since
   * D11, with Bot behavior in them and a disabled "Voice" row in place of these), the language tag, the dictation log and the status lines.
   * Missing or anything else, none of them is drawn and no recognition object is made (owner, 2026-12-05: dictation was unreliable
   * on phones, the keyboard's own microphone is used). The code stays; this is the one gate.
   */
  dictation?: boolean;
};

export const PEEK_MS = 5000;
export const RETURN_MS = 600; // how long after scrolling stops the button comes back
const BOTTOM_SLACK = 48; // px from the end that still counts as "at the bottom"
const TOP_SLACK = 60; // px from the top at which the next older page is fetched
const CLOSE_DRAG = 90; // px a sheet must be pulled down, from its smallest size, to close
const STEP_DRAG = 40; // px a drag must travel to move the sheet one size
const SIZE_KEY = "kinerary.chat.size";
/** How tall the message box may grow, in px, before it scrolls. Keep in step with `.chat-input` in styles.css. */
export const INPUT_MAX_HEIGHT = 168;

/**
 * How much of a phone's screen the chat takes: the whole screen, three quarters (the default), or only the command line, the page
 * left free above it. The grabber changes it: drag up for more, down for less, tap to go round. Desktop docks and has no sizes.
 */
export type ChatSize = "bar" | "three" | "full";
const SIZES: ChatSize[] = ["bar", "three", "full"];
function storedSize(): ChatSize {
  try {
    const value = window.localStorage.getItem(SIZE_KEY);
    // "Only the command line" is something a person chose a moment ago, not what the next open should start as.
    return value === "full" ? "full" : "three";
  } catch { return "three"; }
}
const FOCUS_PAGES = 10; // older pages followed to find a linked message

/** true / false when the viewport says, null when it cannot (no matchMedia: a test, an old browser). */
function isDesktop(): boolean | null {
  return typeof window.matchMedia === "function" ? window.matchMedia("(min-width: 881px)").matches : null;
}

/** What the "Ask <bot>" switch says when it is off, by the room's Bot behavior (D11): the switch's tooltip. Hebrew: native review, gender forms included. */
function offHint(lang: Lang, behavior: BotBehavior, who: BotWho): string {
  const en = enName(who);
  if (behavior === "judge") return copy(lang, `Not asked: ${en} sees it and may join in`, `לא נשאל: ${heName(who)} רואה ${heBot(who, "ועשוי", "ועשויה")} להצטרף`);
  if (behavior === "quiet") return copy(lang, `Family only: ${en} answers only if called by name`, `למשפחה בלבד: ${heName(who)} עונה רק אם פונים ${heBot(who, "אליו", "אליה")} בשם`);
  return copy(lang, `Family only: ${en} does not answer`, `למשפחה בלבד: ${heName(who)} ${heBot(who, "לא יענה", "לא תענה")}`);
}

function personName(person: ChatPerson | undefined, username: string, lang: Lang) {
  if (!person) return username;
  return lang === "he" ? person.name || person.name_en || username : person.name_en || person.name || username;
}

function initials(name: string) {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const letters = words.length > 1 ? [words[0]![0], words[1]![0]] : [...(words[0] ?? "?")].slice(0, 2);
  return letters.join("").toUpperCase();
}

const tone = (username: string) => (["", "c2", "c3"] as const)[[...username].reduce((sum, ch) => sum + ch.charCodeAt(0), 0) % 3]!;

function when(value: string, lang: Lang): { day: string; time: string } {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return { day: "", time: "" };
  const locale = lang === "he" ? "he-IL" : "en-GB";
  return {
    day: date.toDateString(),
    time: date.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" }),
  };
}

function dayLabel(value: string, lang: Lang) {
  return new Date(value).toLocaleDateString(lang === "he" ? "he-IL" : "en-GB", { weekday: "long", day: "numeric", month: "long" });
}

/** Three dots that rise in turn: the companion is on it. Still (all three, dimmed) under prefers-reduced-motion; invisible to a screen reader, which is told in words. */
function WorkingDots() {
  return <span className="chat-dots" aria-hidden="true"><i /><i /><i /></span>;
}

type Shown =
  | { key: string; kind: "row"; row: ChatRow }
  | { key: string; kind: "outgoing"; entry: Outgoing };

export default function ChatDock({ lang, me, participants = [], companionName, bot = botWho(undefined), open, onOpenChange, focusSeq, onPresent, onOpenPlace, dictation: dictationSwitch }: ChatDockProps) {
  const dictationOn = dictationSwitch === true; // off unless the literal true: a missing or odd value is off
  const room = useChatRoom({ enabled: true, me, tripKey: outboxTrip() });
  // The room's Bot behavior (D11): everyone reads it; only an organizer's control changes it (the site refuses anyone else as well).
  const { behavior, change: changeBehavior, saving: savingBehavior, failed: behaviorFailed } = useBotBehavior();
  const account = useQuery({ queryKey: ["me"], queryFn: getMe, staleTime: Infinity });
  const isOrganizer = account.data?.is_organizer === true;
  // The `chat_interactive_map` switch (default off; anything but the literal true is off): off, a map message is its picture as it always was.
  const mapOn = useChatMapSwitch();
  // The `web_chat_reply` switch (default off; anything but the literal true is off): off, no reply button, no swipe, no quote bar.
  const replyOn = useChatReplySwitch();
  // The `web_chat_private` switch (default off; anything but the literal true is off): off, the people row is not a button, nothing private is asked
  // of the site, and a private row that is somehow still in the browser's memory is neither drawn nor shown on the peek card (AC-1).
  const privateOn = useChatPrivateSwitch();
  const state = room.state;
  const served = state?.rows;
  const visibleRows = useMemo(() => (served ?? []).filter((row) => privateOn || !row.private), [served, privateOn]);
  const present = Boolean(state);
  useEffect(() => { onPresent?.(present); return () => onPresent?.(false); }, [present, onPresent]);

  // The room's status line ("the companion is checking", from the relay after a slow start): it expires by itself, and nothing moves the
  // revision when it does, so the dock counts it down and draws again at that moment.
  const [, redraw] = useState(0);
  const statusUntil = state?.status?.until ?? 0;
  useEffect(() => {
    if (!statusUntil) return;
    const left = statusUntil - Date.now();
    if (left <= 0) return;
    const timer = setTimeout(() => redraw((n) => n + 1), left + 25);
    return () => clearTimeout(timer);
  }, [statusUntil]);
  const checking = state?.status?.key === "checking" && statusUntil > Date.now();
  // The three animated dots (chat-working.ts): on the asker's own state line, and as a typing bubble at the foot of the thread for
  // everyone else, for as long as the companion has a member's question and has not answered, to the cap.
  const working = useWorking(visibleRows);

  const people = useMemo(() => new Map(participants.map((person) => [person.username, person])), [participants]);
  const nameOf = useCallback((username: string | null) => (username ? personName(people.get(username), username, lang) : ""), [people, lang]);

  // ── the button, the new-message card and the page's scrolling ───────────────────────────────────────────────
  const [scrolling, setScrolling] = useState(false);
  const [peek, setPeek] = useState<{ seq: number; name: string; line: string; private?: boolean } | null>(null);
  const openRef = useRef(open);
  openRef.current = open;
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onScroll = () => {
      setScrolling(true);
      setPeek(null); // D6: the card goes away the moment the page moves
      clearTimeout(timer);
      timer = setTimeout(() => setScrolling(false), RETURN_MS);
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => { window.removeEventListener("scroll", onScroll); clearTimeout(timer); };
  }, []);

  const incoming = state?.incoming ?? null;
  const seenIncoming = useRef<number | null | undefined>(undefined);
  useEffect(() => {
    if (!state) return;
    if (seenIncoming.current === undefined) { seenIncoming.current = incoming?.seq ?? null; return; } // what was there at the first look is not news
    if (!incoming || incoming.seq === seenIncoming.current) return;
    seenIncoming.current = incoming.seq;
    if (openRef.current) return;
    if (incoming.private && !privateOn) return; // a private row is shown on the peek card only as served and only while the switch is on
    setPeek({
      ...(incoming.private ? { private: true } : {}),
      seq: incoming.seq,
      name: incoming.author_kind === "companion" ? companionName : nameOf(incoming.author),
      line: incoming.text.split(/\r?\n/).find((part) => part.trim()) ?? "",
    });
  }, [state, incoming, companionName, nameOf, privateOn]);
  useEffect(() => {
    if (!peek) return;
    const timer = setTimeout(() => setPeek(null), PEEK_MS);
    return () => clearTimeout(timer);
  }, [peek]);
  useEffect(() => { if (open) setPeek(null); }, [open]);

  // ── the dock ────────────────────────────────────────────────────────────────────────────────────────────────
  const panel = useRef<HTMLElement>(null);
  const fab = useRef<HTMLButtonElement>(null);
  const thread = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const stick = useRef(true);
  const restore = useRef<{ height: number; top: number } | null>(null);
  const wasOpen = useRef(false);
  const lastNewest = useRef(0);
  const [atBottom, setAtBottom] = useState(true);
  const [behind, setBehind] = useState(false); // messages arrived while the member is reading older ones
  const close = useCallback(() => onOpenChange(false), [onOpenChange]);
  const [size, setSizeState] = useState<ChatSize>(storedSize);
  const chooseSize = useCallback((next: ChatSize) => {
    setSizeState(next);
    try { window.localStorage.setItem(SIZE_KEY, next); } catch { /* a private window: the size is for this visit */ }
  }, []);
  const bigger = () => SIZES[Math.min(SIZES.length - 1, SIZES.indexOf(size) + 1)]!;
  const smaller = () => SIZES[Math.max(0, SIZES.indexOf(size) - 1)]!;

  useEffect(() => {
    if (open) {
      wasOpen.current = true;
      stick.current = !focusSeq;
      setAtBottom(!focusSeq);
      panel.current?.focus({ preventScroll: true });
    } else if (wasOpen.current) {
      wasOpen.current = false;
      fab.current?.focus({ preventScroll: true });
    }
    // The focus belongs to the moment of opening, not to a later change of the linked message.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  // The settings panel (the gear in the header): Escape closes it first, and the chat on the next press.
  const [settingsOpen, setSettingsOpen] = useState(false);
  useEffect(() => { if (!open) setSettingsOpen(false); }, [open]);
  // The people sheet (S2): Escape closes it before anything else, and focus goes back to the people row's button.
  const [sheetOpen, setSheetOpen] = useState(false);
  const peopleButton = useRef<HTMLButtonElement>(null);
  const sheetWas = useRef(false);
  useEffect(() => { if (!open || !privateOn) setSheetOpen(false); }, [open, privateOn]);
  useEffect(() => {
    if (sheetOpen) sheetWas.current = true;
    else if (sheetWas.current) { sheetWas.current = false; peopleButton.current?.focus({ preventScroll: true }); }
  }, [sheetOpen]);
  // Who the next message is for (D-1): the site's own conversation object, or null for everyone. Never built or guessed here.
  const [audience, setAudience] = useState<Audience | null>(null);
  // The switch went off under a message being written: the audience goes with it, and the member is told on the screen, not left to find the bar gone.
  useEffect(() => {
    if (privateOn) return;
    if (audience) setAudienceNote({ text: privateGoneNote(lang), visible: true });
    setAudience(null);
  }, [privateOn]); // eslint-disable-line react-hooks/exhaustive-deps
  // What the audience was before a reply changed it (D-7): cancelling the reply puts it back, so nothing widens or narrows without the member seeing it.
  const replyPrior = useRef<{ audience: Audience | null } | null>(null);
  // A line the screen reader is told when the audience changes (and, for a reply that goes to everyone, the member is shown as well).
  const [audienceNote, setAudienceNote] = useState<{ text: string; visible: boolean } | null>(null);
  // Conversations seen so far in this visit, by id: a message still on its way is marked with the names it was written for.
  const seenAudiences = useRef(new Map<number, Audience>());
  // A reply being written (D-7): Escape cancels it before it closes anything else. It never outlives the switch.
  const [replying, setReplying] = useState<ReplyTarget | null>(null);
  useEffect(() => { if (!replyOn) cancelReply(); }, [replyOn]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!open) return;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (sheetOpen) setSheetOpen(false); else if (settingsOpen) setSettingsOpen(false); else if (replying) cancelReply(); else close();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, close, settingsOpen, replying, sheetOpen]); // eslint-disable-line react-hooks/exhaustive-deps
  const toggleSettings = () => {
    if (!settingsOpen && size === "bar") chooseSize("three"); // the panel is drawn above the thread: not in the command-line-only size
    setSettingsOpen(!settingsOpen);
  };

  const rows = visibleRows;
  const outgoing = state?.outgoing ?? [];
  const newest = rows.length ? rows[rows.length - 1]!.seq : 0;
  const oldest = rows.length ? rows[0]!.seq : 0;
  // Somebody else's question is being worked on: they see their own on their state line, so this is for the rest of the room.
  const othersWorking = working.working.some((row) => row.author !== me);

  // The end of the thread follows new messages while the member is at it; reading older ones is left alone.
  useLayoutEffect(() => {
    const el = thread.current;
    if (!open || !el) return;
    if (restore.current) {
      el.scrollTop = el.scrollHeight - restore.current.height + restore.current.top;
      restore.current = null;
    } else if (stick.current) {
      el.scrollTop = el.scrollHeight;
    } else if (lastNewest.current && newest > lastNewest.current) {
      setBehind(true);
    }
    lastNewest.current = newest;
  }, [open, newest, oldest, outgoing.length, Boolean(state), othersWorking]); // eslint-disable-line react-hooks/exhaustive-deps

  // Read when the end is on screen.
  const { markRead } = room;
  useEffect(() => { if (open && atBottom && newest) void markRead(newest); }, [open, atBottom, newest, markRead]);

  const earlier = useCallback(() => {
    const el = thread.current;
    if (el) restore.current = { height: el.scrollHeight, top: el.scrollTop };
    void room.loadEarlier();
  }, [room]);
  const onThreadScroll = () => {
    const el = thread.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < BOTTOM_SLACK;
    stick.current = near;
    setAtBottom(near);
    if (near) setBehind(false);
    if (el.scrollTop < TOP_SLACK && state?.hasEarlier && !room.loadingEarlier) earlier();
  };
  const toEnd = () => {
    const el = thread.current;
    stick.current = true;
    setAtBottom(true);
    setBehind(false);
    if (el) el.scrollTop = el.scrollHeight;
  };

  // A link to one message (#/chat/m/<id>), or a tap on the quote of a reply (D-7): find it, paging back if it is older than what is loaded.
  // One mechanism for both: `jump` (a quote was tapped; `n` makes a second tap on the same quote count) wins over the address's `focusSeq`.
  const [linked, setLinked] = useState<number | null>(null);
  const [jump, setJump] = useState<{ seq: number; n: number } | null>(null);
  const [jumpMissing, setJumpMissing] = useState(false);
  const focusPages = useRef(0);
  const focusDone = useRef<number | undefined>(undefined);
  const target = jump?.seq ?? focusSeq;
  useEffect(() => { setJump(null); }, [focusSeq]);
  useEffect(() => { if (!open) setJump(null); }, [open]); // a tapped quote is for that visit: opening the chat again starts at the end, not at the old quote
  useEffect(() => { focusPages.current = 0; focusDone.current = undefined; setLinked(null); setJumpMissing(false); }, [target, jump?.n, open]);
  const { loadEarlier } = room;
  useEffect(() => {
    if (!open || !target || !state || focusDone.current === target) return;
    const el = document.getElementById(`chat-msg-${target}`);
    if (el) {
      focusDone.current = target;
      if (jump) window.requestAnimationFrame(() => setLinked(target)); // the highlight starts afresh on a second tap on the same quote
      else setLinked(target);
      el.scrollIntoView({ block: "center" });
    } else if (state.hasEarlier && oldest > target && focusPages.current < FOCUS_PAGES && !room.loadingEarlier) {
      focusPages.current += 1;
      void loadEarlier();
    } else if (jump && !room.loadingEarlier) {
      focusDone.current = target; // not there, and no older page will bring it: said, never silent
      setJumpMissing(true);
    }
  }, [open, target, jump, state, oldest, room.loadingEarlier, loadEarlier]);
  useEffect(() => {
    if (!jumpMissing) return;
    const timer = setTimeout(() => setJumpMissing(false), 4000);
    return () => clearTimeout(timer);
  }, [jumpMissing]);
  const jumpTo = useCallback((seq: number) => {
    stick.current = false; // the end of the thread must not pull the view back down
    setAtBottom(false);
    setLinked(null);
    setJump((current) => ({ seq, n: (current?.n ?? 0) + 1 }));
  }, []);

  // The grabber (the whole header) sets how much of the screen the sheet takes: dragged up it grows, dragged down it shrinks, below the
  // command line it closes, and a tap on the grabber goes round the three sizes. A phone only: the desktop dock has no sheet to pull.
  const drag = useRef<{ id: number; from: number; height: number; moved: boolean } | null>(null);
  const [liveHeight, setLiveHeight] = useState<number | null>(null);
  const onPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (isDesktop() === true || (event.target as HTMLElement).closest("button:not(.chat-grab)")) return;
    drag.current = { id: event.pointerId, from: event.clientY, height: panel.current?.getBoundingClientRect().height ?? 0, moved: false };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    const current = drag.current;
    if (!current || current.id !== event.pointerId) return;
    const delta = event.clientY - current.from;
    if (Math.abs(delta) > 6) current.moved = true;
    if (current.moved) setLiveHeight(Math.max(96, Math.min(window.innerHeight, current.height - delta)));
  };
  const endPull = (event: ReactPointerEvent<HTMLElement>) => {
    const current = drag.current;
    if (!current || current.id !== event.pointerId) return;
    drag.current = null;
    setLiveHeight(null);
    if (event.type !== "pointerup") return;
    const delta = event.clientY - current.from;
    if (!current.moved) {
      // A tap on the grabber goes round: command line, three quarters, whole screen, and back.
      if ((event.target as HTMLElement).closest(".chat-grab")) chooseSize(SIZES[(SIZES.indexOf(size) + 1) % SIZES.length]!);
      return;
    }
    if (delta < -STEP_DRAG) chooseSize(delta < -200 ? "full" : bigger());
    else if (delta > STEP_DRAG) {
      if (size === "bar") { if (delta > CLOSE_DRAG) close(); } else chooseSize(delta > 200 ? "bar" : smaller());
    }
  };

  // While the sheet covers the page, the page stays put: a swipe that reaches the end of the thread (or starts on the header or the
  // composer) no longer scrolls what is behind. The browser's own `overscroll-behavior` is not honoured everywhere, so the page is
  // frozen, and a touch is let through only where something inside the sheet can scroll the way the finger goes.
  useEffect(() => {
    if (!open || size === "bar" || isDesktop() === true) return undefined;
    const body = document.body;
    const html = document.documentElement;
    const before = { overflow: body.style.overflow, behavior: html.style.overscrollBehavior };
    body.style.overflow = "hidden";
    html.style.overscrollBehavior = "none";
    let startY = 0;
    let startX = 0;
    // A horizontal swipe on something that scrolls sideways (the map card's strip) is that thing's own; only the vertical axis is the sheet's to guard.
    const scrollableAcross = (node: Element | null, toLeft: boolean): boolean => {
      for (let el = node; el && el !== document.body; el = el.parentElement) {
        const style = window.getComputedStyle(el);
        if ((style.overflowX === "auto" || style.overflowX === "scroll") && el.scrollWidth > el.clientWidth) {
          const max = el.scrollWidth - el.clientWidth;
          const at = Math.abs(el.scrollLeft);
          // Fingers moving left bring in what lies further along; the other way, what lies behind. In both writing directions `at` is the distance from the start.
          const rtl = style.direction === "rtl";
          if ((toLeft !== rtl) ? at < max - 1 : at > 0) return true;
        }
        if (el === panel.current) break;
      }
      return false;
    };
    const scrollableUp = (node: Element | null, down: boolean): boolean => {
      for (let el = node; el && el !== document.body; el = el.parentElement) {
        const style = window.getComputedStyle(el);
        if ((style.overflowY === "auto" || style.overflowY === "scroll") && el.scrollHeight > el.clientHeight) {
          if (down ? el.scrollTop > 0 : el.scrollTop + el.clientHeight < el.scrollHeight - 1) return true;
        }
        if (el === panel.current) break;
      }
      return false;
    };
    const onStart = (event: TouchEvent) => { startY = event.touches[0]?.clientY ?? 0; startX = event.touches[0]?.clientX ?? 0; };
    const onMove = (event: TouchEvent) => {
      if (!event.cancelable) return;
      const y = event.touches[0]?.clientY ?? startY;
      const x = event.touches[0]?.clientX ?? startX;
      const target = event.target instanceof Element ? event.target : null;
      const inside = Boolean(target && panel.current?.contains(target));
      // The photo viewer is drawn on the body, outside the sheet, over the page: its swipe is its own as well.
      const inViewer = Boolean(target?.closest(".chat-viewer"));
      if ((inside || inViewer) && Math.abs(x - startX) > Math.abs(y - startY) && scrollableAcross(target, x < startX)) return;
      // down = the finger moves down = the content moves down = it shows what is above.
      if (!inside || !scrollableUp(target, y > startY)) event.preventDefault();
    };
    document.addEventListener("touchstart", onStart, { passive: true });
    document.addEventListener("touchmove", onMove, { passive: false });
    return () => {
      document.removeEventListener("touchstart", onStart);
      document.removeEventListener("touchmove", onMove);
      body.style.overflow = before.overflow;
      html.style.overscrollBehavior = before.behavior;
    };
  }, [open, size]);

  // ── folding to the small bar (a phone) ─────────────────────────────────────────────────────────────────────────
  // A card in the companion's message opens a place in the site. On a phone the sheet covers the page, so it folds to a small bar
  // (the companion, the first line of the message, "Back to chat") and the place is visible; the panel stays MOUNTED, slid off the
  // screen, so the thread keeps its scroll and its drafts. A tap on the bar unfolds it by state, never through the address (a chat
  // address would pull the page back to Today). On desktop the dock stays open and the page changes beside it.
  const [folded, setFolded] = useState<{ seq: number; line: string } | null>(null);
  useEffect(() => { if (!open) setFolded(null); }, [open]);
  const openPlace = useCallback((link: DeepLink, row: ChatRow) => {
    onOpenPlace?.(link);
    if (isDesktop() === false) {
      setFolded({ seq: row.seq, line: row.text.split(/\r?\n/).find((part) => part.trim()) ?? "" });
    }
  }, [onOpenPlace]);
  const unfold = () => {
    const seq = folded?.seq;
    setFolded(null);
    window.requestAnimationFrame(() => {
      if (seq) document.getElementById(`chat-msg-${seq}`)?.scrollIntoView({ block: "center" });
      panel.current?.focus({ preventScroll: true });
    });
  };

  // ── the composer ────────────────────────────────────────────────────────────────────────────────────────────
  const [draft, setDraft] = useState("");
  // D3: "Ask companion" starts ON in the default room; off means the family only. D11: in a `judge` or `quiet` room it starts OFF (the
  // companion joins in, or answers when named). The switch the member touches stays where they put it until the room's setting changes, and
  // then it goes back to that setting's start: what a person chose for the old behavior says nothing about the new one.
  const [touched, setTouched] = useState<boolean | null>(null);
  const ask = touched ?? (behavior === "default");
  const setAsk = (value: boolean) => setTouched(value);
  useEffect(() => { setTouched(null); }, [behavior]);
  const [resent, setResent] = useState<Set<number>>(new Set());
  const files = useComposerFiles(room.uploads); // S7: the files being attached to the message being written; they go up in the background
  useQueueVersion(room.uploads); // the pending rows say how far their files have gone
  const where = useLocationSwitch(lang); // S11: off until the member turns it on, per device
  useEffect(() => {
    const el = field.current;
    if (!el) return;
    el.style.height = "auto";
    // scrollHeight leaves out the border, and the box is border-box: without it a full box is two pixels short and scrolls by itself
    const border = Math.max(0, el.offsetHeight - el.clientHeight);
    el.style.height = `${Math.min(el.scrollHeight + border, INPUT_MAX_HEIGHT)}px`;
  }, [draft, open]);
  // ── who the next message is for (S2) ──
  const botLabel = companionName || (lang === "he" ? heName(bot) : enName(bot));
  const audienceNames = audience ? namesIn(audience, { me, lang, people, botLabel }) : [];
  const namesOfAudience = (value: Audience) => namesIn(value, { me, lang, people, botLabel });
  const audienceOthers = audience ? audience.parties.filter((party) => party.username !== me) : [];
  if (audience) seenAudiences.current.set(audience.id, audience);
  for (const row of rows) { const seen = audienceOfRow(row); if (seen) seenAudiences.current.set(seen.id, seen); }
  // Whom the companion is asked: in a conversation without it nobody is; with only it, every message is a turn (D11: a direct chat has no "Ask" switch);
  // with people and it, the room's "Ask" switch as always. In the room the switch alone.
  const addressed = audience ? (audience.with_bot && (audienceOthers.length === 0 || ask)) : ask;
  const askShown = !audience || (audience.with_bot && audienceOthers.length > 0);
  const announce = (value: Audience | null) => setAudienceNote({ text: value ? announcePrivate(lang, namesOfAudience(value)) : announceEveryone(lang), visible: false });
  /** The sheet, the list in it, and "Back to everyone": a new audience. A reply in progress goes: it was written for the old one (a reply to a private message cannot widen). */
  const chooseAudience = (next: Audience | null) => {
    setAudience(next);
    setReplying(null);
    replyPrior.current = null;
    announce(next);
    setSheetOpen(false);
  };
  /** Cancels the reply being written and puts the audience back as it was before the reply took it. */
  function cancelReply() {
    setReplying(null);
    const prior = replyPrior.current;
    replyPrior.current = null;
    if (prior && prior.audience?.id !== audience?.id) { setAudience(prior.audience); announce(prior.audience); }
  }
  const openSheet = () => {
    if (size === "bar") chooseSize("three"); // the sheet is drawn over the thread: not in the command-line-only size
    setSettingsOpen(false);
    setSheetOpen(true);
  };
  const submitText = (raw: string) => {
    const text = raw.trim();
    // Files cannot go into a private conversation yet (S4 builds the rule): the button is closed, and a file already in the box holds the send until it is taken off.
    if (audience && files.items.length) return;
    if (!text && !files.sendable.length) return;
    stick.current = true;
    // S11: a location is taken only for an addressed message, and only when the switch is on; a family-only message never asks. The
    // fix is taken when the first message of the send is posted (after its file is up), because a fix is only good for two minutes.
    // The messages do not wait for their files: they show now (one per file, the words on the first), the files go on uploading, each
    // message is posted when its own file is up, and the composer is free.
    // A private message carries no location (the site refuses one) and names exactly the conversation the site gave.
    room.send(text, addressed, {
      jobs: files.sendable, ...(replying ? { replyTo: replying.seq } : {}), ...(audience ? { conversationId: audience.id } : {}),
      ...(!audience && ask && where.on ? { fix: () => where.fixForSend() } : {}),
    });
    setDraft("");
    setReplying(null);
    // After a reply to a room message went out, the member's own private audience comes back (it never widens by itself); after a reply to a private
    // message the conversation stays, and the audience line shows it.
    const prior = replyPrior.current;
    replyPrior.current = null;
    if (replying && prior?.audience && !audience) { setAudience(prior.audience); announce(prior.audience); } else setAudienceNote(null);
    files.clear();
  };
  // Dictation: the language comes from what was typed (voice.ts), the words are added after what is in the box, and a send pressed while
  // listening stops first and sends what was heard. `submitRef` keeps the send current for the stop that arrives a moment later.
  const submitRef = useRef(submitText);
  submitRef.current = submitText;
  const voiceLang = useVoiceLang(lang);
  const dictation = useDictation({
    uiLang: lang, getLang: voiceLang.current, text: draft, setText: setDraft, onSend: (text) => submitRef.current(text), enabled: dictationOn,
  });
  const submit = () => { dictation.clearError(); if (!dictationOn || !dictation.stopAndSend()) submitText(draft); };
  // The microphone sits inside the message line. It goes away once the PERSON types (keyboard, paste) into the box, to give the writing
  // the room, and comes back when the box is cleared or the message sent. Words the dictation itself put there do not hide it: after a
  // silence stop the person can go on dictating. While listening it is the stop button, and after a pause the phone forced ("tap the
  // microphone to continue") it stays for the note to point at.
  const [typed, setTyped] = useState(false);
  useEffect(() => { if (!draft) setTyped(false); }, [draft]);
  const micShown = dictationOn && dictation.supported && (dictation.phase !== "idle" || dictation.paused || !typed);
  // The microphone never outlives the composer: closing the dock or folding it to the bar stops it (what was heard stays in the box).
  const stopDictation = dictation.stop;
  const prefetchLayout = voiceLang.prefetch;
  useEffect(() => {
    // Switched off: the keyboard layout is not read; a dictation that was running (the switch changed under it) is stopped, and an idle one logs nothing.
    if (!dictationOn) stopDictation("switched off");
    else if (!open || folded) stopDictation("dock closed");
    else prefetchLayout();
  }, [open, folded, dictationOn]); // eslint-disable-line react-hooks/exhaustive-deps
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (dictationOn && event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) voiceLang.noteTyped(event.key);
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing || isDesktop() === false) return;
    event.preventDefault();
    submit();
  };
  const onInput = (event: ChangeEvent<HTMLTextAreaElement>) => {
    if (dictationOn) {
      dictation.clearError();
      dictation.interrupt(); // typing while listening ends the dictation: the box now holds the person's own text
      voiceLang.noteTyped((event.nativeEvent as InputEvent).data);
    }
    setTyped(event.target.value !== ""); // this handler is the person's own input (typing, paste); dictation writes the box from code
    setDraft(event.target.value);
  };
  const sendAgain = (row: ChatRow) => {
    setResent((current) => new Set(current).add(row.seq));
    stick.current = true;
    if (row.private) return; // a private message is never sent again from here: "Send again" is for an addressed room message
    room.send(row.text, true, { ...(row.replyTo && !row.replyTo.unavailable ? { replyTo: row.replyTo.seq } : {}), ...(where.on ? { fix: where.fixForSend() } : {}) });
  };
  // D-7: who a message is from, for a quote or a reply: the companion by its name, a member by theirs, a system line by nobody.
  const whoIs = (kind: ChatRow["author_kind"], author: string | null) => (kind === "companion" ? companionName : kind === "member" ? nameOf(author) : "");
  // D-7 / AC-21: a reply to a private message is for that message's conversation, set without a visit to the sheet. A room message is not replied to
  // from inside a private conversation (owner, 2026-12-24: "in order to reply they need to switch to the public chat"): the swipe or the button says
  // so, on the screen and to a screen reader, and nothing changes until the member taps "Back to everyone". A private row the site did not resolve
  // cannot be replied to.
  const startReply = (row: ChatRow) => {
    if (row.private && !audienceOfRow(row)) return;
    if (!row.private && audience) {
      setAudienceNote({ text: replyNeedsEveryone(lang), visible: true });
      return;
    }
    if (privateOn && !replyPrior.current) replyPrior.current = { audience };
    if (row.private) {
      const target = audienceOfRow(row)!;
      setAudience(target);
      announce(target);
    }
    setReplying(targetOf(row, whoIs(row.author_kind, row.author)));
    field.current?.focus();
  };

  if (!state || room.off) return null;

  const unread = state.unread;
  const label = copy(lang, "Trip chat", "צ'אט הטיול");
  const unreadText = unread ? copy(lang, `${unread} unread`, `${unread} הודעות שלא נקראו`) : "";
  const shown: Shown[] = [
    ...rows.map((row): Shown => ({ key: `m${row.seq}`, kind: "row", row })),
    ...outgoing.map((entry): Shown => ({ key: `o${entry.nonce}`, kind: "outgoing", entry })),
  ];
  const slow = outgoing.some((entry) => entry.status === "failed" && entry.why === "rate");
  const others = participants.slice(0, 3);

  // Derived on every render from `bot`: the name or the gender changing in the trip's config changes this line with it.
  const writing = copy(lang, `${enName(bot, true)} is writing…`, `${heName(bot)} ${heBot(bot, "כותב", "כותבת")}…`);
  const line = (row: ChatRow) => {
    if (row.author_kind !== "member" || row.author !== me) return null;
    // A switch-off row says nothing under it (D14): the bot's seat in the header carries the room's state. Only one the relay forwarded
    // (judge YES, quiet named) is `delivered` while the companion works on it, and that says so, like a turn.
    if (!row.addressed && row.relay_state !== "delivered") return null;
    switch (row.relay_state) {
      case "pending": return <span className="chat-state">{copy(lang, `Waiting for ${enName(bot)}…`, `ממתין ${heTo(bot)}…`)}</span>;
      case "delivered": return <span className="chat-state">{checking
        ? copy(lang, `${enName(bot, true)} is checking…`, `${heName(bot)} ${heBot(bot, "בודק", "בודקת")}…`)
        : writing}{working.dotsFor(row.seq) ? <WorkingDots /> : null}</span>;
      case "expired": return <span className="chat-state">{copy(lang, `${enName(bot, true)} did not get this message`, `${heName(bot)} ${heBot(bot, "לא קיבל", "לא קיבלה")} את ההודעה`)}</span>;
      case "unanswered": return row.attachments.length
        ? <span className="chat-state">{copy(lang, "No answer yet · attach the files again to ask again", "עדיין אין תשובה · צרפו את הקבצים שוב כדי לשאול שוב")}</span>
        : resent.has(row.seq)
        ? <span className="chat-state">{copy(lang, "Sent again below", "נשלחה שוב למטה")}</span>
        : <span className="chat-state">{copy(lang, "No answer yet", "עדיין אין תשובה")} · <button type="button" className="chat-link" onClick={() => sendAgain(row)}>{copy(lang, "Send again", "שליחה חוזרת")}</button></span>;
      default: return null;
    }
  };

  const bubble = (row: ChatRow, mine: boolean, previous: Shown | undefined) => {
    const companion = row.author_kind === "companion";
    const system = row.author_kind === "system";
    const stamp = when(row.created_at, lang);
    const prevDay = previous?.kind === "row" ? when(previous.row.created_at, lang).day : previous?.kind === "outgoing" ? when(previous.entry.created_at, lang).day : null;
    const name = companion ? companionName : nameOf(row.author);
    // A companion message that recommends several places draws each place's links under that place's text (null: as always).
    const placed = companion && row.text && row.blocks.length > 1 ? placeBlocks(row.text, row.blocks) : null;
    // A companion's map is the card (switch on, the places parsed, its picture there); otherwise its picture is drawn as it always was.
    const poster = companion && mapOn && row.map ? row.attachments.find(isInlineImage) : undefined;
    // A media message is pictures a member sent, or the card: it leaves the text cap and puts its caption under the picture.
    const media = Boolean(poster) || (!companion && !system && hasMedia(row.attachments));
    // AC-16: a private row (the site served it with its conversation and its people) is marked with a lock, who it is for and its own tint.
    const mark = row.private;
    return (
      <li key={`m${row.seq}`} id={`chat-msg-${row.seq}`}
        className={`chat-msg${mine ? " is-me" : ""}${mark ? " is-private" : ""}${companion ? " is-companion" : ""}${system ? " is-system" : ""}${media ? " is-media" : ""}${linked === row.seq ? " is-linked" : ""}`}>
        {stamp.day && stamp.day !== prevDay ? <time className="chat-day" dateTime={row.created_at}>{dayLabel(row.created_at, lang)}</time> : null}
        <SwipeRow enabled={replyOn && canReplyTo(row)} rtl={lang === "he"} onReply={() => startReply(row)}>
        <div className="chat-row">
          {!mine && !system ? <span className={`chat-av ${companion ? "bot" : tone(row.author ?? "")}`} aria-hidden="true">{initials(name || "?")}</span> : null}
          <div className={`chat-bubble${media ? " is-media" : ""}`}>
            {mark ? <PrivateMark lang={lang} names={mark.conversationId ? namesIn({ parties: mark.parties, with_bot: mark.withBot }, { me, lang, people, botLabel }) : []} /> : null}
            {!mine && !system && name ? <small className="chat-from">{name}</small> : null}
            {row.audience && row.audience !== "all" ? <small className="chat-from chat-organizers">{copy(lang, "Only organizers see this", "רק מארגנים רואים את זה")}</small> : null}
            {row.replyTo ? <QuoteView quote={row.replyTo} name={row.replyTo.unavailable ? "" : whoIs(row.replyTo.author_kind, row.replyTo.author)} lang={lang} onJump={jumpTo} /> : null}
            {poster && row.map ? (
              <>
                <ChatMapBubble map={row.map} poster={poster} lang={lang} onOpen={(link) => openPlace(link, row)} />
                {row.text ? <ChatText text={row.text} lang={lang} /> : null}
                <MessageFiles files={row.attachments.filter((file) => file !== poster)} lang={lang} bot={bot} media={false} />
                {row.blocks.length ? <ChatBlocks blocks={row.blocks} lang={lang} onOpen={(link) => openPlace(link, row)} /> : null}
              </>
            ) : placed ? (
              <>
                <PlacedBlocks text={row.text} segments={placed.segments} tail={placed.tail} lang={lang} onOpen={(link) => openPlace(link, row)} />
                <MessageFiles files={row.attachments} lang={lang} bot={bot} media={!companion} />
              </>
            ) : media ? (
              <>
                <MessageFiles files={row.attachments} lang={lang} bot={bot} />
                {row.text ? <ChatText text={row.text} lang={lang} /> : null}
                {row.blocks.length ? <ChatBlocks blocks={row.blocks} lang={lang} onOpen={(link) => openPlace(link, row)} /> : null}
              </>
            ) : (
              <>
                {row.text ? <ChatText text={row.text} lang={lang} /> : null}
                <MessageFiles files={row.attachments} lang={lang} bot={bot} media={!companion} />
                {row.blocks.length ? <ChatBlocks blocks={row.blocks} lang={lang} onOpen={(link) => openPlace(link, row)} /> : null}
              </>
            )}
            {stamp.time ? <span className="chat-time"><bdi dir="ltr">{stamp.time}</bdi></span> : null}
          </div>
          {replyOn && canReplyTo(row) ? <ReplyButton lang={lang} name={system ? "" : name} onClick={() => startReply(row)} /> : null}
        </div>
        </SwipeRow>
        {line(row)}
      </li>
    );
  };

  /** Photos that came back from the browser's storage and have not been posted: "Resuming 5 photos…" on each of their rows. */
  const resuming = outgoing.filter((entry) => entry.resumed && entry.status !== "failed").length;
  /** "Uploading…" while its file goes up (the bar says how far); "Sending…" once it is up (or it has none). */
  const uploadingLine = (entry: Outgoing) => {
    const jobs = entry.jobs.flatMap((key) => { const job = room.uploads.get(key); return job ? [job] : []; });
    if (entry.resumed && resuming) return resuming === 1 ? copy(lang, "Resuming 1 photo…", "ממשיך תמונה אחת…") : copy(lang, `Resuming ${resuming} photos…`, `ממשיך ${resuming} תמונות…`);
    return entry.status === "uploading" && jobs.length && jobs.some((job) => job.status !== "done")
      ? copy(lang, "Uploading…", "מעלה…")
      : copy(lang, "Sending…", "שולח…");
  };

  const pending = (entry: Outgoing, previous: Shown | undefined) => {
    const stamp = when(entry.created_at, lang);
    // A reply still on its way is shown with the quote of the message it answers, when that message is loaded.
    const original = entry.replyTo ? rows.find((candidate) => candidate.seq === entry.replyTo) : undefined;
    const quoted = original ? targetOf(original, "") : null;
    const prevDay = previous?.kind === "row" ? when(previous.row.created_at, lang).day : previous?.kind === "outgoing" ? when(previous.entry.created_at, lang).day : null;
    // A private message still on its way is marked as it will be: never a plain bubble that looks as if it went to the room.
    const seen = entry.conversationId ? seenAudiences.current.get(entry.conversationId) : undefined;
    return (
      <li key={`o${entry.nonce}`} className={`chat-msg is-me is-outgoing${entry.conversationId ? " is-private" : ""}${entry.status === "failed" ? " is-failed" : ""}`}>
        {stamp.day && stamp.day !== prevDay ? <time className="chat-day" dateTime={entry.created_at}>{dayLabel(entry.created_at, lang)}</time> : null}
        <div className="chat-row">
          <div className="chat-bubble">
            {entry.conversationId ? <PrivateMark lang={lang} names={seen ? namesOfAudience(seen) : []} /> : null}
            {quoted ? <QuoteView quote={quoted} name={whoIs(quoted.author_kind, quoted.author)} lang={lang} onJump={jumpTo} /> : null}
            {entry.text ? <ChatText text={entry.text} lang={lang} /> : null}
            {entry.jobs.length
              ? <PendingFiles lang={lang} queue={room.uploads} jobs={entry.jobs}
                onRetry={(key) => room.uploads.retry(key)} onRemove={(key) => room.removeFile(entry.nonce, key)} />
              : entry.files.length ? <MessageFiles lang={lang} bot={bot} media={false} files={entry.files.map((file) => ({ ...file, read: false }))} /> : null}
            {stamp.time ? <span className="chat-time"><bdi dir="ltr">{stamp.time}</bdi></span> : null}
          </div>
        </div>
        {entry.status === "uploading" || entry.status === "sending"
          ? <span className="chat-state" role="status">{uploadingLine(entry)}</span>
          : <span className="chat-state is-error">
            {entry.why === "rate" ? copy(lang, "Too many messages. Wait a moment and try again.", "יותר מדי הודעות. המתינו רגע ונסו שוב.")
              : entry.why === "upload" ? copy(lang, "Not sent: a file did not go up", "לא נשלחה: קובץ לא עלה")
              : entry.why === "reply" ? refusedLabel(lang)
              : entry.why === "private" ? privateRefusedLabel(lang)
              : copy(lang, "Not sent", "לא נשלחה")}
            {" · "}
            {entry.why === "private" ? null
              : entry.why === "reply"
              ? <><button type="button" className="chat-link" onClick={() => room.dropReply(entry.nonce)}>{sendWithoutLabel(lang)}</button>{" · "}</>
              : <><button type="button" className="chat-link" onClick={() => room.retry(entry.nonce)}>{copy(lang, "Try again", "ניסיון חוזר")}</button>{" · "}</>}
            <button type="button" className="chat-link" onClick={() => room.discard(entry.nonce)}>{copy(lang, "Remove", "הסרה")}</button>
          </span>}
      </li>
    );
  };

  const peopleAvatars = (
    <span className="chat-avs" aria-hidden="true">
      {/* The bot's seat (D14): first, in its own colour, alive while it works on a message; each Bot behavior has its own look (solid, ringed for judge, grey for quiet). */}
      <span className={`chat-av seat-bot${working.working.length ? " is-writing" : ""}${behavior === "quiet" ? " is-quiet" : behavior === "judge" ? " is-judge" : ""}`} title={companionName || undefined}><Sparkles size={15} aria-hidden="true" /></span>
      {others.map((person, index) => <span key={person.username} className={`chat-av ${(["", "c2", "c3"] as const)[index % 3]}`}>{initials(personName(person, person.username, lang))}</span>)}
      {participants.length > others.length ? <span className="chat-av more" dir="ltr">+{participants.length - others.length}</span> : null}
    </span>
  );

  return (
    <>
      <button ref={fab} type="button" hidden={open} className={`chat-fab${scrolling ? " is-scrolling" : ""}`}
        aria-label={unreadText ? `${label}, ${unreadText}` : label} onClick={() => onOpenChange(true)}>
        <MessageCircle size={26} aria-hidden="true" />
        {unread ? <span className="chat-fab-badge" aria-hidden="true">{unread > 99 ? "99+" : unread}</span> : null}
      </button>
      {peek && !open ? (
        <div className="chat-peek" role="status" onClick={() => onOpenChange(true)}>
          <small className={peek.private ? "is-private" : undefined}>{peek.private ? <Lock size={11} aria-hidden="true" /> : null}{peek.name}</small>
          <span dir="auto">{peek.line}</span>
        </div>
      ) : null}
      {open ? (
        <>
          {folded || size === "bar" ? null : <div className="chat-dim" aria-hidden="true" onClick={close} />}
          <section ref={panel} tabIndex={-1} role="dialog" aria-label={label} className={`chat-panel is-size-${size}${folded ? " is-folded" : ""}`}
            aria-hidden={folded ? true : undefined}
            style={liveHeight !== null ? { height: `${liveHeight}px`, transition: "none" } : undefined}>
            <header className="chat-head" onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={endPull} onPointerCancel={endPull}>
              <button type="button" className="chat-grab" aria-label={copy(lang, "Resize the chat: drag, or tap to switch between whole screen, three quarters and only the message line", "שינוי גודל הצ'אט: גוררים, או לוחצים כדי לעבור בין מסך מלא, שלושה רבעים ושורת ההודעה בלבד")} />
              {/* AC-1: with `web_chat_private` on the people row is a button that opens the people sheet; off, it is exactly the decoration it was. */}
              {privateOn ? (
                <button ref={peopleButton} type="button" className={`chat-people${audience ? " is-private" : ""}`} aria-haspopup="dialog" aria-expanded={sheetOpen}
                  aria-label={peopleButtonLabel(lang)} onClick={openSheet}>{peopleAvatars}</button>
              ) : peopleAvatars}
              <span className="chat-tools">
                <LocationSwitch lang={lang} state={where} bot={bot} />
                {askShown ? (
                  <button type="button" role="switch" aria-checked={ask} className={`chat-tool chat-ask${ask ? " is-on" : ""}`} onClick={() => setAsk(!ask)}
                    aria-label={askLabel(lang, bot)}
                    title={ask ? copy(lang, `${enName(bot, true)} answers this message`, `${heName(bot)} ${heBot(bot, "יענה", "תענה")} להודעה`) : offHint(lang, behavior, bot)}>
                    <Sparkles size={16} aria-hidden="true" />
                  </button>
                ) : null}
                <SettingsButton lang={lang} open={settingsOpen} onToggle={toggleSettings} />
              </span>
              <button type="button" className="chat-x" aria-label={copy(lang, "Close chat", "סגירת הצ'אט")} onClick={close}><X size={18} aria-hidden="true" /></button>
            </header>
            {privateOn && sheetOpen ? (
              <PeopleSheet lang={lang} me={me} participants={participants} botLabel={botLabel} current={audience}
                onChoose={chooseAudience} onClose={() => setSheetOpen(false)} />
            ) : null}
            {settingsOpen ? (
              <SettingsPanel lang={lang} botCopy={bot}
                bot={{ behavior, canEdit: isOrganizer, saving: savingBehavior, failed: behaviorFailed, onChange: changeBehavior }}
                voice={dictationOn ? {
                  silenceSec: dictation.silenceSec, onChangeSilence: dictation.chooseSilence,
                  choice: voiceLang.choice, detected: voiceLang.detected, onChooseLang: voiceLang.choose,
                  unavailable: !dictation.supported ? "unsupported" : dictation.blocked,
                } : null} />
            ) : null}
            <div ref={thread} className="chat-thread" role="log" aria-label={label} onScroll={onThreadScroll}>
              {state.hasEarlier ? (
                <button type="button" className="chat-earlier" disabled={room.loadingEarlier} onClick={earlier}>
                  {room.loadingEarlier ? copy(lang, "Loading…", "טוען…") : copy(lang, "Earlier messages", "הודעות קודמות")}
                </button>
              ) : null}
              {!shown.length ? <p className="chat-empty">{copy(lang, "No messages yet. Say hello!", "עוד אין הודעות. אפשר להתחיל.")}</p> : null}
              <ol className="chat-list">
                {shown.map((entry, index) => entry.kind === "row"
                  ? bubble(entry.row, entry.row.author_kind === "member" && entry.row.author === me, shown[index - 1])
                  : pending(entry.entry, shown[index - 1]))}
              </ol>
              {othersWorking ? (
                <div className="chat-typing" role="status">
                  <span className="chat-av bot" aria-hidden="true">{initials(companionName || "?")}</span>
                  <div className="chat-bubble"><WorkingDots /><span className="chat-sr">{writing}</span></div>
                </div>
              ) : null}
            </div>
            {behind && !atBottom ? (
              <button type="button" className="chat-jump" onClick={toEnd}><ArrowDown size={14} aria-hidden="true" />{copy(lang, "New messages", "הודעות חדשות")}</button>
            ) : null}
            <ChatOrganizerStrip lang={lang} nameOf={nameOf} bot={bot} />
            <form className={`chat-composer${audience ? " is-private" : ""}`} onSubmit={(event) => { event.preventDefault(); submit(); }}>
              {room.lost ? (
                <p className="chat-notice" role="status">
                  {room.lost === 1 ? copy(lang, "1 photo could not be sent, please attach it again.", "תמונה אחת לא נשלחה, צרפו אותה שוב.") : copy(lang, `${room.lost} photos could not be sent, please attach them again.`, `${room.lost} תמונות לא נשלחו, צרפו אותן שוב.`)}
                  {" "}<button type="button" className="chat-link" onClick={room.dismissLost}>{copy(lang, "Dismiss", "סגירה")}</button>
                </p>
              ) : null}
              {slow ? <p className="chat-notice" role="status">{copy(lang, "Too many messages. Wait a moment and try again.", "יותר מדי הודעות. המתינו רגע ונסו שוב.")}</p> : null}
              {jumpMissing ? <p className="chat-notice" role="status">{notFoundLabel(lang)}</p> : null}
              {audience ? <AudienceBar lang={lang} names={audienceNames} onEveryone={() => { chooseAudience(null); field.current?.focus(); }} /> : null}
              {audienceNote ? <p className={audienceNote.visible ? "chat-audience-note" : "chat-sr"} role="status">{audienceNote.text}</p> : null}
              {audience && files.items.length ? <p className="chat-notice" role="status">{removeFilesNote(lang)}</p> : null}
              {replyOn && replying ? <ReplyBar target={replying} lang={lang} onCancel={() => { cancelReply(); field.current?.focus(); }} /> : null}
              <ComposerFiles lang={lang} items={files.items} onRemove={files.remove} />
              <div className="chat-compose-row">
                <AttachButton lang={lang} onPick={files.add} lockedNote={audience ? filesLockedNote(lang) : undefined} />
                <div className="chat-input-wrap">
                  {/* Empty, the box takes the page's direction (a Hebrew page starts at the right); with text it follows the text itself. */}
                  <textarea ref={field} rows={1} maxLength={MAX_TEXT} value={draft} dir={draft ? "auto" : lang === "he" ? "rtl" : "ltr"} className={`chat-input${micShown ? " has-mic" : ""}`}
                    aria-label={copy(lang, "Message", "הודעה")} aria-describedby={[replyOn && replying ? REPLY_TEXT_ID : "", audience ? AUDIENCE_ID : ""].filter(Boolean).join(" ") || undefined}
                    placeholder={audience ? privateInputHint(lang) : copy(lang, "Message the family…", "הודעה למשפחה…")}
                    onChange={onInput} onKeyDown={onKeyDown} onFocus={dictationOn ? prefetchLayout : undefined} />
                  {micShown
                    ? <MicButton lang={lang} phase={dictation.phase} silenceSec={dictation.silenceSec} unavailable={dictation.blocked}
                      onMic={() => { if (dictation.phase !== "idle") dictation.stop(); else dictation.start(); }} />
                    : null}
                </div>
                <button type="submit" className="chat-send" aria-label={copy(lang, "Send", "שליחה")}
                  title={dictationOn && dictation.phase !== "idle" ? copy(lang, "Stop dictating and send", "עצירת ההכתבה ושליחה") : undefined}
                  disabled={audience ? !draft.trim() || files.items.length > 0 : !draft.trim() && !files.sendable.length}><ArrowUp size={18} aria-hidden="true" /></button>
              </div>
              {dictationOn && dictation.error ? <p className="chat-notice" role="alert">{dictation.error}</p> : null}
              {dictationOn && dictation.notice ? <p className="chat-voice-note" role="status">{dictation.notice}</p> : null}
              {dictationOn && dictation.phase !== "idle" ? <p className={dictation.hint || !dictation.listening ? "chat-voice-note" : "chat-sr"} role="status">{voiceStatus(lang, voiceLang.lang, dictation.hint, dictation.silenceSec, dictation.phase)}</p> : null}
              {where.notice ? <p className={`chat-loc-note${where.noticeSoft ? " is-soft" : ""}`} role="status">{where.notice}</p> : null}
            </form>
          </section>
          {folded ? (
            <div className="chat-pill" role="group" aria-label={label}>
              <button type="button" className="chat-pill-main" onClick={unfold}>
                <span className="chat-av bot" aria-hidden="true">{initials(companionName || "?")}</span>
                <span className="chat-pill-line" dir="auto">{folded.line || companionName}</span>
                <em>{copy(lang, "Back to chat", "חזרה לצ'אט")}</em>
              </button>
              <button type="button" className="chat-pill-x" aria-label={copy(lang, "Close chat", "סגירת הצ'אט")} onClick={close}><X size={16} aria-hidden="true" /></button>
            </div>
          ) : null}
        </>
      ) : null}
    </>
  );
}
