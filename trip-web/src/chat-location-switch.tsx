// The "Let the companion use my location" switch in the trip chat's composer (S11, D9; AC-38 and AC-39).
//
// Off by default on every device. Turning it on asks the browser for permission at that moment, so a refusal is learnt at once and the
// switch stays off with a short reason. While it is on, an ADDRESSED message of the member's own takes a fresh fix as it is sent
// (`fixForSend`); a "family only" message never does. Any failure at send time sends the message without a location, turns the
// switch off and says why. Nothing here is called while the switch is off, so the browser never asks (AC-38).
import { useCallback, useState } from "react";
import { MapPin } from "lucide-react";
import type { ChatFix } from "./chat-api";
import { failureText, locationEnabled, locationSupported, storeLocationEnabled, takeFix, type FixFailure } from "./chat-location";

type Lang = "he" | "en";
const copy = (lang: Lang, en: string, he: string) => (lang === "he" ? he : en);

export function useLocationSwitch(lang: Lang) {
  const [on, setOn] = useState(locationEnabled);
  const [asking, setAsking] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const supported = locationSupported();

  const switchOff = useCallback((reason: FixFailure) => {
    storeLocationEnabled(false);
    setOn(false);
    setNotice(failureText(reason, lang));
  }, [lang]);

  const toggle = useCallback(async () => {
    if (asking) return;
    if (on) { storeLocationEnabled(false); setOn(false); setNotice(null); return; }
    setNotice(null);
    setAsking(true);
    const got = await takeFix(); // the browser's permission prompt appears here, and only here
    setAsking(false);
    if (got.ok) { storeLocationEnabled(true); setOn(true); } else switchOff(got.reason);
  }, [asking, on, switchOff]);

  /** The fix for the addressed message being sent now, or undefined (and the switch off with a reason) when there is none. */
  const fixForSend = useCallback(async (): Promise<ChatFix | undefined> => {
    if (!on) return undefined;
    const got = await takeFix();
    if (got.ok) return got.fix;
    switchOff(got.reason);
    return undefined;
  }, [on, switchOff]);

  return { on, asking, notice, supported, toggle, fixForSend };
}

/** An icon and nothing else (the words are its name for a screen reader and its tooltip): the message line keeps the room. The refusal notice is `state.notice`, drawn by the dock where the message is written. */
export function LocationSwitch({ lang, state }: { lang: Lang; state: ReturnType<typeof useLocationSwitch> }) {
  if (!state.supported) return null;
  const label = copy(lang, "Let the companion use my location", "לאפשר לעוזר להשתמש במיקום שלי");
  return (
    <button type="button" role="switch" aria-checked={state.on} aria-busy={state.asking} aria-label={label} title={label}
      className={`chat-tool chat-loc-switch${state.on ? " is-on" : ""}`} onClick={() => void state.toggle()}>
      <MapPin size={16} aria-hidden="true" />
    </button>
  );
}
