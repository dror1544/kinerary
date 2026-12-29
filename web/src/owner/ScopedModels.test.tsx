import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import OwnerApp from "./OwnerApp";

/** F3 part B (docs/specs/sprint-10/x-owner-f3-scoped-bindings.md, "Pages"): the Models section of the account and trip pages, the usage, the Models page's list. */

type Call = { method: string; url: string; body: Record<string, unknown> | null; headers: Headers };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const SESSION = { owner: { id: "ownr_1", username: "dror" }, via: "session" };
const USER = "user_aaaaaaaa";
const TRIP = "trip_aaaaaaaa";
const SONNET = { runner: "claude", model: "claude-sonnet-5-5" };
const LUNA = { runner: "codex", model: "gpt-6-luna" };
const HAIKU = { runner: "openrouter", model: "anthropic/claude-haiku-5.5" };

const RUNNERS = [
  { id: "claude", label: "Claude (CLI)", suggestions: ["claude-sonnet-5-5", "claude-haiku-5-5"] },
  { id: "codex", label: "Codex (CLI)", suggestions: ["gpt-6-luna"] },
  { id: "openrouter", label: "OpenRouter", suggestions: ["anthropic/claude-haiku-5.5"] },
  { id: "hermes", label: "Hermes profile", suggestions: [] },
];
const fn = (task: string, over: Record<string, unknown> = {}) => ({
  task, label: `Label of ${task}`, group: "relay", description: `What ${task} does.`, editable: true,
  allowedRunners: ["claude", "codex", "openrouter"], maxChain: 4, own: null, chain: [HAIKU], source: "global", changedAt: null, ...over,
});
const view = (scope: "trip" | "account", functions: unknown[], over: Record<string, unknown> = {}) => ({
  scope, id: scope === "trip" ? TRIP : USER, label: scope === "trip" ? "alsace-2026" : "Dana", limit: 200,
  runners: RUNNERS, recommended: [SONNET, LUNA, HAIKU], functions, ...over,
});
const FUNCTIONS = [
  fn("interpret", { own: [LUNA], chain: [LUNA], source: "account", changedAt: "2026-12-22T09:00:00Z" }),
  fn("extract_intake", { chain: [HAIKU], source: "global" }),
  fn("extract_itinerary", { chain: [SONNET], source: "environment", note: "Used by the relay only. The interview service ignores saved chains." }),
  fn("read_image", { chain: null, source: "none" }),
  fn("group_judge", { editable: false, reason: "The group judge decides on a message in a group chat and does not know who sent it, so a person's chain cannot reach it.", allowedRunners: [], chain: [HAIKU], source: "global" }),
  fn("plan_review", { group: "control_plane", editable: false, reason: "Plan review is set in the deployment's environment.", allowedRunners: [], chain: [SONNET], source: "environment" }),
];

const measures = (calls: number, over: Record<string, unknown> = {}) => ({
  calls, okCalls: calls, fallbackCalls: 0, inputTokens: calls * 100, outputTokens: calls * 10, totalTokens: calls * 110, noTokenCalls: 0, costUsd: "1.5", costSource: "reported", unpricedCalls: 0, ...over,
});
const usage = (by: string, rows: Array<[string | null, string | null, number]>) => ({
  by, range: { from: "2026-11-24", to: "2026-12-23" }, filters: { trip: null, user: null, service: null },
  totals: measures(rows.reduce((n, r) => n + r[2], 0)), rows: rows.map(([key, label, calls]) => ({ key, label, ...measures(calls) })), truncated: false, unpricedModels: [], firstRecordedAt: "2026-12-01T00:00:00Z",
});

interface Options { account?: unknown; scoped?: Record<string, Response | unknown>; list?: unknown; usage?: (by: string, query: URLSearchParams) => unknown; handler?: (call: Call) => Response | undefined }
function stub(options: Options = {}) {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: Call = { method: init?.method ?? "GET", url: String(input), body: init?.body ? JSON.parse(String(init.body)) : null, headers: new Headers(init?.headers) };
    calls.push(call);
    if (call.url === "/v1/owner/session") return json(SESSION);
    const early = options.handler?.(call);
    if (early) return early;
    if (call.method === "GET" && call.url === `/v1/owner/accounts/${USER}`) return json(options.account ?? { id: USER, displayName: "Dana", createdAt: "2026-10-01T00:00:00Z", tripCount: 1, activeTripCount: 1, lastActivityAt: null, trips: [{ id: TRIP, slug: "alsace-2026", state: "active", active: true, role: "member", lastActivityAt: null }] });
    if (call.method === "GET" && call.url === "/v1/owner/trips?limit=500") return json({ trips: [{ id: TRIP, slug: "alsace-2026", state: "active", active: true, owner: { id: USER, displayName: "Dana" }, memberCount: 3, lastActivityAt: null, channels: ["telegram"] }] });
    if (call.method === "GET" && call.url.startsWith("/v1/owner/usage?")) {
      const query = new URLSearchParams(call.url.split("?")[1]);
      return json(options.usage ? options.usage(query.get("by")!, query) : usage(query.get("by")!, []));
    }
    if (call.method === "GET" && call.url === "/v1/owner/models/bindings") return json(options.list ?? { limit: 200, bindings: [] });
    if (call.method === "GET" && call.url.startsWith("/v1/owner/models/bindings/")) {
      const answer = options.scoped?.[call.url];
      if (answer instanceof Response) return answer;
      return answer ? json(answer) : json({ error: "TRIP_NOT_FOUND" }, 404);
    }
    if (call.url.startsWith("/v1/owner/models/")) return json({}, 404);
    return json({}, 404);
  }));
  return calls;
}
function renderAt(path: string) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={queryClient}><MemoryRouter initialEntries={[path]}><Routes><Route path="/owner/*" element={<OwnerApp />} /></Routes></MemoryRouter></QueryClientProvider>);
}
const rowOf = async (name: string) => within(await screen.findByRole("region", { name }));
const writes = (calls: Call[]) => calls.filter((c) => c.method !== "GET");
const ACCOUNT_URL = `/v1/owner/models/bindings/account/${USER}`;
const TRIP_URL = `/v1/owner/models/bindings/trip/${TRIP}`;

describe("the account page: Models and Usage", () => {
  beforeEach(() => { vi.unstubAllGlobals(); document.cookie = "kit_owner_csrf=csrf-value; Path=/"; });

  it("shows, per functionality, the chain in force and where it comes from: account, global, environment, or nothing", async () => {
    stub({ scoped: { [ACCOUNT_URL]: view("account", FUNCTIONS) } });
    renderAt(`/owner/accounts/${USER}`);
    expect(await screen.findByRole("heading", { name: "Models" })).toBeInTheDocument();
    const interpret = await rowOf("Label of interpret");
    expect(interpret.getByText("This person's own")).toBeInTheDocument();
    expect(interpret.getByText(/Codex \(CLI\) · gpt-6-luna/)).toBeInTheDocument();
    expect(interpret.getByText(/This person's own chain/)).toBeInTheDocument();
    const global = await rowOf("Label of extract_intake");
    expect(global.getByText("From the Models page")).toBeInTheDocument();
    expect(global.getByText(/from the chain saved on the Models page/)).toBeInTheDocument();
    expect((await rowOf("Label of extract_itinerary")).getByText("Environment default")).toBeInTheDocument();
    expect((await rowOf("Label of extract_itinerary")).getByText(/interview service ignores saved chains/)).toBeInTheDocument();
    const none = await rowOf("Label of read_image");
    expect(none.getByText("Not set")).toBeInTheDocument();
    expect(none.getByText(/No chain is set for this/)).toBeInTheDocument();
  });

  it("a functionality the account cannot have a chain for shows why, and offers no Edit", async () => {
    stub({ scoped: { [ACCOUNT_URL]: view("account", FUNCTIONS) } });
    renderAt(`/owner/accounts/${USER}`);
    const judge = await rowOf("Label of group_judge");
    expect(judge.getByText(/does not know who sent it/)).toBeInTheDocument();
    expect(judge.queryByRole("button", { name: "Edit" })).not.toBeInTheDocument();
    expect((await rowOf("Label of plan_review")).getByText(/set in the deployment's environment/)).toBeInTheDocument();
    expect((await rowOf("Label of interpret")).getByRole("button", { name: "Edit" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Not set per person" })).toBeInTheDocument();
  });

  it("lists the account's trips that have a chain of their own, each linking to its page", async () => {
    stub({ scoped: { [ACCOUNT_URL]: view("account", FUNCTIONS, { trips: [{ tripId: TRIP, label: "alsace-2026", task: "interpret", taskLabel: "Interview: understand an answer", chain: [HAIKU] }] }) } });
    renderAt(`/owner/accounts/${USER}`);
    expect(await screen.findByRole("heading", { name: "Trips with a chain of their own" })).toBeInTheDocument();
    // The trips table at the top links the trip too.
    const links = screen.getAllByRole("link", { name: "alsace-2026" });
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) expect(link).toHaveAttribute("href", `/owner/trips/${TRIP}`);
  });

  it("says the usage is what is attributed to this person, that most calls record none, and shows calls, tokens and cost by functionality and by trip", async () => {
    const calls = stub({
      scoped: { [ACCOUNT_URL]: view("account", FUNCTIONS) },
      usage: (by) => (by === "service" ? usage("service", [["relay.interpret", "relay.interpret", 12], ["relay.vision", null, 3]]) : usage("trip", [[TRIP, "alsace-2026", 15]])),
    });
    renderAt(`/owner/accounts/${USER}`);
    expect(await screen.findByRole("heading", { name: "Usage attributed to this person" })).toBeInTheDocument();
    expect(screen.getByText(/Most calls record no person/)).toBeInTheDocument();
    const byFunction = within(await screen.findByRole("table", { name: "Usage by functionality" }));
    expect(byFunction.getByText("relay.interpret")).toBeInTheDocument();
    expect(byFunction.getByText("1,200")).toBeInTheDocument();           // 12 calls × 100 tokens in
    const byTrip = within(await screen.findByRole("table", { name: "Usage by trip" }));
    expect(byTrip.getByText("alsace-2026")).toBeInTheDocument();
    expect(await screen.findByLabelText("Totals")).toHaveTextContent(/Calls\s*15/);
    const reads = calls.filter((c) => c.url.startsWith("/v1/owner/usage?")).map((c) => new URLSearchParams(c.url.split("?")[1]));
    expect(reads.map((q) => q.get("by")).sort()).toEqual(["service", "trip"]);
    for (const q of reads) { expect(q.get("user")).toBe(USER); expect(q.get("trip")).toBeNull(); }
  });

  it("Edit opens the chain editor on the chain in force; Save sends the chain to the account's route with the CSRF header and shows the saved source", async () => {
    // The server's answer changes with the save, as the real one does: the refetch after it must show the same row.
    const scoped: Record<string, unknown> = { [ACCOUNT_URL]: view("account", FUNCTIONS) };
    const calls = stub({
      scoped,
      handler: (call) => {
        if (call.method !== "PUT") return undefined;
        const saved = fn("extract_intake", { own: [SONNET, HAIKU], chain: [SONNET, HAIKU], source: "account", changedAt: "2026-12-23T09:00:00Z" });
        scoped[ACCOUNT_URL] = view("account", FUNCTIONS.map((f) => (f.task === "extract_intake" ? saved : f)));
        return json({ function: saved });
      },
    });
    renderAt(`/owner/accounts/${USER}`);
    const row = await rowOf("Label of extract_intake");
    fireEvent.click(row.getByRole("button", { name: "Edit" }));
    expect(row.getByLabelText("Model for entry 1")).toHaveValue("anthropic/claude-haiku-5.5");
    expect(row.getByRole("button", { name: "Save" })).toBeDisabled();
    fireEvent.change(row.getByLabelText("Runner for entry 1"), { target: { value: "claude" } });
    fireEvent.change(row.getByLabelText("Model for entry 1"), { target: { value: " claude-sonnet-5-5 " } });
    fireEvent.click(row.getByRole("button", { name: "+ Add fallback" }));
    expect(row.getByLabelText("Model for entry 2")).toBeInTheDocument();
    fireEvent.change(row.getByLabelText("Runner for entry 2"), { target: { value: "openrouter" } });
    fireEvent.change(row.getByLabelText("Model for entry 2"), { target: { value: "anthropic/claude-haiku-5.5" } });
    expect(row.getByText("Unsaved")).toBeInTheDocument();
    fireEvent.click(row.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    const put = writes(calls)[0]!;
    expect([put.method, put.url]).toEqual(["PUT", `/v1/owner/models/bindings/account/${USER}/extract_intake`]);
    expect(put.body).toEqual({ chain: [SONNET, HAIKU] });
    expect(put.headers.get("x-csrf-token")).toBe("csrf-value");
    expect(await row.findByText(/Saved\. The relay uses it for this person within 30 seconds, when every model in it can be reached/)).toBeInTheDocument();
    expect(row.getByText("This person's own")).toBeInTheDocument();
    expect(row.queryByLabelText("Model for entry 1")).not.toBeInTheDocument();
  });

  it("Save is disabled while the same runner and model appear twice, and says why; the group-judge limit and blank entries hold too", async () => {
    stub({ scoped: { [ACCOUNT_URL]: view("account", FUNCTIONS) } });
    renderAt(`/owner/accounts/${USER}`);
    const row = await rowOf("Label of interpret");
    fireEvent.click(row.getByRole("button", { name: "Edit" }));
    fireEvent.click(row.getByRole("button", { name: "+ Add fallback" }));
    fireEvent.change(row.getByLabelText("Model for entry 1"), { target: { value: "claude-haiku-5-5" } });
    fireEvent.change(row.getByLabelText("Runner for entry 1"), { target: { value: "claude" } });
    fireEvent.change(row.getByLabelText("Runner for entry 2"), { target: { value: "claude" } });
    fireEvent.change(row.getByLabelText("Model for entry 2"), { target: { value: "claude-haiku-5-5" } });
    expect(row.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(row.getByText(/appear twice/)).toBeInTheDocument();
    fireEvent.change(row.getByLabelText("Model for entry 2"), { target: { value: "" } });
    expect(row.getByRole("button", { name: "Save" })).toBeDisabled();
    fireEvent.change(row.getByLabelText("Model for entry 2"), { target: { value: "claude-sonnet-5-5" } });
    expect(row.getByRole("button", { name: "Save" })).toBeEnabled();
    fireEvent.click(row.getByRole("button", { name: "Cancel" }));
    expect(row.queryByLabelText("Model for entry 1")).not.toBeInTheDocument();
  });

  it("a refused save shows its reason in plain words and keeps the editor open; the limit is explained", async () => {
    stub({
      scoped: { [ACCOUNT_URL]: view("account", FUNCTIONS) },
      handler: (call) => call.method === "PUT" ? json({ error: "too_many_bindings" }, 409) : undefined,
    });
    renderAt(`/owner/accounts/${USER}`);
    const row = await rowOf("Label of extract_intake");
    fireEvent.click(row.getByRole("button", { name: "Edit" }));
    fireEvent.change(row.getByLabelText("Model for entry 1"), { target: { value: "vendor/other" } });
    fireEvent.click(row.getByRole("button", { name: "Save" }));
    expect(await row.findByRole("alert")).toHaveTextContent(/as many trip and account chains as the limit allows/);
    expect(row.getByLabelText("Model for entry 1")).toHaveValue("vendor/other");
  });

  it("Remove is offered only where the account has its own chain, sends DELETE, and says what it goes back to", async () => {
    const calls = stub({
      scoped: { [ACCOUNT_URL]: view("account", FUNCTIONS) },
      handler: (call) => call.method === "DELETE" ? new Response(null, { status: 204 }) : undefined,
    });
    renderAt(`/owner/accounts/${USER}`);
    expect((await rowOf("Label of extract_intake")).queryByRole("button", { name: "Remove" })).not.toBeInTheDocument();
    const row = await rowOf("Label of interpret");
    fireEvent.click(row.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect([writes(calls)[0]!.method, writes(calls)[0]!.url]).toEqual(["DELETE", `/v1/owner/models/bindings/account/${USER}/interpret`]);
    expect(writes(calls)[0]!.headers.get("x-csrf-token")).toBe("csrf-value");
    expect(await row.findByText(/Removed\. Calls for this person go back to the next chain down/)).toBeInTheDocument();
  });
});

describe("the trip page", () => {
  beforeEach(() => { vi.unstubAllGlobals(); document.cookie = "kit_owner_csrf=csrf-value; Path=/"; });

  it("is linked from the Trips list, and names the trip and its state", async () => {
    stub({ scoped: { [TRIP_URL]: view("trip", FUNCTIONS, { state: "active", retired: false }) } });
    renderAt("/owner/trips");
    const link = await screen.findByRole("link", { name: "alsace-2026" });
    expect(link).toHaveAttribute("href", `/owner/trips/${TRIP}`);
    fireEvent.click(link);
    expect(await screen.findByRole("heading", { name: "alsace-2026" })).toBeInTheDocument();
    expect(await screen.findByText(/State: Active/)).toBeInTheDocument();
  });

  it("shows the Models section with the trip's own sources, and Usage by functionality for this trip", async () => {
    const calls = stub({
      scoped: { [TRIP_URL]: view("trip", [fn("interpret", { own: [SONNET], chain: [SONNET], source: "trip" }), fn("extract_intake")], { state: "active", retired: false }) },
      usage: () => usage("service", [["relay.interpret", "relay.interpret", 4]]),
    });
    renderAt(`/owner/trips/${TRIP}`);
    const interpret = await rowOf("Label of interpret");
    expect(interpret.getByText("This trip's own")).toBeInTheDocument();
    // The list is long, so it is closed until asked for; its summary says whether anything here differs from the shared chains.
    const fold = screen.getByText("2 functionalities, 1 with this trip's own chain").closest("details")!;
    expect(fold.open).toBe(false);
    expect(fold).toContainElement(screen.getByRole("heading", { name: "Label of extract_intake" }));
    expect((await rowOf("Label of extract_intake")).getByText("From the Models page")).toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: "Usage for this trip" })).toBeInTheDocument();
    expect(within(await screen.findByRole("table", { name: "Usage by functionality" })).getByText("relay.interpret")).toBeInTheDocument();
    const read = calls.filter((c) => c.url.startsWith("/v1/owner/usage?")).map((c) => new URLSearchParams(c.url.split("?")[1]));
    expect(read).toHaveLength(1);
    expect([read[0]!.get("by"), read[0]!.get("trip"), read[0]!.get("user")]).toEqual(["service", TRIP, null]);
  });

  it("saves a trip's chain at the trip route", async () => {
    const calls = stub({
      scoped: { [TRIP_URL]: view("trip", [fn("group_judge", { allowedRunners: ["claude", "openrouter"], maxChain: 2 })], { state: "active", retired: false }) },
      handler: (call) => call.method === "PUT" ? json({ function: fn("group_judge", { own: [SONNET], chain: [SONNET], source: "trip" }) }) : undefined,
    });
    renderAt(`/owner/trips/${TRIP}`);
    const row = await rowOf("Label of group_judge");
    fireEvent.click(row.getByRole("button", { name: "Edit" }));
    fireEvent.click(row.getByRole("button", { name: "+ Add fallback" }));
    expect(row.queryByRole("button", { name: "+ Add fallback" }), "the group judge has room for two entries").not.toBeInTheDocument();
    fireEvent.click(row.getByRole("button", { name: "Remove entry 2" }));
    fireEvent.change(row.getByLabelText("Runner for entry 1"), { target: { value: "claude" } });
    fireEvent.change(row.getByLabelText("Model for entry 1"), { target: { value: "claude-sonnet-5-5" } });
    fireEvent.click(row.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect([writes(calls)[0]!.url, writes(calls)[0]!.body]).toEqual([`/v1/owner/models/bindings/trip/${TRIP}/group_judge`, { chain: [SONNET] }]);
    expect(await row.findByText(/Saved\. The relay uses it for this trip/)).toBeInTheDocument();
  });

  it("a retired trip says so and offers Remove for what it still holds, and no Edit", async () => {
    stub({ scoped: { [TRIP_URL]: view("trip", [fn("interpret", { editable: false, reason: "This trip was retired, so it can no longer be given a chain.", own: [SONNET], chain: [SONNET], source: "trip" })], { state: "sealed", retired: true }) } });
    renderAt(`/owner/trips/${TRIP}`);
    expect(await screen.findByText(/This trip was retired\. Chains it still has can be removed/)).toBeInTheDocument();
    const row = await rowOf("Label of interpret");
    expect(row.getByRole("button", { name: "Remove" })).toBeInTheDocument();
    expect(row.queryByRole("button", { name: "Edit" })).not.toBeInTheDocument();
  });

  it("an unknown trip is a plain 'No such trip'", async () => {
    stub();
    renderAt("/owner/trips/trip_zzzzzzzz");
    expect(await screen.findByText("No such trip.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Back to trips" })).toBeInTheDocument();
  });
});

describe("the Models page: Per trip and per account", () => {
  beforeEach(() => { vi.unstubAllGlobals(); document.cookie = "kit_owner_csrf=csrf-value; Path=/"; });

  it("lists every scoped chain with its label, functionality and chain, each linking to its page", async () => {
    stub({
      list: {
        limit: 200,
        bindings: [
          { scope: "trip", id: TRIP, label: "alsace-2026", task: "interpret", taskLabel: "Interview: understand an answer", chain: [SONNET, HAIKU], changedAt: "2026-12-22T09:00:00Z", live: true },
          { scope: "account", id: USER, label: "Dana", task: "read_image", taskLabel: "Photos and scans", chain: [SONNET], changedAt: "2026-12-22T10:00:00Z", live: true },
          { scope: "account", id: "user_gone0000", label: "Old", task: "interpret", taskLabel: "Interview: understand an answer", chain: [LUNA], changedAt: "2026-12-20T10:00:00Z", live: false },
        ],
      },
    });
    renderAt("/owner/models");
    expect(await screen.findByRole("heading", { name: "Per trip and per account" })).toBeInTheDocument();
    expect(await screen.findByRole("link", { name: "Trip: alsace-2026" })).toHaveAttribute("href", `/owner/trips/${TRIP}`);
    expect(screen.getByRole("link", { name: "Person: Dana" })).toHaveAttribute("href", `/owner/accounts/${USER}`);
    expect(screen.getByText("claude · claude-sonnet-5-5 → openrouter · anthropic/claude-haiku-5.5")).toBeInTheDocument();
    expect(screen.getByText("Photos and scans")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Person: Old" }), "an account that is gone has no page to open").not.toBeInTheDocument();
    expect(screen.getByText(/Person: Old/)).toBeInTheDocument();
    expect(screen.getByText(/3 of 200 used/)).toBeInTheDocument();
  });

  it("a chain for a trip or an account that is gone can be removed from the list, since it still counts toward the limit", async () => {
    const calls = stub({
      list: { limit: 200, bindings: [
        { scope: "account", id: "user_gone0000", label: "(deleted account)", task: "interpret", taskLabel: "Interview: understand an answer", chain: [LUNA], changedAt: "2026-12-20T10:00:00Z", live: false },
        { scope: "account", id: USER, label: "Dana", task: "read_image", taskLabel: "Photos and scans", chain: [SONNET], changedAt: "2026-12-22T10:00:00Z", live: true },
      ] },
      handler: (call) => call.method === "DELETE" ? new Response(null, { status: 204 }) : undefined,
    });
    renderAt("/owner/models");
    const gone = within((await screen.findByText(/Person: \(deleted account\)/)).closest("tr")!);
    expect(gone.getByText(/no longer active/)).toBeInTheDocument();
    expect(within(screen.getByRole("link", { name: "Person: Dana" }).closest("tr")!).queryByRole("button", { name: "Remove" })).not.toBeInTheDocument();
    fireEvent.click(gone.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect([writes(calls)[0]!.method, writes(calls)[0]!.url]).toEqual(["DELETE", "/v1/owner/models/bindings/account/user_gone0000/interpret"]);
  });

  it("says plainly when none is saved", async () => {
    stub();
    renderAt("/owner/models");
    expect(await screen.findByText(/No trip or account has a chain of its own/)).toBeInTheDocument();
    expect(screen.getByText(/0 of 200 used/)).toBeInTheDocument();
  });

  it("an error reading the list is said, not an empty list", async () => {
    stub({ handler: (call) => call.method === "GET" && call.url === "/v1/owner/models/bindings" ? json({ error: "X" }, 500) : undefined });
    renderAt("/owner/models");
    expect(await screen.findByText(/Could not load the per-trip and per-account chains/)).toBeInTheDocument();
    expect(screen.queryByText(/No trip or account has a chain/)).not.toBeInTheDocument();
  });
});
