import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../App";

// #699 S2c (docs/specs/sprint-9/699-user-photo-library.md, "On a trip", AC-9, AC-10): the trip page's "Photo library" section.
// Every address below is an example.com placeholder.
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const RAW = "RAW-SERVER-MESSAGE";
const PATH = "/v1/trips/trip_abcdefgh/photo-library";
const base = {
  id: "trip_abcdefgh", title: "Alsace", destination: "France", startDate: null, endDate: null, tripType: "family", lifecycleState: "ready_private",
  nextAction: "view_status", interview: null, provisioning: null, runtimeReady: false, invites: [], members: [],
  permissions: { role: "owner", dashboard: true, runtime: true, invite: true, requestProvisioning: true },
};
type View = { syncEnabled: boolean; switchEnabled: boolean; library: { id: string; service: "immich" | "google_photos"; serverHost?: string; ownerName?: string } | null };
const withImmich = (over: Partial<View> = {}): View => ({ syncEnabled: true, switchEnabled: true, library: { id: "phc_aaaaaaaaaaaaaaaa", service: "immich", serverHost: "photos.example.com", ownerName: "Dana" }, ...over });
const LABEL = "Copy this trip's photos to my photo library";

type Call = { call: string; body?: string; headers: Headers };
type Handler = (call: Call) => Response | Promise<Response> | undefined;

beforeEach(() => { document.cookie = "kit_csrf=csrf-test-token"; });
afterEach(() => { vi.unstubAllGlobals(); document.cookie = "kit_csrf=; expires=Thu, 01 Jan 1970 00:00:00 GMT"; });

function mount(options: { trip?: Record<string, unknown>; me?: Record<string, unknown>; view?: View; getStatus?: number; getError?: string; handle?: Handler } = {}) {
  const calls: Call[] = [];
  const state = { view: options.view ?? withImmich() };
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const path = String(input); const call = `${init?.method || "GET"} ${path}`;
    const entry: Call = { call, body: init?.body as string | undefined, headers: new Headers(init?.headers) };
    calls.push(entry);
    if (path === "/v1/me") return json({ id: "user_owner", displayName: "Dana", ...(options.me ?? {}) });
    if (path === "/v1/trips/trip_abcdefgh") return json({ ...base, ...(options.trip ?? {}) });
    const custom = options.handle?.(entry);
    if (custom) return custom;
    if (call === `GET ${PATH}`) {
      if (options.getStatus) return json({ error: options.getError ?? "NOT_FOUND", message: RAW }, options.getStatus);
      return json(state.view);
    }
    if (call === `PUT ${PATH}`) {
      state.view = { ...state.view, syncEnabled: JSON.parse(String(init?.body)).syncEnabled };
      return json(state.view);
    }
    return json({ error: "NOT_FOUND" }, 404);   // other sections' calls: no RAW text, so a leak from OUR section is the only one that can show
  }));
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}><MemoryRouter initialEntries={["/trips/trip_abcdefgh/setup"]}><App /></MemoryRouter></QueryClientProvider>);
  return { calls, state };
}

const section = async () => (await screen.findByRole("heading", { name: "Photo library" })).closest("section") as HTMLElement;
const puts = (calls: Call[]) => calls.filter((c) => c.call === `PUT ${PATH}`);

describe("Trip photo library section (#699 S2c)", () => {
  it("1. shows the switch on, which library the trip uses (mark and host), and that it applies from the moment it is on", async () => {
    mount();
    const box = await section();
    const toggle = await within(box).findByRole("switch", { name: LABEL });
    expect(toggle).toBeChecked();
    expect(toggle).toBeEnabled();
    expect(within(box).getByText("Immich")).toBeInTheDocument();
    expect(within(box).getByText("photos.example.com").closest("bdi")).toHaveAttribute("dir", "ltr");
    expect(box.querySelector("svg.photo-mark-immich")).not.toBeNull();
    expect(box.textContent).toMatch(/only photos saved from the moment it is on/i);
    // The owner sees no "this is the owner's" caveat, and nothing about a key or credential anywhere.
    expect(box.textContent).not.toMatch(/owner's library/i);
    expect(box.textContent).not.toMatch(/api key|credential/i);
  });

  it("2. a Google Photos library shows its own mark and no host", async () => {
    mount({ view: withImmich({ library: { id: "phc_bbbbbbbbbbbbbbbb", service: "google_photos" } }) });
    const box = await section();
    await within(box).findByRole("switch", { name: LABEL });
    expect(within(box).getByText("Google Photos")).toBeInTheDocument();
    expect(box.querySelector("svg.photo-mark-google_photos")).not.toBeNull();
  });

  it("3. with no library, says photos stay on the trip site and the owner connects one on My trips (a link for the owner)", async () => {
    mount({ view: { syncEnabled: true, switchEnabled: true, library: null } });
    const box = await section();
    await within(box).findByRole("switch", { name: LABEL });
    expect(box.textContent).toMatch(/no working photo library/i);
    expect(box.textContent).toMatch(/photos stay on the trip site only/i);
    expect(box.textContent).toMatch(/My trips/);
    expect(within(box).getByRole("link", { name: "My trips" })).toHaveAttribute("href", "/trips");
    expect(box.querySelector(".photo-mark")).toBeNull();
  });

  it("4. an organizer who is not the owner can switch it, and is told the library is the owner's", async () => {
    const { calls } = mount({ trip: { permissions: { ...base.permissions, role: "organizer", requestProvisioning: false } } });
    const box = await section();
    const toggle = await within(box).findByRole("switch", { name: /Copy this trip's photos to/ });
    expect(box.textContent).toMatch(/library is the trip owner's, not yours/i);
    fireEvent.click(toggle);
    await waitFor(() => expect(puts(calls)).toHaveLength(1));
    // A non-owner is not pointed at "My trips" to connect one: it is not theirs to connect.
    expect(within(box).queryByRole("link", { name: "My trips" })).toBeNull();
  });

  it("4b. a non-owner organizer with no library is told the owner connects one on My trips, and is given no link to do it", async () => {
    mount({ view: { syncEnabled: true, switchEnabled: true, library: null }, trip: { permissions: { ...base.permissions, role: "organizer", requestProvisioning: false } } });
    const box = await section();
    await within(box).findByRole("switch", { name: /Copy this trip's photos to/ });
    expect(box.textContent).toMatch(/photos stay on the trip site only/i);
    expect(box.textContent).toMatch(/The trip owner connects a library on My trips/);
    expect(within(box).queryByRole("link")).toBeNull();
  });

  it("5. turning it off sends exactly { syncEnabled: false } with the CSRF token, disables the switch while saving, and shows the server's answer only", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const { calls, state } = mount({
      handle: (call) => call.call === `PUT ${PATH}` ? gate.then(() => { state.view = { ...state.view, syncEnabled: false }; return json(state.view); }) : undefined,
    });
    const box = await section();
    const toggle = await within(box).findByRole("switch", { name: LABEL });
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toBeDisabled());
    // No optimistic lie: until the server answers, the switch still says on.
    expect(toggle).toBeChecked();
    release();
    await waitFor(() => expect(toggle).not.toBeChecked());
    expect(toggle).toBeEnabled();
    const [put] = puts(calls);
    expect(JSON.parse(put.body!)).toEqual({ syncEnabled: false });
    expect(put.headers.get("X-CSRF-Token")).toBe("csrf-test-token");
    expect(box.textContent).toMatch(/off/i);
  });

  it("5b. a trip whose photo_library switch is off says so, disables the setting and sends nothing", async () => {
    const { calls } = mount({ view: withImmich({ switchEnabled: false }) });
    const box = await section();
    expect(within(box).getByText(/not turned on for this trip yet/i)).toBeInTheDocument();
    expect(within(box).getByText("Not available yet")).toBeInTheDocument();
    const toggle = within(box).getByRole("switch");
    expect(toggle).toBeDisabled();
    // Shown off, whatever the stored setting is: a trip the feature is not on for cannot show "on".
    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);
    expect(puts(calls)).toEqual([]);
  });

  it("6. turning it back on sends { syncEnabled: true }", async () => {
    const { calls } = mount({ view: withImmich({ syncEnabled: false }) });
    const box = await section();
    const toggle = await within(box).findByRole("switch", { name: LABEL });
    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toBeChecked());
    expect(JSON.parse(puts(calls)[0].body!)).toEqual({ syncEnabled: true });
  });

  it("7. a failed save leaves the switch where the server had it and says why in a plain sentence, never the server's text", async () => {
    mount({ handle: (call) => call.call === `PUT ${PATH}` ? json({ error: "NOT_ORGANIZER", message: RAW }, 403) : undefined });
    const box = await section();
    const toggle = await within(box).findByRole("switch", { name: LABEL });
    fireEvent.click(toggle);
    const alert = await within(box).findByRole("alert");
    expect(alert.textContent).toMatch(/only the trip's organizers can change this/i);
    expect(toggle).toBeChecked();
    expect(toggle).toBeEnabled();
    expect(document.body.textContent).not.toContain(RAW);
  });

  it("8. says in a plain sentence that the trip is gone (404)", async () => {
    mount({ handle: (call) => call.call === `PUT ${PATH}` ? json({ error: "NOT_FOUND", message: RAW }, 404) : undefined });
    const box = await section();
    fireEvent.click(await within(box).findByRole("switch", { name: LABEL }));
    expect((await within(box).findByRole("alert")).textContent).toMatch(/this trip is no longer available/i);
    expect(document.body.textContent).not.toContain(RAW);
  });

  it("9. a save that fails for any other reason gets the general sentence", async () => {
    mount({ handle: (call) => call.call === `PUT ${PATH}` ? json({ error: "SOMETHING_NEW", message: RAW }, 500) : undefined });
    const box = await section();
    fireEvent.click(await within(box).findByRole("switch", { name: LABEL }));
    expect((await within(box).findByRole("alert")).textContent).toMatch(/could not save this/i);
    expect(document.body.textContent).not.toContain(RAW);
  });

  it("10. shows nothing at all when the deployment has no photo library (503 photo_library_not_configured)", async () => {
    const { calls } = mount({ getStatus: 503, getError: "photo_library_not_configured" });
    expect(await screen.findByRole("heading", { name: "Alsace" })).toBeInTheDocument();
    await waitFor(() => expect(calls.some((c) => c.call === `GET ${PATH}`)).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByRole("heading", { name: "Photo library" })).toBeNull();
    expect(screen.queryByRole("switch")).toBeNull();
    expect(document.body.textContent).not.toMatch(/photo library/i);
  });

  it("11. loses the section if a save is answered 503 (the deployment lost its photo setup)", async () => {
    mount({ handle: (call) => call.call === `PUT ${PATH}` ? json({ error: "photo_library_not_configured", message: RAW }, 503) : undefined });
    const box = await section();
    fireEvent.click(await within(box).findByRole("switch", { name: LABEL }));
    await waitFor(() => expect(screen.queryByRole("heading", { name: "Photo library" })).toBeNull());
  });

  it("12. asks nothing and shows nothing for a member who does not run the trip", async () => {
    const { calls } = mount({ trip: { permissions: { role: "member", dashboard: false, runtime: true, invite: false, requestProvisioning: false } } });
    expect(await screen.findByRole("heading", { name: "Alsace" })).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByRole("heading", { name: "Photo library" })).toBeNull();
    expect(calls.some((c) => c.call.includes("photo-library"))).toBe(false);
  });

  it("13. a read the server refuses with 403 NOT_ORGANIZER is a sentence, not a switch", async () => {
    mount({ getStatus: 403, getError: "NOT_ORGANIZER" });
    const box = await section();
    expect(box.textContent).toMatch(/only the trip's organizers can change this/i);
    expect(within(box).queryByRole("switch")).toBeNull();
    expect(document.body.textContent).not.toContain(RAW);
  });

  it("13b. a read answered 404 says the trip is gone, and shows no switch", async () => {
    mount({ getStatus: 404, getError: "NOT_FOUND" });
    const box = await section();
    expect(box.textContent).toMatch(/this trip is no longer available/i);
    expect(within(box).queryByRole("switch")).toBeNull();
    expect(document.body.textContent).not.toContain(RAW);
  });

  it("13c. nothing is drawn until the read has answered (no heading while it is pending)", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const { state } = mount({ handle: (call) => call.call === `GET ${PATH}` ? gate.then(() => json(state.view)) : undefined });
    expect(await screen.findByRole("heading", { name: "Alsace" })).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByRole("heading", { name: "Photo library" })).toBeNull();
    release();
    expect(await screen.findByRole("switch", { name: LABEL })).toBeInTheDocument();
  });

  it("14. a Telegram-minted session is told to sign in with a password and asks the server nothing", async () => {
    const { calls } = mount({ me: { scope: "telegram" } });
    const box = await section();
    expect(box.textContent).toMatch(/sign in with your password/i);
    expect(within(box).queryByRole("switch")).toBeNull();
    expect(calls.some((c) => c.call.includes("photo-library"))).toBe(false);
  });

  // "Who receives the copies" (#699 L5, amended 2026-12-01): the notice lives on this dashboard only; the bot says nothing to the group.
  const notice = (box: HTMLElement) => box.querySelector(".trip-photo-notice") as HTMLElement | null;
  const asOrganizer = { permissions: { ...base.permissions, role: "organizer", requestProvisioning: false } };

  it("15. on: says plainly whose library and which service receive the copies, and that it can be switched off", async () => {
    mount({ trip: asOrganizer });
    const box = await section();
    await within(box).findByRole("switch", { name: /Copy this trip's photos to/ });
    const text = notice(box)!.textContent!;
    expect(text).toMatch(/Photos added to this trip are copied to Dana's Immich library, in albums named after this trip/);
    expect(text).toMatch(/switch this off at any time/i);
    expect(text).toMatch(/Only Dana's library receives copies/);
    // Nothing of the connection itself.
    expect(text).not.toMatch(/photos\.example\.com|api key|credential|phc_/i);
  });

  it("16. off: the same notice in the future tense, so it is read before switching on", async () => {
    mount({ view: withImmich({ syncEnabled: false }), trip: asOrganizer });
    const box = await section();
    await within(box).findByRole("switch", { name: /Copy this trip's photos to/ });
    const text = notice(box)!.textContent!;
    expect(text).toMatch(/If you switch this on, photos added to this trip will be copied to Dana's Immich library/);
    expect(text).not.toMatch(/are copied to/);
    expect(text).toMatch(/Only Dana's library receives copies/);
  });

  it("17. the notice follows the switch when it is turned on and off", async () => {
    mount({ view: withImmich({ syncEnabled: false }) });
    const box = await section();
    const toggle = await within(box).findByRole("switch", { name: LABEL });
    expect(notice(box)!.textContent).toMatch(/will be copied to/);
    fireEvent.click(toggle);
    await waitFor(() => expect(notice(box)!.textContent).toMatch(/are copied to/));
  });

  it("18. the owner is told it is their own library; a Google Photos library says so, with one album", async () => {
    mount({ view: withImmich({ library: { id: "phc_bbbbbbbbbbbbbbbb", service: "google_photos", ownerName: "Dana" } }) });
    const box = await section();
    await within(box).findByRole("switch", { name: LABEL });
    const text = notice(box)!.textContent!;
    expect(text).toMatch(/are copied to your Google Photos library, in an album named after this trip/);
    expect(text).toMatch(/Only your library receives copies/);
  });

  it("19. with no name from the server it says the trip owner's, never a blank or the viewer's name", async () => {
    mount({ view: withImmich({ library: { id: "phc_aaaaaaaaaaaaaaaa", service: "immich" } }), trip: asOrganizer, me: { displayName: "Olive" } });
    const box = await section();
    await within(box).findByRole("switch", { name: /Copy this trip's photos to/ });
    const text = notice(box)!.textContent!;
    expect(text).toMatch(/copied to the trip owner's Immich library/);
    expect(text).toMatch(/Only the trip owner's library receives copies/);
    expect(text).not.toMatch(/Olive|undefined|null/);
  });

  it("20. no notice when the photo_library switch is off for the trip", async () => {
    mount({ view: withImmich({ switchEnabled: false }) });
    const box = await section();
    expect(within(box).getByText(/not turned on for this trip yet/i)).toBeInTheDocument();
    expect(notice(box)).toBeNull();
    expect(box.textContent).not.toMatch(/copied to/i);
  });

  it("20b. no notice with no working library", async () => {
    mount({ view: { syncEnabled: true, switchEnabled: true, library: null } });
    const box = await section();
    await within(box).findByRole("switch", { name: LABEL });
    expect(notice(box)).toBeNull();
    expect(box.textContent).not.toMatch(/copied to/i);
  });

  it("21. a name from the server is shown as text, never as markup", async () => {
    mount({ view: withImmich({ library: { id: "phc_aaaaaaaaaaaaaaaa", service: "immich", ownerName: "<img src=x onerror=alert(1)>" } }), trip: asOrganizer });
    const box = await section();
    await within(box).findByRole("switch", { name: /Copy this trip's photos to/ });
    expect(notice(box)!.querySelector("img")).toBeNull();
    expect(notice(box)!.textContent).toContain("<img src=x onerror=alert(1)>");
  });
});
