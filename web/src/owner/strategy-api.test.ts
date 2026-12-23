import { describe, expect, it } from "vitest";
import { atLimitSentence, capitalised, chainWithLabels, formatAmount, formatFigure, formatStamp, NEVER_STOPS } from "./strategy-api";

/** The words and numbers of the F4 pages (items 6, 8, 9, 13 of the polish brief). */

describe("formatAmount", () => {
  it("shows tokens with a thousands separator", () => {
    expect(formatAmount("tokens", 41300)).toBe("41,300 tokens");
    expect(formatAmount("tokens", 1234567)).toBe("1,234,567 tokens");
  });
  it("shows dollars with two decimals", () => {
    expect(formatAmount("cost", 2)).toBe("$2.00");
    expect(formatAmount("cost", 6.8215)).toBe("$6.82");
    expect(formatAmount("cost", 1234.5)).toBe("$1,234.50");
    expect(formatAmount("cost", 0)).toBe("$0.00");
  });
  it("keeps up to four decimals under one cent, so a small amount does not read as nothing", () => {
    expect(formatAmount("cost", 0.0031)).toBe("$0.0031");
    expect(formatAmount("cost", 0.004)).toBe("$0.004");
    expect(formatAmount("cost", 0.0099)).toBe("$0.0099");
    expect(formatAmount("cost", 0.01)).toBe("$0.01");
    expect(formatAmount("cost", 0.025)).toBe("$0.03");
  });
  it("formatFigure is the same number without the unit word for tokens", () => {
    expect(formatFigure("tokens", 41300)).toBe("41,300");
    expect(formatFigure("cost", 6.8215)).toBe("$6.82");
  });
});

describe("formatStamp", () => {
  const now = new Date("2026-12-24T10:00:00Z");
  it("leaves out the year when it is the current year, and never shows seconds", () => {
    const out = formatStamp("2026-12-23T12:34:56Z", now, "en-US");
    expect(out).not.toMatch(/2026/);
    expect(out).not.toMatch(/:\d\d:\d\d/);
    expect(out).toMatch(/Dec 2[2-4]/);
  });
  it("shows the year for another year", () => {
    const out = formatStamp("2025-06-15T12:34:56Z", now, "en-US");
    expect(out).toMatch(/2025/);
    expect(out).not.toMatch(/:\d\d:\d\d/);
  });
  it("is empty for nothing and for a value that is not a date", () => {
    expect(formatStamp(null, now, "en-US")).toBe("");
    expect(formatStamp("not a date", now, "en-US")).toBe("");
  });
});

describe("chains and the limit's behaviour in words", () => {
  const runners = [{ id: "claude", label: "Claude (CLI)" }, { id: "openrouter", label: "OpenRouter" }];
  const chain = [{ runner: "claude", model: "claude-sonnet-5-5" }, { runner: "openrouter", model: "anthropic/claude-haiku-5.5" }];
  it("uses a runner's label, and its id only when the label is not known", () => {
    expect(chainWithLabels(chain, runners)).toBe("Claude (CLI) · claude-sonnet-5-5 → OpenRouter · anthropic/claude-haiku-5.5");
    expect(chainWithLabels(chain, undefined)).toBe("claude · claude-sonnet-5-5 → openrouter · anthropic/claude-haiku-5.5");
    expect(chainWithLabels([], runners)).toBeNull();
    expect(chainWithLabels(null, runners)).toBeNull();
  });
  it("says what a limit does at the limit: stop, switch and stop later, or switch and never stop", () => {
    expect(atLimitSentence({ unit: "cost", atLimit: "stop" }, runners)).toBe("At the limit, calls stop.");
    expect(atLimitSentence({ unit: "cost", atLimit: "switch", switchChain: chain.slice(1), stopAmount: 12 }, runners))
      .toBe("At the limit, calls switch to OpenRouter · anthropic/claude-haiku-5.5. Calls stop at $12.00.");
    expect(atLimitSentence({ unit: "tokens", atLimit: "switch", switchChain: chain.slice(1) }, runners))
      .toBe(`At the limit, calls switch to OpenRouter · anthropic/claude-haiku-5.5. ${NEVER_STOPS}`);
    expect(NEVER_STOPS).toBe("Calls never stop on the cheaper chain.");
  });
  it("capitalises the first letter only", () => {
    expect(capitalised("each person")).toBe("Each person");
    expect(capitalised("US dollars")).toBe("US dollars");
  });
});
