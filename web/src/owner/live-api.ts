// The live view's client (docs/specs/sprint-10/x-owner-dashboard.md, slice S4). Two calls on the owner API, both read-scoped: the snapshot,
// and the server-sent stream. The stream carries counts, ids, closed words and times; it has no message text, name, number or chat id, and
// nothing here asks for one. The shapes mirror control-plane/api/src/owner-live.ts.
import { call } from "./owner-api";

export type LiveChannel = "telegram" | "whatsapp" | "web" | "unknown";
export type HealthStatus = "ok" | "degraded" | "down" | "stale" | "unknown";

export type LiveRole = "organizer" | "member" | "unknown";
export interface RoleCounts { organizer: number; member: number; unknown: number }
/** `role` is who spoke, as a role only; null on a reply (the companion is not a person). */
export interface LiveMessage { seq: number; at: string; trip: string; channel: LiveChannel; direction: "in" | "out"; role: LiveRole | null; kind: string; outcome: string }

export type LiveChange =
  | { kind: "lifecycle"; at: string; trip: string; state: string; suspended: boolean }
  | { kind: "plan_change"; at: string; trip: string }
  | { kind: "release_rolled"; at: string; trip: string; from: string | null; to: string; result: "running" | "ok" | "failed"; failedStep: string | null }
  | { kind: "admin_action"; at: string; trip: string; action: "suspend" | "resume" | "retry" | "clear" };

export interface LiveHealth {
  at: string;
  relay: { status: HealthStatus; state: string | null; observedAt: string | null };
  whatsappBridge: { status: HealthStatus; state: string | null; observedAt: string | null };
  gateways: { status: HealthStatus; running: number; stopped: number; duplicate: number; absent: number; unobserved: number; wantedButNotRunning: number; failing: number; lastSweepAt: string | null };
  database: { status: HealthStatus };
  events: { status: HealthStatus; lastEventAt: string | null };
}

export interface ChannelActivity { channel: LiveChannel; lastInAt: string | null; lastOutAt: string | null; in5m: number; out5m: number; inToday: number; outToday: number; in5mByRole: RoleCounts; inTodayByRole: RoleCounts }
export interface LiveTripRow {
  id: string; slug: string; state: string; release: { id: string; revision: string; status: string } | null;
  activeNow: boolean; lastMessageAt: string | null; channels: ChannelActivity[];
}
export interface LiveSnapshot {
  generatedAt: string; cursor: number; windows: { fiveMinutesSince: string; todaySince: string };
  trips: LiveTripRow[]; changes: LiveChange[]; health: LiveHealth;
}

export const liveApi = {
  snapshot: () => call<LiveSnapshot>("GET", "/v1/owner/live/snapshot"),
  /** The stream's address. `after` is the snapshot's cursor, so nothing between the two is lost. */
  streamUrl: (after: number) => `/v1/owner/live?after=${encodeURIComponent(String(after))}`,
};
