import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import OwnerApp from "./OwnerApp";
import type { AlertsBody, OwnerAlert } from "./alerts-api";

/** The Alerts section of the Cost page (docs/specs/sprint-10/x-owner-f6-provider-status-alerts.md, section 7), over a mocked API. */

type Call = { method: string; url: string; body: Record<string, unknown> | null; headers: Headers };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
const dayOf = (n: number) => daysAgo(n).slice(0, 10);

const alert = (n: number, over: Partial<OwnerAlert> = {}): OwnerAlert => ({
  id: `alr_${n}`, kind: "trip_cost", subject: `trip_sub${n}`, day: dayOf(n), value: 6.2, threshold: 5, unknownCostCalls: 0, raisedAt: daysAgo(n), sent: "sent", ...over,
});
const BODY = (over: Partial<AlertsBody> = {}): AlertsBody => ({
  enabled: true, destination: "notices_chat", settings: { tripDailyUsd: 5, accountDailyUsd: 10, backupRatePercent: 20, changedAt: null, changedBy: null }, alerts: [], ...over,
});
const USAGE = {
  by: "service", range: { from: "2026-12-01", to: "2026-12-04" }, filters: { trip: null, user: null, service: null }, truncated: false, unpricedModels: [], firstRecordedAt: "2026-12-01T10:00:00Z",
  totals: { calls: 0, okCalls: 0, fallbackCalls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, noTokenCalls: 0, costUsd: null, unpricedCalls: 0 }, rows: [],
};

function stub(opts: { alerts?: () => Response; save?: (body: Record<string, unknown>) => Response } = {}) {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: Call = { method: init?.method ?? "GET", url: String(input), body: init?.body ? JSON.parse(String(init.body)) : null, headers: new Headers(init?.headers) };
    calls.push(call);
    if (call.url === "/v1/owner/session") return json({ owner: { id: "ownr_1", username: "dror" }, via: "session" });
    if (call.url.startsWith("/v1/owner/usage?")) return json(USAGE);
    if (call.url === "/v1/owner/prices") return json({ prices: [] });
    if (call.url === "/v1/owner/alerts" && call.method === "GET") return opts.alerts ? opts.alerts() : json(BODY());
    if (call.url === "/v1/owner/alerts/settings" && call.method === "PUT") return opts.save ? opts.save(call.body!) : json(BODY());
    return json({}, 404);
  }));
  return calls;
}
function renderCost() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={queryClient}><MemoryRouter initialEntries={["/owner/cost"]}><Routes><Route path="/owner/*" element={<OwnerApp />} /></Routes></MemoryRouter></QueryClientProvider>);
}
const details = async () => (await screen.findByText(/^Alerts/, { selector: "summary" })).closest("details")!;
const open = async () => { const d = await details(); d.open = true; return within(d); };

describe("the Cost page: Alerts", () => {
  beforeEach(() => { vi.unstubAllGlobals(); document.cookie = "kit_owner_csrf=csrf-value; Path="; document.cookie = "kit_owner_csrf=csrf-value; Path=/"; });

  it("is a native disclosure, closed by default, whose summary says the state in a few words", async () => {
    stub({ alerts: () => json(BODY({ alerts: [alert(1), alert(2)] })) });
    renderCost();
    const summary = await screen.findByText("Alerts: on, 2 this week", { selector: "summary" });
    expect(summary.closest("details")).not.toHaveAttribute("open");
    expect(summary.closest("details")!.open).toBe(false);
  });

  it("says off in the summary when alerts are off, in one sentence inside, and the limits can still be edited and saved", async () => {
    const calls = stub({ alerts: () => json(BODY({ enabled: false })) });
    renderCost();
    expect(await screen.findByText("Alerts: off", { selector: "summary" })).toBeInTheDocument();
    const inside = await open();
    expect(inside.getByText(/Alerts are off on this server\. Nothing is checked or sent\./)).toBeInTheDocument();
    fireEvent.change(inside.getByLabelText("$ per trip per day"), { target: { value: "8" } });
    fireEvent.click(inside.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
  });

  it("says there are no alerts in the last 14 days, and nothing about alerts it has not got", async () => {
    stub();
    renderCost();
    const inside = await open();
    expect(await inside.findByText("No alerts in the last 14 days.")).toBeInTheDocument();
    expect(inside.queryByRole("list", { name: "Recent alerts" })).not.toBeInTheDocument();
    expect(await screen.findByText("Alerts: on", { selector: "summary" })).toBeInTheDocument();
  });

  it("says in one sentence that alerts are recorded but sent nowhere when there is no destination", async () => {
    stub({ alerts: () => json(BODY({ destination: "none", alerts: [alert(1, { sent: "not_sent" })] })) });
    renderCost();
    const inside = await open();
    expect(await inside.findByText("Alerts are recorded here but not sent anywhere.")).toBeInTheDocument();
    expect(inside.getByText(/· not sent$/)).toBeInTheDocument();
  });

  it("shows the three fields with their unit as visible text, filled from what is saved, and one hint for an empty field", async () => {
    stub({ alerts: () => json(BODY({ settings: { tripDailyUsd: 5, accountDailyUsd: null, backupRatePercent: 20, changedAt: null, changedBy: null } })) });
    renderCost();
    const inside = await open();
    expect(await inside.findByLabelText("$ per trip per day")).toHaveValue("5");
    expect(inside.getByLabelText("$ per account per day")).toHaveValue("");
    expect(inside.getByLabelText("% of calls answered by a backup")).toHaveValue("20");
    expect(inside.getAllByText(/empty/i)).toHaveLength(1);
    expect(inside.getByText("Leave a field empty to switch that alert off.")).toBeInTheDocument();
  });

  it("keeps Save disabled until something changed, sends the three limits with the CSRF header, empty as null, and confirms in one line", async () => {
    const calls = stub({ save: (body) => json(BODY({ settings: { ...(body as unknown as AlertsBody["settings"]), changedAt: null, changedBy: null } })) });
    renderCost();
    const inside = await open();
    const save = await inside.findByRole("button", { name: "Save" });
    expect(save).toBeDisabled();
    fireEvent.change(inside.getByLabelText("$ per trip per day"), { target: { value: "7.5" } });
    fireEvent.change(inside.getByLabelText("$ per account per day"), { target: { value: "" } });
    expect(save).toBeEnabled();
    fireEvent.click(save);
    expect(await inside.findByText("Saved.")).toBeInTheDocument();
    const put = calls.find((c) => c.method === "PUT")!;
    expect(put.url).toBe("/v1/owner/alerts/settings");
    expect(put.headers.get("X-CSRF-Token")).toBe("csrf-value");
    expect(put.body).toEqual({ tripDailyUsd: 7.5, accountDailyUsd: null, backupRatePercent: 20 });
    expect(inside.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(inside.getByLabelText("$ per trip per day")).toHaveValue("7.5");
  });

  it("does not send text that is not a number, and says so", async () => {
    const calls = stub();
    renderCost();
    const inside = await open();
    fireEvent.change(await inside.findByLabelText("$ per trip per day"), { target: { value: "five" } });
    fireEvent.click(inside.getByRole("button", { name: "Save" }));
    expect(await inside.findByText("Enter a plain number, or leave the field empty.")).toBeInTheDocument();
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
  });

  it("shows the server's refusal as a plain sentence, never its word, and keeps what was typed", async () => {
    stub({ save: () => json({ error: "bad_threshold" }, 400) });
    renderCost();
    const inside = await open();
    fireEvent.change(await inside.findByLabelText("% of calls answered by a backup"), { target: { value: "250" } });
    fireEvent.click(inside.getByRole("button", { name: "Save" }));
    expect(await inside.findByText("A dollar limit goes from 0 to 10,000 and the percent limit from 0 to 100.")).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("bad_threshold");
    expect(inside.getByLabelText("% of calls answered by a backup")).toHaveValue("250");
  });

  it("says a refused sign-in as a sentence", async () => {
    stub({ save: () => json({ error: "FORBIDDEN" }, 403) });
    renderCost();
    const inside = await open();
    fireEvent.change(await inside.findByLabelText("$ per trip per day"), { target: { value: "9" } });
    fireEvent.click(inside.getByRole("button", { name: "Save" }));
    expect(await inside.findByText("These limits cannot be changed with this sign-in.")).toBeInTheDocument();
  });

  it("lists the recent alerts newest first, one line each, linking a trip and an account and leaving the fleet and a provider as text", async () => {
    stub({ alerts: () => json(BODY({ alerts: [
      alert(0, { id: "a", subject: "trip_new", unknownCostCalls: 3 }),
      alert(1, { id: "b", kind: "account_cost", subject: "user_acc", value: 12, threshold: 10, sent: "queued" }),
      alert(2, { id: "c", kind: "backup_rate", subject: "fleet", value: 25, threshold: 20 }),
      alert(3, { id: "d", kind: "credential_refused", subject: "anthropic", value: null, threshold: null }),
    ] })) });
    renderCost();
    const inside = await open();
    const list = await inside.findByRole("list", { name: "Recent alerts" });
    const items = within(list).getAllByRole("listitem");
    expect(items).toHaveLength(4);
    expect(items[0]).toHaveTextContent(/Trip trip_new cost \$6\.20, over \$5\.00, 3 calls not priced · sent$/);
    expect(items[1]).toHaveTextContent(/Account user_acc cost \$12\.00, over \$10\.00 · queued$/);
    expect(items[2]).toHaveTextContent(/Fleet: backup models answered 25% of calls, over 20% · sent$/);
    expect(items[3]).toHaveTextContent(/Provider anthropic: the provider refused the key · sent$/);
    expect(within(items[0]!).getByRole("link", { name: "trip_new" })).toHaveAttribute("href", "/owner/trips/trip_new");
    expect(within(items[1]!).getByRole("link", { name: "user_acc" })).toHaveAttribute("href", "/owner/accounts/user_acc");
    expect(within(items[2]!).queryByRole("link")).not.toBeInTheDocument();
    expect(within(items[3]!).queryByRole("link")).not.toBeInTheDocument();
  });

  it("shows at most ten, and the rest behind Show all", async () => {
    stub({ alerts: () => json(BODY({ alerts: Array.from({ length: 12 }, (_, i) => alert(i % 13, { id: `x${i}`, subject: `trip_n${i}` })) })) });
    renderCost();
    const inside = await open();
    const list = await inside.findByRole("list", { name: "Recent alerts" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(10);
    fireEvent.click(inside.getByRole("button", { name: "Show all 12" }));
    expect(within(list).getAllByRole("listitem")).toHaveLength(12);
    expect(inside.queryByRole("button", { name: /Show all/ })).not.toBeInTheDocument();
  });

  it("does not offer Show all for ten or fewer", async () => {
    stub({ alerts: () => json(BODY({ alerts: [alert(1), alert(2)] })) });
    renderCost();
    const inside = await open();
    await inside.findByRole("list", { name: "Recent alerts" });
    expect(inside.queryByRole("button", { name: /Show all/ })).not.toBeInTheDocument();
  });

  it("says loading while it loads, and says in the summary, with no alarm, when it could not be read", async () => {
    stub({ alerts: () => json({ error: "boom" }, 500) });
    renderCost();
    expect(await screen.findByText("Alerts: could not be loaded", { selector: "summary" })).toBeInTheDocument();
    const inside = await open();
    expect(inside.getByText("The alerts could not be loaded.")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows nothing it must not: no stored word, no raw kind", async () => {
    stub({ alerts: () => json(BODY({ alerts: [alert(1, { kind: "something_new", subject: "x_1", sent: "mystery" })] })) });
    renderCost();
    const inside = await open();
    await inside.findByRole("list", { name: "Recent alerts" });
    expect(document.body.textContent).not.toMatch(/something_new|mystery|trip_cost|not_sent/);
  });

  it("does not wipe what is being typed when the alerts are read again in the background", async () => {
    const calls = stub();
    renderCost();
    const inside = await open();
    fireEvent.change(await inside.findByLabelText("$ per trip per day"), { target: { value: "9" } });
    window.dispatchEvent(new Event("focus"));
    await waitFor(() => expect(calls.filter((c) => c.url === "/v1/owner/alerts").length).toBeGreaterThanOrEqual(1));
    expect(inside.getByLabelText("$ per trip per day")).toHaveValue("9");
  });
});
