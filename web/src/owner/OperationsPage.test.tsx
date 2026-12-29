import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import OwnerApp from "./OwnerApp";

/** The Operations page (docs/specs/sprint-10/x-owner-f7-operations.md, section 7), over a mocked API. */

type Call = { method: string; url: string; body: unknown };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

const SIGNUPS = {
  pending: [
    { id: "sreq_old", requestedAt: ago(3000), displayName: "Maya Cohen", tripNameRequest: "Alsace in winter" },
    { id: "sreq_new", requestedAt: ago(30), displayName: "Noam Levi", tripNameRequest: "Japan 2027" },
  ],
  funnel: {
    since: null, until: null, counts: { landing_cta: 40, google_auth: 20, draft_created: 9, invitation_redeemed: 2 },
    conversions: [
      { from: "landing_cta", to: "google_auth", fromCount: 40, toCount: 20, rate: 0.5 },
      { from: "google_auth", to: "draft_created", fromCount: 20, toCount: 9, rate: 0.45 },
    ],
  },
  decided: [{ id: "sreq_x", state: "approved", decidedAt: ago(2000), by: "dror" }, { id: "sreq_y", state: "rejected", decidedAt: ago(4000), by: "dror" }],
};
const FAILURES = {
  failures: { failures: [
    { id: "job_1", tripId: "trip_abc12345", tripSlug: "alsace-2026", jobType: "provision_trip", attempt: 2, safeErrorCode: "STEP_FAILED", createdAt: ago(300), updatedAt: ago(200) },
    { id: "job_2", tripId: "trip_def67890", tripSlug: "japan-2027", jobType: "activate_trip", attempt: 1, safeErrorCode: null, createdAt: ago(900), updatedAt: ago(800) },
  ], limit: 50 },
  jobs: [],
};
const rel = (id: string, revision: string, status: string, over: Record<string, unknown> = {}) => ({ id, sourceRevision: revision, artifactDigest: "sha256:x", status, sanitationPassed: true, promotedToAvailableAt: null, promotedBy: null, ...over });
const RELEASES = {
  controlPlane: { commit: "0123456789abcdef0123456789abcdef01234567" },
  releases: [
    rel("rel_old", "1111111aaaa", "retired"), rel("rel_dep", "2222222bbbb", "deprecated"),
    rel("rel_cand", "3333333cccc", "candidate"), rel("rel_now", "4444444dddd", "available", { promotedToAvailableAt: ago(3000) }),
  ],
  trips: [
    { tripId: "trip_abc12345", slug: "alsace-2026", releaseId: "rel_now", previousReleaseId: "rel_dep", lastRollout: { at: ago(3000), result: "ok" } },
    { tripId: "trip_def67890", slug: "japan-2027", releaseId: "rel_dep", previousReleaseId: null, lastRollout: null },
  ],
};

interface Opts { signups?: () => Response; failures?: (url: string) => Response; releases?: () => Response; decide?: (id: string, body: any) => Response; via?: string }
function stub(opts: Opts = {}) {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url, body });
    if (url === "/v1/owner/session") return json({ owner: { id: "ownr_1", username: "dror" }, via: opts.via ?? "session" });
    if (url === "/v1/owner/ops/signups" && method === "GET") return opts.signups ? opts.signups() : json(SIGNUPS);
    const decide = /^\/v1\/owner\/ops\/signups\/([^/]+)\/decide$/.exec(url);
    if (decide && method === "POST") return opts.decide ? opts.decide(decode(decide[1]!), body) : json({ id: decode(decide[1]!), state: body.decision === "approve" ? "approved" : "rejected" });
    if (url.startsWith("/v1/owner/ops/failures")) return opts.failures ? opts.failures(url) : json(FAILURES);
    if (url === "/v1/owner/ops/releases") return opts.releases ? opts.releases() : json(RELEASES);
    return json({}, 404);
  }));
  return calls;
}
const decode = (s: string) => decodeURIComponent(s);
function renderPage(path = "/owner/operations") {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={queryClient}><MemoryRouter initialEntries={[path]}><Routes><Route path="/owner/*" element={<OwnerApp />} /></Routes></MemoryRouter></QueryClientProvider>);
}
const opsCalls = (calls: Call[]) => calls.filter((c) => c.url.startsWith("/v1/owner/ops/")).map((c) => `${c.method} ${c.url.split("?")[0]}`);

describe("Operations: the page and its tabs", () => {
  beforeEach(() => { vi.unstubAllGlobals(); document.cookie = "kit_owner_csrf=csrf-value; Path=/"; });
  afterEach(() => { vi.unstubAllGlobals(); });

  it("is one link in the Monitor group, between Accounts and Helpfulness", async () => {
    stub();
    renderPage();
    const monitor = await screen.findByRole("group", { name: "Monitor" });
    expect(within(monitor).getAllByRole("link").map((a) => a.textContent)).toEqual(["Live", "Trips", "Accounts", "Operations", "Helpfulness"]);
    expect(within(monitor).getByRole("link", { name: "Operations" })).toHaveAttribute("href", "/owner/operations");
  });

  it("opens on Sign-ups, with three tabs, and loads only that tab", async () => {
    const calls = stub();
    renderPage();
    const tabs = await screen.findAllByRole("tab");
    expect(tabs.map((t) => t.textContent)).toEqual(["Sign-ups", "Failures", "Releases"]);
    expect(screen.getByRole("tab", { name: "Sign-ups" })).toHaveAttribute("aria-selected", "true");
    await screen.findByText("Maya Cohen");
    expect(opsCalls(calls)).toEqual(["GET /v1/owner/ops/signups"]);
  });

  it("puts the tab in the URL: ?tab=failures opens Failures, and a tab not known opens Sign-ups", async () => {
    const calls = stub();
    renderPage("/owner/operations?tab=failures");
    await screen.findByRole("table", { name: "Failed jobs" });
    expect(screen.getByRole("tab", { name: "Failures" })).toHaveAttribute("aria-selected", "true");
    expect(opsCalls(calls)).toEqual(["GET /v1/owner/ops/failures"]);
  });

  it("falls back to Sign-ups for an unknown tab", async () => {
    stub();
    renderPage("/owner/operations?tab=nonsense");
    await screen.findByText("Maya Cohen");
    expect(screen.getByRole("tab", { name: "Sign-ups" })).toHaveAttribute("aria-selected", "true");
  });

  it("loads a tab only when it is opened", async () => {
    const calls = stub();
    renderPage();
    await screen.findByText("Maya Cohen");
    fireEvent.click(screen.getByRole("tab", { name: "Releases" }));
    await screen.findByText(/Control plane/);
    expect(opsCalls(calls)).toEqual(["GET /v1/owner/ops/signups", "GET /v1/owner/ops/releases"]);
    expect(screen.getByRole("tab", { name: "Releases" })).toHaveAttribute("aria-selected", "true");
  });

  it("says operations are off, in one sentence and with no tabs, when the server answers 404", async () => {
    stub({ signups: () => json({}, 404) });
    renderPage();
    expect(await screen.findByText("Operations are switched off on this server.")).toBeInTheDocument();
    expect(screen.queryByRole("tab")).toBeNull();
  });

  it("says a failed read in a sentence, not as a blank page", async () => {
    stub({ signups: () => json({ error: "BOOM" }, 500) });
    renderPage();
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load the sign-ups.");
  });
});

describe("Operations: Sign-ups", () => {
  beforeEach(() => { vi.unstubAllGlobals(); document.cookie = "kit_owner_csrf=csrf-value; Path=/"; });
  afterEach(() => { vi.unstubAllGlobals(); });

  it("shows pending requests as cards, newest first, each with Approve and Reject", async () => {
    stub();
    renderPage();
    const list = await screen.findByRole("list", { name: "Waiting for a decision" });
    const cards = within(list).getAllByRole("listitem");
    expect(cards.map((c) => within(c).getByRole("heading").textContent)).toEqual(["Noam Levi", "Maya Cohen"]);
    expect(cards[0]).toHaveTextContent("Japan 2027");
    for (const card of cards) {
      expect(within(card).getByRole("button", { name: "Approve" })).toBeInTheDocument();
      expect(within(card).getByRole("button", { name: "Reject" })).toBeInTheDocument();
    }
  });

  it("says nobody is waiting when the list is empty", async () => {
    stub({ signups: () => json({ ...SIGNUPS, pending: [] }) });
    renderPage();
    expect(await screen.findByText("Nobody is waiting.")).toBeInTheDocument();
  });

  it("asks inline before approving, and sends nothing until Confirm", async () => {
    const calls = stub();
    renderPage();
    const card = within((await screen.findByText("Noam Levi")).closest("li")!);
    fireEvent.click(card.getByRole("button", { name: "Approve" }));
    expect(card.getByText("Approve this request? A draft trip is created for them.")).toBeInTheDocument();
    expect(card.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    fireEvent.click(card.getByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(calls.filter((c) => c.method === "POST")).toHaveLength(1));
    expect(calls.find((c) => c.method === "POST")).toMatchObject({ url: "/v1/owner/ops/signups/sreq_new/decide", body: { decision: "approve" } });
  });

  it("Cancel closes the question and sends nothing", async () => {
    const calls = stub();
    renderPage();
    const card = within((await screen.findByText("Noam Levi")).closest("li")!);
    fireEvent.click(card.getByRole("button", { name: "Reject" }));
    expect(card.getByText("Reject this request?")).toBeInTheDocument();
    fireEvent.click(card.getByRole("button", { name: "Cancel" }));
    expect(card.queryByText("Reject this request?")).toBeNull();
    expect(card.getByRole("button", { name: "Reject" })).toBeInTheDocument();
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("never opens a browser confirm", async () => {
    stub();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    renderPage();
    const card = within((await screen.findByText("Noam Levi")).closest("li")!);
    fireEvent.click(card.getByRole("button", { name: "Approve" }));
    fireEvent.click(card.getByRole("button", { name: "Confirm" }));
    await screen.findByText(/Approved/);
    expect(confirm).not.toHaveBeenCalled();
    confirm.mockRestore();
  });

  it("after a decision the card leaves the list and one line says what happened", async () => {
    let decided = false;
    stub({
      signups: () => json(decided ? { ...SIGNUPS, pending: SIGNUPS.pending.filter((p) => p.id !== "sreq_new") } : SIGNUPS),
      decide: () => { decided = true; return json({ id: "sreq_new", state: "approved" }); },
    });
    renderPage();
    const card = within((await screen.findByText("Noam Levi")).closest("li")!);
    fireEvent.click(card.getByRole("button", { name: "Approve" }));
    fireEvent.click(card.getByRole("button", { name: "Confirm" }));
    expect(await screen.findByRole("status")).toHaveTextContent("Approved. A draft trip was created for Noam Levi.");
    await waitFor(() => expect(screen.queryByText("Japan 2027")).toBeNull());
    expect(screen.getByText("Maya Cohen")).toBeInTheDocument();
  });

  it("a rejection says so in one line", async () => {
    stub();
    renderPage();
    const card = within((await screen.findByText("Maya Cohen")).closest("li")!);
    fireEvent.click(card.getByRole("button", { name: "Reject" }));
    fireEvent.click(card.getByRole("button", { name: "Confirm" }));
    expect(await screen.findByRole("status")).toHaveTextContent("Rejected the request from Maya Cohen.");
  });

  it("answers 409 with 'Someone already decided this one.' and takes the card off the list", async () => {
    stub({ decide: () => json({ error: "ALREADY_DECIDED" }, 409) });
    renderPage();
    const card = within((await screen.findByText("Noam Levi")).closest("li")!);
    fireEvent.click(card.getByRole("button", { name: "Approve" }));
    fireEvent.click(card.getByRole("button", { name: "Confirm" }));
    expect(await screen.findByText("Someone already decided this one.")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText("Japan 2027")).toBeNull());
  });

  it("a refused sign-in is a sentence, and the card stays", async () => {
    stub({ decide: () => json({ error: "INSUFFICIENT_SCOPE" }, 403) });
    renderPage();
    const card = within((await screen.findByText("Noam Levi")).closest("li")!);
    fireEvent.click(card.getByRole("button", { name: "Approve" }));
    fireEvent.click(card.getByRole("button", { name: "Confirm" }));
    expect(await screen.findByText("This sign-in can look but not change anything.")).toBeInTheDocument();
    expect(screen.getByText("Noam Levi")).toBeInTheDocument();
  });

  it("shows the funnel as one row of steps with counts, in words", async () => {
    stub();
    renderPage();
    const funnel = await screen.findByRole("list", { name: "Sign-up funnel" });
    expect(within(funnel).getAllByRole("listitem").map((li) => li.textContent)).toEqual(["40Visited", "20Signed in", "9Draft started", "2Invitations used"]);
  });

  it("keeps the recently decided in a closed disclosure", async () => {
    stub();
    renderPage();
    const summary = await screen.findByText("Recently decided (2)");
    const details = summary.closest("details")!;
    expect(details).not.toHaveAttribute("open");
    expect(within(details).getAllByRole("listitem").map((li) => li.textContent)).toEqual([
      expect.stringMatching(/^Approved/), expect.stringMatching(/^Rejected/),
    ]);
  });
});

describe("Operations: Failures", () => {
  beforeEach(() => { vi.unstubAllGlobals(); document.cookie = "kit_owner_csrf=csrf-value; Path=/"; });
  afterEach(() => { vi.unstubAllGlobals(); });

  it("shows a plain table: when, trip (a link to the owner trip page), job, code", async () => {
    stub();
    renderPage("/owner/operations?tab=failures");
    const table = await screen.findByRole("table", { name: "Failed jobs" });
    expect(within(table).getAllByRole("columnheader").map((h) => h.textContent)).toEqual(["When", "Trip", "Job", "Code"]);
    const first = within(table).getAllByRole("row")[1]!;
    expect(within(first).getByRole("link", { name: "alsace-2026" })).toHaveAttribute("href", "/owner/trips/trip_abc12345");
    expect(first).toHaveTextContent("provision trip");
    expect(first).toHaveTextContent("STEP_FAILED");
    expect(within(table).getAllByRole("row")[2]).toHaveTextContent("—");
  });

  it("labels every cell, so the stacked phone layout can say what each is", async () => {
    stub();
    renderPage("/owner/operations?tab=failures");
    const table = await screen.findByRole("table", { name: "Failed jobs" });
    const cells = within(table).getAllByRole("row")[1]!.querySelectorAll("td");
    expect([...cells].map((c) => c.getAttribute("data-label"))).toEqual(["When", "Trip", "Job", "Code"]);
  });

  it("asks for the last 7 days by default, and the period control changes the since the route gets", async () => {
    const urls: string[] = [];
    stub({ failures: (url) => { urls.push(url); return json(FAILURES); } });
    renderPage("/owner/operations?tab=failures");
    await screen.findByRole("table", { name: "Failed jobs" });
    const since = (url: string) => Date.now() - Date.parse(decodeURIComponent(url.split("since=")[1]!));
    expect(Math.abs(since(urls[0]!) - 7 * 86_400_000)).toBeLessThan(60_000);
    expect(screen.getByRole("combobox", { name: "Period" })).toHaveValue("7d");
    fireEvent.change(screen.getByRole("combobox", { name: "Period" }), { target: { value: "1d" } });
    await waitFor(() => expect(urls).toHaveLength(2));
    expect(Math.abs(since(urls[1]!) - 86_400_000)).toBeLessThan(60_000);
  });

  it("says nothing failed in one calm sentence, and shows no table", async () => {
    stub({ failures: () => json({ failures: { failures: [], limit: 50 }, jobs: [] }) });
    renderPage("/owner/operations?tab=failures");
    expect(await screen.findByText("Nothing failed in this period.")).toBeInTheDocument();
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("never shows a job's result, even if the server sent one", async () => {
    stub({ failures: () => json({ failures: [{ ...FAILURES.failures.failures[0], result: { token: "SECRET-RESULT" } }] }) });
    renderPage("/owner/operations?tab=failures");
    await screen.findByRole("table", { name: "Failed jobs" });
    expect(document.body.textContent).not.toContain("SECRET-RESULT");
  });
});

describe("Operations: Releases", () => {
  beforeEach(() => { vi.unstubAllGlobals(); document.cookie = "kit_owner_csrf=csrf-value; Path=/"; });
  afterEach(() => { vi.unstubAllGlobals(); });

  it("shows the control plane's commit as one line with the short hash", async () => {
    stub();
    renderPage("/owner/operations?tab=releases");
    expect(await screen.findByText(/Control plane/)).toHaveTextContent("Control plane: 0123456");
    expect(document.body.textContent).not.toContain("0123456789abcdef");
  });

  it("groups releases by status, available first, and folds retired and deprecated into a closed disclosure", async () => {
    stub();
    renderPage("/owner/operations?tab=releases");
    await screen.findByText(/Control plane/);
    const headings = screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent);
    expect(headings.slice(0, 2)).toEqual(["Available", "Candidate"]);
    const folded = screen.getByText("Retired and deprecated (2)").closest("details")!;
    expect(folded).not.toHaveAttribute("open");
    expect(within(folded).getByText("1111111")).toBeInTheDocument();
    expect(within(folded).getByText("2222222")).toBeInTheDocument();
    expect(screen.getByText("4444444").closest("details")).toBeNull();
  });

  it("has Trips by release in a closed disclosure, each trip linking to its owner page", async () => {
    stub();
    renderPage("/owner/operations?tab=releases");
    const details = (await screen.findByText("Trips by release")).closest("details")!;
    expect(details).not.toHaveAttribute("open");
    expect(within(details).getByRole("link", { name: "alsace-2026" })).toHaveAttribute("href", "/owner/trips/trip_abc12345");
    expect(within(details).getByRole("link", { name: "japan-2027" })).toBeInTheDocument();
  });

  it("says what is true when there are no releases", async () => {
    stub({ releases: () => json({ controlPlane: { commit: null }, releases: [], trips: [] }) });
    renderPage("/owner/operations?tab=releases");
    expect(await screen.findByText("No releases are registered.")).toBeInTheDocument();
    expect(screen.getByText("Control plane: commit not reported")).toBeInTheDocument();
  });
});
