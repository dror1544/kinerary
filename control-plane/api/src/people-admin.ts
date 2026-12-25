/**
 * ADD A PERSON AND REMOVE A PERSON, from the dashboard's People panel (docs/specs/sprint-9/x-dashboard-user-pages.md, S6, AC-20 to AC-22).
 * `portal.ts` has already decided who is on the line (a signed-in, CSRF-checked, non-Telegram session, the trip's `dashboard_v2` switch,
 * a rate limit); this file decides what that person may do and does it.
 *
 * WHO MAY (nothing here is wider than what was already true):
 *   add a TRAVELLER          the owner, or an organizer with dashboard access (as `POST /v1/trips/:id/site-invites` today)
 *   add an ORGANIZER         the trip's MAIN organizer only: its active owner with dashboard access (`tripOfMainOrganizer`, the #523 rule). The
 *                            invitation is redeemed into an organizer membership with NO dashboard access, as a secondary organizer's is
 *   remove a traveller       the owner, or an organizer with dashboard access (as `DELETE /v1/trips/:id/members/:id` today)
 *   remove an organizer      a #523 secondary organizer, or one made with an organizer link: the owner only. A co-organizer who has the
 *                            dashboard: as `removeMember` allows (an owner or such an organizer). The OWNER: nobody, by this route
 *   everyone else            ONE 404, from the caller's point of view the same as a trip that does not exist
 *
 * ADD (traveller) is one request: the traveller is made on the trip site (through the gateway, with a username this file makes, never one the
 * caller chose) and the invitation is made here, in one transaction that first revokes any unused invitation for that username (AC-22: a new
 * link replaces the old one, and the unique index on (trip, username) would refuse the second otherwise). If the invitation cannot be written
 * after the site made the traveller, the traveller is taken off the site again: a failed Add leaves nothing half made. Add (organizer) makes
 * no traveller: it is an invitation row and nothing else, and says so by its placeholder username.
 *
 * REMOVE is a sequence, and the site is the LAST step so a chat-side step can be added after it (`afterPersonRemoved`, nothing sent to
 * Telegram or WhatsApp here): unused invitation revoked; account removed by `removeMember` (membership revoked, trip password and redeemed
 * invitation revoked, launch grants spent, sessions ended, WhatsApp private chat closed); then the traveller is taken off the trip site, so the
 * list updates and the site refuses their token. What the person published stays (the "removed member content stays" rule): the site keeps the
 * users row, and nothing here deletes a photo, a moment or a comment. Every step is idempotent, so a request that failed at the site is
 * simply sent again.
 */
import { createHash, randomBytes } from "node:crypto";
import type pg from "pg";
import { fetchTripRoster, type RosterPerson } from "./people.js";
import { removeMember } from "./member-removal.js";
import { removeSecondaryOrganizer, tripOfMainOrganizer } from "./secondary-organizers.js";
import { structuredLog } from "./redaction.js";

export interface PeopleAdminDeps {
  db: pg.Pool;
  runtimeOrigin: string;
  runtimeExchangeKey: string;
  publicOrigin: string;
  emailAuthLog?: (line: string) => void;
  /** The chat-side step of a removal (open owner question: does a removed person also leave the trip's chat groups?). Nothing sets it yet. */
  afterPersonRemoved?: (event: PersonRemovedEvent) => Promise<void>;
}
export interface PersonRemovedEvent { tripId: string; kind: "traveller" | "organizer"; username: string | null; userId: string | null }

export type Outcome<T = Record<string, unknown>> = { ok: true; status: number; body: T } | { ok: false; status: number; error: string };
const refuse = (status: number, error: string): { ok: false; status: number; error: string } => ({ ok: false, status, error });
const NOT_FOUND = refuse(404, "NOT_FOUND");

const digest = (raw: string) => `sha256:${createHash("sha256").update(raw).digest("hex")}`;
const opaque = (prefix: string) => `${prefix}_${randomBytes(16).toString("hex")}`;
const INVITE_DAYS = 7;
/** At most this many unused links per trip: a ceiling on what a stolen session can pile up, far above what a family needs. */
const MAX_UNUSED_LINKS = 100;

// ── Names ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The name as typed, cleaned: one line, no markup or control characters, 1 to 80 characters (the site's own limit). Null when it cannot be one. */
export function cleanPersonName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.normalize("NFC").replace(/\s+/g, " ").trim();
  if (name.length < 1 || name.length > 80 || /[\u0000-\u001f\u007f<>\u200e\u200f\u202a-\u202e\u2066-\u2069]/u.test(name)) return null;
  return name;
}

/** The username a traveller gets: letters and digits of the name where it has any, plus a random suffix whenever the name has too few of them. */
export function usernameCandidate(name: string, attempt: number): string {
  const ascii = name.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32);
  const base = ascii.length >= 2 ? ascii : "guest";
  return attempt === 0 && base !== "guest" ? base : `${base}-${randomBytes(2).toString("hex")}`;
}

// ── The trip site, through the gateway ───────────────────────────────────────────────────────────────────────────────────────

const GATEWAY_TIMEOUT_MS = 10_000;
type SiteWord = "ok" | "username_taken" | "not_found" | "organizer" | "unavailable";
// "not_found" on a route that exists in every release from this one on means THIS trip's site is older (it is released separately, per trip).

async function gateway(deps: PeopleAdminDeps, method: "POST" | "DELETE", path: string, tripId: string, body: Record<string, unknown>, log: string): Promise<SiteWord> {
  try {
    const response = await fetch(`${deps.runtimeOrigin}/internal/t/${encodeURIComponent(tripId)}${path}`, {
      method, redirect: "manual", signal: AbortSignal.timeout(GATEWAY_TIMEOUT_MS),
      headers: { "content-type": "application/json", "x-api-key": deps.runtimeExchangeKey, accept: "application/json" },
      body: JSON.stringify({ tripId, ...body }),
    });
    const text = await response.text().catch(() => "");
    let word: string | null = null;
    try { const parsed = JSON.parse(text) as { error?: unknown }; word = typeof parsed?.error === "string" ? parsed.error : null; } catch { word = null; }
    if (response.status === 200) return "ok";
    if (response.status === 404) return "not_found";
    // The name is one the site cannot give: taken, or a configured organizer's. Either way the next candidate is tried.
    if ((response.status === 409 && word === "username_taken") || (response.status === 403 && word === "organizer_username")) return "username_taken";
    if (response.status === 409 && word === "cannot_remove_organizer") return "organizer";
    (deps.emailAuthLog ?? ((line: string) => process.stderr.write(`${line}\n`)))(structuredLog("warn", log, { status: response.status }));
    return "unavailable";
  } catch {
    (deps.emailAuthLog ?? ((line: string) => process.stderr.write(`${line}\n`)))(structuredLog("warn", log, { reason: "unreachable" }));
    return "unavailable";
  }
}
export const createSiteTraveller = (deps: PeopleAdminDeps, tripId: string, username: string, name: string) =>
  gateway(deps, "POST", "/participants/create", tripId, { username, name }, "people_admin.site_create_failed");
export const removeSiteTraveller = (deps: PeopleAdminDeps, tripId: string, username: string) =>
  gateway(deps, "DELETE", `/participants/${encodeURIComponent(username)}`, tripId, {}, "people_admin.site_remove_failed");

// ── Who is asking ────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The caller's role if they are an active owner or organizer WITH dashboard access on this trip, else null (the one 404). */
async function organizerSide(db: pg.Pool, tripId: string, userId: string): Promise<"owner" | "organizer" | null> {
  const result = await db.query<{ role: string }>(
    `SELECT role FROM control_plane.trip_memberships
      WHERE trip_id = $1 AND user_id = $2 AND status = 'active' AND dashboard_access = true AND role IN ('owner', 'organizer')`,
    [tripId, userId]);
  const role = result.rows[0]?.role;
  return role === "owner" || role === "organizer" ? role : null;
}
const isMainOrganizer = async (db: pg.Pool, tripId: string, userId: string) => (await tripOfMainOrganizer(db, userId, tripId, false)) !== null;

// ── Add ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

export interface AddedPerson {
  person: { username: string | null; name: string; role: "traveller" | "organizer"; ageGroup: "adult" | "child" | null };
  invite: { id: string; status: "unused"; expiresAt: string };
  joinUrl: string;
}

/** Writes the invitation, first revoking every unused one for the same username, in one transaction. Returns the row's id, token and expiry. */
async function writeInvite(
  db: pg.Pool,
  input: { tripId: string; createdBy: string; name: string; username: string; role: "member" | "organizer"; ageGroup: "adult" | "child" | null },
): Promise<{ id: string; token: string; expiresAt: Date }> {
  const token = randomBytes(32).toString("base64url");
  const id = opaque("invite");
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    // AC-22: a new link replaces the old unused one, and the unique index on (trip, username) refuses two live ones.
    await client.query(
      "UPDATE control_plane.site_invites SET state = 'revoked', updated_at = now() WHERE trip_id = $1 AND runtime_username = $2 AND state = 'unused'",
      [input.tripId, input.username]);
    const inserted = await client.query<{ expires_at: Date }>(
      `INSERT INTO control_plane.site_invites(id, trip_id, created_by, intended_display_name, runtime_username, token_digest, state, expires_at, role, age_group)
       VALUES ($1, $2, $3, $4, $5, $6, 'unused', now() + make_interval(days => $7), $8, $9) RETURNING expires_at`,
      [id, input.tripId, input.createdBy, input.name, input.username, digest(token), INVITE_DAYS, input.role, input.ageGroup]);
    await client.query("COMMIT");
    return { id, token, expiresAt: inserted.rows[0]!.expires_at };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

const unusedLinks = async (db: pg.Pool, tripId: string) =>
  Number((await db.query<{ n: string }>("SELECT count(*) AS n FROM control_plane.site_invites WHERE trip_id = $1 AND state = 'unused' AND expires_at > now()", [tripId])).rows[0]?.n ?? 0);

function added(deps: PeopleAdminDeps, written: { id: string; token: string; expiresAt: Date }, person: AddedPerson["person"]): Outcome<AddedPerson> {
  return {
    ok: true, status: 201,
    body: { person, invite: { id: written.id, status: "unused", expiresAt: written.expiresAt.toISOString() }, joinUrl: `${deps.publicOrigin}/join#token=${written.token}` },
  };
}

export async function addPerson(
  deps: PeopleAdminDeps,
  input: { tripId: string; actorUserId: string; name: unknown; role: unknown; age: unknown },
): Promise<Outcome<AddedPerson>> {
  const { db, } = deps;
  const side = await organizerSide(db, input.tripId, input.actorUserId);
  if (!side) return NOT_FOUND;
  const role = input.role === "organizer" ? "organizer" : input.role === "traveller" ? "traveller" : null;
  const ageGroup = input.age === "adult" || input.age === "child" ? input.age : null;
  const name = cleanPersonName(input.name);
  if (!role || !ageGroup) return refuse(400, "INVALID_REQUEST");
  // Adding an organizer is the main organizer's alone (the #523 rule); a co-organizer who asks is answered as a stranger would be.
  if (role === "organizer" && !(await isMainOrganizer(db, input.tripId, input.actorUserId))) return NOT_FOUND;
  if (!name) return refuse(400, "INVALID_NAME");
  if ((await unusedLinks(db, input.tripId)) >= MAX_UNUSED_LINKS) return refuse(409, "TOO_MANY_LINKS");

  if (role === "organizer") {
    const username = `organizer-${randomBytes(6).toString("hex")}`;
    const written = await writeInvite(db, { tripId: input.tripId, createdBy: input.actorUserId, name, username, role: "organizer", ageGroup });
    return added(deps, written, { username: null, name, role: "organizer", ageGroup });
  }

  let username = "";
  for (let attempt = 0; attempt < 5 && !username; attempt += 1) {
    const candidate = usernameCandidate(name, attempt);
    const word = await createSiteTraveller(deps, input.tripId, candidate, name);
    if (word === "ok") username = candidate;
    // A 404 here is a trip site from before this feature: it has no route to make a traveller. Nothing was changed, and the answer says why.
    else if (word === "not_found") return refuse(502, "SITE_NEEDS_RELEASE");
    else if (word !== "username_taken") return refuse(502, "SITE_UNAVAILABLE");
  }
  if (!username) return refuse(409, "NAME_TAKEN");
  try {
    const written = await writeInvite(db, { tripId: input.tripId, createdBy: input.actorUserId, name, username, role: "member", ageGroup });
    return added(deps, written, { username, name, role: "traveller", ageGroup });
  } catch (error) {
    // Nothing half made: the traveller the site just made goes again (best effort; a leftover is a roster row with no link, which Remove clears).
    await removeSiteTraveller(deps, input.tripId, username);
    throw error;
  }
}

/** "New link" for a traveller who has not joined: the unused one stops working and a fresh one is made (AC-22). */
export async function newLink(deps: PeopleAdminDeps, input: { tripId: string; actorUserId: string; username: string }): Promise<Outcome<AddedPerson>> {
  const { db } = deps;
  if (!(await organizerSide(db, input.tripId, input.actorUserId))) return NOT_FOUND;
  if (!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(input.username)) return NOT_FOUND;
  const roster = await fetchTripRoster(deps, input.tripId);
  if (!roster) return refuse(502, "SITE_UNAVAILABLE");
  const person = roster.find((row) => row.username === input.username);
  if (!person) return NOT_FOUND;
  // An organizer on the site's list is the trip's own organizer, who has no link to be sent.
  if (person.role !== "member") return refuse(409, "NOT_A_TRAVELLER");
  if (await accountOf(db, input.tripId, input.username)) return refuse(409, "ALREADY_JOINED");
  if ((await unusedLinks(db, input.tripId)) >= MAX_UNUSED_LINKS) return refuse(409, "TOO_MANY_LINKS");
  const previous = await db.query<{ age_group: string | null }>(
    "SELECT age_group FROM control_plane.site_invites WHERE trip_id = $1 AND runtime_username = $2 ORDER BY created_at DESC LIMIT 1", [input.tripId, input.username]);
  const ageGroup = previous.rows[0]?.age_group === "child" ? "child" : previous.rows[0]?.age_group === "adult" ? "adult" : null;
  const written = await writeInvite(db, { tripId: input.tripId, createdBy: input.actorUserId, name: person.name.slice(0, 80), username: input.username, role: "member", ageGroup });
  return added(deps, written, { username: input.username, name: person.name, role: "traveller", ageGroup });
}

/** The account that is this traveller on the trip, if one joined: the redeemed invitation's, else the trip password's. */
async function accountOf(db: pg.Pool, tripId: string, username: string): Promise<string | null> {
  const result = await db.query<{ user_id: string }>(
    `SELECT i.redeemed_by AS user_id FROM control_plane.site_invites i
       JOIN control_plane.trip_memberships m ON m.trip_id = i.trip_id AND m.user_id = i.redeemed_by AND m.status = 'active'
      WHERE i.trip_id = $1 AND i.runtime_username = $2 AND i.state = 'redeemed' AND i.role = 'member'
     UNION
     SELECT c.user_id FROM control_plane.web_password_credentials c
       JOIN control_plane.trip_memberships m ON m.trip_id = c.trip_id AND m.user_id = c.user_id AND m.status = 'active'
      WHERE c.trip_id = $1 AND c.runtime_username = $2
     LIMIT 1`,
    [tripId, username]);
  return result.rows[0]?.user_id ?? null;
}

/**
 * The trip-site username this account is on the trip, if it is one: the member invitation it redeemed, else its trip password's. Read BEFORE a
 * removal, which revokes both. Null means no traveller on the site is tied to this account, so nothing there outlives its removal.
 */
export async function travellerOfAccount(db: pg.Pool, tripId: string, userId: string): Promise<string | null> {
  const result = await db.query<{ runtime_username: string }>(
    `SELECT runtime_username FROM (
       SELECT i.runtime_username, i.redeemed_at AS at FROM control_plane.site_invites i
        WHERE i.trip_id = $1 AND i.redeemed_by = $2 AND i.role = 'member' AND i.runtime_username IS NOT NULL
       UNION ALL
       SELECT c.runtime_username, c.updated_at AS at FROM control_plane.web_password_credentials c
        WHERE c.trip_id = $1 AND c.user_id = $2
     ) x ORDER BY at DESC NULLS LAST LIMIT 1`,
    [tripId, userId]);
  return result.rows[0]?.runtime_username ?? null;
}

// ── Remove ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

export type RemoveTarget =
  | { kind: "traveller"; username: string }
  /** A membership, named by its opaque id: an organizer (the owner and a co-organizer have no traveller name this database could match) or a login that is not on the trip's list. */
  | { kind: "membership"; id: string }
  /** An unused organizer link. A traveller's unused link goes with the traveller. */
  | { kind: "invite"; id: string };

export function parseRemoveTarget(body: unknown): RemoveTarget | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const { kind, username, id } = body as Record<string, unknown>;
  if (kind === "traveller" && typeof username === "string" && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(username)) return { kind, username };
  if ((kind === "membership" || kind === "invite") && typeof id === "string" && /^[A-Za-z0-9_-]{8,80}$/.test(id)) return { kind, id };
  return null;
}

export async function removePerson(deps: PeopleAdminDeps, input: { tripId: string; actorUserId: string; target: RemoveTarget }): Promise<Outcome<{ status: "removed" }>> {
  const { db } = deps;
  const side = await organizerSide(db, input.tripId, input.actorUserId);
  if (!side) return NOT_FOUND;
  const done: Outcome<{ status: "removed" }> = { ok: true, status: 200, body: { status: "removed" } };

  if (input.target.kind === "invite") {
    const revoked = await db.query(
      "UPDATE control_plane.site_invites SET state = 'revoked', updated_at = now() WHERE id = $1 AND trip_id = $2 AND role = 'organizer' AND state = 'unused'",
      [input.target.id, input.tripId]);
    return revoked.rowCount ? done : NOT_FOUND;
  }

  if (input.target.kind === "membership") {
    const target = await db.query<{ user_id: string; role: string; dashboard_access: boolean; secondary_id: string | null }>(
      `SELECT m.user_id, m.role, m.dashboard_access,
              (SELECT s.id FROM control_plane.trip_secondary_organizers s WHERE s.trip_id = m.trip_id AND s.user_id = m.user_id AND s.revoked_at IS NULL) AS secondary_id
         FROM control_plane.trip_memberships m WHERE m.id = $1 AND m.trip_id = $2 AND m.status = 'active'`,
      [input.target.id, input.tripId]);
    const row = target.rows[0];
    if (!row) return NOT_FOUND;
    // The owner is not removable from here, by anyone, including another owner.
    if (row.role === "owner") return refuse(409, "OWNER_NOT_REMOVABLE");
    let removed: Outcome<{ status: "removed" }>;
    if (row.role === "member") {
      // A login that is a traveller on the trip site (it joined with a link or a trip password) goes the traveller's way, by that username: the
      // site is read first (nothing changes if it cannot be) and its removal is the LAST step, so no site sign-in outlives the removal.
      const traveller = await travellerOfAccount(db, input.tripId, row.user_id);
      if (traveller) return removePerson(deps, { tripId: input.tripId, actorUserId: input.actorUserId, target: { kind: "traveller", username: traveller } });
      // A login with no traveller behind it: the account ends here, by removeMember's own rules.
      const result = await removeMember(db, { tripId: input.tripId, actorUserId: input.actorUserId, targetUserId: row.user_id });
      removed = result.ok ? done : refuse(result.status, result.error);
    } else if (row.secondary_id) {
      // A #523 secondary organizer: the main organizer's to remove, through the existing path (it also closes their Telegram hold on the trip).
      const result = await removeSecondaryOrganizer(db, { actorUserId: input.actorUserId, tripId: input.tripId, secondaryId: row.secondary_id });
      removed = result.ok ? done : NOT_FOUND;
    } else {
      // An organizer made with an organizer link (no dashboard) is the owner's to remove, as creating one was; a co-organizer who has the
      // dashboard goes through removeMember under its own rule.
      if (!row.dashboard_access && !(await isMainOrganizer(db, input.tripId, input.actorUserId))) return NOT_FOUND;
      const result = await removeMember(db, { tripId: input.tripId, actorUserId: input.actorUserId, targetUserId: row.user_id });
      removed = result.ok ? done : refuse(result.status, result.error);
    }
    if (removed.ok) await after(deps, { tripId: input.tripId, kind: row.role === "member" ? "traveller" : "organizer", username: null, userId: row.user_id });
    return removed;
  }

  // A traveller, by the username the trip site lists. The site is read first: an organizer row there is the trip's own organizer and is never removed here.
  const { username } = input.target;
  const roster = await fetchTripRoster(deps, input.tripId);
  // Nothing has changed yet: the answer says so (unlike SITE_UNAVAILABLE after the access here has ended).
  if (!roster) return refuse(502, "SITE_ROSTER_UNAVAILABLE");
  const onSite: RosterPerson | undefined = roster.find((row) => row.username === username);
  if (onSite && onSite.role !== "member") return refuse(409, "CANNOT_REMOVE_ORGANIZER");
  const userId = await accountOf(db, input.tripId, username);
  const unused = await db.query(
    "UPDATE control_plane.site_invites SET state = 'revoked', updated_at = now() WHERE trip_id = $1 AND runtime_username = $2 AND state = 'unused' AND role = 'member'",
    [input.tripId, username]);
  // A person that is neither on the site nor anywhere here is not on this trip.
  if (!onSite && !userId && !unused.rowCount) return NOT_FOUND;
  if (userId) {
    const result = await removeMember(db, { tripId: input.tripId, actorUserId: input.actorUserId, targetUserId: userId });
    // NOT_FOUND here means the membership ended between the two reads: the person is already off the trip, and the rest is idempotent.
    if (!result.ok && result.error !== "NOT_FOUND") return refuse(result.status, result.error);
  }
  // The trip site last: this is what takes them off the list and ends a token they hold there. A site that does not answer leaves everything
  // above done (their access through this system is already gone) and the request can be sent again.
  if (onSite) {
    const word = await removeSiteTraveller(deps, input.tripId, username);
    if (word === "organizer") return refuse(409, "CANNOT_REMOVE_ORGANIZER");
    if (word === "unavailable") return refuse(502, "SITE_UNAVAILABLE");
    // The roster listed them a moment ago, so a 404 is not "already gone": it is a site from before this feature, which has no route to remove
    // a traveller. Their access here has ended (above); the list and a token they hold on the site stay until the trip is released.
    if (word === "not_found") return refuse(502, "SITE_NEEDS_RELEASE");
  }
  await after(deps, { tripId: input.tripId, kind: "traveller", username, userId });
  return done;
}

async function after(deps: PeopleAdminDeps, event: PersonRemovedEvent): Promise<void> {
  if (!deps.afterPersonRemoved) return;
  // The chat-side step runs after everything that matters is done; a failure of it never undoes or fails the removal.
  try { await deps.afterPersonRemoved(event); } catch { (deps.emailAuthLog ?? ((line: string) => process.stderr.write(`${line}\n`)))(structuredLog("warn", "people_admin.after_removed_failed", { kind: event.kind })); }
}
