// The dictation controls of the trip chat. Two pieces, in two places:
//  * `MicButton`, the microphone at the end of the message line (chat-input-wrap, ChatDock.tsx). It is the only dictation control on the
//    line; while the box holds text it is not drawn, and while listening it is the stop button.
//  * `VoiceSettings`, the dictation section of the settings panel in the dock's header (chat-settings.tsx): which language it listens
//    in (automatic from the keyboard, Hebrew or English), when it stops by itself, and the dictation log. Nothing is drawn where the
//    browser cannot recognise speech, except a sentence in the panel that says so and what to use instead.
import { useState } from "react";
import { Mic, Square } from "lucide-react";
import { MAX_LISTEN_MS, SILENCE_OPTIONS, dictationUnavailableText, speechServiceNote, type LangChoice, type Lang, type Phase, type Unavailable, type VoiceLang } from "./voice";
import { describeEnvironment, formatLine, useVoiceLog } from "./voice-log";

const copy = (lang: Lang, en: string, he: string) => (lang === "he" ? he : en);
const NAME: Record<VoiceLang, { en: string; he: string }> = { he: { en: "Hebrew", he: "עברית" }, en: { en: "English", he: "אנגלית" } };
const MAX_MINUTES = MAX_LISTEN_MS / 60_000;
export const SETTINGS_ID = "chat-settings-panel";

/** Which stop applies, in words: said while listening, in the microphone's title and in the status line. */
export function stopRule(lang: Lang, silenceSec: number): string {
  return silenceSec > 0
    ? copy(lang, `It stops after ${silenceSec} seconds of silence, or when you tap the microphone.`, `זה נעצר אחרי ${silenceSec} שניות של שקט, או כשלוחצים על המיקרופון.`)
    : copy(lang, `It stops only when you tap the microphone (or after ${MAX_MINUTES} minutes).`, `זה נעצר רק כשלוחצים על המיקרופון (או אחרי ${MAX_MINUTES} דקות).`);
}

const optionLabel = (lang: Lang, seconds: number) => seconds > 0
  ? copy(lang, `After ${seconds} seconds of silence`, `אחרי ${seconds} שניות של שקט`)
  : copy(lang, "Only when I press the microphone", "רק כשאני לוחץ על המיקרופון");

export type MicButtonProps = {
  lang: Lang; // the site's language, for the labels
  /** Where the dictation is. Lit (red) only when the browser's session has shown life; "starting" and "stopping" are said, not lit. */
  phase: Phase;
  silenceSec: number;
  /** Dictation cannot work here (an installed iPhone app): the button stays, says why when tapped, and does nothing else. */
  unavailable?: Unavailable | null;
  onMic: () => void;
};

export function MicButton({ lang, phase, silenceSec, unavailable, onMic }: MicButtonProps) {
  const listening = phase === "listening";
  const idle = phase === "idle";
  const mic = phase === "starting" ? copy(lang, "Starting the microphone…", "מפעיל את המיקרופון…")
    : phase === "stopping" ? copy(lang, "Stopping dictation…", "עוצר את ההכתבה…")
    : listening ? copy(lang, "Stop dictating", "עצירת ההכתבה") : copy(lang, "Dictate a message", "הכתבת הודעה");
  const title = unavailable && idle
    ? dictationUnavailableText(lang, unavailable)
    : listening
    ? `${copy(lang, "Listening.", "מקשיב.")} ${stopRule(lang, silenceSec)}`
    : !idle
    ? copy(lang, "Tap to cancel.", "לחצו כדי לבטל.")
    : `${copy(lang, "Tap to speak, tap again to stop.", "לחצו כדי לדבר, ולחצו שוב כדי לעצור.")} ${speechServiceNote(lang)}`;
  return (
    <button type="button" className={`chat-mic${listening ? " is-listening" : ""}${!idle && !listening ? " is-waiting" : ""}${unavailable && idle ? " is-unavailable" : ""}`}
      aria-label={mic} aria-pressed={!idle} aria-busy={!idle && !listening ? true : undefined} aria-disabled={unavailable && idle ? true : undefined} title={title} onClick={onMic}>
      {!idle ? <Square size={16} fill="currentColor" aria-hidden="true" /> : <Mic size={20} aria-hidden="true" />}
    </button>
  );
}

export type VoiceSettingsProps = {
  lang: Lang;
  silenceSec: number;
  onChangeSilence: (seconds: number) => void;
  choice: LangChoice;
  /** What "automatic" gives now. */
  detected: VoiceLang;
  onChooseLang: (choice: LangChoice) => void;
  /** Why there is no microphone (not at all, or an installed iPhone app); null when there is one. */
  unavailable: Unavailable | null;
};

/** The dictation section of the settings panel. */
export function VoiceSettings({ lang, silenceSec, onChangeSilence, choice, detected, onChooseLang, unavailable }: VoiceSettingsProps) {
  const languageLabel = copy(lang, "Dictation language", "שפת ההכתבה");
  const stopLabel = copy(lang, "Stop listening", "הפסקת ההאזנה");
  return (
    <section className="chat-settings-group" aria-label={copy(lang, "Dictation", "הכתבה")}>
      <h3>{copy(lang, "Dictation", "הכתבה")}</h3>
      {unavailable ? <p className="chat-settings-note">{dictationUnavailableText(lang, unavailable)}</p> : null}
      <label>
        <span>{languageLabel}</span>
        <select value={choice} aria-label={languageLabel} onChange={(event) => onChooseLang(event.target.value as LangChoice)}>
          <option value="auto">{copy(lang, "Automatic (from your keyboard)", "אוטומטי (לפי המקלדת)")}</option>
          <option value="he">{NAME.he[lang]}</option>
          <option value="en">{NAME.en[lang]}</option>
        </select>
      </label>
      <small>
        {choice === "auto"
          ? copy(lang, `Detected now: ${NAME[detected].en}. It follows the language you last typed in.`, `זוהתה כרגע: ${NAME[detected].he}. זה לפי השפה שהקלדתם בה לאחרונה.`)
          : copy(lang, `Always ${NAME[choice].en}, whatever you type.`, `תמיד ב${NAME[choice].he}, בלי קשר למה שמקלידים.`)}
      </small>
      <label>
        <span>{stopLabel}</span>
        <select value={silenceSec} aria-label={stopLabel} onChange={(event) => onChangeSilence(Number(event.target.value))}>
          {SILENCE_OPTIONS.map((seconds) => <option key={seconds} value={seconds}>{optionLabel(lang, seconds)}</option>)}
        </select>
      </label>
      <small>{copy(lang, `Dictation always stops after ${MAX_MINUTES} minutes.`, `ההכתבה נעצרת תמיד אחרי ${MAX_MINUTES} דקות.`)}</small>
      <DictationLog lang={lang} />
    </section>
  );
}

/**
 * "Dictation log", on demand: the last events of this visit's dictation (voice-log.ts), for a screenshot when the microphone misbehaves.
 * Events, counts and error codes only: what was said is never in it. Kept in memory; a reload clears it.
 */
export function DictationLog({ lang }: { lang: Lang }) {
  const [shown, setShown] = useState(false);
  const lines = useVoiceLog();
  const title = copy(lang, "Dictation log", "יומן הכתבה");
  const text = shown ? [describeEnvironment(), ...lines.map(formatLine)].join("\n") : "";
  const copyLog = () => { try { void navigator.clipboard?.writeText(text); } catch { /* no clipboard here: a screenshot does it */ } };
  return (
    <div className="chat-voice-log-box">
      <button type="button" className="chat-link" aria-expanded={shown} onClick={() => setShown(!shown)}>{shown ? copy(lang, "Hide the dictation log", "הסתרת יומן ההכתבה") : title}</button>
      {shown ? (
        <>
          <pre className="chat-voice-log" dir="ltr" lang="en" role="log" aria-label={title} tabIndex={0}>{lines.length ? text : `${text}\n(no dictation yet in this visit)`}</pre>
          <small>{copy(lang, "Events, counts and error codes only, never what you said. Kept in memory and cleared when the page reloads.", "אירועים, מספרים וקודי שגיאה בלבד, לעולם לא מה שאמרתם. נשמר בזיכרון ומתנקה בטעינה מחדש של הדף.")}</small>
          {typeof navigator !== "undefined" && navigator.clipboard ? <button type="button" className="chat-link" onClick={copyLog}>{copy(lang, "Copy the log", "העתקת היומן")}</button> : null}
        </>
      ) : null}
    </div>
  );
}

/** The line under the box while listening: the language, which stop applies, and on first use the note about the speech service. */
export function voiceStatus(lang: Lang, voice: VoiceLang, hint: boolean, silenceSec: number, phase: Phase = "listening") {
  if (phase === "starting") return copy(lang, "Starting the microphone…", "מפעיל את המיקרופון…");
  if (phase === "stopping") return copy(lang, "Stopping…", "עוצר…");
  const listening = copy(lang, `Listening in ${NAME[voice].en}.`, `מקשיב ב${NAME[voice].he}.`);
  const base = `${listening} ${stopRule(lang, silenceSec)}`;
  return hint ? `${base} ${speechServiceNote(lang)}` : base;
}
