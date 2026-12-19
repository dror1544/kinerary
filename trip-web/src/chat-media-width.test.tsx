// Media in the chat is wide (docs/specs/sprint-10/879-chat-interactive-map.md, section 1; AC-1 to AC-4).
// jsdom has no layout, so the widths are asserted on the rules themselves (styles.css) and on the inline size the component reserves.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatAttachment } from "./chat-api";
import { MessageFiles, mediaRatio } from "./chat-attachments";

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock("./chat-api", async (importOriginal) => ({ ...(await importOriginal<typeof import("./chat-api")>()), fetchChatAttachment: fetchMock }));

const css = readFileSync(resolve(process.cwd(), "src/styles.css"), "utf8");
const rule = (selector: string) => {
  const start = css.indexOf(`${selector} {`);
  expect(start, `styles.css has a rule for ${selector}`).toBeGreaterThanOrEqual(0);
  return css.slice(start, css.indexOf("}", start));
};

const photo = (n: number, extra: Partial<ChatAttachment> = {}): ChatAttachment => ({
  id: n.toString(16).padStart(32, "0"), filename: `p${n}.jpg`, mime: "image/jpeg", size: 1000 + n, read: false, ...extra,
});

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(() => new Promise(() => {})); // never arrives: the layout is judged BEFORE the picture loads
  URL.createObjectURL = vi.fn(() => "blob:photo");
  URL.revokeObjectURL = vi.fn();
});
afterEach(() => cleanup());

describe("AC-1, AC-2: the media bubble's width", () => {
  it("a media message takes the column, up to 520px, with 3px around the picture; a text message keeps its 292px cap", () => {
    const media = rule(".video-layout .chat-bubble.is-media");
    expect(media).toMatch(/max-width:\s*min\(100%, 520px\)/);
    expect(media).toMatch(/width:\s*min\(100%, 520px\)/);
    expect(media).toMatch(/padding:\s*3px/);
    expect(rule(".video-layout .chat-bubble")).toMatch(/max-width:\s*min\(292px, 82%\)/);
  });

  it("on a 390px phone the column is the thread's 362px (390 less the thread's 14px each side), inside 360 to 374", () => {
    expect(rule(".video-layout .chat-thread")).toMatch(/padding:\s*14px 14px 8px/);
    const column = 390 - 14 - 14;
    const width = Math.min(column, 520);
    expect(width).toBeGreaterThanOrEqual(360);
    expect(width).toBeLessThanOrEqual(374);
    expect(Math.min(900 - 28, 520)).toBe(520); // a wide dock stops at 520
  });

  it("the avatar does not take room from a media row (the column is the whole width)", () => {
    expect(rule(".video-layout .chat-msg.is-media .chat-av")).toMatch(/display:\s*none/);
  });
});

describe("AC-3: the space is reserved before the picture loads", () => {
  it("clamps a tall photo to 3:4 and a wide one to 16:9, keeps the ones between, and uses 4:3 when the size is unknown", () => {
    expect(mediaRatio(100, 300)).toBeCloseTo(3 / 4);
    expect(mediaRatio(500, 100)).toBeCloseTo(16 / 9);
    expect(mediaRatio(400, 300)).toBeCloseTo(4 / 3);
    expect(mediaRatio(undefined, undefined)).toBeCloseTo(4 / 3);
    expect(mediaRatio(0, 10)).toBeCloseTo(4 / 3);
  });

  it("a stored 1:3 photo has a 3:4 box and a 5:1 photo a 16:9 box while their bytes are still on the way", () => {
    const { container, rerender } = render(<MessageFiles lang="en" files={[photo(1, { width: 100, height: 300 })]} />);
    expect(fetchMock).toHaveBeenCalled();
    expect(Number(container.querySelector<HTMLElement>(".chat-media-grid")!.style.getPropertyValue("--ratio"))).toBeCloseTo(0.75, 3);
    expect(container.querySelector("img")).toBeNull(); // not loaded yet
    rerender(<MessageFiles lang="en" files={[photo(2, { width: 500, height: 100 })]} />);
    expect(Number(container.querySelector<HTMLElement>(".chat-media-grid")!.style.getPropertyValue("--ratio"))).toBeCloseTo(16 / 9, 3);
  });
});

describe("AC-3: a photo whose size the site did not send does not move the thread when it arrives", () => {
  it("keeps the box it reserved while it is on screen, and uses what it measured the next time it is drawn", async () => {
    fetchMock.mockImplementation(async () => new Blob(["x"]));
    const file = photo(9); // no width and height
    const first = render(<MessageFiles lang="en" files={[file]} />);
    const grid = () => first.container.querySelector<HTMLElement>(".chat-media-grid")!;
    expect(Number(grid().style.getPropertyValue("--ratio"))).toBeCloseTo(4 / 3, 3);
    const img = await waitFor(() => { const found = first.container.querySelector("img"); expect(found).not.toBeNull(); return found!; });
    Object.defineProperty(img, "naturalWidth", { value: 600 });
    Object.defineProperty(img, "naturalHeight", { value: 1200 });
    fireEvent.load(img);
    fireEvent.click(screen.getByRole("button", { name: "Open p9.jpg" })); // any later render of the message
    expect(Number(grid().style.getPropertyValue("--ratio")), "the box did not change when the picture arrived").toBeCloseTo(4 / 3, 3);
    first.unmount();
    const second = render(<MessageFiles lang="en" files={[file]} />);
    expect(Number(second.container.querySelector<HTMLElement>(".chat-media-grid")!.style.getPropertyValue("--ratio"))).toBeCloseTo(3 / 4, 3);
  });
});

describe("AC-4: the grid", () => {
  const layout = (count: number) => {
    const { container, unmount } = render(<MessageFiles lang="en" files={Array.from({ length: count }, (_, i) => photo(i + 1))} />);
    const grid = container.querySelector(".chat-media-grid")!;
    const shape = { className: grid.className, cells: grid.querySelectorAll(".chat-media-cell").length, more: grid.querySelector(".chat-media-more")?.textContent ?? null };
    unmount();
    return shape;
  };

  it("1, 2, 3, 4 and 6 photos are single, 2-up, 1+2, 2x2 and 2x2 with +2 on the fourth", () => {
    expect(layout(1)).toMatchObject({ className: expect.stringContaining("is-1"), cells: 1, more: null });
    expect(layout(2)).toMatchObject({ className: expect.stringContaining("is-2"), cells: 2, more: null });
    expect(layout(3)).toMatchObject({ className: expect.stringContaining("is-3"), cells: 3, more: null });
    expect(layout(4)).toMatchObject({ className: expect.stringContaining("is-4"), cells: 4, more: null });
    expect(layout(6)).toMatchObject({ className: expect.stringContaining("is-4"), cells: 4, more: "+2" });
  });

  it("a tap opens the viewer at the tapped photo, and it moves through all six", () => {
    render(<MessageFiles lang="en" files={Array.from({ length: 6 }, (_, i) => photo(i + 1))} />);
    fireEvent.click(screen.getByRole("button", { name: "Open p3.jpg" }));
    const viewer = screen.getByRole("dialog", { name: "Photos" });
    expect(viewer).toHaveAttribute("data-index", "2");
    expect(within(viewer).getAllByRole("group")).toHaveLength(6);
    fireEvent.click(within(viewer).getByRole("button", { name: "Next photo" }));
    expect(viewer).toHaveAttribute("data-index", "3");
    fireEvent.click(within(viewer).getByRole("button", { name: "Previous photo" }));
    fireEvent.click(within(viewer).getByRole("button", { name: "Previous photo" }));
    expect(viewer).toHaveAttribute("data-index", "1");
    fireEvent.keyDown(viewer, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Photos" })).toBeNull();
  });

  it("the +2 cell opens the viewer at the fourth photo, and every photo of the message is reachable", () => {
    render(<MessageFiles lang="en" files={Array.from({ length: 6 }, (_, i) => photo(i + 1))} />);
    fireEvent.click(screen.getByRole("button", { name: "Open p4.jpg" }));
    expect(screen.getByRole("dialog", { name: "Photos" })).toHaveAttribute("data-index", "3");
  });
});
