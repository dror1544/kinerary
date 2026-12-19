import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createBooking,
  createBudgetItem,
  deleteBooking,
  deleteBudgetItem,
  deletePhoto,
  extractBookingDetails,
  getAuthenticatedDocument,
  createItineraryItem,
  deleteItineraryItem,
  postPhotoComment,
  tokenStore,
  togglePhotoReaction,
  updateItineraryItem,
  updateBooking,
  updateBudgetItem,
  uploadPhoto,
  uploadBookingAppleWallet,
  uploadBookingConfirmation,
} from "./api";
import App, { avatarUrl, BookingCreatePanel, BookingEditPanel, BudgetView, classicHrefForLocation, coordinatesFromLocationUrl, dailyMapStops, mapPins, AccountPage, PhotosView, safeExternalUrl, wrappedMapIndex } from "./App";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("Modern trip SPA", () => {
  it("shows the login experience when no runtime token exists", () => {
    localStorage.clear();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <App />
      </QueryClientProvider>,
    );
    expect(screen.getByRole("heading", { name: /open your trip/i })).toBeInTheDocument();
  });

  it("recognizes the gateway runtime session marker", () => {
    localStorage.clear();
    localStorage.setItem("trip-token", "runtime-gateway-session");
    expect(tokenStore.get()).toBe("runtime-gateway-session");
  });

  it("migrates an existing Modern session when opening Classic", () => {
    localStorage.clear();
    localStorage.setItem("tripToken", "existing-modern-session");
    expect(tokenStore.get()).toBe("existing-modern-session");
    expect(localStorage.getItem("trip-token")).toBe("existing-modern-session");
  });

  it("shares a Modern login with Classic legacy utilities", () => {
    localStorage.clear();
    tokenStore.set("shared-session");
    expect(localStorage.getItem("tripToken")).toBe("shared-session");
    expect(localStorage.getItem("trip-token")).toBe("shared-session");
    localStorage.setItem("trip-user", JSON.stringify({ username: "alice" }));
    tokenStore.clear();
    expect(localStorage.getItem("trip-user")).toBeNull();
  });

  it("points Classic fallback at the API server during local Vite preview", () => {
    expect(classicHrefForLocation("/classic.html", "127.0.0.1", "4185")).toBe("http://127.0.0.1:3000/classic.html");
    expect(classicHrefForLocation("/t/demo/classic.html", "example.com", "")).toBe("/t/demo/classic.html");
  });

  it("keeps only dated itinerary locations and orders them chronologically for the map", () => {
    const stops = dailyMapStops([
      { item_uid: "later", phase_id: "tokyo", date: "2026-05-02", time: "09:00", time_sort: 540, item_type: "activity", text_he: "מאוחר", location_url: "https://maps.example/later" },
      { item_uid: "no-link", phase_id: "tokyo", date: "2026-05-01", time: "08:00", time_sort: 480, item_type: "activity", text_he: "ללא קישור" },
      { item_uid: "waze", phase_id: "tokyo", date: "2026-05-01", time: "11:00", time_sort: 660, item_type: "activity", text_he: "וייז", waze_url: "https://waze.com/ul?q=stop" },
      { item_uid: "early", phase_id: "tokyo", date: "2026-05-01", time: "10:00", time_sort: 600, item_type: "activity", text_he: "מוקדם", location_url: "https://maps.example/early" },
      { item_uid: "undated", phase_id: "tokyo", item_type: "activity", text_he: "ללא תאריך", location_url: "https://maps.example/undated" },
    ]);

    expect(stops.map((item) => item.item_uid)).toEqual(["early", "waze", "later"]);
  });

  it("uses only explicit coordinates from saved map links for map pins", () => {
    expect(coordinatesFromLocationUrl("https://www.google.com/maps/@31.7683,35.2137,14z")).toEqual({ lat: 31.7683, lng: 35.2137 });
    expect(coordinatesFromLocationUrl("https://maps.google.com/?q=31.7683,35.2137")).toEqual({ lat: 31.7683, lng: 35.2137 });
    expect(coordinatesFromLocationUrl("https://www.google.com/maps/search/?api=1&query=Old+City")).toBeNull();
    expect(coordinatesFromLocationUrl("https://maps.example/?q=91,181")).toBeNull();
  });

  it("orders map pins by phase visit order, then daily stop order", () => {
    const config = {
      phases: [
        { id: "tokyo", title: { en: "Tokyo", he: "טוקיו" }, mapStop: { lat: 35.67, lng: 139.65 } },
        { id: "kyoto", title: { en: "Kyoto", he: "קיוטו" }, mapStop: { lat: 35.01, lng: 135.76 } },
      ],
    } as unknown as Parameters<typeof mapPins>[0];
    const items = [{
      item_uid: "kyoto-stop", phase_id: "kyoto", date: "2026-05-03", time: "10:00", time_sort: 600,
      item_type: "activity", text_he: "קיוטו", text_en: "Kyoto stop", location_url: "https://www.google.com/maps/@35.02,135.77,14z",
    }, {
      item_uid: "kyoto-waze", phase_id: "kyoto", date: "2026-05-03", time: "12:00", time_sort: 720,
      item_type: "activity", text_he: "מקדש", text_en: "Temple", waze_url: "https://waze.com/ul?ll=35.03%2C135.78&navigate=yes",
    }];

    expect(mapPins(config, items, "en").map((pin) => pin.id)).toEqual(["stay:tokyo", "stay:kyoto", "stop:kyoto-stop", "stop:kyoto-waze"]);
    expect(mapPins(config, items, "en")[3]).toMatchObject({ phaseId: "kyoto", date: "2026-05-03", itemUid: "kyoto-waze" });
  });

  it("wraps map navigation from either end of the visit order", () => {
    expect([wrappedMapIndex(-1, 4), wrappedMapIndex(0, 4), wrappedMapIndex(4, 4), wrappedMapIndex(5, 4)]).toEqual([3, 0, 0, 1]);
    expect(wrappedMapIndex(-1, 0)).toBe(0);
  });

  it("uses the living-itinerary endpoints for organizer revisions", async () => {
    localStorage.clear();
    tokenStore.set("organizer-token");
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ revision: "rev_2", item_uid: "item_1", ok: true }) });
    vi.stubGlobal("fetch", fetchMock);
    const input = { phase_id: "tokyo", date: "2026-05-01", text_he: "ארוחת ערב", text_en: "Dinner", time: "19:00", item_type: "meal" };

    await createItineraryItem(input);
    await updateItineraryItem("item/1", input);
    await deleteItineraryItem("item/1");

    expect(fetchMock.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      ["/api/itinerary/items", "POST"],
      ["/api/itinerary/items/item%2F1", "PATCH"],
      ["/api/itinerary/items/item%2F1", "DELETE"],
    ]);
    const postHeaders = fetchMock.mock.calls[0][1]?.headers as Headers;
    expect(postHeaders.get("Authorization")).toBe("Bearer organizer-token");
    expect(fetchMock.mock.calls[0][1]?.body).toBe(JSON.stringify(input));
    vi.unstubAllGlobals();
  });

  it("does not surface unsafe external booking links", () => {
    expect(safeExternalUrl("javascript:alert(1)")).toBe("");
    expect(safeExternalUrl("https://maps.example/stop")).toBe("https://maps.example/stop");
  });

  it("uses a safe avatar source and lists the trip participants", () => {
    expect(avatarUrl("alice", "Alice2.png")).toBe("/avatars/Alice2.png");
    expect(avatarUrl("alice", "../../private.png")).toBe("/avatars/Alice.png");
    expect(avatarUrl("alice", null, "https://images.example/alice.jpg")).toBe("https://images.example/alice.jpg");

    render(
      <QueryClientProvider client={new QueryClient()}>
        <AccountPage
          lang="en"
          currentUser={{ username: "alice", name: "אליס", name_en: "Alice" }}
          config={{ participants: [
            { username: "alice", name: "אליס", name_en: "Alice", color: "#123456" },
            { username: "ben", name: "בן", name_en: "Ben", color: "#654321" },
          ] }}
        />
      </QueryClientProvider>,
    );

    expect(screen.getByRole("heading", { name: /who is coming/i })).toBeInTheDocument();
    expect(screen.getByText("Alice")).toBeInTheDocument();
    expect(screen.getByText("Ben")).toBeInTheDocument();
    expect(screen.getByText("You")).toBeInTheDocument();
  });

  it("fetches protected booking documents with the stored bearer token", async () => {
    localStorage.clear();
    tokenStore.set("member-token");
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, blob: async () => new Blob(["pdf"], { type: "application/pdf" }) });
    vi.stubGlobal("fetch", fetchMock);

    await getAuthenticatedDocument("/api/bookings/confirmation/booking-12.pdf");

    expect(fetchMock.mock.calls[0][0]).toBe("/api/bookings/confirmation/booking-12.pdf");
    const headers = fetchMock.mock.calls[0][1]?.headers as Headers;
    expect(headers.get("Authorization")).toBe("Bearer member-token");
    vi.unstubAllGlobals();
  });

  it("uses authenticated booking management and document-upload endpoints", async () => {
    localStorage.clear();
    tokenStore.set("organizer-token");
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ ok: true, id: 12 }) });
    vi.stubGlobal("fetch", fetchMock);
    const confirmation = new File(["pdf"], "confirmation.pdf", { type: "application/pdf" });
    const wallet = new File(["pass"], "boarding.pkpass", { type: "application/vnd.apple.pkpass" });

    await createBooking({ phase: "tokyo", type: "flight", name: "JL 12", date_from: "2026-05-01" });
    await updateBooking(12, { phase: "tokyo", type: "flight", name: "JL 12 revised" });
    await uploadBookingConfirmation(12, confirmation);
    await uploadBookingAppleWallet(12, wallet);
    await deleteBooking(12);

    expect(fetchMock.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      ["/api/bookings", "POST"],
      ["/api/bookings/12", "PATCH"],
      ["/api/bookings/12/confirmation", "POST"],
      ["/api/bookings/12/wallet-apple", "POST"],
      ["/api/bookings/12", "DELETE"],
    ]);
    const postHeaders = fetchMock.mock.calls[0][1]?.headers as Headers;
    expect(postHeaders.get("Authorization")).toBe("Bearer organizer-token");
    expect(fetchMock.mock.calls[0][1]?.body).toBe(JSON.stringify({ phase: "tokyo", type: "flight", name: "JL 12", date_from: "2026-05-01" }));
    expect(fetchMock.mock.calls[1][1]?.body).toBe(JSON.stringify({ phase: "tokyo", type: "flight", name: "JL 12 revised" }));
    expect(fetchMock.mock.calls[2][1]?.body).toBeInstanceOf(FormData);
    expect(fetchMock.mock.calls[3][1]?.body).toBeInstanceOf(FormData);
    vi.unstubAllGlobals();
  });

  it("uses authenticated budget CRUD endpoints", async () => {
    localStorage.clear();
    tokenStore.set("member-token");
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ ok: true, id: 21 }) });
    vi.stubGlobal("fetch", fetchMock);

    await createBudgetItem({ phase: "tokyo", category: "food", description: "Dinner", amount: 80, is_estimate: true });
    await updateBudgetItem(21, { amount: 95, description: "Team dinner" });
    await deleteBudgetItem(21);

    expect(fetchMock.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      ["/api/budget", "POST"],
      ["/api/budget/21", "PATCH"],
      ["/api/budget/21", "DELETE"],
    ]);
    const headers = fetchMock.mock.calls[0][1]?.headers as Headers;
    expect(headers.get("Authorization")).toBe("Bearer member-token");
    vi.unstubAllGlobals();
  });

  it("renders budget totals and adds an expense without leaving Modern", async () => {
    localStorage.clear();
    tokenStore.set("member-token");
    const fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === "/api/budget" && !init?.method) return {
        ok: true,
        status: 200,
        json: async () => [
          { id: 1, phase: "tokyo", category: "hotel", description: "Hotel", amount: 600, is_estimate: 0 },
          { id: 2, phase: "tokyo", category: "food", description: "Meals", amount: 200, is_estimate: 1 },
        ],
      };
      return { ok: true, status: 200, json: async () => ({ ok: true, id: 3 }) };
    });
    vi.stubGlobal("fetch", fetchMock);
    render(
      <QueryClientProvider client={new QueryClient()}>
        <BudgetView lang="en" config={{ phases: [{ id: "tokyo", title: "Tokyo" }], participants: [{ username: "alice" }, { username: "bob" }] }} />
      </QueryClientProvider>,
    );

    expect(await screen.findByRole("heading", { name: /trip budget/i })).toBeInTheDocument();
    expect(await screen.findByText("$800")).toBeInTheDocument();
    expect(screen.getByText(/\$400 per traveler/i)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/description/i), { target: { value: "Museum tickets" } });
    fireEvent.change(screen.getByLabelText(/^amount/i), { target: { value: "50" } });
    fireEvent.click(screen.getByRole("button", { name: /add expense/i }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/budget", expect.objectContaining({ method: "POST" })));
    const createCall = fetchMock.mock.calls.find(([url, init]) => url === "/api/budget" && init?.method === "POST");
    expect(JSON.parse(createCall?.[1]?.body as string)).toMatchObject({ phase: "tokyo", description: "Museum tickets", amount: 50 });
    vi.unstubAllGlobals();
  });

  it("uses authenticated photo upload, reaction, comment, and deletion endpoints", async () => {
    localStorage.clear();
    tokenStore.set("member-token");
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ ok: true, action: "added" }) });
    vi.stubGlobal("fetch", fetchMock);
    const photo = new File(["image"], "memory.jpg", { type: "image/jpeg" });

    await uploadPhoto(photo, { phase: "tokyo", caption: "First night" });
    await togglePhotoReaction("photo/1", "❤️");
    await postPhotoComment("photo/1", "Love this");
    await deletePhoto("photo/1");

    expect(fetchMock.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      ["/api/photos/upload", "POST"],
      ["/api/reactions/photo%2F1", "POST"],
      ["/api/comments/photo/photo%2F1", "POST"],
      ["/api/photos/photo%2F1", "DELETE"],
    ]);
    const uploadHeaders = fetchMock.mock.calls[0][1]?.headers as Headers;
    expect(uploadHeaders.get("Authorization")).toBe("Bearer member-token");
    expect(uploadHeaders.has("Content-Type")).toBe(false);
    expect(fetchMock.mock.calls[0][1]?.body).toBeInstanceOf(FormData);
    vi.unstubAllGlobals();
  });

  it("renders the photo gallery with reactions and comments", async () => {
    localStorage.clear();
    tokenStore.set("member-token");
    const fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === "/api/photos") return { ok: true, status: 200, json: async () => [{
        id: "photo-1", filename: "memory.jpg", url: "/api/photos/file/memory.jpg?exp=4102444800&sig=abc", originalName: "Memory.jpg", phase: "tokyo", caption: "First night",
        username: "alice", uploadedAt: "2026-05-01T18:00:00.000Z", place: "Strasbourg", user: { username: "alice", name_en: "Alice", color: "#123456" },
      }] };
      if (url === "/api/reactions") return { ok: true, status: 200, json: async () => ({ "photo-1": { "❤️": ["bob"] } }) };
      if (url === "/api/comments/photo") return { ok: true, status: 200, json: async () => ({ "photo-1": [{ id: 4, photo_id: "photo-1", username: "bob", body: "Great photo", created_at: "2026-05-01", user: { username: "bob", name_en: "Bob" } }] }) };
      if (url === "/api/reactions/photo-1" && init?.method === "POST") return { ok: true, status: 200, json: async () => ({ ok: true, action: "added" }) };
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    });
    vi.stubGlobal("fetch", fetchMock);
    render(
      <QueryClientProvider client={new QueryClient()}>
        <PhotosView lang="en" config={{ phases: [{ id: "tokyo", title: "Tokyo" }] }} currentUser={{ username: "alice", name_en: "Alice" }} />
      </QueryClientProvider>,
    );

    expect(await screen.findByRole("heading", { name: /trip photos/i })).toBeInTheDocument();
    expect(await screen.findByText("First night")).toBeInTheDocument();
    expect(screen.getByText("Strasbourg")).toBeInTheDocument(); // where it was taken, from the photo's own GPS
    expect(screen.getByText("Great photo")).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "First night" })).toHaveAttribute("src", "/api/photos/file/memory.jpg?exp=4102444800&sig=abc");
    // The picture opens at full size in its own tab (the signed link), as a chat picture does.
    const open = screen.getByRole("img", { name: "First night" }).closest("a");
    expect(open).toHaveAttribute("href", "/api/photos/file/memory.jpg?exp=4102444800&sig=abc");
    expect(open).toHaveAttribute("target", "_blank");
    expect(open).toHaveAttribute("rel", expect.stringContaining("noopener"));
    fireEvent.click(screen.getByRole("button", { name: /react with ❤️/i }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/reactions/photo-1", expect.objectContaining({ method: "POST" })));
    vi.unstubAllGlobals();
  });

  describe("who sent the WhatsApp photos (organizers only)", () => {
    const SENDER = { id: `wa_${"a".repeat(32)}`, name: "Dana L", phone: "972501234567", photoCount: 2, firstSeen: "2026-12-02", lastSeen: "2026-12-02", ignored: false, photoIds: ["photo-1"], suggested: "dana" };
    const senders = { senders: [SENDER], members: [{ username: "dana", name: "דנה", name_en: "Dana Levi" }, { username: "ben", name: "בן", name_en: "Ben" }] };
    function serve(answer: unknown) {
      const fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
        if (url === "/api/photos") return { ok: true, status: 200, json: async () => [{ id: "photo-1", filename: "a.jpg", url: "/api/photos/file/a.jpg?exp=1&sig=a", originalName: "a.jpg", phase: "general", caption: "", username: "_guest", uploadedAt: "2026-12-02T18:00:00.000Z", user: { username: "_guest", name_en: "A guest" } }] };
        if (url === "/api/reactions") return { ok: true, status: 200, json: async () => ({}) };
        if (url === "/api/comments/photo") return { ok: true, status: 200, json: async () => ({}) };
        if (url === "/api/photo-senders") return { ok: true, status: 200, json: async () => answer };
        if (String(url).startsWith("/api/photo-senders/") && init?.method === "POST") return { ok: true, status: 200, json: async () => ({ ok: true, recredited: 2 }) };
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      });
      vi.stubGlobal("fetch", fetchMock);
      return fetchMock;
    }
    const view = (user: Record<string, unknown>, lang: "en" | "he" = "en") => render(
      <QueryClientProvider client={new QueryClient()}><PhotosView lang={lang} config={{ phases: [] }} currentUser={{ username: "alice", name_en: "Alice", ...user }} /></QueryClientProvider>,
    );
    afterEach(() => { vi.unstubAllGlobals(); });

    it("shows the sender's name, number and photo count to an organizer, suggests the member with the same name, and credits on a click", async () => {
      localStorage.clear(); tokenStore.set("organizer-token");
      const fetchMock = serve(senders);
      view({ is_organizer: true });
      expect(await screen.findByText("Dana L")).toBeInTheDocument();
      expect(screen.getByText(/\+972501234567/)).toBeInTheDocument();
      expect(screen.getByText(/2 photo\(s\)/)).toBeInTheDocument();
      expect(screen.getByText(/suggested: same name/i)).toBeInTheDocument();
      expect(screen.getByLabelText(/member for dana l/i)).toHaveValue("dana");
      fireEvent.click(screen.getByRole("button", { name: /credit to dana levi/i }));
      await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(`/api/photo-senders/${SENDER.id}/assign`, expect.objectContaining({ method: "POST", body: JSON.stringify({ username: "dana" }) })));
    });

    it("lets an organizer choose another member, or say the sender is not a member", async () => {
      localStorage.clear(); tokenStore.set("organizer-token");
      const fetchMock = serve({ ...senders, senders: [{ ...SENDER, suggested: null }] });
      view({ is_organizer: true });
      await screen.findByText("Dana L");
      expect(screen.getByRole("button", { name: /credit to this member/i })).toBeDisabled();
      fireEvent.change(screen.getByLabelText(/member for dana l/i), { target: { value: "ben" } });
      fireEvent.click(screen.getByRole("button", { name: /credit to ben/i }));
      await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(`/api/photo-senders/${SENDER.id}/assign`, expect.objectContaining({ body: JSON.stringify({ username: "ben" }) })));
      fireEvent.click(screen.getByRole("button", { name: /not a member/i }));
      await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(`/api/photo-senders/${SENDER.id}/ignore`, expect.objectContaining({ method: "POST" })));
    });

    it("disables a member who already has a WhatsApp number in the picker (not more than one per person)", async () => {
      localStorage.clear(); tokenStore.set("organizer-token");
      serve({ senders: [{ ...SENDER, suggested: null }], duplicates: [], members: [{ username: "dana", name: "דנה", name_en: "Dana Levi", taken: true }, { username: "ben", name: "בן", name_en: "Ben", taken: false }] });
      view({ is_organizer: true });
      await screen.findByText("Dana L");
      expect(screen.getByRole("option", { name: /dana levi \(already has a number\)/i })).toBeDisabled();
      expect(screen.getByRole("option", { name: "Ben" })).not.toBeDisabled();
    });

    it("shows the refusal as a clear message in English, and in Hebrew, when the server says already_assigned", async () => {
      for (const [lang, message] of [["en", /already has a whatsapp number/i], ["he", /לחבר הזה כבר יש מספר וואטסאפ/]] as const) {
        cleanup();
        localStorage.clear(); tokenStore.set("organizer-token");
        const fetchMock = serve(senders);
        fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
          if (url === "/api/photos") return { ok: true, status: 200, json: async () => [] };
          if (url === "/api/reactions" || url === "/api/comments/photo") return { ok: true, status: 200, json: async () => ({}) };
          if (url === "/api/photo-senders") return { ok: true, status: 200, json: async () => senders };
          if (String(url).startsWith("/api/photo-senders/") && init?.method === "POST") return { ok: false, status: 409, json: async () => ({ error: "already_assigned" }) };
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        });
        view({ is_organizer: true }, lang);
        await screen.findByText("Dana L");
        fireEvent.click(screen.getByRole("button", { name: lang === "en" ? /credit to dana levi/i : /רישום על שם דנה/ }));
        expect(await screen.findByText(message)).toBeInTheDocument();
        expect(screen.queryByText("already_assigned")).not.toBeInTheDocument();
      }
    });

    it("flags a member who has more than one number and moves one of them to another member", async () => {
      localStorage.clear(); tokenStore.set("organizer-token");
      const second = `wa_${"c".repeat(32)}`;
      const fetchMock = serve({
        senders: [],
        duplicates: [{ username: "dana", senders: [{ id: SENDER.id, lastSeen: "2026-12-03", photoCount: 5, photoIds: ["photo-1"] }, { id: second, lastSeen: "2026-12-04", photoCount: 3, photoIds: [] }] }],
        members: [{ username: "dana", name: "דנה", name_en: "Dana Levi", taken: true }, { username: "ben", name: "בן", name_en: "Ben", taken: false }],
      });
      view({ is_organizer: true });
      expect(await screen.findByText(/more than one whatsapp number/i)).toBeInTheDocument();
      fireEvent.change(screen.getByLabelText(/move this number of dana levi \(3\)/i), { target: { value: "ben" } });
      fireEvent.click(screen.getByRole("button", { name: /move to ben/i }));
      await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(`/api/photo-senders/${second}/assign`, expect.objectContaining({ method: "POST", body: JSON.stringify({ username: "ben" }) })));
    });

    describe("assigned numbers (fixing a mistake)", () => {
      const ID_A = `wa_${"d".repeat(32)}`;
      const ID_B = `wa_${"e".repeat(32)}`;
      const ID_N = `wa_${"f".repeat(32)}`;
      const decided = {
        senders: [],
        duplicates: [],
        assigned: [
          { id: ID_A, username: "dana", lastSeen: "2026-12-03", photoCount: 5, photoIds: ["photo-1"] },
          { id: ID_B, username: "ben", lastSeen: "2026-12-04", photoCount: 2, photoIds: [] },
        ],
        notMembers: [{ id: ID_N, lastSeen: "2026-12-04", photoCount: 1, photoIds: [] }],
        members: [{ username: "dana", name: "דנה", name_en: "Dana Levi", taken: true }, { username: "ben", name: "בן", name_en: "Ben", taken: true }, { username: "eve", name: "איב", name_en: "Eve", taken: false }],
      };

      it("lists each assigned number with its member, lets the organizer change it to a free member, and refuses to offer a member who has another number", async () => {
        localStorage.clear(); tokenStore.set("organizer-token");
        const fetchMock = serve(decided);
        view({ is_organizer: true });
        expect(await screen.findByText("Assigned numbers")).toBeInTheDocument();
        const picker = screen.getByLabelText(/change the member of this number, now dana levi \(5\)/i);
        expect(within(picker).getByRole("option", { name: /^Ben \(already has a number\)/ })).toBeDisabled();
        expect(within(picker).getByRole("option", { name: "Dana Levi" })).not.toBeDisabled();
        expect(within(picker).getByRole("option", { name: "Eve" })).not.toBeDisabled();
        fireEvent.change(picker, { target: { value: "eve" } });
        fireEvent.click(screen.getByRole("button", { name: /change to eve/i }));
        await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(`/api/photo-senders/${ID_A}/assign`, expect.objectContaining({ method: "POST", body: JSON.stringify({ username: "eve" }) })));
      });

      it("unassigns a number, and credits a number marked not a member to a member", async () => {
        localStorage.clear(); tokenStore.set("organizer-token");
        const fetchMock = serve(decided);
        view({ is_organizer: true });
        fireEvent.click(await screen.findByRole("button", { name: /unassign ben/i }));
        await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(`/api/photo-senders/${ID_B}/unassign`, expect.objectContaining({ method: "POST" })));
        fireEvent.change(screen.getByLabelText(/member for a number marked not a member/i), { target: { value: "eve" } });
        fireEvent.click(screen.getByRole("button", { name: /credit to eve/i }));
        await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(`/api/photo-senders/${ID_N}/assign`, expect.objectContaining({ body: JSON.stringify({ username: "eve" }) })));
      });

      it("is in Hebrew, and shows nothing of the kind to a member", async () => {
        localStorage.clear(); tokenStore.set("organizer-token");
        serve(decided);
        view({ is_organizer: true }, "he");
        expect(await screen.findByText("מספרים ששויכו")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "ביטול השיוך של בן" })).toBeInTheDocument();
        cleanup();
        tokenStore.set("member-token");
        serve(decided);
        view({ is_organizer: false });
        await screen.findByRole("heading", { name: /trip photos/i });
        expect(screen.queryByText("Assigned numbers")).not.toBeInTheDocument();
      });
    });

    it("says nothing and asks nothing of a member, and shows nothing when no sender is waiting", async () => {
      localStorage.clear(); tokenStore.set("member-token");
      const fetchMock = serve(senders);
      view({ is_organizer: false });
      await screen.findByRole("heading", { name: /trip photos/i });
      expect(fetchMock.mock.calls.some(([url]) => url === "/api/photo-senders")).toBe(false);
      expect(screen.queryByText("Dana L")).not.toBeInTheDocument();
      cleanup();
      tokenStore.set("organizer-token");
      const empty = serve({ senders: [], members: [] });
      view({ is_organizer: true });
      await waitFor(() => expect(empty.mock.calls.some(([url]) => url === "/api/photo-senders")).toBe(true));
      expect(screen.queryByLabelText(/photo senders/i)).not.toBeInTheDocument();
    });

    it("is in Hebrew for a Hebrew trip", async () => {
      localStorage.clear(); tokenStore.set("organizer-token");
      serve(senders);
      view({ is_organizer: true }, "he");
      expect(await screen.findByText("מי שלח את התמונות האלה?")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "לא חבר בטיול" })).toBeInTheDocument();
    });
  });

  it("preserves a booking draft and focused input when refreshed booking props arrive", () => {
    const client = new QueryClient();
    const booking = { id: 12, phase: "tokyo", type: "flight", name: "Original flight" };
    const props = { lang: "en" as const, config: { phases: [{ id: "tokyo", title: "Tokyo" }] }, onClose: vi.fn() };
    const { rerender } = render(<QueryClientProvider client={client}><BookingEditPanel booking={booking} {...props} /></QueryClientProvider>);
    const input = screen.getByLabelText(/booking name/i);
    input.focus();
    fireEvent.change(input, { target: { value: "Unsaved flight name" } });
    rerender(<QueryClientProvider client={client}><BookingEditPanel booking={{ ...booking, name: "Remote update" }} {...props} /></QueryClientProvider>);
    expect(input).toHaveValue("Unsaved flight name");
    expect(document.activeElement).toBe(input);
  });

  it("lets an organizer edit a booking, replace documents, and explicitly confirm deletion", async () => {
    localStorage.clear();
    tokenStore.set("organizer-token");
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ ok: true }) });
    vi.stubGlobal("fetch", fetchMock);
    const booking = { id: 12, phase: "tokyo", type: "flight", name: "JL 12", date_from: "2026-05-01", confirmation: "OLD-12" };
    const close = vi.fn();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <BookingEditPanel booking={booking} lang="en" config={{ phases: [{ id: "tokyo", title: "Tokyo" }] }} onClose={close} />
      </QueryClientProvider>,
    );

    fireEvent.change(screen.getByLabelText(/booking name/i), { target: { value: "JL 12 revised" } });
    fireEvent.click(screen.getByText(/wallet and files/i));
    fireEvent.change(screen.getByLabelText(/replace confirmation pdf/i), { target: { files: [new File(["pdf"], "revised.pdf", { type: "application/pdf" })] } });
    fireEvent.change(screen.getByLabelText(/replace apple wallet file/i), { target: { files: [new File(["pass"], "revised.pkpass", { type: "application/vnd.apple.pkpass" })] } });
    fireEvent.click(screen.getByRole("button", { name: /save changes/i }));

    await waitFor(() => expect(close).toHaveBeenCalled());
    expect(fetchMock.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      ["/api/bookings/12", "PATCH"],
      ["/api/bookings/12/confirmation", "POST"],
      ["/api/bookings/12/wallet-apple", "POST"],
    ]);
    const patchBody = JSON.parse(fetchMock.mock.calls[0][1]?.body as string);
    expect(patchBody).toMatchObject({ phase: "tokyo", name: "JL 12 revised", confirmation: "OLD-12" });

    cleanup();
    const deleteClose = vi.fn();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <BookingEditPanel booking={booking} lang="en" config={{ phases: [{ id: "tokyo", title: "Tokyo" }] }} onClose={deleteClose} />
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: /^delete booking$/i }));
    expect(screen.getByRole("alert")).toHaveTextContent(/linked journey cards/i);
    fireEvent.click(screen.getByRole("button", { name: /yes, delete/i }));
    await waitFor(() => expect(deleteClose).toHaveBeenCalled());
    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe("/api/bookings/12");
    expect(fetchMock.mock.calls.at(-1)?.[1]?.method).toBe("DELETE");
    vi.unstubAllGlobals();
  });

  it("extracts a confirmation in the background-ready booking form without creating a draft", async () => {
    localStorage.clear();
    tokenStore.set("organizer-token");
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ phase: "tokyo", type: "hotel", name: "Mock Hotel" }) });
    vi.stubGlobal("fetch", fetchMock);
    const body = new FormData();
    body.set("file", new File(["pdf"], "confirmation.pdf", { type: "application/pdf" }));

    const extracted = await extractBookingDetails(body);

    expect(extracted).toMatchObject({ phase: "tokyo", type: "hotel", name: "Mock Hotel" });
    expect(fetchMock.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([["/api/bookings/extract", "POST"]]);
    const headers = fetchMock.mock.calls[0][1]?.headers as Headers;
    expect(headers.get("Authorization")).toBe("Bearer organizer-token");
    expect(headers.has("Content-Type")).toBe(false);
    expect(fetchMock.mock.calls[0][1]?.body).toBe(body);
    vi.unstubAllGlobals();
  });

  it("keeps booking creation compact, then lets an organizer fill fields while extraction runs", async () => {
    localStorage.clear();
    tokenStore.set("organizer-token");
    let resolveExtraction: (value: { ok: boolean; status: number; json: () => Promise<unknown> }) => void;
    const fetchMock = vi.fn().mockImplementation(() => new Promise((resolve) => { resolveExtraction = resolve; }));
    vi.stubGlobal("fetch", fetchMock);
    render(
      <QueryClientProvider client={new QueryClient()}>
        <BookingCreatePanel isOrganizer lang="en" config={{ phases: [{ id: "tokyo", title: "Tokyo" }] }} />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: /add booking/i }));
    expect(screen.getByRole("heading", { name: /everything in one place/i })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/confirmation pdf/i), { target: { files: [new File(["pdf"], "confirmation.pdf", { type: "application/pdf" })] } });
    fireEvent.click(screen.getByRole("button", { name: /extract details into form/i }));

    expect(await screen.findByRole("status")).toHaveTextContent(/working in the background/i);
    fireEvent.change(screen.getByLabelText(/booking name/i), { target: { value: "Manual name while extracting" } });
    expect(screen.getByLabelText(/booking name/i)).toHaveValue("Manual name while extracting");
    expect(screen.getByRole("button", { name: /save booking/i })).not.toBeDisabled();

    resolveExtraction!({ ok: true, status: 200, json: async () => ({ phase: "tokyo", type: "hotel", name: "Extracted hotel" }) });
    await waitFor(() => expect(screen.queryByRole("status")).not.toBeInTheDocument());
    expect(screen.getByLabelText(/booking name/i)).toHaveValue("Extracted hotel");
    vi.unstubAllGlobals();
  });

  it("keeps a detailed extraction failure visible until its input changes", async () => {
    localStorage.clear();
    tokenStore.set("organizer-token");
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 503, json: async () => ({ error: "Booking extraction is not available right now" }) });
    vi.stubGlobal("fetch", fetchMock);
    render(
      <QueryClientProvider client={new QueryClient()}>
        <BookingCreatePanel isOrganizer lang="en" config={{ phases: [{ id: "tokyo", title: "Tokyo" }] }} />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: /add booking/i }));
    fireEvent.change(screen.getByLabelText(/or booking link/i), { target: { value: "https://example.com/confirmation" } });
    fireEvent.click(screen.getByRole("button", { name: /extract details into form/i }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveClass("extract-error");
    expect(alert).toHaveTextContent(/extraction failed/i);
    expect(alert).toHaveTextContent(/not available right now/i);
    fireEvent.change(screen.getByLabelText(/or booking link/i), { target: { value: "https://example.com/another-confirmation" } });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    vi.unstubAllGlobals();
  });
});
