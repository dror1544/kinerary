// Dictation for the trip chat: the browser's own speech-to-text (SpeechRecognition / webkitSpeechRecognition), no server and no
// extra cost. Two halves, both here so the composer stays small:
//
//  * which language to listen in (`useVoiceLang`) — the person's own choice in the settings panel (Hebrew or English) wins; on "auto" the
//    browser does not expose the OS keyboard's language, so it is inferred, in this order: what the person last typed, then (Chrome
//    desktop) the keyboard layout, then the last language remembered in this browser, then the site's display language, then the browser's;
//  * the dictation itself (`useDictation`) — continuous with a reconnect while the person means to be listening, interim words shown live
//    and replaced by the final text, words added after what is already typed, a silence stop, a safety stop, and a send that stops first.
//    Results a phone delivers more than once (a phrase again at a new index, or cumulatively) are collapsed (`collapseResults`); a
//    reconnect that is refused or cannot start ends quietly with what was heard kept; the microphone stops when the page is hidden; and
//    every event of the session is written to the dictation log (voice-log.ts), by name and count, never with what was said.
//
// Only Hebrew and English. A recognition session's language is fixed when it starts; the language chosen for a dictation is latched for
// all of it, reconnects included, and a later change applies from the next start.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { logVoice } from "./voice-log";

export type Lang = "he" | "en";
export type VoiceLang = Lang;
/** The member's choice for the dictation language: follow the keyboard (auto), or always Hebrew, or always English. */
export type LangChoice = "auto" | VoiceLang;

const copy = (lang: Lang, en: string, he: string) => (lang === "he" ? he : en);

export const RECOGNITION_LANG: Record<VoiceLang, string> = { he: "he-IL", en: "en-US" };
/**
 * The silence stop is a setting, kept per browser: stop after this many seconds without a word (every word heard restarts the count),
 * or 0 = never by silence, only when the microphone is pressed (or the safety stop below). The same choices as the owner's other project.
 */
export const SILENCE_OPTIONS = [5, 10, 20, 30, 0] as const;
export const DEFAULT_SILENCE_SEC = 10;
export const SILENCE_KEY = "kinerary.voice.silence";

export function readSilence(): number {
  try {
    const raw = window.localStorage.getItem(SILENCE_KEY);
    const value = raw === null || raw.trim() === "" ? NaN : Number(raw); // "" is not 0: only an explicit "0" turns the silence stop off
    return (SILENCE_OPTIONS as readonly number[]).includes(value) ? value : DEFAULT_SILENCE_SEC;
  } catch { return DEFAULT_SILENCE_SEC; }
}
function writeSilence(seconds: number) {
  try { window.localStorage.setItem(SILENCE_KEY, String(seconds)); } catch { /* a private window: this visit only */ }
}
/** A safety stop for a microphone left on by mistake. */
export const MAX_LISTEN_MS = 10 * 60 * 1000;
/** After `stop()` the browser should end the session itself; if it never does, the dictation is closed by hand after this long. */
export const STOP_GRACE_MS = 3000;
/** A session that ends sooner than this with nothing heard is "instant"; `MAX_INSTANT` in a row end the dictation instead of reconnecting forever. */
export const INSTANT_MS = 1000;
export const MAX_INSTANT = 3;
/** The longest message the chat takes; a text set from code does not pass through the textarea's own `maxLength`. */
export const MAX_TEXT = 4000;

/** The last language the person typed in (a memory for "auto"); it is not their choice, and an old value here means "auto". */
export const LANG_KEY = "kinerary.voice.lang";
/** The person's own choice in the settings panel: "he", "en", or absent for "auto". */
export const LANG_CHOICE_KEY = "kinerary.voice.langchoice";
export const HINT_KEY = "kinerary.voice.hint";
/** A reconnect that throws is tried again this many times in all, this long apart, before the dictation ends quietly. */
export const RESTART_TRIES = 3;
export const RESTART_DELAY_MS = 250;
/**
 * A session that shows no sign of life (no `start`, `audiostart`, `speechstart` or result) this long after `start()` is not listening, whatever
 * the button says: it is aborted and tried once more with a fresh instance, and if that is silent too the dictation ends with a note.
 */
export const START_WATCHDOG_MS = 3000;
/** A new session waits for the previous one's `end` (Chrome runs one recognition at a time) at most this long (Chrome has been seen to take a second or more to say `end`), then goes ahead. */
export const DEFER_MS = 1000;

/** Where a dictation is: nothing; asked for but not yet alive; capturing; or told to stop and waiting for the browser's `end`. */
export type Phase = "idle" | "starting" | "listening" | "stopping";

// ── what was typed ──────────────────────────────────────────────────────────────────────────────────────────────

/** The script of the last letter in `text`: Hebrew → "he", Latin → "en". Digits, punctuation, spaces, other scripts → null. */
export function scriptOf(text: string): VoiceLang | null {
  const chars = [...text];
  for (let i = chars.length - 1; i >= 0; i--) {
    const ch = chars[i]!;
    if (!/\p{L}/u.test(ch)) continue; // a digit, a space, punctuation or a vowel point does not decide
    if (/\p{Script=Hebrew}/u.test(ch)) return "he";
    if (/\p{Script=Latin}/u.test(ch)) return "en";
    return null; // a letter of another script: not one of the two languages
  }
  return null;
}

/** The keyboard layout, read from a few letter keys: Chrome on a desktop only. Absent, blocked (an iframe) or rejecting → null. */
export async function layoutLang(): Promise<VoiceLang | null> {
  try {
    const keyboard = (navigator as unknown as { keyboard?: { getLayoutMap?: () => Promise<{ get(code: string): string | undefined }> } }).keyboard;
    if (!keyboard || typeof keyboard.getLayoutMap !== "function") return null;
    const map = await keyboard.getLayoutMap();
    for (const code of ["KeyA", "KeyS", "KeyD", "KeyF"]) {
      const found = scriptOf(String(map.get(code) ?? ""));
      if (found) return found;
    }
  } catch { /* not allowed here, or not there */ }
  return null;
}

function readStored(): VoiceLang | null {
  try {
    const value = window.localStorage.getItem(LANG_KEY);
    return value === "he" || value === "en" ? value : null;
  } catch { return null; }
}
function writeStored(lang: VoiceLang) {
  try { window.localStorage.setItem(LANG_KEY, lang); } catch { /* a private window: this visit only */ }
}

function readChoice(): LangChoice {
  try {
    const value = window.localStorage.getItem(LANG_CHOICE_KEY);
    return value === "he" || value === "en" ? value : "auto";
  } catch { return "auto"; }
}
function writeChoice(choice: LangChoice) {
  try {
    if (choice === "auto") window.localStorage.removeItem(LANG_CHOICE_KEY); else window.localStorage.setItem(LANG_CHOICE_KEY, choice);
  } catch { /* a private window: this visit only */ }
}

function browserLang(): VoiceLang {
  const languages = navigator.languages?.length ? navigator.languages : [navigator.language];
  return languages.some((language) => /^(he|iw)\b/i.test(language ?? "")) ? "he" : "en";
}

/**
 * The language to dictate in. The member's `choice` (settings panel) wins when it is Hebrew or English; on "auto", `typed` (what the
 * person last typed) beats `layout` (the keyboard layout read in the background), which beats what was remembered, the site's language
 * and the browser's. Typing never changes an explicit choice. `detected` is what "auto" gives now, shown beside the choice.
 * `current()` is synchronous on purpose: a dictation must start inside the tap, and nothing may be awaited there.
 */
export function useVoiceLang(site: Lang | undefined) {
  const signals = useRef<{ typed: VoiceLang | null; layout: VoiceLang | null; stored: VoiceLang | null; choice: LangChoice }>({
    typed: null, layout: null, stored: readStored(), choice: readChoice(),
  });
  const siteRef = useRef(site);
  siteRef.current = site;
  const detect = (): VoiceLang => signals.current.typed ?? signals.current.layout ?? signals.current.stored ?? siteRef.current ?? browserLang();
  const resolve = (): VoiceLang => (signals.current.choice === "auto" ? detect() : signals.current.choice);
  const [state, setState] = useState(() => ({ lang: resolve(), detected: detect(), choice: signals.current.choice }));
  const refresh = useCallback(() => setState({ lang: resolve(), detected: detect(), choice: signals.current.choice }), []); // eslint-disable-line react-hooks/exhaustive-deps -- reads refs only
  useEffect(() => { refresh(); }, [site, refresh]);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  return useMemo(() => ({
    lang: state.lang,
    detected: state.detected,
    choice: state.choice,
    /** The language now, read from the refs: for the tap that starts a dictation. */
    current: (): VoiceLang => resolve(),
    /** What the person typed (a key, or the data of an input event). Dictated text never comes through here. */
    noteTyped(text: string | null | undefined) {
      const found = scriptOf(text ?? "");
      if (found && found !== signals.current.typed) {
        signals.current.typed = found;
        writeStored(found);
        refresh();
      }
    },
    /** The settings panel: follow the keyboard, or always Hebrew, or always English. Kept in this browser. */
    choose(next: LangChoice) {
      signals.current.choice = next;
      writeChoice(next);
      refresh();
    },
    /** Read the keyboard layout in the background (the dock opened, the box focused); the answer is cached for the tap. */
    prefetch() {
      void layoutLang().then((found) => {
        if (!alive.current || !found || signals.current.layout === found) return;
        signals.current.layout = found;
        refresh();
      });
    },
  }), [state, refresh]); // eslint-disable-line react-hooks/exhaustive-deps -- reads refs only
}

// ── the recognizer ──────────────────────────────────────────────────────────────────────────────────────────────

/* eslint-disable @typescript-eslint/no-explicit-any */
export type RecognitionCtor = new () => any;

export function recognitionCtor(): RecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const w = window as any;
  return w.SpeechRecognition || w.webkitSpeechRecognition || null;
}

/**
 * An iPhone or iPad web page opened from the Home Screen (an installed web app). Speech recognition has not worked there (it is refused,
 * asks again every time, or stops after a phrase), so dictation is not offered and the keyboard's own microphone is suggested instead.
 * iOS only: an installed app on Android runs in Chrome and dictates normally, so `display-mode: standalone` alone is NOT the test.
 * Read from `navigator.standalone` (Safari's own flag) or the display mode, together with an iOS check (an iPad that says "Macintosh"
 * is told by its touch screen). Cannot be confirmed without a real iPhone: see the carry-forward in the change's handover.
 */
export function isIosStandalone(): boolean {
  if (typeof navigator === "undefined") return false;
  const nav = navigator as unknown as { standalone?: boolean; platform?: string; maxTouchPoints?: number; userAgent?: string };
  const ios = /iPad|iPhone|iPod/.test(nav.userAgent ?? "") || (nav.platform === "MacIntel" && (nav.maxTouchPoints ?? 0) > 1);
  if (!ios) return false;
  const display = typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(display-mode: standalone)").matches;
  return nav.standalone === true || display;
}

export type Unavailable = "unsupported" | "ios-standalone";

/** Why dictation is not on offer, in words that say what to do instead. */
export function dictationUnavailableText(lang: Lang, why: Unavailable): string {
  return why === "ios-standalone"
    ? copy(lang, "Dictation does not work in an app added to the iPhone Home Screen. Use the microphone on your keyboard instead.", "ההכתבה לא עובדת באפליקציה שנוספה למסך הבית באייפון. אפשר להשתמש במיקרופון של המקלדת.")
    : copy(lang, "This browser cannot dictate here. Use the microphone on your keyboard, or type.", "הדפדפן הזה לא יכול להכתיב כאן. אפשר להשתמש במיקרופון של המקלדת, או להקליד.");
}

/** What a recognition error means, in words a person can act on. "" = not an error (a pause, or our own stop). */
export function recognitionErrorText(code: string, lang: Lang): string {
  switch (code) {
    case "no-speech":
    case "aborted":
      return "";
    case "not-allowed":
      return copy(lang, "Microphone access is blocked. Allow the microphone for this site in the browser, then try again.", "הגישה למיקרופון חסומה. מאפשרים מיקרופון לאתר בהגדרות הדפדפן ומנסים שוב.");
    case "service-not-allowed":
      return copy(lang, "The browser's speech service is blocked here (it may be switched off in the phone's settings, or not allowed in an app added to the Home Screen). Use the microphone on your keyboard, or type.", "שירות הדיבור של הדפדפן חסום כאן (אולי הוא כבוי בהגדרות הטלפון, או לא מותר באפליקציה שנוספה למסך הבית). אפשר להשתמש במיקרופון של המקלדת, או להקליד.");
    case "audio-capture":
      return copy(lang, "No microphone was found.", "לא נמצא מיקרופון.");
    case "network":
      return copy(lang, "The speech service could not be reached. Check the connection, or type instead.", "אי אפשר להגיע לשירות הדיבור. בודקים את החיבור, או מקלידים.");
    case "language-not-supported":
      return copy(lang, "This browser cannot dictate in that language. Type instead.", "הדפדפן הזה לא יודע להכתיב בשפה הזאת. אפשר להקליד.");
    default:
      return copy(lang, "Dictation stopped. Try again, or type instead.", "ההכתבה נעצרה. אפשר לנסות שוב, או להקליד.");
  }
}

const startFailed = (lang: Lang) => copy(lang, "Dictation could not start. Try again.", "לא הצלחנו להתחיל להקליט. אפשר לנסות שוב.");
/** A reconnect the phone refused or could not make: what was heard is kept, and the way on is one tap. Not an error. */
const pausedText = (lang: Lang) => copy(lang, "Dictation paused. What you said is in the box; tap the microphone to continue.", "ההכתבה הושהתה. מה שאמרתם נשאר בתיבה; לחצו על המיקרופון כדי להמשיך.");
/** The phone never opened the microphone (twice): not a lit button that does nothing. */
const notStarted = (lang: Lang) => copy(lang, "The microphone didn't start. Tap the microphone to try again.", "המיקרופון לא הופעל. לחצו על המיקרופון כדי לנסות שוב.");
const nothingHeard = (lang: Lang) => copy(lang, "Nothing was heard. Check that the microphone is on and close to you, or type instead.", "לא נשמע כלום. בודקים שהמיקרופון פועל וקרוב אליכם, או מקלידים.");

/** The sentence about where the audio goes: shown on first use and in the microphone's title. Not Google by name: it depends on the browser. */
export const speechServiceNote = (lang: Lang) =>
  copy(lang, "Dictation uses your browser's speech service, which may send the audio to the browser's maker to turn it into text.", "ההכתבה משתמשת בשירות הדיבור של הדפדפן, שעשוי לשלוח את הדיבור ליצרן הדפדפן כדי להפוך אותו לטקסט.");

const join = (a: string, b: string) => (a && b ? `${a.replace(/\s+$/, "")} ${b.replace(/^\s+/, "")}` : a || b);

const squash = (text: string) => text.replace(/\s+/g, " ").trim();
const wordCount = (text: string) => (text ? text.split(" ").length : 0);

/**
 * The phrases of one recognition result list, with the ones a phone delivers twice collapsed. Chrome on Android has been seen to hand over
 * a phrase again at a new index, or cumulatively ("hello", then "hello world" as the next entry): joined as they come, the text doubles.
 * A phrase that begins with the one before it (at a word boundary) replaces it; a phrase equal to the one before it is dropped (only when
 * it is two words or more, so a spoken "no, no" survives). Reading from index 0 each time already makes an identical re-delivery of the
 * whole list harmless; this is for the shapes that are not identical. The cost: two phrases in a row where the second begins with the
 * whole of the first ("yes", then "yes please") read as one, "yes please".
 */
export function collapseResults(parts: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of parts) {
    const text = squash(raw);
    if (!text) continue;
    const previous = out[out.length - 1];
    if (previous !== undefined) {
      if (text === previous) { if (wordCount(text) >= 2) continue; }
      else if (text.startsWith(`${previous} `)) { out[out.length - 1] = text; continue; }
    }
    out.push(text);
  }
  return out;
}

function hintSeen(): boolean {
  try { return window.localStorage.getItem(HINT_KEY) === "1"; } catch { return false; }
}
function markHintSeen() {
  try { window.localStorage.setItem(HINT_KEY, "1"); } catch { /* shown again next visit: harmless */ }
}

type DictationOptions = {
  uiLang: Lang;
  /** The language for a dictation, read at the tap. */
  getLang: () => VoiceLang;
  /** The text in the box now; the words heard are added after it. */
  text: string;
  /** Put text in the box (already within MAX_TEXT). */
  setText: (text: string) => void;
  /** A send was pressed while listening: called with what was heard, once listening has stopped. */
  onSend: (text: string) => void;
  /**
   * The trip's `web_chat_dictation` switch. Only `false` turns dictation off: the browser's recognition is then never looked up, so it
   * is `supported: false`, no `start` can open a session and no microphone permission can be asked. Left out, it means on (the
   * hook's own tests); the chat dock always passes it, from the switch, and a missing switch there is `false`.
   */
  enabled?: boolean;
};

const errorName = (problem: unknown) => (problem && typeof problem === "object" && "name" in problem ? String((problem as { name: unknown }).name) : "error");

/**
 * Press to start, press again to stop. The browser ends a session by itself every so often; while the person still means to be
 * listening it reconnects at once, so long dictation works, but a run of sessions that end instantly with nothing heard stops it.
 * Everything is read from refs, so a late `end` after `stop()` (one more final result can arrive first) still sends what was heard.
 *
 * The button is truthful (`phase`): "starting" from the tap until the session itself shows life (`start`, `audiostart`, `speechstart` or a
 * result), "listening" only then, "stopping" from a stop until the browser's `end`. A session that shows no life within
 * `START_WATCHDOG_MS` is aborted and tried once with a fresh instance; if that is silent too the dictation ends with a note, not a lit
 * button that does nothing. Chrome runs one recognition at a time, so an instance that was told to stop or abort is remembered
 * (`lingering`) until its own `end` arrives, and a new session waits for it (at most `DEFER_MS`) instead of starting beside it.
 * A new instance is made for every session, not one reused: a reused instance must still wait for its `end` before `start()`, and its
 * handlers would have to tell sessions apart by something other than identity; nothing in the model of Chrome in the tests says reuse
 * is more reliable, so what worked is left as it was.
 *
 * A reconnect is not a tap: a phone may refuse it (`not-allowed` without a gesture) or throw on it. Then the dictation ends quietly
 * (`notice`, not `error`), keeps what was heard and says to tap the microphone again. A page that goes to the background stops it.
 */
export function useDictation(options: DictationOptions) {
  const enabled = options.enabled !== false;
  const supported = useMemo(() => enabled && recognitionCtor() !== null, [enabled]);
  const blocked = useMemo<Unavailable | null>(() => (enabled && recognitionCtor() !== null && isIosStandalone() ? "ios-standalone" : null), [enabled]);
  const [phase, setPhase] = useState<Phase>("idle");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [paused, setPaused] = useState(false); // ended by the phone refusing a reconnect: the microphone must stay, the note points at it
  const [hint, setHint] = useState(false);

  const latest = useRef(options);
  latest.current = options;
  const rec = useRef<any>(null);
  const lingering = useRef<any>(null); // an instance told to stop or abort whose `end` has not arrived: the next session waits for it
  const deferred = useRef<(() => void) | null>(null); // the session waiting for `lingering` to end
  const active = useRef(false);   // a dictation is in progress (from the tap to `done`)
  const stopping = useRef(false); // a stop was asked for and the browser has not ended the session yet
  const want = useRef(false);     // the person still means to be listening: reconnect when the browser ends a session
  const base = useRef("");        // what was in the box before this dictation, plus the sessions already finished
  const finals = useRef("");      // final words of the current session
  const interim = useRef("");     // words still being recognised in the current session
  const lang = useRef<VoiceLang>("en");
  const sendAfter = useRef(false);
  const dead = useRef(false);
  const instant = useRef(0);
  const dogTries = useRef(0);     // watchdog retries since a session last showed life
  const heard = useRef(false);    // words arrived in the current session
  const everHeard = useRef(false); // words arrived at any time in this dictation
  const failed = useRef(false);   // an error was shown for this dictation
  const why = useRef("browser");  // what ended it (for the log, and to know whether "nothing was heard" is worth saying)
  const sessions = useRef(0);
  const silence = useRef<ReturnType<typeof setTimeout> | null>(null);
  const safety = useRef<ReturnType<typeof setTimeout> | null>(null);
  const grace = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retry = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dog = useRef<ReturnType<typeof setTimeout> | null>(null);
  const defer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimers = () => {
    for (const timer of [silence, safety, grace, retry, dog, defer]) { if (timer.current) clearTimeout(timer.current); timer.current = null; }
    deferred.current = null;
  };
  const put = (text: string) => latest.current.setText(text.slice(0, MAX_TEXT));
  const settle = () => { base.current = join(base.current, join(finals.current, interim.current)); finals.current = ""; interim.current = ""; };

  /** The dictation is over: the box gets what was heard, and a send waiting on it goes. Safe to call twice. */
  const done = () => {
    if (!active.current) return;
    active.current = false;
    want.current = false;
    stopping.current = false;
    clearTimers();
    if (rec.current) lingering.current = rec.current; // closed by hand: the browser has not said `end`, so the next session waits for it
    rec.current = null;
    settle();
    logVoice(`dictation over (${why.current})`);
    if (dead.current) return;
    setPhase("idle");
    setHint(false);
    const text = base.current.trim().slice(0, MAX_TEXT); // the box and the send get the same, clamped, text
    put(text);
    // A silent end is never silent to the person: nothing heard, by a stop they did not ask for, is said.
    if (!everHeard.current && !failed.current && (why.current === "silence" || why.current === "safety" || why.current === "browser")) setNotice(nothingHeard(latest.current.uiLang));
    const send = sendAfter.current;
    sendAfter.current = false;
    if (send) latest.current.onSend(text);
  };

  const fail = (message: string) => { want.current = false; failed.current = true; setError(message); };

  /** The dictation ends quietly, with what was heard kept, a note and the microphone still drawn: a reconnect the phone refused, or a microphone that never opened. `r` is the live session, if any. */
  const pause = (r?: any, text: (lang: Lang) => string = pausedText) => {
    want.current = false;
    why.current = "paused";
    logVoice("paused: waiting for a tap on the microphone");
    setNotice(text(latest.current.uiLang));
    if (!dead.current) setPaused(true);
    if (!r) { done(); return; }
    if (!grace.current) grace.current = setTimeout(() => { try { r.abort(); } catch { /* over */ } done(); }, STOP_GRACE_MS);
  };

  /**
   * Stop listening (the microphone pressed again, the silence timer, a send, the dock closing): what was heard is kept. The browser
   * ends the session in its own time (`end` can take seconds): the button says "stopping" until then, and a second press of the
   * microphone closes it by hand at once.
   */
  const finish = (reason = "microphone") => {
    if (!active.current) return;
    if (stopping.current) {
      if (reason !== "microphone") return; // already stopping
      logVoice("stop pressed again: closed by hand");
      try { rec.current?.abort(); } catch { /* over */ }
      done();
      return;
    }
    why.current = reason;
    logVoice(`stop requested: ${reason}`);
    want.current = false;
    clearTimers();
    const r = rec.current;
    if (!r) { done(); return; }
    stopping.current = true;
    setPhase("stopping");
    try { r.stop(); } catch { done(); return; } // a normal stop ends with `end`, which calls done()
    if (active.current) {
      grace.current = setTimeout(() => {
        logVoice("stop: the browser never ended the session, closed by hand");
        try { rec.current?.abort(); } catch { /* already over */ }
        done(); // remembers the instance that never ended
      }, STOP_GRACE_MS);
    }
  };

  // The silence stop: counted from the last word, per the setting; 0 = no silence stop at all (the microphone, or the safety stop, ends it).
  const [silenceSec, setSilenceSec] = useState(readSilence);
  const silenceRef = useRef(silenceSec);
  const armSilence = () => {
    if (silence.current) clearTimeout(silence.current);
    silence.current = silenceRef.current > 0 ? setTimeout(() => finish("silence"), silenceRef.current * 1000) : null;
  };
  const chooseSilence = (seconds: number) => {
    if (!(SILENCE_OPTIONS as readonly number[]).includes(seconds)) return;
    silenceRef.current = seconds;
    setSilenceSec(seconds);
    writeSilence(seconds);
    if (active.current && want.current) armSilence(); // a dictation in progress counts from now by the new rule
  };

  /**
   * Run `open` now if no earlier session is still ending; otherwise abort that one and run it when its `end` arrives, or after
   * `DEFER_MS`, whichever is first. (Only a tap needs to start inside the gesture, and a tap starts at once whenever it can.)
   */
  const openWhenFree = (open: () => void) => {
    const old = lingering.current;
    if (!old) { open(); return; }
    logVoice("the previous session has not ended: aborted it, waiting for its end");
    try { old.abort(); } catch { /* over */ }
    const go = () => {
      if (defer.current) clearTimeout(defer.current);
      defer.current = null;
      deferred.current = null;
      if (active.current && !dead.current) open();
    };
    deferred.current = go;
    defer.current = setTimeout(() => {
      logVoice(`the previous session never ended: going ahead after ${DEFER_MS} ms`);
      lingering.current = null;
      go();
    }, DEFER_MS);
  };

  /** Open a recognition session. `reconnect` = the browser ended the last one and the person still means to be listening (not a tap). */
  const session = (reconnect: boolean) => {
    const Ctor = recognitionCtor();
    if (!Ctor) throw new Error("no speech recognition");
    const r = new Ctor();
    const tag = `#${(sessions.current += 1)}`;
    const began = Date.now();
    let live = false; // this session has shown life: it is capturing
    r.lang = RECOGNITION_LANG[lang.current];
    r.continuous = true; // keep listening through pauses
    r.interimResults = true;
    r.maxAlternatives = 1;
    finals.current = "";
    interim.current = "";
    heard.current = false;
    /** `start`, `audiostart`, `speechstart` or a result: the browser is really listening. Only now does the button say so. */
    const alive = () => {
      if (live || rec.current !== r) return;
      live = true;
      if (dog.current) { clearTimeout(dog.current); dog.current = null; }
      dogTries.current = 0;
      setPhase((current) => (current === "starting" ? "listening" : current));
    };
    for (const name of ["start", "audiostart", "speechstart", "speechend", "audioend", "nomatch"]) {
      r[`on${name}`] = () => {
        if (rec.current !== r) return;
        logVoice(`${tag} ${name}`);
        if (name === "start" || name === "audiostart" || name === "speechstart") alive();
      };
    }
    r.onresult = (event: any) => {
      if (rec.current !== r) return;
      alive();
      const finalParts: string[] = [];
      const liveParts: string[] = [];
      for (let i = 0; i < event.results.length; i++) {
        const text = String(event.results[i][0]?.transcript ?? "").trim();
        if (!text) continue;
        if (event.results[i].isFinal) finalParts.push(text); else liveParts.push(text);
      }
      // phrases are joined with a space (browsers do not always begin the next phrase with one), after the repeats are collapsed
      const finalKept = collapseResults(finalParts);
      const liveKept = collapseResults(liveParts);
      const fin = finalKept.reduce(join, "");
      const liveText = liveKept.reduce(join, "");
      const repeated = finalParts.length - finalKept.length + (liveParts.length - liveKept.length);
      logVoice(`${tag} result: ${finalParts.length} final, ${liveParts.length} interim${repeated ? `, ${repeated} repeated collapsed` : ""}`, `result${tag}`);
      finals.current = fin;
      interim.current = liveText;
      heard.current = true;
      everHeard.current = true;
      instant.current = 0;
      put(join(join(base.current, fin), liveText));
      armSilence(); // the silence counts from the last word heard
    };
    r.onerror = (event: any) => {
      if (rec.current !== r) return;
      const code = String(event.error ?? "");
      logVoice(`${tag} error: ${code || "unknown"}`);
      // A reconnect is not a tap: some phones refuse it. Keep what was heard and ask for a tap rather than call it a blocked microphone.
      if (reconnect && (code === "not-allowed" || code === "service-not-allowed")) { pause(r); return; }
      const message = recognitionErrorText(code, latest.current.uiLang);
      if (!message) return; // a pause, or our own stop
      fail(message); // blocked, no microphone, no network: stop, and do not reconnect
      if (!grace.current) grace.current = setTimeout(() => { try { r.abort(); } catch { /* over */ } done(); }, STOP_GRACE_MS);
    };
    r.onend = () => {
      if (lingering.current === r) { // an instance we had already given up on says it is over: the next session may go
        lingering.current = null;
        logVoice(`${tag} ended (it had been aborted)`);
        deferred.current?.();
        return;
      }
      if (rec.current !== r) return; // an old session finishing after a new one began
      rec.current = null;
      settle();
      const ran = Date.now() - began;
      logVoice(`${tag} end after ${(ran / 1000).toFixed(1)}s, ${heard.current ? "words heard" : "nothing heard"}`);
      if (want.current && !dead.current) {
        instant.current = !heard.current && ran < INSTANT_MS ? instant.current + 1 : 0;
        if (instant.current >= MAX_INSTANT) {
          logVoice("gave up: the sessions keep ending at once");
          fail(recognitionErrorText("other", latest.current.uiLang));
          done();
          return;
        }
        restart(0);
        return;
      }
      done();
    };
    rec.current = r;
    logVoice(`${tag} ${reconnect ? "reconnect" : "open"} ${r.lang}`);
    try { r.start(); } catch (problem) { rec.current = null; throw problem; }
    if (live) return;
    // The watchdog: a session that never shows life is not listening, whatever the button says.
    dog.current = setTimeout(() => {
      dog.current = null;
      if (rec.current !== r || live || !active.current) return;
      logVoice(`${tag} watchdog: no start or audiostart in ${START_WATCHDOG_MS / 1000}s, aborted it`);
      rec.current = null;
      lingering.current = r;
      try { r.abort(); } catch { /* over */ }
      if (dogTries.current < 1 && want.current && !dead.current) {
        dogTries.current += 1;
        logVoice("trying once more with a fresh instance");
        openWhenFree(() => {
          try { session(reconnect); } catch (problem) { logVoice(`retry failed: ${errorName(problem)}`); pause(undefined, notStarted); }
        });
        return;
      }
      logVoice("gave up: the microphone did not start");
      pause(undefined, notStarted);
    }, START_WATCHDOG_MS);
  };

  /** Reconnect after the browser ended a session. A phone that throws on it is tried again, a few times, before the dictation pauses. */
  const restart = (attempt: number) => openWhenFree(() => {
    try {
      session(true);
    } catch (problem) {
      const again = attempt + 1 < RESTART_TRIES && want.current && !dead.current;
      logVoice(`reconnect failed: ${errorName(problem)}${again ? ", trying again" : ""}`);
      if (again) { retry.current = setTimeout(() => restart(attempt + 1), RESTART_DELAY_MS); return; }
      pause();
    }
  });

  /** Called from the tap itself (iOS wants the start inside the gesture): nothing is awaited before `r.start()` unless an earlier session is still ending. */
  const start = () => {
    if (!supported || active.current || dead.current) return;
    setError("");
    setNotice("");
    setPaused(false);
    if (blocked) {
      logVoice(`tap: dictation not offered (${blocked})`);
      setError(dictationUnavailableText(latest.current.uiLang, blocked));
      return;
    }
    base.current = latest.current.text;
    lang.current = latest.current.getLang(); // latched for the whole dictation
    want.current = true;
    active.current = true;
    stopping.current = false;
    sendAfter.current = false;
    instant.current = 0;
    dogTries.current = 0;
    everHeard.current = false;
    failed.current = false;
    why.current = "browser";
    logVoice(`tap: start, language ${lang.current}`);
    setPhase("starting"); // asked for; "listening" only when the session shows life
    const armTimers = () => {
      armSilence();
      safety.current = setTimeout(() => finish("safety"), MAX_LISTEN_MS);
      if (!hintSeen()) { setHint(true); markHintSeen(); }
    };
    const couldNotStart = (problem: unknown) => {
      logVoice(`start failed: ${errorName(problem)}`);
      failed.current = true;
      setError(startFailed(latest.current.uiLang));
      done();
    };
    if (lingering.current) {
      // The last session has not said `end` yet (Chrome runs one at a time): abort it and start when it has, or in a moment.
      armTimers();
      openWhenFree(() => { try { session(false); } catch (problem) { couldNotStart(problem); } });
      return;
    }
    try {
      session(false);
    } catch (problem) {
      couldNotStart(problem);
      return;
    }
    armTimers();
  };

  /** Send pressed while listening: stop, then send what was heard. false = not listening, so the caller sends as usual. */
  const stopAndSend = () => {
    if (!active.current) return false;
    sendAfter.current = true;
    finish("send");
    return true;
  };

  /** The person typed while listening: end the dictation at once and leave the box as it is (the typed text is theirs). */
  const interrupt = () => {
    if (!active.current) return;
    logVoice("stop: the person typed");
    active.current = false;
    want.current = false;
    stopping.current = false;
    sendAfter.current = false;
    clearTimers();
    const r = rec.current;
    rec.current = null;
    if (r) { lingering.current = r; try { r.abort(); } catch { /* over */ } } // aborted, not yet ended: the next start waits for its `end`
    setPhase("idle");
    setHint(false);
  };

  // The microphone never outlives the composer: no reconnect, no timer, no state write after unmount.
  useEffect(() => {
    dead.current = false;
    return () => {
      dead.current = true;
      want.current = false;
      active.current = false;
      clearTimers();
      const r = rec.current;
      rec.current = null;
      try { r?.abort(); } catch { /* over */ }
    };
  }, []);

  // A page in the background must not keep a microphone session reconnecting (a phone may chime, and the person cannot see it).
  useEffect(() => {
    const onVisibility = () => { if (document.hidden && active.current) finish("page hidden"); };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- `finish` reads refs and stable setters only

  return {
    supported, blocked, phase, listening: phase === "listening", paused, error, notice, hint, silenceSec, chooseSilence, start,
    /** `reason` is for the log; a click event passed straight through is ignored. */
    stop: (reason?: unknown) => finish(typeof reason === "string" ? reason : "microphone"),
    stopAndSend, interrupt, clearError: () => { setError(""); setNotice(""); setPaused(false); },
  };
}
