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
import {
  DEFAULT_SILENCE_SEC, HINT_KEY, INSTANT_MS, LANG_KEY, MAX_LISTEN_MS, MAX_TEXT, SILENCE_KEY, SILENCE_OPTIONS, STOP_GRACE_MS, layoutLang,
  readSilence, recognitionErrorText, scriptOf, useDictation, useVoiceLang, type Lang,
} from "./voice";
import { VoiceControls, VoiceSettings, voiceStatus } from "./voice-controls";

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
  onend: (() => void) | null = null;
  results: any[] = [];
  start = vi.fn(() => { FakeRecognition.sessions.push(this); });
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

  it("the tag switches the language for the next dictation; typing in the other script takes it back, typing in the same script keeps it", () => {
    const { result } = renderHook(() => useVoiceLang("en"));
    act(() => result.current.noteTyped("a"));
    act(() => result.current.toggle());
    expect(result.current.lang).toBe("he");
    expect(result.current.current()).toBe("he");
    act(() => result.current.noteTyped("ש")); // the same script as the choice: it stays
    expect(result.current.lang).toBe("he");
    act(() => result.current.toggle());
    expect(result.current.lang).toBe("en");
    act(() => result.current.noteTyped("ד")); // typing Hebrew after choosing English: Hebrew
    expect(result.current.lang).toBe("he");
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
  const draw = (lang: Lang, voice: "he" | "en", listening = false) => render(
    <VoiceControls lang={lang} voice={voice} listening={listening} silenceSec={10} settingsOpen={false} onMic={() => {}} onToggleLang={() => {}} onToggleSettings={() => {}} />);

  it("the tag reads עב or EN, is a button of its own beside the microphone, and is labelled in both languages", () => {
    draw("en", "he");
    const tag = screen.getByRole("button", { name: "Dictation language: Hebrew. Tap to use English." });
    expect(tag).toHaveTextContent("עב");
    const mic = screen.getByRole("button", { name: "Dictate a message" });
    expect(tag.contains(mic) || mic.contains(tag)).toBe(false);
    cleanup();
    draw("he", "en");
    expect(screen.getByRole("button", { name: "שפת ההכתבה: אנגלית. לחצו למעבר לעברית." })).toHaveTextContent("EN");
    expect(screen.getByRole("button", { name: "הכתבת הודעה" })).toHaveAttribute("aria-pressed", "false");
  });

  it("the microphone's title says where the audio goes, in both languages; listening it says how it stops", () => {
    draw("en", "en");
    expect(screen.getByRole("button", { name: "Dictate a message" }).title).toMatch(/uses your browser's speech service/);
    cleanup();
    draw("he", "en");
    expect(screen.getByRole("button", { name: "הכתבת הודעה" }).title).toMatch(/שירות הדיבור של הדפדפן/);
    cleanup();
    draw("en", "en", true);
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

  it("the settings button is its own labelled, expandable button, in both languages", () => {
    draw("en", "en");
    expect(screen.getByRole("button", { name: "Dictation settings" })).toHaveAttribute("aria-expanded", "false");
    cleanup();
    draw("he", "en");
    expect(screen.getByRole("button", { name: "הגדרות הכתבה" })).toBeInTheDocument();
  });

  it("the settings panel offers 5, 10, 20, 30 seconds and 'only when I press the microphone', in both languages", () => {
    const onChange = vi.fn();
    render(<VoiceSettings lang="en" silenceSec={20} onChange={onChange} />);
    const select = screen.getByRole("combobox", { name: "Stop listening" });
    expect(select).toHaveValue("20");
    expect([...select.querySelectorAll("option")].map((option) => option.textContent)).toEqual([
      "After 5 seconds of silence", "After 10 seconds of silence", "After 20 seconds of silence", "After 30 seconds of silence", "Only when I press the microphone",
    ]);
    fireEvent.change(select, { target: { value: "0" } });
    expect(onChange).toHaveBeenCalledWith(0);
    expect(screen.getByText("Dictation always stops after 10 minutes.")).toBeInTheDocument();
    cleanup();
    render(<VoiceSettings lang="he" silenceSec={0} onChange={onChange} />);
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
        ? <VoiceControls lang={ui} voice={voice.lang} listening={dictation.listening} silenceSec={dictation.silenceSec} settingsOpen={settings}
          onToggleSettings={() => setSettings(!settings)} onMic={dictation.listening ? dictation.stop : dictation.start} onToggleLang={voice.toggle} />
        : null}
      {settings ? <VoiceSettings lang={ui} silenceSec={dictation.silenceSec} onChange={dictation.chooseSilence} /> : null}
      <button type="button" onClick={() => { if (!dictation.stopAndSend()) onSend(value); }}>Send</button>
      <div data-testid="value">{value}</div>
      {dictation.error ? <p role="alert">{dictation.error}</p> : null}
      {dictation.listening ? <p role="status">{voiceStatus(ui, voice.lang, dictation.hint, dictation.silenceSec)}</p> : null}
    </>
  );
}
const value = () => screen.getByTestId("value").textContent;
const mic = () => screen.getByRole("button", { name: "Dictate a message" });
const stopMic = () => screen.getByRole("button", { name: "Stop dictating" });

describe("no speech recognition in the browser (Firefox)", () => {
  it("draws neither the microphone nor the tag, and typing still works", () => {
    delete (window as any).SpeechRecognition;
    render(<Box />);
    expect(screen.queryByRole("button", { name: /Dictat/ })).toBeNull();
    expect(screen.queryByText("EN")).toBeNull();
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
    fireEvent.click(screen.getByRole("button", { name: /Dictation language: English/ }));
    act(() => current().hear("some words", true));
    act(() => current().endByBrowser());
    expect(FakeRecognition.sessions).toHaveLength(2);
    expect(current().lang).toBe("en-US"); // not he-IL mid-dictation
    fireEvent.click(stopMic());
    fireEvent.click(mic());
    expect(current().lang).toBe("he-IL"); // the next dictation
  });

  it("dictated words never decide the language: Hebrew heard while English is chosen leaves the tag alone", () => {
    render(<Box site="en" />);
    fireEvent.click(mic());
    act(() => current().hear("שלום לכולם", true));
    expect(screen.getByText("EN")).toBeInTheDocument();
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
