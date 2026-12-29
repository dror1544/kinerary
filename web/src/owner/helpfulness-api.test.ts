import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OwnerApiError } from "./owner-api";
import {
  addDays, dayLabel, defaultRange, describeHelpfulnessError, formatCount, formatLatency, formatRate, formatSeconds, helpfulnessApi, rangeSearch, todayIn,
} from "./helpfulness-api";

/** The helpfulness pages' client and words (docs/specs/sprint-10/x-owner-f5-helpfulness.md, sections 3, 4 and 5). */

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const range = { from: "2026-12-18", until: "2026-12-24", tz: "Europe/Paris" };

describe("the client", () => {
  let urls: Array<{ method: string; url: string }>;
  beforeEach(() => {
    urls = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      urls.push({ method: init?.method ?? "GET", url: String(input) });
      return json({ ok: true });
    }));
  });
  afterEach(() => vi.unstubAllGlobals());

  it("reads the fleet from one GET with the range and the zone in the query, and sends nothing else", async () => {
    await helpfulnessApi.fleet(range);
    expect(urls).toHaveLength(1);
    expect(urls[0]!.method).toBe("GET");
    const url = new URL(urls[0]!.url, "https://owner.invalid");
    expect(url.pathname).toBe("/v1/owner/helpfulness");
    expect(Object.fromEntries(url.searchParams)).toEqual({ from: "2026-12-18", until: "2026-12-24", tz: "Europe/Paris" });
  });

  it("reads one trip from its own path, the id encoded", async () => {
    await helpfulnessApi.trip("trip/odd id", range);
    const url = new URL(urls[0]!.url, "https://owner.invalid");
    expect(url.pathname).toBe("/v1/owner/helpfulness/trips/trip%2Fodd%20id");
    expect(url.searchParams.get("tz")).toBe("Europe/Paris");
    expect(urls[0]!.method).toBe("GET");
  });

  it("builds the query a link to a trip keeps", () => {
    expect(Object.fromEntries(new URLSearchParams(rangeSearch(range)))).toEqual({ from: "2026-12-18", until: "2026-12-24", tz: "Europe/Paris" });
  });
});

describe("the sentences for a refusal", () => {
  const refusal = (code: string, status = 400) => new OwnerApiError(code, status);
  it("says each of the three 400 words in plain language", () => {
    expect(describeHelpfulnessError(refusal("range_too_long"))).toBe("Choose at most 31 days.");
    expect(describeHelpfulnessError(refusal("bad_time_zone"))).toBe("That time zone is not known.");
    expect(describeHelpfulnessError(refusal("bad_range"))).toBe("Those days are not valid. Choose a first day that is not after the last day.");
  });
  it("says a missing trip is missing, whatever word the server used", () => {
    expect(describeHelpfulnessError(refusal("TRIP_NOT_FOUND", 404))).toBe("No such trip.");
    expect(describeHelpfulnessError(refusal("anything", 404))).toBe("No such trip.");
  });
  it("never shows the word itself, and has one sentence for the rest", () => {
    expect(describeHelpfulnessError(refusal("db_exploded", 500))).toBe("The request could not be completed.");
    expect(describeHelpfulnessError(new Error("boom"))).toBe("The request could not be completed.");
  });
});

describe("rates and times", () => {
  it("shows a rate as a percentage with the two counts it was divided from", () => {
    expect(formatRate({ value: 42 / 45, numerator: 42, denominator: 45 })).toBe("93% · 42 of 45");
    expect(formatRate({ value: 1, numerator: 9, denominator: 9 })).toBe("100% · 9 of 9");
    expect(formatRate({ value: 0, numerator: 0, denominator: 12 })).toBe("0% · 0 of 12");
    expect(formatRate({ value: 1234 / 5000, numerator: 1234, denominator: 5000 })).toBe("25% · 1,234 of 5,000");
  });
  it("never rounds a rate that is not 0 or 100 into 0 or 100", () => {
    expect(formatRate({ value: 1 / 1000, numerator: 1, denominator: 1000 })).toBe("<1% · 1 of 1,000");
    expect(formatRate({ value: 999 / 1000, numerator: 999, denominator: 1000 })).toBe(">99% · 999 of 1,000");
  });
  it("says 'no data' for a rate with nothing to divide, never 0%", () => {
    expect(formatRate({ value: null, numerator: 0, denominator: 0 })).toBe("no data");
    expect(formatRate({ value: null, numerator: 0, denominator: 0 })).not.toMatch(/0%/);
  });
  it("shows seconds with one decimal, 'no data' for nothing", () => {
    expect(formatSeconds({ value: 4213, numerator: 4213, denominator: 45 })).toBe("4.2 s");
    expect(formatSeconds({ value: 12000, numerator: 12000, denominator: 3 })).toBe("12.0 s");
    expect(formatSeconds({ value: 0, numerator: 0, denominator: 2 })).toBe("0.0 s");
    expect(formatSeconds({ value: null, numerator: 0, denominator: 0 })).toBe("no data");
  });
  it("adds the number of replies a reply time was taken from", () => {
    expect(formatLatency({ value: 4213, numerator: 4213, denominator: 45 })).toBe("4.2 s · 45 replies");
    expect(formatLatency({ value: 900, numerator: 900, denominator: 1 })).toBe("0.9 s · 1 reply");
    expect(formatLatency({ value: null, numerator: 0, denominator: 0 })).toBe("no data");
  });
  it("groups thousands", () => { expect(formatCount(1234567)).toBe("1,234,567"); });
});

describe("the default range", () => {
  it("is the last seven days ending today in the zone named, not today in UTC", () => {
    const now = new Date("2026-12-24T23:30:00Z");
    expect(todayIn("UTC", now)).toBe("2026-12-24");
    expect(todayIn("Asia/Jerusalem", now)).toBe("2026-12-25");
    expect(defaultRange("Asia/Jerusalem", now)).toEqual({ from: "2026-12-19", until: "2026-12-25" });
    expect(defaultRange("UTC", now)).toEqual({ from: "2026-12-18", until: "2026-12-24" });
  });
  it("falls back to UTC for the default when the zone is not known (the server then refuses it in words)", () => {
    expect(todayIn("Not/AZone", new Date("2026-12-24T10:00:00Z"))).toBe("2026-12-24");
  });
  it("adds days across a month and a year", () => {
    expect(addDays("2027-01-02", -6)).toBe("2026-12-27");
    expect(addDays("2026-02-27", 2)).toBe("2026-03-01");
  });
  it("names a day for a person", () => { expect(dayLabel("2026-12-24")).toBe("Thu 24 Dec"); });
});
