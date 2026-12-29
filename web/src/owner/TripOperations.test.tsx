import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import OwnerApp from "./OwnerApp";
import TripOperations from "./TripOperations";

/** A trip's Operations section (docs/specs/sprint-10/x-owner-f7-operations.md, section 7), over a mocked API. */

type Call = { method: string; url: string; body: any };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const ID = "trip_abc12345";

const sw = (name: string, enabled: boolean, source = "default", summary = `${name} does a thing`) => ({ name, summary, surfaces: ["site"], memberVisible: true, enabled, source });
const view = (over: Record<string, unknown> = {}) => ({
  tripId: ID, state: "provisioning_failed", suspended: false, suspension: null,
  release: { id: "rel_1", revision: "abcdef0123456", status: "available" }, companion: { state: "running" },
  can: { retry: true, suspend: false, resume: false },
  switches: [sw("web_chat", true, "trip"), sw("whatsapp", false), sw("plan_change_marks", true, "all_trips"), sw("dashboard_v2", false, "new_trips")],
  ...over,
});

interface Opts { get?: () => Response; post?: (action: string, body: any) => Response }
function stub(opts: Opts = {}) {
  const calls: Call[] = [];
  let current = opts.get ? null : view();
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url, body });
    if (url === "/v1/owner/session") return json({ owner: { id: "ownr_1", username: "dror" }, via: "session" });
    if (url === `/v1/owner/ops/trips/${ID}` && method === "GET") return opts.get ? opts.get() : json(current);
    const action = new RegExp(`^/v1/owner/ops/trips/${ID}/([a-z]+)$`).exec(url)?.[1];
    if (action && method === "POST") return opts.post ? opts.post(action, body) : json({ ok: true });
    return json({}, 404);
  }));
  return { calls, set: (next: unknown) => { current = next as ReturnType<typeof view>; } };
}
function renderSection(label = "alsace-2026") {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={queryClient}><MemoryRouter><TripOperations tripId={ID} label={label} /></MemoryRouter></QueryClientProvider>);
}
const posts = (calls: Call[]) => calls.filter((c) => c.method === "POST");
const section = async () => within(await screen.findByRole("region", { name: "Operations" }));

describe("the trip page's Operations section", () => {
  beforeEach(() => { vi.unstubAllGlobals(); document.cookie = "kit_owner_csrf=csrf-value; Path=/"; });
  afterEach(() => { vi.unstubAllGlobals(); });

  it("says the state in one line of words, with the release and the companion", async () => {
    stub();
    renderSection();
    const ops = await section();
    expect(ops.getByText(/Build failed/)).toHaveTextContent("Build failed. Release abcdef0 (available). Companion: running.");
    // The page header names the state; this line does not say "State:" again.
    expect(ops.queryByText(/State:/)).toBeNull();
  });

  it.each([
    ["ready_private", "Running."], ["active", "Running."], ["provisioning", "Building."], ["provisioning_approved", "Building."],
    ["draft", "Draft."], ["intake_in_progress", "Draft."], ["planned", "Planned."],
  ])("starts the line with what matters for a %s trip: %s", async (state, first) => {
    stub({ get: () => json(view({ state, companion: null, release: null, can: { retry: false, suspend: false, resume: false } })) });
    renderSection();
    const ops = await section();
    expect(ops.getByText(first)).toBeInTheDocument();
  });

  it("says when and why a trip is suspended", async () => {
    stub({ get: () => json(view({ state: "ready_private", suspended: true, suspension: { reason: "Paused while the family checks dates", at: "2026-12-25T10:00:00Z" }, can: { retry: false, suspend: false, resume: true } })) });
    renderSection();
    const ops = await section();
    expect(ops.getByText(/Suspended/)).toHaveTextContent(/^Suspended since .*, reason: Paused while the family checks dates\./);
    expect(ops.getByText(/Suspended/)).not.toHaveTextContent(/State/);
  });

  it("shows only the buttons can.* allows: a failed trip can be retried", async () => {
    stub();
    renderSection();
    const ops = await section();
    expect(ops.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(ops.queryByRole("button", { name: "Suspend" })).toBeNull();
    expect(ops.queryByRole("button", { name: "Resume" })).toBeNull();
  });

  it("a running trip can be suspended, a suspended one resumed", async () => {
    stub({ get: () => json(view({ state: "ready_private", can: { retry: false, suspend: true, resume: false } })) });
    const { unmount } = renderSection();
    expect(within(await screen.findByRole("region", { name: "Operations" })).getByRole("button", { name: "Suspend" })).toBeInTheDocument();
    unmount();
    stub({ get: () => json(view({ state: "ready_private", suspended: true, suspension: { reason: "x", at: null }, can: { retry: false, suspend: false, resume: true } })) });
    renderSection();
    const ops = await section();
    expect(ops.getByRole("button", { name: "Resume" })).toBeInTheDocument();
    expect(ops.queryByRole("button", { name: "Suspend" })).toBeNull();
  });

  it("shows no button at all when the view allows nothing", async () => {
    stub({ get: () => json(view({ can: { retry: false, suspend: false, resume: false } })) });
    renderSection();
    const ops = await section();
    expect(ops.queryByRole("button", { name: /Retry|Suspend|Resume/ })).toBeNull();
  });

  it("Retry asks inline first and sends nothing until Confirm, then says one sentence", async () => {
    const { calls } = stub();
    renderSection();
    const ops = await section();
    fireEvent.click(ops.getByRole("button", { name: "Retry" }));
    expect(ops.getByText("Retry the build of this trip?")).toBeInTheDocument();
    expect(posts(calls)).toHaveLength(0);
    fireEvent.click(ops.getByRole("button", { name: "Confirm" }));
    expect(await ops.findByText("Retry started.")).toBeInTheDocument();
    expect(posts(calls)).toEqual([expect.objectContaining({ url: `/v1/owner/ops/trips/${ID}/retry` })]);
  });

  it("never opens a browser confirm or prompt", async () => {
    stub();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    const prompt = vi.spyOn(window, "prompt").mockReturnValue("x");
    renderSection();
    const ops = await section();
    fireEvent.click(ops.getByRole("button", { name: "Retry" }));
    fireEvent.click(ops.getByRole("button", { name: "Confirm" }));
    await ops.findByText("Retry started.");
    expect(confirm).not.toHaveBeenCalled();
    expect(prompt).not.toHaveBeenCalled();
  });

  it("Cancel closes the question and sends nothing", async () => {
    const { calls } = stub();
    renderSection();
    const ops = await section();
    fireEvent.click(ops.getByRole("button", { name: "Retry" }));
    fireEvent.click(ops.getByRole("button", { name: "Cancel" }));
    expect(ops.queryByText("Retry the build of this trip?")).toBeNull();
    expect(ops.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(posts(calls)).toHaveLength(0);
  });

  it("on a trip that is already built the same action is a Rebuild, with its own question and sentence", async () => {
    const { calls } = stub({ get: () => json(view({ state: "ready_private", can: { retry: true, suspend: true, resume: false } })) });
    renderSection();
    const ops = await section();
    expect(ops.queryByRole("button", { name: "Retry" })).toBeNull();
    fireEvent.click(ops.getByRole("button", { name: "Rebuild" }));
    expect(ops.getByText("Rebuild this trip? Its current plan is replaced.")).toBeInTheDocument();
    expect(ops.queryByText(/Retry the build/)).toBeNull();
    fireEvent.click(ops.getByRole("button", { name: "Confirm" }));
    expect(await ops.findByText("Rebuild started.")).toBeInTheDocument();
    expect(posts(calls)).toEqual([expect.objectContaining({ url: `/v1/owner/ops/trips/${ID}/retry` })]);
  });

  it("keeps Retry for a trip whose build failed, and for one not built yet", async () => {
    stub({ get: () => json(view({ state: "intake_confirmed", can: { retry: true, suspend: false, resume: false } })) });
    renderSection();
    const ops = await section();
    expect(ops.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(ops.queryByRole("button", { name: "Rebuild" })).toBeNull();
  });

  it("Suspend opens one reason field with Confirm and Cancel, and sends the reason typed", async () => {
    const { calls } = stub({ get: () => json(view({ state: "ready_private", can: { retry: false, suspend: true, resume: false } })) });
    renderSection();
    const ops = await section();
    fireEvent.click(ops.getByRole("button", { name: "Suspend" }));
    fireEvent.change(ops.getByLabelText("Reason"), { target: { value: "Paused for the weekend" } });
    fireEvent.click(ops.getByRole("button", { name: "Confirm" }));
    expect(await ops.findByText("Suspended. Its jobs are paused until you resume it.")).toBeInTheDocument();
    expect(posts(calls)[0]).toMatchObject({ url: `/v1/owner/ops/trips/${ID}/suspend`, body: { reason: "Paused for the weekend" } });
  });

  it("shows the server's validation refusal as a sentence when the reason is empty", async () => {
    stub({ get: () => json(view({ state: "ready_private", can: { retry: false, suspend: true, resume: false } })), post: () => json({ error: "REASON_REQUIRED" }, 400) });
    renderSection();
    const ops = await section();
    fireEvent.click(ops.getByRole("button", { name: "Suspend" }));
    fireEvent.click(ops.getByRole("button", { name: "Confirm" }));
    expect(await ops.findByText("A reason is required.")).toBeInTheDocument();
    // The question stays open, so the owner can type the reason, and the refusal goes as soon as they do.
    expect(ops.getByLabelText("Reason")).toBeInTheDocument();
    fireEvent.change(ops.getByLabelText("Reason"), { target: { value: "P" } });
    expect(ops.queryByText("A reason is required.")).toBeNull();
  });

  it("Resume asks inline, and says when its approval expired", async () => {
    stub({ get: () => json(view({ state: "ready_private", suspended: true, suspension: { reason: "x", at: null }, can: { retry: false, suspend: false, resume: true } })), post: () => json({ tripId: ID, reapprovalNeeded: true }) });
    renderSection();
    const ops = await section();
    fireEvent.click(ops.getByRole("button", { name: "Resume" }));
    expect(ops.getByText("Resume this trip?")).toBeInTheDocument();
    fireEvent.click(ops.getByRole("button", { name: "Confirm" }));
    expect(await ops.findByText(/approval expired while it was suspended/)).toBeInTheDocument();
  });

  it("Resume without that case says just Resumed", async () => {
    stub({ get: () => json(view({ state: "ready_private", suspended: true, suspension: null, can: { retry: false, suspend: false, resume: true } })), post: () => json({ tripId: ID, reapprovalNeeded: false }) });
    renderSection();
    const ops = await section();
    fireEvent.click(ops.getByRole("button", { name: "Resume" }));
    fireEvent.click(ops.getByRole("button", { name: "Confirm" }));
    expect(await ops.findByText("Resumed.")).toBeInTheDocument();
  });

  it("reads the trip again after an action, so the buttons follow the new state", async () => {
    let suspended = false;
    const { calls } = stub({
      get: () => json(view({ state: "ready_private", suspended, suspension: suspended ? { reason: "x", at: null } : null, can: { retry: false, suspend: !suspended, resume: suspended } })),
      post: () => { suspended = true; return json({ tripId: ID, suspendedAt: "2026-12-26T10:00:00Z" }); },
    });
    renderSection();
    const ops = await section();
    fireEvent.click(ops.getByRole("button", { name: "Suspend" }));
    fireEvent.change(ops.getByLabelText("Reason"), { target: { value: "x" } });
    fireEvent.click(ops.getByRole("button", { name: "Confirm" }));
    expect(await ops.findByRole("button", { name: "Resume" })).toBeInTheDocument();
    expect(calls.filter((c) => c.method === "GET" && c.url.includes("/ops/trips/"))).toHaveLength(2);
  });

  it.each([
    ["PLAN_ALREADY_PENDING", 409, "A plan for this trip is already waiting for approval."],
    ["NOT_RETRYABLE_STATE", 409, "This trip is not in a state that can be retried."],
    ["NO_COMPATIBLE_RELEASE", 422, "No available release fits this trip's data."],
    ["BRAND_NEW_CODE", 409, "That did not work (BRAND_NEW_CODE)."],
    ["INSUFFICIENT_SCOPE", 403, "This sign-in can look but not change anything."],
  ])("a refusal %s is one plain sentence under the buttons", async (code, status, sentence) => {
    stub({ post: () => json({ error: code }, status) });
    renderSection();
    const ops = await section();
    fireEvent.click(ops.getByRole("button", { name: "Retry" }));
    fireEvent.click(ops.getByRole("button", { name: "Confirm" }));
    expect(await ops.findByText(sentence)).toBeInTheDocument();
  });

  it("shows no Operations section at all when the server answers 404", async () => {
    stub({ get: () => json({}, 404) });
    const { container } = renderSection();
    await waitFor(() => expect(container.querySelector("[role=status]")).toBeNull());
    expect(screen.queryByRole("region", { name: "Operations" })).toBeNull();
    expect(screen.queryByText("Operations")).toBeNull();
  });

  it("says in one line that it could not be loaded, for any other failure, and offers no buttons", async () => {
    stub({ get: () => json({ error: "BOOM" }, 500) });
    renderSection();
    const ops = await section();
    expect(ops.getByText("Operations could not be loaded.")).toBeInTheDocument();
    expect(ops.queryByRole("button")).toBeNull();
  });
});

describe("the trip page's Feature switches", () => {
  beforeEach(() => { vi.unstubAllGlobals(); document.cookie = "kit_owner_csrf=csrf-value; Path=/"; });
  afterEach(() => { vi.unstubAllGlobals(); });

  const draft = () => view({ state: "draft", can: { retry: false, suspend: false, resume: false } });

  it("is a closed disclosure that says how many are on", async () => {
    stub();
    renderSection();
    const summary = await screen.findByText("Feature switches: 2 on");
    expect(summary.closest("details")).not.toHaveAttribute("open");
  });

  it("has one row per switch: a display name with the raw name after it, the registry's first sentence, where the value comes from, and a toggle", async () => {
    stub();
    renderSection();
    const ops = await section();
    const rows = ops.getAllByRole("listitem");
    expect(rows).toHaveLength(4);
    // On first, then the rest (folded) alphabetically by display name.
    expect(rows.map((row) => within(row).getByRole("switch").getAttribute("aria-label"))).toEqual(["Plan change marks", "Web chat", "Dashboard v2", "Whatsapp"]);
    const web = within(rows[1]!);
    expect(web.getByText("Web chat")).toBeInTheDocument();
    expect(web.getByText("web_chat")).toBeInTheDocument();
    expect(web.getByText("web_chat does a thing")).toBeInTheDocument();
    expect(web.getByText("set for this trip")).toBeInTheDocument();
    expect(web.getByRole("switch", { name: "Web chat" })).toBeChecked();
    expect(within(rows[0]!).getByText("set for every trip")).toBeInTheDocument();
    expect(within(rows[3]!).getByText("default")).toBeInTheDocument();
    expect(within(rows[3]!).getByRole("switch", { name: "Whatsapp" })).not.toBeChecked();
    expect(within(rows[2]!).getByText("set for new trips")).toBeInTheDocument();
  });

  it("folds the switches that are off under a second closed disclosure, and shows them all when none is on", async () => {
    stub();
    const { unmount } = renderSection();
    const more = await screen.findByText("2 more, all off");
    expect(more.closest("details")).not.toHaveAttribute("open");
    expect(within(more.closest("details")!).getAllByRole("switch").map((el) => el.getAttribute("aria-label"))).toEqual(["Dashboard v2", "Whatsapp"]);
    unmount();
    vi.unstubAllGlobals();
    stub({ get: () => json(view({ switches: [sw("web_chat", false), sw("trip_logo", false)] })) });
    renderSection();
    await screen.findByText("Feature switches: none on");
    expect(screen.queryByText(/more, all off/)).toBeNull();
    expect(screen.getAllByRole("switch").map((el) => el.getAttribute("aria-label"))).toEqual(["Trip logo", "Web chat"]);
  });

  it("shows the first sentence of the summary with a spec reference removed, and the whole text in a title", async () => {
    stub({ get: () => json(view({ switches: [sw("dashboard_v2", true, "trip", "The new trip page layout (x-dashboard-user-pages). More detail that nobody needs here.")] })) });
    renderSection();
    const line = await screen.findByText("The new trip page layout.");
    expect(line).toHaveAttribute("title", "The new trip page layout (x-dashboard-user-pages). More detail that nobody needs here.");
  });

  it("switches one on for this trip with { switch, on } and nothing else, when the trip is not in use", async () => {
    const { calls, set } = stub();
    set(draft());
    renderSection();
    const ops = await section();
    fireEvent.click(ops.getByRole("switch", { name: "Whatsapp" }));
    expect(await ops.findByText("Whatsapp is now on for alsace-2026.")).toBeInTheDocument();
    expect(posts(calls)).toHaveLength(1);
    expect(posts(calls)[0]).toMatchObject({ url: `/v1/owner/ops/trips/${ID}/switches`, body: { switch: "whatsapp", on: true } });
    expect(Object.keys(posts(calls)[0]!.body).sort()).toEqual(["on", "switch"]);
  });

  it("the toggle flips only after the server answers", async () => {
    let answer: (r: Response) => void = () => {};
    const pending = new Promise<Response>((resolve) => { answer = resolve; });
    const { calls, set } = stub();
    set(draft());
    const base = globalThis.fetch as unknown as (i: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => (init?.method === "POST" ? (calls.push({ method: "POST", url: String(input), body: JSON.parse(String(init.body)) }), pending) : base(input, init))));
    renderSection();
    const ops = await section();
    const toggle = ops.getByRole("switch", { name: "Whatsapp" });
    fireEvent.click(toggle);
    expect(toggle).not.toBeChecked();
    expect(toggle).toBeDisabled();
    answer(json({ ok: true }));
    await ops.findByText("Whatsapp is now on for alsace-2026.");
  });

  it("switching off says off", async () => {
    const { set } = stub();
    set(draft());
    renderSection();
    const ops = await section();
    fireEvent.click(ops.getByRole("switch", { name: "Web chat" }));
    expect(await ops.findByText("Web chat is now off for alsace-2026.")).toBeInTheDocument();
  });

  it("asks first on a trip in use, naming the switch and the trip, and sends live: true only after Confirm", async () => {
    const { calls } = stub();
    renderSection();
    const ops = await section();
    fireEvent.click(ops.getByRole("switch", { name: "Whatsapp" }));
    expect(ops.getByText("This trip is in use. Switch Whatsapp on for alsace-2026?")).toBeInTheDocument();
    expect(posts(calls)).toHaveLength(0);
    fireEvent.click(ops.getByRole("button", { name: "Confirm" }));
    await ops.findByText("Whatsapp is now on for alsace-2026.");
    expect(posts(calls)[0]!.body).toEqual({ switch: "whatsapp", on: true, live: true });
  });

  it("Cancel on that question sends nothing and leaves the toggle as it was", async () => {
    const { calls } = stub();
    renderSection();
    const ops = await section();
    fireEvent.click(ops.getByRole("switch", { name: "Whatsapp" }));
    fireEvent.click(ops.getByRole("button", { name: "Cancel" }));
    expect(ops.queryByText(/This trip is in use/)).toBeNull();
    expect(ops.getByRole("switch", { name: "Whatsapp" })).not.toBeChecked();
    expect(posts(calls)).toHaveLength(0);
  });

  it("asks when the server says the trip is in use, though the view did not (TRIP_IN_USE and LIVE_REQUIRED)", async () => {
    for (const code of ["TRIP_IN_USE", "LIVE_REQUIRED"]) {
      vi.unstubAllGlobals();
      const { calls, set } = stub({ post: (_a, body) => (body.live ? json({ ok: true }) : json({ error: code }, 409)) });
      set(draft());
      const { unmount } = renderSection();
      const ops = await section();
      fireEvent.click(ops.getByRole("switch", { name: "Whatsapp" }));
      expect(await ops.findByText("This trip is in use. Switch Whatsapp on for alsace-2026?")).toBeInTheDocument();
      fireEvent.click(ops.getByRole("button", { name: "Confirm" }));
      await ops.findByText("Whatsapp is now on for alsace-2026.");
      expect(posts(calls).map((c) => c.body.live)).toEqual([undefined, true]);
      unmount();
    }
  });

  it("says a refusal in a sentence and leaves the toggle where it was", async () => {
    const { set } = stub({ post: () => json({ error: "UNKNOWN_SWITCH" }, 422) });
    set(draft());
    renderSection();
    const ops = await section();
    fireEvent.click(ops.getByRole("switch", { name: "Whatsapp" }));
    expect(await ops.findByText("That switch is not known to this server.")).toBeInTheDocument();
    expect(ops.getByRole("switch", { name: "Whatsapp" })).not.toBeChecked();
  });

  it("updates the count in the summary after a change", async () => {
    let on = false;
    stub({
      get: () => json(view({ state: "draft", switches: [sw("web_chat", true, "trip"), sw("whatsapp", on, on ? "trip" : "default")] })),
      post: () => { on = true; return json({ ok: true }); },
    });
    renderSection();
    const ops = await section();
    expect(ops.getByText("Feature switches: 1 on")).toBeInTheDocument();
    fireEvent.click(ops.getByRole("switch", { name: "Whatsapp" }));
    expect(await ops.findByText("Feature switches: 2 on")).toBeInTheDocument();
  });

  it("says the outcome in the row that was toggled, not below the list", async () => {
    const { set } = stub();
    set(draft());
    renderSection();
    const ops = await section();
    fireEvent.click(ops.getByRole("switch", { name: "Whatsapp" }));
    const sentence = await ops.findByText("Whatsapp is now on for alsace-2026.");
    expect(sentence.closest("li")).toBe(ops.getByRole("switch", { name: "Whatsapp" }).closest("li"));
  });

  it("says the in-use question in the row, and a refusal in the row", async () => {
    stub();
    renderSection();
    const ops = await section();
    const row = ops.getByRole("switch", { name: "Whatsapp" }).closest("li")!;
    fireEvent.click(ops.getByRole("switch", { name: "Whatsapp" }));
    expect(within(row).getByText("This trip is in use. Switch Whatsapp on for alsace-2026?")).toBeInTheDocument();
  });

  it("a switch just turned off keeps its place and its sentence until the next one is toggled", async () => {
    let chatOn = true;
    stub({
      get: () => json(view({ state: "draft", can: { retry: false, suspend: false, resume: false }, switches: [sw("web_chat", chatOn, "trip"), sw("plan_change_marks", true, "all_trips"), sw("whatsapp", false)] })),
      post: () => { chatOn = false; return json({ ok: true }); },
    });
    renderSection();
    const ops = await section();
    fireEvent.click(ops.getByRole("switch", { name: "Web chat" }));
    const sentence = await ops.findByText("Web chat is now off for alsace-2026.");
    // The view has been read again, and the row is still where it was (with the switches that were on), not folded away with its sentence.
    await waitFor(() => expect(ops.getByRole("switch", { name: "Web chat" })).not.toBeChecked());
    expect(ops.getByText("Web chat is now off for alsace-2026.")).toBeInTheDocument();
    expect(sentence.closest("details.ops-more")).toBeNull();
    expect(sentence.closest("li")).toBe(ops.getByRole("switch", { name: "Web chat" }).closest("li"));
  });

  it("says none are on", async () => {
    stub({ get: () => json(view({ switches: [sw("web_chat", false)] })) });
    renderSection();
    expect(await screen.findByText("Feature switches: none on")).toBeInTheDocument();
  });
});

describe("the section on the owner's trip page", () => {
  beforeEach(() => { vi.unstubAllGlobals(); document.cookie = "kit_owner_csrf=csrf-value; Path=/"; });
  afterEach(() => { vi.unstubAllGlobals(); });

  function page(opsStatus: number) {
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url === "/v1/owner/session") return json({ owner: { id: "ownr_1", username: "dror" }, via: "session" });
      if (url === `/v1/owner/ops/trips/${ID}`) return opsStatus === 200 ? json(view()) : json({}, opsStatus);
      // The page's own first read: which trip this is.
      if (url === `/v1/owner/models/bindings/trip/${ID}`) return json({ scope: "trip", id: ID, label: "alsace-2026", state: "ready_private", retired: false, runners: [], functions: [] });
      return json({}, 404);
    }));
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={queryClient}><MemoryRouter initialEntries={[`/owner/trips/${ID}`]}><Routes><Route path="/owner/*" element={<OwnerApp />} /></Routes></MemoryRouter></QueryClientProvider>);
    return calls;
  }

  it("is mounted on the trip page", async () => {
    page(200);
    expect(await screen.findByRole("region", { name: "Operations" })).toBeInTheDocument();
  });

  it("is not there when operations are off", async () => {
    const calls = page(404);
    await waitFor(() => expect(calls).toContain(`/v1/owner/ops/trips/${ID}`));
    await screen.findByText("All trips");
    expect(screen.queryByRole("region", { name: "Operations" })).toBeNull();
  });
});
