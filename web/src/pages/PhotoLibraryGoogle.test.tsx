import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../App";

// The browser leaves the page for Google (a full page load), so the navigation is a seam a test can watch.
const navigateTo = vi.hoisted(() => vi.fn());
vi.mock("../browser-navigation", () => ({ navigateTo }));

// #699 S3b (docs/specs/sprint-9/699-user-photo-library.md, "Google Photos", AC-16 to AC-18): the Google Photos tile, its
// explanation step, the return from Google and the Google row. Every address is an example.com placeholder.
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const RAW = "RAW-SERVER-MESSAGE";
const START = "/v1/photo-connections/google/start";
// Anything a person must never see or keep: a code, a state, a token. The page only ever gets these in a URL it strips.
const SECRETS = ["STATE-sentinel-1a2b3c", "CODE-sentinel-4d5e6f", "TOKEN-sentinel-7a8b9c"];

type Connection = {
  id: string; service: "immich" | "google_photos"; serverUrl?: string | null; publicUrl?: string | null;
  state: "active" | "needs_reconnect"; isDefault: boolean; lastCheckedAt: string | null; lastErrorCode: string | null;
};
const immich = (over: Partial<Connection> = {}): Connection => ({
  id: "phc_aaaaaaaaaaaaaaaa", service: "immich", serverUrl: "https://photos.example.com", publicUrl: null, state: "active", isDefault: true,
  lastCheckedAt: "2026-11-20T10:00:00.000Z", lastErrorCode: null, ...over,
});
// A Google connection has NO serverUrl/publicUrl: the keys are absent from the answer, not null.
const google = (over: Partial<Connection> = {}): Connection => ({
  id: "phc_bbbbbbbbbbbbbbbb", service: "google_photos", state: "active", isDefault: true,
  lastCheckedAt: "2026-11-21T10:00:00.000Z", lastErrorCode: null, ...over,
});

type Call = { call: string; path: string; body?: string };
type Handler = (call: Call) => Response | Promise<Response> | undefined;

let consoleSpies: ReturnType<typeof vi.spyOn>[] = [];
beforeEach(() => {
  navigateTo.mockClear();
  document.cookie = "kit_csrf=csrf-test-token";
  consoleSpies = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => undefined));
});
afterEach(() => {
  vi.unstubAllGlobals();
  for (const spy of consoleSpies) spy.mockRestore();
  window.localStorage.clear();
  window.sessionStorage.clear();
  document.cookie = "kit_csrf=; expires=Thu, 01 Jan 1970 00:00:00 GMT";
});

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="route">{location.pathname}{location.search}</output>;
}

function mount(options: {
  list?: Connection[]; providers?: unknown; me?: Record<string, unknown>; handle?: Handler; path?: string; omitProviders?: boolean;
} = {}) {
  const calls: Call[] = [];
  const state = { list: options.list ?? [] };
  const providers = options.providers ?? { immich: true, google: true };
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const path = String(input); const method = init?.method || "GET";
    const call: Call = { call: `${method} ${path}`, path, body: init?.body as string | undefined };
    calls.push(call);
    if (path === "/v1/me") return json({ id: "user_owner", displayName: "Dana", ...(options.me ?? {}) });
    if (path === "/v1/trips") return json({ trips: [] });
    const custom = options.handle?.(call);
    if (custom) return custom;
    if (call.call === "GET /v1/photo-connections") return json(options.omitProviders ? { connections: state.list } : { connections: state.list, providers });
    return json({ error: "NOT_FOUND", message: RAW }, 404);
  }));
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}>
      <MemoryRouter initialEntries={[options.path ?? "/trips"]}><App /><LocationProbe /></MemoryRouter>
    </QueryClientProvider>,
  );
  return { calls, state };
}

const section = async () => (await screen.findByRole("heading", { name: "Photo library" })).closest("section") as HTMLElement;
const route = () => screen.getByTestId("route").textContent ?? "";

/** Nothing secret is on the page, in the route, in either storage or in any console call. */
function expectNoSecrets() {
  for (const secret of SECRETS) {
    expect(document.documentElement.innerHTML).not.toContain(secret);
    expect(route()).not.toContain(secret);
    expect(JSON.stringify({ ...window.localStorage })).not.toContain(secret);
    expect(JSON.stringify({ ...window.sessionStorage })).not.toContain(secret);
    expect(document.cookie).not.toContain(secret);
    for (const spy of consoleSpies) expect(JSON.stringify(spy.mock.calls)).not.toContain(secret);
  }
}

describe("Google Photos tile and connect step (#699 S3b, AC-16)", () => {
  it("1. providers.google true, none connected: an enabled Google tile in its own mark and colours opens an explanation step, then Continue navigates to the start URL", async () => {
    const { calls } = mount();
    const box = await section();
    const tile = box.querySelector(".photo-service-tile.photo-service-google_photos") as HTMLElement;
    expect(tile).not.toBeNull();
    expect(tile.querySelector("svg.photo-mark-google_photos")).not.toBeNull();
    expect(tile.textContent).not.toMatch(/coming soon/i);
    const connect = within(box).getByRole("button", { name: "Connect Google Photos" });
    expect(connect).toBeEnabled();
    expect(navigateTo).not.toHaveBeenCalled();
    fireEvent.click(connect);
    // The step says what Kinerary does before anything leaves the page.
    expect(await within(box).findByRole("heading", { name: "Connect Google Photos" })).toBeInTheDocument();
    expect(navigateTo).not.toHaveBeenCalled();
    const text = box.textContent ?? "";
    expect(text).toMatch(/adds .*photos to an album it makes in your Google Photos/i);
    expect(text).toMatch(/never reads or changes your own albums/i);
    expect(text).toMatch(/never deletes anything/i);
    expect(text).toMatch(/one album per trip/i);
    // Google has no share link (spec L5 / AC-18): the step says so plainly and no longer hedges ("cannot always", "unless Kinerary can make a link").
    expect(text).toMatch(/makes no share link/i);
    expect(text).toMatch(/Google does not let an app make one/i);
    expect(text).toMatch(/you can share it from there/i);
    expect(text).not.toMatch(/cannot always|unless Kinerary can make a link/i);
    // The page's opening paragraph is on screen too: it must not promise a share link for every service.
    expect(text).toMatch(/With Immich it can create a share link/i);
    expect(text).not.toMatch(/never deletes anything in your library, not even a photo later removed from a trip, and it can create a share link/i);
    expect(within(box).queryByRole("button", { name: "Connect Immich" })).toBeNull();
    // Back leaves without going anywhere.
    fireEvent.click(within(box).getByRole("button", { name: "Back" }));
    expect(within(box).getByRole("button", { name: "Connect Google Photos" })).toBeInTheDocument();
    expect(navigateTo).not.toHaveBeenCalled();
    fireEvent.click(within(box).getByRole("button", { name: "Connect Google Photos" }));
    fireEvent.click(within(box).getByRole("button", { name: "Continue" }));
    expect(navigateTo).toHaveBeenCalledTimes(1);
    // Exactly the start URL: no query, no state, no fragment, and no fetch to any google path.
    expect(navigateTo).toHaveBeenCalledWith(START);
    expect(calls.filter((c) => c.path.includes("google"))).toEqual([]);
    expectNoSecrets();
  });

  it.each([
    ["providers.google false", { immich: true, google: false }, false],
    ["no providers in the answer (an older server)", undefined, true],
    ["a malformed providers", { immich: "yes", google: 1 }, false],
  ])("1b. %s: the Google tile stays disabled and says it is coming soon, and nothing is asked of Google", async (_label, providers, omitProviders) => {
    const { calls } = mount({ providers, omitProviders });
    const box = await section();
    expect(box.textContent).toMatch(/Coming soon/);
    const connect = within(box).getByRole("button", { name: /Google Photos/ });
    expect(connect).toBeDisabled();
    fireEvent.click(connect);
    expect(navigateTo).not.toHaveBeenCalled();
    expect(calls.filter((c) => c.path.includes("google"))).toEqual([]);
  });

  it("1c. a connected Google row has no Google tile beside it, and Immich is still offered", async () => {
    mount({ list: [google()] });
    const box = await section();
    expect(await within(box).findByText("Connected")).toBeInTheDocument();
    expect(box.querySelector(".photo-service-tile.photo-service-google_photos")).toBeNull();
    expect(within(box).getByRole("button", { name: "Connect Immich" })).toBeInTheDocument();
  });
});

describe("Google Photos row (#699 S3b)", () => {
  it("2. a Google row (no server address at all) shows its mark, Connected, last checked and the same buttons; with two connections the default chip shows on one", async () => {
    mount({ list: [immich({ isDefault: true }), google({ isDefault: false })] });
    const box = await section();
    const rows = await within(box).findAllByRole("listitem");
    expect(rows).toHaveLength(2);
    const row = rows[1]!;
    expect(row.querySelector("svg.photo-mark-google_photos")).not.toBeNull();
    expect(within(row).getByText("Google Photos")).toBeInTheDocument();
    expect(within(row).getByText("Connected")).toBeInTheDocument();
    expect(within(row).getByText(/Last checked Nov 21, 2026/)).toBeInTheDocument();
    expect(row.querySelector(".photo-address")).toBeNull();
    expect(within(row).getByRole("button", { name: "Test connection" })).toBeInTheDocument();
    expect(within(row).getByRole("button", { name: "Make default" })).toBeInTheDocument();
    expect(within(row).getByRole("button", { name: "Disconnect" })).toBeInTheDocument();
    expect(within(rows[0]!).getByText("Default")).toBeInTheDocument();
    expect(within(row).queryByText("Default")).toBeNull();
  });

  it("2b. Test, Make default and Disconnect go through the same routes as Immich; not_supported keeps today's sentence", async () => {
    const { calls, state } = mount({
      list: [immich({ isDefault: true }), google({ isDefault: false })],
      handle: (call) => {
        if (call.call === "POST /v1/photo-connections/phc_bbbbbbbbbbbbbbbb/test") return json({ connection: google({ isDefault: false }), check: { ok: false, error: "not_supported", message: RAW } });
        if (call.call === "PUT /v1/photo-connections/phc_bbbbbbbbbbbbbbbb/default") { state.list = [immich({ isDefault: false }), google({ isDefault: true })]; return json({ connection: state.list[1] }); }
        if (call.call === "DELETE /v1/photo-connections/phc_bbbbbbbbbbbbbbbb") { state.list = [immich({ isDefault: true })]; return json({ disconnected: true, connections: state.list }); }
        return undefined;
      },
    });
    const box = await section();
    const row = (await within(box).findAllByRole("listitem"))[1]!;
    fireEvent.click(within(row).getByRole("button", { name: "Test connection" }));
    expect(await within(box).findByText("This library cannot be tested yet.", { selector: "[role=status]" })).toBeInTheDocument();
    fireEvent.click(within(row).getByRole("button", { name: "Make default" }));
    await waitFor(() => expect(calls).toContainEqual(expect.objectContaining({ call: "PUT /v1/photo-connections/phc_bbbbbbbbbbbbbbbb/default" })));
    fireEvent.click(await within(box).findAllByRole("button", { name: "Disconnect" }).then((all) => all[1]!));
    const confirm = within(box).getByRole("group", { name: "Confirm disconnect" });
    expect(confirm.textContent).toMatch(/Disconnect Google Photos\?/);
    expect(confirm.textContent).toMatch(/Nothing in your library is touched/);
    expect(confirm.textContent).not.toMatch(/\bkey\b/i);
    fireEvent.click(within(confirm).getByRole("button", { name: "Confirm disconnect" }));
    await waitFor(() => expect(within(box).queryAllByRole("listitem")).toHaveLength(1));
    expect(calls.filter((c) => c.call.startsWith("DELETE")).map((c) => c.call)).toEqual(["DELETE /v1/photo-connections/phc_bbbbbbbbbbbbbbbb"]);
    // The providers answer stayed: the Google tile is offered again.
    expect(await within(box).findByRole("button", { name: "Connect Google Photos" })).toBeEnabled();
    expect(document.body.textContent).not.toContain(RAW);
  });

  it("2c. Test that passes says so in words that name no key", async () => {
    mount({
      list: [google()],
      handle: (call) => call.call === "POST /v1/photo-connections/phc_bbbbbbbbbbbbbbbb/test" ? json({ connection: google(), check: { ok: true } }) : undefined,
    });
    const box = await section();
    fireEvent.click(await within(box).findByRole("button", { name: "Test connection" }));
    const verdict = await within(box).findByText(/^Google Photos answered/, { selector: "[role=status]" });
    expect(verdict.textContent).not.toMatch(/key/i);
  });

  it("3. needs_reconnect: says so without the word key, and Reconnect navigates to the same start URL, with no form", async () => {
    mount({ list: [google({ state: "needs_reconnect", lastErrorCode: "invalid_grant" })] });
    const box = await section();
    const note = await within(box).findByText(/needs reconnecting/i);
    expect(note.textContent).not.toMatch(/\bkey\b/i);
    expect(box.textContent).not.toContain("invalid_grant");
    fireEvent.click(within(box).getByRole("button", { name: "Reconnect" }));
    expect(navigateTo).toHaveBeenCalledTimes(1);
    expect(navigateTo).toHaveBeenCalledWith(START);
    expect(within(box).queryByLabelText("Server address")).toBeNull();
  });
});

describe("The return from Google (#699 S3b)", () => {
  it("4. ?photo=google_connected: a plain status line, the connection shown, and the query is gone without a reload", async () => {
    const { calls } = mount({ list: [google()], path: "/trips?photo=google_connected" });
    const box = await section();
    const status = await within(box).findByText(/Google Photos is connected/, { selector: "[role=status]" });
    expect(status).toBeInTheDocument();
    expect(await within(box).findByText("Connected")).toBeInTheDocument();
    await waitFor(() => expect(route()).toBe("/trips"));
    // The line outlives the strip.
    expect(within(box).getByText(/Google Photos is connected/)).toBeInTheDocument();
    expect(calls.filter((c) => c.call === "GET /v1/photo-connections").length).toBeGreaterThanOrEqual(1);
    expectNoSecrets();
  });

  it.each([
    ["google_denied", /^You did not allow Kinerary to use Google Photos/],
    ["state_invalid", /^That Google sign-in expired or was already used/],
    ["token_exchange_failed", /^Google did not finish connecting/],
    ["google_not_configured", /^Google Photos is not set up on this site yet/],
    ["rate_limited", /^Too many attempts/],
    // The codes the control plane actually sends (S3a): each has its own plain sentence, never the raw code.
    ["access_denied", /^You did not allow Kinerary to use Google Photos/],
    ["google_refused", /^Google did not finish connecting/],
    ["code_rejected", /^Google did not finish connecting/],
    ["exchange_failed", /^Google did not finish connecting/],
    ["no_refresh_token", /^Google did not give Kinerary lasting access/],
    ["scope_missing", /^Kinerary needs all three permissions/],
    ["not_signed_in", /^Sign in first/],
    ["not_configured", /^Google Photos is not set up on this site yet/],
    ["something_new", /^Google Photos could not be connected\. Please try again\.$/],
  ])("5. ?photo=google_error&code=%s: one plain sentence in a status line, the raw code never shown, the query removed", async (code, sentence) => {
    mount({ path: `/trips?photo=google_error&code=${code}` });
    const box = await section();
    const status = await within(box).findByRole("status");
    expect(status.textContent).toMatch(sentence);
    await waitFor(() => expect(route()).toBe("/trips"));
    expect(document.body.textContent).not.toContain(code);
    expect(document.body.textContent).not.toContain(RAW);
    // The tile is still there to try again.
    expect(within(box).getByRole("button", { name: "Connect Google Photos" })).toBeEnabled();
    expectNoSecrets();
  });

  it("5b. a code that carries a secret or markup is never shown, stored or logged, and every other parameter is kept", async () => {
    mount({ path: `/trips?keep=1&photo=google_error&code=${SECRETS[1]}&state=${SECRETS[0]}&scope=${SECRETS[2]}` });
    const box = await section();
    expect((await within(box).findByRole("status")).textContent).toBe("Google Photos could not be connected. Please try again.");
    // The server's redirect carries only `photo` and `code`, but an OAuth return's own names are dropped from a URL we keep too.
    await waitFor(() => expect(route()).toBe("/trips?keep=1"));
    expectNoSecrets();
  });

  it("5c. any other value of ?photo= changes nothing: no status line, and the URL is left alone", async () => {
    mount({ path: "/trips?photo=other&code=google_denied" });
    const box = await section();
    await within(box).findByRole("button", { name: "Connect Google Photos" });
    expect(within(box).queryByRole("status")).toBeNull();
    expect(route()).toBe("/trips?photo=other&code=google_denied");
  });

  it("6. on the new dashboard the section is in a panel: coming back from Google opens it, shows the line and strips the query", async () => {
    mount({ me: { ui: { dashboardV2: true } }, list: [google()], path: "/trips?photo=google_connected" });
    const dialog = await screen.findByRole("dialog", { name: "Photo library" });
    expect(await within(dialog).findByText(/Google Photos is connected/, { selector: "[role=status]" })).toBeInTheDocument();
    expect(await within(dialog).findByText("Connected")).toBeInTheDocument();
    await waitFor(() => expect(route()).toBe("/trips"));
    expect(within(dialog).getByText(/Google Photos is connected/)).toBeInTheDocument();
  });

  it("6b. on the new dashboard without a return the panel stays closed", async () => {
    mount({ me: { ui: { dashboardV2: true } } });
    expect(await screen.findByRole("heading", { name: "My trips" })).toBeInTheDocument();
    await screen.findByRole("complementary", { name: "Your services" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("The services card on the new dashboard (#699 S3b)", () => {
  const services = async () => screen.findByRole("complementary", { name: "Your services" });

  it("7. providers.google true and not connected: a Google tile that opens the panel; false: the Soon tile as before", async () => {
    mount({ me: { ui: { dashboardV2: true } } });
    const card = await services();
    const tile = await within(card).findByRole("button", { name: /^Google Photos/ });
    expect(tile).toHaveTextContent("Not connected");
    expect(card).not.toHaveTextContent("Soon");
    fireEvent.click(tile);
    const dialog = await screen.findByRole("dialog", { name: "Photo library" });
    expect(await within(dialog).findByRole("button", { name: "Connect Google Photos" })).toBeEnabled();
  });

  it("7b. providers.google false: the Google tile is the plain Soon tile, not a button", async () => {
    mount({ me: { ui: { dashboardV2: true } }, providers: { immich: true, google: false } });
    const card = await services();
    expect(await within(card).findByText("Soon")).toBeInTheDocument();
    expect(within(card).queryByRole("button", { name: /^Google Photos/ })).toBeNull();
  });

  it("7c. a connected Google Photos is an On tile with its host-less line; one that needs reconnecting needs attention", async () => {
    mount({ me: { ui: { dashboardV2: true } }, list: [google()] });
    const card = await services();
    const tile = await within(card).findByRole("button", { name: /^Google Photos/ });
    expect(tile).toHaveTextContent("Connected");
    expect(tile).toHaveTextContent("On");
  });

  it("7d. a Google connection that needs reconnecting is a tile that needs attention", async () => {
    mount({ me: { ui: { dashboardV2: true } }, list: [google({ state: "needs_reconnect" })] });
    const card = await services();
    const tile = await within(card).findByRole("button", { name: /^Google Photos/ });
    expect(tile).toHaveTextContent("Reconnect");
  });
});
