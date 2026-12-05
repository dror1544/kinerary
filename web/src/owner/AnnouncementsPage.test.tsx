import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import OwnerApp from "./OwnerApp";

type Call = { method: string; url: string; body: Record<string, unknown> | null; headers: Headers };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const SESSION = { owner: { id: "ownr_1", username: "dror" }, via: "session" };
const EMPTY_COUNTS = { email: {}, telegram_dm: {}, telegram_group: {} };

function stub(handler: (call: Call) => Response | undefined) {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: Call = { method: init?.method ?? "GET", url: String(input), body: init?.body ? JSON.parse(String(init.body)) : null, headers: new Headers(init?.headers) };
    calls.push(call);
    if (call.url === "/v1/owner/session") return json(SESSION);
    if (call.url.startsWith("/v1/owner/trips")) return json({ trips: [{ id: "trip_abcdefgh1", slug: "alsace", state: "active", active: true, owner: null, memberCount: 3, lastActivityAt: null, channels: [] }] });
    if (call.url === "/v1/owner/announcements/consent") return json({ consent: { email: { in: 0, out: 1 }, telegram_dm: { in: 2, out: 3 } } });
    return handler(call) ?? json({}, 404);
  }));
  return calls;
}
function renderPage() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={queryClient}><MemoryRouter initialEntries={["/owner/announcements"]}><Routes><Route path="/owner/*" element={<OwnerApp />} /></Routes></MemoryRouter></QueryClientProvider>);
}
const announcement = (over: Record<string, unknown> = {}) => ({
  id: "ann_00000000000000000000000000000001", subjectEn: "Captions", subjectHe: "", textEn: "Edit captions now.", textHe: "", audience: { kind: "organizers", state: null, tripId: null },
  channels: ["telegram_dm"], groupPost: false, state: "draft", createdAt: "2026-12-05T10:00:00Z", updatedAt: "2026-12-05T10:00:00Z", sentAt: null, completedAt: null, ...over,
});

describe("the owner's Announcements page", () => {
  beforeEach(() => { vi.unstubAllGlobals(); document.cookie = "kit_owner_csrf=csrf-value; Path=/"; });

  it("composes, previews the recipient counts per channel, tests on the owner, and sends only after a confirmation; every call is to /v1/owner", async () => {
    const draft = announcement();
    const calls = stub(({ method, url }) => {
      if (method === "GET" && url.startsWith("/v1/owner/announcements?")) return json({ announcements: [] });
      if (method === "POST" && url === "/v1/owner/announcements") return json({ announcement: draft }, 201);
      if (method === "PATCH" && url === `/v1/owner/announcements/${draft.id}`) return json({ announcement: draft });
      if (url === `/v1/owner/announcements/${draft.id}/preview`) return json({
        audience: { candidates: 5, excludedTripRunning: 2, excludedNoSite: 1 },
        telegramDm: { available: true, recipients: 3, excluded: { optedOut: 1, noChat: 1 } },
        email: { available: true, recipients: 0, excluded: { optedOut: 0, noAddress: 4 } },
        group: { groups: 1, excluded: { tripRunning: 1, optedOut: 0, noGroup: 0 } }, readiness: null,
      });
      if (url === `/v1/owner/announcements/${draft.id}/test`) return json({ results: { telegram_dm: "sent" } });
      if (url === `/v1/owner/announcements/${draft.id}/send`) return json({ queued: { email: 0, telegramDm: 3, telegramGroup: 1 }, state: "sending" }, 202);
      return undefined;
    });
    renderPage();
    expect(await screen.findByRole("heading", { name: "Announcements" })).toBeInTheDocument();
    expect(await screen.findByText(/Telegram 2 in \/ 3 out/)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Subject (English)"), { target: { value: "Captions" } });
    fireEvent.change(screen.getByLabelText("Text (English)"), { target: { value: "Edit captions now." } });
    fireEvent.click(screen.getByLabelText(/Also post in each trip/));
    fireEvent.click(screen.getByRole("button", { name: "Preview recipients" }));

    const recipients = await screen.findByRole("region", { name: "Recipients" });
    expect(recipients).toHaveTextContent("Telegram: 3 will get it");
    expect(recipients).toHaveTextContent("1 opted out, 1 with no chat");
    expect(recipients).toHaveTextContent("Email: 0 will get it");
    expect(recipients).toHaveTextContent("4 with no address");
    expect(recipients).toHaveTextContent("Trip groups: 1 will be posted to");
    expect(recipients).toHaveTextContent("2 members left out: their trip is running now.");
    expect(recipients).toHaveTextContent("1 person left out: their only trip is still being planned");
    const created = calls.find((c) => c.method === "POST" && c.url === "/v1/owner/announcements")!;
    expect(created.body).toMatchObject({ subjectEn: "Captions", textEn: "Edit captions now.", channels: ["telegram_dm"], groupPost: true, audience: { kind: "organizers" } });
    expect(created.headers.get("x-csrf-token")).toBe("csrf-value");

    fireEvent.click(screen.getByRole("button", { name: /Send test to me \(English\)/ }));
    expect(await screen.findByRole("status")).toHaveTextContent("It went to you only");
    const test = calls.find((c) => c.url.endsWith("/test"))!;
    expect(test.body).toEqual({ channels: ["telegram_dm"], language: "en" });
    expect(Object.keys(test.body!).sort()).toEqual(["channels", "language"]);

    expect(calls.some((c) => c.url.endsWith("/send"))).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Send…" }));
    expect(calls.some((c) => c.url.endsWith("/send"))).toBe(false);
    expect(screen.getByText(/Send to 4 recipients\?/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Yes, send" }));
    await waitFor(() => expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/send"))).toBe(true));
    expect(await screen.findByText(/Queued: 3 Telegram, 0 email, 1 group post/)).toBeInTheDocument();

    for (const c of calls) expect(c.url.startsWith("/v1/owner/"), c.url).toBe(true);
  });

  it("a sent announcement is shown read-only, and a refusal from the server is said in words", async () => {
    const sent = announcement({ state: "sent", sentAt: "2026-12-05T11:00:00Z" });
    stub(({ method, url }) => {
      if (method === "GET" && url.startsWith("/v1/owner/announcements?")) return json({ announcements: [{ ...sent, deliveries: { ...EMPTY_COUNTS, telegram_dm: { sent: 3, opted_out: 1 } } }] });
      return undefined;
    });
    renderPage();
    expect(await screen.findByText("Captions")).toBeInTheDocument();
    expect(screen.getByRole("row", { name: /Captions/ })).toHaveTextContent(/sent\s*3\s*0\s*1/);
    fireEvent.click(screen.getByRole("button", { name: "View" }));
    expect(screen.getByRole("heading", { name: /read only/ })).toBeInTheDocument();
    expect(screen.getByLabelText("Text (English)")).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Save draft" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Preview recipients" })).not.toBeInTheDocument();
  });

  it("says why a send was refused, and keeps the draft", async () => {
    const draft = announcement();
    stub(({ method, url }) => {
      if (method === "GET" && url.startsWith("/v1/owner/announcements?")) return json({ announcements: [{ ...draft, deliveries: EMPTY_COUNTS }] });
      if (method === "PATCH") return json({ announcement: draft });
      if (url.endsWith("/preview")) return json({ audience: { candidates: 0, excludedTripRunning: 0 }, email: { available: false, recipients: 0, excluded: { optedOut: 0, noAddress: 0 } }, readiness: null });
      if (url.endsWith("/send")) return json({ error: "CHANNEL_UNAVAILABLE", channel: "email" }, 409);
      return undefined;
    });
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "Preview recipients" }));
    expect(await screen.findByRole("region", { name: "Recipients" })).toHaveTextContent("Email: not available on this server");
    fireEvent.click(screen.getByRole("button", { name: "Send…" }));
    fireEvent.click(screen.getByRole("button", { name: "Yes, send" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/cannot send on that channel/i);
    expect((screen.getByLabelText("Text (English)") as HTMLTextAreaElement).value).toBe("Edit captions now.");
  });
});
