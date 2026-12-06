// The chat's settings: a gear in the dock's header (the top of the chat, not the message line) and the panel it opens under the header.
// The panel holds the dictation settings (language, when it stops, the dictation log; voice-controls.tsx). The location switch stays an
// icon in the header, one tap away, where it has always been (chat-location-switch.tsx); only what is rarely changed lives in here.
//
// The panel is a sibling of the header, not inside it: the header takes a pointer press anywhere that is not a button, to drag the sheet,
// and that would fight the selects in here.
import { Settings2 } from "lucide-react";
import { SETTINGS_ID, VoiceSettings, type VoiceSettingsProps } from "./voice-controls";

type Lang = "he" | "en";
const copy = (lang: Lang, en: string, he: string) => (lang === "he" ? he : en);

export function SettingsButton({ lang, open, onToggle }: { lang: Lang; open: boolean; onToggle: () => void }) {
  const label = copy(lang, "Chat settings", "הגדרות הצ'אט");
  return (
    <button type="button" className={`chat-tool chat-settings-btn${open ? " is-on" : ""}`} aria-label={label} title={label}
      aria-expanded={open} aria-controls={SETTINGS_ID} onClick={onToggle}>
      <Settings2 size={16} aria-hidden="true" />
    </button>
  );
}

export function SettingsPanel({ lang, ...voice }: VoiceSettingsProps) {
  return (
    <div id={SETTINGS_ID} className="chat-settings" role="region" aria-label={copy(lang, "Chat settings", "הגדרות הצ'אט")}>
      <VoiceSettings lang={lang} {...voice} />
    </div>
  );
}
