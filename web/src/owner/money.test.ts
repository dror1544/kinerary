import { describe, expect, it } from "vitest";
import { money } from "./money";

describe("money on the Cost page", () => {
  it("is two decimals everywhere, rounded half up on the digits", () => {
    expect(money("1.25")).toBe("$1.25");
    expect(money("0.016")).toBe("$0.02");
    expect(money("0.50")).toBe("$0.50");
    expect(money("162.664999")).toBe("$162.66");
    expect(money("1234.505")).toBe("$1,234.51");
    expect(money("123456789012345678.129999")).toBe("$123,456,789,012,345,678.13");
    expect(money("0")).toBe("$0.00");
  });
  it("says <$0.01 for anything above nothing and under one cent, decided on the decimal string before rounding", () => {
    expect(money("0.009")).toBe("<$0.01");
    expect(money("0.00004")).toBe("<$0.01");
    expect(money("0.005")).toBe("<$0.01");
    expect(money("0.01")).toBe("$0.01");
    expect(money("0.0149")).toBe("$0.01");
  });
  it("keeps unknown as the word, never a zero", () => {
    expect(money(null)).toBe("unknown");
    expect(money("not a number")).toBe("unknown");
  });
});
