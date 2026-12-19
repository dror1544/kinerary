// The dictation log: the last few events of this visit's dictation, so a person (or the owner, with a screenshot) can see what the phone's
// speech recogniser actually did when it misbehaves. Kept in memory only: nothing is stored, nothing is sent, a reload clears it.
//
// What a line may hold: event names, counts, error codes, durations, reasons. NEVER what was said: the words of a dictation never come
// through here (voice.ts passes counts, not transcripts), and `logVoice` is the only way in.
import { useSyncExternalStore } from "react";

export const LOG_LINES = 30;

export type VoiceLogLine = { at: number; text: string; key?: string; count: number };

let lines: VoiceLogLine[] = [];
const listeners = new Set<() => void>();
const emit = () => { for (const listener of [...listeners]) listener(); };

/**
 * Add a line. A line with a `key` that follows a line with the same key replaces it and counts the repeat (a long dictation sends many
 * "result" events; one line per event would push everything else out of 30).
 */
export function logVoice(text: string, key?: string): void {
  const last = lines[lines.length - 1];
  if (key && last?.key === key) lines = [...lines.slice(0, -1), { at: Date.now(), text, key, count: last.count + 1 }];
  else lines = [...lines, { at: Date.now(), text, key, count: 1 }].slice(-LOG_LINES);
  emit();
}

export const voiceLog = (): readonly VoiceLogLine[] => lines;
export function clearVoiceLog(): void { lines = []; emit(); }

export function subscribeVoiceLog(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useVoiceLog(): readonly VoiceLogLine[] {
  return useSyncExternalStore(subscribeVoiceLog, voiceLog, voiceLog);
}

const pad = (value: number, size = 2) => String(value).padStart(size, "0");
/** "14:03:07.412 result: 1 final, 0 interim (x4)". */
export function formatLine(line: VoiceLogLine): string {
  const when = new Date(line.at);
  const clock = `${pad(when.getHours())}:${pad(when.getMinutes())}:${pad(when.getSeconds())}.${pad(when.getMilliseconds(), 3)}`;
  return `${clock} ${line.text}${line.count > 1 ? ` (x${line.count})` : ""}`;
}

/** Where dictation runs: what the browser says about itself, read when the log is shown. No user-agent string, no identifiers. */
export function describeEnvironment(): string {
  const w = typeof window === "undefined" ? undefined : (window as unknown as Record<string, unknown>);
  const nav = typeof navigator === "undefined" ? undefined : (navigator as unknown as Record<string, unknown>);
  const yes = (value: unknown) => (value ? "yes" : "no");
  const displayMode = typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(display-mode: standalone)").matches;
  const recognition = w?.SpeechRecognition ? "standard" : w?.webkitSpeechRecognition ? "webkit" : "none";
  return [
    `recognition=${recognition}`,
    `installed-app=${yes(displayMode || nav?.standalone === true)}`,
    `secure=${yes(w?.isSecureContext)}`,
    `online=${yes(nav?.onLine)}`,
    `visible=${yes(typeof document !== "undefined" && !document.hidden)}`,
  ].join(" ");
}
