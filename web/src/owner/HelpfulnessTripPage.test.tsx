import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import OwnerApp from "./OwnerApp";

/** F5 (docs/specs/sprint-10/x-owner-f5-helpfulness.md, 5.2): one trip's scorecard, the total and then one row per day. */

type Call = { method: string; url: string };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const SESSION = { owner: { id: "ownr_1", username: "dror" }, via: "session" };
const TRIP = "trip_" + "a".repeat(24);

const rate = (numerator: number, denominator: number) => ({ value: denominator > 0 ? numerator / denominator : null, numerator, denominator });
const none = { value: null, numerator: 0, denominator: 0 };
const card = (over: Record<string, unknown> = {}) => ({
  asked: 50, forwarded: 45, toRelay: 3, lost: 2,
  replyDelivered: rate(42, 45), noReply: rate(3, 45), lostRate: rate(2, 50),
  replyP50Ms: { value: 4213, numerator: 4213, denominator: 42 }, replyP95Ms: { value: 15800, numerator: 15800, denominator: 42 },
  silentWhenNamed: 1, repliesRefused: 0, repliesDelivered: 42,
  groupAddressed: rate(10, 40),
  toolGrounded: rate(30, 40), toolMissing: rate(8, 40), toolFailed: 2, toolOutcomes: 40,
  missingByTool: [{ tool: "weather", count: 5 }, { tool: "opening_hours", count: 3 }],
  backupModel: { recorded: true, overall: rate(4, 40), byService: [{ service: "companion", rate: rate(3, 30) }, { service: "relay.judge", rate: rate(1, 10) }] },
  judgeNoAnswer: none, askedAgain: rate(1, 6),
  correctionsProposed: 2, documentReads: 7, proactiveLowered: 1, proactiveRaised: 0,
  ...over,
});
const view = (over: Record<string, unknown> = {}) => ({
  timeZone: "Europe/Paris", from: "2026-12-18", until: "2026-12-24", recorded: true,
  trip: { tripId: TRIP, slug: "alsace-2026", state: "active", retired: false },
  total: card(),
  days: [
    { day: "2026-12-24", card: card({ asked: 30, replyDelivered: rate(27, 28), backupModel: { recorded: false, overall: none, byService: [] } }) },
    { day: "2026-12-23", card: card({ asked: 20, replyDelivered: none }) },
  ],
  notMeasurable: [
    { key: "correction", reason: "Whether a person corrected the assistant needs the text of their message, which is never recorded." },
    { key: "solved", reason: "Whether a reply solved the problem is not recorded." },
  ],
  caveats: ["On a day the relay restarted, no reply is an upper bound."],
  ...over,
});

function stub(options: { view?: unknown; handler?: (call: Call) => Response | undefined } = {}) {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: Call = { method: init?.method ?? "GET", url: String(input) };
    calls.push(call);
    if (call.url === "/v1/owner/session") return json(SESSION);
    const early = options.handler?.(call);
    if (early) return early;
    if (call.method === "GET" && call.url.startsWith(`/v1/owner/helpfulness/trips/${TRIP}?`)) return json(options.view ?? view());
    // The existing trip page reads its own endpoints; only enough of them for it to draw.
    if (call.method === "GET" && call.url.startsWith("/v1/owner/models/bindings/")) return json({ scope: "trip", id: TRIP, label: "alsace-2026", state: "active", retired: false, limit: 200, runners: [], recommended: [], functions: [] });
    return json({ error: "NOT_FOUND" }, 404);
  }));
  return calls;
}
function renderAt(path: string) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={queryClient}><MemoryRouter initialEntries={[path]}><Routes><Route path="/owner/*" element={<OwnerApp />} /></Routes></MemoryRouter></QueryClientProvider>);
}
const PAGE = `/owner/helpfulness/trips/${TRIP}?from=2026-12-18&until=2026-12-24&tz=Europe%2FParis`;
const group = async (name: string) => within(await screen.findByRole("region", { name }));
const line = (scope: ReturnType<typeof within>, label: string) => scope.getByText(label, { selector: "dt" }).closest("div")!;
const paramsOf = (url: string) => Object.fromEntries(new URL(url, "https://owner.invalid").searchParams);

describe("one trip's helpfulness scorecard", () => {
  beforeEach(() => { vi.unstubAllGlobals(); document.cookie = "kit_owner_csrf=csrf-value; Path=/"; });

  it("reads the trip with the range and zone from the URL, and names the trip and the days it covers", async () => {
    const calls = stub();
    renderAt(PAGE);
    expect(await screen.findByRole("heading", { name: "alsace-2026" })).toBeInTheDocument();
    const read = calls.find((c) => c.url.startsWith("/v1/owner/helpfulness/trips/"))!;
    expect(paramsOf(read.url)).toEqual({ from: "2026-12-18", until: "2026-12-24", tz: "Europe/Paris" });
    expect(screen.getByText(/Days are counted in Europe\/Paris time/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "All trips" })).toHaveAttribute("href", expect.stringContaining("/owner/helpfulness?"));
  });

  it("groups the total's lines under plain headings", async () => {
    stub();
    renderAt(PAGE);
    await screen.findByRole("heading", { name: "alsace-2026" });
    const headings = screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent);
    expect(headings).toEqual(["Did people get a reply", "What its tools returned", "Models", "In the group", "Documents and settings"]);
  });

  it("shows each rate as a percentage with its two counts, and a reply time in seconds with one decimal", async () => {
    stub();
    renderAt(PAGE);
    const reply = await group("Did people get a reply");
    expect(line(reply, "Reply delivered")).toHaveTextContent("93% · 42 of 45");
    expect(line(reply, "No reply")).toHaveTextContent("7% · 3 of 45");
    expect(line(reply, "Lost (nothing could take it)")).toHaveTextContent("4% · 2 of 50");
    expect(line(reply, "Asked the assistant")).toHaveTextContent("50");
    expect(line(reply, "Asked the assistant")).toHaveTextContent("45 passed to the assistant, 3 handled by the relay, 2 lost");
    expect(line(reply, "Reply time, median")).toHaveTextContent("4.2 s · 42 replies");
    expect(line(reply, "Reply time, 95th")).toHaveTextContent("15.8 s");
    expect(line(reply, "Silent when named")).toHaveTextContent(/^Silent when named\s*1$/);
    expect(line(reply, "Replies the platform refused")).toHaveTextContent("0, beside 42 delivered");
    // Wording: plain words, no "fallback" and "Reply delivered", not "Reply answered".
    expect(document.body.textContent).not.toMatch(/fallback|Reply answered/i);
  });

  it("says 'no data' for a rate with nothing behind it, never 0%", async () => {
    stub();
    renderAt(PAGE);
    const group_ = await group("In the group");
    expect(line(group_, "Judge had no answer")).toHaveTextContent("no data");
    expect(line(group_, "Judge had no answer")).not.toHaveTextContent("0%");
    expect(line(group_, "Asked again after being ignored")).toHaveTextContent("17% · 1 of 6");
    expect(line(group_, "Group messages addressed to it")).toHaveTextContent("25% · 10 of 40");
  });

  it("shows what the tools returned, and the tools that found nothing most often", async () => {
    stub();
    renderAt(PAGE);
    const tools = await group("What its tools returned");
    expect(line(tools, "Tool calls that returned data")).toHaveTextContent("75% · 30 of 40");
    expect(line(tools, "Tool calls that found nothing")).toHaveTextContent("20% · 8 of 40");
    expect(line(tools, "Tool calls that failed")).toHaveTextContent("2 of 40 tool calls");
    expect(tools.getByText("weather")).toBeInTheDocument();
    expect(tools.getByText("opening_hours")).toBeInTheDocument();
    expect(tools.getByText("weather").closest("li")).toHaveTextContent("weather: 5");
  });

  it("shows the backup model with the services behind it, and 'not recorded' when the ledger has nothing", async () => {
    stub();
    renderAt(PAGE);
    const models = await group("Models");
    expect(line(models, "Backup model answered")).toHaveTextContent("10% · 4 of 40");
    expect(models.getByText("Companion: 10% · 3 of 30", { exact: false })).toBeInTheDocument();
    expect(models.getByText("Group judge: 10% · 1 of 10", { exact: false })).toBeInTheDocument();
  });

  it("says 'not recorded' for the backup model when the ledger has no row", async () => {
    stub({ view: view({ total: card({ backupModel: { recorded: false, overall: none, byService: [] } }) }) });
    renderAt(PAGE);
    const models = await group("Models");
    expect(line(models, "Backup model answered")).toHaveTextContent("not recorded");
    expect(line(models, "Backup model answered")).not.toHaveTextContent("%");
  });

  it("counts documents and requests to speak less or more", async () => {
    stub();
    renderAt(PAGE);
    const docs = await group("Documents and settings");
    expect(line(docs, "Corrections proposed from documents")).toHaveTextContent("2 of 7 document reads");
    expect(line(docs, "Asked it to speak less")).toHaveTextContent("1");
    expect(line(docs, "Asked it to speak more")).toHaveTextContent("0");
  });

  it("lists the days newest first, with the main lines, and 'no data' / 'not recorded' where it is so", async () => {
    stub();
    renderAt(PAGE);
    const table = await screen.findByRole("table", { name: "Day by day" });
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows.map((row) => within(row).getAllByRole("cell")[0]!.textContent)).toEqual(["Thu 24 Dec", "Wed 23 Dec"]);
    expect(within(rows[0]!).getAllByRole("cell").map((c) => c.textContent)).toEqual(["Thu 24 Dec", "30", "96% · 27 of 28", "7% · 3 of 45", "4% · 2 of 50", "4.2 s", "not recorded"]);
    expect(within(rows[1]!).getAllByRole("cell")[2]).toHaveTextContent("no data");
    expect(within(table).getAllByRole("columnheader").map((h) => h.textContent)).toEqual(
      ["Day", "Asked", "Reply delivered", "No reply", "Lost", "Median reply time", "Backup model answered"],
    );
  });

  it("ends with what is not measured and what to read with care, in the API's own sentences", async () => {
    stub();
    renderAt(PAGE);
    const notMeasured = await group("Not measured");
    expect(notMeasured.getByText("Whether a reply solved the problem is not recorded.")).toBeInTheDocument();
    expect(notMeasured.getAllByRole("listitem")).toHaveLength(2);
    const care = await group("Read with care");
    expect(care.getByText("On a day the relay restarted, no reply is an upper bound.")).toBeInTheDocument();
  });

  it("marks a retired trip", async () => {
    stub({ view: view({ trip: { tripId: TRIP, slug: "alsace-2026", state: "archived", retired: true } }) });
    renderAt(PAGE);
    expect(await screen.findByText("Retired")).toBeInTheDocument();
  });

  it("says 'No messages to the assistant were recorded in this period.' and shows no card or table when nothing was recorded", async () => {
    stub({ view: view({ recorded: false, days: [] }) });
    renderAt(PAGE);
    expect(await screen.findByText("No messages to the assistant were recorded in this period.")).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Did people get a reply" })).not.toBeInTheDocument();
  });

  it("says so in a sentence when this trip has nothing in the range", async () => {
    stub({ view: view({ days: [] }) });
    renderAt(PAGE);
    expect(await screen.findByText("Nothing was recorded for this trip in this period.")).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("still shows the backup-model line from the ledger when no assistant event was recorded", async () => {
    stub({ view: view({ recorded: false, days: [] }) });
    renderAt(PAGE);
    expect(await screen.findByText(/Backup model answered, from the usage ledger: \d/)).toBeInTheDocument();
  });

  it("says 'No such trip.' for a 404", async () => {
    stub({ handler: (call) => (call.url.startsWith("/v1/owner/helpfulness/trips/") ? json({ error: "TRIP_NOT_FOUND" }, 404) : undefined) });
    renderAt(PAGE);
    expect(await screen.findByText("No such trip.")).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it.each([
    ["range_too_long", "Choose at most 31 days."],
    ["bad_time_zone", "That time zone is not known."],
  ])("says %s in a sentence next to the control", async (word, sentence) => {
    stub({ handler: (call) => (call.url.startsWith("/v1/owner/helpfulness/trips/") ? json({ error: word }, 400) : undefined) });
    renderAt(PAGE);
    expect(await screen.findByText(sentence)).toBeInTheDocument();
    expect(screen.getByLabelText("From")).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("reads again with a new range when Show is pressed, and the way back keeps it", async () => {
    const calls = stub();
    renderAt(PAGE);
    await screen.findByRole("table", { name: "Day by day" });
    fireEvent.change(screen.getByLabelText("Until"), { target: { value: "2026-12-20" } });
    fireEvent.click(screen.getByRole("button", { name: "Show" }));
    await waitFor(() => expect(calls.filter((c) => c.url.startsWith("/v1/owner/helpfulness/trips/"))).toHaveLength(2));
    expect(paramsOf(calls.filter((c) => c.url.startsWith("/v1/owner/helpfulness/trips/"))[1]!.url).until).toBe("2026-12-20");
    const back = (await screen.findByRole("link", { name: "All trips" })).getAttribute("href")!;
    expect(paramsOf(back)).toEqual({ from: "2026-12-18", until: "2026-12-20", tz: "Europe/Paris" });
  });

  it("only reads: no request but GET, and no button but Show", async () => {
    const calls = stub();
    renderAt(PAGE);
    await screen.findByRole("table", { name: "Day by day" });
    expect(calls.filter((c) => c.method !== "GET")).toEqual([]);
    expect(within(screen.getByRole("main")).getAllByRole("button").map((b) => b.textContent)).toEqual(["Show"]);
  });

  it("is linked to from the trip's own owner page", async () => {
    stub();
    renderAt(`/owner/trips/${TRIP}`);
    const link = await screen.findByRole("link", { name: "Helpfulness scorecard for this trip" });
    expect(link).toHaveAttribute("href", `/owner/helpfulness/trips/${TRIP}`);
  });
});
