// "The companion is working": the three dots and their cap (chat-working.ts). The dots are drawn from the rows' own `delivered` state,
// so nothing new is asked of the site or the relay; the cap is the same five minutes the relay's own indicator stops at.
import { act, cleanup, renderHook } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatRow } from "./chat-api";
import { isWorkingRow, useWorking, WORKING_CAP_MS } from "./chat-working";

const NOW = Date.parse("2026-12-05T10:00:00.000Z");

function row(seq: number, author: string, extra: Partial<ChatRow> = {}): ChatRow {
  return {
    seq, change_seq: seq, author_kind: "member", author, text: "hi", blocks: null, addressed: true, relay_state: "delivered",
    created_at: new Date(NOW).toISOString(), attachments: [], ...extra,
  } as ChatRow;
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe("the cap is the relay's own constant", () => {
  it("five minutes, and the same number the relay stops its indicator at", () => {
    expect(WORKING_CAP_MS).toBe(300_000);
    const relay = readFileSync(resolve(process.cwd(), "../control-plane/api/src/relay/interim.ts"), "utf8");
    expect(relay).toMatch(/export const WORKING_CAP_MS = 5 \* 60_000;/);
  });
});

describe("which rows are being worked on", () => {
  it("an addressed member row the companion has taken, and nothing else", () => {
    expect(isWorkingRow(row(1, "avi"))).toBe(true);
    expect(isWorkingRow(row(1, "avi", { relay_state: "pending" }))).toBe(false);
    expect(isWorkingRow(row(1, "avi", { relay_state: "answered" }))).toBe(false);
    expect(isWorkingRow(row(1, "avi", { relay_state: "unanswered" }))).toBe(false);
    expect(isWorkingRow(row(1, "avi", { relay_state: "expired" }))).toBe(false);
    // D11 / AC-54: a switch-off row the relay FORWARDED (judge YES, quiet named) is delivered while the companion works on it; one nobody
    // forwarded stays local and is not working, and an unaddressed row that is answered or let go is not working either.
    expect(isWorkingRow(row(1, "avi", { addressed: false }))).toBe(true);
    expect(isWorkingRow(row(1, "avi", { addressed: false, relay_state: "local" }))).toBe(false);
    expect(isWorkingRow(row(1, "avi", { addressed: false, relay_state: "answered" }))).toBe(false);
    expect(isWorkingRow(row(1, "avi", { addressed: false, relay_state: "unanswered" }))).toBe(false);
    expect(isWorkingRow(row(1, "avi", { author_kind: "companion", author: null }))).toBe(false);
  });
});

describe("useWorking", () => {
  it("dots for a delivered row until it is answered; they go with the state, no timer involved", () => {
    const { result, rerender } = renderHook(({ rows }) => useWorking(rows), { initialProps: { rows: [row(1, "avi")] } });
    expect(result.current.dotsFor(1)).toBe(true);
    rerender({ rows: [row(1, "avi", { relay_state: "answered" })] });
    expect(result.current.dotsFor(1)).toBe(false);
  });

  it("a row that was never delivered, or is somebody else's question, has none for the wrong row", () => {
    const { result } = renderHook(() => useWorking([row(1, "avi", { relay_state: "pending" }), row(2, "bat")]));
    expect(result.current.dotsFor(1)).toBe(false);
    expect(result.current.dotsFor(2)).toBe(true);
    expect(result.current.dotsFor(99)).toBe(false);
  });

  it("the cap: the dots stop quietly after five minutes with the row still delivered, and the page redraws itself at that moment", () => {
    const rows = [row(1, "avi")];
    const { result } = renderHook(() => useWorking(rows));
    expect(result.current.dotsFor(1)).toBe(true);
    act(() => { vi.advanceTimersByTime(WORKING_CAP_MS - 1000); });
    expect(result.current.dotsFor(1)).toBe(true);
    act(() => { vi.advanceTimersByTime(1100); });
    expect(result.current.dotsFor(1)).toBe(false);
  });

  it("a row that has been delivered for longer than the cap before the page opened never gets dots (the relay restarted under it)", () => {
    const stale = row(1, "avi", { created_at: new Date(NOW - WORKING_CAP_MS - 60_000).toISOString() });
    const { result } = renderHook(() => useWorking([stale]));
    expect(result.current.dotsFor(1)).toBe(false);
  });

  it("the cap counts from when THIS browser first saw the row delivered, so a wrong clock cannot keep it going", () => {
    const future = row(1, "avi", { created_at: new Date(NOW + 3_600_000).toISOString() });
    const { result } = renderHook(() => useWorking([future]));
    expect(result.current.dotsFor(1)).toBe(true);
    act(() => { vi.advanceTimersByTime(WORKING_CAP_MS + 100); });
    expect(result.current.dotsFor(1)).toBe(false);
  });

  it("leaves no timer behind when the rows go or the page does", () => {
    const { rerender, unmount } = renderHook(({ rows }) => useWorking(rows), { initialProps: { rows: [row(1, "avi")] } });
    expect(vi.getTimerCount()).toBe(1);
    rerender({ rows: [] });
    expect(vi.getTimerCount()).toBe(0);
    rerender({ rows: [row(2, "avi")] });
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
