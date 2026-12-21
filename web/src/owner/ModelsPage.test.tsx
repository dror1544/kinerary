import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import OwnerApp from "./OwnerApp";

type Call = { method: string; url: string; body: Record<string, unknown> | null; headers: Headers };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const SESSION = { owner: { id: "ownr_1", username: "dror" }, via: "session" };
const MARKER = "sk-ant-MARKER-9f3a1c77d2e84b0aa6c1-wxyz";

const provider = (over: Record<string, unknown> = {}) => ({
  id: "anthropic", label: "Anthropic", kind: "api_key", writable: true, configured: false, source: "none", hint: null, changedAt: null, changedBy: null,
  status: null, help: "Create a key in the Anthropic console.", ...over,
});
const PROVIDERS = (over: Record<string, unknown> = {}) => ({
  credentialStore: "ready",
  providers: [
    provider({ configured: true, source: "saved", hint: "abcd", changedAt: "2026-12-18T09:00:00Z", changedBy: "dror", status: { available: true, source: "saved", checkedAt: "2026-12-19T09:00:00Z" } }),
    provider({ id: "openrouter", label: "OpenRouter", help: "Create a key at openrouter.ai." }),
    provider({ id: "claude_cli", label: "Claude CLI", kind: "oauth_token", configured: false, source: "environment", status: { available: false, source: "environment", checkedAt: "2026-12-19T09:00:00Z" }, help: "Run claude setup-token and paste the token." }),
    provider({ id: "codex_cli", label: "Codex", kind: "login", writable: false, source: "unknown", status: { available: true, source: "environment", checkedAt: "2026-12-19T09:00:00Z" }, help: "Log in with codex login --device-auth on the relay host." }),
  ],
  ...over,
});

const fn = (over: Record<string, unknown> = {}) => ({
  task: "group_judge", label: "Group chat: is this for the assistant", group: "relay", description: "Decides whether a group message is meant for the assistant.",
  editable: true, where: null, allowedRunners: ["claude", "codex", "openrouter"],
  chain: [{ runner: "codex", model: "gpt-6-luna" }], source: "environment", changedAt: null, lastServed: null, warning: null, ...over,
});
const FUNCTIONS = (functions: unknown[] = [fn()]) => ({
  runners: [
    { id: "claude", label: "Claude", suggestions: ["claude-sonnet-5-5", "claude-haiku-5-5"] },
    { id: "codex", label: "Codex", suggestions: ["gpt-6-luna", "gpt-6.2-astra"] },
    { id: "openrouter", label: "OpenRouter", suggestions: ["anthropic/claude-haiku-5.5", "minimax/minimax-m3"] },
    { id: "hermes", label: "Hermes", suggestions: [] },
  ],
  recommended: [
    { runner: "claude", model: "claude-sonnet-5-5" }, { runner: "codex", model: "gpt-6-luna" },
    { runner: "openrouter", model: "anthropic/claude-haiku-5.5" }, { runner: "hermes", model: "x" },
  ],
  maxChain: 4,
  functions,
});

const TRIP_A = "trip_aaaaaaaa";
const TRIP_B = "trip_bbbbbbbb";
const SONNET = { provider: "anthropic", model: "claude-sonnet-5-5" };
const LUNA = { provider: "openai-codex", model: "gpt-6-luna" };
const HAIKU = { provider: "openrouter", model: "anthropic/claude-haiku-5.5" };
const trip = (over: Record<string, unknown> = {}) => ({ tripId: TRIP_A, tripName: "alsace-2026", state: "matches", chain: [SONNET, LUNA, HAIKU], delegation: null, readAt: new Date(Date.now() - 5 * 60_000).toISOString(), reason: null, ...over });
const COMPANIONS = (over: Record<string, unknown> = {}) => ({
  desired: null, desiredProblem: null, recommended: [SONNET, LUNA, HAIKU],
  providers: [{ id: "anthropic", label: "Anthropic" }, { id: "openai-codex", label: "OpenAI Codex" }, { id: "openrouter", label: "OpenRouter" }],
  trips: [], pending: 0, unassigned: 0, ...over,
});
const SAVED = { chain: [SONNET, LUNA, HAIKU], delegation: null, updatedAt: "2026-12-21T09:00:00Z" };

function stub(handler: (call: Call) => Response | undefined, opts: { providers?: unknown; functions?: unknown; companions?: unknown } = {}) {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: Call = { method: init?.method ?? "GET", url: String(input), body: init?.body ? JSON.parse(String(init.body)) : null, headers: new Headers(init?.headers) };
    calls.push(call);
    if (call.url === "/v1/owner/session") return json(SESSION);
    const early = handler(call);
    if (early) return early;
    if (call.method === "GET" && call.url === "/v1/owner/models/providers") return json(opts.providers ?? PROVIDERS());
    if (call.method === "GET" && call.url === "/v1/owner/models/functions") return json(opts.functions ?? FUNCTIONS());
    if (call.method === "GET" && call.url === "/v1/owner/models/companions") return json(opts.companions ?? COMPANIONS());
    return json({}, 404);
  }));
  return calls;
}
function renderPage() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={queryClient}><MemoryRouter initialEntries={["/owner/models"]}><Routes><Route path="/owner/*" element={<OwnerApp />} /></Routes></MemoryRouter></QueryClientProvider>);
}
const card = async (name: string) => within(await screen.findByRole("region", { name }));
const row = async (name: string) => within(await screen.findByRole("region", { name }));
const writes = (calls: Call[]) => calls.filter((c) => c.method !== "GET");

describe("the owner's Models page: providers", () => {
  beforeEach(() => { vi.unstubAllGlobals(); document.cookie = "kit_owner_csrf=csrf-value; Path=/"; });

  it("shows one card per provider with a status pill, where the credential comes from, the last four characters and who changed it", async () => {
    stub(() => undefined);
    renderPage();
    expect(await screen.findByRole("heading", { name: "Models" })).toBeInTheDocument();
    const anthropic = await card("Anthropic");
    expect(anthropic.getByText("Connected")).toBeInTheDocument();
    expect(anthropic.getByText(/Saved here/)).toBeInTheDocument();
    expect(anthropic.getByText(/ends in ••••abcd/i)).toBeInTheDocument();
    expect(anthropic.getByText(/dror/)).toBeInTheDocument();
    expect((await card("OpenRouter")).getByText("No report yet")).toBeInTheDocument();
    const cli = await card("Claude CLI");
    expect(cli.getByText("Not connected")).toBeInTheDocument();
    expect(cli.getByText(/environment/i)).toBeInTheDocument();
    expect(cli.getByText(/claude setup-token/)).toBeInTheDocument();
  });

  it("the Models link sits in the owner navigation, under Settings", async () => {
    stub(() => undefined);
    renderPage();
    const nav = await screen.findByRole("navigation", { name: "Owner" });
    expect(within(nav).getByRole("link", { name: "Models" })).toHaveAttribute("aria-current", "page");
    const settings = within(nav).getByRole("group", { name: "Settings" });
    for (const name of ["Models", "Announcements", "API keys"]) expect(within(settings).getByRole("link", { name })).toBeInTheDocument();
    expect(within(within(nav).getByRole("group", { name: "Monitor" })).getByRole("link", { name: "Live" })).toBeInTheDocument();
    expect(within(within(nav).getByRole("group", { name: "Money" })).getByRole("link", { name: "Cost" })).toBeInTheDocument();
  });

  it("the Codex card is status and help only: no field, no button", async () => {
    stub(() => undefined);
    renderPage();
    const codex = await card("Codex");
    expect(codex.getByText("Connected")).toBeInTheDocument();
    expect(codex.getByText(/codex login --device-auth/)).toBeInTheDocument();
    expect(codex.queryByRole("textbox")).toBeNull();
    expect(codex.queryByLabelText(/new/i)).toBeNull();
    expect(codex.queryAllByRole("button")).toHaveLength(0);
  });

  it("the key field is a password field the browser does not autofill", async () => {
    stub(() => undefined);
    renderPage();
    const field = (await card("OpenRouter")).getByLabelText(/new key/i) as HTMLInputElement;
    expect(field.type).toBe("password");
    expect(field.getAttribute("autocomplete")).toBe("new-password");
    expect(field.tagName).toBe("INPUT");
  });

  it("saving sends the value once; afterwards it is nowhere in the document and the field is empty", async () => {
    const calls = stub(({ method, url, body }) => {
      if (method === "PUT" && url === "/v1/owner/models/providers/openrouter/credential") {
        expect(body).toEqual({ value: MARKER });
        return json({ provider: provider({ id: "openrouter", label: "OpenRouter", configured: true, source: "saved", hint: "wxyz", changedBy: "dror", changedAt: "2026-12-19T10:00:00Z" }) });
      }
      return undefined;
    });
    renderPage();
    const openrouter = await card("OpenRouter");
    const field = openrouter.getByLabelText(/new key/i) as HTMLInputElement;
    fireEvent.change(field, { target: { value: MARKER } });
    fireEvent.click(openrouter.getByRole("button", { name: "Save" }));
    expect(await openrouter.findByText(/ends in ••••wxyz/i)).toBeInTheDocument();
    expect(openrouter.getByRole("status")).toHaveTextContent(/saved/i);
    const put = writes(calls)[0];
    expect(put.method).toBe("PUT");
    expect(put.headers.get("x-csrf-token")).toBe("csrf-value");
    expect(put.body).toEqual({ value: MARKER });
    expect((openrouter.getByLabelText(/new key/i) as HTMLInputElement).value).toBe("");
    expect(document.body.innerHTML).not.toContain(MARKER);
    expect(document.body.innerHTML).not.toContain("MARKER-9f3a");
    for (const input of Array.from(document.querySelectorAll("input"))) expect(input.value).not.toContain("MARKER");
  });

  it("a key the provider refuses is said so, and nothing is shown as saved", async () => {
    stub(({ method }) => (method === "PUT" ? json({ error: "KEY_REJECTED" }, 422) : undefined));
    renderPage();
    const openrouter = await card("OpenRouter");
    fireEvent.change(openrouter.getByLabelText(/new key/i), { target: { value: MARKER } });
    fireEvent.click(openrouter.getByRole("button", { name: "Save" }));
    expect(await openrouter.findByRole("alert")).toHaveTextContent("The provider refused this key. Nothing was saved.");
    expect(openrouter.queryByText(/ends in/i)).toBeNull();
    expect(openrouter.queryByRole("button", { name: "Save without checking" })).toBeNull();
  });

  it("when the provider cannot be reached, 'Save without checking' resends with skipVerify", async () => {
    let n = 0;
    const calls = stub(({ method }) => {
      if (method !== "PUT") return undefined;
      n += 1;
      return n === 1 ? json({ error: "PROVIDER_UNREACHABLE" }, 502)
        : json({ provider: provider({ id: "openrouter", label: "OpenRouter", configured: true, source: "saved", hint: "wxyz", changedBy: "dror", changedAt: "2026-12-19T10:00:00Z" }) });
    });
    renderPage();
    const openrouter = await card("OpenRouter");
    fireEvent.change(openrouter.getByLabelText(/new key/i), { target: { value: MARKER } });
    fireEvent.click(openrouter.getByRole("button", { name: "Save" }));
    expect(await openrouter.findByRole("alert")).toHaveTextContent(/could not reach/i);
    expect(writes(calls)[0].body).toEqual({ value: MARKER });
    fireEvent.click(openrouter.getByRole("button", { name: "Save without checking" }));
    expect(await openrouter.findByText(/ends in ••••wxyz/i)).toBeInTheDocument();
    expect(writes(calls)[1].body).toEqual({ value: MARKER, skipVerify: true });
    expect(document.body.innerHTML).not.toContain(MARKER);
  });

  it("removing asks first, and only 'Yes, remove' sends the DELETE", async () => {
    const calls = stub(({ method, url }) => {
      if (method === "DELETE" && url === "/v1/owner/models/providers/anthropic/credential") return json({ provider: provider({ configured: false, source: "environment" }) });
      return undefined;
    });
    renderPage();
    const anthropic = await card("Anthropic");
    fireEvent.click(anthropic.getByRole("button", { name: "Remove" }));
    expect(writes(calls)).toHaveLength(0);
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent(/Remove the saved key for Anthropic/);
    fireEvent.click(within(dialog).getByRole("button", { name: "Keep it" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(writes(calls)).toHaveLength(0);
    fireEvent.click(anthropic.getByRole("button", { name: "Remove" }));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Yes, remove" }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]).toMatchObject({ method: "DELETE", url: "/v1/owner/models/providers/anthropic/credential" });
    await waitFor(() => expect(anthropic.queryByText(/ends in/i)).toBeNull());
  });

  it("Test reports what the provider said", async () => {
    stub(({ method, url }) => (method === "POST" && url === "/v1/owner/models/providers/anthropic/test" ? json({ ok: true, detail: "accepted" }) : undefined));
    renderPage();
    const anthropic = await card("Anthropic");
    fireEvent.click(anthropic.getByRole("button", { name: "Test" }));
    expect(await anthropic.findByRole("status")).toHaveTextContent(/accepted/i);
  });

  it("with no credential key on the deployment, every field and Save is disabled and one notice says why", async () => {
    stub(() => undefined, { providers: PROVIDERS({ credentialStore: "key_missing" }) });
    renderPage();
    await card("Anthropic");
    const fields = screen.getAllByLabelText(/new (key|token)/i);
    expect(fields.length).toBe(3);
    for (const f of fields) expect(f).toBeDisabled();
    for (const b of screen.getAllByRole("button", { name: "Save" })) expect(b).toBeDisabled();
    expect(screen.getAllByText(/no credential key configured/i)).toHaveLength(1);
  });

  it("the Claude CLI card asks for a token, not a key", async () => {
    stub(() => undefined);
    renderPage();
    expect((await card("Claude CLI")).getByLabelText(/new token/i)).toBeInTheDocument();
  });
});

describe("the owner's Models page: functionalities", () => {
  beforeEach(() => { vi.unstubAllGlobals(); document.cookie = "kit_owner_csrf=csrf-value; Path=/"; });

  it("groups the rows under Relay, Control plane and Companions and agents", async () => {
    stub(() => undefined, { functions: FUNCTIONS([
      fn(),
      fn({ task: "plan_review", label: "Plan review", group: "control_plane", editable: false, where: "the PLAN_REVIEW_* settings", allowedRunners: [] }),
      fn({ task: "companion", label: "Companion chat", group: "agents", editable: false, where: "each companion's own profile", chain: null, source: "unknown" }),
    ]) });
    renderPage();
    await row("Group chat: is this for the assistant");
    for (const name of ["Relay", "Control plane", "Companions and agents"]) expect(screen.getByRole("heading", { name })).toBeInTheDocument();
  });

  it("a row that cannot be edited here has no controls and says where it is set", async () => {
    stub(() => undefined, { functions: FUNCTIONS([fn({ task: "plan_review", label: "Plan review", group: "control_plane", editable: false, where: "the plan review environment settings", allowedRunners: [], chain: [{ runner: "claude", model: "claude-sonnet-5-5" }], source: "environment" })]) });
    renderPage();
    const plan = await row("Plan review");
    expect(plan.getByText(/the plan review environment settings/)).toBeInTheDocument();
    expect(plan.getByText(/claude-sonnet-5-5/)).toBeInTheDocument();
    expect(plan.queryAllByRole("button")).toHaveLength(0);
    expect(plan.queryAllByRole("combobox")).toHaveLength(0);
    expect(plan.queryAllByRole("textbox")).toHaveLength(0);
  });

  it("shows the chain in force, its source, a warning, and what last served it", async () => {
    stub(() => undefined, { functions: FUNCTIONS([fn({
      warning: "A model change in the middle of an interview can confuse it.", source: "saved",
      lastServed: { provider: "codex", model: "gpt-6-luna", at: new Date(Date.now() - 2 * 60_000).toISOString(), usedFallback: true },
    })]) });
    renderPage();
    const r = await row("Group chat: is this for the assistant");
    expect(r.getByText("Saved here")).toBeInTheDocument();
    expect(r.getByText(/A model change in the middle of an interview/)).toBeInTheDocument();
    expect(r.getByText(/Last served by codex · gpt-6-luna, 2 min ago · fallback used/)).toBeInTheDocument();
    expect((r.getByLabelText("Model for entry 1") as HTMLInputElement).value).toBe("gpt-6-luna");
    expect((r.getByLabelText("Runner for entry 1") as HTMLSelectElement).value).toBe("codex");
  });

  it("the runner select offers only the allowed runners, and the model field suggests that runner's models", async () => {
    stub(() => undefined);
    renderPage();
    const r = await row("Group chat: is this for the assistant");
    const select = r.getByLabelText("Runner for entry 1") as HTMLSelectElement;
    expect(Array.from(select.options).map((o) => o.value)).toEqual(["claude", "codex", "openrouter"]);
    const model = r.getByLabelText("Model for entry 1") as HTMLInputElement;
    const list = document.getElementById(model.getAttribute("list")!)!;
    expect(Array.from(list.querySelectorAll("option")).map((o) => o.getAttribute("value"))).toEqual(["gpt-6-luna", "gpt-6.2-astra"]);
    fireEvent.change(model, { target: { value: "my-own-model" } });
    expect(model.value).toBe("my-own-model");
  });

  it("builds a chain: add a fallback, reorder, remove; Save is off until something changes; Save sends the exact order", async () => {
    const calls = stub(({ method, url, body }) => {
      if (method === "PUT" && url === "/v1/owner/models/functions/group_judge") return json({ function: fn({ chain: (body as { chain: unknown }).chain, source: "saved", changedAt: "2026-12-19T10:00:00Z" }) });
      return undefined;
    });
    renderPage();
    const r = await row("Group chat: is this for the assistant");
    const save = r.getByRole("button", { name: "Save" });
    expect(save).toBeDisabled();
    expect(r.queryByText("Unsaved")).toBeNull();

    fireEvent.click(r.getByRole("button", { name: "+ Add fallback" }));
    expect(r.getByText("Unsaved")).toBeInTheDocument();
    expect(save).toBeEnabled();
    expect((r.getByLabelText("Runner for entry 2") as HTMLSelectElement).value).toBe("claude");
    expect((r.getByLabelText("Model for entry 2") as HTMLInputElement).value).toBe("claude-sonnet-5-5");
    fireEvent.change(r.getByLabelText("Model for entry 2"), { target: { value: " " } });
    expect(save).toBeDisabled(); // a blank model cannot be saved
    fireEvent.change(r.getByLabelText("Model for entry 2"), { target: { value: "claude-sonnet-5-5" } });
    expect(save).toBeEnabled();
    fireEvent.click(r.getByRole("button", { name: "+ Add fallback" }));
    fireEvent.change(r.getByLabelText("Runner for entry 3"), { target: { value: "openrouter" } });
    expect((r.getByLabelText("Model for entry 3") as HTMLInputElement).value).toBe("anthropic/claude-haiku-5.5");
    fireEvent.click(r.getByRole("button", { name: "+ Add fallback" }));
    fireEvent.change(r.getByLabelText("Model for entry 4"), { target: { value: "to-be-removed" } });

    fireEvent.click(r.getByRole("button", { name: "Move entry 2 up" }));
    expect((r.getByLabelText("Runner for entry 1") as HTMLSelectElement).value).toBe("claude");
    expect((r.getByLabelText("Runner for entry 2") as HTMLSelectElement).value).toBe("codex");
    expect(r.getByRole("button", { name: "Move entry 1 up" })).toBeDisabled();
    expect(r.getByRole("button", { name: "Move entry 4 down" })).toBeDisabled();
    fireEvent.click(r.getByRole("button", { name: "Move entry 3 down" }));
    fireEvent.click(r.getByRole("button", { name: "Remove entry 3" }));
    expect(r.queryByLabelText("Model for entry 4")).toBeNull();
    expect(r.getByRole("button", { name: "+ Add fallback" })).toBeInTheDocument();

    fireEvent.click(r.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0].method).toBe("PUT");
    expect(writes(calls)[0].body).toEqual({ chain: [
      { runner: "claude", model: "claude-sonnet-5-5" },
      { runner: "codex", model: "gpt-6-luna" },
      { runner: "openrouter", model: "anthropic/claude-haiku-5.5" },
    ] });
    await waitFor(() => expect(r.queryByText("Unsaved")).toBeNull());
    expect(r.getByText("Saved here")).toBeInTheDocument();
    expect(await r.findByRole("status")).toHaveTextContent(/saved/i);
  });

  it("never offers more than the maximum number of entries", async () => {
    stub(() => undefined);
    renderPage();
    const r = await row("Group chat: is this for the assistant");
    for (let i = 0; i < 5; i += 1) { const add = r.queryByRole("button", { name: "+ Add fallback" }); if (add) fireEvent.click(add); }
    expect(r.getAllByLabelText(/^Model for entry/)).toHaveLength(4);
    expect(r.queryByRole("button", { name: "+ Add fallback" })).toBeNull();
  });

  it("a functionality with its own shorter limit stops there, and a shared last-served line says so", async () => {
    stub(() => undefined, { functions: FUNCTIONS([fn({ maxChain: 2, lastServedShared: true, lastServed: { provider: "claude", model: "haiku", at: new Date(Date.now() - 120_000).toISOString(), usedFallback: false } })]) });
    renderPage();
    const r = await row("Group chat: is this for the assistant");
    for (let i = 0; i < 4; i += 1) { const add = r.queryByRole("button", { name: "+ Add fallback" }); if (add) fireEvent.click(add); }
    expect(r.getAllByLabelText(/^Model for entry/)).toHaveLength(2);
    expect(r.queryByRole("button", { name: "+ Add fallback" })).toBeNull();
    expect(r.getByText(/^Last call of this kind was served by claude · haiku/)).toBeTruthy();
  });

  it("'Use recommended chain' fills the recommended entries the row allows", async () => {
    const calls = stub(() => undefined);
    renderPage();
    const r = await row("Group chat: is this for the assistant");
    fireEvent.click(r.getByRole("button", { name: "Use recommended chain" }));
    expect(r.getAllByLabelText(/^Runner for entry/).map((s) => (s as HTMLSelectElement).value)).toEqual(["claude", "codex", "openrouter"]);
    expect((r.getByLabelText("Model for entry 1") as HTMLInputElement).value).toBe("claude-sonnet-5-5");
    expect(r.getByText("Unsaved")).toBeInTheDocument();
    expect(writes(calls)).toHaveLength(0);
  });

  it("'Back to default' shows only for a saved chain and sends DELETE", async () => {
    const calls = stub(({ method, url }) => (method === "DELETE" && url === "/v1/owner/models/functions/group_judge"
      ? json({ function: fn({ source: "environment", chain: [{ runner: "codex", model: "gpt-6.2-astra" }] }) }) : undefined),
    { functions: FUNCTIONS([fn({ source: "saved", chain: [{ runner: "claude", model: "claude-sonnet-5-5" }] })]) });
    renderPage();
    const r = await row("Group chat: is this for the assistant");
    fireEvent.click(r.getByRole("button", { name: "Back to default" }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]).toMatchObject({ method: "DELETE", url: "/v1/owner/models/functions/group_judge" });
    await waitFor(() => expect(r.queryByRole("button", { name: "Back to default" })).toBeNull());
    expect((r.getByLabelText("Model for entry 1") as HTMLInputElement).value).toBe("gpt-6.2-astra");
  });

  it("an environment chain has no 'Back to default'", async () => {
    stub(() => undefined);
    renderPage();
    expect((await row("Group chat: is this for the assistant")).queryByRole("button", { name: "Back to default" })).toBeNull();
  });

  it("says in plain words why the server refused a chain", async () => {
    stub(({ method }) => (method === "PUT" ? json({ error: "INVALID_REQUEST", reason: "forbidden_model" }, 400) : undefined));
    renderPage();
    const r = await row("Group chat: is this for the assistant");
    fireEvent.change(r.getByLabelText("Model for entry 1"), { target: { value: "gpt-9" } });
    fireEvent.click(r.getByRole("button", { name: "Save" }));
    expect(await r.findByRole("alert")).toHaveTextContent(/not allowed for this functionality/i);
    expect(r.getByText("Unsaved")).toBeInTheDocument();
  });

  it("every request the page makes is to /v1/owner", async () => {
    const calls = stub(() => undefined);
    renderPage();
    await row("Group chat: is this for the assistant");
    for (const c of calls) expect(c.url.startsWith("/v1/owner/"), c.url).toBe(true);
  });
});

describe("the owner's Models page: companions", () => {
  beforeEach(() => { vi.unstubAllGlobals(); document.cookie = "kit_owner_csrf=csrf-value; Path=/"; });
  const section = async () => within(await screen.findByRole("region", { name: "Companions" }));

  it("shows each live trip's chain, when it was read and its state in plain words, the pending count and where delivery happens", async () => {
    stub(() => undefined, { companions: COMPANIONS({
      desired: SAVED, pending: 2, unassigned: 1,
      trips: [
        trip(),
        trip({ tripId: TRIP_B, tripName: "japan-2026", state: "pending", chain: [LUNA] }),
        trip({ tripId: "trip_cccccccc", tripName: "orlando-2026", state: "refused_provider_not_signed_in", chain: [SONNET] }),
        trip({ tripId: "trip_dddddddd", tripName: "paris-2026", state: "not_read", chain: null, readAt: null, reason: "unsupported" }),
      ],
    }) });
    renderPage();
    const companions = await section();
    expect(companions.getByText("Saved")).toBeInTheDocument();
    expect(companions.getByText(/2 of 4 companions are not on the saved chain yet/)).toBeInTheDocument();
    expect(companions.getAllByText(/rollout's companion step/).length).toBeGreaterThan(0);
    const line = (name: string) => within(companions.getByRole("heading", { name }).closest("li")!);
    expect(line("alsace-2026").getByText("Matches")).toBeInTheDocument();
    expect(line("alsace-2026").getByText(/Runs claude-sonnet-5-5 \(Anthropic\) → gpt-6-luna \(OpenAI Codex\) → anthropic\/claude-haiku-5\.5 \(OpenRouter\)/)).toBeInTheDocument();
    expect(line("alsace-2026").getByText(/Checked 5 min ago/)).toBeInTheDocument();
    expect(line("japan-2026").getByText("Pending")).toBeInTheDocument();
    expect(line("orlando-2026").getByText("Refused: provider not signed in on the host")).toBeInTheDocument();
    expect(line("paris-2026").getByText("Not read")).toBeInTheDocument();
    expect(line("paris-2026").getByText(/the host is too old to read it/)).toBeInTheDocument();
    expect(companions.getByText(/1 companion belongs to no single live trip/)).toBeInTheDocument();
    // Plain words: no internal id on the page.
    expect(document.body.textContent).not.toContain(TRIP_A);
    expect(document.body.textContent).not.toMatch(/refused_edited|not_read|written_restart_waiting/);
  });

  it("has no control that restarts or delivers anything", async () => {
    stub(() => undefined, { companions: COMPANIONS({ desired: SAVED, pending: 1, trips: [trip({ state: "pending" })] }) });
    renderPage();
    const companions = await section();
    const names = companions.getAllByRole("button").map((b) => (b.getAttribute("aria-label") ?? b.textContent ?? "").trim());
    for (const name of names) expect(name).not.toMatch(/restart|deliver|roll ?out|apply|push|update now/i);
    expect(names).toEqual(expect.arrayContaining(["Use the recommended chain", "Save", "Remove"]));
  });

  it("with nothing saved the editor is empty, nothing is pending, and the recommended chain fills it without saving", async () => {
    const calls = stub(() => undefined, { companions: COMPANIONS({ trips: [trip({ state: "nothing_wanted" })] }) });
    renderPage();
    const companions = await section();
    expect(companions.getByText("Nothing saved")).toBeInTheDocument();
    expect(companions.getByText(/Nothing is saved, so nothing is waiting/)).toBeInTheDocument();
    expect(companions.getByText("No chain saved")).toBeInTheDocument();
    expect(companions.queryByRole("button", { name: "Remove" })).toBeNull();
    expect(companions.getByRole("button", { name: "Save" })).toBeDisabled();
    fireEvent.click(companions.getByRole("button", { name: "Use the recommended chain" }));
    expect((companions.getByLabelText("Model for entry 3") as HTMLInputElement).value).toBe("anthropic/claude-haiku-5.5");
    expect((companions.getByLabelText("Provider for entry 2") as HTMLSelectElement).value).toBe("openai-codex");
    expect(writes(calls)).toHaveLength(0);
  });

  it("saving sends the chain and delegation in Hermes' provider words, with CSRF, and shows the answer", async () => {
    const calls = stub(({ method, url, body }) => {
      if (method === "PUT" && url === "/v1/owner/models/companions") {
        expect(body).toEqual({ chain: [SONNET, LUNA, HAIKU], delegation: { provider: "openrouter", model: "vendor/small" } });
        return json(COMPANIONS({ desired: { ...SAVED, delegation: { provider: "openrouter", model: "vendor/small" } }, pending: 1, trips: [trip({ state: "pending" })] }));
      }
      return undefined;
    });
    renderPage();
    const companions = await section();
    fireEvent.click(companions.getByRole("button", { name: "Use the recommended chain" }));
    fireEvent.click(companions.getByRole("button", { name: "+ Set a delegation model" }));
    fireEvent.change(companions.getByLabelText("Delegation provider"), { target: { value: "openrouter" } });
    fireEvent.change(companions.getByLabelText("Delegation model"), { target: { value: "vendor/small" } });
    fireEvent.click(companions.getByRole("button", { name: "Save" }));
    expect(await companions.findByText(/Saved. Nothing was restarted/)).toBeInTheDocument();
    expect(await companions.findByText(/1 of 1 companion is not on the saved chain yet/)).toBeInTheDocument();
    const put = writes(calls)[0]!;
    expect(put.method).toBe("PUT");
    expect(put.headers.get("x-csrf-token")).toBe("csrf-value");
    expect(writes(calls)).toHaveLength(1);
  });

  it("Remove forgets the saved chain, and a refusal from the server is said in words", async () => {
    let step = 0;
    const calls = stub(({ method, url }) => {
      if (method === "DELETE" && url === "/v1/owner/models/companions") return json(COMPANIONS());
      if (method === "PUT" && url === "/v1/owner/models/companions") { step += 1; return json({ error: "INVALID_REQUEST", reason: "bad_provider" }, 400); }
      return undefined;
    }, { companions: COMPANIONS({ desired: SAVED }) });
    renderPage();
    const companions = await section();
    fireEvent.change(companions.getByLabelText("Model for entry 1"), { target: { value: "claude-opus-5-5" } });
    fireEvent.click(companions.getByRole("button", { name: "Save" }));
    expect(await companions.findByRole("alert")).toHaveTextContent(/cannot be used for companions/i);
    expect(step).toBe(1);
    fireEvent.click(companions.getByRole("button", { name: "Remove" }));
    expect(await companions.findByText(/Removed. Companions keep what they run/)).toBeInTheDocument();
    expect(companions.getByText("Nothing saved")).toBeInTheDocument();
    expect(writes(calls).map((c) => c.method)).toEqual(["PUT", "DELETE"]);
  });

  it("a saved chain that is not valid in the database is said so", async () => {
    stub(() => undefined, { companions: COMPANIONS({ desiredProblem: "saved_chain_invalid", trips: [trip({ state: "refused_invalid", reason: "saved_chain_invalid" })], pending: 1 }) });
    renderPage();
    const companions = await section();
    expect(await companions.findByText(/saved in the database is not valid/)).toBeInTheDocument();
    expect(companions.getAllByText("Refused: the saved chain is not valid").length).toBeGreaterThan(0);
  });

  it("the Companions and agents group points at the Companions section instead of saying nothing can be changed", async () => {
    stub(() => undefined, { functions: FUNCTIONS([fn({ task: "companion", label: "Companion chat and scheduled messages", group: "agents", editable: false, allowedRunners: [], where: "Each companion's own profile.", chain: null, source: "unknown" })]) });
    renderPage();
    expect(await screen.findByText(/saved in the Companions section below/)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/not built yet/i);
  });
});
