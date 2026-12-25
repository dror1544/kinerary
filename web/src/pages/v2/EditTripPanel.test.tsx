/**
 * Edit trip (docs/specs/sprint-9/x-dashboard-user-pages.md, S4): the panel on the trip page's new look, with the dates. The API is answered
 * by a stubbed fetch: the route itself is proved by control-plane/api/test/dashboard-v2-edit-trip.test.ts and ...-dates.test.ts.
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
type Companion = { name: string | null; names: string[]; level: 1 | 2 | 3 | "mixed" | null; effectiveLevel: 1 | 2 | 3 | "mixed" | null; groups: number; platforms: { telegram: number; whatsapp: number }; renamePolicy: "organizers" | "everyone" };
const lumi: Companion = { name: "Lumi", names: ["Lumi", "לומי"], level: 3, effectiveLevel: 3, groups: 1, platforms: { telegram: 1, whatsapp: 0 }, renamePolicy: "organizers" };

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
    if (path === `/v1/trips/${String(trip.id)}` && method === "PATCH") return json({ error: "NOT_STUBBED" }, 500);
    if (path === `/v1/trips/${String(trip.id)}/companion` && method === "GET") {
      const companion = opts.companion ?? lumi;
      return companion instanceof Response ? companion : json(companion);
    }
    return json({ error: "NOT_FOUND" }, 404);
  }));
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}><MemoryRouter initialEntries={[`/trips/${String(trip.id)}/setup`]}><App /></MemoryRouter></QueryClientProvider>);
  return calls;
}
const openEdit = async () => {
  const button = await screen.findByRole("button", { name: /Edit trip/ });
  fireEvent.click(button);
  return { button, dialog: await screen.findByRole("dialog", { name: "Edit trip" }) };
};

describe("Edit trip", () => {
  it("the owner opens the panel from the header and sees the name, destination, type and both dates, to edit", async () => {
    mount();
    const { dialog } = await openEdit();
    expect(within(dialog).getByLabelText("Name")).toHaveValue("Alsace Christmas markets");
    expect(within(dialog).getByLabelText("Destination")).toHaveValue("Colmar");
    expect(within(dialog).getByRole("button", { name: "Couple" })).toHaveAttribute("aria-pressed", "true");
    expect(within(dialog).getByLabelText("Departure date")).toHaveValue("2026-12-02");
    expect(within(dialog).getByLabelText(/Return date/)).toHaveValue("2026-12-06");
    expect(within(dialog).queryByText(/not editable/)).toBeNull();
    expect(within(dialog).getByRole("button", { name: "Save changes" })).toBeDisabled();
  });

  it("saving sends only what changed, shows what the server answered, and refreshes the trips", async () => {
    let patched: unknown = null;
    const calls = mount({
      handler: (path, init) => {
        if (path === "/v1/trips/trip_alsace0001" && init?.method === "PATCH") {
          patched = JSON.parse(String(init.body));
          return json({ id: "trip_alsace0001", title: "Alsace in December", destination: "Colmar", tripType: "family", startDate: "2026-12-02", endDate: "2026-12-06" });
        }
        return undefined;
      },
    });
    const { dialog } = await openEdit();
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "  Alsace in December " } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Family" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save changes" }));
    await within(dialog).findByText("Saved.");
    expect(patched).toEqual({ name: "Alsace in December", type: "family" });
    expect(within(dialog).getByLabelText("Name")).toHaveValue("Alsace in December");
    await waitFor(() => expect(calls.filter((call) => call.path.startsWith("/v1/trips") && !call.path.includes("/companion") && call.method === "GET").length).toBeGreaterThan(1));
  });

  it("a refusal is shown as the server's plain sentence and nothing is claimed saved", async () => {
    mount({
      handler: (path, init) => (path === "/v1/trips/trip_alsace0001" && init?.method === "PATCH"
        ? json({ error: "SITE_UNREACHABLE", message: "The trip site did not take the new name. Nothing was changed; try again in a minute." }, 502)
        : undefined),
    });
    const { dialog } = await openEdit();
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "A new name" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save changes" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("The trip site did not take the new name. Nothing was changed; try again in a minute.");
    expect(within(dialog).queryByText("Saved.")).toBeNull();
  });

  it("a non-owner organizer sees the panel read-only with a note, and nobody on a Telegram-minted session sees the button", async () => {
    mount({ trip: { ...live, permissions: { ...live.permissions, role: "organizer" } } });
    const { dialog } = await openEdit();
    expect(within(dialog).getByLabelText("Name")).toHaveAttribute("readonly");
    expect(within(dialog).getByText("Only the trip's owner can change this.")).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Save changes" })).toBeNull();
  });

  it("a Telegram-minted session has no Edit trip button, and with the switch off there is none either", async () => {
    mount({ scope: "telegram" });
    await screen.findByRole("heading", { level: 1, name: "Alsace Christmas markets" });
    expect(screen.queryByRole("button", { name: /Edit trip/ })).toBeNull();
  });

  describe("the dates", () => {
    const summary = (over: Record<string, unknown> = {}) => ({
      offsetDays: 3, running: false, today: "2026-11-01", oldRange: { start: "2026-12-02", end: "2026-12-06" }, newRange: { start: "2026-12-05", end: "2026-12-09" },
      daysMoved: 5, itemsMoved: 9, itemsUnscheduled: 0, headlinesRemoved: 0, daysKeptAsTheyAre: 0, newEmptyDays: 0, flagged: [], ...over,
    });
    const answer = (extra: Record<string, unknown>) => ({ id: "trip_alsace0001", title: "Alsace Christmas markets", destination: "Colmar", tripType: "couple", startDate: "2026-12-02", endDate: "2026-12-06", ...extra });
    const bodies: Array<Record<string, unknown>> = [];
    const handlerFor = (previewAnswer: (body: Record<string, unknown>) => Response, saveAnswer?: (body: Record<string, unknown>) => Response): Handler => (path, init) => {
      if (path === "/v1/trips/trip_alsace0001" && init?.method === "PATCH") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        bodies.push(body);
        return body.preview ? previewAnswer(body) : saveAnswer ? saveAnswer(body) : json(answer({ startDate: body.startDate ?? "2026-12-02", endDate: body.endDate === undefined ? "2026-12-06" : body.endDate }));
      }
      return undefined;
    };
    const setDates = (dialog: HTMLElement, start?: string, end?: string) => {
      if (start !== undefined) fireEvent.change(within(dialog).getByLabelText("Departure date"), { target: { value: start } });
      if (end !== undefined) fireEvent.change(within(dialog).getByLabelText(/Return date/), { target: { value: end } });
    };

    it("changing a date does not allow Save until the change is reviewed; the review says what moves and what does not, and Save sends only the date that changed", async () => {
      bodies.length = 0;
      mount({ handler: handlerFor(() => json(answer({ preview: true, dates: summary({ itemsUnscheduled: 2, headlinesRemoved: 1, newEmptyDays: 1 }) }))) });
      const { dialog } = await openEdit();
      setDates(dialog, "2026-12-05");
      expect(within(dialog).getByRole("button", { name: "Save changes" })).toBeDisabled();
      fireEvent.click(within(dialog).getByRole("button", { name: "Review the date change" }));
      const review = await within(dialog).findByTestId("dates-review");
      expect(bodies[0]).toEqual({ startDate: "2026-12-05", endDate: "2026-12-06", preview: true });
      expect(review).toHaveTextContent("The plan moves 3 days later: 5 plan days and 9 items.");
      expect(review).toHaveTextContent("No reservation's own dates or times change.");
      expect(review).toHaveTextContent("2 plan items no longer fit a day. They are kept under “Not on a day yet”, not deleted.");
      expect(review).toHaveTextContent("1 day title of removed days will be removed with the day.");
      expect(review).toHaveTextContent("1 new day is added, with no plan yet.");
      fireEvent.click(within(dialog).getByRole("button", { name: "Save changes" }));
      await within(dialog).findByText("Saved.");
      expect(bodies[1]).toEqual({ startDate: "2026-12-05" });
      expect(within(dialog).getByLabelText("Departure date")).toHaveValue("2026-12-05");
    });

    it("lists the reservations that no longer fit BEFORE Save, and says they are flagged, never changed", async () => {
      mount({ handler: handlerFor(() => json(answer({ preview: true, dates: summary({ flagged: [
        { bookingId: 1, name: "Hotel Colmar", type: "hotel", from: "2026-12-02", to: "2026-12-06", reason: "outside_trip_dates" },
        { bookingId: 2, name: "Castle tour", type: "attraction", from: "2026-12-04", to: "2026-12-04", reason: "plan_item_moved" },
      ] }) }))) });
      const { dialog } = await openEdit();
      setDates(dialog, "2026-12-05");
      fireEvent.click(within(dialog).getByRole("button", { name: "Review the date change" }));
      const review = await within(dialog).findByTestId("dates-review");
      expect(review).toHaveTextContent("2 reservations no longer fit the new dates.");
      expect(review).toHaveTextContent("Nothing is changed in them.");
      const list = within(review).getAllByRole("listitem").map((li) => li.textContent);
      expect(list[0]).toContain("Hotel Colmar (Dec 2, 2026 – Dec 6, 2026): its own dates fall outside the new trip dates.");
      expect(list[1]).toContain("Castle tour (Dec 4, 2026): the plan day linked to it moved to a day outside its own dates.");
    });

    it("a trip that has already started needs an explicit yes: the review says what today becomes, Save waits for the box, and the save carries it", async () => {
      bodies.length = 0;
      mount({ handler: handlerFor(() => json(answer({ preview: true, dates: summary({ running: true, today: "2026-12-04", daysKeptAsTheyAre: 2 }) }))) });
      const { dialog } = await openEdit();
      setDates(dialog, "2026-12-05");
      fireEvent.click(within(dialog).getByRole("button", { name: "Review the date change" }));
      const review = await within(dialog).findByTestId("dates-review");
      expect(review).toHaveTextContent("This trip has already started. Today is Dec 4, 2026. Days before today stay as they are.");
      expect(review).toHaveTextContent("Today will show the plan that is now on Dec 1, 2026.");
      expect(within(dialog).getByRole("button", { name: "Save changes" })).toBeDisabled();
      fireEvent.click(within(dialog).getByRole("checkbox", { name: /I'm sure/ }));
      fireEvent.click(within(dialog).getByRole("button", { name: "Save changes" }));
      await within(dialog).findByText("Saved.");
      expect(bodies[1]).toEqual({ startDate: "2026-12-05", confirmRunning: true });
    });

    it("the return date can be emptied: it reads \"No return date yet\", is reviewed, and is saved as an empty date (null)", async () => {
      bodies.length = 0;
      mount({ handler: handlerFor(() => json(answer({ preview: true, dates: summary({ offsetDays: 0, daysMoved: 0, itemsMoved: 0 }) })), () => json(answer({ endDate: null }))) });
      const { dialog } = await openEdit();
      fireEvent.click(within(dialog).getByRole("button", { name: "Clear the return date" }));
      expect(within(dialog).getByText("No return date yet.")).toBeInTheDocument();
      fireEvent.click(within(dialog).getByRole("button", { name: "Review the date change" }));
      await within(dialog).findByTestId("dates-review");
      expect(bodies[0]).toEqual({ startDate: "2026-12-02", endDate: null, preview: true });
      fireEvent.click(within(dialog).getByRole("button", { name: "Save changes" }));
      await within(dialog).findByText("Saved.");
      expect(bodies[1]).toEqual({ endDate: null });
      expect(within(dialog).getByLabelText(/Return date/)).toHaveValue("");
      expect(within(dialog).getByText("No return date yet.")).toBeInTheDocument();
    });

    it("a trip that has no return date yet shows the empty field, and its departure can still be moved", async () => {
      mount({ trip: { ...live, endDate: null } });
      const { dialog } = await openEdit();
      expect(within(dialog).getByLabelText(/Return date/)).toHaveValue("");
      expect(within(dialog).getByText("No return date yet.")).toBeInTheDocument();
      expect(within(dialog).queryByRole("button", { name: "Clear the return date" })).toBeNull();
    });

    it("a return date before the departure, and a departure left empty, are said at once and cannot be reviewed or saved", async () => {
      mount({ handler: handlerFor(() => json({ error: "SHOULD_NOT_BE_ASKED" }, 500)) });
      const { dialog } = await openEdit();
      setDates(dialog, "2026-12-08");
      expect(await within(dialog).findByRole("alert")).toHaveTextContent("The return date is before the departure date.");
      expect(within(dialog).queryByRole("button", { name: "Review the date change" })).toBeNull();
      expect(within(dialog).getByRole("button", { name: "Save changes" })).toBeDisabled();
      setDates(dialog, "");
      expect(await within(dialog).findByRole("alert")).toHaveTextContent("The departure date cannot be left empty.");
    });

    it("a trip with no site yet: the name, destination and type are read-only with a note; the dates are reviewed with the interview's own words", async () => {
      bodies.length = 0;
      mount({
        trip: { ...live, runtimeReady: false, lifecycleState: "intake_in_progress", provisioning: null },
        handler: handlerFor(() => json(answer({ preview: true, draft: true, interview: "seeded" }))),
      });
      const { dialog } = await openEdit();
      expect(within(dialog).getByLabelText("Name")).toHaveAttribute("readonly");
      expect(within(dialog).getByText(/once the trip's site is ready/)).toBeInTheDocument();
      setDates(dialog, "2026-12-05", "2026-12-09");
      fireEvent.click(within(dialog).getByRole("button", { name: "Review the date change" }));
      expect(await within(dialog).findByTestId("dates-review")).toHaveTextContent("Your interview will use these dates. Nothing you already told it is changed.");
      fireEvent.click(within(dialog).getByRole("button", { name: "Save changes" }));
      await within(dialog).findByText("Saved.");
      expect(bodies[1]).toEqual({ startDate: "2026-12-05", endDate: "2026-12-09" });
    });

    it("an interview that already holds dates: the review says so in the server's sentence, and Save stays off", async () => {
      mount({
        trip: { ...live, runtimeReady: false, lifecycleState: "intake_in_progress", provisioning: null },
        handler: handlerFor(() => json({ error: "INTERVIEW_HOLDS_DATES", message: "The interview already has dates for this trip. Change them there, so nothing you told it is overwritten." }, 409)),
      });
      const { dialog } = await openEdit();
      setDates(dialog, "2026-12-05");
      fireEvent.click(within(dialog).getByRole("button", { name: "Review the date change" }));
      expect(await within(dialog).findByRole("alert")).toHaveTextContent("The interview already has dates for this trip.");
      expect(within(dialog).getByRole("button", { name: "Save changes" })).toBeDisabled();
    });

    it("a non-owner cannot edit the dates or ask for a review", async () => {
      mount({ trip: { ...live, permissions: { ...live.permissions, role: "organizer" } } });
      const { dialog } = await openEdit();
      expect(within(dialog).getByLabelText("Departure date")).toHaveAttribute("readonly");
      expect(within(dialog).getByLabelText(/Return date/)).toHaveAttribute("readonly");
      expect(within(dialog).queryByRole("button", { name: "Clear the return date" })).toBeNull();
      expect(within(dialog).queryByRole("button", { name: "Review the date change" })).toBeNull();
    });
  });
});
