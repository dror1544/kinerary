import { z } from "zod";
import type { FlightChangeRow } from "./flight-changes";
import { parityFields, phaseParityFields } from "./parity-schema";

export const runtimeUrl = (window as unknown as { runtimePath?: (path: string) => string }).runtimePath || ((path: string) => path);

export const tokenStore = {
  get: () => {
    const token = localStorage.getItem("tripToken") || localStorage.getItem("trip-token") || localStorage.getItem("token");
    if (token && !localStorage.getItem("trip-token")) localStorage.setItem("trip-token", token);
    return token;
  },
  set: (token: string) => {
    localStorage.setItem("tripToken", token);
    // Classic and Modern share an origin. Mirroring the session lets a traveler
    // open a legacy-only utility without being asked to sign in a second time.
    localStorage.setItem("trip-token", token);
  },
  clear: () => {
    localStorage.removeItem("tripToken");
    localStorage.removeItem("trip-token");
    localStorage.removeItem("token");
    localStorage.removeItem("trip-user");
  },
};

/**
 * A session that no longer works is not a session.
 *
 * Every trip on this platform can be served from a hostname a previous trip
 * used — slugs are reused, containers are rebuilt, and each one signs its own
 * tokens. So a browser arrives holding a token from a trip that no longer
 * exists, and the only thing the app used to ask was whether a token was
 * PRESENT. It was, so the shell rendered, every request behind it answered 401,
 * and the result was a site that looked empty while claiming to be open.
 * Reported 2026-09-12: "this state that allow me to see the modern site with
 * bad login (like it is empty) is bothering and should not be allowed".
 */
export const UNAUTHORIZED_EVENT = "kinerary:unauthorized";

/**
 * A refusal the server explained. `message` stays the server's error code (as
 * every caller already reads it); `status` and `payload` carry the rest — the
 * stop routes answer "items outside the new dates" WITH the list of items, and
 * a message alone would drop the part the organizer has to decide about.
 */
export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly payload: Record<string, unknown>) {
    super(message);
    this.name = "ApiError";
  }
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {

  const headers = new Headers(init.headers);
  const token = tokenStore.get();
  if (token) headers.set("Authorization", `Bearer ${token}`);
  if (init.body && !headers.has("Content-Type") && !(init.body instanceof FormData)) headers.set("Content-Type", "application/json");
  const response = await fetch(runtimeUrl(path), { ...init, headers });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({}));
    // 401 while carrying a token: the token is the problem. Drop it and say so,
    // so the app can ask for a real sign-in rather than rendering around a
    // session that cannot answer. The login endpoint's own 401 — wrong
    // password — is left alone: there is no session to end.
    // A Google credential can fail while the trip session is still valid.
    // Also ignore a late rejection from a session that has since been replaced.
    if (response.status === 401 && token && tokenStore.get() === token
      && path !== "/api/auth/login" && payload.error !== "invalid_id_token") {
      tokenStore.clear();
      window.dispatchEvent(new CustomEvent(UNAUTHORIZED_EVENT));
    }
    const body: Record<string, unknown> = payload && typeof payload === "object" ? payload : {};
    // A limit says how long to wait (Retry-After, seconds): a caller that goes again after it (the chat's photo messages) reads it here.
    if (response.status === 429 && body.retry_after === undefined) {
      const wait = Number(response.headers?.get?.("Retry-After"));
      if (Number.isFinite(wait) && wait > 0) body.retry_after = wait;
    }
    throw new ApiError(payload.error || "Request failed", response.status, body);
  }
  return response.status === 204 ? (undefined as T) : response.json();
}

export const bilingualSchema = z.union([
  z.string(),
  z.object({ he: z.string().optional(), en: z.string().optional() }),
]).optional();

export const configSchema = z.object({
  ...parityFields,
  meta: z.object({
    title: z.string().optional(),
    admin: z.string().optional(),
    destination: z.string().optional(),
    homePhoto: z.string().optional(),
    mapPhoto: z.string().optional(),
    // Optional trip-owned mark shown in the hero. Keep it outside git/runtime
    // storage when it is an uploaded image; a public HTTPS URL also works.
    logo: z.string().optional(),
    logoAlt: z.string().optional(),
  }).optional(),
  phases: z.array(z.object({
    ...phaseParityFields,
    id: z.string(),
    title: bilingualSchema,
    start: z.string().optional(),
    end: z.string().optional(),
    hero: z.object({ photo: z.string().optional() }).optional(),
    mapStop: z.object({ lat: z.number().optional(), lng: z.number().optional(), name: bilingualSchema }).optional(),
    dates: z.object({ start: z.string().optional(), end: z.string().optional() }).optional(),
    accommodation: z.object({
      name: bilingualSchema,
      name_en: z.string().optional(),
      address: z.string().optional(),
      // The stay's stored phone (shared/config-visibility.js serves it). The chat's `call` action reads it and nothing else; a
      // value that is not a string is dropped, never allowed to fail the whole config.
      phone: z.string().optional().catch(undefined),
      location_url: z.string().optional(),
      // The hotel's Waze link — supplied, or resolved on the server from its
      // name and town (server/hotel-place.js); the same one on every screen.
      waze: z.string().optional(),
    }).optional(),
  })).optional(),
  agent: z.object({
    name: z.string().optional(),
    name_en: z.string().optional(),
    profile: z.string().optional(),
    // "male" | "female" | "neutral" on the wire (shared/agent-schema.js). Read leniently: a value this build does not know must not
    // fail the whole config, so it is a plain string here and chat-bot-copy.ts's normalizeBotGender decides what it means.
    gender: z.string().optional().catch(undefined),
  }).optional(),
  participants: z.array(z.object({
    username: z.string(),
    name: z.string().optional(),
    name_en: z.string().optional(),
    color: z.string().optional(),
  })).optional(),
});

const extraLinkSchema = z.object({
  label: bilingualSchema,
  title: bilingualSchema,
  name: bilingualSchema,
  url: z.string().optional(),
  href: z.string().optional(),
}).passthrough();

// Where a hotel booking is, as the server resolves it (server/hotel-place.js).
const hotelPlaceSchema = z.object({
  name: z.string().optional(),
  maps_url: z.string(),
  waze_url: z.string(),
  derived: z.boolean().optional(),
});

export const itemSchema = z.object({
  item_uid: z.string(),
  phase_id: z.string(),
  date: z.string().nullable().optional(),
  time: z.string().nullable().optional(),
  time_sort: z.number().nullable().optional(),
  item_type: z.string(),
  text_he: z.string(),
  text_en: z.string().nullable().optional(),
  location_url: z.string().nullable().optional(),
  waze_url: z.string().nullable().optional(),
  website_url: z.string().nullable().optional(),
  ticket_url: z.string().nullable().optional(),
  // True when location_url was resolved at serve time from the hotel (its stop's
  // link, its booking's link, or a search for its name), not stored on the item:
  // an editor must not prefill it, or saving would freeze it into the item.
  location_derived: z.boolean().optional(),
  extra_links: z.array(extraLinkSchema).nullable().optional(),
  booking: z.object({
    id: z.number(),
    type: z.string(),
    name: z.string(),
    confirmation: z.string().nullable().optional(),
    conf_file: z.string().nullable().optional(),
    location_url: z.string().nullable().optional(),
    google_wallet_url: z.string().nullable().optional(),
    apple_wallet_url: z.string().nullable().optional(),
    pkpass_file: z.string().nullable().optional(),
    place: hotelPlaceSchema.optional(),
  }).nullable().optional(),
  confirmation_state: z.string().optional(),
  provenance: z.object({ status: z.string() }).optional(),
  // "What changed in the last 24 hours" (video Release 1B, switch plan_change_marks). Present only on an item that
  // changed inside the window; the server never says who. Absent = no marker. Read leniently on purpose: a
  // marker this build does not understand is dropped (`.catch`), never allowed to fail the whole itinerary — the
  // lesson of the 2026-09-13 null time (see parity-schema.ts).
  recent_change: z.object({
    kind: z.enum(["added", "updated"]),
    at: z.string(),
    fields: z.array(z.string()),
    previous_time: z.string().nullable().optional(),
    previous_date: z.string().nullable().optional(),
  }).optional().catch(undefined),
  seed_changed: z.record(z.string(), z.unknown()).optional(),
  seed_removed: z.boolean().optional(),
  // #550: other plan items at the same time. Sent to organizers only; a member's payload has no such key.
  plan_conflicts: z.array(z.object({
    item_uid: z.string(),
    text_he: z.string().nullable().optional(),
    text_en: z.string().nullable().optional(),
    time: z.string().nullable().optional(),
  })).optional(),
});

export type TripConfig = z.infer<typeof configSchema>;
export type ItineraryItem = z.infer<typeof itemSchema>;
export type RecentChange = NonNullable<ItineraryItem["recent_change"]>;
export type CurrentUser = {
  username: string;
  name?: string | null;
  name_en?: string | null;
  family?: string | null;
  color?: string | null;
  avatar_file?: string | null;
  google_picture?: string | null;
  is_organizer?: boolean;
  /** A secondary organizer (#523): an organizer of this trip's site added by its main organizer, with no dashboard. */
  is_secondary_organizer?: boolean;
  /** Only for an owner/organizer session opened from the dashboard. */
  dashboard_url?: string;
};
export type ItineraryDay = {
  phase_id: string;
  date: string;
  label_he?: string | null;
  label_en?: string | null;
  lodging_context?: { name?: z.infer<typeof bilingualSchema> | null; address?: z.infer<typeof bilingualSchema> | null; location_url?: string | null; waze_url?: string | null } | null;
};

export type ActiveItinerary = {
  revision: string;
  days: ItineraryDay[];
  items: ItineraryItem[];
};

export type ItineraryItemInput = {
  expected_revision?: string;
  phase_id: string;
  date: string;
  text_he: string;
  text_en?: string | null;
  time?: string | null;
  item_type?: string;
  location_url?: string | null;
};

export type ItineraryMutation = {
  revision: string;
  item_uid: string;
  enrichment?: { configured: boolean; queued: boolean };
};

export type TodayContext = {
  today: string;
  companion_message?: { date: string; he: string; en: string } | null;
  phase: "pre_trip" | "flight_day" | "active_day" | "transfer_day" | "post_trip";
  countdown_days: number | null;
  /** First and last dates of the trip (the server always sends them; null with no dates at all). */
  first_date?: string | null;
  last_date?: string | null;
  current: ItineraryItem | null;
  next: ItineraryItem | null;
  events: ItineraryItem[];
  flights: Array<{ id: number; name: string; date_from?: string | null; confirmation?: string | null }>;
};

const bookingSchema = z.object({
  id: z.number(),
  phase: z.string().nullable().optional(),
  type: z.string(),
  name: z.string(),
  date_from: z.string().nullable().optional(),
  date_to: z.string().nullable().optional(),
  passengers: z.string().nullable().optional(),
  confirmation: z.string().nullable().optional(),
  conf_file: z.string().nullable().optional(),
  location_url: z.string().nullable().optional(),
  google_wallet_url: z.string().nullable().optional(),
  apple_wallet_url: z.string().nullable().optional(),
  pkpass_file: z.string().nullable().optional(),
  notes: z.string().nullable().optional(),
  place: hotelPlaceSchema.optional(),
  review_status: z.enum(["approved", "draft"]).optional(),
  // The organizer's "the trip file changed this" (#382): the file's newer values for a booking someone edited
  // on the site, or true when the file dropped it. Absent for members, always.
  seed_changed: z.record(z.string(), z.unknown()).optional(),
  seed_removed: z.boolean().optional(),
  // The trip's dates were moved from the dashboard and this reservation's own dates no longer fit them (server/trip-dates.js). Never rewritten:
  // shown until its dates change or an organizer confirms it. A value this build does not know reads as "no flag" (zod drops it).
  date_flag: z.enum(["outside_trip_dates", "plan_item_moved"]).optional().catch(undefined),
});

export type Booking = z.infer<typeof bookingSchema>;
export type BookingInput = Pick<Booking, "phase" | "type" | "name"> & Partial<Pick<Booking, "date_from" | "date_to" | "passengers" | "confirmation" | "notes" | "location_url" | "google_wallet_url" | "apple_wallet_url">>;
export type ExtractedBooking = Partial<BookingInput> & {
  pin?: string | null;
  cost?: number | string | null;
};

const budgetItemSchema = z.object({
  id: z.number(),
  phase: z.string(),
  category: z.string(),
  description: z.string(),
  amount: z.number(),
  is_estimate: z.union([z.boolean(), z.number()]).transform(Boolean),
});

export type BudgetItem = z.infer<typeof budgetItemSchema>;
export type BudgetItemInput = Omit<BudgetItem, "id">;

const photoUserSchema = z.object({
  username: z.string(),
  name: z.string().nullable().optional(),
  name_en: z.string().nullable().optional(),
  color: z.string().nullable().optional(),
}).passthrough();

const photoSchema = z.object({
  id: z.string(),
  filename: z.string(),
  originalName: z.string().optional(),
  phase: z.string(),
  caption: z.string(),
  username: z.string(),
  uploadedAt: z.string(),
  // Where it was taken, as a city name (from the photo's own GPS, named by the site), or null. Never the coordinates.
  place: z.string().nullable().optional(),
  // 'shared' = the place came from where the sender was, not from the photo: its owner approves or changes it.
  placeSource: z.string().nullable().optional(),
  // Short-lived signed link to the file (an <img> cannot send a bearer token). Issues #191/#194.
  url: z.string().optional(),
  // Capability link for the public /photo/<id> share page (no client builds one yet).
  shareUrl: z.string().optional(),
  user: photoUserSchema,
});

const photoCommentSchema = z.object({
  id: z.number(),
  photo_id: z.string(),
  username: z.string(),
  body: z.string(),
  created_at: z.string(),
  user: photoUserSchema,
});

export type TripPhoto = z.infer<typeof photoSchema>;
export type PhotoComment = z.infer<typeof photoCommentSchema>;
export type PhotoReactions = Record<string, Record<string, string[]>>;
export type PhotoComments = Record<string, PhotoComment[]>;

/**
 * Who can sign in, before anyone has.
 *
 * The accounts are the travellers and their usernames are DERIVED from their
 * names (`tali`, `ronmargolin`), so a person cannot guess their own — and on
 * 2026-09-12 an organizer with the trip's password sat at this form with
 * nothing to type. `/api/config/roster` is deliberately public for exactly
 * this: names and usernames, no credentials. Classic has used it for its
 * picker all along.
 */
export async function getLoginRoster(): Promise<{ username: string; name?: string; name_en?: string }[]> {
  const payload = await api<{ participants?: { username?: string; name?: string; name_en?: string }[] }>(
    "/api/config/roster",
  );
  return (payload.participants ?? []).flatMap((p) => (p.username ? [{ ...p, username: p.username }] : []));
}

/**
 * Put a traveller back into their own trip.
 *
 * Two ways, and the organizer picks: `trip_password` restores the shared
 * password the whole group was already given — for someone who forgot theirs
 * and needs in now — and the default mints a one-time link they open to choose
 * their own. The password is never in the response either way.
 */
export async function resetParticipantPassword(username: string, to?: "trip_password") {
  return api<{ ok: true; username: string; restored?: string; enrollment_token?: string }>(
    `/api/agent/participants/${encodeURIComponent(username)}/reset-password`,
    { method: "POST", body: JSON.stringify(to ? { to } : {}) },
  );
}

export async function login(username: string, password: string) {
  const payload = await api<{ token: string }>("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ username, password }),
  });
  tokenStore.set(payload.token);
  return payload;
}

export const getConfig = () => api<unknown>("/api/config").then((value) => configSchema.parse(value));
export const getMe = () => api<CurrentUser>("/api/auth/me");
/**
 * The trip's logo as the site resolves it (server/site-icons.js createEffectiveLogo): an organizer's upload, else the
 * trip file's `meta.logo`, else none. `url` carries `?v=<hash>`, so a new logo is a new address. Absent on a site from
 * before the trip-logo release: read it as "none".
 */
export type TripLogo = { url: string | null; source: "upload" | "config" | "none"; updated_at: string | null };
export type UiSettings = { design_variant: "classic" | "modern"; hero: { url: string | null; focal_x: number; focal_y: number }; logo?: TripLogo };
export const getUiSettings = () => api<UiSettings>("/api/ui-settings");
export const getToday = () => api<TodayContext>("/api/today");
export const getItinerary = () => api<unknown>("/api/itinerary/active").then((value) => z.object({
  revision: z.string(),
  days: z.array(z.any()),
  items: z.array(itemSchema),
}).parse(value) as ActiveItinerary);
export const createItineraryItem = (input: ItineraryItemInput) => api<ItineraryMutation>("/api/itinerary/items", { method: "POST", body: JSON.stringify(input), headers: input.expected_revision ? {"If-Match":input.expected_revision} : {} });
export const updateItineraryItem = (itemUid: string, input: ItineraryItemInput) => api<ItineraryMutation>(`/api/itinerary/items/${encodeURIComponent(itemUid)}`, { method: "PATCH", body: JSON.stringify(input), headers: input.expected_revision ? {"If-Match":input.expected_revision} : {} });
/**
 * Put an item that is on no day yet onto one. Only the phase and the day travel: the server's PATCH changes what
 * it is sent, and the item's text is not being edited (sending it would also queue a re-enrichment).
 */
export const setItineraryItemDay = (itemUid: string, phaseId: string, date: string, revision?: string) =>
  api<ItineraryMutation>(`/api/itinerary/items/${encodeURIComponent(itemUid)}`, { method: "PATCH", body: JSON.stringify({ phase_id: phaseId, date }), headers: revision ? { "If-Match": revision } : {} });
export const deleteItineraryItem = (itemUid: string, revision?: string) => api<{ ok: true; revision: string }>(`/api/itinerary/items/${encodeURIComponent(itemUid)}`, { method: "DELETE", headers: revision ? {"If-Match": revision} : {} });
export const getBookings = () => api<unknown>("/api/bookings").then((value) => z.array(bookingSchema).parse(value));
export async function getAuthenticatedDocument(path: string) {
  const headers = new Headers();
  const token = tokenStore.get();
  if (token) headers.set("Authorization", `Bearer ${token}`);
  const response = await fetch(runtimeUrl(path), { headers });
  if (!response.ok) throw new Error(`Could not retrieve document (${response.status})`);
  return response.blob();
}
export const extractBookingDetails = (body: FormData) => api<ExtractedBooking>("/api/bookings/extract", { method: "POST", body });
export const extractBookingDraft = (body: FormData) => api<{ ok: true; booking: Booking; extracted: unknown }>("/api/bookings/extract-draft", { method: "POST", body });
// "The trip file changed this" — keep mine (`keep`) or use the new one (`accept`) (#382).
export type SeedAnswer = "accept" | "keep";
export const confirmBookingDateFlag = (id: number) => api<{ ok: true }>(`/api/bookings/${id}/date-flag/confirm`, { method: "POST" });
export const answerBookingSeed = (id: number, answer: SeedAnswer) => api<{ ok: true }>(`/api/bookings/${id}/${answer}-seed`, { method: "POST" });
export const answerItemSeed = (itemUid: string, answer: SeedAnswer) => api<{ ok: true }>(`/api/itinerary/items/${encodeURIComponent(itemUid)}/${answer}-seed`, { method: "POST" });
// "Keep both" (#550): the organizer accepts a same-time conflict between two plan items.
export const keepBothPlanItems = (itemUid: string, withUid: string) => api<{ ok: true }>(`/api/itinerary/items/${encodeURIComponent(itemUid)}/keep-both`, { method: "POST", body: JSON.stringify({ with: withUid }) });
export const approveBookingDraft = (id: number) => api<{ ok: true }>(`/api/bookings/${id}/approve`, { method: "POST" });
export const createBooking = (input: BookingInput) => api<{ ok: true; id: number }>("/api/bookings", { method: "POST", body: JSON.stringify(input) });
export const updateBooking = (id: number, input: BookingInput) => api<{ ok: true }>(`/api/bookings/${id}`, { method: "PATCH", body: JSON.stringify(input) });
export const deleteBooking = (id: number) => api<{ ok: true }>(`/api/bookings/${id}`, { method: "DELETE" });
export const uploadBookingConfirmation = (id: number, file: File) => {
  const body = new FormData();
  body.set("file", file);
  return api<{ ok: true; conf_file: string }>(`/api/bookings/${id}/confirmation`, { method: "POST", body });
};
export const uploadBookingAppleWallet = (id: number, file: File) => {
  const body = new FormData();
  body.set("file", file);
  return api<{ ok: true; pkpass_file: string }>(`/api/bookings/${id}/wallet-apple`, { method: "POST", body });
};
export const getBudget = () => api<unknown>("/api/budget").then((value) => z.array(budgetItemSchema).parse(value));
export const createBudgetItem = (input: BudgetItemInput) => api<{ ok: true; id: number }>("/api/budget", { method: "POST", body: JSON.stringify(input) });
export const updateBudgetItem = (id: number, input: Partial<Pick<BudgetItem, "amount" | "description">>) => api<{ ok: true }>(`/api/budget/${id}`, { method: "PATCH", body: JSON.stringify(input) });
export const deleteBudgetItem = (id: number) => api<{ ok: true }>(`/api/budget/${id}`, { method: "DELETE" });
export const getPhotos = (phase?: string) => api<unknown>(`/api/photos${phase ? `?phase=${encodeURIComponent(phase)}` : ""}`).then((value) => z.array(photoSchema).parse(value));
/** A WhatsApp group photo's sender nobody linked to a member (organizers only; x-whatsapp-photo-senders). */
export type PhotoSender = {
  id: string;
  name: string | null;
  phone: string | null;
  photoCount: number;
  firstSeen: string;
  lastSeen: string;
  ignored: boolean;
  photoIds: string[];
  suggested: string | null;
};
/** Not more than one WhatsApp number per person: `taken` marks a member who already has one; `duplicates` lists any member who has several (made before the rule). */
export type PhotoSenderDuplicate = { username: string; senders: { id: string; lastSeen: string; photoCount: number; photoIds: string[] }[] };
/** A number an organizer already decided: `username` is who it is credited to (absent for a "not a member" number). No name or number is kept. */
export type DecidedPhotoSender = { id: string; username?: string; lastSeen: string; photoCount: number; photoIds: string[] };
export type PhotoSendersAnswer = { senders: PhotoSender[]; duplicates?: PhotoSenderDuplicate[]; assigned?: DecidedPhotoSender[]; notMembers?: DecidedPhotoSender[]; members: { username: string; name: string | null; name_en: string | null; taken?: boolean }[] };
export const getPhotoSenders = () => api<PhotoSendersAnswer>("/api/photo-senders");
export const assignPhotoSender = (id: string, username: string) =>
  api<{ ok: true; recredited: number }>(`/api/photo-senders/${encodeURIComponent(id)}/assign`, { method: "POST", body: JSON.stringify({ username }) });
export const unassignPhotoSender = (id: string) => api<{ ok: true; returned: number }>(`/api/photo-senders/${encodeURIComponent(id)}/unassign`, { method: "POST" });
export const ignorePhotoSender = (id: string) => api<{ ok: true }>(`/api/photo-senders/${encodeURIComponent(id)}/ignore`, { method: "POST" });
export const getPhotoReactions = () => api<PhotoReactions>("/api/reactions");
export const getPhotoComments = () => api<unknown>("/api/comments/photo").then((value) => z.record(z.string(), z.array(photoCommentSchema)).parse(value));
export const uploadPhoto = (file: File, fields: { phase?: string; caption?: string } = {}) => {
  const body = new FormData();
  body.set("photo", file);
  if (fields.phase) body.set("phase", fields.phase);
  if (fields.caption) body.set("caption", fields.caption);
  return api<{ ok: true; photo: TripPhoto }>("/api/photos/upload", { method: "POST", body });
};
export const updatePhotoPlace = (id: string, body: { confirm: true } | { place?: string | null; phase?: string }) => api<{ ok: true }>(`/api/photos/${encodeURIComponent(id)}/place`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
export const deletePhoto = (id: string) => api<{ ok: true }>(`/api/photos/${encodeURIComponent(id)}`, { method: "DELETE" });
export const togglePhotoReaction = (photoId: string, emoji: string) => api<{ ok: true; action: "added" | "removed" }>(`/api/reactions/${encodeURIComponent(photoId)}`, { method: "POST", body: JSON.stringify({ emoji }) });
export const postPhotoComment = (photoId: string, body: string) => api<PhotoComment>(`/api/comments/photo/${encodeURIComponent(photoId)}`, { method: "POST", body: JSON.stringify({ body }) });
export const deletePhotoComment = (id: number) => api<{ ok: true }>(`/api/comments/photo/${id}`, { method: "DELETE" });
export type Moment = { id: string; caption: string; body?: string | null; date?: string | null; visibility: string; author: string; photo_ids?: string[]; source?: "site" | "chat" | "connector" };
export const getMoments = () => api<Moment[]>("/api/moments");
// An organizer's Publish on a draft (the site refuses anyone who is not the author or an organizer).
export const publishMoment = (id: string) => api<Moment>(`/api/moments/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ visibility: "published" }) });
export const createMoment = (input: { caption: string; body?: string; date?: string; visibility?: "draft" | "published"; photo_ids?: string[] }) => api("/api/moments", { method: "POST", body: JSON.stringify(input) });
export const getHermes = () => api<{ identity: { name: string }; available: boolean; ask_in_telegram: boolean; telegram_username: string | null; verification_freshness: { open_issues: number; checked_at: string } }>("/api/hermes/status");
export const reportIssue = (input: { title: string; detail?: string; phase_id?: string | null; date?: string | null; item_uid?: string | null; severity?: "info" | "warning" | "critical" }) => api<{ id: string }>("/api/issues/report", { method: "POST", body: JSON.stringify(input) });
export const getConfirmations = () => api<{ items: Array<{ id: number; type: string; name: string; state: string; next_action?: string | null }> }>("/api/confirmations/summary");
export const getFlightStatus = () => api<{ statuses: Array<{ facts: { id: number; name: string; identifier: string | null }; source: string; stale?: boolean; checked_at?: string | null; status: unknown; changes?: FlightChangeRow[] }> }>("/api/operations/flights");
export const getWeather = (lat: number, lon: number, date: string) => api<{ source: string; date: string; forecast_dates?: string[]; stale?: boolean; fetched_at?: string | null; temperature_max?: number | null; temperature_min?: number | null; precipitation_probability?: number | null }>(`/api/operations/weather?lat=${lat}&lon=${lon}&date=${date}`);

// ── The map a companion message may carry (docs/specs/sprint-10/879-chat-interactive-map.md) ─────────────────────────────────
// The site stores it with the picture and returns it on the chat's member endpoints: `{ places: [{ n, name, kind?, address?, lat, lng }] }`
// and nothing else (no bounds, no links: the browser fits the view from the places and builds every link from coordinates). It came from a
// geocoder and a model, so it is data from outside: this reader keeps only what is exactly this shape, drops control and bidi characters,
// and caps each string. Anything that does not parse is NOT a map (null) and the message shows its picture as it always did.
export type ChatMapPlace = { n: number; name: string; kind?: string; address?: string; lat: number; lng: number };
export type ChatMapData = { places: ChatMapPlace[] };
export const MAP_MAX_PLACES = 8;
export const MAP_NAME_MAX = 90;
export const MAP_KIND_MAX = 60;
export const MAP_ADDRESS_MAX = 160;

/** A string from outside as one line of plain text: no control, format or bidi characters, whitespace collapsed, cut to `max` characters. */
export function cleanMapText(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const text = value.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/g, " ").trim();
  if (!text) return null;
  const chars = [...text];
  return chars.length > max ? `${chars.slice(0, max - 1).join("").trimEnd()}…` : text;
}

export function readChatMap(raw: unknown): ChatMapData | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const list = (raw as Record<string, unknown>).places;
  if (!Array.isArray(list) || list.length < 1 || list.length > MAP_MAX_PLACES) return null;
  const places: ChatMapPlace[] = [];
  for (const [index, entry] of list.entries()) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    const p = entry as Record<string, unknown>;
    const name = cleanMapText(p.name, MAP_NAME_MAX);
    const lat = p.lat;
    const lng = p.lng;
    if (!name || typeof lat !== "number" || typeof lng !== "number" || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
    const kind = cleanMapText(p.kind, MAP_KIND_MAX);
    const address = cleanMapText(p.address, MAP_ADDRESS_MAX);
    // A pin's number is the order of the places; the payload's own `n` is kept only when it is a small whole number.
    const n = typeof p.n === "number" && Number.isSafeInteger(p.n) && p.n >= 1 && p.n <= 99 ? p.n : index + 1;
    places.push({ n, name, ...(kind ? { kind } : {}), ...(address ? { address } : {}), lat, lng });
  }
  return { places };
}
