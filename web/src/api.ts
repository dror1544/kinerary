import { z } from "zod";

export type Me = {
  id: string;
  displayName: string;
  /**
   * "telegram": signed in through a Telegram link, so this session sees only the trips that Telegram
   * account is linked to; the full dashboard needs a password or Google sign-in. Absent = full.
   */
  scope?: "telegram" | "full";
  /**
   * The dashboard should ask, once, what to call this person: the Telegram interview greets the organizer by it.
   * False (or absent) once they answered or said "not now", and for a Telegram-minted session, which cannot answer.
   */
  needsName?: boolean;
  /**
   * Which look My trips takes (docs/specs/sprint-9/x-dashboard-user-pages.md, D9): the server's `web.dashboard_v2`. Anything but
   * `dashboardV2: true` - absent, malformed, an older server - is today's page.
   */
  ui?: { dashboardV2: boolean };
};

export type InviteSummary = {
  id: string;
  displayName: string;
  runtimeUsername: string;
  status: "unused" | "redeemed" | "expired" | "revoked";
  expiresAt: string;
};

export type TripSummary = {
  id: string;
  title: string;
  destination: string | null;
  startDate: string | null;
  endDate: string | null;
  tripType: string;
  lifecycleState: string;
  nextAction: string;
  /** `paused` (#513): the interview closed for idleness; a new link picks it up where it stopped. Absent from older servers. */
  interview: { sessionId: string; state: string; paused?: boolean } | null;
  provisioning: { planId: string; planStatus: string; jobState: string | null; releaseId: string | null; digest: string; safeErrorCode: string | null } | null;
  runtimeReady: boolean;
  permissions: { role: string; dashboard: boolean; runtime: boolean; invite: boolean; requestProvisioning: boolean };
  invites?: InviteSummary[];
  /** Organizer view only: who is on the trip, for "remove member". */
  members?: MemberSummary[];
  /** The Telegram accounts that can open THIS trip as the viewer: the card's icon and its Unlink entries. */
  telegram?: {
    links: TelegramLink[];
    /** Unlinked accounts that can be restored without Telegram: absent for a Telegram-minted session. */
    unlinked?: UnlinkedTelegramLink[];
    /** Telegram groups (#690): present for an organizer on a full session; `owner` is who may add a group, read the list and Unlink. Absent means show nothing. */
    groups?: { owner: boolean };
  };
  /** The trip's secondary organizers (#523). Present only for its main organizer on a password or Google session. */
  secondaryOrganizers?: SecondaryOrganizer[];
  /**
   * The WhatsApp section's facts: the deployment's number (to add to a group) and whether the viewer owns the trip. Present
   * only when the deployment has a number AND the trip's switch is on AND the viewer runs the trip; absent means "show nothing".
   */
  whatsapp?: { number: string; owner: boolean };
  /**
   * Which look this trip's page takes (D9): the trip switch `dashboard_v2`. Present only for an organizer-side viewer with dashboard
   * access; a member's payload has none. Anything but `dashboardV2: true` is today's page, so an unknown or failed read is safe.
   */
  ui?: { dashboardV2: boolean; webChat?: boolean };
  /**
   * The trip's public address, `https://<public host>` (x-dashboard-user-pages S2, D6): present only for an organizer-side viewer
   * while the trip switch is on and the trip has a ready route with a public host. Never an upstream or LAN address.
   */
  siteUrl?: string;
};

/** A person the main organizer added with a trip link. Display data from Telegram (first name, @username); `id` is only the handle for Remove. */
export type SecondaryOrganizer = { id: string; name: string | null; username: string | null; joinedAt: string };

export type TelegramLinkVia = "interview_link" | "earlier_interview" | "dashboard_link" | "dashboard_restore" | "trip_password" | "invite";

export type UnlinkedTelegramLink = { id: string; via: TelegramLinkVia; linkedAt: string; unlinkedAt: string; name?: string; username?: string };

export type TelegramLink = {
  id: string; via: TelegramLinkVia;
  /** First name and @username of the Telegram account, as SEPARATE fields, when the server may show them (display only). */
  name?: string;
  username?: string;
  linkedAt: string; firstSignedInAt: string | null; lastSignedInAt: string | null;
};

export type MemberSummary = { id: string; displayName: string; role: string; runtimeUsername: string | null; you: boolean; removable: boolean };

function csrfToken() {
  return document.cookie
    .split("; ")
    .find((part) => part.startsWith("kit_csrf="))
    ?.split("=")[1];
}

export class ApiError extends Error {
  /**
   * `detail`: the extra fields an error body may name, each checked for shape (#699): which permission a key lacks,
   * which field was refused, and (invitations) the trip the person is already on. Nothing else of the body is kept, so no server text reaches a page through it.
   */
  constructor(public readonly code: string, message: string, public readonly detail: { permission?: string; field?: string; tripId?: string } = {}) { super(message); }
}

function errorDetail(payload: Record<string, unknown> | null): { permission?: string; field?: string; tripId?: string } {
  const detail: { permission?: string; field?: string; tripId?: string } = {};
  if (!payload || typeof payload !== "object") return detail;
  if (typeof payload.permission === "string" && /^[A-Za-z]+(?:\.[A-Za-z]+){1,2}$/.test(payload.permission) && payload.permission.length <= 40) detail.permission = payload.permission;
  if (typeof payload.field === "string" && /^[A-Za-z]{1,40}$/.test(payload.field)) detail.field = payload.field;
  // The one trip an "already on this trip" answer points at; shape-checked so nothing else can ride in it.
  if (typeof payload.tripId === "string" && /^trip_[A-Za-z0-9]{4,64}$/.test(payload.tripId)) detail.tripId = payload.tripId;
  return detail;
}

export type InterviewLinkState = {
  activeEnrollment: { id: string; expiresAt: string } | null;
  recoverable: boolean; hasInterview: boolean; telegramChatUrl: string;
};

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  const method = (init.method || "GET").toUpperCase();
  if (!["GET", "HEAD", "OPTIONS"].includes(method)) {
    const token = csrfToken();
    if (token) headers.set("X-CSRF-Token", decodeURIComponent(token));
  }
  const response = await fetch(path, { ...init, headers, credentials: "same-origin" });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({}));
    const messages: Record<string, string> = {
      INVALID_CREDENTIALS: "Email or password is incorrect.",
      SIGN_IN_RATE_LIMITED: "Too many sign-in attempts. Please try again in a minute.",
      GOOGLE_SIGN_IN_UNAVAILABLE: "Google sign-in is not available here.",
      GOOGLE_USE_EMAIL_SIGN_UP: "This address isn't a Google account — sign up or sign in with your email instead.",
      GOOGLE_SIGN_IN_FAILED: "Google sign-in didn't work. Please try again, or use your email.",
      ACTIVE_ENROLLMENT_EXISTS: "An interview link already exists. You can replace a lost link before the interview starts.",
      TRIP_NOT_DRAFT: "Your interview has already started. Continue in your existing Telegram chat.",
      INTERVIEW_ALREADY_STARTED: "Your interview has already started. Continue in your existing Telegram chat.",
      ENROLLMENT_NOT_REPLACEABLE: "This link changed or was already used. Check the trip status before continuing.",
      ENROLLMENT_BUSY: "Trip setup is changing. Please try again.",
      RATE_LIMITED: "Too many requests. Please wait a minute and try again.",
      ACCOUNT_SIGN_IN_REQUIRED: "Sign in with your password to do this.",
      ORIGIN_INVALID: "Please sign in from the Kinerary website.",
      TELEGRAM_NOT_LINKED: "This Telegram account is not linked yet.",
      SIGN_UP_UNAVAILABLE: "Sign-up isn't open yet.",
      SIGN_UP_RATE_LIMITED: "Too many requests. Please wait a minute and try again.",
      INVALID_EMAIL: "Enter a plain email address like name@example.com.",
      INVALID_NAME: "Enter your name (up to 80 characters).",
      PASSWORD_TOO_SHORT: "Use at least 8 characters for the password.",
      TOKEN_INVALID: "This link has expired or was already used.",
      ACCOUNT_EXISTS: "You already have an account. Sign in, or reset your password.",
    };
    throw new ApiError(typeof payload.error === "string" ? payload.error : "REQUEST_FAILED", messages[payload.error] || payload.message || payload.error || "The request could not be completed.", errorDetail(payload));
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

const inviteSchema = z.object({
  id: z.string(), displayName: z.string(), runtimeUsername: z.string(),
  status: z.enum(["unused", "redeemed", "expired", "revoked"]), expiresAt: z.string(),
});
const memberSchema: z.ZodType<MemberSummary> = z.object({
  id: z.string(), displayName: z.string(), role: z.string(), runtimeUsername: z.string().nullable(), you: z.boolean(), removable: z.boolean(),
});
const telegramViaSchema = z.enum(["interview_link", "earlier_interview", "dashboard_link", "dashboard_restore", "trip_password", "invite"]);
const unlinkedTelegramLinkSchema: z.ZodType<UnlinkedTelegramLink> = z.object({ id: z.string(), via: telegramViaSchema, linkedAt: z.string(), unlinkedAt: z.string(), name: z.string().optional(), username: z.string().optional() });
const telegramLinkSchema: z.ZodType<TelegramLink> = z.object({
  id: z.string(), via: telegramViaSchema, name: z.string().optional(), username: z.string().optional(),
  linkedAt: z.string(), firstSignedInAt: z.string().nullable(), lastSignedInAt: z.string().nullable(),
});
const telegramSchema = z.object({ links: z.array(telegramLinkSchema), unlinked: z.array(unlinkedTelegramLinkSchema).optional(), groups: z.object({ owner: z.boolean() }).optional() });
const tripSchema: z.ZodType<TripSummary> = z.object({
  id: z.string(), title: z.string(), destination: z.string().nullable(), startDate: z.string().nullable(), endDate: z.string().nullable(),
  tripType: z.string(), lifecycleState: z.string(), nextAction: z.string(),
  interview: z.object({ sessionId: z.string(), state: z.string(), paused: z.boolean().optional() }).nullable(),
  provisioning: z.object({ planId: z.string(), planStatus: z.string(), jobState: z.string().nullable(), releaseId: z.string().nullable(), digest: z.string(), safeErrorCode: z.string().nullable() }).nullable(),
  runtimeReady: z.boolean(),
  permissions: z.object({ role: z.string(), dashboard: z.boolean(), runtime: z.boolean(), invite: z.boolean(), requestProvisioning: z.boolean() }),
  invites: z.array(inviteSchema).optional(),
  members: z.array(memberSchema).optional(),
  telegram: telegramSchema.optional(),
  secondaryOrganizers: z.array(z.object({ id: z.string(), name: z.string().nullable(), username: z.string().nullable(), joinedAt: z.string() })).optional(),
  whatsapp: z.object({ number: z.string(), owner: z.boolean() }).optional(),
  // Tolerant on purpose: a `ui` of a shape this page does not know is "no ui" (the old page), never a failed trip load.
  ui: z.object({ dashboardV2: z.boolean(), webChat: z.boolean().optional() }).optional().catch(undefined),
  siteUrl: z.string().optional().catch(undefined),
});
// What a member WITHOUT dashboard access gets in their list: name, place, dates, their own
// permissions and whether it opens. Filled out to a TripSummary with neutral defaults.
const memberTripSchema = z.object({
  id: z.string(), title: z.string(), destination: z.string().nullable(), startDate: z.string().nullable(), endDate: z.string().nullable(),
  permissions: z.object({ role: z.string(), dashboard: z.boolean(), runtime: z.boolean(), invite: z.boolean(), requestProvisioning: z.boolean() }),
  runtimeReady: z.boolean(),
  telegram: telegramSchema.optional(),
}).transform((trip): TripSummary => ({
  ...trip, tripType: "other", lifecycleState: "ready_private", nextAction: trip.runtimeReady ? "open_trip" : "view_status",
  interview: null, provisioning: null,
}));
const meSchema: z.ZodType<Me> = z.object({
  id: z.string(), displayName: z.string(), scope: z.enum(["telegram", "full"]).optional(), needsName: z.boolean().optional(),
  ui: z.object({ dashboardV2: z.boolean() }).optional().catch(undefined),
});
/** The name this person gives the product, stored on their own account. The server cleans it and refuses an unusable one (INVALID_NAME). */
export const saveAccountName = (displayName: string) => api<{ ok: true }>("/v1/account/name", { method: "POST", body: JSON.stringify({ displayName }) });
/** "Not now": the dashboard does not ask again, and no name is stored. */
export const dismissAccountName = () => api<{ ok: true }>("/v1/account/name", { method: "POST", body: JSON.stringify({ dismiss: true }) });

/**
 * Sign-up and sign-in with Google in one: posts the signed ID token Google Identity Services gave the page
 * (components/GoogleSignInButton.tsx). The server verifies it; nothing here decides who the person is.
 */
/** A single-use nonce for one Google sign-in: its secret is in an HttpOnly cookie, only its hash is returned (hand it to Google as `nonce`). */
export const googleNonce = () => api<{ nonce: string }>("/v1/auth/google/nonce");
export const googleSignIn = (input: { credential: string; returnTo: string; embedded?: true }) =>
  api<{ appPath: string }>("/v1/auth/google", { method: "POST", body: JSON.stringify(input) });

export function passwordSignIn(input: {
  tripId: string; runtimeUsername: string; password: string; returnTo: string;
  /** "Next time, open with Telegram": only ever sent with the person's explicit consent. */
  telegramLink?: { initData: string; consent: true };
  /** The page is inside a frame on another site (Telegram Web): ask for the cross-site cookie variant. */
  embedded?: true;
}) {
  return api<{ appPath: string; telegramLink?: "linked" | "skipped" }>("/v1/auth/password", { method: "POST", body: JSON.stringify(input) });
}

export type MiniAppTrip = { tripId: string; title: string; destination: string | null; startDate: string | null; endDate: string | null };
export type MiniAppSignInResult =
  | { kind: "session"; appPath: string; notice?: "TRIP_UNAVAILABLE" }
  | { kind: "choose"; trips: MiniAppTrip[]; notice?: "TRIP_UNAVAILABLE" }
  | { kind: "not_linked"; fallback: "trip_password" | "none"; tripId?: string }
  /** Telegram's signature did not verify, or the launch has been used up: reopen from Telegram. */
  | { kind: "invalid" }
  | { kind: "limited" }
  /** Feature off, wrong origin, network: nothing to retry in place. */
  | { kind: "unavailable" };

const miniAppTripSchema = z.object({ tripId: z.string(), title: z.string(), destination: z.string().nullable(), startDate: z.string().nullable(), endDate: z.string().nullable() });
const miniAppAppPath = /^\/mini-app(?:\/trips\/trip_[A-Za-z0-9]{8,64})?$/;

/**
 * Exchanges Telegram's signed launch string for a session. The string is sent
 * in the POST body only (never a URL, never a header), and the server — not
 * this client — decides who the person is.
 */
export async function telegramMiniAppSignIn(input: { initData: string; tripId?: string; embedded?: boolean }): Promise<MiniAppSignInResult> {
  let response: Response;
  try {
    response = await fetch("/v1/auth/telegram-mini-app", {
      method: "POST", credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ initData: input.initData, ...(input.tripId ? { tripId: input.tripId } : {}), ...(input.embedded ? { embedded: true } : {}) }),
    });
  } catch { return { kind: "unavailable" }; }
  const body = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (response.status === 429) return { kind: "limited" };
  if (response.status === 401 && body.error === "TELEGRAM_INIT_DATA_INVALID") return { kind: "invalid" };
  if (response.status === 401 && body.error === "TELEGRAM_NOT_LINKED") {
    const tripId = typeof body.tripId === "string" && /^trip_[A-Za-z0-9]{8,64}$/.test(body.tripId) ? body.tripId : undefined;
    return body.fallback === "trip_password" && tripId ? { kind: "not_linked", fallback: "trip_password", tripId } : { kind: "not_linked", fallback: "none" };
  }
  if (!response.ok) return { kind: "unavailable" };
  const notice = body.notice === "TRIP_UNAVAILABLE" ? "TRIP_UNAVAILABLE" as const : undefined;
  if (body.kind === "session" && typeof body.appPath === "string" && miniAppAppPath.test(body.appPath)) return { kind: "session", appPath: body.appPath, ...(notice ? { notice } : {}) };
  if (body.kind === "choose") {
    const trips = z.array(miniAppTripSchema).safeParse(body.trips);
    if (trips.success) return { kind: "choose", trips: trips.data, ...(notice ? { notice } : {}) };
  }
  return { kind: "unavailable" };
}

export const unlinkTelegramLink = (id: string) => api<{ status: string }>(`/v1/account/telegram-links/${encodeURIComponent(id)}`, { method: "DELETE" });
/** Brings back an Unlinked Telegram account with no Telegram round trip (full sessions only; a Telegram-minted session gets 403). */
export const restoreTelegramLink = (id: string) => api<{ status: string }>(`/v1/account/telegram-links/${encodeURIComponent(id)}/restore`, { method: "POST" });
const issuedLinkSchema = z.object({ deepLink: z.string().regex(/^https:\/\/t\.me\/[A-Za-z0-9_]+\?start=[A-Za-z0-9_-]+$/), expiresAt: z.string() });
/** A one-time, short-lived t.me link that links whichever Telegram account opens it to THIS trip. */
export const issueTelegramLink = (tripId: string) =>
  api<unknown>(`/v1/trips/${encodeURIComponent(tripId)}/telegram-link`, { method: "POST" }).then((value) => issuedLinkSchema.parse(value));

/**
 * Telegram groups (#690), the trip OWNER's: a one-time link that asks Telegram which group to add the companion to and binds it
 * (`?startgroup=<code>`), the groups already linked, and Unlink. The link is never shown as text. A Telegram-minted session gets 403.
 */
const telegramGroupLinkSchema = z.object({ link: z.string().regex(/^https:\/\/t\.me\/[A-Za-z0-9_]+\?startgroup=[A-Za-z0-9_-]+(&admin=[a-z_+]+)?$/), expiresAt: z.string() });
export const issueTelegramGroupLink = (tripId: string) =>
  api<unknown>(`/v1/trips/${encodeURIComponent(tripId)}/telegram-group-link`, { method: "POST" }).then((value) => telegramGroupLinkSchema.parse(value));
export type TelegramGroup = { bindingId: string; name: string | null; connectedAt: string };
const telegramGroupSchema: z.ZodType<TelegramGroup> = z.object({ bindingId: z.string(), name: z.string().nullable(), connectedAt: z.string() });
export const getTelegramGroups = (tripId: string) =>
  api<unknown>(`/v1/trips/${encodeURIComponent(tripId)}/telegram-groups`).then((value) => z.object({ groups: z.array(telegramGroupSchema) }).parse(value).groups);
export const removeTelegramGroup = (tripId: string, bindingId: string) =>
  api<{ status: string }>(`/v1/trips/${encodeURIComponent(tripId)}/telegram-groups/${encodeURIComponent(bindingId)}`, { method: "DELETE" });

/** A one-time, short-lived t.me link that makes whoever opens it a SECONDARY organizer of this trip only (the trip's main organizer, password or Google session only). */
export const issueSecondaryOrganizerLink = (tripId: string) =>
  api<unknown>(`/v1/trips/${encodeURIComponent(tripId)}/secondary-organizer-link`, { method: "POST" }).then((value) => issuedLinkSchema.parse(value));
/** Removes a secondary organizer; effective at once in Telegram and on the trip site. */
export const removeSecondaryOrganizer = (tripId: string, secondaryId: string) =>
  api<{ status: string }>(`/v1/trips/${encodeURIComponent(tripId)}/secondary-organizers/${encodeURIComponent(secondaryId)}`, { method: "DELETE" });

/** One WhatsApp code: a link that opens WhatsApp with the code already written, and when it stops working. Never shown as text. */
const whatsappCodeSchema = z.object({ link: z.string().regex(/^https:\/\/wa\.me\/[0-9]*\?text=[^\s]+$/), expiresAt: z.string() });
export type WhatsAppCode = z.infer<typeof whatsappCodeSchema>;
/** `me` binds the sender's own WhatsApp to the trip as the signed-in person; `group` (the trip's owner only) binds a group. */
/** The trip's own web chat, on or off (an organizer's switch; the server refuses anyone else with a 404). */
export const setTripWebChat = (tripId: string, enabled: boolean) =>
  api<{ enabled: boolean }>(`/v1/trips/${encodeURIComponent(tripId)}/web-chat`, { method: "PUT", body: JSON.stringify({ enabled }) });

export const issueWhatsAppCode = (tripId: string, kind: "me" | "group", language?: "he" | "en") =>
  api<unknown>(`/v1/trips/${encodeURIComponent(tripId)}/whatsapp-codes`, { method: "POST", body: JSON.stringify({ kind, ...(language ? { language } : {}) }) })
    .then((value) => whatsappCodeSchema.parse(value));

export type WhatsAppConnection = {
  bindingId: string; kind: "group" | "person"; name: string | null;
  via: "group_code" | "added_to_group" | "dashboard_code" | "group_membership" | "organizer_confirmed"; connectedAt: string; lastFour?: string;
};
const whatsappConnectionSchema: z.ZodType<WhatsAppConnection> = z.object({
  bindingId: z.string(), kind: z.enum(["group", "person"]), name: z.string().nullable(),
  via: z.enum(["group_code", "added_to_group", "dashboard_code", "group_membership", "organizer_confirmed"]), connectedAt: z.string(), lastFour: z.string().regex(/^[0-9]{4}$/).optional(),
});
export const getWhatsAppConnections = (tripId: string) =>
  api<unknown>(`/v1/trips/${encodeURIComponent(tripId)}/whatsapp-connections`).then((value) => z.object({ connections: z.array(whatsappConnectionSchema) }).parse(value).connections);
export const removeWhatsAppConnection = (tripId: string, bindingId: string) =>
  api<{ status: string }>(`/v1/trips/${encodeURIComponent(tripId)}/whatsapp-connections/${encodeURIComponent(bindingId)}`, { method: "DELETE" });

/**
 * The account's photo libraries (#699, docs/specs/sprint-9/699-user-photo-library.md). A connection is read back as its
 * service, addresses, state and last check: the server never returns the credential, and the schema has no field for one,
 * so nothing a response carries beside these reaches a page. The Immich key leaves only in the connect POST's body.
 */
export type PhotoConnection = {
  id: string; service: "immich" | "google_photos"; serverUrl: string | null; publicUrl: string | null;
  state: "active" | "needs_reconnect"; isDefault: boolean; lastCheckedAt: string | null; lastErrorCode: string | null;
};
const photoConnectionSchema: z.ZodType<PhotoConnection> = z.object({
  // A Google Photos connection has no address at all: the keys may be absent, and are read as null.
  id: z.string(), service: z.enum(["immich", "google_photos"]),
  serverUrl: z.string().nullish().transform((value) => value ?? null), publicUrl: z.string().nullish().transform((value) => value ?? null),
  state: z.enum(["active", "needs_reconnect"]), isDefault: z.boolean(), lastCheckedAt: z.string().nullable(), lastErrorCode: z.string().nullable(),
});
const photoConnectionsSchema = z.object({ connections: z.array(photoConnectionSchema) });
/**
 * Which photo services this deployment offers. Fails safe: absent (an older server) or malformed is "Google not offered", so
 * the Google tile stays "coming soon" until the server says so.
 */
export type PhotoProviders = { immich: boolean; google: boolean };
const NO_GOOGLE: PhotoProviders = { immich: true, google: false };
const photoProvidersSchema = z.object({ immich: z.boolean().catch(true), google: z.boolean().catch(false) }).catch(NO_GOOGLE);
export type PhotoConnectionList = { connections: PhotoConnection[]; providers: PhotoProviders };
const photoConnectionListSchema: z.ZodType<PhotoConnectionList> = z.object({
  connections: z.array(photoConnectionSchema), providers: photoProvidersSchema.optional().transform((value) => value ?? NO_GOOGLE),
});
/** The browser is sent here by a full page load, never a fetch; the server redirects to Google and, afterwards, back to /trips?photo=... */
export const GOOGLE_PHOTOS_START_PATH = "/v1/photo-connections/google/start";
export type PhotoCheck = { ok: true } | { ok: false; error: string; permission?: string };
const photoCheckSchema = z.union([
  z.object({ ok: z.literal(true) }).transform((): PhotoCheck => ({ ok: true })),
  z.object({ ok: z.literal(false), error: z.string(), permission: z.string().regex(/^[A-Za-z]+(?:\.[A-Za-z]+){1,2}$/).max(40).optional() })
    .transform(({ error, permission }): PhotoCheck => ({ ok: false, error, ...(permission ? { permission } : {}) })),
]);
const photoConnectionPath = (id: string) => `/v1/photo-connections/${encodeURIComponent(id)}`;
export const getPhotoConnections = () => api<unknown>("/v1/photo-connections").then((value) => photoConnectionListSchema.parse(value));
/** Connects Immich, or replaces the account's Immich connection in place (one per service): a 201 the first time, 200 after. */
export const connectImmich = (input: { serverUrl: string; apiKey: string; publicUrl?: string }) =>
  api<unknown>("/v1/photo-connections/immich", { method: "POST", body: JSON.stringify(input) })
    .then((value) => z.object({ connection: photoConnectionSchema }).parse(value).connection);
export const testPhotoConnection = (id: string) =>
  api<unknown>(`${photoConnectionPath(id)}/test`, { method: "POST" })
    .then((value) => z.object({ connection: photoConnectionSchema, check: photoCheckSchema }).parse(value));
/** Answers the connection it made the default; the caller reads the list again for the rest. */
export const setDefaultPhotoConnection = (id: string) =>
  api<unknown>(`${photoConnectionPath(id)}/default`, { method: "PUT" }).then((value) => z.object({ connection: photoConnectionSchema }).parse(value).connection);
export const disconnectPhotoConnection = (id: string) =>
  api<unknown>(photoConnectionPath(id), { method: "DELETE" }).then((value) => photoConnectionsSchema.parse(value).connections);

/** A trip's photo-copying setting (#699 S2a): whether the trip copies its photos, whether the `photo_library` feature is switched on for the trip at all, and which library (its OWNER's, never the asker's). No credential is in it. */
export type TripPhotoLibrary = { syncEnabled: boolean; switchEnabled: boolean; library: { id: string; service: "immich" | "google_photos"; serverHost?: string; ownerName?: string } | null };
const tripPhotoLibrarySchema: z.ZodType<TripPhotoLibrary> = z.object({
  syncEnabled: z.boolean(),
  switchEnabled: z.boolean(),
  library: z.object({ id: z.string(), service: z.enum(["immich", "google_photos"]), serverHost: z.string().optional(), ownerName: z.string().optional() }).nullable(),
});
const tripPhotoLibraryPath = (tripId: string) => `/v1/trips/${encodeURIComponent(tripId)}/photo-library`;
export const getTripPhotoLibrary = (tripId: string) => api<unknown>(tripPhotoLibraryPath(tripId)).then((value) => tripPhotoLibrarySchema.parse(value));
export const setTripPhotoLibrary = (tripId: string, syncEnabled: boolean) =>
  api<unknown>(tripPhotoLibraryPath(tripId), { method: "PUT", body: JSON.stringify({ syncEnabled }) }).then((value) => tripPhotoLibrarySchema.parse(value));

/**
 * The companion's name and how it behaves in the trip's groups (x-dashboard-user-pages S5a, S5a2). `level` is what the organizer
 * set (one level when every group has it, "mixed" when they differ, null with no group); `effectiveLevel` is what the companion acts
 * on (1 when the trip turned reply capture off, whatever is set). `groups` counts every open group of the trip, Telegram and WhatsApp
 * (never a one-to-one chat); `platforms` splits that count by app. No chat id or group name is in it.
 */
export type CompanionLevel = 1 | 2 | 3;
/** Who may rename the companion with `/name` on this trip (2026-12-01): the owner and organizers (the default), or anyone in its chats. */
export type RenamePolicy = "organizers" | "everyone";
/** Is the companion working? (x-dashboard-people-and-status P1.) Read from the control plane's own records, as of a time: never live. */
export type CompanionStatusState = "online" | "resting" | "starting" | "chat" | "trip" | "offline" | "unknown";
export type CompanionStatusRow = { key: "awake" | "chats" | "trip"; title: string; mark: "ok" | "warn" | "unknown"; line: string; todo: string | null };
export type CompanionStatus = { state: CompanionStatusState; line: string; asOf: string | null; rows: CompanionStatusRow[] };
export type Companion = {
  name: string | null; names: string[]; level: CompanionLevel | "mixed" | null; effectiveLevel: CompanionLevel | "mixed" | null; groups: number;
  platforms: { telegram: number; whatsapp: number }; renamePolicy: RenamePolicy;
  /** Optional on purpose: a control plane released before the status existed answers without it, and the tile then keeps its old line. */
  status?: CompanionStatus;
};
const companionStatusSchema: z.ZodType<CompanionStatus> = z.object({
  state: z.enum(["online", "resting", "starting", "chat", "trip", "offline", "unknown"]), line: z.string(), asOf: z.string().nullable(),
  rows: z.array(z.object({ key: z.enum(["awake", "chats", "trip"]), title: z.string(), mark: z.enum(["ok", "warn", "unknown"]), line: z.string(), todo: z.string().nullable() })),
});
const companionLevelSchema = z.union([z.literal(1), z.literal(2), z.literal(3), z.literal("mixed")]).nullable();
const companionSchema: z.ZodType<Companion> = z.object({
  name: z.string().nullable(), names: z.array(z.string()), level: companionLevelSchema, effectiveLevel: companionLevelSchema, groups: z.number().int().min(0),
  platforms: z.object({ telegram: z.number().int().min(0), whatsapp: z.number().int().min(0) }),
  renamePolicy: z.union([z.literal("organizers"), z.literal("everyone")]),
  status: companionStatusSchema.optional(),
});
const companionPath = (tripId: string) => `/v1/trips/${encodeURIComponent(tripId)}/companion`;
export const getCompanion = (tripId: string) => api<unknown>(companionPath(tripId)).then((value) => companionSchema.parse(value));
export const setCompanion = (tripId: string, change: { name?: string; level?: CompanionLevel; renamePolicy?: RenamePolicy }) =>
  api<unknown>(companionPath(tripId), { method: "PUT", body: JSON.stringify(change) }).then((value) => companionSchema.parse(value));

/**
 * Who is on the trip (x-dashboard-people-and-status P3). `source: "site"` is the trip's own traveller list; `"accounts"` is the fallback
 * for a trip site that cannot list its travellers yet: people who made a login on the dashboard, said to be exactly that and never the
 * headcount. Names and states only: no Telegram id, phone, chat title or group id is ever in it. `inChats` is null for `"accounts"`.
 */
export type PeopleSiteState = "seen" | "invited" | "none";
export type PeopleTelegram = "in_group" | "not_in_group" | "not_linked" | "unknown" | "no_group";
export type PeopleWhatsApp = "connected" | "unknown";
export type PeopleSite = { state: PeopleSiteState; at: string | null };
/** What the relay SAW of a person in the trip's WhatsApp group (x-whatsapp-identity-link). Present only with the trip's switch on; never "not in the chat". */
export type PeopleWhatsAppChat = { state: "seen" | "left" | "none"; at: string | null };
export type PersonRow = { username: string; name: string; role: "organizer" | "member"; family: string | null; site: PeopleSite; telegram: PeopleTelegram; whatsapp: PeopleWhatsApp; whatsappChat?: PeopleWhatsAppChat; joined?: boolean };
/** An organizer who can be removed from the People panel (x-dashboard-user-pages S6). `id` is a membership's opaque id; `removable` is the server's answer for this viewer. */
export type PeopleTeamRow = { id: string; name: string; kind: "co_organizer" | "organizer_link" | "secondary"; removable: boolean };
/** An organizer link not yet opened, or expired. A traveller's unused link shows on the traveller's own row (`site.state === "invited"`). */
export type PeopleInviteRow = { id: string; name: string; role: "organizer"; state: "unused" | "expired"; expiresAt: string };
export type AccountRow = { name: string; role: string; site: PeopleSite; id?: string; removable?: boolean };
export type People = { source: "site" | "accounts"; count: number; onSite: number; inChats: number | null; asOf: string; people: PersonRow[]; accounts: AccountRow[]; organizers: Array<{ name: string }>; team?: PeopleTeamRow[]; invites?: PeopleInviteRow[] };
const peopleSiteSchema = z.object({ state: z.enum(["seen", "invited", "none"]), at: z.string().nullable() });
const peopleSchema: z.ZodType<People> = z.object({
  source: z.enum(["site", "accounts"]), count: z.number().int().min(0), onSite: z.number().int().min(0), inChats: z.number().int().min(0).nullable(), asOf: z.string(),
  people: z.array(z.object({
    username: z.string(), name: z.string(), role: z.enum(["organizer", "member"]), family: z.string().nullable(), site: peopleSiteSchema,
    telegram: z.enum(["in_group", "not_in_group", "not_linked", "unknown", "no_group"]), whatsapp: z.enum(["connected", "unknown"]),
    whatsappChat: z.object({ state: z.enum(["seen", "left", "none"]), at: z.string().nullable() }).optional(),
    joined: z.boolean().optional(),
  })),
  accounts: z.array(z.object({ name: z.string(), role: z.string(), site: peopleSiteSchema, id: z.string().optional(), removable: z.boolean().optional() })),
  organizers: z.array(z.object({ name: z.string() })),
  // Absent from a control plane that does not have Add / Remove yet: the panel then offers neither.
  team: z.array(z.object({ id: z.string(), name: z.string(), kind: z.enum(["co_organizer", "organizer_link", "secondary"]), removable: z.boolean() })).optional(),
  invites: z.array(z.object({ id: z.string(), name: z.string(), role: z.literal("organizer"), state: z.enum(["unused", "expired"]), expiresAt: z.string() })).optional(),
});
export const getPeople = (tripId: string) => api<unknown>(`/v1/trips/${encodeURIComponent(tripId)}/people`).then((value) => peopleSchema.parse(value));

/**
 * Add a person, New link and Remove (x-dashboard-user-pages S6, AC-20 to AC-22). Adding a traveller makes them on the trip site and makes the
 * link in one request; an organizer is made with no traveller. The link is in `joinUrl` ONCE: only its digest is stored, so it cannot be shown again.
 */
export type NewPerson = { name: string; role: "traveller" | "organizer"; age: "adult" | "child" };
export type PersonAdded = {
  person: { username: string | null; name: string; role: "traveller" | "organizer"; ageGroup: "adult" | "child" | null };
  invite: { id: string; status: "unused"; expiresAt: string };
  joinUrl: string;
};
const personAddedSchema: z.ZodType<PersonAdded> = z.object({
  person: z.object({ username: z.string().nullable(), name: z.string(), role: z.enum(["traveller", "organizer"]), ageGroup: z.enum(["adult", "child"]).nullable() }),
  invite: z.object({ id: z.string(), status: z.literal("unused"), expiresAt: z.string() }),
  joinUrl: z.string(),
});
export const addPerson = (tripId: string, person: NewPerson) =>
  api<unknown>(`/v1/trips/${encodeURIComponent(tripId)}/people`, { method: "POST", body: JSON.stringify(person) }).then((value) => personAddedSchema.parse(value));
export const newPersonLink = (tripId: string, username: string) =>
  api<unknown>(`/v1/trips/${encodeURIComponent(tripId)}/people/${encodeURIComponent(username)}/link`, { method: "POST", body: "{}" }).then((value) => personAddedSchema.parse(value));
export type PersonTarget = { kind: "traveller"; username: string } | { kind: "membership"; id: string } | { kind: "invite"; id: string };
export const removePerson = (tripId: string, target: PersonTarget) =>
  api<{ status: string }>(`/v1/trips/${encodeURIComponent(tripId)}/people/remove`, { method: "POST", body: JSON.stringify(target) });

/**
 * The people who linked themselves as a traveller from the trip's Telegram group (x-telegram-identity-link, AC-16/17): the traveller's site
 * username, name, the person's Telegram first name and @handle, and the date. Never an id. A trip with the switch off, or a viewer who may
 * not see it, answers 404, which the panel reads as "none": the row simply shows no Release.
 */
export type SelfLink = { id: string; username: string; name: string | null; telegramFirstName: string | null; telegramUsername: string | null; linkedAt: string };
const selfLinksSchema = z.object({
  links: z.array(z.object({
    id: z.string(), username: z.string(), name: z.string().nullable(), telegramFirstName: z.string().nullable(), telegramUsername: z.string().nullable(), linkedAt: z.string(),
  })),
});
export const getSelfLinks = (tripId: string) =>
  api<unknown>(`/v1/trips/${encodeURIComponent(tripId)}/telegram-identity-links`).then((value) => selfLinksSchema.parse(value).links);
export const releaseSelfLink = (tripId: string, linkId: string) =>
  api<{ status: string }>(`/v1/trips/${encodeURIComponent(tripId)}/telegram-identity-links/${encodeURIComponent(linkId)}`, { method: "DELETE" });

/**
 * A WhatsApp group member is recognised as a traveller (x-whatsapp-identity-link, AC-5 to AC-9, AC-15, AC-16): the organizer's one-pass list of
 * the senders nobody has linked yet, each with at most ONE suggestion and what it is based on, the travellers still free to pick, and the
 * links already made (with Release). A row is an opaque id and a display name WhatsApp gave (text, never acted on): no number, no id. A trip
 * whose switch is off, or a viewer who may not see it, answers 404, which the panel reads as "no such section".
 */
export type WhatsAppSuggestionBasis = "site_assignment" | "exact_name" | "first_name";
export type WhatsAppPeopleRow = {
  id: string; displayName: string | null; firstSeen: string; lastSeen: string; lastPhoto: string | null; photoCount: number | null; state: "seen" | "left";
  suggestion: { username: string; name: string; nameEn: string | null; basis: WhatsAppSuggestionBasis } | null;
  /** Another sender carries the same suggestion: shown, never part of "Confirm all". */
  contested: boolean;
};
export type WhatsAppPeople = {
  rows: WhatsAppPeopleRow[]; hidden: Array<{ id: string; lastSeen: string }>; travellers: Array<{ username: string; name: string; nameEn: string | null }>; siteRead: boolean; rosterRead: boolean;
};
const whatsappPeopleSchema: z.ZodType<WhatsAppPeople> = z.object({
  rows: z.array(z.object({
    id: z.string(), displayName: z.string().nullable(), firstSeen: z.string(), lastSeen: z.string(), lastPhoto: z.string().nullable(), photoCount: z.number().int().nullable(), state: z.enum(["seen", "left"]),
    suggestion: z.object({ username: z.string(), name: z.string(), nameEn: z.string().nullable(), basis: z.enum(["site_assignment", "exact_name", "first_name"]) }).nullable(),
    contested: z.boolean(),
  })),
  hidden: z.array(z.object({ id: z.string(), lastSeen: z.string() })),
  travellers: z.array(z.object({ username: z.string(), name: z.string(), nameEn: z.string().nullable() })),
  siteRead: z.boolean(), rosterRead: z.boolean(),
});
export const getWhatsAppPeople = (tripId: string) =>
  api<unknown>(`/v1/trips/${encodeURIComponent(tripId)}/whatsapp-people`).then((value) => whatsappPeopleSchema.parse(value));
export const confirmWhatsAppPerson = (tripId: string, rowId: string, username: string) =>
  api<{ status: string }>(`/v1/trips/${encodeURIComponent(tripId)}/whatsapp-people/${encodeURIComponent(rowId)}/confirm`, { method: "POST", body: JSON.stringify({ username }) });
export type ConfirmManyResult = { applied: string[]; refused: Array<{ rowId: string; reason: string }> };
export const confirmManyWhatsAppPeople = (tripId: string, pairs: Array<{ rowId: string; username: string }>) =>
  api<ConfirmManyResult>(`/v1/trips/${encodeURIComponent(tripId)}/whatsapp-people/confirm-many`, { method: "POST", body: JSON.stringify({ pairs }) });
export const setWhatsAppPersonHidden = (tripId: string, rowId: string, hidden: boolean) =>
  api<{ status: string }>(`/v1/trips/${encodeURIComponent(tripId)}/whatsapp-people/${encodeURIComponent(rowId)}/${hidden ? "ignore" : "unignore"}`, { method: "POST", body: JSON.stringify({}) });
/** `suspended`: the trip site's organizer marked this sender "not a member", so nobody is recognised through the link until it is restored there or released here. */
export type WhatsAppIdentityLink = { id: string; username: string; name: string | null; via: "group_membership" | "organizer_confirmed"; linkedAt: string; lastSeen: string | null; suspended: boolean };
const whatsappIdentityLinksSchema = z.object({
  links: z.array(z.object({ id: z.string(), username: z.string(), name: z.string().nullable(), via: z.enum(["group_membership", "organizer_confirmed"]), linkedAt: z.string(), lastSeen: z.string().nullable(), suspended: z.boolean().default(false) })),
});
export const getWhatsAppIdentityLinks = (tripId: string) =>
  api<unknown>(`/v1/trips/${encodeURIComponent(tripId)}/whatsapp-identity-links`).then((value) => whatsappIdentityLinksSchema.parse(value).links);
export const releaseWhatsAppIdentityLink = (tripId: string, linkId: string) =>
  api<{ status: string }>(`/v1/trips/${encodeURIComponent(tripId)}/whatsapp-identity-links/${encodeURIComponent(linkId)}`, { method: "DELETE" });

/** Edit trip (S4, first slice): the owner changes the name, destination or type. The server's own sentences come back as the error message. */
const tripDetailsSchema = z.object({ id: z.string(), title: z.string().nullable(), destination: z.string().nullable(), tripType: z.enum(["family", "couple", "group", "other"]) });
export const updateTripDetails = (tripId: string, change: { name?: string; destination?: string; type?: string }) =>
  api<unknown>(`/v1/trips/${encodeURIComponent(tripId)}`, { method: "PATCH", body: JSON.stringify(change) }).then((value) => tripDetailsSchema.parse(value));

export const getMe = () => api<unknown>("/v1/me").then((value) => meSchema.parse(value));
export const getTrips = () => api<unknown>("/v1/trips").then((value) => z.object({ trips: z.array(z.union([tripSchema, memberTripSchema])) }).parse(value));
/**
 * The trip site's hero photo, as the dashboard's header shows it (S2). Not `api()`: the answer is an image, and every failure is the
 * same "no cover" (the page shows its plain band), so nothing here distinguishes one from another or carries a message.
 * `focalX`/`focalY` are 0..1 from the response headers, or the site's own defaults when the server sent none.
 */
export type TripCover = { blob: Blob; focalX: number; focalY: number };
export const COVER_NOT_FOUND = "NO_COVER_404";
export async function getTripCover(tripId: string): Promise<TripCover> {
  const response = await fetch(`/v1/trips/${encodeURIComponent(tripId)}/cover`, { credentials: "same-origin" });
  // Only the portal's own "no cover" (404) lets the page ask for the site's photo address (S2b); any other failure is just no cover.
  if (response.status === 404) throw new Error(COVER_NOT_FOUND);
  if (!response.ok) throw new Error("NO_COVER");
  const blob = await response.blob();
  if (!/^image\/(?:jpeg|png|webp|avif)$/.test(blob.type || response.headers.get("content-type") || "")) throw new Error("NO_COVER");
  const focal = (name: string, fallback: number) => {
    const raw = response.headers.get(name);
    const value = Number(raw);
    return raw !== null && Number.isFinite(value) && value >= 0 && value <= 1 ? value : fallback;
  };
  return { blob, focalX: focal("x-cover-focal-x", 0.5), focalY: focal("x-cover-focal-y", 0.45) };
}

/**
 * Where the trip header's photo is when none was uploaded (S2b): the ADDRESS of the photo the trip site itself shows, which the
 * browser loads. Asked only after the cover answered 404. Like the cover, every failure is the same "none"; and the address is
 * checked here again (`publicCoverSource`), whatever the server said, because this is the last wall before it becomes an `<img src>`.
 */
export async function getTripCoverSource(tripId: string): Promise<string> {
  const response = await fetch(`/v1/trips/${encodeURIComponent(tripId)}/cover-source`, { credentials: "same-origin" });
  if (!response.ok) throw new Error("NO_COVER");
  const body: unknown = await response.json().catch(() => null);
  const url = publicCoverSource((body as { url?: unknown } | null)?.url);
  if (!url) throw new Error("NO_COVER");
  return url;
}

/**
 * The only address that may become the header's `<img src>`: a plain public https address (no credentials, no port, no IP literal, no
 * name reserved for a private network, at most 2048 characters, no control character, space or backslash), checked on the raw string
 * before it is parsed and already in its parsed form. The trip site, the runtime gateway and the portal each apply the same rule on
 * their own; this is the last of the four.
 */
const PRIVATE_COVER_SUFFIXES = ["lan", "local", "localhost", "internal", "intranet", "home", "corp", "private", "arpa"];
export function publicCoverSource(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 2048) return null;
  if (/[\u0000- \u007f-\u009f\\]/.test(value)) return null;
  const match = /^https:\/\/([A-Za-z0-9.-]+)(?:[/?#]|$)/.exec(value);
  if (!match) return null;
  const host = match[1]!.toLowerCase();
  const last = host.slice(host.lastIndexOf(".") + 1);
  if (host.length > 253 || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(host)
    || !/^[a-z]{2,63}$/.test(last) || PRIVATE_COVER_SUFFIXES.includes(last)) return null;
  let parsed: URL;
  try { parsed = new URL(value); } catch { return null; }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port || parsed.hostname !== host) return null;
  return parsed.href === value ? value : null;
}

export const getTrip = (id: string) => api<unknown>(`/v1/trips/${encodeURIComponent(id)}`).then((value) => tripSchema.parse(value));

export const getAuthCapabilities = () => api<unknown>("/v1/auth/capabilities").then(value => z.object({ google: z.boolean(), googleClientId: z.string().optional(), emailPassword: z.boolean(), emailSignUp: z.boolean().optional(), telegramMiniApp: z.boolean().optional() }).parse(value));
export const emailPasswordSignIn = (input: { email: string; password: string; returnTo: string; embedded?: true }) => api<{ appPath: string }>("/v1/auth/email-password", { method: "POST", body: JSON.stringify(input) });

/** Creates nothing yet, and takes no password and no name: the server emails a link, and the person chooses the name and password on the page it opens. */
export const emailSignUp = (input: { email: string; returnTo: string; language: "en" | "he" }) =>
  api<{ status: "check_your_email" }>("/v1/auth/sign-up", { method: "POST", body: JSON.stringify(input) });
/** Spends the emailed token together with the name and password chosen on the verify page: creates the account and signs the person in. */
export const verifyEmail = (input: { token: string; password: string; displayName: string }) => api<{ appPath: string }>("/v1/auth/verify-email", { method: "POST", body: JSON.stringify(input) });
/** Always the same answer, whether or not the address has an account. */
export const forgotPassword = (input: { email: string; language: "en" | "he" }) =>
  api<{ status: "check_your_email" }>("/v1/auth/password/forgot", { method: "POST", body: JSON.stringify(input) });
/** Spends the emailed token, sets the password, ends the other sessions and signs the person in. */
export const resetPassword = (input: { token: string; password: string }) =>
  api<{ appPath: string }>("/v1/auth/password/reset", { method: "POST", body: JSON.stringify(input) });

export function safeReturnTo(value: string | null): string {
  if (!value?.startsWith("/") || value.startsWith("//") || value.includes("\\")) return "/trips";
  try {
    const url = new URL(value, "https://portal.invalid");
    if (url.origin !== "https://portal.invalid") return "/trips";
    const out = `${url.pathname}${url.search}${url.hash}`;
    // "/.//evil.example" folds to "//evil.example": hold the OUTPUT to the rule too (the server does the same).
    return out.startsWith("//") || out.includes("\\") ? "/trips" : out;
  } catch { return "/trips"; }
}

export const removeTripMember = (tripId: string, membershipId: string) =>
  api<{ status: string }>(`/v1/trips/${encodeURIComponent(tripId)}/members/${encodeURIComponent(membershipId)}`, { method: "DELETE" });
