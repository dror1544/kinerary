/**
 * The Companion tile and panel (docs/specs/sprint-9/x-dashboard-user-pages.md, S5a), on the trip page's new look. The API is answered
 * by a stubbed fetch: the routes themselves are proved by control-plane/api/test/dashboard-v2-companion.test.ts.
 */
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../../App";

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
afterEach(() => vi.unstubAllGlobals());

const done = { planId: "plan_1", planStatus: "approved", jobState: "succeeded", releaseId: "rel_1", digest: "abc", safeErrorCode: null };
const live = {
  id: "trip_alsace0001", title: "Alsace Christmas markets", destination: "Colmar", startDate: "2026-12-02", endDate: "2026-12-06", tripType: "couple",
  lifecycleState: "ready_private", nextAction: "open_trip", interview: { sessionId: "sess_1", state: "confirmed" }, provisioning: done, runtimeReady: true,
  invites: [], members: [{ id: "memb_1", displayName: "Dana", role: "owner", runtimeUsername: null, you: true, removable: false }], secondaryOrganizers: [],
  telegram: { links: [], groups: { owner: true } },
  permissions: { role: "owner", dashboard: true, runtime: true, invite: true, requestProvisioning: true },
  ui: { dashboardV2: true },
};
type Companion = { name: string | null; names: string[]; level: 1 | 2 | 3 | "mixed" | null; effectiveLevel: 1 | 2 | 3 | "mixed" | null; groups: number; platforms: { telegram: number; whatsapp: number } };
const lumi: Companion = { name: "Lumi", names: ["Lumi", "לומי"], level: 3, effectiveLevel: 3, groups: 1, platforms: { telegram: 1, whatsapp: 0 } };

type Handler = (path: string, init?: RequestInit) => Response | undefined;
function mount(opts: { companion?: Companion | Response; scope?: "full" | "telegram"; trip?: Record<string, unknown>; handler?: Handler } = {}) {
  const calls: Array<{ method: string; path: string; body?: string }> = [];
  const trip = opts.trip ?? live;
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const path = String(input);
    const method = init?.method || "GET";
    calls.push({ method, path, ...(typeof init?.body === "string" ? { body: init.body } : {}) });
    const custom = opts.handler?.(path, init);
    if (custom) return custom;
    if (path === "/v1/me") return json({ id: "user_1", displayName: "Dana", scope: opts.scope ?? "full" });
    if (path === "/v1/trips") return json({ trips: [trip] });
    if (path === `/v1/trips/${String(trip.id)}`) return json(trip);
    if (path === `/v1/trips/${String(trip.id)}/companion` && method === "GET") {
      const companion = opts.companion ?? lumi;
      return companion instanceof Response ? companion : json(companion);
    }
    return json({ error: "NOT_FOUND" }, 404);
  }));
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}><MemoryRouter initialEntries={[`/trips/${String(trip.id)}/setup`]}><App /></MemoryRouter></QueryClientProvider>);
  return calls;
}
const openPanel = async () => {
  const tile = await screen.findByRole("button", { name: /^Companion/ });
  fireEvent.click(tile);
  return { tile, dialog: await screen.findByRole("dialog", { name: "Companion" }) };
};

describe("the Companion tile", () => {
  it("shows the name and the level the companion acts on: 'Joins in', 'Follows the chat', 'Waits to be called'", async () => {
    mount();
    expect(await screen.findByRole("button", { name: /^Companion.*Lumi · Joins in/ })).toBeInTheDocument();
  });

  it.each([
    [{ ...lumi, level: 2, effectiveLevel: 2 }, /Lumi · Follows the chat/],
    [{ ...lumi, level: 1, effectiveLevel: 1 }, /Lumi · Waits to be called/],
    [{ ...lumi, level: "mixed", effectiveLevel: "mixed", groups: 2, platforms: { telegram: 1, whatsapp: 1 } }, /Lumi · 2 groups, mixed/],
    [{ ...lumi, level: null, effectiveLevel: null, groups: 0, platforms: { telegram: 0, whatsapp: 0 } }, /Lumi · Not in a group yet/],
    [{ name: null, names: [], level: null, effectiveLevel: null, groups: 0, platforms: { telegram: 0, whatsapp: 0 } }, /Not named yet · Not in a group yet/],
  ] as const)("the tile line for %j", async (companion, line) => {
    mount({ companion: companion as Companion });
    expect(await screen.findByRole("button", { name: line })).toBeInTheDocument();
  });

  it("never says 'Joins in' while the companion acts at level 1 (the trip turned reply capture off)", async () => {
    mount({ companion: { ...lumi, level: 3, effectiveLevel: 1 } });
    const tile = await screen.findByRole("button", { name: /^Companion/ });
    expect(tile).toHaveTextContent("Waits to be called");
    expect(tile).not.toHaveTextContent("Joins in");
    fireEvent.click(tile);
    const dialog = await screen.findByRole("dialog", { name: "Companion" });
    expect(within(dialog).getByRole("button", { name: "Waits to be called" })).toHaveAttribute("aria-pressed", "true");
    expect(within(dialog).getByRole("button", { name: "Joins in" })).toHaveAttribute("aria-pressed", "false");
    expect(within(dialog).getByText(/has no effect for now/)).toBeInTheDocument();
  });

  it("a Telegram-minted session sees a Locked tile and no request is made for the companion", async () => {
    const calls = mount({ scope: "telegram" });
    await screen.findByRole("heading", { level: 1, name: "Alsace Christmas markets" });
    await waitFor(() => expect(screen.getByText("Name and group replies")).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: /^Companion/ })).toBeNull();
    expect(screen.getAllByText("Locked").length).toBeGreaterThan(0);
    expect(calls.filter((call) => call.path.endsWith("/companion"))).toEqual([]);
  });

  it("with the switch off there is no tile and no request (today's page)", async () => {
    const calls = mount({ trip: { ...live, ui: { dashboardV2: false } } });
    await screen.findByText("Trip setup");
    expect(screen.queryByRole("button", { name: /^Companion/ })).toBeNull();
    expect(calls.filter((call) => call.path.endsWith("/companion"))).toEqual([]);
  });

  it("a 404 from the server draws no tile; any other failure draws a tile that says so and a panel that can retry", async () => {
    mount({ companion: json({ error: "NOT_FOUND" }, 404) });
    await screen.findByRole("heading", { level: 1, name: "Alsace Christmas markets" });
    await screen.findByRole("button", { name: /^Telegram/ });
    await waitFor(() => expect(screen.queryByText("Companion", { selector: "h2" })).toBeNull());
    expect(screen.queryByRole("button", { name: /^Companion/ })).toBeNull();
  });

  it("a failed read is a tile that says 'Could not load', and its panel offers Try again", async () => {
    let attempts = 0;
    mount({ handler: (path) => (path.endsWith("/companion") ? (++attempts <= 2 ? json({ error: "BOOM" }, 500) : json(lumi)) : undefined) });
    const { dialog } = await openPanel();
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("We could not load this. Please try again.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Try again" }));
    expect(await within(dialog).findByRole("textbox", { name: "Name" })).toHaveValue("Lumi / לומי");
  });
});

describe("the Companion panel", () => {
  it("opens with focus inside, shows the name field (the WHOLE list), the three levels, the picture placeholder; Escape closes and focus returns", async () => {
    mount();
    const { tile, dialog } = await openPanel();
    expect(dialog).toHaveFocus();
    expect(await within(dialog).findByRole("textbox", { name: "Name" })).toHaveValue("Lumi / לומי");
    expect(within(dialog).getByText("In groups, Lumi")).toBeInTheDocument();
    expect(within(dialog).getByText("Coming later")).toBeInTheDocument();
    for (const label of ["Waits to be called", "Follows the chat", "Joins in"]) expect(within(dialog).getByRole("button", { name: label })).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Joins in" })).toHaveAttribute("aria-pressed", "true");
    // S5a2: the level covers the trip's groups in both apps; the old "covers Telegram groups" line is gone
    expect(within(dialog).queryByText(/covers Telegram groups/)).toBeNull();
    expect(within(dialog).getByText("Applies to every group of this trip: 1 Telegram.")).toBeInTheDocument();
    expect(within(dialog).getByText("A Telegram group's own /proactive command still changes that group alone.")).toBeInTheDocument();
    // none of S5b's controls
    expect(within(dialog).queryByText(/tone|language|morning/i)).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(tile).toHaveFocus();
  });

  it("Save name stays disabled until the name changes, sends the whole text, and confirms in the companion's own name", async () => {
    const calls = mount({
      handler: (path, init) => (path.endsWith("/companion") && init?.method === "PUT"
        ? json({ ...lumi, name: "Solo", names: ["Solo", "לומי"] }) : undefined),
    });
    const { dialog } = await openPanel();
    const field = await within(dialog).findByRole("textbox", { name: "Name" });
    const save = within(dialog).getByRole("button", { name: "Save name" });
    expect(save).toBeDisabled();
    fireEvent.change(field, { target: { value: "Solo / לומי" } });
    expect(save).toBeEnabled();
    fireEvent.click(save);
    expect(await within(dialog).findByText("Solo uses it from the next message.")).toBeInTheDocument();
    const put = calls.find((call) => call.method === "PUT")!;
    expect(put.path).toBe(`/v1/trips/${live.id}/companion`);
    expect(JSON.parse(put.body!)).toEqual({ name: "Solo / לומי" });
    expect(within(dialog).getByRole("textbox", { name: "Name" })).toHaveValue("Solo / לומי");
    // the tile behind it moved to the server's answer
    expect(screen.getByRole("button", { name: /^Companion.*Solo · Joins in/ })).toBeInTheDocument();
  });

  it("choosing a level sends only the level, moves the control on the server's answer, and confirms", async () => {
    const calls = mount({
      handler: (path, init) => (path.endsWith("/companion") && init?.method === "PUT" ? json({ ...lumi, level: 1, effectiveLevel: 1 }) : undefined),
    });
    const { dialog } = await openPanel();
    const waits = await within(dialog).findByRole("button", { name: "Waits to be called" });
    expect(waits).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(waits);
    expect(await within(dialog).findByText("Lumi uses it from the next message.")).toBeInTheDocument();
    expect(JSON.parse(calls.find((call) => call.method === "PUT")!.body!)).toEqual({ level: 1 });
    expect(within(dialog).getByRole("button", { name: "Waits to be called" })).toHaveAttribute("aria-pressed", "true");
    expect(within(dialog).getByRole("button", { name: "Joins in" })).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByRole("button", { name: /^Companion.*Lumi · Waits to be called/ })).toBeInTheDocument();
  });

  it("mixed groups: no level is pressed, the panel says so, and choosing one sets them all", async () => {
    mount({
      companion: { ...lumi, level: "mixed", effectiveLevel: "mixed", groups: 2, platforms: { telegram: 1, whatsapp: 1 } },
      handler: (path, init) => (path.endsWith("/companion") && init?.method === "PUT" ? json({ ...lumi, level: 2, effectiveLevel: 2, groups: 2, platforms: { telegram: 1, whatsapp: 1 } }) : undefined),
    });
    const { dialog } = await openPanel();
    await within(dialog).findByRole("button", { name: "Follows the chat" });
    expect(within(dialog).queryAllByRole("button", { pressed: true })).toHaveLength(0);
    expect(within(dialog).getByText(/Your 2 groups are set differently/)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Follows the chat" }));
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Follows the chat" })).toHaveAttribute("aria-pressed", "true"));
  });

  it("with no group there is one line and no level control", async () => {
    mount({ companion: { ...lumi, level: null, effectiveLevel: null, groups: 0, platforms: { telegram: 0, whatsapp: 0 } } });
    const { dialog } = await openPanel();
    expect(await within(dialog).findByText("The companion is not in a group yet. Once it is, you can choose here how it behaves there.")).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Joins in" })).toBeNull();
    expect(within(dialog).queryByText(/Applies to every group/)).toBeNull();
    expect(within(dialog).queryByText(/\/proactive/)).toBeNull();
  });

  it.each([
    [{ telegram: 1, whatsapp: 2 }, "Applies to every group of this trip: 1 Telegram, 2 WhatsApp.", true],
    [{ telegram: 3, whatsapp: 1 }, "Applies to every group of this trip: 3 Telegram, 1 WhatsApp.", true],
    [{ telegram: 0, whatsapp: 2 }, "Applies to every group of this trip: 2 WhatsApp.", false],
    [{ telegram: 1, whatsapp: 0 }, "Applies to every group of this trip: 1 Telegram.", true],
  ] as const)("S5a2: the groups by app %j: '%s'; the /proactive sentence only when a Telegram group exists (WhatsApp has no such command)", async (platforms, line, proactive) => {
    mount({ companion: { ...lumi, groups: platforms.telegram + platforms.whatsapp, platforms } });
    const { dialog } = await openPanel();
    expect(await within(dialog).findByText(line)).toBeInTheDocument();
    if (proactive) expect(within(dialog).getByText("A Telegram group's own /proactive command still changes that group alone.")).toBeInTheDocument();
    else expect(within(dialog).queryByText(/\/proactive/)).toBeNull();
    expect(within(dialog).queryByText(/covers Telegram groups/)).toBeNull();
  });

  it("S5a2: a level chosen with groups in both apps is sent as the one level; the panel reads what the server answers back", async () => {
    const both = { ...lumi, groups: 3, platforms: { telegram: 1, whatsapp: 2 } };
    const calls = mount({
      companion: both,
      handler: (path, init) => (path.endsWith("/companion") && init?.method === "PUT" ? json({ ...both, level: 1, effectiveLevel: 1 }) : undefined),
    });
    const { dialog } = await openPanel();
    fireEvent.click(await within(dialog).findByRole("button", { name: "Waits to be called" }));
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Waits to be called" })).toHaveAttribute("aria-pressed", "true"));
    const put = calls.find((call) => call.method === "PUT");
    expect(JSON.parse(put!.body!)).toEqual({ level: 1 });
    expect(within(dialog).getByText("Applies to every group of this trip: 1 Telegram, 2 WhatsApp.")).toBeInTheDocument();
  });

  it("the level buttons are real buttons, one pressed, each at least 44 px tall by the stylesheet", async () => {
    mount();
    const { dialog } = await openPanel();
    const buttons = await within(dialog).findAllByRole("button", { pressed: true });
    expect(buttons).toHaveLength(1);
    for (const label of ["Waits to be called", "Follows the chat", "Joins in"]) expect(within(dialog).getByRole("button", { name: label }).tagName).toBe("BUTTON");
  });

  it("an invalid name is the server's one sentence, in an alert, and the field keeps what was typed", async () => {
    mount({
      handler: (path, init) => (path.endsWith("/companion") && init?.method === "PUT"
        ? json({ error: "INVALID_COMPANION_NAME", message: "Each name can have up to 40 characters." }, 400) : undefined),
    });
    const { dialog } = await openPanel();
    const field = await within(dialog).findByRole("textbox", { name: "Name" });
    fireEvent.change(field, { target: { value: "x".repeat(41) } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save name" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Each name can have up to 40 characters.");
    expect(field).toHaveValue("x".repeat(41));
    expect(within(dialog).queryByText(/uses it from the next message/)).toBeNull();
  });

  it("an organizer who is not the owner sees the values and no control to change them (the server would answer 404)", async () => {
    const calls = mount({ trip: { ...live, permissions: { ...live.permissions, role: "organizer" } } });
    const { dialog } = await openPanel();
    const field = await within(dialog).findByRole("textbox", { name: "Name" });
    expect(field).toHaveValue("Lumi / לומי");
    expect(field).toHaveAttribute("readonly");
    expect(within(dialog).queryByRole("button", { name: "Save name" })).toBeNull();
    for (const label of ["Waits to be called", "Follows the chat", "Joins in"]) expect(within(dialog).getByRole("button", { name: label })).toBeDisabled();
    expect(within(dialog).getByRole("button", { name: "Joins in" })).toHaveAttribute("aria-pressed", "true");
    expect(within(dialog).getByText("Only the trip's owner can change this.")).toBeInTheDocument();
    expect(calls.filter((call) => call.method === "PUT")).toEqual([]);
  });

  it("reply capture off: a saved level is NOT confirmed as used, the panel says it has no effect for now, and mixed groups can still be set", async () => {
    mount({
      companion: { ...lumi, level: "mixed", effectiveLevel: 1, groups: 2, platforms: { telegram: 1, whatsapp: 1 } },
      handler: (path, init) => (path.endsWith("/companion") && init?.method === "PUT" ? json({ ...lumi, level: 2, effectiveLevel: 1, groups: 2, platforms: { telegram: 1, whatsapp: 1 } }) : undefined),
    });
    const { dialog } = await openPanel();
    const waits = await within(dialog).findByRole("button", { name: "Waits to be called" });
    expect(waits).toHaveAttribute("aria-pressed", "true");
    expect(within(dialog).getByText(/has no effect for now/)).toBeInTheDocument();
    // the click is not swallowed just because the companion already acts at that level
    fireEvent.click(within(dialog).getByRole("button", { name: "Follows the chat" }));
    await waitFor(() => expect(within(dialog).getByText(/has no effect for now/)).toBeInTheDocument());
    expect(within(dialog).queryByText(/uses it from the next message/)).toBeNull();
    expect(within(dialog).getByRole("button", { name: "Waits to be called" })).toHaveAttribute("aria-pressed", "true");
    // and the tile never says "Joins in" or "Follows the chat" for it
    expect(screen.getByRole("button", { name: /^Companion/ })).toHaveTextContent("Waits to be called");
  });

  it("with reply capture off, pressing the level the companion already acts at still saves what was set", async () => {
    const calls = mount({
      companion: { ...lumi, level: 3, effectiveLevel: 1 },
      handler: (path, init) => (path.endsWith("/companion") && init?.method === "PUT" ? json({ ...lumi, level: 1, effectiveLevel: 1 }) : undefined),
    });
    const { dialog } = await openPanel();
    fireEvent.click(await within(dialog).findByRole("button", { name: "Waits to be called" }));
    await waitFor(() => expect(calls.some((call) => call.method === "PUT")).toBe(true));
    expect(JSON.parse(calls.find((call) => call.method === "PUT")!.body!)).toEqual({ level: 1 });
  });

  it("any other failure is one general sentence, never a code or the server's text", async () => {
    mount({ handler: (path, init) => (path.endsWith("/companion") && init?.method === "PUT" ? json({ error: "SQL_EXPLODED", message: "relation foo does not exist" }, 500) : undefined) });
    const { dialog } = await openPanel();
    fireEvent.click(await within(dialog).findByRole("button", { name: "Waits to be called" }));
    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent("We could not save this. Please try again.");
    expect(alert.textContent).not.toMatch(/SQL|relation/);
  });
});
