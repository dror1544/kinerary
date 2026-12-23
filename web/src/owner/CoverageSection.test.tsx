// The Cost page's Coverage section (docs/specs/sprint-10/x-owner-f1-ledger-coverage.md, AC-7).
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CoverageSection } from "./CoverageSection";

const base = () => ({
  range: { from: "2026-12-01", to: "2026-12-10" }, filters: { trip: null },
  noCost: { total: 0, noPrice: 0, deferred: 0, noTokens: 0 },
  companions: { lastCheckedAt: new Date(Date.now() - 180_000).toISOString(), stale: false, read: 3, notRead: [] as unknown[], notReadUnassigned: 0 },
  sources: [{ id: "relay", label: "Relay tasks and plan review", how: "Recorded as each call ends." }],
});
function show(body: unknown, status = 200, props: { trip?: string | null; user?: string | null } = {}) {
  const calls: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    calls.push(String(input));
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }));
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><CoverageSection from="2026-12-01" to="2026-12-10" trip={props.trip ?? null} user={props.user ?? null} /></QueryClientProvider>);
  return calls;
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("the Cost page's coverage section", () => {
  it("asks for the page's own range and trip, on the owner API", async () => {
    const calls = show(base(), 200, { trip: "trip_abcdefgh" });
    await screen.findByText(/All 3 companions were read/);
    expect(calls).toEqual(["/v1/owner/usage/coverage?from=2026-12-01&to=2026-12-10&trip=trip_abcdefgh"]);
  });

  it("asks with the page's user filter too, so its split is over the same calls as the totals", async () => {
    const calls = show(base(), 200, { user: "user_abcdefgh" });
    await screen.findByText(/All 3 companions were read/);
    expect(calls).toEqual(["/v1/owner/usage/coverage?from=2026-12-01&to=2026-12-10&user=user_abcdefgh"]);
  });

  it("a trip with no companion is said to have none, with no alarm", async () => {
    const body = base();
    (body.companions as { known?: boolean }).known = false;
    body.companions.read = 0;
    show(body, 200, { trip: "trip_abcdefgh" });
    expect(await screen.findByText(/This trip has no companion the usage reading knows of/)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(/companions were read/)).toBeNull();
  });

  it("says all companions were read, and that every call has a cost, when nothing is left out", async () => {
    show(base());
    expect(await screen.findByText(/All 3 companions were read/)).toBeTruthy();
    expect(screen.getByText("Every call in this period has a cost.")).toBeTruthy();
    expect(screen.queryByRole("list", { name: "Companions not read" })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("lists each companion that was not read by its trip, with the reason in plain words and for how long", async () => {
    const body = base();
    body.companions.read = 1;
    body.companions.notRead = [
      { tripId: "trip_aaaaaaaa", slug: "japan-2027", reason: "refused", since: new Date(Date.now() - 9 * 86_400_000 - 60_000).toISOString(), checkedAt: body.companions.lastCheckedAt },
      { tripId: "trip_bbbbbbbb", slug: null, reason: "absent", since: new Date(Date.now() - 60_000).toISOString(), checkedAt: body.companions.lastCheckedAt },
    ];
    body.companions.notReadUnassigned = 2;
    show(body);
    const list = within(await screen.findByRole("list", { name: "Companions not read" }));
    const items = list.getAllByRole("listitem").map((li) => li.textContent);
    expect(items[0]).toBe("japan-2027: the host refused to read it: the profile was not installed by this control plane, for 9 days.");
    expect(items[1]).toBe("trip_bbbbbbbb: its profile is not on the companion host (not built yet, or removed), since today.");
    expect(items[2]).toBe("2 more that belong to no single trip.");
    expect(screen.getByText(/1 read, 4 not read\. Calls made by a companion that is not read are not in the totals\./)).toBeTruthy();
  });

  it("one unassigned companion is said in the singular", async () => {
    const body = base();
    body.companions.notReadUnassigned = 1;
    show(body);
    expect(await screen.findByText("1 more that belongs to no single trip.")).toBeTruthy();
  });

  it("warns when the companions have not been checked for a while, and when they never were", async () => {
    const stale = base();
    stale.companions.stale = true;
    show(stale);
    expect((await screen.findByRole("alert")).textContent).toMatch(/worker is not running its usage sweep or cannot reach the companion host/);
    cleanup();
    const never = base();
    (never.companions as { lastCheckedAt: string | null }).lastCheckedAt = null;
    never.companions.stale = true;
    show(never);
    expect((await screen.findByRole("alert")).textContent).toMatch(/No companion has been checked yet/);
  });

  it("splits the calls with no cost by why, and leaves out a reason that has none", async () => {
    const body = base();
    body.noCost = { total: 937, noPrice: 926, deferred: 0, noTokens: 11 };
    show(body);
    const list = within(await screen.findByRole("list", { name: "Calls with no cost" }));
    const items = list.getAllByRole("listitem").map((li) => li.textContent);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatch(/^926 have token counts but no price for their model/);
    expect(items[1]).toMatch(/^11 reported no token counts/);
  });

  it("a failed read says so without touching the rest of the page", async () => {
    show({ error: "INTERNAL" }, 500);
    expect(await screen.findByText("Coverage could not be loaded. The totals above are unaffected.")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
