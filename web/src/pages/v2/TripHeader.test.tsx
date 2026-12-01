/**
 * The trip page's cover photo and address (docs/specs/sprint-9/x-dashboard-user-pages.md, S2): AC-6 and AC-7.
 * The cover is fetched from `GET /v1/trips/:id/cover` and shown as the header's background; any failure is today's plain band,
 * with no broken image and no error text. The address is the server's `siteUrl` and only a public https origin is ever drawn.
 * (The 375 px fit of the header and the Copy button is web/e2e/dashboard-v2.spec.ts; the routes are proved by
 * control-plane/api/test/dashboard-v2-cover.test.ts.)
 */
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../../App";

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
// Real PNG signature bytes, built in memory: no binary file is committed.
const png = (headers: Record<string, string> = {}) => new Response(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]), { status: 200, headers: { "content-type": "image/png", ...headers } });

const done = { planId: "plan_1", planStatus: "approved", jobState: "succeeded", releaseId: "rel_1", digest: "abc", safeErrorCode: null };
const live = {
  id: "trip_alsace0001", title: "Alsace Christmas markets", destination: "Colmar", startDate: "2026-12-02", endDate: "2026-12-06", tripType: "couple",
  lifecycleState: "ready_private", nextAction: "open_trip", interview: { sessionId: "sess_1", state: "confirmed" }, provisioning: done, runtimeReady: true,
  invites: [], members: [{ id: "memb_1", displayName: "Dana", role: "owner", runtimeUsername: null, you: true, removable: false }], secondaryOrganizers: [],
  telegram: { links: [] },
  permissions: { role: "owner", dashboard: true, runtime: true, invite: true, requestProvisioning: true },
  ui: { dashboardV2: true }, siteUrl: "https://alsace-family.example.test",
};

type Handler = (path: string) => Response | Promise<Response> | undefined;
function mount(opts: { trip?: Record<string, unknown>; cover?: Handler; source?: Handler } = {}) {
  const trip = opts.trip ?? live;
  const calls: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
    const path = String(input);
    calls.push(path);
    if (path.endsWith("/cover")) return (await opts.cover?.(path)) ?? json({ error: "NOT_FOUND" }, 404);
    if (path.endsWith("/cover-source")) return (await opts.source?.(path)) ?? json({ error: "NOT_FOUND" }, 404);
    if (path === "/v1/me") return json({ id: "user_1", displayName: "Dana", scope: "full" });
    if (path === "/v1/trips") return json({ trips: [trip] });
    if (path === `/v1/trips/${String(trip.id)}`) return json(trip);
    if (path.endsWith("/photo-library")) return json({ syncEnabled: true, switchEnabled: true, library: null });
    return json({ error: "NOT_FOUND" }, 404);
  }));
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}><MemoryRouter initialEntries={[`/trips/${String(trip.id)}/setup`]}><App /></MemoryRouter></QueryClientProvider>);
  return calls;
}

const created: Blob[] = [];
const revoked: string[] = [];
beforeEach(() => {
  // jsdom has no object URLs: a recorded stand-in, so the test can see what became an image and what was let go.
  vi.stubGlobal("URL", Object.assign(URL, {
    createObjectURL: vi.fn((blob: Blob) => { created.push(blob); return `blob:cover-${created.length}`; }),
    revokeObjectURL: vi.fn((url: string) => { revoked.push(url); }),
  }));
});
afterEach(() => { vi.unstubAllGlobals(); created.length = 0; revoked.length = 0; });

const header = async () => (await screen.findByRole("heading", { level: 1, name: "Alsace Christmas markets" })).closest("header") as HTMLElement;

describe("the trip header's cover photo (AC-6)", () => {
  it("shows the site's hero as the header image, at its focal point, with a decorative alt", async () => {
    mount({ cover: () => png({ "x-cover-focal-x": "0.25", "x-cover-focal-y": "0.75" }) });
    const head = await header();
    const image = await waitFor(() => { const found = head.querySelector("img.v2-trip-cover"); expect(found).not.toBeNull(); return found as HTMLImageElement; });
    expect(image.getAttribute("src")).toBe("blob:cover-1");
    expect(image.getAttribute("alt")).toBe("");
    expect(image.style.objectPosition).toBe("25% 75%");
    expect(head.className).toContain("has-cover");
    expect(head.querySelector(".v2-trip-scrim")).not.toBeNull();
    expect(created[0]?.type).toBe("image/png");
  });

  it("uses the site's own default focal point when the server sent none", async () => {
    mount({ cover: () => png() });
    const image = await waitFor(() => { const found = document.querySelector("img.v2-trip-cover"); expect(found).not.toBeNull(); return found as HTMLImageElement; });
    expect(image.style.objectPosition).toBe("50% 45%");
  });

  it("with no hero (404) the header is today's plain band: no image, no error text, and the title, place and status are all there", async () => {
    const calls = mount();
    const head = await header();
    await waitFor(() => expect(calls.some((path) => path.endsWith("/cover"))).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(head.querySelector("img")).toBeNull();
    expect(head.className).not.toContain("has-cover");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(document.body.textContent ?? "").not.toMatch(/NOT_FOUND|NO_COVER|couldn.t load the photo|error/i);
    expect(within(head).getByText("Live")).toBeInTheDocument();
    expect(within(head).getByText(/Colmar · Dec 2 – 6, 2026 · Couple/)).toBeInTheDocument();
  });

  it.each([
    ["the request fails outright", () => Promise.reject(new TypeError("network down"))],
    ["the server errors", () => json({ error: "INTERNAL" }, 500)],
    ["the answer is not an image", () => new Response("<html>nope</html>", { status: 200, headers: { "content-type": "text/html" } })],
    ["the answer is an image type the page does not show", () => new Response(new Blob(["GIF89a"], { type: "image/gif" }), { status: 200, headers: { "content-type": "image/gif" } })],
  ])("when %s the header is the plain band, with no image and no error text", async (_name, cover) => {
    const calls = mount({ cover: cover as Handler });
    const head = await header();
    await waitFor(() => expect(calls.some((path) => path.endsWith("/cover"))).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(head.querySelector("img")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(created).toHaveLength(0);
  });

  it("an image that fails to load is dropped for the plain band (never a broken image), and its object URL is let go", async () => {
    mount({ cover: () => png() });
    const image = await waitFor(() => { const found = document.querySelector("img.v2-trip-cover"); expect(found).not.toBeNull(); return found as HTMLImageElement; });
    fireEvent.error(image);
    await waitFor(() => expect(document.querySelector("img.v2-trip-cover")).toBeNull());
    expect((await header()).className).not.toContain("has-cover");
    expect(revoked).toContain("blob:cover-1");
  });

  it("switch off (no `ui.dashboardV2`): the old page, no cover is requested, and no address is drawn even if a payload carried one", async () => {
    const calls = mount({ trip: { ...live, ui: { dashboardV2: false } }, cover: () => png() });
    expect(await screen.findByRole("heading", { name: "Alsace Christmas markets" })).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(calls.filter((path) => path.endsWith("/cover"))).toEqual([]);
    expect(document.querySelector("img.v2-trip-cover")).toBeNull();
    expect(screen.queryByRole("button", { name: "Copy the trip site address" })).toBeNull();
    expect(document.body.textContent ?? "").not.toContain("alsace-family.example.test");
  });
});

describe("the trip address with Copy (AC-7)", () => {
  it("shows the public address and a Copy button that copies exactly that address", async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { clipboard: { writeText } }));
    mount();
    const head = await header();
    expect(within(head).getByText("https://alsace-family.example.test")).toBeInTheDocument();
    const copy = within(head).getByRole("button", { name: "Copy the trip site address" });
    fireEvent.click(copy);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("https://alsace-family.example.test"));
    expect(await within(head).findByText("Copied")).toBeInTheDocument();
  });

  it("says so, in one short line, when the browser will not copy", async () => {
    vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { clipboard: { writeText: vi.fn(async () => { throw new Error("denied"); }) } }));
    mount();
    const head = await header();
    fireEvent.click(within(head).getByRole("button", { name: "Copy the trip site address" }));
    expect(await within(head).findByText("Couldn't copy")).toBeInTheDocument();
  });

  it("with no address (no ready route with a public host) nothing is shown: no address and no Copy button", async () => {
    mount({ trip: { ...live, siteUrl: undefined } });
    const head = await header();
    expect(within(head).queryByRole("button", { name: "Copy the trip site address" })).toBeNull();
    expect(head.textContent ?? "").not.toMatch(/https?:/);
  });

  it.each([
    ["an internal upstream URL", "http://192.0.2.77:4100"],
    ["a LAN origin with https", "https://192.0.2.77"],
    ["a loopback origin", "http://127.0.0.1:4100"],
    ["a gateway path", "https://runtime.example.test/t/trip_alsace0001/"],
    ["an address with a path", "https://alsace-family.example.test/some/path"],
    ["an address with credentials", "https://user:pass@alsace-family.example.test"],
    ["a name with no dot", "https://localhost"],
    ["not a URL", "alsace-family.example.test"],
  ])("AC-7: %s is never rendered, and there is no Copy button for it", async (_name, siteUrl) => {
    mount({ trip: { ...live, siteUrl } });
    const head = await header();
    expect(head.textContent ?? "").not.toContain("192.0.2.77");
    expect(head.textContent ?? "").not.toContain("127.0.0.1");
    expect(head.textContent ?? "").not.toContain("/t/trip_");
    expect(head.textContent ?? "").not.toContain("user:pass");
    expect(within(head).queryByRole("button", { name: "Copy the trip site address" })).toBeNull();
  });

  it("AC-7: an `upstream_url` or `upstreamUrl` field in the payload is never rendered", async () => {
    mount({ trip: { ...live, siteUrl: undefined, upstream_url: "http://192.0.2.77:4100", upstreamUrl: "http://192.0.2.77:4100" } });
    const head = await header();
    expect(document.body.textContent ?? "").not.toContain("192.0.2.77");
    expect(within(head).queryByRole("button", { name: "Copy the trip site address" })).toBeNull();
  });
});

describe("Change photo", () => {
  it("is the trip's own Open trip launch, for an organizer: the same destination, no upload path of its own", async () => {
    mount();
    const head = await header();
    const change = within(head).getByRole("link", { name: "Change photo" });
    expect(change.getAttribute("href")).toBe(`/trips/${live.id}/app`);
    expect(within(head).getByRole("link", { name: /Open trip/ }).getAttribute("href")).toBe(`/trips/${live.id}/app`);
    expect(head.querySelector("input[type=file]")).toBeNull();
  });

  it("is not offered while the trip cannot be opened", async () => {
    mount({ trip: { ...live, runtimeReady: false, lifecycleState: "provisioning" } });
    const head = await header();
    expect(within(head).queryByRole("link", { name: "Change photo" })).toBeNull();
  });

  it("is not offered to a viewer who is not an organizer", async () => {
    mount({ trip: { ...live, permissions: { ...live.permissions, role: "member" } } });
    await screen.findByRole("heading", { level: 1, name: "Alsace Christmas markets" });
    expect(screen.queryByRole("link", { name: "Change photo" })).toBeNull();
  });
});

// ── S2b: no uploaded hero, so the photo the trip site itself shows (AC-6b) ────────────────────────────────────────────
const EXTERNAL = "https://images.example.test/photo.jpg?w=2400&q=80&auto=format&fit=crop";
describe("the trip header's cover, falling back to the site's own photo (AC-6b)", () => {
  it("an uploaded hero still wins: the address is never even asked for", async () => {
    const calls = mount({ cover: () => png(), source: () => json({ url: EXTERNAL }) });
    const image = await waitFor(() => { const found = document.querySelector("img.v2-trip-cover"); expect(found).not.toBeNull(); return found as HTMLImageElement; });
    expect(image.getAttribute("src")).toBe("blob:cover-1");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(calls.filter((path) => path.endsWith("/cover-source"))).toEqual([]);
  });

  it("cover 404 and an address: the browser loads that address as the header image (no referrer, async decode, default focal point, decorative alt)", async () => {
    const calls = mount({ source: () => json({ url: EXTERNAL }) });
    const head = await header();
    const image = await waitFor(() => { const found = head.querySelector("img.v2-trip-cover"); expect(found).not.toBeNull(); return found as HTMLImageElement; });
    expect(image.getAttribute("src")).toBe(EXTERNAL);
    expect(image.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(image.getAttribute("decoding")).toBe("async");
    expect(image.getAttribute("crossorigin")).toBeNull();
    expect(image.getAttribute("alt")).toBe("");
    expect(image.style.objectPosition).toBe("50% 45%");
    expect(head.className).toContain("has-cover");
    expect(calls.indexOf(`/v1/trips/${live.id}/cover`)).toBeLessThan(calls.indexOf(`/v1/trips/${live.id}/cover-source`));
    expect(created).toHaveLength(0);
  });

  it("cover 404 and no address (404): the plain band, no image and no error text", async () => {
    const calls = mount();
    const head = await header();
    await waitFor(() => expect(calls.some((path) => path.endsWith("/cover-source"))).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(head.querySelector("img")).toBeNull();
    expect(head.className).not.toContain("has-cover");
    expect(document.body.textContent ?? "").not.toMatch(/NOT_FOUND|NO_COVER|couldn.t load the photo|error/i);
  });

  it("an external photo that fails to load is dropped for the plain band, and nothing is revoked (an address is not an object URL)", async () => {
    mount({ source: () => json({ url: EXTERNAL }) });
    const image = await waitFor(() => { const found = document.querySelector("img.v2-trip-cover"); expect(found).not.toBeNull(); return found as HTMLImageElement; });
    fireEvent.error(image);
    await waitFor(() => expect(document.querySelector("img.v2-trip-cover")).toBeNull());
    expect((await header()).className).not.toContain("has-cover");
    expect(revoked).toEqual([]);
  });

  // The SAME table as the trip site's, the gateway's and the portal's tests: this page is the last wall.
  it.each([
    ["http", "http://images.example.test/a.jpg"],
    ["credentials", "https://user:pass@images.example.test/a.jpg"],
    ["an explicit port", "https://images.example.test:8443/a.jpg"],
    ["the default port written out", "https://images.example.test:443/a.jpg"],
    ["an IPv4 literal", "https://203.0.113.9/a.jpg"],
    ["an integer address", "https://2130706433/a.jpg"],
    ["a hex address", "https://0x7f.1/a.jpg"],
    ["an IPv6 literal", "https://[::1]/a.jpg"],
    ["a .lan name", "https://nas.lan/a.jpg"],
    ["a .local name", "https://printer.local/a.jpg"],
    ["an .internal name", "https://photos.internal/a.jpg"],
    ["a name with no dot", "https://intranet/a.jpg"],
    ["a percent-encoded host", "https://images.exampl%65.test/a.jpg"],
    ["a trailing-dot host", "https://images.example.test./a.jpg"],
    ["data:", "data:image/png;base64,iVBORw0KGgo="],
    ["javascript:", "javascript:alert(1)"],
    ["a protocol-relative address", "//images.example.test/a.jpg"],
    ["a site-relative path", "/media/hero.jpg"],
    ["over 2048 characters", `https://images.example.test/${"a".repeat(2048)}.jpg`],
    ["a tab inside", "https://images.exam\tple.test/a.jpg"],
    ["a newline inside", "https://images.example.test/a\n.jpg"],
    ["a space inside", "https://images.example.test/a b.jpg"],
    ["a backslash", "https://images.example.test\\@evil.test/a.jpg"],
    ["an upper-case host (not the parsed form)", "https://Images.Example.TEST/a.jpg"],
    ["not a string", 42],
  ])("a bad address reaching the page (%s) is not drawn: the plain band", async (_name, bad) => {
    const calls = mount({ source: () => json({ url: bad }) });
    const head = await header();
    await waitFor(() => expect(calls.some((path) => path.endsWith("/cover-source"))).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(head.querySelector("img")).toBeNull();
    expect(head.className).not.toContain("has-cover");
  });

  it.each([
    ["the request fails outright", () => Promise.reject(new TypeError("network down"))],
    ["the server errors (500)", () => json({ error: "INTERNAL" }, 500)],
    ["the answer is not an image", () => new Response("<html>nope</html>", { status: 200, headers: { "content-type": "text/html" } })],
  ])("when %s the address is NOT asked for (only a 404 opens the fallback), and the header is the plain band", async (_name, cover) => {
    const calls = mount({ cover: cover as Handler, source: () => json({ url: EXTERNAL }) });
    const head = await header();
    await waitFor(() => expect(calls.some((path) => path.endsWith("/cover"))).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(calls.filter((path) => path.endsWith("/cover-source"))).toEqual([]);
    expect(head.querySelector("img")).toBeNull();
    expect(head.className).not.toContain("has-cover");
  });

  it("switch off: neither the cover nor its address is requested", async () => {
    const calls = mount({ trip: { ...live, ui: { dashboardV2: false } }, source: () => json({ url: EXTERNAL }) });
    expect(await screen.findByRole("heading", { name: "Alsace Christmas markets" })).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(calls.filter((path) => path.includes("/cover"))).toEqual([]);
    expect(document.querySelector("img.v2-trip-cover")).toBeNull();
  });
});
