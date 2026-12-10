// "The companion is working": which rows get the three animated dots, and for how long.
//
// Nothing is asked of the site or the relay for this. A member's addressed row (or a switch-off row the relay forwarded) is `delivered` from the moment the relay has handed it to
// the companion until the companion answers (`answered`), the relay gives the turn up (`unanswered`, after two minutes), or it never got
// there (`pending`, `expired`). Every member already receives that state for every visible row (server/trip-chat.js `toRow`), so the dots
// can be drawn for the asker (on the state line under their own message) and for everyone else (a typing bubble at the foot of the
// thread) from the same data, and they move with the same live revision as the rows: no extra request, no extra write.
//
// THE CAP. WORKING_CAP_MS is the number the relay's own indicator stops at (control-plane/api/src/relay/interim.ts, pinned by a test): after
// it, the dots stop quietly and nothing replaces them. It is counted two ways and the shorter wins: from when this browser first saw the
// row `delivered` (a wrong clock cannot keep it going), and from the row's own age (a row left `delivered` by a relay that restarted under
// it must not animate for five minutes every time somebody opens the page). On the web the row itself ends sooner, at the relay's
// two-minute hold; the cap is the same safety net as everywhere else.
import { useEffect, useRef, useState } from "react";
import type { ChatRow } from "./chat-api";

export const WORKING_CAP_MS = 5 * 60_000;

/**
 * A member row that the companion has taken and not yet answered. Addressed or not: a row with "Ask companion" off that the relay FORWARDED
 * (Bot behavior judge or quiet, spec D11/AC-53) is moved to `delivered` like a turn, and `delivered` is a state only the relay gives.
 */
export function isWorkingRow(row: ChatRow): boolean {
  return row.author_kind === "member" && row.relay_state === "delivered";
}

export function useWorking(rows: readonly ChatRow[]): { dotsFor(seq: number): boolean; working: readonly ChatRow[] } {
  const firstSeen = useRef(new Map<number, number>());
  const [, redraw] = useState(0);
  const now = Date.now();
  const live = rows.filter(isWorkingRow);
  const liveSeqs = new Set(live.map((row) => row.seq));
  for (const seq of [...firstSeen.current.keys()]) if (!liveSeqs.has(seq)) firstSeen.current.delete(seq);
  for (const seq of liveSeqs) if (!firstSeen.current.has(seq)) firstSeen.current.set(seq, now);

  /** The moment (browser clock) the dots for a row stop. */
  const until = (row: ChatRow): number => {
    const seen = firstSeen.current.get(row.seq) ?? now;
    const made = Date.parse(row.created_at);
    return Math.min(seen + WORKING_CAP_MS, Number.isFinite(made) ? made + WORKING_CAP_MS : Infinity);
  };
  const showing = live.filter((row) => until(row) > now);
  const next = showing.reduce((soonest, row) => Math.min(soonest, until(row)), Infinity);

  useEffect(() => {
    if (next === Infinity) return;
    // Nothing moves the live revision when a cap runs out, so the page draws itself again at that moment.
    const timer = setTimeout(() => redraw((n) => n + 1), Math.max(0, next - Date.now()) + 25);
    return () => clearTimeout(timer);
  }, [next]);

  const seqs = new Set(showing.map((row) => row.seq));
  return { dotsFor: (seq) => seqs.has(seq), working: showing };
}
