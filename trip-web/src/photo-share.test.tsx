import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PhotoShareActions } from "./photo-share";
import { PhotosView } from "./App";
import { tokenStore } from "./api";

const SIGNED = "/api/photos/file/memory.jpg?exp=4102444800&sig=abc";
const SHARE = "/photo/photo-1?s=capability";
const photo = { id: "photo-1", filename: "memory.jpg", originalName: "Memory.jpg", url: SIGNED, shareUrl: SHARE };

// jsdom has none of these; each test sets what the device under test would have.
function setNav(name: "share" | "canShare" | "clipboard", value: unknown) {
  Object.defineProperty(navigator, name, { value, configurable: true, writable: true });
}
function clearNav() {
  for (const name of ["share", "canShare", "clipboard"] as const) delete (navigator as unknown as Record<string, unknown>)[name];
}

describe("PhotoShareActions: share", () => {
  beforeEach(() => { clearNav(); });
  afterEach(() => { cleanup(); clearNav(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it("hands the public share link, absolute, to the system share sheet, and never the signed file link", async () => {
    const share = vi.fn().mockResolvedValue(undefined);
    setNav("share", share);
    render(<PhotoShareActions photo={photo} lang="en" title="First night" />);
    fireEvent.click(screen.getByRole("button", { name: /share photo/i }));
    await waitFor(() => expect(share).toHaveBeenCalledTimes(1));
    const arg = share.mock.calls[0][0];
    expect(arg).toEqual({ url: `${location.origin}${SHARE}`, title: "First night" });
    expect(JSON.stringify(arg)).not.toContain("sig=abc");
    expect(JSON.stringify(arg)).not.toContain("/api/photos/file");
  });

  it("copies the link and says so when the browser has no share sheet", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    setNav("clipboard", { writeText });
    render(<PhotoShareActions photo={photo} lang="en" title="First night" />);
    fireEvent.click(screen.getByRole("button", { name: /share photo/i }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(`${location.origin}${SHARE}`));
    expect(await screen.findByText("Link copied")).toBeInTheDocument();
    expect(writeText.mock.calls[0][0]).not.toContain("sig=abc");
  });

  it("shows the link selected for a hand copy when the clipboard is refused, instead of failing silently", async () => {
    setNav("clipboard", { writeText: vi.fn().mockRejectedValue(new Error("denied")) });
    render(<PhotoShareActions photo={photo} lang="en" title="First night" />);
    fireEvent.click(screen.getByRole("button", { name: /share photo/i }));
    const field = await screen.findByRole("textbox", { name: /photo link/i });
    expect(field).toHaveValue(`${location.origin}${SHARE}`);
    expect(screen.queryByText("Link copied")).not.toBeInTheDocument();
  });

  it("falls back to copying when the share sheet itself fails, but stays quiet when the person cancels it", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    setNav("clipboard", { writeText });
    setNav("share", vi.fn().mockRejectedValue(new DOMException("cancelled", "AbortError")));
    render(<PhotoShareActions photo={photo} lang="en" title="t" />);
    fireEvent.click(screen.getByRole("button", { name: /share photo/i }));
    await new Promise((r) => setTimeout(r, 10));
    expect(writeText).not.toHaveBeenCalled();

    setNav("share", vi.fn().mockRejectedValue(new DOMException("blocked", "NotAllowedError")));
    fireEvent.click(screen.getByRole("button", { name: /share photo/i }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
  });

  it("hides the share button when the photo has no share link, and still offers the download", () => {
    render(<PhotoShareActions photo={{ ...photo, shareUrl: undefined }} lang="en" title="t" />);
    expect(screen.queryByRole("button", { name: /share photo/i })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /download photo/i })).toBeInTheDocument();
  });

  it("is in Hebrew with Hebrew labels", () => {
    render(<PhotoShareActions photo={photo} lang="he" title="t" />);
    expect(screen.getByRole("button", { name: "שיתוף תמונה" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "הורדת תמונה" })).toBeInTheDocument();
  });
});

describe("PhotoShareActions: download", () => {
  const blob = new Blob(["x"], { type: "image/jpeg" });
  let fetchMock: ReturnType<typeof vi.fn>;
  let revoke: ReturnType<typeof vi.fn>;
  let timers: Array<() => void>;
  beforeEach(() => {
    clearNav();
    fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, blob: async () => blob });
    vi.stubGlobal("fetch", fetchMock);
    revoke = vi.fn();
    URL.createObjectURL = vi.fn().mockReturnValue("blob:photo-1");
    URL.revokeObjectURL = revoke as unknown as typeof URL.revokeObjectURL;
    timers = [];
    // Only the long revoke timer is held back, so the test can say when it fires; everything else (waitFor's own) runs for real.
    const realSetTimeout = window.setTimeout.bind(window);
    vi.spyOn(window, "setTimeout").mockImplementation(((fn: () => void, ms?: number) => {
      if (ms === 30000) { timers.push(fn); return 0; }
      return realSetTimeout(fn, ms);
    }) as unknown as typeof window.setTimeout);
  });
  afterEach(() => { cleanup(); clearNav(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it("fetches the signed file and shares it as a file where the device can (Save to Photos / Files)", async () => {
    const share = vi.fn().mockResolvedValue(undefined);
    setNav("share", share);
    setNav("canShare", vi.fn().mockReturnValue(true));
    render(<PhotoShareActions photo={photo} lang="en" title="t" />);
    fireEvent.click(screen.getByRole("button", { name: /download photo/i }));
    await waitFor(() => expect(share).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenCalledWith(SIGNED);
    const arg = share.mock.calls[0][0];
    expect(arg.files).toHaveLength(1);
    expect(arg.files[0]).toBeInstanceOf(File);
    expect(arg.files[0].name).toBe("Memory.jpg");
    expect(arg.url).toBeUndefined();
  });

  it("saves through an anchor download with the original name where files cannot be shared, then revokes the object URL", async () => {
    setNav("share", vi.fn());
    setNav("canShare", vi.fn().mockReturnValue(false));
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      expect(this.download).toBe("Memory.jpg");
      expect(this.href).toContain("blob:photo-1");
    });
    render(<PhotoShareActions photo={photo} lang="en" title="t" />);
    fireEvent.click(screen.getByRole("button", { name: /download photo/i }));
    await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
    expect(navigator.share).not.toHaveBeenCalled();
    expect(revoke).not.toHaveBeenCalled();
    timers.forEach((run) => run());
    expect(revoke).toHaveBeenCalledWith("blob:photo-1");
    expect(document.querySelector("a[download]")).toBeNull();
  });

  it("falls back to the anchor download when there is no share API at all", async () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    render(<PhotoShareActions photo={{ ...photo, originalName: undefined }} lang="en" title="t" />);
    fireEvent.click(screen.getByRole("button", { name: /download photo/i }));
    await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
  });

  it("tells the person, in a visible message, when the file cannot be fetched", async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 403, blob: async () => blob });
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    render(<PhotoShareActions photo={photo} lang="en" title="t" />);
    fireEvent.click(screen.getByRole("button", { name: /download photo/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/could not download/i);
    expect(click).not.toHaveBeenCalled();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it("says so in Hebrew when the fetch throws", async () => {
    fetchMock.mockRejectedValue(new TypeError("network"));
    render(<PhotoShareActions photo={photo} lang="he" title="t" />);
    fireEvent.click(screen.getByRole("button", { name: "הורדת תמונה" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("לא ניתן להוריד");
  });

  it("falls back to the anchor download when the file share is refused (the tap's permission lapsed during the fetch)", async () => {
    setNav("share", vi.fn().mockRejectedValue(new DOMException("no gesture", "NotAllowedError")));
    setNav("canShare", vi.fn().mockReturnValue(true));
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    render(<PhotoShareActions photo={photo} lang="en" title="t" />);
    fireEvent.click(screen.getByRole("button", { name: /download photo/i }));
    await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
  });
});

describe("the album shows the buttons on each photo", () => {
  afterEach(() => { cleanup(); clearNav(); vi.unstubAllGlobals(); });
  it("draws Share and Download under a photo that has a share link, and only Download under one that has none", async () => {
    localStorage.clear(); tokenStore.set("member-token");
    const user = { username: "alice", name_en: "Alice", color: "#123456" };
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async (url: string) => {
      if (url === "/api/photos") return { ok: true, status: 200, json: async () => [
        { id: "p1", filename: "a.jpg", url: SIGNED, shareUrl: SHARE, originalName: "a.jpg", phase: "x", caption: "With link", username: "alice", uploadedAt: "2026-05-01T18:00:00.000Z", user },
        { id: "p2", filename: "b.jpg", url: SIGNED, originalName: "b.jpg", phase: "x", caption: "No link", username: "alice", uploadedAt: "2026-05-01T18:00:00.000Z", user },
      ] };
      return { ok: true, status: 200, json: async () => ({}) };
    }));
    render(<QueryClientProvider client={new QueryClient()}><PhotosView lang="en" config={{ phases: [] }} currentUser={{ username: "alice", name_en: "Alice" }} /></QueryClientProvider>);
    await screen.findByText("With link");
    expect(screen.getAllByRole("button", { name: /download photo/i })).toHaveLength(2);
    expect(screen.getAllByRole("button", { name: /share photo/i })).toHaveLength(1);
  });
});
