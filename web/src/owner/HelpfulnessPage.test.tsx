import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import OwnerApp from "./OwnerApp";

/** F5 (docs/specs/sprint-10/x-owner-f5-helpfulness.md, 5.2): the fleet list of helpfulness scorecards. */

type Call = { method: string; url: string };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const SESSION = { owner: { id: "ownr_1", username: "dror" }, via: "session" };
const TRIP_A = "trip_" + "a".repeat(24);
const TRIP_B = "trip_" + "b".repeat(24);

const rate = (numerator: number, denominator: number) => ({ value: denominator > 0 ? numerator / denominator : null, numerator, denominator });
const none = { value: null, numerator: 0, denominator: 0 };
const card = (over: Record<string, unknown> = {}) => ({
  asked: 50, forwarded: 45, toRelay: 3, lost: 2,
  replyDelivered: rate(42, 45), noReply: rate(3, 45), lostRate: rate(2, 50),
  replyP50Ms: { value: 4213, numerator: 4213, denominator: 42 }, replyP95Ms: { value: 15800, numerator: 15800, denominator: 42 },
  silentWhenNamed: 1, repliesRefused: 0, repliesDelivered: 42,
  groupAddressed: rate(10, 40),
  toolGrounded: rate(30, 40), toolMissing: rate(8, 40), toolFailed: 2, toolOutcomes: 40,
  missingByTool: [{ tool: "weather", count: 5 }],
  backupModel: { recorded: true, overall: rate(4, 40), byService: [{ service: "companion", rate: rate(4, 40) }] },
  judgeNoAnswer: none, askedAgain: none,
  correctionsProposed: 0, documentReads: 0, proactiveLowered: 0, proactiveRaised: 0,
  ...over,
});
const tripRow = (over: Record<string, unknown> = {}) => ({ tripId: TRIP_A, slug: "alsace-2026", state: "active", retired: false, days: 5, total: card(), ...over });
const fleet = (over: Record<string, unknown> = {}) => ({
  timeZone: "Europe/Paris", from: "2026-12-18", until: "2026-12-24", recorded: true,
  trips: [
    tripRow(),
    tripRow({ tripId: TRIP_B, slug: "japan-2025", state: "archived", retired: true, days: 2, total: card({ asked: 9, replyDelivered: rate(0, 0), noReply: none, lostRate: none, replyP50Ms: none, backupModel: { recorded: false, overall: none, byService: [] } }) }),
  ],
  notMeasurable: [{ key: "correction", reason: "Whether a person corrected the assistant needs the text of their message, which is never recorded." }],
  caveats: ["On a day the relay restarted, no reply is an upper bound."],
  ...over,
});

function stub(options: { fleet?: unknown; handler?: (call: Call) => Response | undefined } = {}) {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: Call = { method: init?.method ?? "GET", url: String(input) };
    calls.push(call);
    if (call.url === "/v1/owner/session") return json(SESSION);
    const early = options.handler?.(call);
    if (early) return early;
    if (call.method === "GET" && call.url.startsWith("/v1/owner/helpfulness?")) return json(options.fleet ?? fleet());
    return json({ error: "NOT_FOUND" }, 404);
  }));
  return calls;
}
function renderAt(path: string) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={queryClient}><MemoryRouter initialEntries={[path]}><Routes><Route path="/owner/*" element={<OwnerApp />} /></Routes></MemoryRouter></QueryClientProvider>);
}
const RANGE = "?from=2026-12-18&until=2026-12-24&tz=Europe%2FParis";
const fleetCalls = (calls: Call[]) => calls.filter((c) => c.url.startsWith("/v1/owner/helpfulness"));
const paramsOf = (url: string) => Object.fromEntries(new URL(url, "https://owner.invalid").searchParams);
const rowOf = async (slug: string) => within((await screen.findByRole("link", { name: slug })).closest("tr")!);

describe("the helpfulness list", () => {
  beforeEach(() => { vi.unstubAllGlobals(); document.cookie = "kit_owner_csrf=csrf-value; Path=/"; });

  it("has its own entry in the navigation", async () => {
    stub();
    renderAt(`/owner/helpfulness${RANGE}`);
    expect(await screen.findByRole("heading", { name: "Helpfulness" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Helpfulness" })).toHaveAttribute("href", "/owner/helpfulness");
  });

  it("asks for the range and zone in the URL, and says the zone in words", async () => {
    const calls = stub();
    renderAt(`/owner/helpfulness${RANGE}`);
    await screen.findByRole("table");
    expect(paramsOf(fleetCalls(calls)[0]!.url)).toEqual({ from: "2026-12-18", until: "2026-12-24", tz: "Europe/Paris" });
    expect(screen.getByText(/Days are counted in Europe\/Paris time/)).toBeInTheDocument();
    expect(screen.getByLabelText("From")).toHaveValue("2026-12-18");
    expect(screen.getByLabelText("Until")).toHaveValue("2026-12-24");
    expect(screen.getByLabelText(/Time zone/)).toHaveValue("Europe/Paris");
  });

  it("defaults to the last seven days in the browser's own zone", async () => {
    const calls = stub();
    renderAt("/owner/helpfulness");
    await screen.findByRole("table");
    const sent = paramsOf(fleetCalls(calls)[0]!.url);
    expect(sent.tz).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
    expect(sent.from).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(sent.until).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect((Date.parse(sent.until!) - Date.parse(sent.from!)) / 86_400_000).toBe(6);
  });

  it("shows one row per trip: slug, asked, reply delivered, no reply, lost, median reply time, backup model", async () => {
    stub();
    renderAt(`/owner/helpfulness${RANGE}`);
    const alsace = await rowOf("alsace-2026");
    const cells = alsace.getAllByRole("cell").map((cell) => cell.textContent);
    expect(cells).toEqual(["alsace-2026", "50", "93% · 42 of 45", "7% · 3 of 45", "4% · 2 of 50", "4.2 s", "10% · 4 of 40"]);
    expect(screen.getAllByRole("columnheader").map((h) => h.textContent)).toEqual(
      ["Trip", "Asked", "Reply delivered", "No reply", "Lost", "Median reply time", "Backup model answered"],
    );
  });

  it("marks a retired trip, says 'no data' for a rate with nothing behind it and 'not recorded' for the backup model", async () => {
    stub();
    renderAt(`/owner/helpfulness${RANGE}`);
    const japan = await rowOf("japan-2025");
    expect(japan.getByText("Retired")).toBeInTheDocument();
    expect(japan.getAllByRole("cell").map((cell) => cell.textContent)).toEqual(["japan-2025Retired", "9", "no data", "no data", "no data", "no data", "not recorded"]);
    const alsace = await rowOf("alsace-2026");
    expect(alsace.queryByText("Retired")).not.toBeInTheDocument();
  });

  it("links a row to the trip's page, keeping the range and the zone", async () => {
    stub();
    renderAt(`/owner/helpfulness${RANGE}`);
    const href = (await screen.findByRole("link", { name: "alsace-2026" })).getAttribute("href")!;
    const url = new URL(href, "https://owner.invalid");
    expect(url.pathname).toBe(`/owner/helpfulness/trips/${TRIP_A}`);
    expect(Object.fromEntries(url.searchParams)).toEqual({ from: "2026-12-18", until: "2026-12-24", tz: "Europe/Paris" });
  });

  it("reads again with the new range when the owner presses Show, and writes the choice into the URL", async () => {
    const calls = stub();
    renderAt(`/owner/helpfulness${RANGE}`);
    await screen.findByRole("table");
    fireEvent.change(screen.getByLabelText("From"), { target: { value: "2026-12-01" } });
    fireEvent.change(screen.getByLabelText(/Time zone/), { target: { value: "Asia/Tokyo" } });
    fireEvent.click(screen.getByRole("button", { name: "Show" }));
    await waitFor(() => expect(fleetCalls(calls)).toHaveLength(2));
    expect(paramsOf(fleetCalls(calls)[1]!.url)).toEqual({ from: "2026-12-01", until: "2026-12-24", tz: "Asia/Tokyo" });
    expect(await screen.findByText(/Days are counted in Asia\/Tokyo time/)).toBeInTheDocument();
    const href = (await screen.findByRole("link", { name: "alsace-2026" })).getAttribute("href")!;
    expect(paramsOf(href)).toEqual({ from: "2026-12-01", until: "2026-12-24", tz: "Asia/Tokyo" });
  });

  it("says 'No messages to the assistant were recorded in this period.' once, and shows no table, when nothing was recorded", async () => {
    stub({ fleet: fleet({ recorded: false, trips: [] }) });
    renderAt(`/owner/helpfulness${RANGE}`);
    expect(await screen.findByText("No messages to the assistant were recorded in this period.")).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("says so in a sentence when recording was on but no trip has anything in the range", async () => {
    stub({ fleet: fleet({ trips: [] }) });
    renderAt(`/owner/helpfulness${RANGE}`);
    expect(await screen.findByText("No trip had anything recorded in this period.")).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("says in plain sentences what is not measured and what to read with care", async () => {
    stub();
    renderAt(`/owner/helpfulness${RANGE}`);
    const notMeasured = within(await screen.findByRole("region", { name: "Not measured" }));
    expect(notMeasured.getByText(/Whether a person corrected the assistant needs the text/)).toBeInTheDocument();
    const care = within(screen.getByRole("region", { name: "Read with care" }));
    expect(care.getByText("On a day the relay restarted, no reply is an upper bound.")).toBeInTheDocument();
  });

  it.each([
    ["range_too_long", "Choose at most 31 days."],
    ["bad_time_zone", "That time zone is not known."],
    ["bad_range", "Those days are not valid. Choose a first day that is not after the last day."],
  ])("says %s in a sentence next to the control, and keeps the control", async (word, sentence) => {
    stub({ handler: (call) => (call.url.startsWith("/v1/owner/helpfulness?") ? json({ error: word }, 400) : undefined) });
    renderAt(`/owner/helpfulness${RANGE}`);
    expect(await screen.findByText(sentence)).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    expect(screen.getByLabelText("From")).toBeInTheDocument();
    expect(screen.queryByText(word)).not.toBeInTheDocument();
  });

  it("only reads: no request but GET, and no button but Show", async () => {
    const calls = stub();
    renderAt(`/owner/helpfulness${RANGE}`);
    await screen.findByRole("table");
    expect(calls.filter((c) => c.method !== "GET")).toEqual([]);
    const main = screen.getByRole("main");
    expect(within(main).getAllByRole("button").map((b) => b.textContent)).toEqual(["Show"]);
  });
});
