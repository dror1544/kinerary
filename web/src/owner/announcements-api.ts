// The announcements page's client (docs/specs/sprint-10/x-owner-dashboard.md, slice S6). It calls `/v1/owner/announcements/*` and nothing
// else: every action on the page is a route an act key can reach too (AC-8). It shares owner-api.ts's `call`, so it sends the owner's own
// session cookie and CSRF header and exists only on the owner host.
import { call } from "./owner-api";

export type AnnouncementChannel = "email" | "telegram_dm";
export type AudienceKind = "organizers" | "members" | "trip";
export type TripPhase = "active" | "upcoming" | "past";
export type DeliveryChannelWord = "email" | "telegram_dm" | "telegram_group";

export interface AnnouncementDraft {
  subjectEn: string; subjectHe: string; textEn: string; textHe: string;
  audience: { kind: AudienceKind; state: TripPhase | null; tripId: string | null };
  channels: AnnouncementChannel[];
  groupPost: boolean;
}
export interface Announcement extends AnnouncementDraft {
  id: string; state: "draft" | "sending" | "sent"; createdAt: string; updatedAt: string; sentAt: string | null; completedAt: string | null;
}
export type DeliveryCounts = Record<DeliveryChannelWord, Record<string, number>>;
export interface AnnouncementRow extends Announcement { deliveries: DeliveryCounts }

export interface ChannelPreview { available: boolean; recipients: number; excluded: { optedOut: number; noAddress?: number; noChat?: number } }
export interface AnnouncementPreview {
  audience: { candidates: number; excludedTripRunning: number; excludedNoSite: number };
  email?: ChannelPreview;
  telegramDm?: ChannelPreview;
  group?: { groups: number; excluded: { tripRunning: number; optedOut: number; noGroup: number } };
  readiness: "TEXT_REQUIRED" | "CHANNEL_REQUIRED" | null;
}

const base = "/v1/owner/announcements";

export const announcementsApi = {
  list: () => call<{ announcements: AnnouncementRow[] }>("GET", `${base}?limit=100`),
  get: (id: string) => call<{ announcement: Announcement; deliveries: DeliveryCounts }>("GET", `${base}/${encodeURIComponent(id)}`),
  create: (draft: AnnouncementDraft) => call<{ announcement: Announcement }>("POST", base, draft),
  update: (id: string, draft: AnnouncementDraft) => call<{ announcement: Announcement }>("PATCH", `${base}/${encodeURIComponent(id)}`, draft),
  preview: (id: string) => call<AnnouncementPreview>("GET", `${base}/${encodeURIComponent(id)}/preview`),
  test: (id: string, input: { channels: AnnouncementChannel[]; language: "en" | "he" }) =>
    call<{ results: Record<string, "sent" | "failed" | "not_configured"> }>("POST", `${base}/${encodeURIComponent(id)}/test`, input),
  send: (id: string) => call<{ queued: { email: number; telegramDm: number; telegramGroup: number }; state: string }>("POST", `${base}/${encodeURIComponent(id)}/send`, {}),
  consent: () => call<{ consent: Record<AnnouncementChannel, { in: number; out: number }> }>("GET", `${base}/consent`),
};

export function describeAnnouncementError(error: unknown): string {
  const code = typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : "";
  switch (code) {
    case "TEXT_REQUIRED": return "Write the text, in at least one language.";
    case "CHANNEL_REQUIRED": return "Choose a channel, or tick the group post.";
    case "NOT_A_DRAFT": return "This announcement was already sent. It cannot be changed; write another.";
    case "CHANNEL_UNAVAILABLE": return "This server cannot send on that channel yet (not configured).";
    case "TEST_DESTINATION_NOT_CONFIGURED": return "No test destination is configured for the owner on this server.";
    case "TRIP_NOT_FOUND": return "That trip does not exist.";
    case "INVALID_TEXT": case "INVALID_SUBJECT": return "The text or subject has characters that are not allowed, or is too long.";
    case "INVALID_AUDIENCE": return "Choose a valid audience.";
    case "CSRF_INVALID": case "ORIGIN_INVALID": return "The page was out of date. Reload it and try again.";
    default: return "The request could not be completed.";
  }
}
