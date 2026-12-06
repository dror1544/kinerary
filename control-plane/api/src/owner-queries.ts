/**
 * What the owner dashboard reads (slice S1): every account with its trips, and every trip, as COUNTS, IDS, STATES AND TIMESTAMPS.
 * No message text and no traveller content is selected anywhere in this file; the only free text served is an account's NAME and a trip's
 * slug, which the owner needs to tell one from another. The name is the one the person CHOSE or Google verified (`users.given_name`),
 * else "(no name)": `users.display_name` is whatever an account creator wrote, which for an email account is the address's local part,
 * and an address must not be served here (docs/specs/sprint-10/x-owner-dashboard.md S6 decision 5).
 *
 * TWO DEFINITIONS, written down because the spec leaves them to the build:
 *   - An ACTIVE trip is one that has been built and is not suspended: `ready_private`, `activation_approved` or `active`, with
 *     `suspended_at` empty. A trip still in the interview, or finished (`completed`, `sealed`), is a trip but not an active one.
 *   - LAST ACTIVITY of a trip is the latest of its own `updated_at` and the newest companion event recorded for it
 *     (`assistant_events.occurred_at`, a timestamp and closed enums, never text). An ACCOUNT's last activity is the latest of its web
 *     sessions' `last_seen_at` and the last activity of its trips. A trip torn down (`retired-` slug) is in neither list.
 *
 * "Trips of an account" are its ACTIVE memberships of any role, so a member invited to someone else's trip counts it.
 */
import type pg from "pg";
import { NOT_RETIRED_SQL } from "./trip-retirement.js";

export const ACTIVE_STATES_SQL = "('ready_private', 'activation_approved', 'active')";

/** One row per non-retired trip, with the two derived columns every query below shares. */
const TRIP_FACTS_SQL = `
  SELECT t.id, t.slug, t.lifecycle_state, t.created_at,
         (t.lifecycle_state IN ${ACTIVE_STATES_SQL} AND t.suspended_at IS NULL) AS is_active,
         GREATEST(t.updated_at, (SELECT max(ae.occurred_at) FROM control_plane.assistant_events ae WHERE ae.trip_id = t.id)) AS last_activity
    FROM control_plane.trips t
   WHERE ${NOT_RETIRED_SQL}`;

export const OWNER_LIST_DEFAULT_LIMIT = 100;
export const OWNER_LIST_MAX_LIMIT = 500;

export function pageOf(query: Record<string, unknown>): { limit: number; offset: number } {
  const num = (value: unknown, fallback: number, max: number): number => {
    const parsed = typeof value === "string" && /^[0-9]{1,9}$/.test(value) ? Number(value) : fallback;
    return Math.min(parsed, max);
  };
  return { limit: Math.max(1, num(query.limit, OWNER_LIST_DEFAULT_LIMIT, OWNER_LIST_MAX_LIMIT)), offset: num(query.offset, 0, 1_000_000_000) };
}

const iso = (value: Date | null): string | null => (value ? value.toISOString() : null);

export interface OwnerAccountRow {
  id: string;
  displayName: string;
  createdAt: string;
  tripCount: number;
  activeTripCount: number;
  lastActivityAt: string | null;
}

export async function listAccounts(
  db: pg.Pool, page: { limit: number; offset: number }, onlyUserId: string | null = null,
): Promise<{ accounts: OwnerAccountRow[]; limit: number; offset: number }> {
  const result = await db.query<{ id: string; display_name: string; created_at: Date; trip_count: number; active_trip_count: number; last_activity: Date | null }>(
    `WITH facts AS (${TRIP_FACTS_SQL})
     SELECT u.id, COALESCE(u.given_name, '(no name)') AS display_name, u.created_at,
            count(f.id)::int AS trip_count,
            count(f.id) FILTER (WHERE f.is_active)::int AS active_trip_count,
            GREATEST(max(f.last_activity), (SELECT max(s.last_seen_at) FROM control_plane.web_sessions s WHERE s.user_id = u.id)) AS last_activity
       FROM control_plane.users u
       LEFT JOIN control_plane.trip_memberships m ON m.user_id = u.id AND m.status = 'active'
       LEFT JOIN facts f ON f.id = m.trip_id
      WHERE u.status <> 'deleted' AND ($3::text IS NULL OR u.id = $3)
      GROUP BY u.id
      ORDER BY last_activity DESC NULLS LAST, u.created_at DESC, u.id
      LIMIT $1 OFFSET $2`,
    [page.limit, page.offset, onlyUserId],
  );
  return {
    accounts: result.rows.map((r) => ({
      id: r.id, displayName: r.display_name, createdAt: r.created_at.toISOString(),
      tripCount: r.trip_count, activeTripCount: r.active_trip_count, lastActivityAt: iso(r.last_activity),
    })),
    ...page,
  };
}

export interface OwnerAccountTrip { id: string; slug: string; state: string; active: boolean; role: string; lastActivityAt: string | null }

export async function getAccount(db: pg.Pool, userId: string): Promise<(OwnerAccountRow & { trips: OwnerAccountTrip[] }) | null> {
  if (!/^user_[A-Za-z0-9]{8,64}$/.test(userId)) return null;
  const [summary] = (await listAccounts(db, { limit: 1, offset: 0 }, userId)).accounts;
  if (!summary) return null;
  const trips = await db.query<{ id: string; slug: string; lifecycle_state: string; is_active: boolean; role: string; last_activity: Date | null }>(
    `WITH facts AS (${TRIP_FACTS_SQL})
     SELECT f.id, f.slug, f.lifecycle_state, f.is_active, m.role, f.last_activity
       FROM control_plane.trip_memberships m JOIN facts f ON f.id = m.trip_id
      WHERE m.user_id = $1 AND m.status = 'active'
      ORDER BY f.last_activity DESC NULLS LAST, f.created_at DESC, f.id`,
    [userId],
  );
  return {
    ...summary,
    trips: trips.rows.map((r) => ({ id: r.id, slug: r.slug, state: r.lifecycle_state, active: r.is_active, role: r.role, lastActivityAt: iso(r.last_activity) })),
  };
}

export type OwnerChannel = "telegram" | "whatsapp" | "web";

export interface OwnerTripRow {
  id: string;
  slug: string;
  state: string;
  active: boolean;
  owner: { id: string; displayName: string } | null;
  memberCount: number;
  lastActivityAt: string | null;
  channels: OwnerChannel[];
}

export async function listTrips(db: pg.Pool, page: { limit: number; offset: number }): Promise<{ trips: OwnerTripRow[]; limit: number; offset: number }> {
  const result = await db.query<{
    id: string; slug: string; lifecycle_state: string; is_active: boolean; last_activity: Date | null;
    owner_id: string | null; owner_name: string | null; member_count: number; channels: OwnerChannel[];
  }>(
    `WITH facts AS (${TRIP_FACTS_SQL})
     SELECT f.id, f.slug, f.lifecycle_state, f.is_active, f.last_activity,
            o.id AS owner_id, o.display_name AS owner_name,
            (SELECT count(*)::int FROM control_plane.trip_memberships mm WHERE mm.trip_id = f.id AND mm.status = 'active') AS member_count,
            ARRAY(SELECT DISTINCT b.platform FROM control_plane.telegram_chat_bindings b WHERE b.trip_id = f.id AND b.closed_at IS NULL ORDER BY 1) AS channels
       FROM facts f
       LEFT JOIN LATERAL (
         SELECT u.id, COALESCE(u.given_name, '(no name)') AS display_name FROM control_plane.trip_memberships om JOIN control_plane.users u ON u.id = om.user_id
          WHERE om.trip_id = f.id AND om.role = 'owner' AND om.status = 'active' ORDER BY om.created_at, om.id LIMIT 1
       ) o ON true
      ORDER BY f.last_activity DESC NULLS LAST, f.created_at DESC, f.id
      LIMIT $1 OFFSET $2`,
    [page.limit, page.offset],
  );
  return {
    trips: result.rows.map((r) => ({
      id: r.id, slug: r.slug, state: r.lifecycle_state, active: r.is_active,
      owner: r.owner_id ? { id: r.owner_id, displayName: r.owner_name ?? "" } : null,
      memberCount: r.member_count, lastActivityAt: iso(r.last_activity), channels: r.channels,
    })),
    ...page,
  };
}
