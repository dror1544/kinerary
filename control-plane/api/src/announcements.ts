/**
 * Announcements to active users (docs/specs/sprint-10/x-owner-dashboard.md, slice S6): the store, the audience, the consent record and
 * the unsubscribe link. The queue's worker is announcement-worker.ts; the owner's routes are announcement-routes.ts.
 *
 * THE RULES THIS FILE HOLDS (announcements-db.test.ts pins each; Dror's decisions of 2026-12-04):
 *   1. WHO, PER PATH. Eligibility belongs to a (person, trip) path, never to the person (`reachPerson`, `consentAllows`): on the ORGANIZER
 *      path (a trip past draft they own or organize) they are in by default and may opt out; on the MEMBER path (any other membership) they
 *      are addressed ONLY after their own yes, whatever they are elsewhere. An opt-out under any account of the same person (same email
 *      identity, same Telegram) covers all of them. Nothing in the
 *      data model marks a child, so "members opt in" is the whole of the children rule: a member is a person with an account who agreed.
 *   2. HOW. Email and a Telegram direct message, and, only when the announcement ticks it, a post into a trip's Telegram group. There is no
 *      WhatsApp channel word anywhere: the channel lists below are closed, and a database CHECK repeats them.
 *   3. WHEN. A member of a trip that is RUNNING gets nothing until it ends, and its group gets no post; an organizer still does. A trip is
 *      running when its known dates cover today (a day either side), whatever its lifecycle, OR when it is built and its dates are unknown
 *      (fail safe: we cannot tell, so we do not send). One function (`phaseOf`) decides it for the preview, the snapshot and the worker.
 *   4. THE COUNT IS THE SEND. The preview and the send call the same `planAnnouncement`; the send writes one queued row per planned
 *      recipient and channel, and the worker's rows are exactly those.
 *   5. NOTHING IDENTIFYING IS KEPT. A delivery row holds ids and a closed result word. The address and the chat are looked up again at
 *      the moment of sending and are never stored or logged.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type pg from "pg";
import { digestTelegramId } from "./identity.js";
import { resolveTripAudience } from "./trip-audience.js";
import { NOT_RETIRED_SQL } from "./trip-retirement.js";

export const ANNOUNCEMENT_AUDIENCE_KINDS = ["organizers", "members", "trip"] as const;
export type AudienceKind = (typeof ANNOUNCEMENT_AUDIENCE_KINDS)[number];
export const TRIP_PHASES = ["active", "upcoming", "past"] as const;
export type TripPhase = (typeof TRIP_PHASES)[number];
/** The ONLY channels a person can be reached on. Never WhatsApp. */
export const PERSON_CHANNELS = ["email", "telegram_dm"] as const;
export type PersonChannel = (typeof PERSON_CHANNELS)[number];
export type DeliveryChannel = PersonChannel | "telegram_group";
export type DeliveryResult =
  | "queued" | "sending" | "sent" | "failed" | "opted_out" | "no_address" | "no_chat" | "trip_running" | "not_configured" | "expired" | "skipped";
export const DELIVERY_RESULTS: readonly DeliveryResult[] = [
  "queued", "sending", "sent", "failed", "opted_out", "no_address", "no_chat", "trip_running", "not_configured", "expired", "skipped",
];

export const SUBJECT_MAX = 200;
export const TEXT_MAX = 3000;

const BUILT_STATES = new Set(["ready_private", "activation_approved", "active"]);
const FINISHED_STATES = new Set(["completed", "sealed"]);
const DAY_MS = 86_400_000;
/** A trip with a site: built, or finished. A trip still being planned has none, so no local time can be read for it. */
const hasSite = (lifecycle: string): boolean => BUILT_STATES.has(lifecycle) || FINISHED_STATES.has(lifecycle);

export const annId = () => `ann_${randomBytes(16).toString("hex")}`;
const deliveryId = () => `andl_${randomBytes(16).toString("hex")}`;
export const ANNOUNCEMENT_ID = /^ann_[a-f0-9]{32}$/;

// ── Which trips are running ────────────────────────────────────────────────────

export interface TripFacts { lifecycle: string; startDate: string | null; endDate: string | null }

/**
 * `past`: finished (`completed`, `sealed`), or built and more than a day after its end date. `upcoming`: not built yet, or built and
 * more than a day before its start. `active`: everything else, which includes a built trip whose dates are unknown. A day of margin each
 * way, because a trip's local date is not ours and the zone is not always known here.
 * "Running" for the rules above is exactly `active`.
 */
export function phaseOf(trip: TripFacts, now: Date): TripPhase {
  const start = trip.startDate ? Date.parse(`${trip.startDate}T00:00:00Z`) : NaN;
  const end = trip.endDate ? Date.parse(`${trip.endDate}T00:00:00Z`) : NaN;
  // KNOWN DATES DECIDE, whatever the lifecycle says: a trip whose dates cover today (a day either side) is running, even one marked
  // finished early or not yet built, because the family is travelling and this is no time for product news.
  if (!Number.isNaN(start) && !Number.isNaN(end)) {
    const today = Math.floor(now.getTime() / DAY_MS) * DAY_MS;
    if (today < start - DAY_MS) return "upcoming";
    if (today > end + DAY_MS) return "past";
    return "active";
  }
  // Without dates the lifecycle is all there is: finished is past, still being planned is upcoming, and a BUILT trip fails safe to running.
  if (FINISHED_STATES.has(trip.lifecycle)) return "past";
  if (!BUILT_STATES.has(trip.lifecycle)) return "upcoming";
  return "active";
}

/** The trip's local hour is in 09:00-20:00 (the scheduled-message convention). A zone that is not an IANA zone is "unknown": no. */
export function inDaytime(now: Date, zone: string | null): boolean {
  if (!zone) return false;
  try {
    const hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", hourCycle: "h23" }).format(now));
    return Number.isInteger(hour) && hour >= 9 && hour < 20;
  } catch {
    return false;
  }
}

// ── The announcement itself ────────────────────────────────────────────────────

export interface AnnouncementFields {
  subjectEn: string; subjectHe: string; textEn: string; textHe: string;
  audience: { kind: AudienceKind; state: TripPhase | null; tripId: string | null };
  channels: PersonChannel[];
  groupPost: boolean;
}

export interface AnnouncementRecord extends AnnouncementFields {
  id: string;
  state: "draft" | "sending" | "sent";
  createdAt: string;
  updatedAt: string;
  sentAt: string | null;
  completedAt: string | null;
}

/** Controls other than newline and tab are refused in text (a NUL is refused by Postgres as a raw 500); all of them in a subject. */
const SUBJECT_REFUSED = /[\u0000-\u001f\u007f]/;
const TEXT_REFUSED = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

/** Validates the writable part of a draft. `base` is what a PATCH keeps; a missing key keeps it. Closed errors, never an echo of the value. */
export function parseDraft(body: unknown, base: AnnouncementFields): ParseResult<AnnouncementFields> {
  const input = (body && typeof body === "object" && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
  const next: AnnouncementFields = { ...base, audience: { ...base.audience }, channels: [...base.channels] };
  const known = new Set(["subjectEn", "subjectHe", "textEn", "textHe", "audience", "channels", "groupPost"]);
  for (const key of Object.keys(input)) if (!known.has(key)) return { ok: false, error: "UNKNOWN_FIELD" };
  const str = (key: "subjectEn" | "subjectHe" | "textEn" | "textHe", max: number, refused: RegExp, error: string): string | null => {
    if (input[key] === undefined) return null;
    const value = input[key];
    if (typeof value !== "string" || value.length > max || refused.test(value)) return error;
    next[key] = value.trim();
    return null;
  };
  const failure = str("subjectEn", SUBJECT_MAX, SUBJECT_REFUSED, "INVALID_SUBJECT") ?? str("subjectHe", SUBJECT_MAX, SUBJECT_REFUSED, "INVALID_SUBJECT")
    ?? str("textEn", TEXT_MAX, TEXT_REFUSED, "INVALID_TEXT") ?? str("textHe", TEXT_MAX, TEXT_REFUSED, "INVALID_TEXT");
  if (failure) return { ok: false, error: failure };
  if (input.audience !== undefined) {
    const a = input.audience as Record<string, unknown> | null;
    if (!a || typeof a !== "object" || Array.isArray(a)) return { ok: false, error: "INVALID_AUDIENCE" };
    const kind = a.kind;
    if (typeof kind !== "string" || !(ANNOUNCEMENT_AUDIENCE_KINDS as readonly string[]).includes(kind)) return { ok: false, error: "INVALID_AUDIENCE" };
    const state = a.state ?? null;
    if (state !== null && (typeof state !== "string" || !(TRIP_PHASES as readonly string[]).includes(state))) return { ok: false, error: "INVALID_AUDIENCE" };
    const tripId = a.tripId ?? null;
    if (tripId !== null && (typeof tripId !== "string" || !/^trip_[A-Za-z0-9]{8,64}$/.test(tripId))) return { ok: false, error: "INVALID_AUDIENCE" };
    if ((kind === "trip") !== (tripId !== null)) return { ok: false, error: "INVALID_AUDIENCE" };
    if (kind === "trip" && state !== null) return { ok: false, error: "INVALID_AUDIENCE" };
    next.audience = { kind: kind as AudienceKind, state: state as TripPhase | null, tripId };
  }
  if (input.channels !== undefined) {
    const c = input.channels;
    if (!Array.isArray(c) || c.length > PERSON_CHANNELS.length || !c.every((x) => typeof x === "string" && (PERSON_CHANNELS as readonly string[]).includes(x))
      || new Set(c).size !== c.length) return { ok: false, error: "INVALID_CHANNELS" };
    next.channels = c as PersonChannel[];
  }
  if (input.groupPost !== undefined) {
    if (typeof input.groupPost !== "boolean") return { ok: false, error: "INVALID_GROUP_POST" };
    next.groupPost = input.groupPost;
  }
  return { ok: true, value: next };
}

export const EMPTY_FIELDS: AnnouncementFields = {
  subjectEn: "", subjectHe: "", textEn: "", textHe: "",
  audience: { kind: "organizers", state: null, tripId: null }, channels: [], groupPost: false,
};

/** Whether the draft can be sent: some text in some language, and somewhere to send it. Closed words. */
export function readiness(fields: AnnouncementFields): "TEXT_REQUIRED" | "CHANNEL_REQUIRED" | null {
  if (!fields.textEn.trim() && !fields.textHe.trim()) return "TEXT_REQUIRED";
  if (fields.channels.length === 0 && !fields.groupPost) return "CHANNEL_REQUIRED";
  return null;
}

interface AnnouncementRow {
  id: string; subject_en: string; subject_he: string; text_en: string; text_he: string;
  audience_kind: AudienceKind; audience_state: TripPhase | null; audience_trip_id: string | null;
  channels: PersonChannel[]; group_post: boolean; state: "draft" | "sending" | "sent";
  created_at: Date; updated_at: Date; sent_at: Date | null; completed_at: Date | null;
}
const COLUMNS = `id, subject_en, subject_he, text_en, text_he, audience_kind, audience_state, audience_trip_id, channels, group_post, state, created_at, updated_at, sent_at, completed_at`;
const iso = (d: Date | null) => (d ? d.toISOString() : null);
function recordOf(r: AnnouncementRow): AnnouncementRecord {
  return {
    id: r.id, subjectEn: r.subject_en, subjectHe: r.subject_he, textEn: r.text_en, textHe: r.text_he,
    audience: { kind: r.audience_kind, state: r.audience_state, tripId: r.audience_trip_id },
    channels: r.channels, groupPost: r.group_post, state: r.state,
    createdAt: r.created_at.toISOString(), updatedAt: r.updated_at.toISOString(), sentAt: iso(r.sent_at), completedAt: iso(r.completed_at),
  };
}

export async function tripExists(db: pg.Pool, tripId: string): Promise<boolean> {
  const r = await db.query(`SELECT 1 FROM control_plane.trips t WHERE t.id = $1 AND ${NOT_RETIRED_SQL}`, [tripId]);
  return r.rowCount === 1;
}

export async function createDraft(db: pg.Pool, ownerId: string, fields: AnnouncementFields): Promise<AnnouncementRecord> {
  const r = await db.query<AnnouncementRow>(
    `INSERT INTO control_plane.announcements (id, owner_id, subject_en, subject_he, text_en, text_he, audience_kind, audience_state, audience_trip_id, channels, group_post)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::text[], $11) RETURNING ${COLUMNS}`,
    [annId(), ownerId, fields.subjectEn, fields.subjectHe, fields.textEn, fields.textHe, fields.audience.kind, fields.audience.state, fields.audience.tripId, fields.channels, fields.groupPost],
  );
  return recordOf(r.rows[0]!);
}

export async function getAnnouncement(db: pg.Pool, id: string): Promise<AnnouncementRecord | null> {
  if (!ANNOUNCEMENT_ID.test(id)) return null;
  const r = await db.query<AnnouncementRow>(`SELECT ${COLUMNS} FROM control_plane.announcements WHERE id = $1`, [id]);
  return r.rows[0] ? recordOf(r.rows[0]) : null;
}

/** Only a draft changes: the UPDATE says so itself, so a send racing an edit cannot be edited after it. Null: not a draft any more. */
export async function updateDraft(db: pg.Pool, id: string, fields: AnnouncementFields): Promise<AnnouncementRecord | null> {
  const r = await db.query<AnnouncementRow>(
    `UPDATE control_plane.announcements
        SET subject_en = $2, subject_he = $3, text_en = $4, text_he = $5, audience_kind = $6, audience_state = $7, audience_trip_id = $8,
            channels = $9::text[], group_post = $10, updated_at = now()
      WHERE id = $1 AND state = 'draft' RETURNING ${COLUMNS}`,
    [id, fields.subjectEn, fields.subjectHe, fields.textEn, fields.textHe, fields.audience.kind, fields.audience.state, fields.audience.tripId, fields.channels, fields.groupPost],
  );
  return r.rows[0] ? recordOf(r.rows[0]) : null;
}

export type DeliveryCounts = Record<DeliveryChannel, Partial<Record<DeliveryResult, number>>>;

export async function deliveryCounts(db: pg.Pool, ids: string[]): Promise<Map<string, DeliveryCounts>> {
  const out = new Map<string, DeliveryCounts>();
  if (ids.length === 0) return out;
  const r = await db.query<{ announcement_id: string; channel: DeliveryChannel; result: DeliveryResult; n: number }>(
    `SELECT announcement_id, channel, result, count(*)::int AS n FROM control_plane.announcement_deliveries
      WHERE announcement_id = ANY($1) GROUP BY announcement_id, channel, result`, [ids],
  );
  for (const row of r.rows) {
    const entry = out.get(row.announcement_id) ?? { email: {}, telegram_dm: {}, telegram_group: {} };
    entry[row.channel][row.result] = row.n;
    out.set(row.announcement_id, entry);
  }
  return out;
}

export async function listAnnouncements(db: pg.Pool, page: { limit: number; offset: number }): Promise<{ announcements: Array<AnnouncementRecord & { deliveries: DeliveryCounts }> }> {
  const r = await db.query<AnnouncementRow>(`SELECT ${COLUMNS} FROM control_plane.announcements ORDER BY created_at DESC, id LIMIT $1 OFFSET $2`, [page.limit, page.offset]);
  const counts = await deliveryCounts(db, r.rows.map((x) => x.id));
  return { announcements: r.rows.map((row) => ({ ...recordOf(row), deliveries: counts.get(row.id) ?? { email: {}, telegram_dm: {}, telegram_group: {} } })) };
}

// ── Consent ────────────────────────────────────────────────────────────────────

export type ConsentSource = "unsubscribe_link" | "stop_reply" | "news_command" | "owner";

/** `chatId` is kept only for a Telegram "in" (the private chat the person said yes from); every other choice clears it. */
export async function setConsent(
  db: pg.Pool | pg.PoolClient, userId: string, channel: PersonChannel, status: "in" | "out", source: ConsentSource, chatId: string | null = null,
): Promise<void> {
  const keep = status === "in" && channel === "telegram_dm" && chatId !== null && /^[0-9]{1,20}$/.test(chatId) ? chatId : null;
  await db.query(
    `INSERT INTO control_plane.product_news_consent (user_id, channel, status, source, telegram_chat_id) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (user_id, channel) DO UPDATE SET status = EXCLUDED.status, source = EXCLUDED.source, telegram_chat_id = EXCLUDED.telegram_chat_id, updated_at = now()`,
    [userId, channel, status, source, keep],
  );
}

/** What the owner may see: how many explicit choices exist per channel. Never who. */
export async function consentCounts(db: pg.Pool): Promise<Record<PersonChannel, { in: number; out: number }>> {
  const r = await db.query<{ channel: PersonChannel; status: "in" | "out"; n: number }>(
    "SELECT channel, status, count(*)::int AS n FROM control_plane.product_news_consent GROUP BY channel, status",
  );
  const out: Record<PersonChannel, { in: number; out: number }> = { email: { in: 0, out: 0 }, telegram_dm: { in: 0, out: 0 } };
  for (const row of r.rows) out[row.channel][row.status] = row.n;
  return out;
}

export async function userExists(db: pg.Pool, userId: string): Promise<boolean> {
  if (!/^user_[A-Za-z0-9]{8,64}$/.test(userId)) return false;
  return (await db.query("SELECT 1 FROM control_plane.users WHERE id = $1 AND status <> 'deleted'", [userId])).rowCount === 1;
}

// ── The audience ───────────────────────────────────────────────────────────────

export interface Recipient { userId: string; tripId: string }

export interface AnnouncementEnv {
  /** Where an email address comes from. The control plane keeps none (digests only), so this is the seam; absent means nobody has one. */
  addressFor?: (userId: string) => Promise<string | null>;
  emailAvailable: boolean;
  telegramAvailable: boolean;
  now: Date;
}

export interface ChannelPlan { recipients: Recipient[]; excluded: { optedOut: number; noAddress?: number; noChat?: number }; available: boolean }
export interface AnnouncementPlan {
  /** People the audience names (after the running-trip and no-site rules). */
  candidates: number;
  /** Members left out because they are on a trip that is running. */
  excludedTripRunning: number;
  /** People whose only chosen trips have no site yet (still being planned): no trip time can be read for them, so nothing could ever be sent. */
  excludedNoSite: number;
  email: ChannelPlan | null;
  telegramDm: ChannelPlan | null;
  group: { trips: string[]; excluded: { tripRunning: number; optedOut: number; noGroup: number } } | null;
}

export interface MembershipRow {
  user_id: string; trip_id: string; role: string; dashboard_access: boolean;
  lifecycle_state: string; start_date: string | null; end_date: string | null; updated_at: Date;
}

/**
 * An ORGANIZER, for announcements, is an active owner or organizer of a trip with dashboard access that is PAST DRAFT. Every signed-up
 * account owns a `draft` trip from the moment it exists (signup.ts), so a draft proves nothing: counting it made a plain member of
 * somebody else's trip an "organizer", in by default. The same definition is `ORGANIZER_MEMBERSHIP_SQL` for the address store.
 */
export const isOrganizerMembership = (r: Pick<MembershipRow, "role" | "dashboard_access" | "lifecycle_state">): boolean =>
  (r.role === "owner" || r.role === "organizer") && r.dashboard_access && r.lifecycle_state !== "draft";
export const ORGANIZER_MEMBERSHIP_SQL = `m.status = 'active' AND m.role IN ('owner', 'organizer') AND m.dashboard_access AND t.lifecycle_state <> 'draft' AND ${NOT_RETIRED_SQL}`;

const MEMBERSHIP_COLUMNS = `m.user_id, m.trip_id, m.role, m.dashboard_access, t.lifecycle_state, t.start_date::text AS start_date, t.end_date::text AS end_date, t.updated_at`;

/** Active memberships of non-retired trips, for active accounts, for the given people (all of them when `userIds` is null). */
export async function loadMemberships(db: pg.Pool, userIds: string[] | null): Promise<Map<string, MembershipRow[]>> {
  const r = await db.query<MembershipRow>(
    `SELECT ${MEMBERSHIP_COLUMNS}
       FROM control_plane.trip_memberships m
       JOIN control_plane.trips t ON t.id = m.trip_id
       JOIN control_plane.users u ON u.id = m.user_id AND u.status = 'active'
      WHERE m.status = 'active' AND ${NOT_RETIRED_SQL} AND ($1::text[] IS NULL OR m.user_id = ANY($1))`, [userIds],
  );
  const byUser = new Map<string, MembershipRow[]>();
  for (const row of r.rows) byUser.set(row.user_id, [...(byUser.get(row.user_id) ?? []), row]);
  return byUser;
}

export type ReachPath = "organizer" | "member";
export type Reach =
  | { ok: true; path: ReachPath; tripId: string; chosenTrips: string[] }
  | { ok: false; why: "no_path" | "trip_running" | "no_site"; chosenTrips: string[] };

/**
 * THE ONE FUNCTION that says whether and THROUGH WHICH TRIP a person is reached, for the preview, the snapshot and the worker alike
 * (a person's eligibility is a property of a (person, trip) PATH, never of the person):
 *   - ORGANIZER PATH: audience `organizers`, or the audience's trip where the person is an organizer (isOrganizerMembership). The organizer
 *     default (in unless they said out) and the running-trip exemption belong to this path alone.
 *   - MEMBER PATH: audience `members`, or the audience's trip where the person is anything else. It needs the person's OWN yes, whatever
 *     they are elsewhere, and a person who is a member of a running trip is not reached on it, through that trip or any other.
 * `restrictTripId` pins the path to one trip (the worker re-judges the trip a row was queued through); `now` decides running.
 * `allRows` is everything the person belongs to, `rows` is the same unless a caller narrows it.
 */
export function reachPerson(audience: AnnouncementFields["audience"], allRows: MembershipRow[], now: Date, restrictTripId: string | null = null): Reach {
  const phase = (r: MembershipRow) => phaseOf({ lifecycle: r.lifecycle_state, startDate: r.start_date, endDate: r.end_date }, now);
  const { kind, state, tripId } = audience;
  const chosen = allRows.filter((r) => {
    if (restrictTripId !== null && r.trip_id !== restrictTripId) return false;
    if (kind === "trip") return r.trip_id === tripId;
    const organizerRow = isOrganizerMembership(r);
    // A worker re-judging a queued row does not re-apply the phase filter: the audience was fixed at the click, and a trip that has since
    // started is caught by the running rule below.
    const phaseOk = restrictTripId !== null || state === null || phase(r) === state;
    return (kind === "organizers" ? organizerRow : !organizerRow) && phaseOk;
  });
  const chosenTrips = chosen.map((r) => r.trip_id);
  if (chosen.length === 0) return { ok: false, why: "no_path", chosenTrips };
  const path: ReachPath = kind === "organizers" ? "organizer" : kind === "members" ? "member" : (isOrganizerMembership(chosen[0]!) ? "organizer" : "member");
  if (path === "member" && allRows.some((r) => !isOrganizerMembership(r) && phase(r) === "active")) return { ok: false, why: "trip_running", chosenTrips };
  // The trip a person is reached THROUGH decides their local daytime, and only a trip with a site has a time we can read: a built (or
  // finished) trip is preferred over one still being planned, then an organizer's own over a membership, then the most recent.
  const best = [...chosen].sort((a, b) => Number(hasSite(b.lifecycle_state)) - Number(hasSite(a.lifecycle_state))
    || Number(isOrganizerMembership(b)) - Number(isOrganizerMembership(a)) || b.updated_at.getTime() - a.updated_at.getTime())[0]!;
  if (restrictTripId === null && !hasSite(best.lifecycle_state)) return { ok: false, why: "no_site", chosenTrips };
  return { ok: true, path, tripId: best.trip_id, chosenTrips };
}

/** What the person (and every account that is the same person) has said for one channel. */
export interface ConsentFacts { explicit: "in" | "out" | null; siblingOut: boolean }

/** The one place consent is decided: an opt-out anywhere in the family of accounts wins; the organizer path defaults in, the member path needs a yes. */
export function consentAllows(path: ReachPath, facts: ConsentFacts): boolean {
  if (facts.siblingOut || facts.explicit === "out") return false;
  return path === "organizer" || facts.explicit === "in";
}

/**
 * Consent for each person and channel, with "the same person" taken across accounts: users who share an EMAIL identity (the same address
 * digest, in a password identity or a stored organizer address) are one person for email, and users who share a TELEGRAM identity are one
 * for Telegram. An opt-out under any of them is an opt-out for all (the unsubscribe link and the owner's switch name one user id, but the
 * address and the chat they reach are shared). Read at each use, so a sibling made later is covered too.
 */
export async function loadConsentFacts(db: pg.Pool, userIds: string[]): Promise<Map<string, Record<PersonChannel, ConsentFacts>>> {
  const out = new Map<string, Record<PersonChannel, ConsentFacts>>();
  if (userIds.length === 0) return out;
  const siblings = await db.query<{ me: string; sibling: string; kind: string }>(
    `WITH keys AS (
       SELECT user_id, 'telegram_dm' AS kind, telegram_subject_digest AS k FROM control_plane.telegram_organizer_links
       UNION SELECT user_id, 'telegram_dm', telegram_subject_digest FROM control_plane.telegram_member_links WHERE revoked_at IS NULL
       UNION SELECT user_id, 'telegram_dm', telegram_subject_digest FROM control_plane.trip_secondary_organizers WHERE revoked_at IS NULL
       UNION SELECT user_id, 'email', provider_subject_digest FROM control_plane.user_identities WHERE provider = 'password'
       UNION SELECT user_id, 'email', email_digest FROM control_plane.organizer_addresses)
     SELECT a.user_id AS me, b.user_id AS sibling, a.kind FROM keys a JOIN keys b ON b.kind = a.kind AND b.k = a.k AND b.user_id <> a.user_id
      WHERE a.user_id = ANY($1)`, [userIds]);
  const family = (u: string, kind: string) => [u, ...siblings.rows.filter((s) => s.me === u && s.kind === kind).map((s) => s.sibling)];
  const everyone = [...new Set([...userIds, ...siblings.rows.map((s) => s.sibling)])];
  const rows = (await db.query<{ user_id: string; channel: PersonChannel; status: "in" | "out" }>(
    "SELECT user_id, channel, status FROM control_plane.product_news_consent WHERE user_id = ANY($1)", [everyone])).rows;
  const said = new Map(rows.map((r) => [`${r.user_id}:${r.channel}`, r.status]));
  for (const u of userIds) {
    const per = {} as Record<PersonChannel, ConsentFacts>;
    for (const channel of PERSON_CHANNELS) {
      per[channel] = { explicit: said.get(`${u}:${channel}`) ?? null, siblingOut: family(u, channel).some((x) => x !== u && said.get(`${x}:${channel}`) === "out") };
    }
    out.set(u, per);
  }
  return out;
}

/** A trip's group is posted to by the one bot, so the DM consent of the trip's owner decides whether the family's group is written to. */
export async function planAnnouncement(db: pg.Pool, fields: AnnouncementFields, env: AnnouncementEnv): Promise<AnnouncementPlan> {
  const byUser = await loadMemberships(db, null);
  const phase = (r: MembershipRow) => phaseOf({ lifecycle: r.lifecycle_state, startDate: r.start_date, endDate: r.end_date }, env.now);

  const chosenTrips = new Set<string>();
  const candidates: Array<{ recipient: Recipient; path: ReachPath }> = [];
  let excludedTripRunning = 0;
  let excludedNoSite = 0;
  for (const [userId, rows] of byUser) {
    const reach = reachPerson(fields.audience, rows, env.now);
    for (const t of reach.chosenTrips) chosenTrips.add(t);
    if (!reach.ok) {
      if (reach.why === "trip_running") excludedTripRunning++;
      else if (reach.why === "no_site") excludedNoSite++;
      continue;
    }
    candidates.push({ recipient: { userId, tripId: reach.tripId }, path: reach.path });
  }

  const consentOf = await loadConsentFacts(db, candidates.map((c) => c.recipient.userId));
  const consents = (c: { recipient: Recipient; path: ReachPath }, channel: PersonChannel) => consentAllows(c.path, consentOf.get(c.recipient.userId)![channel]);

  const plan: AnnouncementPlan = { candidates: candidates.length, excludedTripRunning, excludedNoSite, email: null, telegramDm: null, group: null };

  if (fields.channels.includes("email")) {
    const channel: ChannelPlan = { recipients: [], excluded: { optedOut: 0, noAddress: 0 }, available: env.emailAvailable };
    if (env.emailAvailable) {
      // One person can hold several accounts (one physical organizer owned ten user ids, migration 0052): one mail per ADDRESS, in memory only.
      const mailed = new Set<string>();
      for (const c of candidates) {
        if (!consents(c, "email")) { channel.excluded.optedOut++; continue; }
        const address = env.addressFor ? await env.addressFor(c.recipient.userId) : null;
        if (!address) { channel.excluded.noAddress!++; continue; }
        const key = address.trim().toLowerCase();
        if (mailed.has(key)) continue;
        mailed.add(key);
        channel.recipients.push(c.recipient);
      }
    }
    plan.email = channel;
  }
  if (fields.channels.includes("telegram_dm")) {
    const channel: ChannelPlan = { recipients: [], excluded: { optedOut: 0, noChat: 0 }, available: env.telegramAvailable };
    if (env.telegramAvailable) {
      const eligible = candidates.filter((c) => consents(c, "telegram_dm"));
      channel.excluded.optedOut = candidates.length - eligible.length;
      const chats = await resolveDmChats(db, eligible.map((c) => c.recipient.userId));
      // One person can hold several accounts that share one Telegram (migration 0052): one message per CHAT, whichever account is met first.
      const messaged = new Set<string>();
      for (const c of eligible) {
        const chat = chats.get(c.recipient.userId);
        if (!chat) { channel.excluded.noChat!++; continue; }
        if (messaged.has(chat)) continue;
        messaged.add(chat);
        channel.recipients.push(c.recipient);
      }
    }
    plan.telegramDm = channel;
  }
  if (fields.groupPost) {
    const group = { trips: [] as string[], excluded: { tripRunning: 0, optedOut: 0, noGroup: 0 } };
    if (env.telegramAvailable) {
      const tripFacts = new Map<string, MembershipRow>();
      for (const rows of byUser.values()) for (const r of rows) tripFacts.set(r.trip_id, r);
      for (const t of [...chosenTrips].sort()) {
        const facts = tripFacts.get(t);
        if (!facts || phase(facts) === "active") { group.excluded.tripRunning++; continue; }
        if (!(await ownerAllowsGroupPost(db, t))) { group.excluded.optedOut++; continue; }
        if ((await resolveTripAudience(db, t, "trip_group")).length === 0) { group.excluded.noGroup++; continue; }
        group.trips.push(t);
      }
    }
    plan.group = group;
  }
  return plan;
}

/** The trip's owner has not turned Telegram product news off. No owner on record: no post (fail safe). */
export async function ownerAllowsGroupPost(db: pg.Pool, tripId: string): Promise<boolean> {
  const r = await db.query<{ user_id: string }>(
    `SELECT m.user_id FROM control_plane.trip_memberships m JOIN control_plane.users u ON u.id = m.user_id AND u.status = 'active'
      WHERE m.trip_id = $1 AND m.role = 'owner' AND m.status = 'active' ORDER BY m.created_at LIMIT 1`, [tripId]);
  const owner = r.rows[0]?.user_id;
  if (!owner) return false;
  const facts = (await loadConsentFacts(db, [owner])).get(owner)!.telegram_dm;
  return facts.explicit !== "out" && !facts.siblingOut;
}

/**
 * Which private Telegram chat with the bot belongs to each user. The control plane keeps a Telegram id only as a digest, linked to the
 * user; the raw id exists in `telegram_chat_bindings.chat_id` of a PRIVATE chat (where a chat id is the person's own id), so the two are
 * matched by the same digest. Open Telegram bindings only (never a WhatsApp or web-room row), the newest first. The result is used and dropped.
 */
export async function resolveDmChats(db: pg.Pool, userIds: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (userIds.length === 0) return out;
  const r = await db.query<{ user_id: string; chat_id: string }>(
    `WITH links AS (
       SELECT user_id, telegram_subject_digest AS digest FROM control_plane.telegram_organizer_links
       UNION SELECT user_id, telegram_subject_digest FROM control_plane.telegram_member_links WHERE revoked_at IS NULL
       UNION SELECT user_id, telegram_subject_digest FROM control_plane.trip_secondary_organizers WHERE revoked_at IS NULL)
     SELECT DISTINCT ON (l.user_id) l.user_id, b.chat_id
       FROM links l
       JOIN control_plane.telegram_chat_bindings b
         ON b.platform = 'telegram' AND b.closed_at IS NULL AND b.chat_id ~ '^[0-9]{1,20}$'
        AND 'sha256:' || encode(sha256(convert_to(b.chat_id, 'UTF8')), 'hex') = l.digest
      WHERE l.user_id = ANY($1)
      ORDER BY l.user_id, b.created_at DESC, b.id`, [userIds]);
  for (const row of r.rows) out.set(row.user_id, row.chat_id);
  // Whoever has no bound chat but said `/news on` in their own private chat is reached there.
  const said = await db.query<{ user_id: string; telegram_chat_id: string }>(
    `SELECT user_id, telegram_chat_id FROM control_plane.product_news_consent
      WHERE channel = 'telegram_dm' AND status = 'in' AND telegram_chat_id IS NOT NULL AND user_id = ANY($1)`, [userIds]);
  for (const row of said.rows) if (!out.has(row.user_id)) out.set(row.user_id, row.telegram_chat_id);
  return out;
}

/** The users a verified Telegram sender is linked to (several, when one person signed up more than once). */
export async function userIdsForTelegramSender(db: pg.Pool, senderId: string): Promise<string[]> {
  const digest = digestTelegramId(senderId);
  const r = await db.query<{ user_id: string }>(
    `SELECT user_id FROM control_plane.telegram_organizer_links WHERE telegram_subject_digest = $1
     UNION SELECT user_id FROM control_plane.telegram_member_links WHERE telegram_subject_digest = $1 AND revoked_at IS NULL
     UNION SELECT user_id FROM control_plane.trip_secondary_organizers WHERE telegram_subject_digest = $1 AND revoked_at IS NULL`, [digest]);
  return r.rows.map((x) => x.user_id);
}

// ── The snapshot: one queued row per planned recipient ─────────────────────────

export type SendResult = { ok: true; counts: { email: number; telegramDm: number; telegramGroup: number } } | { ok: false; error: "NOT_A_DRAFT" };

/**
 * Turns a draft into a send: in ONE transaction the draft becomes `sending` (only if it is still a draft: of two parallel sends exactly
 * one wins) and one `queued` delivery row is written per planned recipient and channel. The counts returned are the plan's.
 */
export async function snapshotSend(db: pg.Pool, id: string, plan: AnnouncementPlan): Promise<SendResult> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const flipped = await client.query("UPDATE control_plane.announcements SET state = 'sending', sent_at = now(), updated_at = now() WHERE id = $1 AND state = 'draft'", [id]);
    if (flipped.rowCount !== 1) { await client.query("ROLLBACK"); return { ok: false, error: "NOT_A_DRAFT" }; }
    const insert = (userId: string | null, tripId: string, channel: DeliveryChannel) => client.query(
      `INSERT INTO control_plane.announcement_deliveries (id, announcement_id, user_id, trip_id, channel) VALUES ($1, $2, $3, $4, $5)`,
      [deliveryId(), id, userId, tripId, channel]);
    for (const r of plan.email?.recipients ?? []) await insert(r.userId, r.tripId, "email");
    for (const r of plan.telegramDm?.recipients ?? []) await insert(r.userId, r.tripId, "telegram_dm");
    for (const t of plan.group?.trips ?? []) await insert(null, t, "telegram_group");
    const total = (plan.email?.recipients.length ?? 0) + (plan.telegramDm?.recipients.length ?? 0) + (plan.group?.trips.length ?? 0);
    if (total === 0) await client.query("UPDATE control_plane.announcements SET state = 'sent', completed_at = now() WHERE id = $1", [id]);
    await client.query("COMMIT");
    return { ok: true, counts: { email: plan.email?.recipients.length ?? 0, telegramDm: plan.telegramDm?.recipients.length ?? 0, telegramGroup: plan.group?.trips.length ?? 0 } };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

// ── The unsubscribe link ───────────────────────────────────────────────────────

/**
 * `v1.<user id>.<mac>`: a keyed hash of the user id and the channel, so a link can turn off ONE person's email product news and nothing
 * else. It carries no expiry on purpose (an old mail's link must still work); rotating the key retires every link at once. No login:
 * possessing the link is the whole credential, and all it can do is stop mail.
 */
export function unsubscribeToken(secret: string, userId: string): string {
  const mac = createHmac("sha256", secret).update(`news-unsubscribe:v1:${userId}:email`).digest("base64url");
  return `v1.${userId}.${mac}`;
}

export function verifyUnsubscribeToken(secret: string, presented: unknown): { userId: string } | null {
  if (typeof presented !== "string" || presented.length > 200) return null;
  const parts = presented.split(".");
  if (parts.length !== 3 || parts[0] !== "v1" || !/^user_[A-Za-z0-9]{8,64}$/.test(parts[1]!)) return null;
  const expected = Buffer.from(unsubscribeToken(secret, parts[1]!));
  const given = Buffer.from(presented);
  return given.length === expected.length && timingSafeEqual(given, expected) ? { userId: parts[1]! } : null;
}

export function unsubscribeUrl(origin: string, secret: string, userId: string): string {
  return `${origin.replace(/\/$/, "")}/v1/news/unsubscribe?t=${encodeURIComponent(unsubscribeToken(secret, userId))}`;
}
