import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import OwnerApp from "./OwnerApp";

/** F4 (docs/specs/sprint-10/x-owner-f4-strategy-profiles.md, "Pages"): "Profile and limits" on the account page and "Limits" on the trip page. */

type Call = { method: string; url: string; body: Record<string, unknown> | null; headers: Headers };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const SESSION = { owner: { id: "ownr_1", username: "dror" }, via: "session" };
const USER = "user_aaaaaaaa";
const TRIP = "trip_aaaaaaaa";
const PAID = "prof_" + "a".repeat(24);
const FREE = "prof_" + "b".repeat(24);
const HAIKU = { runner: "openrouter", model: "anthropic/claude-haiku-5.5" };
const SONNET = { runner: "claude", model: "claude-sonnet-5-5" };

const RUNNERS = [
  { id: "claude", label: "Claude (CLI)", suggestions: ["claude-sonnet-5-5", "claude-haiku-5-5"] },
  { id: "codex", label: "Codex (CLI)", suggestions: ["gpt-6-luna"] },
  { id: "openrouter", label: "OpenRouter", suggestions: ["anthropic/claude-haiku-5.5"] },
];
const CATALOGUE = {
  caps: { maxProfiles: 20, maxLimits: 40 },
  services: ["all", "relay.interpret", "relay.extract", "relay.vision", "relay.judge", "companion"], subjects: ["user", "trip"], units: ["tokens", "cost"], periods: ["day", "month"],
  maxUnpricedUsdPerMillion: 10000,
  functions: [
    { task: "interpret", label: "Interview: understand an answer", description: "Reads each reply.", service: "relay.interpret", allowedRunners: ["claude", "codex", "openrouter"], maxChain: 4 },
    { task: "read_image", label: "Photos and scans", description: "Reads a photo.", service: "relay.vision", allowedRunners: ["claude", "openrouter"], maxChain: 4 },
    { task: "group_judge", label: "Group chat: is this for the assistant", description: "Decides.", service: "relay.judge", allowedRunners: ["claude", "codex", "openrouter"], maxChain: 2 },
  ],
  runners: RUNNERS, recommended: [SONNET, HAIKU],
};
const lim = (over: Record<string, unknown> = {}) => ({ service: "all", subject: "user", unit: "tokens", period: "day", amount: 1000, atLimit: "stop", ...over });
const inForce = (over: Record<string, unknown> = {}) => ({ ...lim(), source: "profile", profileId: PAID, ceilingUsdPerMillion: null, used: 0, estimated: false, leftOutCalls: 0, ...over });
const ON = { state: "on" };
const accountView = (over: Record<string, unknown> = {}) => ({
  id: USER, label: "Dana", now: "2026-12-23T08:00:00.000Z", periodStart: { day: "2026-12-23T00:00:00.000Z", month: "2026-12-01T00:00:00.000Z" }, enforcement: ON, ...CATALOGUE,
  profile: { id: PAID, name: "Paid", isDefault: false }, profileSource: "assigned", assignedProfileId: PAID,
  profileChoices: [{ id: FREE, name: "Free", isDefault: true }, { id: PAID, name: "Paid", isDefault: false }],
  chains: [{ task: "interpret", label: "Interview: understand an answer", chain: [SONNET, HAIKU] }, { task: "read_image", label: "Photos and scans", chain: null }],
  limits: [
    inForce({ amount: 500, source: "account", used: 650 }),
    inForce({ service: "relay.extract", unit: "cost", amount: 2, atLimit: "switch", switchChain: [HAIKU], used: 0.025, estimated: true, leftOutCalls: 3 }),
  ],
  usageReadable: true,
  own: [lim({ amount: 500 }), lim({ service: "relay.interpret", period: "month", amount: null })],
  trips: [{ id: TRIP, label: "alsace-2026", state: "active", limits: [{ ...lim({ service: "companion", subject: "trip", unit: "cost", amount: 1.5 }), source: "profile" }] }],
  events: [{
    id: "lev_1", periodStart: "2026-12-23", subject: "user", service: "all", unit: "tokens", period: "day", action: "stop", amount: 500, used: 650, estimated: false, callsRefused: 4,
    userId: USER, userLabel: "Dana", tripId: TRIP, tripLabel: "alsace-2026", profileId: PAID, profileName: "Paid", firstAt: "2026-12-23T07:00:00Z", lastAt: "2026-12-23T07:30:00Z", toldAt: "2026-12-23T07:00:05Z",
  }],
  ...over,
});
const tripView = (over: Record<string, unknown> = {}) => ({
  id: TRIP, label: "alsace-2026", state: "active", retired: false, now: "2026-12-23T08:00:00.000Z", periodStart: { day: "x", month: "y" }, enforcement: ON, services: CATALOGUE.services,
  owner: { id: USER, label: "Dana" }, profile: { id: PAID, name: "Paid", isDefault: false }, profileSource: "assigned",
  limits: [inForce({ service: "companion", subject: "trip", unit: "cost", amount: 1.5, used: 1.2 })], usageReadable: true, events: [], ...over,
});

interface Options { account?: unknown; trip?: unknown; handler?: (call: Call) => Response | undefined }
function stub(options: Options = {}) {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: Call = { method: init?.method ?? "GET", url: String(input), body: init?.body ? JSON.parse(String(init.body)) : null, headers: new Headers(init?.headers) };
    calls.push(call);
    if (call.url === "/v1/owner/session") return json(SESSION);
    const early = options.handler?.(call);
    if (early) return early;
    if (call.method === "GET" && call.url === `/v1/owner/strategy/accounts/${USER}`) return json(options.account ?? accountView());
    if (call.method === "GET" && call.url === `/v1/owner/strategy/trips/${TRIP}`) return json(options.trip ?? tripView());
    if (call.method === "GET" && call.url.startsWith("/v1/owner/models/bindings/")) {
      const scope = call.url.includes("/trip/") ? "trip" : "account";
      return json({ scope, id: scope === "trip" ? TRIP : USER, label: scope === "trip" ? "alsace-2026" : "Dana", state: "active", retired: false, limit: 200, runners: RUNNERS, recommended: [], functions: [] });
    }
    if (call.method === "GET" && call.url === `/v1/owner/accounts/${USER}`) return json({ id: USER, displayName: "Dana", createdAt: "2026-10-01T00:00:00Z", tripCount: 1, activeTripCount: 1, lastActivityAt: null, trips: [{ id: TRIP, slug: "alsace-2026", state: "active", active: true, role: "owner", lastActivityAt: null }] });
    if (call.method === "GET" && call.url.startsWith("/v1/owner/usage?")) {
      const by = new URLSearchParams(call.url.split("?")[1]).get("by")!;
      return json({ by, range: { from: "a", to: "b" }, filters: {}, totals: { calls: 0, okCalls: 0, fallbackCalls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, noTokenCalls: 0, costUsd: null, unpricedCalls: 0 }, rows: [], truncated: false, unpricedModels: [], firstRecordedAt: null });
    }
    return json({ error: "NOT_FOUND" }, 404);
  }));
  return calls;
}
function renderAt(path: string) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={queryClient}><MemoryRouter initialEntries={[path]}><Routes><Route path="/owner/*" element={<OwnerApp />} /></Routes></MemoryRouter></QueryClientProvider>);
}
const section = async () => within(await screen.findByRole("region", { name: "Profile and limits" }));
const writes = (calls: Call[]) => calls.filter((c) => c.method !== "GET");

describe("the account page: Profile and limits", () => {
  beforeEach(() => { vi.unstubAllGlobals(); document.cookie = "kit_owner_csrf=csrf-value; Path=/"; });

  it("shows the profile and where it comes from, and each limit with its source: the person's own over the profile's", async () => {
    stub();
    renderAt(`/owner/accounts/${USER}`);
    const s = await section();
    expect(await s.findByText("Assigned")).toBeInTheDocument();
    expect(s.getByText("Paid", { selector: "strong" })).toBeInTheDocument();
    expect(s.getByText("Interview: understand an answer: Claude (CLI) · claude-sonnet-5-5 → OpenRouter · anthropic/claude-haiku-5.5")).toBeInTheDocument();
    expect(s.getByText("This person's own")).toBeInTheDocument();
    expect(s.getByText("From the profile Paid")).toBeInTheDocument();
    // The own limit is the one in force: 500, not what a profile would say.
    const everything = s.getByRole("heading", { name: "Everything" }).closest("li")!;
    expect(within(everything).getByText(/Up to 500 tokens a day for this person\./)).toBeInTheDocument();
    expect(within(everything).getByText(/calls stop/)).toBeInTheDocument();
    // Use against it: a bar, the figures, and what they leave out.
    expect(within(everything).getByRole("progressbar", { name: /Use of Everything, each person: 500 tokens a day/ })).toBeInTheDocument();
    expect(within(everything).getByText("650 of 500 tokens used today (130%).")).toBeInTheDocument();
    expect(within(everything).getByText("Over the limit")).toBeInTheDocument();
    const extract = s.getByRole("heading", { name: "Documents and itineraries" }).closest("li")!;
    expect(within(extract).getByText(/partly estimated/)).toBeInTheDocument();
    expect(within(extract).getByText(/3 calls are not counted/)).toBeInTheDocument();
    expect(within(extract).getByText(/calls switch to OpenRouter · anthropic\/claude-haiku-5\.5\. Calls never stop on the cheaper chain\./)).toBeInTheDocument();
    expect(within(extract).queryByText(/ceiling/i)).not.toBeInTheDocument();
    expect(within(extract).getByText(/\$0\.03 of \$2\.00 used today \(1%, partly estimated\)/)).toBeInTheDocument();
    expect(within(extract).queryByText("Over the limit")).not.toBeInTheDocument();
    // The account's own stored limits: the amount it overrides, and the profile limit it switched off.
    expect(s.getByText("Switched off: Interview answers, each person, tokens a month.")).toBeInTheDocument();
    expect(s.getByText("A day and a month are counted in UTC.", { exact: false })).toBeInTheDocument();
  });

  it.each([
    ["assigned", "Assigned"], ["default", "Default"], ["none", "No profile"],
  ])("the profile's source %s reads %s", async (source, word) => {
    stub({ account: accountView({ profileSource: source, assignedProfileId: source === "assigned" ? PAID : null, profile: source === "none" ? null : { id: FREE, name: "Free", isDefault: true }, limits: [], own: [] }) });
    renderAt(`/owner/accounts/${USER}`);
    const s = await section();
    expect((await s.findAllByText(word)).length).toBeGreaterThan(0);
  });

  it("an account with no profile and no profile to choose says so once, in a neutral pill, and offers no empty select", async () => {
    stub({ account: accountView({ profileSource: "none", assignedProfileId: null, profile: null, profileChoices: [], limits: [], own: [], chains: [] }) });
    renderAt(`/owner/accounts/${USER}`);
    const s = await section();
    const pill = await s.findByText("No profile", { selector: ".pill" });
    expect(pill).toHaveClass("pill-neutral");
    expect(pill).not.toHaveClass("pill-off");
    expect(s.queryByText(/Profile: /)).not.toBeInTheDocument();
    expect(s.queryByText("none")).not.toBeInTheDocument();
    expect(s.queryByLabelText("Assign a profile")).not.toBeInTheDocument();
    expect(s.getByRole("link", { name: "Create one on the Profiles page." })).toHaveAttribute("href", "/owner/profiles");
  });

  it("the choices of the profile select start with a capital", async () => {
    stub();
    renderAt(`/owner/accounts/${USER}`);
    const s = await section();
    const select = await s.findByLabelText("Assign a profile");
    expect(within(select).getAllByRole("option").map((option) => option.textContent)).toEqual(["Default profile (Free)", "Free", "Paid"]);
  });

  it("the use bar turns warm from 80% of the limit and red with an Over the limit pill past it, and stays quiet below", async () => {
    stub({ account: accountView({ limits: [
      inForce({ service: "relay.interpret", amount: 1000, used: 790 }),
      inForce({ service: "relay.extract", amount: 1000, used: 800 }),
      inForce({ service: "relay.vision", amount: 1000, used: 1000 }),
      inForce({ service: "relay.judge", subject: "trip", amount: 1000, used: 1001 }),
    ] }) });
    renderAt(`/owner/accounts/${USER}`);
    const s = await section();
    const bar = async (name: string) => (await s.findByRole("heading", { name })).closest("li")!.querySelector(".use-bar")!;
    expect(await bar("Interview answers")).not.toHaveClass("use-bar-warn");
    expect(await bar("Documents and itineraries")).toHaveClass("use-bar-warn");
    expect(await bar("Images")).toHaveClass("use-bar-warn");
    expect(within((await bar("Images")) as HTMLElement).queryByText("Over the limit")).not.toBeInTheDocument();
    expect(await bar("Group judge")).toHaveClass("use-bar-over");
    expect(within((await bar("Group judge")) as HTMLElement).getByText("Over the limit")).toBeInTheDocument();
    // Still a real progress element with its values.
    const progress = within((await bar("Group judge")) as HTMLElement).getByRole("progressbar");
    expect([progress.getAttribute("value"), progress.getAttribute("max")]).toEqual(["1000", "1000"]);
  });

  it("an own limit that switches chain says so in the own-limits list, as the card in force does", async () => {
    const own = lim({ service: "relay.interpret", unit: "cost", period: "month", amount: 8, atLimit: "switch", switchChain: [HAIKU], stopAmount: 12 });
    stub({ account: accountView({ own: [own, lim({ service: "relay.extract", amount: 900 })], limits: [] }) });
    renderAt(`/owner/accounts/${USER}`);
    const s = await section();
    expect(await s.findByText("Interview answers: up to $8.00 a month for each person. At the limit, calls switch to OpenRouter · anthropic/claude-haiku-5.5. Calls stop at $12.00.")).toBeInTheDocument();
    expect(s.getByText("Documents and itineraries: up to 900 tokens a day for each person. At the limit, calls stop.")).toBeInTheDocument();
  });

  it.each([
    ["the switch is off on the relay", { state: "off", reason: "switch_off" }, /Limits are saved but not enforced: the switch is off on the relay\./],
    ["the relay has not reported", { state: "off", reason: "no_report" }, /Limits are saved but not enforced: the relay has not reported\./],
    ["the ledger is off", { state: "not_enforced", reason: "ledger_off" }, /not enforced: the usage ledger is off/],
    ["usage could not be read", { state: "not_enforced", reason: "usage_read_failed" }, /not enforced: usage could not be read/],
  ])("says at the top of the section when limits are not enforced: %s", async (_name, enforcement, text) => {
    stub({ account: accountView({ enforcement }), trip: tripView({ enforcement }) });
    renderAt(`/owner/accounts/${USER}`);
    const s = await section();
    expect(await s.findByText(text)).toBeInTheDocument();
  });

  it("says nothing about enforcement when limits are enforced", async () => {
    stub();
    renderAt(`/owner/accounts/${USER}`);
    const s = await section();
    await s.findByText("Assigned");
    expect(s.queryByText(/not enforced/)).not.toBeInTheDocument();
  });

  it("assigning a profile sends the profile's id; returning to the default sends null, both with the CSRF header", async () => {
    const calls = stub({ handler: (call) => (call.method === "PUT" ? json({ changed: true }) : undefined) });
    renderAt(`/owner/accounts/${USER}`);
    const s = await section();
    const select = await s.findByLabelText("Assign a profile");
    expect(select).toHaveValue(PAID);
    fireEvent.change(select, { target: { value: FREE } });
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect([writes(calls)[0]!.method, writes(calls)[0]!.url, writes(calls)[0]!.body]).toEqual(["PUT", `/v1/owner/strategy/accounts/${USER}/profile`, { profileId: FREE }]);
    expect(writes(calls)[0]!.headers.get("x-csrf-token")).toBe("csrf-value");
    expect(await s.findByText("Profile assigned.")).toBeInTheDocument();
    fireEvent.change(s.getByLabelText("Assign a profile"), { target: { value: "" } });
    await waitFor(() => expect(writes(calls)).toHaveLength(2));
    expect(writes(calls)[1]!.body).toEqual({ profileId: null });
  });

  it("a profile limit can be switched off for this person alone, after a confirmation: the account's own set gains an entry with no amount", async () => {
    const calls = stub({ handler: (call) => (call.method === "PUT" ? json({ changed: true, limits: [] }) : undefined) });
    renderAt(`/owner/accounts/${USER}`);
    const s = await section();
    fireEvent.click(await s.findByRole("button", { name: /^Switch off Documents and itineraries, each person: \$2\.00 a day for this person/ }));
    // The first click only asks: nothing is saved, and the question can be declined.
    expect(writes(calls)).toEqual([]);
    expect(s.getByText("Switch this limit off for this person? The profile's limit stays for everyone else.")).toBeInTheDocument();
    fireEvent.click(s.getByRole("button", { name: "Keep it" }));
    expect(writes(calls)).toEqual([]);
    expect(s.queryByText(/The profile's limit stays for everyone else/)).not.toBeInTheDocument();
    fireEvent.click(s.getByRole("button", { name: /^Switch off Documents and itineraries, each person: \$2\.00 a day for this person/ }));
    expect(writes(calls)).toEqual([]);
    fireEvent.click(s.getByRole("button", { name: /^Yes, switch off Documents and itineraries/ }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    await waitFor(() => expect(s.queryByText(/The profile's limit stays for everyone else/)).not.toBeInTheDocument());
    const put = writes(calls)[0]!;
    expect(put.url).toBe(`/v1/owner/strategy/accounts/${USER}/limits`);
    const sent = (put.body as { limits: Array<Record<string, unknown>> }).limits;
    expect(sent).toHaveLength(3);
    expect(sent[2]).toEqual({ service: "relay.extract", subject: "user", unit: "cost", period: "day", amount: null, atLimit: "stop" });
  });

  it("the editor for the person's own limits never offers what the server refuses: the companion and the group judge are counted per trip, and the companion only stops", async () => {
    stub({ account: accountView({ own: [] }) });
    renderAt(`/owner/accounts/${USER}`);
    const s = await section();
    fireEvent.click(await s.findByRole("button", { name: "Edit this person's limits" }));
    fireEvent.click(s.getByRole("button", { name: "+ Add a limit" }));
    const row = within(s.getByRole("group", { name: "Limit 1" }));
    expect(row.getByLabelText("Counts")).toHaveValue("user");
    fireEvent.change(row.getByLabelText("Service"), { target: { value: "companion" } });
    expect(row.getByLabelText("Counts")).toHaveValue("trip");
    expect((row.getByRole("option", { name: "Each person" }) as HTMLOptionElement).disabled).toBe(true);
    expect((row.getByRole("option", { name: "Switch to a cheaper chain" }) as HTMLOptionElement).disabled).toBe(true);
    expect(row.getByText(/can only be stopped/)).toBeInTheDocument();
    fireEvent.change(row.getByLabelText("Service"), { target: { value: "relay.judge" } });
    expect((row.getByRole("option", { name: "Each person" }) as HTMLOptionElement).disabled).toBe(true);
    expect(row.getByLabelText("Counts")).toHaveValue("trip");
    fireEvent.change(row.getByLabelText("Service"), { target: { value: "relay.vision" } });
    expect((row.getByRole("option", { name: "Each person" }) as HTMLOptionElement).disabled).toBe(false);
    expect(within(row.getByLabelText("Period")).getAllByRole("option").map((o) => o.textContent)).toEqual(["A day", "A month"]);
    expect(within(row.getByLabelText("Unit")).getAllByRole("option").map((o) => o.textContent)).toEqual(["Tokens", "US dollars"]);
  });

  it("an own limit is saved with its amount as a number and a switch limit with its chain; a switch with no stop amount says the cheaper chain has no ceiling", async () => {
    const calls = stub({ account: accountView({ own: [] }), handler: (call) => (call.method === "PUT" ? json({ changed: true, limits: [] }) : undefined) });
    renderAt(`/owner/accounts/${USER}`);
    const s = await section();
    fireEvent.click(await s.findByRole("button", { name: "Edit this person's limits" }));
    fireEvent.click(s.getByRole("button", { name: "+ Add a limit" }));
    const row = within(s.getByRole("group", { name: "Limit 1" }));
    expect(s.getByRole("button", { name: "Save limits" })).toBeDisabled();
    fireEvent.change(row.getByLabelText("Amount"), { target: { value: "2500" } });
    expect(s.getByRole("button", { name: "Save limits" })).toBeEnabled();
    fireEvent.change(row.getByLabelText("At the limit"), { target: { value: "switch" } });
    expect(row.getByText("Calls never stop on the cheaper chain.")).toBeInTheDocument();
    fireEvent.change(row.getByLabelText("Model for entry 1"), { target: { value: "claude-haiku-5-5" } });
    fireEvent.change(row.getByLabelText("Stop at (optional)"), { target: { value: "2000" } });
    expect(s.getByRole("button", { name: "Save limits" })).toBeDisabled();
    expect(row.getByText(/The stop amount must be higher than the amount/)).toBeInTheDocument();
    expect(s.getByText(/^Limit 1: the stop amount must be higher than the amount/)).toBeInTheDocument();
    fireEvent.change(row.getByLabelText("Stop at (optional)"), { target: { value: "4000" } });
    expect(row.queryByText("Calls never stop on the cheaper chain.")).not.toBeInTheDocument();
    fireEvent.click(s.getByRole("button", { name: "Save limits" }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    const { limits } = writes(calls)[0]!.body as { limits: Array<Record<string, unknown>> };
    expect(limits).toEqual([{
      service: "all", subject: "user", unit: "tokens", period: "day", amount: 2500, atLimit: "switch",
      switchChain: [{ runner: "claude", model: "claude-haiku-5-5" }], stopAmount: 4000,
    }]);
    expect(typeof limits[0]!.amount).toBe("number");
  });

  it("a refusal by the server is shown in words, not as a code", async () => {
    stub({ handler: (call) => (call.method === "PUT" ? json({ error: "INVALID_REQUEST", reason: "duplicate_limit" }, 400) : undefined) });
    renderAt(`/owner/accounts/${USER}`);
    const s = await section();
    fireEvent.change(await s.findByLabelText("Assign a profile"), { target: { value: FREE } });
    expect(await s.findByText(/Two limits count the same thing/)).toBeInTheDocument();
  });

  it("the person's trips with their trip limits, and the limits reached: when, which limit, what happened, calls refused, told or not", async () => {
    stub();
    renderAt(`/owner/accounts/${USER}`);
    const s = await section();
    const trips = (await s.findByRole("heading", { name: "Trip limits from this person's profile" })).nextElementSibling!.nextElementSibling as HTMLElement;
    expect(within(trips).getByRole("link", { name: "alsace-2026" })).toHaveAttribute("href", `/owner/trips/${TRIP}`);
    expect(within(trips).getByText(/Companion, each trip: \$1\.50 a day/)).toBeInTheDocument();
    const events = within(await s.findByRole("table"));
    expect(events.getByText("Stopped")).toBeInTheDocument();
    expect(events.getByText("4")).toBeInTheDocument();
    expect(events.getByText(/^Yes,/)).toBeInTheDocument();
    expect(events.getByText(/Everything, each person: 500 tokens a day/)).toBeInTheDocument();
  });

  it("an account whose strategy cannot be loaded says so and leaves the rest of the page alone", async () => {
    stub({ handler: (call) => (call.url.startsWith("/v1/owner/strategy/") ? json({ error: "NOPE" }, 500) : undefined) });
    renderAt(`/owner/accounts/${USER}`);
    expect(await screen.findByText("Could not load the profile and limits for this person.")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Dana" })).toBeInTheDocument();
  });
});

describe("the trip page: Limits", () => {
  beforeEach(() => { vi.unstubAllGlobals(); document.cookie = "kit_owner_csrf=csrf-value; Path=/"; });

  it("names the owner account the limits come from, lists the trip limits in force with use, and offers no way to change them", async () => {
    const calls = stub();
    renderAt(`/owner/trips/${TRIP}`);
    const s = within(await screen.findByRole("region", { name: "Limits" }));
    const link = await s.findByRole("link", { name: "Dana" });
    expect(link).toHaveAttribute("href", `/owner/accounts/${USER}`);
    expect(link.closest("p")).toHaveTextContent("These limits come from Dana's account (profile Paid). Change them on that person's page.");
    expect(s.getByText("From the profile Paid")).toBeInTheDocument();
    expect(s.getByText(/Up to \$1\.50 a day for this trip\./)).toBeInTheDocument();
    expect(s.getByText(/\$1\.20 of \$1\.50 used today \(80%\)/)).toBeInTheDocument();
    expect(s.queryByRole("button")).not.toBeInTheDocument();
    expect(writes(calls)).toEqual([]);
  });

  it("says when the trip's limit is the owner's own, and when the trip has no owner or was retired", async () => {
    stub({ trip: tripView({ limits: [inForce({ service: "companion", subject: "trip", unit: "cost", amount: 3, source: "account" })] }) });
    const first = renderAt(`/owner/trips/${TRIP}`);
    expect(await within(await screen.findByRole("region", { name: "Limits" })).findByText("Set on the owner's account")).toBeInTheDocument();
    first.unmount();
    vi.unstubAllGlobals();
    stub({ trip: tripView({ owner: null, profile: null, profileSource: "none", limits: [] }) });
    const second = renderAt(`/owner/trips/${TRIP}`);
    expect(await within(await screen.findByRole("region", { name: "Limits" })).findByText(/no owner account, so no trip limit applies/)).toBeInTheDocument();
    second.unmount();
    vi.unstubAllGlobals();
    stub({ trip: tripView({ owner: null, retired: true, limits: [] }) });
    renderAt(`/owner/trips/${TRIP}`);
    expect(await within(await screen.findByRole("region", { name: "Limits" })).findByText(/This trip was retired, so no limit applies/)).toBeInTheDocument();
  });

  it.each([
    [{ state: "off", reason: "switch_off" }, /the switch is off on the relay/], [{ state: "off", reason: "no_report" }, /the relay has not reported/],
    [{ state: "not_enforced", reason: "ledger_off" }, /usage ledger is off/], [{ state: "not_enforced", reason: "usage_read_failed" }, /usage could not be read/],
  ])("says when limits are not enforced: %j", async (enforcement, text) => {
    stub({ trip: tripView({ enforcement }) });
    renderAt(`/owner/trips/${TRIP}`);
    const s = within(await screen.findByRole("region", { name: "Limits" }));
    expect(await s.findByText(text)).toBeInTheDocument();
  });

  it("names the runners of a switch chain in words, as the runner list of the chains section does", async () => {
    stub({ trip: tripView({ limits: [inForce({ service: "companion", subject: "trip", unit: "cost", amount: 3, atLimit: "switch", switchChain: [SONNET, HAIKU], stopAmount: 5 })] }) });
    renderAt(`/owner/trips/${TRIP}`);
    const s = within(await screen.findByRole("region", { name: "Limits" }));
    expect(await s.findByText(/calls switch to Claude \(CLI\) · claude-sonnet-5-5 → OpenRouter · anthropic\/claude-haiku-5\.5\. Calls stop at \$5\.00\./)).toBeInTheDocument();
  });

  it("an event whose limit was reached but not enforced says so, with a dash where calls refused and told would mislead", async () => {
    const event = (id: string, over: Record<string, unknown>) => ({
      id, periodStart: "2026-12-23", subject: "trip", service: "companion", unit: "cost", period: "month", action: "stop", amount: 10, used: 11, estimated: false, callsRefused: 6,
      userId: null, userLabel: null, tripId: TRIP, tripLabel: "alsace-2026", profileId: PAID, profileName: "Paid", firstAt: "2026-12-20T07:00:00Z", lastAt: "2026-12-20T07:30:00Z", toldAt: "2026-12-20T07:00:05Z", ...over,
    });
    stub({ account: accountView({ events: [event("lev_a", { action: "unenforced", callsRefused: 0, toldAt: null }), event("lev_b", {})] }) });
    renderAt(`/owner/accounts/${USER}`);
    const s = await section();
    const rows = within(await s.findByRole("table")).getAllByRole("row").slice(1);
    const cells = (row: HTMLElement) => within(row).getAllByRole("cell").map((cell) => cell.textContent);
    expect(cells(rows[0]!).slice(-3)).toEqual(["Reached, not enforced", "—", "—"]);
    expect(cells(rows[1]!).slice(-3)[0]).toBe("Stopped");
    expect(cells(rows[1]!).slice(-3)[1]).toBe("6");
    expect(cells(rows[1]!).slice(-3)[2]).toMatch(/^Yes, /);
  });

  it("the trip page leaves out the Person column when no row has a person, and keeps it when one does", async () => {
    const event = (id: string, over: Record<string, unknown> = {}) => ({
      id, periodStart: "2026-12-23", subject: "trip", service: "companion", unit: "cost", period: "month", action: "stop", amount: 10, used: 11, estimated: false, callsRefused: 6,
      userId: null, userLabel: null, tripId: TRIP, tripLabel: "alsace-2026", profileId: PAID, profileName: "Paid", firstAt: "2026-12-20T07:00:00Z", lastAt: "2026-12-20T07:30:00Z", toldAt: null, ...over,
    });
    stub({ trip: tripView({ events: [event("lev_a"), event("lev_b")] }) });
    const first = renderAt(`/owner/trips/${TRIP}`);
    const table = within(await within(await screen.findByRole("region", { name: "Limits" })).findByRole("table"));
    expect(table.queryByRole("columnheader", { name: "Person" })).not.toBeInTheDocument();
    expect(table.getByRole("columnheader", { name: "When" })).toBeInTheDocument();
    first.unmount();
    vi.unstubAllGlobals();
    stub({ trip: tripView({ events: [event("lev_a"), event("lev_b", { subject: "user", userId: USER, userLabel: "Dana" })] }) });
    renderAt(`/owner/trips/${TRIP}`);
    const again = within(await within(await screen.findByRole("region", { name: "Limits" })).findByRole("table"));
    expect(again.getByRole("columnheader", { name: "Person" })).toBeInTheDocument();
    expect(again.getByRole("link", { name: "Dana" })).toBeInTheDocument();
  });
});
