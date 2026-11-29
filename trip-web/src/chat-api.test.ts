import { afterEach, describe, expect, it, vi } from "vitest";
import { newNonce, readRow } from "./chat-api";

afterEach(() => vi.unstubAllGlobals());

const base = { seq: 5, change_seq: 9, author_kind: "member", author: "avi", text: "hello", blocks: null, addressed: 1, relay_state: "pending", created_at: "2026-12-03T09:00:00Z" };

describe("readRow: what the server sent, as something the page can draw", () => {
  it("reads a well-formed row", () => {
    expect(readRow(base)).toEqual({ seq: 5, change_seq: 9, author_kind: "member", author: "avi", text: "hello", addressed: true, relay_state: "pending", created_at: "2026-12-03T09:00:00Z" });
  });

  it("drops what is not a row: no seq, a seq that is not a whole number, text that is not a string", () => {
    for (const bad of [null, undefined, "x", 3, [], {}, { ...base, seq: 0 }, { ...base, seq: -1 }, { ...base, seq: 1.5 }, { ...base, seq: "5" }, { ...base, text: 12 }, { ...base, text: null }]) {
      expect(readRow(bad)).toBeNull();
    }
  });

  it("fails safe: an unknown author kind is a system line, an unknown state promises nothing", () => {
    expect(readRow({ ...base, author_kind: "organizer-note" })?.author_kind).toBe("system");
    expect(readRow({ ...base, relay_state: "levitating" })?.relay_state).toBe("local");
  });

  it("addressed is the server's own reading: only a plain 0 (or false) means family-only", () => {
    expect(readRow({ ...base, addressed: 0 })?.addressed).toBe(false);
    expect(readRow({ ...base, addressed: false })?.addressed).toBe(false);
    expect(readRow({ ...base, addressed: 1 })?.addressed).toBe(true);
    expect(readRow({ ...base, addressed: undefined })?.addressed).toBe(true);
  });

  it("never carries blocks (S8 draws them), and keeps the audience only as a string", () => {
    const row = readRow({ ...base, blocks: [{ type: "day", id: "2026-12-04" }], audience: "organizers" })!;
    expect("blocks" in row).toBe(false);
    expect(row.audience).toBe("organizers");
    expect("audience" in readRow({ ...base, audience: 7 })!).toBe(false);
  });
});

describe("newNonce: the server's pattern, with or without crypto.randomUUID", () => {
  const pattern = /^[A-Za-z0-9_.:-]{1,64}$/;
  it("uses randomUUID when there is one", () => {
    vi.stubGlobal("crypto", { randomUUID: () => "123e4567-e89b-12d3-a456-426614174000" });
    expect(newNonce()).toMatch(pattern);
  });
  it("falls back without it, and two nonces differ", () => {
    vi.stubGlobal("crypto", {});
    const a = newNonce();
    const b = newNonce();
    expect(a).toMatch(pattern);
    expect(b).toMatch(pattern);
    expect(a).not.toBe(b);
  });
});
