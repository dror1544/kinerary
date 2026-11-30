import { afterEach, describe, expect, it, vi } from "vitest";
import { newNonce, readRow } from "./chat-api";

afterEach(() => vi.unstubAllGlobals());

const base = { seq: 5, change_seq: 9, author_kind: "member", author: "avi", text: "hello", blocks: null, addressed: 1, relay_state: "pending", created_at: "2026-12-03T09:00:00Z" };

describe("readRow: what the server sent, as something the page can draw", () => {
  it("reads a well-formed row", () => {
    expect(readRow(base)).toEqual({ seq: 5, change_seq: 9, author_kind: "member", author: "avi", text: "hello", addressed: true, relay_state: "pending", created_at: "2026-12-03T09:00:00Z", blocks: [], attachments: [] });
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

  it("keeps the audience only as a string", () => {
    expect(readRow({ ...base, audience: "organizers" })!.audience).toBe("organizers");
    expect("audience" in readRow({ ...base, audience: 7 })!).toBe(false);
  });
});

describe("readRow: blocks (S8, AC-28/AC-29)", () => {
  const companion = { ...base, author_kind: "companion", author: null };
  const action = { type: "action", action: "navigate", id: "itm_a", target: { type: "item", id: "itm_a" } };

  it("a companion row keeps the blocks the registry knows, in order", () => {
    const row = readRow({ ...companion, blocks: [{ type: "item", id: "itm_a" }, action, { type: "day", id: "2026-12-03" }, { type: "booking", id: "17" }] })!;
    expect(row.blocks).toEqual([{ type: "item", id: "itm_a" }, action, { type: "day", id: "2026-12-03" }, { type: "booking", id: "17" }]);
  });

  it("a member row, a system row and an unknown kind never carry blocks, whatever the response says", () => {
    for (const kind of ["member", "system", "organizer-note"]) {
      expect(readRow({ ...base, author_kind: kind, blocks: [{ type: "item", id: "itm_a" }] })!.blocks).toEqual([]);
    }
  });

  it("anything outside the closed registry is dropped, and the rest still draws", () => {
    const blocks = [
      { type: "item", id: "<script>alert(1)</script>" }, { type: "item", id: "javascript:alert(1)" }, { type: "item", id: "a b" }, { type: "item", id: "x".repeat(65) },
      { type: "day", id: "2026-02-30" }, { type: "day", id: "2026-12-3" }, { type: "booking", id: "0" }, { type: "booking", id: "007" }, { type: "booking", id: 17 },
      { type: "link", id: "https://evil.test" }, { type: "html", id: "<b>" }, { type: "hasOwnProperty", id: "a" }, { type: "item" }, { id: "itm_a" }, null, "item:itm_a", 7,
      { type: "action", action: "format", id: "a", target: { type: "item", id: "a" } },
      { type: "action", action: "call", id: "a", target: { type: "day", id: "2026-12-03" } },
      { type: "action", action: "call", id: "a", target: { type: "item", id: "tel:+15551234567" } },
      { type: "action", action: "toString", id: "a", target: { type: "item", id: "a" } },
      { type: "action", action: "call", id: "a" },
      { type: "item", id: "itm_ok" },
    ];
    expect(readRow({ ...companion, blocks })!.blocks).toEqual([{ type: "item", id: "itm_ok" }]);
  });

  it("not an array, null and a string are no blocks; a repeat is one; at most eight", () => {
    for (const bad of [null, undefined, "x", 3, {}, { type: "item", id: "a" }]) expect(readRow({ ...companion, blocks: bad })!.blocks).toEqual([]);
    expect(readRow({ ...companion, blocks: [{ type: "item", id: "a" }, { type: "item", id: "a" }] })!.blocks).toHaveLength(1);
    const many = Array.from({ length: 12 }, (_, i) => ({ type: "booking", id: String(i + 1) }));
    expect(readRow({ ...companion, blocks: many })!.blocks).toHaveLength(8);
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
