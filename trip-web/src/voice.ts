// Dictation for the trip chat: the browser's own speech-to-text (SpeechRecognition / webkitSpeechRecognition), no server and no
// extra cost. Two halves, both here so the composer stays small:
//
//  * which language to listen in (`useVoiceLang`) — browsers do not expose the OS keyboard's language, so it is inferred, in this order:
//    what the person last typed or chose with the tag, then (Chrome desktop) the keyboard layout, then the last language remembered in this
//    browser, then the site's display language, then the browser's;
//  * the dictation itself (`useDictation`) — continuous with a reconnect while the person means to be listening, interim words shown live
//    and replaced by the final text, words added after what is already typed, a silence stop, a safety stop, and a send that stops first.
//
// Only Hebrew and English. A recognition session's language is fixed when it starts; the language chosen for a dictation is latched for
// all of it, reconnects included, and a later change applies from the next start.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

export type Lang = "he" | "en";
export type VoiceLang = Lang;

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

export const LANG_KEY = "kinerary.voice.lang";
export const HINT_KEY = "kinerary.voice.hint";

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

function browserLang(): VoiceLang {
  const languages = navigator.languages?.length ? navigator.languages : [navigator.language];
  return languages.some((language) => /^(he|iw)\b/i.test(language ?? "")) ? "he" : "en";
}

/**
 * The language to dictate in. `typed` is the latest of what the person typed and what they chose with the tag (a later signal replaces
 * an earlier one, so the tag wins until they type in the other script again); `layout` is the keyboard layout read in the background.
 * `current()` is synchronous on purpose: a dictation must start inside the tap, and nothing may be awaited there.
 */
export function useVoiceLang(site: Lang | undefined) {
  const signals = useRef<{ typed: VoiceLang | null; layout: VoiceLang | null; stored: VoiceLang | null }>({ typed: null, layout: null, stored: readStored() });
  const siteRef = useRef(site);
  siteRef.current = site;
  const resolve = (): VoiceLang => signals.current.typed ?? signals.current.layout ?? signals.current.stored ?? siteRef.current ?? browserLang();
  const [lang, setLang] = useState<VoiceLang>(resolve);
  const refresh = useCallback(() => setLang(resolve()), []); // eslint-disable-line react-hooks/exhaustive-deps -- reads refs only
  useEffect(() => { refresh(); }, [site, refresh]);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const set = useCallback((next: VoiceLang) => {
    signals.current.typed = next;
    writeStored(next);
    refresh();
  }, [refresh]);

  return useMemo(() => ({
    lang,
    /** The language now, read from the refs: for the tap that starts a dictation. */
    current: (): VoiceLang => resolve(),
    /** What the person typed (a key, or the data of an input event). Dictated text never comes through here. */
    noteTyped(text: string | null | undefined) {
      const found = scriptOf(text ?? "");
      if (found && found !== signals.current.typed) set(found);
    },
    /** The tag tapped: the other language for the next dictation. */
    toggle() { set(resolve() === "he" ? "en" : "he"); },
    /** Read the keyboard layout in the background (the dock opened, the box focused); the answer is cached for the tap. */
    prefetch() {
      void layoutLang().then((found) => {
        if (!alive.current || !found || signals.current.layout === found) return;
        signals.current.layout = found;
        refresh();
      });
    },
  }), [lang, set, refresh]);
}

// ── the recognizer ──────────────────────────────────────────────────────────────────────────────────────────────

/* eslint-disable @typescript-eslint/no-explicit-any */
export type RecognitionCtor = new () => any;

export function recognitionCtor(): RecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const w = window as any;
  return w.SpeechRecognition || w.webkitSpeechRecognition || null;
}

/** What a recognition error means, in words a person can act on. "" = not an error (a pause, or our own stop). */
export function recognitionErrorText(code: string, lang: Lang): string {
  switch (code) {
    case "no-speech":
    case "aborted":
      return "";
    case "not-allowed":
    case "service-not-allowed":
      return copy(lang, "Microphone access is blocked. Allow the microphone for this site in the browser, then try again.", "הגישה למיקרופון חסומה. מאפשרים מיקרופון לאתר בהגדרות הדפדפן ומנסים שוב.");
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

/** The sentence about where the audio goes: shown on first use and in the microphone's title. Not Google by name: it depends on the browser. */
export const speechServiceNote = (lang: Lang) =>
  copy(lang, "Dictation uses your browser's speech service, which may send the audio to the browser's maker to turn it into text.", "ההכתבה משתמשת בשירות הדיבור של הדפדפן, שעשוי לשלוח את הדיבור ליצרן הדפדפן כדי להפוך אותו לטקסט.");

const join = (a: string, b: string) => (a && b ? `${a.replace(/\s+$/, "")} ${b.replace(/^\s+/, "")}` : a || b);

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
};

/**
 * Press to start, press again to stop. The browser ends a session by itself every so often; while the person still means to be
 * listening it reconnects at once, so long dictation works, but a run of sessions that end instantly with nothing heard stops it.
 * Everything is read from refs, so a late `end` after `stop()` (one more final result can arrive first) still sends what was heard.
 */
export function useDictation(options: DictationOptions) {
  const [supported] = useState(() => recognitionCtor() !== null);
  const [listening, setListening] = useState(false);
  const [error, setError] = useState("");
  const [hint, setHint] = useState(false);

  const latest = useRef(options);
  latest.current = options;
  const rec = useRef<any>(null);
  const active = useRef(false);   // a dictation is in progress (from the tap to `done`)
  const want = useRef(false);     // the person still means to be listening: reconnect when the browser ends a session
  const base = useRef("");        // what was in the box before this dictation, plus the sessions already finished
  const finals = useRef("");      // final words of the current session
  const interim = useRef("");     // words still being recognised in the current session
  const lang = useRef<VoiceLang>("en");
  const sendAfter = useRef(false);
  const dead = useRef(false);
  const instant = useRef(0);
  const heard = useRef(false);
  const startedAt = useRef(0);
  const silence = useRef<ReturnType<typeof setTimeout> | null>(null);
  const safety = useRef<ReturnType<typeof setTimeout> | null>(null);
  const grace = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimers = () => {
    for (const timer of [silence, safety, grace]) { if (timer.current) clearTimeout(timer.current); timer.current = null; }
  };
  const put = (text: string) => latest.current.setText(text.slice(0, MAX_TEXT));
  const settle = () => { base.current = join(base.current, join(finals.current, interim.current)); finals.current = ""; interim.current = ""; };

  /** The dictation is over: the box gets what was heard, and a send waiting on it goes. Safe to call twice. */
  const done = () => {
    if (!active.current) return;
    active.current = false;
    want.current = false;
    clearTimers();
    rec.current = null;
    settle();
    if (dead.current) return;
    setListening(false);
    setHint(false);
    const text = base.current.trim().slice(0, MAX_TEXT); // the box and the send get the same, clamped, text
    put(text);
    const send = sendAfter.current;
    sendAfter.current = false;
    if (send) latest.current.onSend(text);
  };

  const fail = (message: string) => { want.current = false; setError(message); };

  /** Stop listening (the microphone pressed again, the silence timer, a send, the dock closing): what was heard is kept. */
  const finish = () => {
    if (!active.current) return;
    want.current = false;
    clearTimers();
    const r = rec.current;
    if (!r) { done(); return; }
    try { r.stop(); } catch { done(); return; } // a normal stop ends with `end`, which calls done()
    if (active.current) {
      grace.current = setTimeout(() => {
        const stuck = rec.current;
        rec.current = null;
        try { stuck?.abort(); } catch { /* already over */ }
        done();
      }, STOP_GRACE_MS);
    }
  };

  // The silence stop: counted from the last word, per the setting; 0 = no silence stop at all (the microphone, or the safety stop, ends it).
  const [silenceSec, setSilenceSec] = useState(readSilence);
  const silenceRef = useRef(silenceSec);
  const armSilence = () => {
    if (silence.current) clearTimeout(silence.current);
    silence.current = silenceRef.current > 0 ? setTimeout(finish, silenceRef.current * 1000) : null;
  };
  const chooseSilence = (seconds: number) => {
    if (!(SILENCE_OPTIONS as readonly number[]).includes(seconds)) return;
    silenceRef.current = seconds;
    setSilenceSec(seconds);
    writeSilence(seconds);
    if (active.current && want.current) armSilence(); // a dictation in progress counts from now by the new rule
  };

  const session = () => {
    const Ctor = recognitionCtor();
    if (!Ctor) throw new Error("no speech recognition");
    const r = new Ctor();
    r.lang = RECOGNITION_LANG[lang.current];
    r.continuous = true; // keep listening through pauses
    r.interimResults = true;
    r.maxAlternatives = 1;
    finals.current = "";
    interim.current = "";
    heard.current = false;
    startedAt.current = Date.now();
    r.onresult = (event: any) => {
      if (rec.current !== r) return;
      let fin = "";
      let live = "";
      for (let i = 0; i < event.results.length; i++) {
        const text = String(event.results[i][0]?.transcript ?? "").trim();
        if (!text) continue;
        // phrases are joined with a space: browsers do not always begin the next phrase with one
        if (event.results[i].isFinal) fin = join(fin, text); else live = join(live, text);
      }
      finals.current = fin;
      interim.current = live;
      heard.current = true;
      instant.current = 0;
      put(join(join(base.current, fin), live));
      armSilence(); // the silence counts from the last word heard
    };
    r.onerror = (event: any) => {
      if (rec.current !== r) return;
      const message = recognitionErrorText(String(event.error ?? ""), latest.current.uiLang);
      if (!message) return; // a pause, or our own stop
      fail(message); // blocked, no microphone, no network: stop, and do not reconnect
      if (!grace.current) grace.current = setTimeout(() => { try { r.abort(); } catch { /* over */ } done(); }, STOP_GRACE_MS);
    };
    r.onend = () => {
      if (rec.current !== r) return; // an old session finishing after a new one began
      rec.current = null;
      settle();
      if (want.current && !dead.current) {
        instant.current = !heard.current && Date.now() - startedAt.current < INSTANT_MS ? instant.current + 1 : 0;
        if (instant.current >= MAX_INSTANT) { fail(recognitionErrorText("other", latest.current.uiLang)); done(); return; }
        try { session(); } catch { fail(startFailed(latest.current.uiLang)); done(); }
        return;
      }
      done();
    };
    rec.current = r;
    try { r.start(); } catch (problem) { rec.current = null; throw problem; }
  };

  /** Called from the tap itself (iOS wants the start inside the gesture): nothing is awaited before `r.start()`. */
  const start = () => {
    if (!supported || active.current || dead.current) return;
    setError("");
    base.current = latest.current.text;
    lang.current = latest.current.getLang(); // latched for the whole dictation
    want.current = true;
    active.current = true;
    sendAfter.current = false;
    instant.current = 0;
    try {
      session();
    } catch {
      want.current = false;
      active.current = false;
      setError(startFailed(latest.current.uiLang));
      return;
    }
    setListening(true);
    armSilence();
    safety.current = setTimeout(finish, MAX_LISTEN_MS);
    if (!hintSeen()) { setHint(true); markHintSeen(); }
  };

  /** Send pressed while listening: stop, then send what was heard. false = not listening, so the caller sends as usual. */
  const stopAndSend = () => {
    if (!active.current) return false;
    sendAfter.current = true;
    finish();
    return true;
  };

  /** The person typed while listening: end the dictation at once and leave the box as it is (the typed text is theirs). */
  const interrupt = () => {
    if (!active.current) return;
    active.current = false;
    want.current = false;
    sendAfter.current = false;
    clearTimers();
    const r = rec.current;
    rec.current = null;
    try { r?.abort(); } catch { /* over */ }
    setListening(false);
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

  return { supported, listening, error, hint, silenceSec, chooseSilence, start, stop: finish, stopAndSend, interrupt, clearError: () => setError("") };
}
