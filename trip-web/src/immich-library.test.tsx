/**
 * The album button, once a trip's photos go to the owner's library through the control plane (#699, AC-15, AC-18, AC-20):
 *   - the site's own Immich (`album` and `upload` both true) draws the album section with its upload, exactly as before;
 *   - with the library road on, the section appears only when the site holds a share link, and has no upload
 *     (the site sends every photo itself);
 *   - with the library road on and no link, nothing is drawn: a Google Photos trip has no public album button.
 * The server half is tests/photo-library-site.test.js.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ImmichAlbum } from "./immich";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

// The member-only /api/photo-album/capabilities, or null for a session that cannot read it. The unauthenticated health route is
// never consulted: it says the same whatever the switch is.
function show(capabilities: Record<string, unknown> | null) {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    if (!String(input).includes("/api/photo-album/capabilities")) return new Response("{}", { status: 404 });
    return capabilities
      ? new Response(JSON.stringify(capabilities), { status: 200, headers: { "content-type": "application/json" } })
      : new Response("{}", { status: 401 });
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><ImmichAlbum lang="en" config={{ phases: [{ id: "ny", title: { en: "New York", he: "ניו יורק" } }] } as never} /></QueryClientProvider>);
}

describe("the album section follows the library state the site reports", () => {
  it("the site's own Immich: the link and the upload, as before", async () => {
    show({ album: true, upload: true });
    expect(await screen.findByText("Open album link")).toBeInTheDocument();
    expect(screen.getByText("Upload to connected album")).toBeInTheDocument();
  });

  it("a session that cannot read the capabilities route sees nothing, never an upload that would be refused", async () => {
    const { container } = show(null);
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(container.textContent).toBe("");
  });

  it("the owner's library with a share link: the link only, never an upload", async () => {
    show({ album: true, upload: false });
    expect(await screen.findByText("Open album link")).toBeInTheDocument();
    expect(screen.queryByText("Upload to connected album")).toBeNull();
    expect(screen.queryByText("Upload pending files")).toBeNull();
  });

  it("the owner's library with no share link (Google Photos, or none yet): nothing is drawn", async () => {
    const { container } = show({ album: false, upload: false });
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(container.textContent).toBe("");
  });
});
