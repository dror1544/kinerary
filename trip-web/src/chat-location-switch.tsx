// The "Let the companion use my location" switch in the trip chat's header (S11, D9; AC-38 and AC-39).
//
// Off by default on every device. Turning it on asks the browser for permission at that moment, so a refusal is learnt at once and the
// switch stays off with a short reason. While it is on, an ADDRESSED message of the member's own takes a fresh fix as it is sent
// (`fixForSend`); a "family only" message never does. A refusal at send time sends the message without a location, turns the switch off
// and says why; a failure that may pass (stale, slow or unavailable, even after the retry in `takeFix`) sends the message without a
// location, KEEPS the switch on, and says so in a soft note that goes away by itself. Nothing here is called while the switch is off, so
// the browser never asks (AC-38), and nothing is called when the dock opens: the fix is taken when the message is posted, never before.
import { useCallback, useEffect, useRef, useState } from "react";
import { MapPin } from "lucide-react";
import { botWho, enName, heTo, type BotWho } from "./chat-bot-copy";
import type { ChatFix } from "./chat-api";
import { failureText, isTransient, locationEnabled, locationSupported, softNote, storeLocationEnabled, takeFix, type OffReason } from "./chat-location";

type Lang = "he" | "en";
const copy = (lang: Lang, en: string, he: string) => (lang === "he" ? he : en);

/** How long a soft note stays: long enough to read, short enough not to still be there for the next message. */
export const SOFT_NOTE_MS = 10_000;

export function useLocationSwitch(lang: Lang) {
  const [on, setOn] = useState(locationEnabled);
  const [asking, setAsking] = useState(false);
  const [note, setNote] = useState<{ text: string; soft: boolean } | null>(null);
  const supported = locationSupported();
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  const say = useCallback((text: string | null, soft = false) => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    setNote(text ? { text, soft } : null);
    if (text && soft) timer.current = setTimeout(() => setNote(null), SOFT_NOTE_MS);
  }, []);

  const switchOff = useCallback((reason: OffReason) => {
    storeLocationEnabled(false);
    setOn(false);
    say(failureText(reason, lang));
  }, [lang, say]);

  const toggle = useCallback(async () => {
    if (asking) return;
    if (on) { storeLocationEnabled(false); setOn(false); say(null); return; }
    say(null);
    setAsking(true);
    const got = await takeFix(); // the browser's permission prompt appears here, and only here
    setAsking(false);
    if (got.ok || isTransient(got.reason)) {
      // Permission was not refused: a stale, slow or unavailable look says nothing about the member's choice.
      storeLocationEnabled(true);
      setOn(true);
      if (!got.ok) say(softNote("on", lang), true);
    } else {
      switchOff(got.reason as OffReason);
    }
  }, [asking, on, switchOff, say, lang]);

  /** The fix for the addressed message being sent now, or undefined: after a refusal the switch is off with a reason, otherwise it stays on with a soft note. */
  const fixForSend = useCallback(async (): Promise<ChatFix | undefined> => {
    if (!on) return undefined;
    const got = await takeFix();
    if (got.ok) { say(null); return got.fix; }
    if (isTransient(got.reason)) say(softNote("send", lang), true);
    else switchOff(got.reason as OffReason);
    return undefined;
  }, [on, switchOff, say, lang]);

  return { on, asking, notice: note?.text ?? null, noticeSoft: note?.soft ?? false, supported, toggle, fixForSend };
}

/** An icon and nothing else (the words are its name for a screen reader and its tooltip): the message line keeps the room. The refusal notice is `state.notice`, drawn by the dock where the message is written. */
export function LocationSwitch({ lang, state, bot = botWho(undefined) }: { lang: Lang; state: ReturnType<typeof useLocationSwitch>; bot?: BotWho }) {
  if (!state.supported) return null;
  const label = copy(lang, `Let ${enName(bot)} use my location`, `לאפשר ${heTo(bot)} להשתמש במיקום שלי`);
  return (
    <button type="button" role="switch" aria-checked={state.on} aria-busy={state.asking} aria-label={label} title={label}
      className={`chat-tool chat-loc-switch${state.on ? " is-on" : ""}`} onClick={() => void state.toggle()}>
      <MapPin size={16} aria-hidden="true" />
    </button>
  );
}
