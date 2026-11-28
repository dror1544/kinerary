/**
 * The album button, once a trip's photos go to the owner's library through the control plane (#699, AC-15, AC-18, AC-20):
 *   - the site's own Immich (`immich: true`) draws the album section with its upload, exactly as before;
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

function show(health: Record<string, unknown>) {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ googleClientId: null, telegramBotUsername: null, ...health }), { status: 200, headers: { "content-type": "application/json" } })));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><ImmichAlbum lang="en" config={{ phases: [{ id: "ny", title: { en: "New York", he: "ניו יורק" } }] } as never} /></QueryClientProvider>);
}

describe("the album section follows the library state the site reports", () => {
  it("the site's own Immich: the link and the upload, as before", async () => {
    show({ immich: true });
    expect(await screen.findByText("Open album link")).toBeInTheDocument();
    expect(screen.getByText("Upload to connected album")).toBeInTheDocument();
  });

  it("the owner's library with a share link: the link only, never an upload", async () => {
    show({ immich: false, photo_library: { sync: "control_plane", album_link: true } });
    expect(await screen.findByText("Open album link")).toBeInTheDocument();
    expect(screen.queryByText("Upload to connected album")).toBeNull();
    expect(screen.queryByText("Upload pending files")).toBeNull();
  });

  it("the owner's library with no share link (Google Photos, or none yet): nothing is drawn", async () => {
    const { container } = show({ immich: false, photo_library: { sync: "control_plane", album_link: false } });
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(container.textContent).toBe("");
  });
});
