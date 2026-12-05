// The microphone in the chat composer, the small tag beside it that says which language it will listen in (עב / EN), and a settings
// button that opens the silence-stop choice. The tag is its own button, a sibling of the microphone (a button inside a button is not
// valid): a tap switches the language for the next dictation, and typing in the other script switches it back (voice.ts). Nothing is
// drawn where the browser cannot recognise speech.
import { Mic, Settings2, Square } from "lucide-react";
import { MAX_LISTEN_MS, SILENCE_OPTIONS, speechServiceNote, type Lang, type VoiceLang } from "./voice";

const copy = (lang: Lang, en: string, he: string) => (lang === "he" ? he : en);
const NAME: Record<VoiceLang, { en: string; he: string }> = { he: { en: "Hebrew", he: "עברית" }, en: { en: "English", he: "אנגלית" } };
/** "to Hebrew" / "to English" in the Hebrew sentence. */
const TO_HE: Record<VoiceLang, string> = { he: "לעברית", en: "לאנגלית" };
const MAX_MINUTES = MAX_LISTEN_MS / 60_000;
export const SETTINGS_ID = "chat-voice-settings";

/** Which stop applies, in words: said while listening, in the microphone's title and in the status line. */
export function stopRule(lang: Lang, silenceSec: number): string {
  return silenceSec > 0
    ? copy(lang, `It stops after ${silenceSec} seconds of silence, or when you tap the microphone.`, `זה נעצר אחרי ${silenceSec} שניות של שקט, או כשלוחצים על המיקרופון.`)
    : copy(lang, `It stops only when you tap the microphone (or after ${MAX_MINUTES} minutes).`, `זה נעצר רק כשלוחצים על המיקרופון (או אחרי ${MAX_MINUTES} דקות).`);
}

const optionLabel = (lang: Lang, seconds: number) => seconds > 0
  ? copy(lang, `After ${seconds} seconds of silence`, `אחרי ${seconds} שניות של שקט`)
  : copy(lang, "Only when I press the microphone", "רק כשאני לוחץ על המיקרופון");

export type VoiceControlsProps = {
  lang: Lang; // the site's language, for the labels
  voice: VoiceLang; // the language the next dictation listens in
  listening: boolean;
  silenceSec: number;
  settingsOpen: boolean;
  disabled?: boolean;
  onMic: () => void;
  onToggleLang: () => void;
  onToggleSettings: () => void;
};

export function VoiceControls({ lang, voice, listening, silenceSec, settingsOpen, disabled, onMic, onToggleLang, onToggleSettings }: VoiceControlsProps) {
  const other: VoiceLang = voice === "he" ? "en" : "he";
  const tag = voice === "he" ? "עב" : "EN";
  const tagLabel = copy(lang,
    `Dictation language: ${NAME[voice].en}. Tap to use ${NAME[other].en}.`,
    `שפת ההכתבה: ${NAME[voice].he}. לחצו למעבר ${TO_HE[other]}.`);
  const settings = copy(lang, "Dictation settings", "הגדרות הכתבה");
  const mic = listening ? copy(lang, "Stop dictating", "עצירת ההכתבה") : copy(lang, "Dictate a message", "הכתבת הודעה");
  const micTitle = listening
    ? `${copy(lang, "Listening.", "מקשיב.")} ${stopRule(lang, silenceSec)}`
    : `${copy(lang, "Tap to speak, tap again to stop.", "לחצו כדי לדבר, ולחצו שוב כדי לעצור.")} ${speechServiceNote(lang)}`;
  return (
    <span className="chat-voice">
      <button type="button" className="chat-voice-lang" aria-label={tagLabel} title={tagLabel} onClick={onToggleLang}>
        <bdi lang={voice}>{tag}</bdi>
      </button>
      <button type="button" className="chat-voice-gear" aria-label={settings} title={settings} aria-expanded={settingsOpen} aria-controls={SETTINGS_ID} onClick={onToggleSettings}>
        <Settings2 size={15} aria-hidden="true" />
      </button>
      <button type="button" className={`chat-mic${listening ? " is-listening" : ""}`} aria-label={mic} aria-pressed={listening} title={micTitle}
        disabled={disabled && !listening} onClick={onMic}>
        {listening ? <Square size={16} fill="currentColor" aria-hidden="true" /> : <Mic size={20} aria-hidden="true" />}
      </button>
    </span>
  );
}

/** The small panel under the box: when listening stops by itself. Saved in this browser. */
export function VoiceSettings({ lang, silenceSec, onChange }: { lang: Lang; silenceSec: number; onChange: (seconds: number) => void }) {
  return (
    <div id={SETTINGS_ID} className="chat-voice-settings">
      <label>
        <span>{copy(lang, "Stop listening", "הפסקת ההאזנה")}</span>
        <select value={silenceSec} aria-label={copy(lang, "Stop listening", "הפסקת ההאזנה")} onChange={(event) => onChange(Number(event.target.value))}>
          {SILENCE_OPTIONS.map((seconds) => <option key={seconds} value={seconds}>{optionLabel(lang, seconds)}</option>)}
        </select>
      </label>
      <small>{copy(lang, `Dictation always stops after ${MAX_MINUTES} minutes.`, `ההכתבה נעצרת תמיד אחרי ${MAX_MINUTES} דקות.`)}</small>
    </div>
  );
}

/** The line under the box while listening: the language, which stop applies, and on first use the note about the speech service. */
export function voiceStatus(lang: Lang, voice: VoiceLang, hint: boolean, silenceSec: number) {
  const listening = copy(lang, `Listening in ${NAME[voice].en}.`, `מקשיב ב${NAME[voice].he}.`);
  const base = `${listening} ${stopRule(lang, silenceSec)}`;
  return hint ? `${base} ${speechServiceNote(lang)}` : base;
}
