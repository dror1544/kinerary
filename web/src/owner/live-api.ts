// The live view's client (docs/specs/sprint-10/x-owner-dashboard.md, slice S4). Two calls on the owner API, both read-scoped: the snapshot,
// and the server-sent stream. The stream carries counts, ids, closed words and times; it has no message text, name, number or chat id, and
// nothing here asks for one. The shapes mirror control-plane/api/src/owner-live.ts.
import { call } from "./owner-api";
import type { DocumentStoreFact, SystemSendRefusals } from "./ops-api";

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
  | { kind: "admin_action"; at: string; trip: string; action: "suspend" | "resume" | "retry" | "clear" }
  // A feature switch changed (docs/specs/sprint-10/x-owner-f7-operations.md, section 5). `switch` is the registry's name, never a value of
  // the trip's. `trip` is null for a change that named no trip; the page reads `name` and `enabled` too, in case the server spells them so.
  | { kind: "switch_changed"; at: string; trip: string | null; switch: string; on: boolean; scope: "trip" | "all_trips" | "new_trips" };

export interface LiveHealth {
  at: string;
  relay: { status: HealthStatus; state: string | null; observedAt: string | null };
  whatsappBridge: { status: HealthStatus; state: string | null; observedAt: string | null };
  gateways: { status: HealthStatus; running: number; stopped: number; duplicate: number; absent: number; unobserved: number; wantedButNotRunning: number; failing: number; lastSweepAt: string | null };
  database: { status: HealthStatus };
  events: { status: HealthStatus; lastEventAt: string | null };
  /** Absent on an older server and on a stream frame that does not carry it; null when the relay has not recorded it. */
  documentStore?: DocumentStoreFact | null;
  systemSendRefusals?: SystemSendRefusals | null;
}

export interface ChannelActivity { channel: LiveChannel; lastInAt: string | null; lastOutAt: string | null; in5m: number; out5m: number; inToday: number; outToday: number; in5mByRole: RoleCounts; inTodayByRole: RoleCounts }
export interface LiveTripRow {
  id: string; slug: string; state: string; release: { id: string; revision: string; status: string } | null;
  activeNow: boolean; lastMessageAt: string | null; channels: ChannelActivity[];
}
export interface LiveSnapshot {
  generatedAt: string; cursor: number; windows: { fiveMinutesSince: string; todaySince: string };
  trips: LiveTripRow[]; changes: LiveChange[]; health: LiveHealth;
  /** The slug, by id, of each trip that changed in the last day, active or not; never a retired one. Absent on an older server. */
  tripSlugs?: Record<string, string>;
}

export const liveApi = {
  snapshot: () => call<LiveSnapshot>("GET", "/v1/owner/live/snapshot"),
  /** The stream's address. `after` is the snapshot's cursor, so nothing between the two is lost. */
  streamUrl: (after: number) => `/v1/owner/live?after=${encodeURIComponent(String(after))}`,
};
