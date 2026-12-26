import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OwnerApiError } from "./owner-api";
import {
  describeCheckError, failureWords, percentText, providerStatusApi, relativeTime, statusLines, usd, whenText, type ProviderStatusEntry,
} from "./provider-status-api";

/** The provider status client and its words (docs/specs/sprint-10/x-owner-f6-provider-status-alerts.md, sections 5.1, 5.2 and 7). */

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const NOW = new Date("2026-12-26T10:00:00.000Z");
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000).toISOString();
const entry = (over: Partial<ProviderStatusEntry> = {}): ProviderStatusEntry => ({
  id: "anthropic", label: "Anthropic", known: true, credential: { configured: true, source: "saved" },
  check: null, credit: null, lastFailure: null, lastDay: { calls: 0, failed: 0, backupCalls: 0, backupRate: null }, ...over,
});

describe("the client", () => {
  let calls: Array<{ method: string; url: string; headers: Headers; body: unknown }>;
  beforeEach(() => {
    calls = [];
    document.cookie = "kit_owner_csrf=csrf-value; Path=/";
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ method: init?.method ?? "GET", url: String(input), headers: new Headers(init?.headers), body: init?.body ? JSON.parse(String(init.body)) : null });
      return json({ checksEnabled: true, generatedAt: NOW.toISOString(), providers: [] });
    }));
  });
  afterEach(() => vi.unstubAllGlobals());

  it("reads the status with one GET", async () => {
    await providerStatusApi.get();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: "GET", url: "/v1/owner/models/status" });
  });

  it("checks the keys with one POST that carries the CSRF header", async () => {
    await providerStatusApi.check();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url).toBe("/v1/owner/models/status/check");
    expect(calls[0]!.headers.get("X-CSRF-Token")).toBe("csrf-value");
  });
});

describe("the words for a failed call", () => {
  it("says each stored outcome in the owner's words", () => {
    expect(failureWords("rate_limited")).toBe("usage limit reached");
    expect(failureWords("unauthorized")).toBe("the provider refused the key");
    expect(failureWords("timed_out")).toBe("timed out");
    expect(failureWords("upstream_error")).toBe("the provider had an error");
    expect(failureWords("bad_output")).toBe("an unusable answer");
    expect(failureWords("failed")).toBe("failed");
  });
  it("says a word it does not know as a plain failure, never the stored value", () => {
    expect(failureWords("some_new_outcome")).toBe("failed");
  });
});

describe("times and percents", () => {
  it("is relative for a check", () => {
    expect(relativeTime(ago(0), NOW)).toBe("just now");
    expect(relativeTime(ago(1), NOW)).toBe("1 minute ago");
    expect(relativeTime(ago(45), NOW)).toBe("45 minutes ago");
    expect(relativeTime(ago(120), NOW)).toBe("2 hours ago");
    expect(relativeTime(ago(60), NOW)).toBe("1 hour ago");
    expect(relativeTime(ago(60 * 24 * 3), NOW)).toBe("3 days ago");
    expect(relativeTime(ago(-5), NOW)).toBe("just now");
  });
  it("is today's clock time for a failure today and the date and clock time otherwise, in the zone given", () => {
    expect(whenText("2026-12-26T09:41:00.000Z", NOW, "UTC")).toBe("today 09:41");
    expect(whenText("2026-12-25T09:41:00.000Z", NOW, "UTC")).toBe("25 Dec 09:41");
    // The same instant is another day in another zone: the zone decides, not the machine.
    expect(whenText("2026-12-26T23:30:00.000Z", new Date("2026-12-27T08:00:00.000Z"), "Europe/Paris")).toBe("today 00:30");
    expect(whenText("2026-12-26T23:30:00.000Z", new Date("2026-12-27T08:00:00.000Z"), "America/New_York")).toBe("26 Dec 18:30");
  });
  it("is a whole number, and less than 1% below one, and never 0%", () => {
    expect(percentText(0.0218)).toBe("2%");
    expect(percentText(0.2)).toBe("20%");
    expect(percentText(0.004)).toBe("less than 1%");
    expect(percentText(1)).toBe("100%");
  });
  it("is dollars to the cent", () => {
    expect(usd(12.4)).toBe("$12.40");
    expect(usd(1234.5)).toBe("$1,234.50");
  });
});

describe("the lines of a card", () => {
  const texts = (e: ProviderStatusEntry) => statusLines(e, NOW, "UTC").map((line) => line.text);

  it("is one calm line for a healthy provider with a recent accepted check, and nothing else", () => {
    const lines = statusLines(entry({ check: { outcome: "accepted", checkedAt: ago(120), by: "daily" } }), NOW, "UTC");
    expect(lines).toEqual([{ key: "check", tone: "calm", text: "Key accepted, checked 2 hours ago" }]);
  });

  it("says nothing for a provider with nothing to say: no 'none', no 'not reported', no zero", () => {
    expect(statusLines(entry(), NOW, "UTC")).toEqual([]);
    expect(texts(entry({ check: { outcome: "not_checkable", checkedAt: ago(5), by: "daily" } }))).toEqual([]);
    expect(texts(entry({ lastDay: { calls: 40, failed: 0, backupCalls: 0, backupRate: 0 } }))).toEqual([]);
  });

  it("shows a refused key in the danger tone and an unreachable provider in the warn tone", () => {
    expect(statusLines(entry({ check: { outcome: "rejected", checkedAt: ago(5), by: "owner" } }), NOW, "UTC")[0]).toEqual({ key: "check", tone: "danger", text: "Key refused, checked 5 minutes ago" });
    expect(statusLines(entry({ check: { outcome: "unreachable", checkedAt: ago(5), by: "daily" } }), NOW, "UTC")[0]).toEqual({ key: "check", tone: "warn", text: "Could not reach the provider, checked 5 minutes ago" });
  });

  it("says the last failed call in words with the time, and a usage limit is warn, not danger", () => {
    const lines = statusLines(entry({ lastFailure: { outcome: "rate_limited", at: "2026-12-26T09:41:00.000Z", service: "relay.interpret" } }), NOW, "UTC");
    expect(lines).toEqual([{ key: "failure", tone: "warn", text: "Last failed call: usage limit reached, today 09:41" }]);
  });

  it("makes a refusal on a call danger only until a newer accepted check clears it", () => {
    const failure = { outcome: "unauthorized", at: "2026-12-26T08:00:00.000Z", service: "relay.interpret" };
    expect(statusLines(entry({ lastFailure: failure }), NOW, "UTC")[0]!.tone).toBe("danger");
    const cleared = statusLines(entry({ lastFailure: failure, check: { outcome: "accepted", checkedAt: "2026-12-26T09:00:00.000Z", by: "owner" } }), NOW, "UTC");
    expect(cleared.map((line) => line.tone)).toEqual(["calm", "calm"]);
  });

  it("uses the danger tone once for one refused key: a refused check and a refused call together are one red line", () => {
    const both = statusLines(entry({
      check: { outcome: "rejected", checkedAt: ago(5), by: "owner" },
      lastFailure: { outcome: "unauthorized", at: ago(30), service: "relay.vision" },
    }), NOW, "UTC");
    expect(both.map((line) => line.tone)).toEqual(["danger", "calm"]);
  });

  it("puts the backup share and the credit on one line, and never more than three lines", () => {
    const lines = statusLines(entry({
      check: { outcome: "accepted", checkedAt: ago(120), by: "daily" },
      credit: { remainingUsd: 12.4, checkedAt: ago(120) },
      lastFailure: { outcome: "timed_out", at: "2026-12-25T09:41:00.000Z", service: "relay.interpret" },
      lastDay: { calls: 412, failed: 3, backupCalls: 9, backupRate: 0.0218 },
    }), NOW, "UTC");
    expect(lines.map((line) => line.text)).toEqual([
      "Key accepted, checked 2 hours ago",
      "Last failed call: timed out, 25 Dec 09:41",
      "Stepped in as the backup on 2% of its 412 calls in the last 24 hours · Left on this key: $12.40",
    ]);
  });

  it("says less than 1% for a rare backup answer", () => {
    expect(texts(entry({ lastDay: { calls: 1000, failed: 0, backupCalls: 2, backupRate: 0.002 } }))).toEqual(["Stepped in as the backup on less than 1% of its 1,000 calls in the last 24 hours"]);
  });

  it("says a credit of nothing, which is something to say, but not a credit the provider does not report", () => {
    expect(texts(entry({ credit: { remainingUsd: 0, checkedAt: ago(5) } }))).toEqual(["Left on this key: $0.00"]);
    expect(texts(entry({ credit: null }))).toEqual([]);
  });

  it("says an outcome it does not know as a plain failure", () => {
    expect(texts(entry({ lastFailure: { outcome: "brand_new", at: "2026-12-26T09:41:00.000Z", service: "x" } }))).toEqual(["Last failed call: failed, today 09:41"]);
  });
});

describe("the sentence for a check that did not run", () => {
  it("says too soon, no key storage and a refused sign-in in plain language", () => {
    expect(describeCheckError(new OwnerApiError("too_soon", 429))).toBe("Checked a moment ago. Try again in half a minute.");
    expect(describeCheckError(new OwnerApiError("unavailable", 503))).toBe("Keys cannot be checked here: no key storage is set up.");
    expect(describeCheckError(new OwnerApiError("FORBIDDEN", 403))).toBe("Only a signed-in owner session can check keys.");
  });
  it("never shows the server's word", () => {
    expect(describeCheckError(new OwnerApiError("db_exploded", 500))).toBe("The keys could not be checked just now.");
    expect(describeCheckError(new Error("boom"))).toBe("The keys could not be checked just now.");
  });
});
