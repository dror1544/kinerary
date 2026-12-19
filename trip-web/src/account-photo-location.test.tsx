import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Account } from "./account";

// The "Photo location" setting on the Account page: a short label, and the elaboration behind a small info button (owner's request, 2026-12-09).
const clients: QueryClient[] = [];
function mount(lang: "en" | "he") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  clients.push(client);
  return render(
    <QueryClientProvider client={client}>
      <Account currentUser={{ username: "alice" }} lang={lang} />
    </QueryClientProvider>,
  );
}
function mockFetch() {
  const fn = vi.fn(async (_url: string, _init: RequestInit = {}) =>
    new Response(JSON.stringify({ ok: true, googleClientId: null }), { status: 200, headers: { "content-type": "application/json" } }),
  );
  vi.stubGlobal("fetch", fn);
  return fn;
}
afterEach(() => {
  cleanup();
  clients.forEach((c) => c.clear());
  clients.length = 0;
  vi.unstubAllGlobals();
  localStorage.clear();
});

const COPY = {
  en: {
    label: "Share where my photos were taken",
    info: "More about this setting",
    detail: /Turn it off and the place is removed from your photos, old and new/,
    unrecoverable: "A place that is removed cannot be recovered, even if you turn the setting back on.",
  },
  he: {
    label: "לשתף איפה התמונות שלי צולמו",
    info: "פרטים נוספים על ההגדרה",
    detail: /בכיבוי, המיקום מוסר מכל התמונות שלך, הישנות והחדשות/,
    unrecoverable: "מיקום שהוסר לא ניתן לשחזור, גם אם תדליק את ההגדרה שוב.",
  },
} as const;

for (const lang of ["en", "he"] as const) {
  const t = COPY[lang];
  it(`${lang}: the label is the visible line and the long text stays hidden until the info button is used`, () => {
    mockFetch();
    mount(lang);
    expect(screen.getByLabelText(t.label)).toBeInTheDocument();
    expect(screen.queryByText(t.detail)).not.toBeInTheDocument();
    const info = screen.getByRole("button", { name: t.info });
    expect(info).toHaveAttribute("aria-expanded", "false");
    expect(info).toHaveAttribute("aria-controls");
  });

  it(`${lang}: a click opens the elaboration, a second click closes it, and aria-expanded follows`, () => {
    mockFetch();
    mount(lang);
    const info = screen.getByRole("button", { name: t.info });
    fireEvent.click(info);
    expect(info).toHaveAttribute("aria-expanded", "true");
    const detail = screen.getByText(t.detail);
    expect(detail).toBeVisible();
    expect(detail).toHaveTextContent(t.unrecoverable); // a removed place is gone for good (the PUT nulls it), even if the setting goes back on
    expect(detail.id).toBe(info.getAttribute("aria-controls"));
    fireEvent.click(info);
    expect(info).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText(t.detail)).not.toBeInTheDocument();
  });

  it(`${lang}: Escape closes it, and the info control is a real button the keyboard can use`, () => {
    mockFetch();
    mount(lang);
    const info = screen.getByRole("button", { name: t.info });
    expect(info.tagName).toBe("BUTTON"); // Enter and Space activate it with no handler of ours
    expect(info).toHaveAttribute("type", "button"); // it never submits a form or flips the checkbox
    fireEvent.click(info);
    expect(screen.getByText(t.detail)).toBeInTheDocument();
    fireEvent.keyDown(info, { key: "Escape" });
    expect(info).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText(t.detail)).not.toBeInTheDocument();
  });

  it(`${lang}: the checkbox still saves the choice, and the info button does not touch it`, async () => {
    const fetch = mockFetch();
    mount(lang);
    fireEvent.click(screen.getByRole("button", { name: t.info }));
    expect(fetch.mock.calls.some(([url]) => url === "/api/auth/photo-location")).toBe(false);
    const box = screen.getByLabelText(t.label);
    expect(box).toBeChecked();
    fireEvent.click(box);
    await waitFor(() => expect(fetch.mock.calls.some(([url]) => url === "/api/auth/photo-location")).toBe(true));
    const call = fetch.mock.calls.find(([url]) => url === "/api/auth/photo-location")!;
    expect(call[1]!.method).toBe("PUT");
    expect(JSON.parse(String(call[1]!.body))).toEqual({ share: false });
  });
}
