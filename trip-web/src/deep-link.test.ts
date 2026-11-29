/**
 * The addresses the trip site gives a day, a plan item, a booking and the chat
 * (docs/specs/sprint-9/x-web-group-chat.md, S2 — AC-2 and AC-5 at the parser).
 */
import { describe, expect, it } from "vitest";
import { hrefFor, isValidDeepLink, parseDeepLink, type DeepLink } from "./deep-link";

describe("parseDeepLink: the five addresses", () => {
  it.each<[string, DeepLink]>([
    ["#/plan/2026-12-03", { kind: "day", date: "2026-12-03" }],
    ["#/plan/item/itm_mj3k2_a1b2c3d4e5f6", { kind: "item", uid: "itm_mj3k2_a1b2c3d4e5f6" }],
    ["#/plan/item/cfg_0123456789abcdef", { kind: "item", uid: "cfg_0123456789abcdef" }],
    ["#/bookings/12", { kind: "booking", id: 12 }],
    ["#/chat", { kind: "chat" }],
    ["#/chat/m/345", { kind: "chat", messageId: 345 }],
  ])("%s", (hash, link) => {
    expect(parseDeepLink(hash)).toEqual(link);
  });

  it("takes the hash with or without the leading #", () => {
    expect(parseDeepLink("/bookings/7")).toEqual({ kind: "booking", id: 7 });
    expect(parseDeepLink("#/bookings/7")).toEqual({ kind: "booking", id: 7 });
  });

  it("decodes a percent-encoded uid, then validates the decoded value", () => {
    expect(parseDeepLink("#/plan/item/%69tm_1")).toEqual({ kind: "item", uid: "itm_1" });
    expect(parseDeepLink("#/plan/item/a%2Fb")).toBeNull();
  });
});

describe("parseDeepLink: the old addresses are not deep links (AC-3 stays with App)", () => {
  it.each(["#journey", "#bookings", "#companion", "#today", "#enroll=abc123", "", "#", "journey"])("%j -> null", (hash) => {
    expect(parseDeepLink(hash)).toBeNull();
  });
});

describe("parseDeepLink: malformed or unknown -> null, and never throws (AC-5)", () => {
  const bad = [
    "#/", "#/plan", "#/plan/", "#/plan/item", "#/plan/item/", "#/chat/", "#/chat/m", "#/chat/m/", "#/bookings", "#/bookings/",
    "#/nowhere", "#/plan/2026-12-03/extra", "#/plan/item/a/b", "#/chat/x/1", "#/bookings/1/2",
    // dates: shape and calendar
    "#/plan/2026-13-01", "#/plan/2026-02-30", "#/plan/2026-2-3", "#/plan/20261203", "#/plan/2026-12-03T00:00", "#/plan/0000-00-00",
    // uids
    "#/plan/item/" + "a".repeat(65), "#/plan/item/has.dot", "#/plan/item/has space", "#/plan/item/%E0%A4%A", "#/plan/item/%", "#/plan/item/%00",
    "#/plan/item/<script>", "#/plan/item/..", "#/plan/item/%2e%2e",
    // ids
    "#/bookings/0", "#/bookings/-1", "#/bookings/1.5", "#/bookings/1e3", "#/bookings/0x10", "#/bookings/007", "#/bookings/1234567890",
    "#/bookings/abc", "#/bookings/%31%32", "#/chat/m/0", "#/chat/m/-5", "#/chat/m/9999999999",
  ];
  it.each(bad)("%j -> null", (hash) => {
    expect(() => parseDeepLink(hash)).not.toThrow();
    expect(parseDeepLink(hash)).toBeNull();
  });

  it("accepts the edges: a 64-character uid, a nine-digit id, a leap day", () => {
    expect(parseDeepLink("#/plan/item/" + "a".repeat(64))).toEqual({ kind: "item", uid: "a".repeat(64) });
    expect(parseDeepLink("#/bookings/999999999")).toEqual({ kind: "booking", id: 999999999 });
    expect(parseDeepLink("#/plan/2028-02-29")).toEqual({ kind: "day", date: "2028-02-29" });
    expect(parseDeepLink("#/plan/2026-02-29")).toBeNull();
  });

  it("is total over odd input", () => {
    for (const odd of [undefined, null, 5, {}, "\u0000", "#/plan/item/\uD800"] as unknown[]) {
      expect(() => parseDeepLink(odd as string)).not.toThrow();
      expect(parseDeepLink(odd as string)).toBeNull();
    }
  });
});

describe("hrefFor", () => {
  const links: DeepLink[] = [
    { kind: "day", date: "2026-12-03" },
    { kind: "item", uid: "itm_mj3k2_a1b2c3d4e5f6" },
    { kind: "booking", id: 12 },
    { kind: "chat" },
    { kind: "chat", messageId: 345 },
  ];
  it("writes the canonical address", () => {
    expect(links.map(hrefFor)).toEqual([
      "#/plan/2026-12-03", "#/plan/item/itm_mj3k2_a1b2c3d4e5f6", "#/bookings/12", "#/chat", "#/chat/m/345",
    ]);
  });
  it.each(links)("round-trips %j", (link) => {
    expect(parseDeepLink(hrefFor(link))).toEqual(link);
  });
  it("refuses a link the parser would refuse, rather than write an address that opens the default tab", () => {
    for (const link of [
      { kind: "item", uid: "has.dot" }, { kind: "day", date: "2026-02-30" }, { kind: "booking", id: 0 },
      { kind: "booking", id: 1.5 }, { kind: "chat", messageId: -1 }, { kind: "nope" },
    ] as unknown as DeepLink[]) {
      expect(isValidDeepLink(link)).toBe(false);
      expect(() => hrefFor(link)).toThrow();
    }
    for (const link of links) expect(isValidDeepLink(link)).toBe(true);
  });
});
