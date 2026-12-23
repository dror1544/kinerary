import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import OwnerApp from "./OwnerApp";

/** F4 (docs/specs/sprint-10/x-owner-f4-strategy-profiles.md, "Pages"): the Profiles page. */

type Call = { method: string; url: string; body: Record<string, unknown> | null; headers: Headers };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const SESSION = { owner: { id: "ownr_1", username: "dror" }, via: "session" };
const FREE = "prof_" + "b".repeat(24);
const PAID = "prof_" + "a".repeat(24);
const SONNET = { runner: "claude", model: "claude-sonnet-5-5" };
const HAIKU = { runner: "openrouter", model: "anthropic/claude-haiku-5.5" };

const RUNNERS = [
  { id: "claude", label: "Claude (CLI)", suggestions: ["claude-sonnet-5-5", "claude-haiku-5-5"] },
  { id: "codex", label: "Codex (CLI)", suggestions: ["gpt-6-luna"] },
  { id: "openrouter", label: "OpenRouter", suggestions: ["anthropic/claude-haiku-5.5"] },
];
const lim = (over: Record<string, unknown> = {}) => ({ service: "all", subject: "user", unit: "tokens", period: "day", amount: 1000, atLimit: "stop", ...over });
const profile = (over: Record<string, unknown> = {}) => ({
  id: FREE, name: "Free", isDefault: true, unpricedUsdPerMillion: 15, chains: { interpret: [HAIKU] }, limits: [lim(), lim({ service: "relay.extract", subject: "trip", period: "month", amount: 5000 })],
  assignedAccounts: 0, changedAt: "2026-12-22T09:00:00Z", ...over,
});
const view = (over: Record<string, unknown> = {}) => ({
  enforcement: { state: "on" },
  caps: { maxProfiles: 20, maxLimits: 40 },
  services: ["all", "relay.interpret", "relay.extract", "relay.vision", "relay.judge", "companion"], subjects: ["user", "trip"], units: ["tokens", "cost"], periods: ["day", "month"],
  maxUnpricedUsdPerMillion: 10000,
  functions: [
    { task: "interpret", label: "Interview: understand an answer", description: "Reads each reply.", service: "relay.interpret", allowedRunners: ["claude", "codex", "openrouter"], maxChain: 4 },
    { task: "read_image", label: "Photos and scans", description: "Reads a photo.", service: "relay.vision", allowedRunners: ["claude", "openrouter"], maxChain: 4 },
  ],
  runners: RUNNERS, recommended: [SONNET, HAIKU],
  profiles: [profile(), profile({ id: PAID, name: "Paid", isDefault: false, assignedAccounts: 2, limits: [], chains: {}, unpricedUsdPerMillion: null })],
  events: [{
    id: "lev_1", periodStart: "2026-12-23", subject: "user", service: "relay.interpret", unit: "tokens", period: "day", action: "stop", amount: 500, used: 650, estimated: false, callsRefused: 4,
    userId: "user_aaaaaaaa", userLabel: "Dana", tripId: null, tripLabel: null, profileId: FREE, profileName: "Free", firstAt: "2026-12-23T07:00:00Z", lastAt: "2026-12-23T07:30:00Z", toldAt: null,
  }],
  ...over,
});

function stub(options: { view?: unknown; handler?: (call: Call) => Response | undefined } = {}) {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: Call = { method: init?.method ?? "GET", url: String(input), body: init?.body ? JSON.parse(String(init.body)) : null, headers: new Headers(init?.headers) };
    calls.push(call);
    if (call.url === "/v1/owner/session") return json(SESSION);
    const early = options.handler?.(call);
    if (early) return early;
    if (call.method === "GET" && call.url === "/v1/owner/strategy/profiles") return json(options.view ?? view());
    return json({ error: "NOT_FOUND" }, 404);
  }));
  return calls;
}
function renderAt(path: string) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={queryClient}><MemoryRouter initialEntries={[path]}><Routes><Route path="/owner/*" element={<OwnerApp />} /></Routes></MemoryRouter></QueryClientProvider>);
}
const writes = (calls: Call[]) => calls.filter((c) => c.method !== "GET");
const rowOfProfile = async (name: string) => within((await screen.findByText(name, { selector: "td" })).closest("tr")!);

describe("the Profiles page", () => {
  beforeEach(() => { vi.unstubAllGlobals(); document.cookie = "kit_owner_csrf=csrf-value; Path=/"; });

  it("has its own entry in the navigation, and lists each profile: the default, the people assigned, the number of limits", async () => {
    stub();
    renderAt("/owner/profiles");
    expect(await screen.findByRole("heading", { name: "Profiles" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Profiles" })).toHaveAttribute("href", "/owner/profiles");
    const free = await rowOfProfile("Free");
    expect(free.getByText("Default")).toBeInTheDocument();
    // The default is for everyone with no profile of their own, so "0 assigned" would read as unused.
    expect(free.getAllByRole("cell").map((cell) => cell.textContent).slice(1, 3)).toEqual(["Everyone without their own profile", "2"]);
    const paid = await rowOfProfile("Paid");
    expect(paid.getAllByRole("cell").map((cell) => cell.textContent).slice(1, 3)).toEqual(["2", "0"]);
    expect(paid.queryByText("Default")).not.toBeInTheDocument();
    expect(screen.getByText(/A day and a month are counted in UTC/)).toBeInTheDocument();
    // Limits reached lately, with who and whether they were told.
    expect(await screen.findByText("Stopped")).toBeInTheDocument();
    expect(screen.getByText("No")).toBeInTheDocument();
  });

  it("the default profile says who it is for, and how many are assigned to it when some are", async () => {
    stub({ view: view({ profiles: [profile({ assignedAccounts: 3 })] }) });
    renderAt("/owner/profiles");
    const free = await rowOfProfile("Free");
    expect(free.getByText("Everyone without their own profile")).toBeInTheDocument();
    expect(free.getByText("+ 3 assigned")).toBeInTheDocument();
  });

  it("a row opens to show the profile's limits as sentences, how many chains it sets, and the price it assumes, without the editor", async () => {
    stub();
    renderAt("/owner/profiles");
    const free = await rowOfProfile("Free");
    expect(screen.queryByText(/chains set/)).not.toBeInTheDocument();
    fireEvent.click(free.getByRole("button", { name: "Show details of Free" }));
    expect(free.getByRole("button", { name: "Hide details of Free" })).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Everything: up to 1,000 tokens a day for each person.")).toBeInTheDocument();
    expect(screen.getByText("Documents and itineraries: up to 5,000 tokens a month for each trip.")).toBeInTheDocument();
    expect(screen.getByText("1 of 2 chains set. The others use the chain from the Models page.")).toBeInTheDocument();
    expect(screen.getByText("Interview: understand an answer: OpenRouter · anthropic/claude-haiku-5.5")).toBeInTheDocument();
    expect(screen.getByText("$15.00 per million tokens is assumed for a call whose cost is not known.")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: /Edit Free/ })).not.toBeInTheDocument();
    fireEvent.click(free.getByRole("button", { name: "Hide details of Free" }));
    expect(screen.queryByText(/chains set/)).not.toBeInTheDocument();
    // A profile with nothing set says so in words.
    fireEvent.click((await rowOfProfile("Paid")).getByRole("button", { name: "Show details of Paid" }));
    expect(screen.getByText("None set: every functionality uses the chain from the Models page.")).toBeInTheDocument();
    expect(screen.getByText("No price is assumed: calls with no known cost are left out of a cost limit.")).toBeInTheDocument();
  });

  it("a profile that people are assigned to cannot be deleted, and says why; one with nobody can, after a confirmation", async () => {
    const calls = stub({ handler: (call) => (call.method === "DELETE" ? json({}, 200) : undefined) });
    renderAt("/owner/profiles");
    const paid = await rowOfProfile("Paid");
    expect(paid.getByRole("button", { name: "Delete Paid" })).toBeDisabled();
    expect(paid.getByText("Cannot be deleted while 2 people are assigned to it.")).toBeInTheDocument();
    const free = await rowOfProfile("Free");
    fireEvent.click(free.getByRole("button", { name: "Delete Free" }));
    expect(writes(calls)).toEqual([]);
    fireEvent.click(free.getByRole("button", { name: "Delete Free" }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect([writes(calls)[0]!.method, writes(calls)[0]!.url]).toEqual(["DELETE", `/v1/owner/strategy/profiles/${FREE}`]);
    expect(writes(calls)[0]!.headers.get("x-csrf-token")).toBe("csrf-value");
  });

  it("Make default sends the whole profile with isDefault true", async () => {
    const calls = stub({ handler: (call) => (call.method === "PUT" ? json({ profile: profile({ id: PAID, name: "Paid", isDefault: true }) }) : undefined) });
    renderAt("/owner/profiles");
    const paid = await rowOfProfile("Paid");
    expect(paid.queryByRole("button", { name: "Make Free the default" })).not.toBeInTheDocument();
    fireEvent.click(paid.getByRole("button", { name: "Make Paid the default" }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect([writes(calls)[0]!.method, writes(calls)[0]!.url]).toEqual(["PUT", `/v1/owner/strategy/profiles/${PAID}`]);
    expect(writes(calls)[0]!.body).toEqual({ name: "Paid", isDefault: true, unpricedUsdPerMillion: null, chains: {}, limits: [] });
    expect(await screen.findByText("Paid is now the default profile.")).toBeInTheDocument();
  });

  it("creates a profile: the name, the ceiling with its explanation, a chain, and a limit; amounts go out as numbers", async () => {
    const calls = stub({ handler: (call) => (call.method === "POST" ? json({ profile: profile({ id: "prof_" + "c".repeat(24), name: "Trial", isDefault: false }) }, 201) : undefined) });
    renderAt("/owner/profiles");
    fireEvent.click(await screen.findByRole("button", { name: "New profile" }));
    const form = within(screen.getByRole("region", { name: "New profile" }));
    expect(form.getByText("Empty: calls with no known cost are left out of a cost limit, and the page says how many.")).toBeInTheDocument();
    expect(form.queryByText(/ceiling/i)).not.toBeInTheDocument();
    expect(form.getByRole("button", { name: "Create profile" })).toBeDisabled();
    fireEvent.change(form.getByLabelText("Name"), { target: { value: "Trial" } });
    fireEvent.change(form.getByLabelText("Price to assume when a call's cost is unknown (US dollars per million tokens)"), { target: { value: "12.5" } });
    expect(form.getByText("$12.50 per million tokens")).toBeInTheDocument();
    const chain = within(form.getByRole("group", { name: "Chain for Interview: understand an answer" }));
    expect(chain.getByText("Not set: uses the chain from the Models page.")).toBeInTheDocument();
    fireEvent.click(chain.getByRole("button", { name: "Set a chain" }));
    fireEvent.change(chain.getByLabelText("Model for entry 1"), { target: { value: "claude-haiku-5-5" } });
    fireEvent.click(form.getByRole("button", { name: "+ Add a limit" }));
    const limit = within(form.getByRole("group", { name: "Limit 1" }));
    expect(form.getByRole("button", { name: "Create profile" })).toBeDisabled();
    fireEvent.change(limit.getByLabelText("Unit"), { target: { value: "cost" } });
    fireEvent.change(limit.getByLabelText("Period"), { target: { value: "month" } });
    fireEvent.change(limit.getByLabelText("Amount"), { target: { value: "2.5" } });
    // What was typed is echoed under the field, with its unit.
    expect(limit.getByText("$2.50 a month")).toBeInTheDocument();
    fireEvent.click(form.getByRole("button", { name: "Create profile" }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect([writes(calls)[0]!.method, writes(calls)[0]!.url]).toEqual(["POST", "/v1/owner/strategy/profiles"]);
    expect(writes(calls)[0]!.body).toEqual({
      name: "Trial", isDefault: false, unpricedUsdPerMillion: 12.5, chains: { interpret: [{ runner: "claude", model: "claude-haiku-5-5" }] },
      limits: [{ service: "all", subject: "user", unit: "cost", period: "month", amount: 2.5, atLimit: "stop" }],
    });
    expect(await screen.findByText("Created Trial.")).toBeInTheDocument();
  });

  it("the form does not offer what the server refuses: the companion or the judge per person, a switch for the companion, a name that is taken", async () => {
    stub();
    renderAt("/owner/profiles");
    fireEvent.click(await screen.findByRole("button", { name: "New profile" }));
    const form = within(screen.getByRole("region", { name: "New profile" }));
    fireEvent.change(form.getByLabelText("Name"), { target: { value: "free" } });
    expect(form.getByText("Another profile already has this name.")).toBeInTheDocument();
    fireEvent.change(form.getByLabelText("Name"), { target: { value: "Other" } });
    fireEvent.click(form.getByRole("button", { name: "+ Add a limit" }));
    const limit = within(form.getByRole("group", { name: "Limit 1" }));
    fireEvent.change(limit.getByLabelText("Amount"), { target: { value: "100" } });
    expect(form.getByRole("button", { name: "Create profile" })).toBeEnabled();
    fireEvent.change(limit.getByLabelText("Service"), { target: { value: "companion" } });
    expect(limit.getByLabelText("Counts")).toHaveValue("trip");
    expect((limit.getByRole("option", { name: "Each person" }) as HTMLOptionElement).disabled).toBe(true);
    expect((limit.getByRole("option", { name: "Switch to a cheaper chain" }) as HTMLOptionElement).disabled).toBe(true);
    // A second limit that counts the same thing holds the save back.
    fireEvent.click(form.getByRole("button", { name: "+ Add a limit" }));
    const second = within(form.getByRole("group", { name: "Limit 2" }));
    fireEvent.change(second.getByLabelText("Service"), { target: { value: "companion" } });
    fireEvent.change(second.getByLabelText("Amount"), { target: { value: "100" } });
    expect(form.getByRole("button", { name: "Create profile" })).toBeDisabled();
    expect(form.getByText("Limit 2: counts the same thing as another limit. Keep one.")).toBeInTheDocument();
  });

  it("a switch limit offers its chain and an optional stop amount, and says when the cheaper chain never stops", async () => {
    stub();
    renderAt("/owner/profiles");
    fireEvent.click(await screen.findByRole("button", { name: "Edit Free" }));
    const form = within(screen.getByRole("region", { name: "Edit Free" }));
    fireEvent.click(form.getByRole("button", { name: "Edit limit 1" }));
    const limit = within(form.getByRole("group", { name: "Limit 1" }));
    expect(limit.getByLabelText("Amount")).toHaveValue(1000);
    fireEvent.change(limit.getByLabelText("At the limit"), { target: { value: "switch" } });
    expect(limit.getByLabelText("Model for entry 1")).toBeInTheDocument();
    expect(limit.getByText("Calls never stop on the cheaper chain.")).toBeInTheDocument();
    fireEvent.change(limit.getByLabelText("Stop at (optional)"), { target: { value: "5000" } });
    expect(limit.queryByText("Calls never stop on the cheaper chain.")).not.toBeInTheDocument();
    expect(limit.getByText("5,000 tokens")).toBeInTheDocument();
  });

  it("shows the server's refusal in words, and keeps what was typed", async () => {
    stub({ handler: (call) => (call.method === "POST" ? json({ error: "INVALID_REQUEST", reason: "companion_cannot_switch" }, 400) : call.method === "PUT" ? json({ error: "name_taken" }, 409) : undefined) });
    renderAt("/owner/profiles");
    fireEvent.click(await screen.findByRole("button", { name: "New profile" }));
    const form = within(screen.getByRole("region", { name: "New profile" }));
    fireEvent.change(form.getByLabelText("Name"), { target: { value: "Trial" } });
    fireEvent.click(form.getByRole("button", { name: "Create profile" }));
    expect(await form.findByText(/The companion cannot switch chain/)).toBeInTheDocument();
    expect(form.getByLabelText("Name")).toHaveValue("Trial");
  });

  it.each([
    [{ state: "off", reason: "switch_off" }, "Limits are saved but not enforced: the switch is off on the relay."],
    [{ state: "off", reason: "no_report" }, "Limits are saved but not enforced: the relay has not reported."],
    [{ state: "not_enforced", reason: "ledger_off" }, "Limits are not enforced: the usage ledger is off, so there is nothing to count."],
    [{ state: "not_enforced", reason: "usage_read_failed" }, "Limits are not enforced: usage could not be read."],
  ])("says at the top when limits are not enforced: %j", async (enforcement, text) => {
    stub({ view: view({ enforcement }) });
    renderAt("/owner/profiles");
    expect(await screen.findByText(text)).toBeInTheDocument();
  });

  it("says nothing about enforcement when it is on, and an empty list says what to do", async () => {
    stub({ view: view({ profiles: [], events: [] }) });
    renderAt("/owner/profiles");
    expect(await screen.findByText(/No profiles yet\. Create one/)).toBeInTheDocument();
    expect(screen.queryByText(/not enforced/)).not.toBeInTheDocument();
    expect(screen.getByText("No one has reached a limit yet.")).toBeInTheDocument();
  });

  it("shows each saved limit as its one-line sentence, and opens a card only while it is being edited or is new", async () => {
    stub();
    renderAt("/owner/profiles");
    fireEvent.click(await screen.findByRole("button", { name: "Edit Free" }));
    const form = within(screen.getByRole("region", { name: "Edit Free" }));
    expect(form.getByText("Everything: up to 1,000 tokens a day for each person.")).toBeInTheDocument();
    expect(form.getByText("Documents and itineraries: up to 5,000 tokens a month for each trip.")).toBeInTheDocument();
    expect(form.queryByRole("group", { name: /^Limit \d/ })).not.toBeInTheDocument();
    expect(form.queryByLabelText("Amount")).not.toBeInTheDocument();
    // Edit opens one card; Done closes it again, with what was typed.
    fireEvent.click(form.getByRole("button", { name: "Edit limit 2" }));
    const second = within(form.getByRole("group", { name: "Limit 2" }));
    expect(form.getAllByLabelText("Amount")).toHaveLength(1);
    fireEvent.change(second.getByLabelText("Amount"), { target: { value: "7500" } });
    fireEvent.click(second.getByRole("button", { name: "Done with limit 2" }));
    expect(form.queryByRole("group", { name: "Limit 2" })).not.toBeInTheDocument();
    expect(form.getByText("Documents and itineraries: up to 7,500 tokens a month for each trip.")).toBeInTheDocument();
    // A new limit opens; removing the one before it does not close it or open another.
    fireEvent.click(form.getByRole("button", { name: "+ Add a limit" }));
    expect(form.getByRole("group", { name: "Limit 3" })).toBeInTheDocument();
    fireEvent.click(form.getByRole("button", { name: "Remove limit 1" }));
    expect(form.getByRole("group", { name: "Limit 2" })).toBeInTheDocument();
    expect(form.getAllByLabelText("Amount")).toHaveLength(1);
    // Save and Cancel are in a bar of their own, not among the cards.
    expect(form.getByRole("button", { name: "Save" }).closest(".editor-actions")).not.toBeNull();
  });

  it("a limit with something wrong is a card headed with its number, shows the problem as a warning, and the Save area names the card", async () => {
    stub();
    renderAt("/owner/profiles");
    fireEvent.click(await screen.findByRole("button", { name: "New profile" }));
    const form = within(screen.getByRole("region", { name: "New profile" }));
    fireEvent.change(form.getByLabelText("Name"), { target: { value: "Other" } });
    fireEvent.click(form.getByRole("button", { name: "+ Add a limit" }));
    fireEvent.click(form.getByRole("button", { name: "+ Add a limit" }));
    const first = within(form.getByRole("group", { name: "Limit 1" }));
    const second = within(form.getByRole("group", { name: "Limit 2" }));
    expect(first.getByRole("heading", { name: "Limit 1" })).toBeInTheDocument();
    fireEvent.change(first.getByLabelText("Amount"), { target: { value: "100" } });
    fireEvent.change(second.getByLabelText("Service"), { target: { value: "relay.vision" } });
    // The problem sits on its card, in the page's warning style (a note), not as helper text.
    const onCard = second.getByText("Enter an amount above 0.");
    expect(onCard).toHaveAttribute("role", "note");
    expect(onCard).toHaveClass("notice");
    expect(first.queryByRole("note")).not.toBeInTheDocument();
    // And the Save area says which card holds the save back.
    expect(form.getByText("Limit 2: enter an amount above 0.")).toHaveAttribute("role", "note");
    expect(form.getByRole("button", { name: "Create profile" })).toBeDisabled();
    fireEvent.change(second.getByLabelText("Amount"), { target: { value: "50" } });
    expect(form.queryByText(/^Limit 2: /)).not.toBeInTheDocument();
    expect(form.getByRole("button", { name: "Create profile" })).toBeEnabled();
  });

  it("a stored limit that was never valid opens with its problem, said once: no second note beside it on the companion row", async () => {
    const bad = profile({ limits: [lim({ service: "companion", subject: "user", unit: "cost", period: "month", amount: 10 })] });
    stub({ view: view({ profiles: [bad] }) });
    renderAt("/owner/profiles");
    fireEvent.click(await screen.findByRole("button", { name: "Edit Free" }));
    const form = within(screen.getByRole("region", { name: "Edit Free" }));
    const card = within(form.getByRole("group", { name: "Limit 1" }));
    expect(card.getAllByRole("note")).toHaveLength(1);
    expect(card.getByText(/cannot be limited per person/)).toBeInTheDocument();
    expect(card.queryByText(/can only be stopped/)).not.toBeInTheDocument();
    expect(form.getByText(/^Limit 1: the group judge and the companion cannot be limited per person/)).toBeInTheDocument();
  });
});
