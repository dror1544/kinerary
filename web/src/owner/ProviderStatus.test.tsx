import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import OwnerApp from "./OwnerApp";
import type { ProviderStatus, ProviderStatusEntry } from "./provider-status-api";

/** Provider status on the Models page (docs/specs/sprint-10/x-owner-f6-provider-status-alerts.md, section 7), over a mocked API. */

type Call = { method: string; url: string; headers: Headers };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

const provider = (over: Record<string, unknown> = {}) => ({
  id: "anthropic", label: "Anthropic", kind: "api_key", writable: true, configured: true, source: "saved", hint: "abcd", changedAt: null, changedBy: null,
  status: { available: true, source: "saved", checkedAt: "2026-12-19T09:00:00Z" }, help: "Create a key in the Anthropic console.", ...over,
});
const PROVIDERS = {
  credentialStore: "ready",
  providers: [
    provider(),
    provider({ id: "openrouter", label: "OpenRouter", hint: "wxyz", help: "Create a key at openrouter.ai." }),
    provider({ id: "claude_cli", label: "Claude CLI", kind: "oauth_token", help: "Run claude setup-token and paste the token." }),
    provider({ id: "codex_cli", label: "Codex", kind: "login", writable: false, configured: false, source: "environment", help: "Log in on the relay host." }),
  ],
};
const entry = (over: Partial<ProviderStatusEntry> = {}): ProviderStatusEntry => ({
  id: "anthropic", label: "Anthropic", known: true, credential: { configured: true, source: "saved" },
  check: { outcome: "accepted", checkedAt: ago(120), by: "daily" }, credit: null, lastFailure: null,
  lastDay: { calls: 0, failed: 0, backupCalls: 0, backupRate: null }, ...over,
});
const STATUS = (providers: ProviderStatusEntry[], over: Partial<ProviderStatus> = {}): ProviderStatus => ({ checksEnabled: true, generatedAt: new Date().toISOString(), providers, ...over });

function stub(opts: { status?: () => Response; check?: () => Response; via?: string } = {}) {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: Call = { method: init?.method ?? "GET", url: String(input), headers: new Headers(init?.headers) };
    calls.push(call);
    if (call.url === "/v1/owner/session") return json({ owner: { id: "ownr_1", username: "dror" }, via: opts.via ?? "session" });
    if (call.url === "/v1/owner/models/providers") return json(PROVIDERS);
    if (call.url === "/v1/owner/models/status" && call.method === "GET") return opts.status ? opts.status() : json(STATUS([entry()]));
    if (call.url === "/v1/owner/models/status/check" && call.method === "POST") return opts.check ? opts.check() : json(STATUS([entry()]));
    if (call.url === "/v1/owner/models/functions") return json({ runners: [], recommended: [], maxChain: 4, functions: [] });
    if (call.url === "/v1/owner/models/companions") return json({ desired: null, desiredProblem: null, recommended: [], providers: [], trips: [], pending: 0, unassigned: 0 });
    if (call.url === "/v1/owner/models/bindings") return json({ limit: 20, bindings: [] });
    return json({}, 404);
  }));
  return calls;
}
function renderPage() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={queryClient}><MemoryRouter initialEntries={["/owner/models"]}><Routes><Route path="/owner/*" element={<OwnerApp />} /></Routes></MemoryRouter></QueryClientProvider>);
}
const card = async (name: string) => within(await screen.findByRole("region", { name }));
const lines = (c: ReturnType<typeof within>) => c.queryAllByRole("listitem").map((li: HTMLElement) => li.textContent);

describe("the Models page: provider status", () => {
  beforeEach(() => { vi.unstubAllGlobals(); document.cookie = "kit_owner_csrf=csrf-value; Path=/"; });
  afterEach(() => { vi.useRealTimers(); });

  it("gives a healthy provider with a recent accepted check one calm line, and a provider with nothing to say none", async () => {
    stub();
    renderPage();
    const anthropic = await card("Anthropic");
    await waitFor(() => expect(lines(anthropic)).toEqual(["Key accepted, checked 2 hours ago"]));
    expect(anthropic.getByText("Key accepted, checked 2 hours ago").closest("li")).toHaveClass("provider-line-calm");
    expect(lines(await card("OpenRouter"))).toEqual([]);
    const text = document.body.textContent ?? "";
    expect(text).not.toMatch(/not reported|\bn\/a\b|\bnone\b/i);
  });

  it("shows a refused key in the danger style and nothing else in that style", async () => {
    stub({ status: () => json(STATUS([entry({ check: { outcome: "rejected", checkedAt: ago(5), by: "owner" } }), entry({ id: "openrouter", label: "OpenRouter" })])) });
    renderPage();
    const anthropic = await card("Anthropic");
    const line = await anthropic.findByText("Key refused, checked 5 minutes ago");
    expect(line.closest("li")).toHaveClass("provider-line-danger");
    expect(document.querySelectorAll(".provider-line-danger")).toHaveLength(1);
  });

  it("says a usage limit in words, with the time, in the warning style and not the danger style", async () => {
    stub({ status: () => json(STATUS([entry({ lastFailure: { outcome: "rate_limited", at: new Date().toISOString(), service: "relay.interpret" } })])) });
    renderPage();
    const anthropic = await card("Anthropic");
    const line = await anthropic.findByText(/Last failed call: usage limit reached, today \d\d:\d\d/);
    expect(line.closest("li")).toHaveClass("provider-line-warn");
    expect(document.querySelector(".provider-line-danger")).toBeNull();
    expect(document.body.textContent).not.toContain("rate_limited");
  });

  it("shows the credit left and the backup share on one line, and an unreachable provider as a muted warning", async () => {
    stub({ status: () => json(STATUS([entry({
      check: { outcome: "unreachable", checkedAt: ago(30), by: "daily" }, credit: { remainingUsd: 12.4, checkedAt: ago(30) },
      lastDay: { calls: 412, failed: 3, backupCalls: 9, backupRate: 0.0218 },
    })])) });
    renderPage();
    const anthropic = await card("Anthropic");
    await waitFor(() => expect(lines(anthropic)).toEqual([
      "Could not reach the provider, checked 30 minutes ago",
      "Stepped in as the backup on 2% of its 412 calls in the last 24 hours · Left on this key: $12.40",
    ]));
    expect(document.querySelector(".provider-line-danger")).toBeNull();
  });

  it("lists a provider the page has no card for, under its own name, only when it has something to say", async () => {
    stub({ status: () => json(STATUS([
      entry(),
      entry({ id: "mystery", label: "mystery", known: false, check: null, lastFailure: { outcome: "timed_out", at: ago(10), service: "relay.vision" } }),
      entry({ id: "quiet", label: "quiet", known: false, check: null }),
    ])) });
    renderPage();
    const other = await card("mystery");
    expect(await other.findByText(/Last failed call: timed out/)).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "quiet" })).not.toBeInTheDocument();
  });

  it("says in one quiet sentence that the status could not be loaded, and leaves the cards working", async () => {
    stub({ status: () => json({ error: "boom" }, 500) });
    renderPage();
    expect(await screen.findByText("Provider status could not be loaded.")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(await card("Anthropic")).toBeTruthy();
  });

  it("says once that the daily check is off when it is, and still offers the button", async () => {
    stub({ status: () => json(STATUS([entry({ check: null })], { checksEnabled: false })) });
    renderPage();
    expect(await screen.findByText(/Daily key checks are off/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Check keys now" })).toBeInTheDocument();
  });

  it("shows 'Check keys now' to a signed-in session only", async () => {
    stub({ via: "key" });
    renderPage();
    await card("Anthropic");
    await waitFor(() => expect(screen.getByText(/Key accepted/)).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: "Check keys now" })).not.toBeInTheDocument();
  });

  it("checks the keys with one POST and the CSRF header, is disabled while it runs, and shows the new answer without a reload", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const calls = stub();
    const original = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === "/v1/owner/models/status/check") { await gate; }
      return (original as typeof fetch)(input, init);
    }));
    renderPage();
    const button = await screen.findByRole("button", { name: "Check keys now" });
    fireEvent.click(button);
    await waitFor(() => expect(screen.getByRole("button", { name: "Checking…" })).toBeDisabled());
    release();
    await waitFor(() => expect(screen.getByRole("button", { name: "Check keys now" })).toBeEnabled());
    const posts = calls.filter((c) => c.method === "POST");
    expect(posts).toHaveLength(1);
    expect(posts[0]!.headers.get("X-CSRF-Token")).toBe("csrf-value");
  });

  it("says a check made a moment ago in words, and that keys cannot be checked without key storage", async () => {
    stub({ check: () => json({ error: "too_soon" }, 429) });
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Check keys now" }));
    expect(await screen.findByText("Checked a moment ago. Try again in half a minute.")).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("too_soon");
    vi.unstubAllGlobals();
    stub({ check: () => json({ error: "unavailable" }, 503) });
    fireEvent.click(screen.getByRole("button", { name: "Check keys now" }));
    expect(await screen.findByText("Keys cannot be checked here: no key storage is set up.")).toBeInTheDocument();
  });

  it("reads the status again every 30 seconds without showing a loading line", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const calls = stub();
    renderPage();
    await screen.findByText("Key accepted, checked 2 hours ago");
    const reads = () => calls.filter((c) => c.url === "/v1/owner/models/status" && c.method === "GET").length;
    expect(reads()).toBe(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
    await waitFor(() => expect(reads()).toBe(2));
    expect(screen.queryByText(/Loading provider status/)).not.toBeInTheDocument();
    expect(screen.getByText("Key accepted, checked 2 hours ago")).toBeInTheDocument();
  });

  it("keeps the lines it has when a later read fails", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let n = 0;
    stub({ status: () => (++n === 1 ? json(STATUS([entry()])) : json({ error: "boom" }, 500)) });
    renderPage();
    await screen.findByText("Key accepted, checked 2 hours ago");
    await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
    await waitFor(() => expect(n).toBeGreaterThanOrEqual(2));
    expect(screen.getByText("Key accepted, checked 2 hours ago")).toBeInTheDocument();
  });
});
