/**
 * Dictation in the trip chat (voice.ts, voice-controls.tsx): which language it listens in, and how it listens. The ChatDock half (the
 * microphone in the composer, closing the dock, sending) is in ChatDock.test.tsx.
 *
 * The browser's recognition is a fake with the same events as Chrome's: interim results that become final, `end` at the browser's
 * will, an `end` that arrives a moment after `stop()` (possibly after one more final result), and errors by code.
 */
import { useState } from "react";
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ComponentProps } from "react";
import {
  DEFAULT_SILENCE_SEC, DEFER_MS, HINT_KEY, INSTANT_MS, START_WATCHDOG_MS, LANG_CHOICE_KEY, LANG_KEY, MAX_LISTEN_MS, MAX_TEXT, RESTART_DELAY_MS, RESTART_TRIES, SILENCE_KEY, SILENCE_OPTIONS,
  STOP_GRACE_MS, collapseResults, dictationUnavailableText, isIosStandalone, layoutLang, readSilence, recognitionErrorText, scriptOf, useDictation, useVoiceLang,
  type Lang,
} from "./voice";
import { MicButton, VoiceSettings, voiceStatus } from "./voice-controls";
import { LOG_LINES, clearVoiceLog, formatLine, logVoice, voiceLog } from "./voice-log";

const SILENCE_MS = DEFAULT_SILENCE_SEC * 1000;

/* eslint-disable @typescript-eslint/no-explicit-any */
class FakeRecognition {
  static sessions: FakeRecognition[] = [];
  /** How `stop()` ends: at once (the reference fake), or later like a real browser, optionally with one more final result first. */
  static stopMode: "sync" | "later" | "never" = "sync";
  static lateFinal: string | null = null;
  lang = ""; interimResults = false; continuous = false; maxAlternatives = 0;
  onresult: ((event: any) => void) | null = null;
  onerror: ((event: any) => void) | null = null;
  onstart: (() => void) | null = null; onaudiostart: (() => void) | null = null; onspeechstart: (() => void) | null = null;
  onend: (() => void) | null = null;
  results: any[] = [];
  start = vi.fn(() => { FakeRecognition.sessions.push(this); this.opened(); });
  abort = vi.fn();
  stop = vi.fn(() => {
    if (FakeRecognition.stopMode === "sync") this.onend?.();
    else if (FakeRecognition.stopMode === "later") setTimeout(() => { if (FakeRecognition.lateFinal) this.hear(FakeRecognition.lateFinal, true); this.onend?.(); }, 300);
  });
  /** The browser hears words: interim first, then the same words final. */
  hear(text: string, final: boolean) {
    const result = Object.assign([{ transcript: text }], { isFinal: final });
    if (this.results.length && !this.results[this.results.length - 1].isFinal) this.results[this.results.length - 1] = result;
    else this.results.push(result);
    this.onresult?.({ results: this.results, resultIndex: this.results.length - 1 });
  }
  endByBrowser() { this.onend?.(); }
  /** What Chrome does a moment after `start()`: the session begins and the microphone opens. A model of a phone that stays silent turns this off. */
  static announce = true;
  opened() { if (FakeRecognition.announce) { this.onstart?.(); this.onaudiostart?.(); } }
}
const current = () => FakeRecognition.sessions[FakeRecognition.sessions.length - 1]!;

type Keyboard = { getLayoutMap?: () => Promise<{ get(code: string): string | undefined }> };
function setKeyboard(keyboard: Keyboard | undefined) {
  Object.defineProperty(navigator, "keyboard", { configurable: true, value: keyboard });
}
const layout = (a: string, s = "", d = "", f = "") => async () => ({ get: (code: string) => ({ KeyA: a, KeyS: s, KeyD: d, KeyF: f } as Record<string, string>)[code] });

beforeEach(() => {
  FakeRecognition.sessions = [];
  FakeRecognition.stopMode = "sync";
  FakeRecognition.lateFinal = null;
  FakeRecognition.announce = true;
  clearVoiceLog();
  (window as any).SpeechRecognition = FakeRecognition;
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  delete (window as any).SpeechRecognition;
  delete (window as any).webkitSpeechRecognition;
  delete (navigator as any).keyboard;
});

describe("which script was typed", () => {
  it("Hebrew letters → he, Latin letters → en, and what is not a letter of either decides nothing", () => {
    expect(scriptOf("שלום")).toBe("he");
    expect(scriptOf("hello")).toBe("en");
    expect(scriptOf("café")).toBe("en");
    expect(scriptOf("שלום hello")).toBe("en"); // the last letter decides
    expect(scriptOf("hello שלום")).toBe("he");
    expect(scriptOf("12345")).toBeNull();
    expect(scriptOf("  .,!?-")).toBeNull();
    expect(scriptOf("")).toBeNull();
    expect(scriptOf("שלום 123 ?!")).toBe("he"); // digits and punctuation after the word do not change it
    expect(scriptOf("hello 123")).toBe("en");
    expect(scriptOf("שָׁלוֹם")).toBe("he"); // vowel points are not letters
    expect(scriptOf("привет")).toBeNull(); // another script: neither language
  });
});

describe("the keyboard layout (Chrome on a desktop)", () => {
  it("a Hebrew layout → he, a Latin layout → en", async () => {
    setKeyboard({ getLayoutMap: layout("ש") });
    expect(await layoutLang()).toBe("he");
    setKeyboard({ getLayoutMap: layout("a") });
    expect(await layoutLang()).toBe("en");
  });
  it("tries the next letter key when the first is not a letter", async () => {
    setKeyboard({ getLayoutMap: layout("1", "ד") });
    expect(await layoutLang()).toBe("he");
  });
  it("is absent, has no getLayoutMap, rejects (blocked in an iframe) or throws → null, never an error", async () => {
    expect(await layoutLang()).toBeNull();
    setKeyboard({});
    expect(await layoutLang()).toBeNull();
    setKeyboard({ getLayoutMap: () => Promise.reject(new DOMException("blocked", "SecurityError")) });
    expect(await layoutLang()).toBeNull();
    setKeyboard({ getLayoutMap: () => { throw new Error("nope"); } });
    expect(await layoutLang()).toBeNull();
    setKeyboard({ getLayoutMap: layout("ش") }); // Arabic: not one of the two
    expect(await layoutLang()).toBeNull();
  });
});

describe("the language chosen for the next dictation", () => {
  it("with nothing to go on it is the site's language", () => {
    expect(renderHook(() => useVoiceLang("he")).result.current.lang).toBe("he");
    expect(renderHook(() => useVoiceLang("en")).result.current.lang).toBe("en");
  });

  it("with no site language it is the browser's", () => {
    const languages = vi.spyOn(navigator, "languages", "get").mockReturnValue(["he-IL", "en-US"]);
    expect(renderHook(() => useVoiceLang(undefined)).result.current.lang).toBe("he");
    languages.mockReturnValue(["fr-FR"]);
    expect(renderHook(() => useVoiceLang(undefined)).result.current.lang).toBe("en");
    languages.mockRestore();
  });

  it("the layout beats the site's language when nothing was typed, and is read in the background", async () => {
    setKeyboard({ getLayoutMap: layout("ש") });
    const { result } = renderHook(() => useVoiceLang("en"));
    expect(result.current.lang).toBe("en"); // nothing awaited at first
    await act(async () => { result.current.prefetch(); });
    expect(result.current.lang).toBe("he");
    expect(result.current.current()).toBe("he");
  });

  it("a layout that cannot be read leaves the site's language", async () => {
    setKeyboard({ getLayoutMap: () => Promise.reject(new Error("blocked")) });
    const { result } = renderHook(() => useVoiceLang("he"));
    await act(async () => { result.current.prefetch(); });
    expect(result.current.lang).toBe("he");
  });

  it("what was typed beats the layout, the site's language and what was remembered, and is remembered", async () => {
    localStorage.setItem(LANG_KEY, "en");
    setKeyboard({ getLayoutMap: layout("a") });
    const { result } = renderHook(() => useVoiceLang("en"));
    await act(async () => { result.current.prefetch(); });
    act(() => result.current.noteTyped("ש"));
    expect(result.current.lang).toBe("he");
    expect(localStorage.getItem(LANG_KEY)).toBe("he");
    act(() => result.current.noteTyped("7"));
    act(() => result.current.noteTyped("!"));
    act(() => result.current.noteTyped(null));
    expect(result.current.lang).toBe("he"); // digits, punctuation and nothing do not change it
    act(() => result.current.noteTyped("k"));
    expect(result.current.lang).toBe("en");
    expect(localStorage.getItem(LANG_KEY)).toBe("en");
  });

  it("a layout read after the person typed does not override what they typed", async () => {
    setKeyboard({ getLayoutMap: layout("a") });
    const { result } = renderHook(() => useVoiceLang("en"));
    act(() => result.current.noteTyped("ש"));
    await act(async () => { result.current.prefetch(); });
    expect(result.current.lang).toBe("he");
  });

  it("what was remembered in this browser beats the site's language, and the layout beats what was remembered", async () => {
    localStorage.setItem(LANG_KEY, "he");
    const first = renderHook(() => useVoiceLang("en"));
    expect(first.result.current.lang).toBe("he");
    setKeyboard({ getLayoutMap: layout("a") });
    await act(async () => { first.result.current.prefetch(); });
    expect(first.result.current.lang).toBe("en");
  });

  it("a storage that refuses (a private window) does not break it", () => {
    const get = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("denied"); });
    const set = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("denied"); });
    const { result } = renderHook(() => useVoiceLang("en"));
    act(() => result.current.noteTyped("ש"));
    expect(result.current.lang).toBe("he");
    get.mockRestore(); set.mockRestore();
  });

  it("an explicit choice (settings panel) always wins and typing never changes it; 'auto' goes back to following what was typed, and shows what it detected", () => {
    const { result } = renderHook(() => useVoiceLang("en"));
    expect(result.current.choice).toBe("auto");
    act(() => result.current.noteTyped("a"));
    act(() => result.current.choose("he"));
    expect(result.current.lang).toBe("he");
    expect(result.current.current()).toBe("he");
    expect(result.current.detected).toBe("en"); // what "auto" would say, shown beside the choice
    act(() => result.current.noteTyped("k")); // typing in the other script does not override an explicit choice
    expect(result.current.lang).toBe("he");
    act(() => result.current.choose("en"));
    act(() => result.current.noteTyped("ד"));
    expect(result.current.lang).toBe("en");
    expect(result.current.detected).toBe("he");
    act(() => result.current.choose("auto"));
    expect(result.current.lang).toBe("he"); // back to what was last typed
  });

  it("the choice is kept in this browser under its own key; the old 'last typed' memory is never read as a choice", () => {
    localStorage.setItem(LANG_KEY, "he"); // what older versions kept when the tag was tapped: it is "auto"'s memory now
    const first = renderHook(() => useVoiceLang("en"));
    expect(first.result.current.choice).toBe("auto");
    act(() => first.result.current.choose("en"));
    expect(localStorage.getItem(LANG_CHOICE_KEY)).toBe("en");
    expect(localStorage.getItem(LANG_KEY)).toBe("he");
    cleanup();
    const second = renderHook(() => useVoiceLang("he"));
    expect(second.result.current.choice).toBe("en");
    expect(second.result.current.lang).toBe("en");
    act(() => second.result.current.choose("auto"));
    expect(localStorage.getItem(LANG_CHOICE_KEY)).toBeNull();
  });

  it("the site changing its language moves the default, but not what was typed", () => {
    const { result, rerender } = renderHook(({ site }: { site: Lang }) => useVoiceLang(site), { initialProps: { site: "en" as Lang } });
    rerender({ site: "he" });
    expect(result.current.lang).toBe("he");
    act(() => result.current.noteTyped("a"));
    rerender({ site: "he" });
    expect(result.current.lang).toBe("en");
  });
});

describe("the labels", () => {
  const draw = (lang: Lang, listening = false) => render(<MicButton lang={lang} phase={listening ? "listening" : "idle"} silenceSec={10} onMic={() => {}} />);
  const settings = (lang: Lang, props: Partial<ComponentProps<typeof VoiceSettings>> = {}) => render(
    <VoiceSettings lang={lang} silenceSec={10} onChangeSilence={() => {}} choice="auto" detected="he" onChooseLang={() => {}} unavailable={null} {...props} />);

  it("the microphone is one button, with no language tag and no gear beside it, labelled in both languages", () => {
    draw("en");
    expect(screen.getAllByRole("button")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Dictate a message" })).toHaveAttribute("aria-pressed", "false");
    cleanup();
    draw("he");
    expect(screen.getAllByRole("button")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "הכתבת הודעה" })).toHaveAttribute("aria-pressed", "false");
  });

  it("the language is chosen in the settings panel: automatic, Hebrew, English; the detected language is shown; the choice is reported", () => {
    const onChooseLang = vi.fn();
    settings("en", { onChooseLang, detected: "he" });
    const select = screen.getByRole("combobox", { name: "Dictation language" });
    expect(select).toHaveValue("auto");
    expect([...select.querySelectorAll("option")].map((option) => option.textContent)).toEqual(["Automatic (from your keyboard)", "Hebrew", "English"]);
    expect(screen.getByText(/Detected now: Hebrew/)).toBeInTheDocument();
    fireEvent.change(select, { target: { value: "en" } });
    expect(onChooseLang).toHaveBeenCalledWith("en");
    cleanup();
    settings("he", { choice: "en", detected: "he" });
    expect(screen.getByRole("combobox", { name: "שפת ההכתבה" })).toHaveValue("en");
    expect([...screen.getByRole("combobox", { name: "שפת ההכתבה" }).querySelectorAll("option")].map((option) => option.textContent)).toEqual(["אוטומטי (לפי המקלדת)", "עברית", "אנגלית"]);
    expect(screen.getByText(/תמיד באנגלית/)).toBeInTheDocument();
  });

  it("where dictation cannot work the panel says why and what to use instead, in both languages", () => {
    settings("en", { unavailable: "ios-standalone" });
    expect(screen.getByText(/does not work in an app added to the iPhone Home Screen\. Use the microphone on your keyboard/)).toBeInTheDocument();
    cleanup();
    settings("he", { unavailable: "unsupported" });
    expect(screen.getByText(/אפשר להשתמש במיקרופון של המקלדת/)).toBeInTheDocument();
  });

  it("the microphone's title says where the audio goes, in both languages; listening it says how it stops", () => {
    draw("en");
    expect(screen.getByRole("button", { name: "Dictate a message" }).title).toMatch(/uses your browser's speech service/);
    cleanup();
    draw("he");
    expect(screen.getByRole("button", { name: "הכתבת הודעה" }).title).toMatch(/שירות הדיבור של הדפדפן/);
    cleanup();
    draw("en", true);
    const stop = screen.getByRole("button", { name: "Stop dictating" });
    expect(stop).toHaveAttribute("aria-pressed", "true");
    expect(stop.title).toMatch(/stops after 10 seconds of silence/);
  });

  it("the status line names the language and which stop applies, and carries the speech-service sentence only on first use", () => {
    expect(voiceStatus("en", "he", false, 10)).toBe("Listening in Hebrew. It stops after 10 seconds of silence, or when you tap the microphone.");
    expect(voiceStatus("he", "en", false, 5)).toBe("מקשיב באנגלית. זה נעצר אחרי 5 שניות של שקט, או כשלוחצים על המיקרופון.");
    expect(voiceStatus("en", "en", false, 0)).toBe("Listening in English. It stops only when you tap the microphone (or after 10 minutes).");
    expect(voiceStatus("en", "en", true, 10)).toMatch(/^Listening in English\. It stops after 10 seconds.* Dictation uses your browser's speech service/);
  });

  it("a microphone that cannot work here stays on the line, says why on a tap (not by being silent), and is marked unavailable", () => {
    render(<MicButton lang="en" phase="idle" silenceSec={10} unavailable="ios-standalone" onMic={() => {}} />);
    const mic = screen.getByRole("button", { name: "Dictate a message" });
    expect(mic).toHaveAttribute("aria-disabled", "true");
    expect(mic).toHaveClass("is-unavailable");
    expect(mic.title).toMatch(/iPhone Home Screen/);
  });

  it("the settings panel offers 5, 10, 20, 30 seconds and 'only when I press the microphone', in both languages", () => {
    const onChange = vi.fn();
    settings("en", { silenceSec: 20, onChangeSilence: onChange });
    const select = screen.getByRole("combobox", { name: "Stop listening" });
    expect(select).toHaveValue("20");
    expect([...select.querySelectorAll("option")].map((option) => option.textContent)).toEqual([
      "After 5 seconds of silence", "After 10 seconds of silence", "After 20 seconds of silence", "After 30 seconds of silence", "Only when I press the microphone",
    ]);
    fireEvent.change(select, { target: { value: "0" } });
    expect(onChange).toHaveBeenCalledWith(0);
    expect(screen.getByText("Dictation always stops after 10 minutes.")).toBeInTheDocument();
    cleanup();
    settings("he", { silenceSec: 0, onChangeSilence: onChange });
    expect(screen.getByRole("combobox", { name: "הפסקת ההאזנה" })).toHaveValue("0");
    expect(screen.getByRole("option", { name: "רק כשאני לוחץ על המיקרופון" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "אחרי 30 שניות של שקט" })).toBeInTheDocument();
  });

  it("the error texts are in the page's language, and a pause or our own stop is no error", () => {
    expect(recognitionErrorText("not-allowed", "en")).toMatch(/Microphone access is blocked/);
    expect(recognitionErrorText("not-allowed", "he")).toMatch(/חסומה/);
    expect(recognitionErrorText("service-not-allowed", "en")).toMatch(/blocked/);
    expect(recognitionErrorText("audio-capture", "en")).toBe("No microphone was found.");
    expect(recognitionErrorText("network", "he")).toMatch(/שירות הדיבור/);
    expect(recognitionErrorText("language-not-supported", "en")).toMatch(/cannot dictate in that language/);
    expect(recognitionErrorText("whatever", "en")).toMatch(/Dictation stopped/);
    expect(recognitionErrorText("no-speech", "en")).toBe("");
    expect(recognitionErrorText("aborted", "en")).toBe("");
  });
});

// ── dictation ───────────────────────────────────────────────────────────────────────────────────────────────────

function Box({ onSend = vi.fn(), initial = "", ui = "en", site = ui }: { onSend?: (text: string) => void; initial?: string; ui?: Lang; site?: Lang }) {
  const [value, setValue] = useState(initial);
  const voice = useVoiceLang(site);
  const dictation = useDictation({ uiLang: ui, getLang: voice.current, text: value, setText: setValue, onSend });
  const [settings, setSettings] = useState(false);
  return (
    <>
      <textarea aria-label="Message" value={value}
        onChange={(event) => { dictation.interrupt(); voice.noteTyped((event.nativeEvent as InputEvent).data); setValue(event.target.value); }} />
      {dictation.supported
        ? <MicButton lang={ui} phase={dictation.phase} silenceSec={dictation.silenceSec} unavailable={dictation.blocked}
          onMic={dictation.phase !== "idle" ? dictation.stop : dictation.start} />
        : null}
      {/* stands in for the gear in the dock's header (chat-settings.tsx) */}
      <button type="button" aria-label="Dictation settings" aria-expanded={settings} onClick={() => setSettings(!settings)} />
      {settings
        ? <VoiceSettings lang={ui} silenceSec={dictation.silenceSec} onChangeSilence={dictation.chooseSilence} choice={voice.choice} detected={voice.detected}
          onChooseLang={voice.choose} unavailable={!dictation.supported ? "unsupported" : dictation.blocked} />
        : null}
      <button type="button" onClick={() => { if (!dictation.stopAndSend()) onSend(value); }}>Send</button>
      <div data-testid="value">{value}</div>
      <p data-testid="voice-lang">{voice.lang}</p>
      {dictation.error ? <p role="alert">{dictation.error}</p> : null}
      {dictation.notice ? <p data-testid="notice">{dictation.notice}</p> : null}
      {dictation.phase !== "idle" ? <p role="status">{voiceStatus(ui, voice.lang, dictation.hint, dictation.silenceSec, dictation.phase)}</p> : null}
    </>
  );
}
const value = () => screen.getByTestId("value").textContent;
const mic = () => screen.getByRole("button", { name: "Dictate a message" });
const stopMic = () => screen.getByRole("button", { name: "Stop dictating" });

describe("no speech recognition in the browser (Firefox)", () => {
  it("draws no microphone, and the settings panel says why and what to use instead; typing still works", () => {
    delete (window as any).SpeechRecognition;
    render(<Box />);
    expect(screen.queryByRole("button", { name: "Dictate a message" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Dictation settings" }));
    expect(screen.getByText(/This browser cannot dictate here\. Use the microphone on your keyboard/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "typed" } });
    expect(value()).toBe("typed");
  });

  it("the webkit-prefixed constructor (Safari, iOS) counts", () => {
    delete (window as any).SpeechRecognition;
    (window as any).webkitSpeechRecognition = FakeRecognition;
    render(<Box />);
    fireEvent.click(mic());
    expect(FakeRecognition.sessions).toHaveLength(1);
  });
});

describe("dictating", () => {
  it("starts inside the tap, with nothing awaited, even while the keyboard layout is still being read (iOS wants the gesture)", () => {
    setKeyboard({ getLayoutMap: () => new Promise(() => {}) }); // never answers
    render(<Box />);
    fireEvent.click(mic());
    expect(FakeRecognition.sessions).toHaveLength(1);
    expect(current().start).toHaveBeenCalledTimes(1);
    expect(current().continuous).toBe(true);
    expect(current().interimResults).toBe(true);
  });

  it("listens in the chosen language: he-IL for Hebrew, en-US for English, set when it starts", () => {
    render(<Box site="he" />);
    fireEvent.click(mic());
    expect(current().lang).toBe("he-IL");
    cleanup();
    FakeRecognition.sessions = [];
    render(<Box site="en" />);
    fireEvent.click(mic());
    expect(current().lang).toBe("en-US");
  });

  it("shows interim words live after what was typed, replaces them with the final text, and keeps listening through a pause and a reconnect", () => {
    vi.useFakeTimers();
    render(<Box initial="Typed first." />);
    fireEvent.click(mic());
    act(() => current().hear("who has", false));
    expect(value()).toBe("Typed first. who has");
    act(() => current().hear("who has the charger", true));
    expect(value()).toBe("Typed first. who has the charger");
    act(() => { vi.advanceTimersByTime(8000); }); // a pause shorter than the silence limit
    act(() => current().hear("and the tickets", true));
    act(() => current().endByBrowser()); // the browser ends its session …
    expect(FakeRecognition.sessions).toHaveLength(2); // … and listening carries on
    act(() => current().hear("see you at nine", true));
    expect(value()).toBe("Typed first. who has the charger and the tickets see you at nine");
    expect(stopMic()).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(stopMic());
    expect(mic()).toBeInTheDocument();
    expect(value()).toBe("Typed first. who has the charger and the tickets see you at nine");
  });

  it("a Hebrew dictation fills the box with Hebrew", () => {
    render(<Box site="he" ui="he" />);
    fireEvent.click(screen.getByRole("button", { name: "הכתבת הודעה" }));
    act(() => current().hear("מי לוקח את המטען", true));
    fireEvent.click(screen.getByRole("button", { name: "עצירת ההכתבה" }));
    expect(value()).toBe("מי לוקח את המטען");
  });

  it("stops by itself after ten seconds of silence, counted from the last word", () => {
    vi.useFakeTimers();
    render(<Box />);
    fireEvent.click(mic());
    act(() => current().hear("first words", true));
    act(() => { vi.advanceTimersByTime(SILENCE_MS - 1000); });
    act(() => current().hear("more words", true)); // restarts the timer
    act(() => { vi.advanceTimersByTime(SILENCE_MS - 1000); });
    expect(stopMic()).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(1500); });
    expect(mic()).toBeInTheDocument();
    expect(value()).toBe("first words more words");
    expect(current().stop).toHaveBeenCalled();
  });

  it("a safety stop ends a microphone left on, even while words keep coming", () => {
    vi.useFakeTimers();
    render(<Box />);
    fireEvent.click(mic());
    for (let elapsed = 0; elapsed < MAX_LISTEN_MS - 5000; elapsed += 5000) {
      act(() => { vi.advanceTimersByTime(5000); });
      act(() => current().hear(`word${elapsed}`, true));
    }
    expect(stopMic()).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(6000); });
    expect(mic()).toBeInTheDocument();
  });

  it("pressing the microphone while nothing was heard leaves the box as it was", () => {
    render(<Box initial="kept" />);
    fireEvent.click(mic());
    fireEvent.click(stopMic());
    expect(value()).toBe("kept");
  });

  it("a final result is not repeated when the browser sends the same results again", () => {
    render(<Box />);
    fireEvent.click(mic());
    act(() => current().hear("one", true));
    act(() => current().onresult?.({ results: current().results, resultIndex: 0 }));
    expect(value()).toBe("one");
  });

  it("words still being recognised when the browser ends the session are not lost", () => {
    render(<Box />);
    fireEvent.click(mic());
    act(() => current().hear("half a sentence", false));
    fireEvent.click(stopMic());
    expect(value()).toBe("half a sentence");
  });

  it("the text stays within the chat's limit, which a text set from code does not get from the textarea", () => {
    render(<Box initial={"a".repeat(MAX_TEXT - 5)} />);
    fireEvent.click(mic());
    act(() => current().hear("0123456789", true));
    expect(value()!.length).toBe(MAX_TEXT);
    fireEvent.click(stopMic());
    expect(value()!.length).toBe(MAX_TEXT);
  });

  it("a send pressed while listening gets the clamped text too, not more than the box holds", () => {
    const onSend = vi.fn();
    render(<Box onSend={onSend} initial={"a".repeat(MAX_TEXT - 5)} />);
    fireEvent.click(mic());
    act(() => current().hear("0123456789", true));
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0]![0]).toHaveLength(MAX_TEXT);
  });

  it("the language is latched at the tap: a change during the dictation, reconnects included, applies from the next start", () => {
    render(<Box site="en" />);
    fireEvent.click(mic());
    expect(current().lang).toBe("en-US");
    fireEvent.click(screen.getByRole("button", { name: "Dictation settings" }));
    fireEvent.change(screen.getByRole("combobox", { name: "Dictation language" }), { target: { value: "he" } });
    expect(screen.getByTestId("voice-lang")).toHaveTextContent("he");
    act(() => current().hear("some words", true));
    act(() => current().endByBrowser());
    expect(FakeRecognition.sessions).toHaveLength(2);
    expect(current().lang).toBe("en-US"); // not he-IL mid-dictation
    fireEvent.click(stopMic());
    fireEvent.click(mic());
    expect(current().lang).toBe("he-IL"); // the next dictation
  });

  it("dictated words never decide the language: Hebrew heard while English is chosen leaves the language alone", () => {
    render(<Box site="en" />);
    fireEvent.click(mic());
    act(() => current().hear("שלום לכולם", true));
    expect(screen.getByTestId("voice-lang")).toHaveTextContent("en");
    expect(localStorage.getItem(LANG_KEY)).toBeNull();
  });
});

describe("the silence stop is a setting kept in this browser", () => {
  it("the choices are 5, 10, 20, 30 seconds and 0 (only the microphone); the default is 10", () => {
    expect([...SILENCE_OPTIONS]).toEqual([5, 10, 20, 30, 0]);
    expect(readSilence()).toBe(10);
  });

  it("what is kept is read back; a value that is not one of the choices, or a storage that throws, gives the default", () => {
    for (const seconds of [5, 10, 20, 30, 0]) { localStorage.setItem(SILENCE_KEY, String(seconds)); expect(readSilence()).toBe(seconds); }
    for (const bad of ["7", "-1", "abc", "", "NaN"]) { localStorage.setItem(SILENCE_KEY, bad); expect(readSilence()).toBe(10); }
    const get = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("denied"); });
    expect(readSilence()).toBe(10);
    get.mockRestore();
  });

  // Each choice: still listening just before it, stopped just after it, counted from the last word heard.
  for (const seconds of [5, 10, 20, 30]) {
    it(`${seconds} seconds: listening at ${seconds - 1}, stopped by ${seconds + 1}, counted from the last word`, () => {
      vi.useFakeTimers();
      localStorage.setItem(SILENCE_KEY, String(seconds));
      render(<Box />);
      fireEvent.click(mic());
      act(() => { vi.advanceTimersByTime((seconds - 1) * 1000); });
      act(() => current().hear("a word", true)); // restarts the count
      act(() => { vi.advanceTimersByTime((seconds - 1) * 1000); });
      expect(stopMic()).toBeInTheDocument();
      act(() => { vi.advanceTimersByTime(2000); });
      expect(mic()).toBeInTheDocument();
      expect(value()).toBe("a word");
    });
  }

  it("0: no silence stop: minutes of quiet change nothing; only the microphone ends it", () => {
    vi.useFakeTimers();
    localStorage.setItem(SILENCE_KEY, "0");
    render(<Box />);
    fireEvent.click(mic());
    act(() => current().hear("hello", true));
    act(() => { vi.advanceTimersByTime(5 * 60 * 1000); });
    expect(stopMic()).toBeInTheDocument();
    expect(current().stop).not.toHaveBeenCalled();
    expect(screen.getByRole("status")).toHaveTextContent("It stops only when you tap the microphone (or after 10 minutes).");
    expect(screen.getByRole("status")).not.toHaveTextContent("seconds of silence");
    expect(stopMic().title).toMatch(/stops only when you tap the microphone/);
    fireEvent.click(stopMic());
    expect(mic()).toBeInTheDocument();
    expect(value()).toBe("hello");
  });

  it("0: the 10-minute safety stop still ends it", () => {
    vi.useFakeTimers();
    localStorage.setItem(SILENCE_KEY, "0");
    render(<Box />);
    fireEvent.click(mic());
    act(() => { vi.advanceTimersByTime(MAX_LISTEN_MS + 100); });
    expect(mic()).toBeInTheDocument();
    expect(current().stop).toHaveBeenCalled();
  });

  it("the listening line and the microphone's title say which stop applies", () => {
    localStorage.setItem(SILENCE_KEY, "20");
    render(<Box />);
    fireEvent.click(mic());
    expect(screen.getByRole("status")).toHaveTextContent("It stops after 20 seconds of silence, or when you tap the microphone.");
    expect(stopMic().title).toMatch(/stops after 20 seconds of silence/);
  });

  it("chosen in the settings panel: saved, used by the next dictation, and the panel opens and closes", () => {
    vi.useFakeTimers();
    render(<Box />);
    const gear = screen.getByRole("button", { name: "Dictation settings" });
    expect(screen.queryByRole("combobox")).toBeNull();
    fireEvent.click(gear);
    expect(gear).toHaveAttribute("aria-expanded", "true");
    fireEvent.change(screen.getByRole("combobox", { name: "Stop listening" }), { target: { value: "5" } });
    expect(localStorage.getItem(SILENCE_KEY)).toBe("5");
    fireEvent.click(gear);
    expect(screen.queryByRole("combobox")).toBeNull();
    fireEvent.click(mic());
    act(() => { vi.advanceTimersByTime(4500); });
    expect(stopMic()).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(1000); });
    expect(mic()).toBeInTheDocument();
  });

  it("changed while listening: the new rule counts from that moment, and 0 cancels the pending silence stop", () => {
    vi.useFakeTimers();
    render(<Box />);
    fireEvent.click(screen.getByRole("button", { name: "Dictation settings" }));
    fireEvent.click(mic());
    act(() => { vi.advanceTimersByTime(8000); });
    fireEvent.change(screen.getByRole("combobox", { name: "Stop listening" }), { target: { value: "0" } });
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(stopMic()).toBeInTheDocument();
    fireEvent.change(screen.getByRole("combobox", { name: "Stop listening" }), { target: { value: "5" } });
    act(() => { vi.advanceTimersByTime(5500); });
    expect(mic()).toBeInTheDocument();
  });
});

describe("the end of a dictation", () => {
  it("send pressed while listening stops first and sends exactly what was heard, including a last result that arrives after stop()", () => {
    vi.useFakeTimers();
    FakeRecognition.stopMode = "later";
    FakeRecognition.lateFinal = "and the owner";
    const onSend = vi.fn();
    render(<Box onSend={onSend} initial="typed" />);
    fireEvent.click(mic());
    act(() => current().hear("hello", true));
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(current().stop).toHaveBeenCalledTimes(1);
    expect(onSend).not.toHaveBeenCalled(); // not before the browser has finished
    act(() => { vi.advanceTimersByTime(400); });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith("typed hello and the owner");
    expect(mic()).toBeInTheDocument();
  });

  it("send with nothing dictating sends the box, as usual", () => {
    const onSend = vi.fn();
    render(<Box onSend={onSend} initial="plain" />);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(onSend).toHaveBeenCalledWith("plain");
  });

  it("a browser that never answers stop() is closed by hand after a few seconds, and what was heard is kept", () => {
    vi.useFakeTimers();
    FakeRecognition.stopMode = "never";
    const onSend = vi.fn();
    render(<Box onSend={onSend} />);
    fireEvent.click(mic());
    act(() => current().hear("heard this", true));
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(onSend).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(STOP_GRACE_MS + 100); });
    expect(onSend).toHaveBeenCalledWith("heard this");
    expect(current().abort).toHaveBeenCalled();
    expect(mic()).toBeInTheDocument();
  });

  it("typing while listening ends the dictation, keeps what is in the box, and does not reconnect", () => {
    render(<Box />);
    fireEvent.click(mic());
    act(() => current().hear("dictated", true));
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "dictated plus typed" } });
    expect(mic()).toBeInTheDocument();
    expect(current().abort).toHaveBeenCalled();
    act(() => current().endByBrowser()); // the aborted session's own end, arriving late
    expect(FakeRecognition.sessions).toHaveLength(1);
    expect(value()).toBe("dictated plus typed");
  });

  it("leaving the page (unmount) aborts the microphone: no reconnect, no timer, nothing written after", () => {
    vi.useFakeTimers();
    const { unmount } = render(<Box />);
    fireEvent.click(mic());
    const session = current();
    unmount();
    expect(session.abort).toHaveBeenCalled();
    act(() => session.endByBrowser());
    act(() => { vi.advanceTimersByTime(MAX_LISTEN_MS); });
    expect(FakeRecognition.sessions).toHaveLength(1);
  });
});

describe("errors", () => {
  it("a pause (no-speech) is not an error and listening carries on", () => {
    render(<Box />);
    fireEvent.click(mic());
    act(() => current().onerror?.({ error: "no-speech" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(stopMic()).toBeInTheDocument();
  });

  it("a blocked microphone is explained in the page's language, stops listening and does not reconnect", () => {
    render(<Box ui="he" site="he" />);
    fireEvent.click(screen.getByRole("button", { name: "הכתבת הודעה" }));
    act(() => current().onerror?.({ error: "not-allowed" }));
    act(() => current().endByBrowser());
    expect(screen.getByRole("alert")).toHaveTextContent("הגישה למיקרופון חסומה");
    expect(screen.getByRole("button", { name: "הכתבת הודעה" })).toBeInTheDocument();
    expect(FakeRecognition.sessions).toHaveLength(1);
  });

  it("an error whose end never comes still closes the dictation", () => {
    vi.useFakeTimers();
    render(<Box />);
    fireEvent.click(mic());
    act(() => current().onerror?.({ error: "network" }));
    expect(screen.getByRole("alert")).toHaveTextContent("speech service could not be reached");
    act(() => { vi.advanceTimersByTime(STOP_GRACE_MS + 100); });
    expect(mic()).toBeInTheDocument();
  });

  it("sessions that keep ending at once with nothing heard stop the dictation instead of reconnecting forever", () => {
    vi.useFakeTimers();
    render(<Box />);
    fireEvent.click(mic());
    for (let i = 0; i < 6 && FakeRecognition.sessions.length === i + 1; i++) act(() => current().endByBrowser());
    expect(FakeRecognition.sessions.length).toBeLessThan(6);
    expect(mic()).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Dictation stopped");
  });

  it("a session that runs a while before ending with nothing heard is an ordinary reconnect, however many times", () => {
    vi.useFakeTimers();
    render(<Box />);
    fireEvent.click(mic());
    for (let i = 0; i < 6; i++) {
      act(() => { vi.advanceTimersByTime(INSTANT_MS + 500); });
      act(() => current().hear(`w${i}`, true)); // keeps the silence timer from ending it
      act(() => current().endByBrowser());
    }
    expect(FakeRecognition.sessions).toHaveLength(7);
    expect(stopMic()).toBeInTheDocument();
  });

  it("a recognizer that cannot start says so, and the microphone is back", () => {
    class Throws extends FakeRecognition { start = vi.fn(() => { throw new DOMException("already started", "InvalidStateError"); }); }
    (window as any).SpeechRecognition = Throws;
    render(<Box />);
    fireEvent.click(mic());
    expect(screen.getByRole("alert")).toHaveTextContent("could not start");
    expect(mic()).toBeInTheDocument();
  });
});

describe("the first-use note about the speech service", () => {
  it("is shown on the first dictation only, in the page's language, and remembered", () => {
    render(<Box ui="he" site="he" />);
    fireEvent.click(screen.getByRole("button", { name: "הכתבת הודעה" }));
    expect(screen.getByRole("status")).toHaveTextContent("ההכתבה משתמשת בשירות הדיבור של הדפדפן");
    expect(localStorage.getItem(HINT_KEY)).toBe("1");
    fireEvent.click(screen.getByRole("button", { name: "עצירת ההכתבה" }));
    fireEvent.click(screen.getByRole("button", { name: "הכתבת הודעה" }));
    expect(screen.getByRole("status")).not.toHaveTextContent("שירות הדיבור");
    expect(screen.getByRole("status")).toHaveTextContent("מקשיב בעברית.");
  });
});

// ── what phones do that a desktop does not ───────────────────────────────────────────────────────────────────────

describe("collapseResults: phrases a phone delivers twice", () => {
  it("a phrase that begins with the one before it replaces it; an identical phrase is dropped; plain phrases are kept; empties go", () => {
    expect(collapseResults(["hello", "hello world", "hello world how are you"])).toEqual(["hello world how are you"]);
    expect(collapseResults(["good morning everyone", "good morning everyone"])).toEqual(["good morning everyone"]);
    expect(collapseResults(["hello there", "how are you"])).toEqual(["hello there", "how are you"]);
    expect(collapseResults(["", "  ", "one", "one two"])).toEqual(["one two"]);
    expect(collapseResults(["  spaced   out  ", "spaced out more"])).toEqual(["spaced out more"]);
  });

  it("a prefix is judged at a word boundary, and a spoken 'no, no' (one word twice) survives", () => {
    expect(collapseResults(["car", "carpet"])).toEqual(["car", "carpet"]);
    expect(collapseResults(["no", "no"])).toEqual(["no", "no"]);
  });

  it("Hebrew works the same", () => {
    expect(collapseResults(["שלום", "שלום לכולם", "שלום לכולם מה נשמע"])).toEqual(["שלום לכולם מה נשמע"]);
  });
});

describe("results a phone delivers more than once (suspected on Android Chrome; the code was exposed to it)", () => {
  /** The browser hands over the whole list at once, in the shape a phone has been seen to use. */
  const deliver = (parts: Array<[string, boolean]>) => act(() => {
    const results = parts.map(([transcript, isFinal]) => Object.assign([{ transcript }], { isFinal }));
    current().results = results;
    current().onresult?.({ results, resultIndex: 0 });
  });

  it("cumulative finals ('hello', then 'hello world', then the whole sentence) give the sentence once", () => {
    render(<Box />);
    fireEvent.click(mic());
    deliver([["hello", true], ["hello world", true], ["hello world how are you", true]]);
    expect(value()).toBe("hello world how are you");
  });

  it("the same final at a new index gives the phrase once; separate phrases are all kept", () => {
    render(<Box />);
    fireEvent.click(mic());
    deliver([["good morning everyone", true], ["good morning everyone", true]]);
    expect(value()).toBe("good morning everyone");
    deliver([["good morning everyone", true], ["good morning everyone", true], ["see you at nine", true]]);
    expect(value()).toBe("good morning everyone see you at nine");
  });

  it("several interim entries that grow (an interim list that is cumulative) show the longest once, then the final replaces it", () => {
    render(<Box />);
    fireEvent.click(mic());
    deliver([["meet", false], ["meet at", false], ["meet at the harbour", false]]);
    expect(value()).toBe("meet at the harbour");
    deliver([["meet at the harbour", true]]);
    expect(value()).toBe("meet at the harbour");
  });

  it("what is collapsed is counted in the log, never quoted", () => {
    render(<Box />);
    fireEvent.click(mic());
    deliver([["quixotic walrus", true], ["quixotic walrus", true]]);
    expect(voiceLog().map((line) => line.text).join("\n")).toMatch(/result: 2 final, 0 interim, 1 repeated collapsed/);
  });
});

describe("a reconnect is not a tap", () => {
  it("a reconnect the phone refuses (not-allowed) ends quietly: what was heard stays, a note says to tap again, and no 'blocked' alarm", () => {
    vi.useFakeTimers();
    render(<Box />);
    fireEvent.click(mic());
    act(() => current().hear("first part", true));
    act(() => current().endByBrowser());
    expect(FakeRecognition.sessions).toHaveLength(2);
    act(() => current().onerror?.({ error: "not-allowed" }));
    act(() => current().endByBrowser());
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByTestId("notice")).toHaveTextContent("Dictation paused. What you said is in the box; tap the microphone to continue.");
    expect(value()).toBe("first part");
    expect(mic()).toBeInTheDocument();
    expect(FakeRecognition.sessions).toHaveLength(2);
  });

  it("the same, in Hebrew", () => {
    vi.useFakeTimers();
    render(<Box ui="he" site="he" />);
    fireEvent.click(screen.getByRole("button", { name: "הכתבת הודעה" }));
    act(() => current().hear("חלק ראשון", true));
    act(() => current().endByBrowser());
    act(() => current().onerror?.({ error: "service-not-allowed" }));
    act(() => current().endByBrowser());
    expect(screen.getByTestId("notice")).toHaveTextContent("ההכתבה הושהתה");
    expect(value()).toBe("חלק ראשון");
  });

  it("a reconnect that throws is tried again a few times, and then ends quietly with what was heard kept", () => {
    vi.useFakeTimers();
    let starts = 0;
    class FlakyRestart extends FakeRecognition {
      start = vi.fn(() => { starts += 1; if (starts > 1) throw new DOMException("not ready", "InvalidStateError"); FakeRecognition.sessions.push(this); this.opened(); });
    }
    (window as any).SpeechRecognition = FlakyRestart;
    render(<Box />);
    fireEvent.click(mic());
    act(() => current().hear("kept words", true));
    act(() => current().endByBrowser());
    expect(starts).toBe(2); // the first reconnect, at once
    expect(screen.queryByTestId("notice")).toBeNull();
    act(() => { vi.advanceTimersByTime(RESTART_DELAY_MS + 10); });
    expect(starts).toBe(3);
    act(() => { vi.advanceTimersByTime(RESTART_DELAY_MS + 10); });
    expect(starts).toBe(1 + RESTART_TRIES); // the first session and RESTART_TRIES reconnect tries, no more
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByTestId("notice")).toHaveTextContent("Dictation paused");
    expect(value()).toBe("kept words");
    expect(mic()).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(5000); });
    expect(starts).toBe(1 + RESTART_TRIES);
  });

  it("a reconnect that throws once and then works carries on listening, with no note", () => {
    vi.useFakeTimers();
    let starts = 0;
    class OnceFlaky extends FakeRecognition {
      start = vi.fn(() => { starts += 1; if (starts === 2) throw new DOMException("not ready", "InvalidStateError"); FakeRecognition.sessions.push(this); this.opened(); });
    }
    (window as any).SpeechRecognition = OnceFlaky;
    render(<Box />);
    fireEvent.click(mic());
    act(() => current().hear("one", true));
    act(() => current().endByBrowser());
    act(() => { vi.advanceTimersByTime(RESTART_DELAY_MS + 10); });
    expect(FakeRecognition.sessions).toHaveLength(2);
    expect(stopMic()).toBeInTheDocument();
    expect(screen.queryByTestId("notice")).toBeNull();
    act(() => current().hear("two", true));
    expect(value()).toBe("one two");
  });

  it("the microphone pressed during the wait between reconnect tries ends it at once, and no later try starts", () => {
    vi.useFakeTimers();
    let starts = 0;
    class AlwaysFlaky extends FakeRecognition {
      start = vi.fn(() => { starts += 1; if (starts > 1) throw new DOMException("not ready", "InvalidStateError"); FakeRecognition.sessions.push(this); this.opened(); });
    }
    (window as any).SpeechRecognition = AlwaysFlaky;
    render(<Box />);
    fireEvent.click(mic());
    act(() => current().hear("kept", true));
    act(() => current().endByBrowser());
    fireEvent.click(stopMic());
    act(() => { vi.advanceTimersByTime(2000); });
    expect(starts).toBe(2);
    expect(value()).toBe("kept");
    expect(mic()).toBeInTheDocument();
  });
});

describe("the page goes to the background", () => {
  it("a hidden page stops the dictation (what was heard is kept) instead of reconnecting where nobody can see it", () => {
    render(<Box />);
    fireEvent.click(mic());
    act(() => current().hear("heard before", true));
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    try {
      act(() => { document.dispatchEvent(new Event("visibilitychange")); });
      expect(current().stop).toHaveBeenCalled();
      expect(value()).toBe("heard before");
      expect(mic()).toBeInTheDocument();
      expect(voiceLog().map((line) => line.text)).toContain("stop requested: page hidden");
    } finally {
      Object.defineProperty(document, "hidden", { configurable: true, value: false });
    }
  });
});

describe("a dictation that ends with nothing heard is not silent", () => {
  it("the silence stop with nothing heard says so, in the page's language; a stop the person asked for does not", () => {
    vi.useFakeTimers();
    render(<Box />);
    fireEvent.click(mic());
    act(() => { vi.advanceTimersByTime(SILENCE_MS + 100); });
    expect(screen.getByTestId("notice")).toHaveTextContent("Nothing was heard. Check that the microphone is on and close to you, or type instead.");
    fireEvent.click(mic()); // the next dictation clears the note
    expect(screen.queryByTestId("notice")).toBeNull();
    fireEvent.click(stopMic());
    expect(screen.queryByTestId("notice")).toBeNull();
    cleanup();
    render(<Box ui="he" site="he" />);
    fireEvent.click(screen.getByRole("button", { name: "הכתבת הודעה" }));
    act(() => { vi.advanceTimersByTime(SILENCE_MS + 100); });
    expect(screen.getByTestId("notice")).toHaveTextContent("לא נשמע כלום");
  });

  it("words heard, however few, leave no note", () => {
    vi.useFakeTimers();
    render(<Box />);
    fireEvent.click(mic());
    act(() => current().hear("hi", true));
    act(() => { vi.advanceTimersByTime(SILENCE_MS + 100); });
    expect(screen.queryByTestId("notice")).toBeNull();
    expect(value()).toBe("hi");
  });
});

describe("the dictation log", () => {
  it("keeps the last 30 lines, and a run of the same event is one line with a count", () => {
    for (let i = 0; i < 50; i++) logVoice(`event ${i}`);
    expect(voiceLog()).toHaveLength(LOG_LINES);
    expect(voiceLog()[0]!.text).toBe("event 20");
    expect(voiceLog()[LOG_LINES - 1]!.text).toBe("event 49");
    clearVoiceLog();
    for (let i = 0; i < 5; i++) logVoice(`#1 result: ${i} final`, "result#1");
    expect(voiceLog()).toHaveLength(1);
    expect(formatLine(voiceLog()[0]!)).toMatch(/^\d\d:\d\d:\d\d\.\d{3} #1 result: 4 final \(x5\)$/);
  });

  it("a session's events are written by name, with the language, the reasons and the counts: start, audiostart, speechstart, results, error, end, reconnect, stop", () => {
    vi.useFakeTimers();
    render(<Box />);
    fireEvent.click(mic());
    act(() => { current().onstart?.(); current().onaudiostart?.(); current().onspeechstart?.(); });
    act(() => current().hear("some words", false));
    act(() => current().hear("some words", true));
    act(() => current().onerror?.({ error: "no-speech" }));
    act(() => { vi.advanceTimersByTime(INSTANT_MS + 500); });
    act(() => current().endByBrowser());
    fireEvent.click(stopMic());
    const lines = voiceLog().map((line) => line.text);
    expect(lines).toEqual(expect.arrayContaining([
      "tap: start, language en", "#1 open en-US", "#1 start", "#1 audiostart", "#1 speechstart", "#1 result: 1 final, 0 interim", "#1 error: no-speech",
      "#1 end after 1.5s, words heard", "#2 reconnect en-US", "stop requested: microphone", "dictation over (microphone)",
    ]));
  });

  it("never holds what was said, in either script, however it is stored or shown", () => {
    render(<Box />);
    fireEvent.click(mic());
    act(() => current().hear("quixotic walrus", false));
    act(() => current().hear("quixotic walrus", true));
    fireEvent.click(stopMic());
    cleanup();
    render(<Box ui="he" site="he" />);
    fireEvent.click(screen.getByRole("button", { name: "הכתבת הודעה" }));
    act(() => current().hear("ירקרק מוזר", true));
    fireEvent.click(screen.getByRole("button", { name: "עצירת ההכתבה" }));
    const everything = JSON.stringify(voiceLog());
    expect(everything).not.toMatch(/quixotic|walrus|ירקרק|מוזר/);
    expect(everything.length).toBeGreaterThan(100); // and it is not empty for that reason
  });
});

describe("an installed iPhone app (the only place dictation is declared unavailable)", () => {
  const iPhone = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";
  const android = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36";
  const display = (standalone: boolean) => vi.stubGlobal("matchMedia", (query: string) => ({ matches: standalone && query === "(display-mode: standalone)", media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false }));
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); for (const key of ["standalone", "maxTouchPoints"]) Reflect.deleteProperty(navigator, key); Object.defineProperty(navigator, "platform", { configurable: true, value: "" }); });

  it("is detected from iOS together with Safari's standalone flag or the standalone display mode", () => {
    const agent = vi.spyOn(navigator, "userAgent", "get").mockReturnValue(iPhone);
    expect(isIosStandalone()).toBe(false); // an iPhone tab
    Object.defineProperty(navigator, "standalone", { configurable: true, value: true });
    expect(isIosStandalone()).toBe(true);
    Reflect.deleteProperty(navigator, "standalone");
    display(true);
    expect(isIosStandalone()).toBe(true);
    agent.mockReturnValue(android);
    expect(isIosStandalone()).toBe(false); // an installed Android app runs in Chrome and dictates
    display(false);
    agent.mockReturnValue("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605.1.15");
    expect(isIosStandalone()).toBe(false);
  });

  it("an iPad that calls itself a Mac is told by its touch screen", () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605.1.15");
    Object.defineProperty(navigator, "platform", { configurable: true, value: "MacIntel" });
    Object.defineProperty(navigator, "maxTouchPoints", { configurable: true, value: 5 });
    Object.defineProperty(navigator, "standalone", { configurable: true, value: true });
    expect(isIosStandalone()).toBe(true);
  });

  it("there the microphone stays, starts nothing and says why, in both languages; the unavailable texts say what to use instead", () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(iPhone);
    Object.defineProperty(navigator, "standalone", { configurable: true, value: true });
    render(<Box />);
    expect(mic()).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(mic());
    expect(screen.getByRole("alert")).toHaveTextContent("Use the microphone on your keyboard instead.");
    expect(FakeRecognition.sessions).toHaveLength(0);
    expect(voiceLog().map((line) => line.text)).toContain("tap: dictation not offered (ios-standalone)");
    expect(dictationUnavailableText("he", "ios-standalone")).toMatch(/במיקרופון של המקלדת/);
    expect(dictationUnavailableText("he", "unsupported")).toMatch(/במיקרופון של המקלדת/);
  });
});

describe("error texts for the codes a phone sends", () => {
  it("not-allowed and service-not-allowed say different things; every code has human text in both languages or is deliberately silent", () => {
    expect(recognitionErrorText("service-not-allowed", "en")).not.toBe(recognitionErrorText("not-allowed", "en"));
    expect(recognitionErrorText("service-not-allowed", "en")).toMatch(/speech service is blocked/);
    for (const code of ["not-allowed", "service-not-allowed", "network", "audio-capture", "language-not-supported", "bad-grammar", "something-new"]) {
      expect(recognitionErrorText(code, "en")).not.toBe("");
      expect(recognitionErrorText(code, "he")).toMatch(/[\u0590-\u05FF]/);
    }
    for (const code of ["no-speech", "aborted"]) expect(recognitionErrorText(code, "en")).toBe("");
  });
});

// ── the second dictation (owner, 2026-12-05: "it dictated once, and the second time it didn't work although the microphone looked active") ──

describe("the second dictation: a button that tells the truth, and a browser that runs one recognition at a time", () => {
  /**
   * Chrome as the owner's phone seems to behave: one recognition at a time, and a session that is told to stop or abort ends LATER
   * (`endDelay`). An instance started while another is still running gets no `start`, no results and no `end`: it is silent.
   */
  class ChromeLike extends FakeRecognition {
    static running: ChromeLike | null = null;
    static endDelay = 2000;
    silent = false;
    start = vi.fn(() => {
      FakeRecognition.sessions.push(this);
      if (ChromeLike.running && ChromeLike.running !== this) { this.silent = true; return; }
      ChromeLike.running = this;
      this.opened();
    });
    closeLater = () => setTimeout(() => { if (ChromeLike.running === this) ChromeLike.running = null; this.onend?.(); }, ChromeLike.endDelay);
    stop = vi.fn(() => { this.closeLater(); });
    abort = vi.fn(() => { this.closeLater(); });
  }
  beforeEach(() => { ChromeLike.running = null; ChromeLike.endDelay = 2000; vi.useFakeTimers(); });
  const micBtn = () => screen.getAllByRole("button").find((button) => button.hasAttribute("aria-pressed"))!;
  const label = () => micBtn().getAttribute("aria-label");
  const tick = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
  const logText = () => voiceLog().map((line) => line.text).join("\n");

  it("normal path: dictate, stop, dictate again; the button is lit only once the session has shown life", () => {
    FakeRecognition.announce = false; // the browser has not said `start` yet
    render(<Box />);
    fireEvent.click(micBtn());
    expect(label()).toBe("Starting the microphone…");
    expect(micBtn()).not.toHaveClass("is-listening"); // not lit
    expect(screen.getByRole("status")).toHaveTextContent("Starting the microphone…");
    act(() => { current().onstart?.(); }); // the browser's own `start`
    expect(label()).toBe("Stop dictating");
    expect(micBtn()).toHaveClass("is-listening");
    act(() => current().hear("one", true));
    fireEvent.click(micBtn()); // sync stop in this fake
    expect(label()).toBe("Dictate a message");
    expect(value()).toBe("one");
    fireEvent.click(micBtn());
    expect(label()).toBe("Starting the microphone…");
    act(() => { current().onaudiostart?.(); });
    act(() => current().hear("two", true));
    expect(value()).toBe("one two");
    expect(FakeRecognition.sessions).toHaveLength(2);
  });

  it("a first word (a result) also proves the session is alive, and so does speechstart", () => {
    FakeRecognition.announce = false;
    render(<Box />);
    fireEvent.click(micBtn());
    expect(label()).toBe("Starting the microphone…");
    act(() => current().hear("hi", false));
    expect(label()).toBe("Stop dictating");
    fireEvent.click(micBtn());
    fireEvent.click(micBtn());
    expect(label()).toBe("Starting the microphone…");
    act(() => { current().onspeechstart?.(); });
    expect(label()).toBe("Stop dictating");
  });

  it("(a) a session that ends 2 seconds after stop(): the button says 'stopping' until then, and the second dictation then works", () => {
    (window as any).SpeechRecognition = ChromeLike;
    render(<Box />);
    fireEvent.click(micBtn());
    act(() => current().hear("one", true));
    fireEvent.click(micBtn());
    expect(label()).toBe("Stopping dictation…"); // not lit, not "listening": the browser has not ended it
    expect(micBtn()).not.toHaveClass("is-listening");
    tick(2100);
    expect(label()).toBe("Dictate a message");
    expect(value()).toBe("one");
    fireEvent.click(micBtn());
    expect(label()).toBe("Stop dictating");
    act(() => current().hear("two", true));
    expect(value()).toBe("one two");
    expect(logText()).not.toMatch(/watchdog/);
  });

  it("(a) the same through the silence stop (the way the owner's first dictation ended)", () => {
    (window as any).SpeechRecognition = ChromeLike;
    render(<Box />);
    fireEvent.click(micBtn());
    act(() => current().hear("one", true));
    tick(SILENCE_MS + 100); // the silence stop: stop() and the browser takes its time
    expect(label()).toBe("Stopping dictation…");
    tick(2100);
    expect(label()).toBe("Dictate a message");
    fireEvent.click(micBtn());
    act(() => current().hear("two", true));
    expect(value()).toBe("one two");
  });

  it("(b) pressing the microphone again while it is stopping closes it by hand; the next start waits for the old session, and a silent new instance is caught by the watchdog and replaced", () => {
    (window as any).SpeechRecognition = ChromeLike;
    render(<Box />);
    fireEvent.click(micBtn());
    act(() => current().hear("one", true));
    fireEvent.click(micBtn()); // stopping...
    expect(label()).toBe("Stopping dictation…");
    fireEvent.click(micBtn()); // ...and pressed again: closed by hand
    expect(label()).toBe("Dictate a message");
    expect(value()).toBe("one");
    expect(logText()).toMatch(/stop pressed again: closed by hand/);
    fireEvent.click(micBtn()); // the old session has not ended in the browser: this is the second dictation
    expect(label()).toBe("Starting the microphone…");
    expect(FakeRecognition.sessions).toHaveLength(1); // nothing new is opened beside the old one yet
    expect(logText()).toMatch(/the previous session has not ended: aborted it, waiting for its end/);
    tick(DEFER_MS + 50);
    // it went ahead while Chrome was still busy: the new instance is silent, and the button must not claim otherwise
    expect(FakeRecognition.sessions).toHaveLength(2);
    expect((current() as ChromeLike).silent).toBe(true);
    expect(label()).toBe("Starting the microphone…");
    tick(START_WATCHDOG_MS + 100);
    expect(logText()).toMatch(/#2 watchdog: no start or audiostart in 3s, aborted it/);
    expect(logText()).toMatch(/trying once more with a fresh instance/);
    tick(ChromeLike.endDelay + 200);
    expect(FakeRecognition.sessions.length).toBeGreaterThanOrEqual(3);
    expect((current() as ChromeLike).silent).toBe(false);
    expect(label()).toBe("Stop dictating"); // the fresh instance is alive
    act(() => current().hear("two", true));
    expect(value()).toBe("one two");
  });

  it("(b) typing while listening (interrupt) aborts the session; a dictation started right after waits for its end instead of starting beside it", () => {
    (window as any).SpeechRecognition = ChromeLike;
    ChromeLike.endDelay = 600;
    render(<Box />);
    fireEvent.click(micBtn());
    act(() => current().hear("one", true));
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "x" } }); // the person types: interrupt()
    expect(label()).toBe("Dictate a message");
    fireEvent.click(micBtn());
    expect(label()).toBe("Starting the microphone…");
    expect(FakeRecognition.sessions).toHaveLength(1);
    tick(700); // the old session's `end` arrives: the new one starts at once
    expect(FakeRecognition.sessions).toHaveLength(2);
    expect((current() as ChromeLike).silent).toBe(false);
    expect(label()).toBe("Stop dictating");
    act(() => current().hear("two", true));
    expect(value()).toBe("x two");
    expect(logText()).toMatch(/#1 ended \(it had been aborted\)/);
  });

  it("(c) a session that never fires start or audiostart: not lit; after 3 s it is aborted and retried once with a fresh instance; if that is silent too the dictation ends with a note and the microphone is back", () => {
    FakeRecognition.announce = false;
    render(<Box initial="typed " />);
    fireEvent.click(micBtn());
    expect(label()).toBe("Starting the microphone…");
    tick(START_WATCHDOG_MS - 100);
    expect(FakeRecognition.sessions).toHaveLength(1);
    expect(label()).toBe("Starting the microphone…");
    tick(200);
    expect(FakeRecognition.sessions[0]!.abort).toHaveBeenCalled();
    expect(label()).toBe("Starting the microphone…"); // still not lit while the retry waits for the aborted one
    tick(DEFER_MS + 50);
    expect(FakeRecognition.sessions).toHaveLength(2); // a fresh instance
    expect(label()).toBe("Starting the microphone…");
    tick(START_WATCHDOG_MS + 100);
    expect(FakeRecognition.sessions).toHaveLength(2); // once, not forever
    expect(label()).toBe("Dictate a message");
    expect(screen.getByTestId("notice")).toHaveTextContent("The microphone didn't start. Tap the microphone to try again.");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(value()).toBe("typed");
    const lines = logText();
    expect(lines).toMatch(/#1 open en-US/);
    expect(lines).toMatch(/#1 watchdog: no start or audiostart in 3s, aborted it/);
    expect(lines).toMatch(/trying once more with a fresh instance/);
    expect(lines).toMatch(/#2 open en-US/);
    expect(lines).toMatch(/#2 watchdog/);
    expect(lines).toMatch(/gave up: the microphone did not start/);
    // and the next tap, with a phone that now answers, is a clean start
    FakeRecognition.announce = true;
    fireEvent.click(micBtn()); // (the aborted second instance has not said `end`: the start waits a moment for it, and says so)
    expect(label()).toBe("Starting the microphone…");
    tick(DEFER_MS + 50);
    expect(label()).toBe("Stop dictating");
    act(() => current().hear("fine", true));
    expect(value()).toBe("typed fine");
  });

  it("(c) the retry that works: the first instance is silent, the fresh one is alive; no note", () => {
    FakeRecognition.announce = false;
    render(<Box />);
    fireEvent.click(micBtn());
    tick(START_WATCHDOG_MS + 100);
    FakeRecognition.announce = true; // the phone has let go of the microphone by now
    tick(DEFER_MS + 100);
    expect(FakeRecognition.sessions.length).toBeGreaterThanOrEqual(2);
    expect(label()).toBe("Stop dictating");
    act(() => current().hear("made it", true));
    expect(value()).toBe("made it");
    expect(screen.queryByTestId("notice")).toBeNull();
  });

  it("(c) Hebrew: the 'did not start' note and the starting label are Hebrew", () => {
    FakeRecognition.announce = false;
    render(<Box ui="he" site="he" />);
    fireEvent.click(micBtn());
    expect(label()).toBe("מפעיל את המיקרופון…");
    tick(2 * START_WATCHDOG_MS + DEFER_MS + 400);
    expect(screen.getByTestId("notice")).toHaveTextContent("המיקרופון לא הופעל. לחצו על המיקרופון כדי לנסות שוב.");
  });

  it("a browser that never answers stop() does not leave the dictation stuck: after the grace period the next tap starts (once the old session ends, or a moment later)", () => {
    FakeRecognition.stopMode = "never";
    render(<Box />);
    fireEvent.click(micBtn());
    act(() => current().hear("one", true));
    fireEvent.click(micBtn());
    expect(label()).toBe("Stopping dictation…");
    tick(STOP_GRACE_MS + 100);
    expect(label()).toBe("Dictate a message"); // `active` did not stay true
    expect(value()).toBe("one");
    fireEvent.click(micBtn());
    expect(label()).toBe("Starting the microphone…");
    tick(DEFER_MS + 100);
    expect(FakeRecognition.sessions).toHaveLength(2);
    expect(label()).toBe("Stop dictating");
    act(() => current().hear("two", true));
    expect(value()).toBe("one two");
    expect(logText()).toMatch(/the browser never ended the session, closed by hand/);
    expect(logText()).toMatch(/the previous session never ended: going ahead after \d+ ms|ended \(it had been aborted\)/);
  });

  it("a stop while it is still starting (never alive) ends cleanly, and the next start is clean", () => {
    FakeRecognition.announce = false;
    render(<Box />);
    fireEvent.click(micBtn());
    fireEvent.click(micBtn()); // the person cancels
    expect(label()).toBe("Dictate a message");
    expect(screen.queryByTestId("notice")).toBeNull(); // a cancel is not "nothing was heard"
    FakeRecognition.announce = true;
    fireEvent.click(micBtn());
    expect(label()).toBe("Stop dictating");
    tick(START_WATCHDOG_MS + 100);
    expect(label()).toBe("Stop dictating"); // the first attempt's watchdog does not touch the second
    expect(logText()).not.toMatch(/watchdog/);
  });

  it("the log of a failing second attempt says what the phone did: tap, open, the watchdog, the retry", () => {
    FakeRecognition.announce = false;
    render(<Box />);
    fireEvent.click(micBtn());
    tick(START_WATCHDOG_MS + DEFER_MS + 100);
    const order = voiceLog().map((line) => line.text);
    const at = (pattern: RegExp) => order.findIndex((line) => pattern.test(line));
    expect(at(/^tap: start/)).toBeGreaterThanOrEqual(0);
    expect(at(/#1 open/)).toBeGreaterThan(at(/^tap: start/));
    expect(at(/#1 watchdog/)).toBeGreaterThan(at(/#1 open/));
    expect(at(/trying once more/)).toBeGreaterThan(at(/#1 watchdog/));
    expect(at(/#2 open/)).toBeGreaterThan(at(/trying once more/));
  });
});
