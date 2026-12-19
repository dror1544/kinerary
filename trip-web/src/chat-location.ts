// The phone's location for the trip chat (docs/specs/sprint-9/x-web-group-chat.md, slice S11, D9; AC-38 and AC-39).
//
// The rules this file keeps, in the order a member meets them:
//   - The switch is OFF on every device until the member turns it on (`kinerary.chat.location` in this browser's localStorage). While it is
//     off nothing here calls `navigator.geolocation`: the browser never asks for permission (AC-38).
//   - Turning it on asks for permission at that moment (`takeFix`), so a refusal is learnt at once and the switch stays off.
//   - A location is taken only when an ADDRESSED message of the member's own is sent, never in the background (not even to warm the
//     phone's position when the dock opens), never for a "family only" message, and the fix must be at most two minutes old by the
//     position's OWN timestamp (`maximumAge` alone is a request, not a proof). The server accepts up to 2 min 30 s on arrival
//     (LOCATION_FIX_MAX_AGE_MS in server/trip-chat.js), so the client's two minutes leave the request's travel time as margin.
//   - The fix is rounded to 3 decimals (about 100 m) before it leaves this file; accuracy to whole metres.
//   - A phone often hands back a cached position whose own time is old (Android Chrome, until another app has made the OS take a fresh
//     one). So a stale, slow or unavailable first look is retried ONCE, asking for a position taken now (`maximumAge: 0`).
//   - Only a REFUSAL (denied), or a browser that cannot share a location, turns the switch off. A failure that may pass (still stale after
//     the retry, too slow, unavailable) sends this message without a location, keeps the switch on, and says so in a soft note.
import type { ChatFix } from "./chat-api";

export const LOCATION_KEY = "kinerary.chat.location";
/** A fix older than this is not used (AC-39). Also the `maximumAge` asked of the browser on the first look. */
export const FIX_MAX_AGE_MS = 120_000;
/** How long the browser has to answer the first look before the retry. */
export const FIX_TIMEOUT_MS = 8_000;
/** The one retry asks for a position taken now and may take longer: the phone may have to wake its location service. */
export const FIX_RETRY_TIMEOUT_MS = 12_000;

export type FixFailure = "denied" | "unavailable" | "timeout" | "stale" | "unsupported";
/** A failure that says nothing about the member's choice and may pass by itself: the switch stays as it is. */
export const isTransient = (reason: FixFailure): boolean => reason === "stale" || reason === "timeout" || reason === "unavailable";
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

/** One call to the browser. Resolves, never rejects. */
function look(options: PositionOptions, now: () => number): Promise<FixResult> {
  return new Promise((resolve) => {
    try {
      navigator.geolocation.getCurrentPosition(
        (position) => {
          const finite = [position.coords.latitude, position.coords.longitude, position.coords.accuracy, position.timestamp].every(Number.isFinite);
          if (!finite) return resolve({ ok: false, reason: "unavailable" });
          // The browser may hand back a cached position older than asked, or the clock may disagree: the position's own time decides.
          if (now() - position.timestamp > FIX_MAX_AGE_MS || position.timestamp - now() > 60_000) return resolve({ ok: false, reason: "stale" });
          resolve({ ok: true, fix: roundFix(position) });
        },
        (error) => resolve({ ok: false, reason: error.code === 1 ? "denied" : error.code === 3 ? "timeout" : "unavailable" }),
        options,
      );
    } catch {
      resolve({ ok: false, reason: "unavailable" });
    }
  });
}

/**
 * One look at where the phone is, and a second, for a position taken now, when the first was stale, slow or unavailable (never after a
 * refusal). The second is judged by the same timestamp rule: a position is never relabelled as newer than the phone says it is.
 * Resolves, never rejects.
 */
export async function takeFix(now: () => number = Date.now): Promise<FixResult> {
  if (!locationSupported()) return { ok: false, reason: "unsupported" };
  const first = await look({ maximumAge: FIX_MAX_AGE_MS, timeout: FIX_TIMEOUT_MS, enableHighAccuracy: false }, now);
  if (first.ok || !isTransient(first.reason)) return first;
  return look({ maximumAge: 0, timeout: FIX_RETRY_TIMEOUT_MS, enableHighAccuracy: true }, now);
}

/** The reasons that turn the switch off: the member refused, or the browser cannot do it at all. */
export type OffReason = "denied" | "unsupported";

/** The short reason shown when the switch turns itself off. */
export function failureText(reason: OffReason, lang: "he" | "en"): string {
  const en: Record<OffReason, string> = {
    denied: "Location is blocked for this site in your browser, so it was turned off.",
    unsupported: "This browser cannot share a location.",
  };
  const he: Record<OffReason, string> = {
    denied: "המיקום חסום לאתר הזה בדפדפן, ולכן כובה.",
    unsupported: "הדפדפן הזה לא יכול לשתף מיקום.",
  };
  return (lang === "he" ? he : en)[reason];
}

/**
 * The soft note for a failure that may pass: said when a message went without its location ("send"), or when the switch was turned on
 * but the phone could not say where it is just then ("on"). The switch stays on in both.
 */
export function softNote(when: "send" | "on", lang: "he" | "en"): string {
  const en = {
    send: "Couldn't get a fresh location this time, so the message was sent without it.",
    on: "Location is on, but your phone couldn't say where it is just now. Messages go without it until it can.",
  };
  const he = {
    send: "לא הצלחנו לקבל מיקום עדכני הפעם, ולכן ההודעה נשלחה בלעדיו.",
    on: "המיקום פועל, אבל הטלפון לא הצליח לקבוע איפה אתם כרגע. הודעות יישלחו בלעדיו עד שיצליח.",
  };
  return (lang === "he" ? he : en)[when];
}
