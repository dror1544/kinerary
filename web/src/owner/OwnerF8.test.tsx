import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import OwnerApp from "./OwnerApp";
import { dayLabel } from "./cost-chart-model";

// The F8 additions to the owner pages: the password reset on the account page, the chart and the tab/phone fixes on the Cost page.

type Handler = (method: string, url: string) => Response | Promise<Response>;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
function stub(handler: Handler) {
  const calls: Array<{ method: string; url: string }> = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = { method: init?.method ?? "GET", url: String(input) };
    calls.push(call);
    return handler(call.method, call.url);
  }));
  return calls;
}
function renderAt(path: string) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={queryClient}><MemoryRouter initialEntries={[path]}><Routes><Route path="/owner/*" element={<OwnerApp />} /></Routes></MemoryRouter></QueryClientProvider>);
}
const SESSION = { owner: { id: "ownr_1", username: "dror" }, via: "session" };

const account = (extra: Record<string, unknown> = {}) => ({
  id: "user_abcdefgh", displayName: "Dana", createdAt: "2026-11-01T10:00:00Z", tripCount: 1, activeTripCount: 1, lastActivityAt: null, trips: [], ...extra,
});
function accountStub(extra: Record<string, unknown>, post?: Response) {
  return stub((method, url) => {
    if (url === "/v1/owner/session") return json(SESSION);
    if (url === "/v1/owner/accounts/user_abcdefgh" && method === "GET") return json(account(extra));
    if (url === "/v1/owner/accounts/user_abcdefgh/password-reset" && method === "POST") return post ?? json({ started: true }, 202);
    if (url.startsWith("/v1/owner/usage?")) return json({ by: "service", range: { from: "2026-12-01", to: "2026-12-04" }, filters: { trip: null, user: null, service: null }, truncated: false, unpricedModels: [], firstRecordedAt: null, totals: { calls: 0, okCalls: 0, fallbackCalls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, noTokenCalls: 0, costUsd: null, unpricedCalls: 0 }, rows: [] });
    return json({}, 404);
  });
}

describe("the account page's password reset", () => {
  beforeEach(() => { vi.unstubAllGlobals(); });

  it("shows nothing about a reset when the server does not say it is on (an older server, or the switch off)", async () => {
    for (const extra of [{}, { passwordReset: { enabled: false, available: true } }]) {
      accountStub(extra);
      const view = renderAt("/owner/accounts/user_abcdefgh");
      await screen.findByText(/1 trip, 1 active/);
      expect(screen.queryByText(/reset/i)).not.toBeInTheDocument();
      view.unmount();
    }
  });

  it("offers the button, asks inline, posts, and says one line", async () => {
    const calls = accountStub({ passwordReset: { enabled: true, available: true } });
    renderAt("/owner/accounts/user_abcdefgh");
    fireEvent.click(await screen.findByRole("button", { name: "Send a password reset email" }));
    expect(calls.some((call) => call.method === "POST")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(await screen.findByText("Reset email sent.")).toBeInTheDocument();
    expect(calls.filter((call) => call.method === "POST")).toEqual([{ method: "POST", url: "/v1/owner/accounts/user_abcdefgh/password-reset" }]);
  });

  it("says why there is no button for an account without email sign-in", async () => {
    accountStub({ passwordReset: { enabled: true, available: false } });
    renderAt("/owner/accounts/user_abcdefgh");
    expect(await screen.findByText("This account does not sign in with email, so there is no password to reset.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /reset/i })).not.toBeInTheDocument();
  });
});

const measures = { okCalls: 0, fallbackCalls: 0, totalTokens: 0, noTokenCalls: 0, inputTokens: 10, outputTokens: 5 };
const dayRow = (key: string, calls: number, costUsd: string | null, unpricedCalls = 0) => ({ ...measures, key, label: null, calls, costUsd, unpricedCalls });
const report = (by: string, rows: unknown[], extra: Record<string, unknown> = {}) => ({
  by, range: { from: "2026-12-01", to: "2026-12-26" }, filters: { trip: null, user: null, service: null }, truncated: false, unpricedModels: [], firstRecordedAt: "2026-12-01T10:00:00Z",
  totals: { ...measures, calls: 9, costUsd: "3.5", unpricedCalls: 0 }, rows, ...extra,
});
function costStub(build: (by: string) => unknown) {
  return stub((_m, url) => {
    if (url === "/v1/owner/session") return json(SESSION);
    if (url.startsWith("/v1/owner/usage?")) return json(build(new URL(url, "https://x.test").searchParams.get("by") ?? "service"));
    if (url === "/v1/owner/prices") return json({ prices: [] });
    return json({}, 404);
  });
}
const today = new Date().toISOString().slice(0, 10);

describe("the Cost page", () => {
  beforeEach(() => { vi.unstubAllGlobals(); });

  it("draws the chart above the table on 'Over time' only, keeps the table, and asks for every day of the range", async () => {
    const calls = costStub((by) => (by === "day" ? report("day", [dayRow(today, 7, "3.5", 2)]) : report(by, [{ ...measures, key: "relay.judge", label: null, calls: 1, costUsd: "0.5", unpricedCalls: 0 }])));
    renderAt("/owner/cost");
    await screen.findByText("relay.judge");
    expect(screen.queryByRole("group", { name: "Cost per day" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: "Over time" }));
    const chart = await screen.findByRole("group", { name: "Cost per day" });
    const table = screen.getByRole("table", { name: "Usage by day" });
    expect(chart.compareDocumentPosition(table) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(table).getByText(dayLabel(today))).toBeInTheDocument();
    expect(within(chart).getAllByRole("img")).toHaveLength(30);
    expect(screen.getByRole("img", { name: /: \$3\.50, 7 calls, 2 with unknown cost$/ })).toBeInTheDocument();
    expect(screen.getByText(/some calls that day have no known cost/)).toBeInTheDocument();
    const dayRequest = calls.find((call) => call.url.includes("by=day"))!;
    expect(new URL(dayRequest.url, "https://x.test").searchParams.get("limit")).toBe("400");
    expect(new URL(calls.find((call) => call.url.includes("by=service"))!.url, "https://x.test").searchParams.get("limit")).toBeNull();
    const csv = (screen.getByRole("link", { name: "Download CSV" }) as HTMLAnchorElement).getAttribute("href")!;
    expect(csv).not.toContain("limit=");
  });

  it("follows the From and To dates: a shorter range is fewer slots", async () => {
    costStub((by) => report(by, [dayRow(today, 1, "1")]));
    renderAt("/owner/cost");
    fireEvent.click(await screen.findByRole("tab", { name: "Over time" }));
    await screen.findByRole("group", { name: "Cost per day" });
    fireEvent.change(screen.getByLabelText("From"), { target: { value: today } });
    await waitFor(() => expect(within(screen.getByRole("group", { name: "Cost per day" })).getAllByRole("img")).toHaveLength(1));
  });

  it("draws no chart for an empty range, only the existing sentence", async () => {
    costStub((by) => report(by, [], { totals: { ...measures, calls: 0, costUsd: null, unpricedCalls: 0 } }));
    renderAt("/owner/cost");
    fireEvent.click(await screen.findByRole("tab", { name: "Over time" }));
    expect(await screen.findByText("No calls in this period.")).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Cost per day" })).not.toBeInTheDocument();
  });

  it("marks the chosen grouping with aria-selected and gives the tabs the same shared style class as Operations", async () => {
    costStub((by) => report(by, [{ ...measures, key: "relay.judge", label: null, calls: 1, costUsd: "0.5", unpricedCalls: 0 }]));
    renderAt("/owner/cost");
    const list = await screen.findByRole("tablist", { name: "Group by" });
    expect(list).toHaveClass("owner-tabs");
    expect(screen.getByRole("tab", { name: "By service" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tab", { name: "By trip" })).toHaveAttribute("aria-selected", "false");
    fireEvent.click(screen.getByRole("tab", { name: "By trip" }));
    expect(screen.getByRole("tab", { name: "By trip" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tab", { name: "By service" })).toHaveAttribute("aria-selected", "false");
  });

  it("labels every cell of the usage table, so it can stack as small cards on a phone, and puts the dates on one compact row", async () => {
    costStub((by) => report(by, [{ ...measures, key: "relay.judge", label: null, calls: 1, costUsd: "0.5", unpricedCalls: 0 }]));
    renderAt("/owner/cost");
    const table = await screen.findByRole("table", { name: "Usage by service" });
    expect(table).toHaveClass("owner-stack-table");
    const cells = within(table).getAllByRole("cell");
    expect(cells.map((cell) => cell.getAttribute("data-label"))).toEqual([null, "Calls", "Tokens in", "Tokens out", "Cost"]);
    expect(cells[0]).toHaveClass("stack-title");
    expect(screen.getByLabelText("From").closest("form")).toHaveClass("cost-range");
  });
});
