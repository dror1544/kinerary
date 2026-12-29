import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OwnerApiError } from "./owner-api";
import {
  alertLine, alertsApi, alertsSummary, alertsThisWeek, dayText, describeAlertsError, draftFrom, thresholdsFrom, type AlertsBody, type OwnerAlert,
} from "./alerts-api";

/** The budget alerts client and its words (docs/specs/sprint-10/x-owner-f6-provider-status-alerts.md, sections 5.3, 5.4 and 7). */

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const NOW = new Date("2026-12-26T10:00:00.000Z");
const alert = (over: Partial<OwnerAlert> = {}): OwnerAlert => ({
  id: "alr_1", kind: "trip_cost", subject: "trip_abc123", day: "2026-12-26", value: 6.2, threshold: 5, unknownCostCalls: 0, raisedAt: "2026-12-26T09:00:00.000Z", sent: "sent", ...over,
});
const body = (over: Partial<AlertsBody> = {}): AlertsBody => ({
  enabled: true, destination: "notices_chat", settings: { tripDailyUsd: 5, accountDailyUsd: 10, backupRatePercent: 20, changedAt: null, changedBy: null }, alerts: [], ...over,
});
const text = (line: ReturnType<typeof alertLine>) => `${line.day} · ${line.before}${line.subject?.id ?? ""}${line.after} · ${line.state}`;

describe("the client", () => {
  let calls: Array<{ method: string; url: string; headers: Headers; body: unknown }>;
  beforeEach(() => {
    calls = [];
    document.cookie = "kit_owner_csrf=csrf-value; Path=/";
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ method: init?.method ?? "GET", url: String(input), headers: new Headers(init?.headers), body: init?.body ? JSON.parse(String(init.body)) : null });
      return json(body());
    }));
  });
  afterEach(() => vi.unstubAllGlobals());

  it("reads the alerts with one GET", async () => {
    await alertsApi.get();
    expect(calls).toEqual([expect.objectContaining({ method: "GET", url: "/v1/owner/alerts" })]);
  });
  it("saves the three limits with one PUT that carries the CSRF header and the three keys, null where a limit is off", async () => {
    await alertsApi.save({ tripDailyUsd: 7.5, accountDailyUsd: null, backupRatePercent: 25 });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("PUT");
    expect(calls[0]!.url).toBe("/v1/owner/alerts/settings");
    expect(calls[0]!.headers.get("X-CSRF-Token")).toBe("csrf-value");
    expect(calls[0]!.body).toEqual({ tripDailyUsd: 7.5, accountDailyUsd: null, backupRatePercent: 25 });
  });
});

describe("one alert as one line", () => {
  it("is the day, the subject, the figure, the limit and whether it was sent", () => {
    expect(text(alertLine(alert()))).toBe("26 Dec · Trip trip_abc123 cost $6.20, over $5.00 · sent");
    expect(alertLine(alert()).subject).toEqual({ kind: "trip", id: "trip_abc123", text: "trip_abc123" });
  });
  it("links an account the same way", () => {
    const line = alertLine(alert({ kind: "account_cost", subject: "user_9", value: 12, threshold: 10, sent: "queued" }));
    expect(text(line)).toBe("26 Dec · Account user_9 cost $12.00, over $10.00 · waiting to send");
    expect(line.subject).toEqual({ kind: "account", id: "user_9", text: "user_9" });
  });
  it("says how many calls were left out of a cost, and says one in the singular", () => {
    expect(text(alertLine(alert({ unknownCostCalls: 3 })))).toBe("26 Dec · Trip trip_abc123 cost $6.20, over $5.00, 3 calls with unknown cost · sent");
    expect(text(alertLine(alert({ unknownCostCalls: 1 })))).toContain(", 1 call with unknown cost");
  });
  it("says nothing about unpriced calls when there are none", () => {
    expect(text(alertLine(alert({ unknownCostCalls: 0 })))).not.toContain("priced");
  });
  it("names the fleet and a provider as plain text, with no link", () => {
    const backup = alertLine(alert({ kind: "backup_rate", subject: "fleet", value: 25.4, threshold: 20, sent: "not_sent" }));
    expect(text(backup)).toBe("26 Dec · All trips: backup models answered 25% of calls, over 20% · not sent");
    expect(backup.subject).toBeNull();
    const refused = alertLine(alert({ kind: "credential_refused", subject: "anthropic", value: null, threshold: null }));
    expect(text(refused)).toBe("26 Dec · anthropic refused its key · sent");
    expect(refused.subject).toEqual({ kind: "plain", id: "anthropic", text: "anthropic" });
  });
  it("says a kind it does not know in one general sentence, not the stored word", () => {
    const line = alertLine(alert({ kind: "something_new", subject: "x_1" }));
    expect(text(line)).toBe("26 Dec · An alert was raised for x_1 · sent");
    expect(text(alertLine(alert({ sent: "mystery" })))).toMatch(/ · $/);
  });
  it("reads the day from its own digits, whatever zone the browser is in", () => {
    expect(dayText("2026-12-26")).toBe("26 Dec");
    expect(dayText("2027-01-01")).toBe("1 Jan");
    expect(dayText("not a day")).toBe("not a day");
  });
});

describe("the summary", () => {
  it("is off when alerts are off, whatever the list holds", () => {
    expect(alertsSummary(body({ enabled: false, alerts: [alert()] }), NOW)).toBe("Alerts: off");
  });
  it("counts the alerts raised in the last seven days", () => {
    const alerts = [alert(), alert({ id: "b", raisedAt: "2026-12-21T09:00:00.000Z" }), alert({ id: "c", raisedAt: "2026-12-10T09:00:00.000Z" })];
    expect(alertsThisWeek(alerts, NOW)).toBe(2);
    expect(alertsSummary(body({ alerts }), NOW)).toBe("Alerts: on, 2 this week");
  });
  it("is just 'on' when none was raised this week", () => {
    expect(alertsSummary(body(), NOW)).toBe("Alerts: on");
    expect(alertsSummary(body({ alerts: [alert({ raisedAt: "2026-12-10T09:00:00.000Z" })] }), NOW)).toBe("Alerts: on");
  });
});

describe("the fields", () => {
  it("starts from the saved limits, an empty field for a limit that is off", () => {
    expect(draftFrom(body().settings)).toEqual({ tripDailyUsd: "5", accountDailyUsd: "10", backupRatePercent: "20" });
    expect(draftFrom({ ...body().settings, accountDailyUsd: null })).toEqual({ tripDailyUsd: "5", accountDailyUsd: "", backupRatePercent: "20" });
  });
  it("sends an empty field as null and a number as a number", () => {
    expect(thresholdsFrom({ tripDailyUsd: " 7.5 ", accountDailyUsd: "", backupRatePercent: "25" })).toEqual({ tripDailyUsd: 7.5, accountDailyUsd: null, backupRatePercent: 25 });
  });
  it("refuses text that is not a plain number, so nothing is sent as null by accident", () => {
    expect(thresholdsFrom({ tripDailyUsd: "five", accountDailyUsd: "", backupRatePercent: "" })).toBeNull();
    expect(thresholdsFrom({ tripDailyUsd: "-3", accountDailyUsd: "", backupRatePercent: "" })).toBeNull();
    expect(thresholdsFrom({ tripDailyUsd: "1e3", accountDailyUsd: "", backupRatePercent: "" })).toBeNull();
    expect(thresholdsFrom({ tripDailyUsd: "NaN", accountDailyUsd: "", backupRatePercent: "" })).toBeNull();
  });
});

describe("the sentence for a refusal", () => {
  it("says the bounds for bad_threshold, and a refused sign-in in words", () => {
    expect(describeAlertsError(new OwnerApiError("bad_threshold", 400))).toBe("A dollar limit goes from 0 to 10,000 and the percent limit from 0 to 100.");
    expect(describeAlertsError(new OwnerApiError("FORBIDDEN", 403))).toBe("These limits cannot be changed with this sign-in.");
    expect(describeAlertsError(new OwnerApiError("AUTHENTICATION_REQUIRED", 401))).toBe("These limits cannot be changed with this sign-in.");
  });
  it("never shows the server's word", () => {
    expect(describeAlertsError(new OwnerApiError("db_exploded", 500))).toBe("The limits could not be saved just now.");
    expect(describeAlertsError(new Error("boom"))).toBe("The limits could not be saved just now.");
  });
});

describe("names on the page", () => {
  it("shows the name the server gives and keeps the id for the link", () => {
    const line = alertLine({ id: "a", kind: "trip_cost", subject: "trip_abc123", label: "lisbon-2027", day: "2026-12-26", value: 6.2, threshold: 5, unknownCostCalls: 0, raisedAt: "2026-12-26T09:00:00.000Z", sent: "sent" });
    expect(line.subject).toEqual({ kind: "trip", id: "trip_abc123", text: "lisbon-2027" });
  });
  it("falls back to the id when the name is missing or empty", () => {
    const line = alertLine({ id: "a", kind: "account_cost", subject: "user_9", label: " ", day: "2026-12-26", value: 12, threshold: 10, unknownCostCalls: 0, raisedAt: "2026-12-26T09:00:00.000Z", sent: "sent" });
    expect(line.subject).toEqual({ kind: "account", id: "user_9", text: "user_9" });
  });
  it("says in the closed summary when alerts are sent nowhere", () => {
    const body = { enabled: true, destination: "none" as const, settings: { tripDailyUsd: 5, accountDailyUsd: 10, backupRatePercent: 20, changedAt: null, changedBy: null }, alerts: [] };
    expect(alertsSummary(body, new Date("2026-12-26T10:00:00.000Z"))).toBe("Alerts: on, not sent anywhere");
  });
});
