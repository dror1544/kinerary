// The chat's preferences: a gear in the dock's header (the top of the chat, not the message line) and the panel it opens under the header.
// The location switch stays an icon in the header, one tap away, where it has always been (chat-location-switch.tsx); only what is rarely
// changed lives in here.
//
// The panel is a LIST of preference sections, so one more is a new entry in `SettingsPanel` and nothing else moves:
//   1. Bot behavior (spec D11): how the companion takes part in the room. One value for the whole room, held by the site: every member
//      reads it, only an organizer changes it (the site refuses anyone else; the page just does not offer the control).
//   2. Voice: the dictation settings (language, when it stops, the dictation log; voice-controls.tsx) while the trip's `web_chat_dictation`
//      switch is on. With the switch off (everywhere, by default) a disabled "Voice" row that says it is coming, so the place is kept.
//
// The panel is a sibling of the header, not inside it: the header takes a pointer press anywhere that is not a button, to drag the sheet,
// and that would fight the controls in here.
import { Settings2 } from "lucide-react";
import { BOT_BEHAVIORS, type BotBehavior } from "./chat-api";
import { SETTINGS_ID, VoiceSettings, type VoiceSettingsProps } from "./voice-controls";

type Lang = "he" | "en";
const copy = (lang: Lang, en: string, he: string) => (lang === "he" ? he : en);

export function SettingsButton({ lang, open, onToggle }: { lang: Lang; open: boolean; onToggle: () => void }) {
  const label = copy(lang, "Preferences", "העדפות");
  return (
    <button type="button" className={`chat-tool chat-settings-btn${open ? " is-on" : ""}`} aria-label={label} title={label}
      aria-expanded={open} aria-controls={SETTINGS_ID} onClick={onToggle}>
      <Settings2 size={16} aria-hidden="true" />
    </button>
  );
}

/**
 * What each Bot behavior is called and what it does, in the words a family reads. Hebrew is flagged for a native review before a release
 * (docs/specs/sprint-9/x-web-group-chat.md, D11).
 */
export function behaviorCopy(lang: Lang, value: BotBehavior): { title: string; hint: string } {
  switch (value) {
    case "judge": return {
      title: copy(lang, "Joins in", "מצטרף לשיחה"),
      hint: copy(lang, "“Ask the companion” starts off. The companion also reads messages sent with it off, and joins in when one is meant for it.",
        "‏„לשאול את העוזר” כבוי מראש. העוזר קורא גם הודעות שנשלחו כשהוא כבוי, ומצטרף כשהודעה מיועדת לו."),
    };
    case "quiet": return {
      title: copy(lang, "Only when called", "רק כשקוראים לו"),
      hint: copy(lang, "“Ask the companion” starts off. The companion answers only when you turn it on for a message, or call it by name.",
        "‏„לשאול את העוזר” כבוי מראש. העוזר עונה רק כשמפעילים אותו להודעה, או כשפונים אליו בשם."),
    };
    default: return {
      title: copy(lang, "Default", "ברירת מחדל"),
      hint: copy(lang, "“Ask the companion” starts on. A message sent with it on gets an answer; sent with it off it is for the family only.",
        "‏„לשאול את העוזר” מופעל מראש. הודעה שנשלחת כשהוא פעיל מקבלת מענה; כשהוא כבוי היא למשפחה בלבד."),
    };
  }
}

export type BotBehaviorProps = {
  behavior: BotBehavior;
  /** An organizer (a main or a secondary one). Everyone else reads the value and cannot change it. */
  canEdit: boolean;
  saving: boolean;
  /** The last change was not saved (the site refused, or could not be reached). */
  failed: boolean;
  onChange: (value: BotBehavior) => void;
};

export function BotBehaviorSection({ lang, behavior, canEdit, saving, failed, onChange }: BotBehaviorProps & { lang: Lang }) {
  const title = copy(lang, "Bot behavior", "התנהגות העוזר");
  const current = behaviorCopy(lang, behavior);
  return (
    <section className="chat-settings-group chat-pref" aria-label={title}>
      <h3>{title}</h3>
      {canEdit ? (
        <div role="radiogroup" aria-label={title} className="chat-pref-options">
          {BOT_BEHAVIORS.map((value) => {
            const text = behaviorCopy(lang, value);
            const on = value === behavior;
            return (
              <label key={value} className={`chat-pref-option${on ? " is-on" : ""}`}>
                <input type="radio" name="chat-bot-behavior" value={value} checked={on} disabled={saving} onChange={() => { if (!on) onChange(value); }} />
                <span className="chat-pref-name">{text.title}</span>
                <small>{text.hint}</small>
              </label>
            );
          })}
        </div>
      ) : (
        <>
          <p className="chat-pref-current"><strong>{current.title}</strong><small>{current.hint}</small></p>
          <small className="chat-pref-note">{copy(lang, "Only organizers can change this.", "רק מארגנים יכולים לשנות את זה.")}</small>
        </>
      )}
      {failed ? <p className="chat-notice" role="alert">{copy(lang, "That was not saved. Try again.", "השינוי לא נשמר. נסו שוב.")}</p> : null}
    </section>
  );
}

/** The place kept for the voice preferences while dictation is switched off: visible, not usable, and saying so. */
function VoiceComingSoon({ lang }: { lang: Lang }) {
  const title = copy(lang, "Voice", "קול");
  return (
    <button type="button" className="chat-pref-row" disabled>
      <span className="chat-pref-name">{title}</span>
      <small>{copy(lang, "Coming soon", "בקרוב")}</small>
    </button>
  );
}

export type SettingsPanelProps = {
  lang: Lang;
  bot: BotBehaviorProps;
  /** The dictation settings, or null while dictation is switched off. */
  voice: Omit<VoiceSettingsProps, "lang"> | null;
};

export function SettingsPanel({ lang, bot, voice }: SettingsPanelProps) {
  return (
    <div id={SETTINGS_ID} className="chat-settings" role="region" aria-label={copy(lang, "Preferences", "העדפות")}>
      <BotBehaviorSection lang={lang} {...bot} />
      {voice ? <VoiceSettings lang={lang} {...voice} /> : <VoiceComingSoon lang={lang} />}
    </div>
  );
}
