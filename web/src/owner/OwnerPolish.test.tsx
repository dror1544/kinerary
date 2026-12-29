import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import OwnerApp, { currentPageName } from "./OwnerApp";

// The polish pass (owner dashboard F8): the phone menu, the wording helpers' use on the pages, and the Cost page's folded table.
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const SESSION = { owner: { id: "ownr_1", username: "dror" }, via: "session" };

function stub(handler: (url: string) => Response) {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => handler(String(input))));
}
function renderAt(path: string) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={queryClient}><MemoryRouter initialEntries={[path]}><Routes><Route path="/owner/*" element={<OwnerApp />} /></Routes></MemoryRouter></QueryClientProvider>);
}
const emptyApi = (url: string) => {
  if (url === "/v1/owner/session") return json(SESSION);
  if (url.startsWith("/v1/owner/accounts")) return json({ accounts: [] });
  if (url.startsWith("/v1/owner/trips")) return json({ trips: [] });
  return json({}, 404);
};

describe("the owner header on a phone", () => {
  beforeEach(() => { vi.unstubAllGlobals(); });

  it("names the page the owner is on, by the first part of the address", () => {
    expect(currentPageName("/owner/cost")).toBe("Cost");
    expect(currentPageName("/owner/trips/trip_abc")).toBe("Trips");
    expect(currentPageName("/owner/helpfulness/trips/trip_abc")).toBe("Helpfulness");
    expect(currentPageName("/owner/keys")).toBe("API keys");
    expect(currentPageName("/owner/nowhere")).toBeNull();
  });

  it("is one Menu button that says where the owner is, closed to begin with, and the nav is still in the page for the wide layout", async () => {
    stub(emptyApi);
    renderAt("/owner/accounts");
    const button = await screen.findByRole("button", { name: /^Menu/ });
    expect(button).toHaveTextContent("Menu · Accounts");
    expect(button).toHaveAttribute("aria-expanded", "false");
    expect(button).toHaveAttribute("aria-controls", "owner-nav");
    const nav = screen.getByRole("navigation", { name: "Owner" });
    expect(nav).toHaveAttribute("id", "owner-nav");
    expect(nav).not.toHaveClass("owner-nav-open");
    // Every link and the user line are in the nav, in both states: the stylesheet decides what shows.
    expect(within(nav).getAllByRole("link").map((link) => link.textContent)).toEqual(["Live", "Trips", "Accounts", "Operations", "Helpfulness", "Cost", "Flights", "Models", "Profiles", "Announcements", "API keys"]);
    expect(within(nav).getByRole("button", { name: "Sign out" })).toBeInTheDocument();
  });

  it("opens on the button, closes on the button again, on Escape (focus back on the button), and when a link is chosen", async () => {
    stub(emptyApi);
    renderAt("/owner/accounts");
    const button = await screen.findByRole("button", { name: /^Menu/ });
    const nav = screen.getByRole("navigation", { name: "Owner" });
    fireEvent.click(button);
    expect(button).toHaveAttribute("aria-expanded", "true");
    expect(nav).toHaveClass("owner-nav-open");
    fireEvent.click(button);
    expect(button).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(button);
    fireEvent.keyDown(nav, { key: "Escape" });
    expect(button).toHaveAttribute("aria-expanded", "false");
    expect(button).toHaveFocus();

    fireEvent.click(button);
    fireEvent.click(within(nav).getByRole("link", { name: "Trips" }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Trips" })).toBeInTheDocument());
    expect(screen.getByRole("button", { name: /^Menu/ })).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByRole("button", { name: /^Menu/ })).toHaveTextContent("Menu · Trips");
  });
});

describe("states, counts and times on the Trips and Accounts pages", () => {
  beforeEach(() => { vi.unstubAllGlobals(); });
  const recent = new Date(Date.now() - 60_000).toISOString();

  it("says a state in words, says 'active' once, and counts one trip as '1 trip'", async () => {
    stub((url) => {
      if (url === "/v1/owner/session") return json(SESSION);
      if (url === "/v1/owner/accounts/user_abcdefgh") return json({ id: "user_abcdefgh", displayName: "Dana", createdAt: "2026-11-01T10:00:00Z", tripCount: 1, activeTripCount: 1, lastActivityAt: recent, trips: [
        { id: "trip_1", slug: "demo-porto", state: "active", active: true, role: "owner", lastActivityAt: recent },
        { id: "trip_2", slug: "demo-kyoto", state: "provisioning_approved", active: false, role: "owner", lastActivityAt: null },
      ] });
      return json({}, 404);
    });
    renderAt("/owner/accounts/user_abcdefgh");
    const table = await screen.findByRole("table", { name: "Trips of this account" });
    const cells = (slug: string) => within(within(table).getByText(slug).closest("tr")!).getAllByRole("cell").map((cell) => cell.textContent);
    expect(cells("demo-porto")[1]).toBe("Active");
    expect(cells("demo-kyoto")[1]).toBe("Build approved");
    expect(cells("demo-kyoto")[3]).toBe("never");
    expect(cells("demo-porto")[3]).toMatch(/^today \d\d:\d\d$/);
    expect(screen.getByText(/^1 trip, 1 active\./)).toBeInTheDocument();
    expect(table).toHaveClass("owner-stack-table");
  });

  it("the Trips and Accounts tables stack on a phone: every cell after the first has a label", async () => {
    stub((url) => {
      if (url === "/v1/owner/session") return json(SESSION);
      if (url.startsWith("/v1/owner/trips")) return json({ trips: [{ id: "trip_1", slug: "demo-porto", state: "ready_private", active: true, owner: { id: "user_1", displayName: "Dana" }, memberCount: 1, lastActivityAt: recent, channels: ["web"] }] });
      if (url.startsWith("/v1/owner/accounts")) return json({ accounts: [{ id: "user_1", displayName: "Dana", createdAt: recent, tripCount: 1, activeTripCount: 1, lastActivityAt: null }] });
      return json({}, 404);
    });
    const { unmount } = renderAt("/owner/trips");
    const trips = await screen.findByRole("table", { name: "Trips" });
    expect(trips).toHaveClass("owner-stack-table");
    expect(within(trips).getAllByRole("cell").map((cell) => cell.getAttribute("data-label"))).toEqual([null, "State", "Owner", "Members", "Channels", "Last activity"]);
    expect(within(trips).getByText("Ready, private (active)")).toBeInTheDocument();
    unmount();
    renderAt("/owner/accounts");
    const accounts = await screen.findByRole("table", { name: "Accounts" });
    expect(within(accounts).getAllByRole("cell").map((cell) => cell.getAttribute("data-label"))).toEqual([null, "Created", "Trips", "Active trips", "Last activity"]);
  });
});

describe("the Live page's words", () => {
  beforeEach(() => { vi.unstubAllGlobals(); });
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  const channel = { channel: "telegram", lastInAt: ago(1), lastOutAt: ago(1), in5m: 3, out5m: 2, inToday: 11, outToday: 9, in5mByRole: { organizer: 1, member: 2, unknown: 0 }, inTodayByRole: { organizer: 4, member: 1, unknown: 1 } };
  const snapshot = {
    generatedAt: ago(0), cursor: 1, windows: { fiveMinutesSince: ago(5), todaySince: ago(600) },
    trips: [{ id: "trip_1", slug: "draft-sreq-0412dcf14d74e2a4059a8b3c6e7f1d2a", state: "ready_private", release: null, activeNow: false, lastMessageAt: null, channels: [channel, { ...channel, channel: "web" }] }],
    changes: [{ kind: "lifecycle", at: ago(3000), trip: "trip_1", state: "ready_private", suspended: false }],
    health: { at: ago(0), relay: { status: "ok", state: "up", observedAt: ago(0) }, whatsappBridge: { status: "ok", state: "connected", observedAt: ago(0) }, gateways: { status: "ok", running: 1, stopped: 0, duplicate: 0, absent: 0, unobserved: 0, wantedButNotRunning: 0, failing: 0, lastSweepAt: ago(1) }, database: { status: "ok" }, events: { status: "ok", lastEventAt: ago(1) } },
  };

  it("stacks every table on a phone, says states in words and times as 'today 22:56' or '26 Dec 22:56', and names a trip on each of its channel rows", async () => {
    stub((url) => (url === "/v1/owner/session" ? json(SESSION) : url === "/v1/owner/live/snapshot" ? json(snapshot) : json({}, 404)));
    renderAt("/owner/live");
    const active = await screen.findByRole("table", { name: "Active trips" });
    for (const name of ["Health", "Active trips", "Trip changes"]) expect(screen.getByRole("table", { name })).toHaveClass("owner-stack-table");
    expect(within(active).getByText("Ready, private")).toBeInTheDocument();
    // The second channel's row repeats the trip's name for the stacked layout (the stylesheet shows it only there).
    expect(within(active).getAllByText("draft-sreq-0412dcf14d74e2a4059a8b3c6e7f1d2a")).toHaveLength(2);
    const changes = screen.getByRole("table", { name: "Trip changes" });
    expect(within(changes).getByText("Now ready, private")).toBeInTheDocument();
    expect(within(changes).getAllByRole("cell")[0]).toHaveTextContent(/^\d{1,2} [A-Z][a-z]{2} \d\d:\d\d$/);
    expect(changes).not.toHaveTextContent(/\d\d\/\d\d\/\d{4}/);
    expect(within(active).getAllByRole("cell").filter((cell) => cell.hasAttribute("data-label")).every((cell) => (cell.getAttribute("data-label") ?? "") !== "")).toBe(true);
  });
});

describe("the Operations page's sign-ups and releases", () => {
  beforeEach(() => { vi.unstubAllGlobals(); document.cookie = "kit_owner_csrf=csrf-value; Path=/"; });
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

  it("a refused decision closes the question and says the refusal in that card; a decided row with no 'by' prints no dangling 'by'", async () => {
    stub((url) => {
      if (url === "/v1/owner/session") return json(SESSION);
      if (url === "/v1/owner/ops/signups") return json({ pending: [{ id: "sreq_1", requestedAt: ago(30), displayName: "Noam Levi", tripNameRequest: "Japan" }], funnel: { counts: {}, conversions: [] }, decided: [{ id: "d1", state: "approved", decidedAt: ago(100), by: null }] });
      if (url === "/v1/owner/ops/signups/sreq_1/decide") return json({ error: "REQUEST_EXPIRED" }, 409);
      return json({}, 404);
    });
    renderAt("/owner/operations");
    const card = (await screen.findByText("Noam Levi")).closest("li")!;
    fireEvent.click(within(card).getByRole("button", { name: "Approve" }));
    fireEvent.click(within(card).getByRole("button", { name: "Confirm" }));
    expect(await within(card).findByRole("alert")).toHaveTextContent("This request has run out, so it can only be rejected.");
    expect(within(card).queryByRole("button", { name: "Confirm" })).toBeNull();
    expect(within(card).getByRole("button", { name: "Approve" })).toBeInTheDocument();
    // The sentence is in the card, not repeated above the list.
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    fireEvent.click(screen.getByText(/Recently decided/));
    const decided = screen.getByText(/^Approved, /).closest("li")!;
    expect(decided).not.toHaveTextContent(/\bby\b/);
  });

  it("says a trip's last rollout in the warning style only when it did not succeed", async () => {
    stub((url) => {
      if (url === "/v1/owner/session") return json(SESSION);
      if (url === "/v1/owner/ops/releases") return json({
        controlPlane: { commit: "0123456789abcdef" },
        releases: [{ id: "rel_1", sourceRevision: "aaaaaaaabbbb", status: "available", sanitationPassed: true, promotedToAvailableAt: ago(500) }],
        trips: [
          { tripId: "trip_1", slug: "alsace-2026", releaseId: "rel_1", lastRollout: { id: "rollout_aaaaaaaa", fromReleaseId: null, toReleaseId: "rel_1", result: "failed", failedStep: "site_build", startedAt: ago(3000), finishedAt: ago(2990) } },
          { tripId: "trip_2", slug: "japan-2027", releaseId: "rel_1", lastRollout: { id: "rollout_bbbbbbbb", fromReleaseId: null, toReleaseId: "rel_1", result: "ok", failedStep: null, startedAt: ago(3000), finishedAt: ago(2990) } },
          { tripId: "trip_3", slug: "orlando-2026", releaseId: "rel_1", lastRollout: null },
        ],
      });
      return json({}, 404);
    });
    renderAt("/owner/operations?tab=releases");
    fireEvent.click(await screen.findByText("Trips by release"));
    const failed = screen.getByRole("link", { name: "alsace-2026" }).closest("li")!;
    expect(failed).toHaveTextContent(/^alsace-2026 · last rollout failed at site build, (today|\d{1,2} [A-Z][a-z]{2}) \d\d:\d\d$/);
    expect(failed.querySelector(".ops-line-warn")).not.toBeNull();
    for (const slug of ["japan-2027", "orlando-2026"]) expect(screen.getByRole("link", { name: slug }).closest("li")).toHaveTextContent(new RegExp(`^${slug}$`));
  });
});

describe("the Cost page's short text, folded day table and day names", () => {
  beforeEach(() => { vi.unstubAllGlobals(); });
  const measures = { okCalls: 0, fallbackCalls: 0, totalTokens: 0, noTokenCalls: 0, reportedCalls: 0, estimatedCalls: 0, computedCalls: 0 };
  const dayKey = new Date().toISOString().slice(0, 10);
  const usage = (by: string) => ({
    by, range: { from: "2026-12-01", to: "2026-12-04" }, filters: { trip: null, user: null, service: null }, truncated: false,
    unpricedModels: [{ provider: "codex", model: "gpt-x", calls: 3 }], firstRecordedAt: "2026-12-01T10:00:00Z",
    totals: { ...measures, calls: 12, inputTokens: 4500, outputTokens: 900, costUsd: "1.250000", unpricedCalls: 3 },
    rows: [{ ...measures, key: by === "day" ? dayKey : "relay.interpret", label: null, calls: 9, inputTokens: 4000, outputTokens: 800, costUsd: "1.250000", unpricedCalls: 3 }],
  });
  const api = (url: string) => {
    if (url === "/v1/owner/session") return json(SESSION);
    if (url.startsWith("/v1/owner/usage?")) return json(usage(new URL(url, "https://x.test").searchParams.get("by")!));
    if (url === "/v1/owner/prices") return json({ prices: [] });
    return json({}, 404);
  };

  it("folds the day table under the chart in a closed 'Show the table', with the day as '27 Nov', and says unknown costs in one sentence", async () => {
    stub(api);
    renderAt("/owner/cost");
    fireEvent.click(await screen.findByRole("tab", { name: "Over time" }));
    const summary = await screen.findByText("Show the table");
    const fold = summary.closest("details")!;
    expect(fold).not.toHaveAttribute("open");
    const table = within(fold).getByRole("table", { name: "Usage by day" });
    expect(within(table).getAllByRole("cell")[0]).toHaveTextContent(/^\d{1,2} [A-Z][a-z]{2}$/);
    expect(screen.getByText("Choose a bar for the exact figure.")).toBeInTheDocument();
    expect(screen.getByText(/^3 calls have no cost: the provider reported none and no price covers the model: codex\/gpt-x \(3\)\.$/)).toBeInTheDocument();
  });

  it("does not fold the table on the other tabs", async () => {
    stub(api);
    renderAt("/owner/cost");
    const table = await screen.findByRole("table", { name: "Usage by service" });
    expect(table.closest("details")).toBeNull();
    expect(screen.queryByText("Show the table")).toBeNull();
  });
});
