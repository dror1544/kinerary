// The phone's location for the trip chat (docs/specs/sprint-9/x-web-group-chat.md, slice S11, D9; AC-38 and AC-39).
//
// The rules this file keeps, in the order a member meets them:
//   - The switch is OFF on every device until the member turns it on (`kinerary.chat.location` in this browser's localStorage). While it is
//     off nothing here calls `navigator.geolocation`: the browser never asks for permission (AC-38).
//   - Turning it on asks for permission at that moment (`takeFix`), so a refusal is learnt at once and the switch stays off.
//   - A location is taken only when an ADDRESSED message of the member's own is sent, never in the background, never for a "family only"
//     message, and the fix must be at most two minutes old by the position's OWN timestamp (`maximumAge` alone is a request, not a proof).
//   - The fix is rounded to 3 decimals (about 100 m) before it leaves this file; accuracy to whole metres.
//   - Any failure (refused, no signal, too slow, too old) sends the message without a location, turns the switch off and says why.
import type { ChatFix } from "./chat-api";

export const LOCATION_KEY = "kinerary.chat.location";
/** A fix older than this is not used (AC-39). Also the `maximumAge` asked of the browser. */
export const FIX_MAX_AGE_MS = 120_000;
/** How long the browser has to answer before the message goes without one. */
export const FIX_TIMEOUT_MS = 8_000;

export type FixFailure = "denied" | "unavailable" | "timeout" | "stale" | "unsupported";
export type FixResult = { ok: true; fix: ChatFix } | { ok: false; reason: FixFailure };

export const locationSupported = (): boolean => typeof navigator !== "undefined" && "geolocation" in navigator && Boolean(navigator.geolocation);

export function locationEnabled(): boolean {
  try { return localStorage.getItem(LOCATION_KEY) === "on"; } catch { return false; }
}

export function storeLocationEnabled(on: boolean): void {
  try { if (on) localStorage.setItem(LOCATION_KEY, "on"); else localStorage.removeItem(LOCATION_KEY); } catch { /* a browser that cannot keep it keeps it off */ }
}

const round3 = (value: number) => Math.round(value * 1000) / 1000;

/** The record a message carries, from what the browser reported. Rounded here and nowhere else. */
export function roundFix(position: { coords: { latitude: number; longitude: number; accuracy: number }; timestamp: number }): ChatFix {
  return {
    lat: round3(position.coords.latitude),
    lng: round3(position.coords.longitude),
    accuracy_m: Math.max(0, Math.round(position.coords.accuracy)),
    taken_at: new Date(Math.floor(position.timestamp / 1000) * 1000).toISOString(),
  };
}

/** One look at where the phone is. Resolves, never rejects. */
export function takeFix(now: () => number = Date.now): Promise<FixResult> {
  if (!locationSupported()) return Promise.resolve({ ok: false, reason: "unsupported" });
  return new Promise((resolve) => {
    navigator.geolocation.getCurrentPosition(
      (position) => {
        const finite = [position.coords.latitude, position.coords.longitude, position.coords.accuracy, position.timestamp].every(Number.isFinite);
        if (!finite) return resolve({ ok: false, reason: "unavailable" });
        // The browser may hand back a cached position older than asked, or the clock may disagree: the position's own time decides.
        if (now() - position.timestamp > FIX_MAX_AGE_MS || position.timestamp - now() > 60_000) return resolve({ ok: false, reason: "stale" });
        resolve({ ok: true, fix: roundFix(position) });
      },
      (error) => resolve({ ok: false, reason: error.code === 1 ? "denied" : error.code === 3 ? "timeout" : "unavailable" }),
      { maximumAge: FIX_MAX_AGE_MS, timeout: FIX_TIMEOUT_MS, enableHighAccuracy: false },
    );
  });
}

/** The short reason shown when the switch turns itself off. */
export function failureText(reason: FixFailure, lang: "he" | "en"): string {
  const en: Record<FixFailure, string> = {
    denied: "Location is blocked for this site in your browser, so it was turned off.",
    unavailable: "Your phone could not tell where it is, so location was turned off.",
    timeout: "Your phone took too long to find you, so location was turned off.",
    stale: "Your phone's last location was too old, so location was turned off.",
    unsupported: "This browser cannot share a location.",
  };
  const he: Record<FixFailure, string> = {
    denied: "המיקום חסום לאתר הזה בדפדפן, ולכן כובה.",
    unavailable: "הטלפון לא הצליח לקבוע איפה אתם, ולכן המיקום כובה.",
    timeout: "הטלפון התעכב מדי באיתור המיקום, ולכן הוא כובה.",
    stale: "המיקום האחרון בטלפון ישן מדי, ולכן המיקום כובה.",
    unsupported: "הדפדפן הזה לא יכול לשתף מיקום.",
  };
  return (lang === "he" ? he : en)[reason];
}
