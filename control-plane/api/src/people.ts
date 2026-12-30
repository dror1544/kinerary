/**
 * THE PEOPLE TILE (docs/specs/sprint-9/x-dashboard-people-and-status.md, P3): who is on the trip, whether each person has used the trip
 * site, and whether they are in the chats. `GET /v1/trips/:id/people` (portal.ts) is the only caller; it has already decided WHO may ask.
 *
 * WHERE EACH FACT COMES FROM, and what is said when it is not known (D3: "couldn't check" is an acceptable answer, "no" never is):
 *   the headcount    the trip site's own traveller list (P2), read through the runtime gateway. A site that has not got the route yet
 *                    (404), or a gateway or site that fails, makes the page fall back to the ACCOUNT-based list, labelled "people with a
 *                    login" and never presented as the headcount (AC-P11). A fallback is told apart from a roster by `source`.
 *   on the site      the later of the site's `lastLoginAt` and what this database saw: a consumed launch grant (the dashboard's "Open
 *                    trip") and a Telegram Mini App sign-in. A person with no signal at all is "none", not "never".
 *   in the chats     Telegram: the Bot API's `getChatMember` for a person whose Telegram id this database holds (`trip_person_links`)
 *                    and a group the trip has bound, cached for ten minutes and rate-limited (`ChatMembershipChecker`). WhatsApp: an open
 *                    PRIVATE binding linked to the person, else "unknown": WhatsApp cannot be asked from here. The owner's own chat (a
 *                    dashboard code names the account, not a traveller) counts for the trip's one organizer row, never when it is
 *                    ambiguous (see "THE OWNER'S OWN WHATSAPP" below). With the switch
 *                    `whatsapp_identity_link` on, `whatsappChat` adds what the relay SAW (x-whatsapp-identity-link): "seen" with the time of
 *                    the person's last message or photo in the trip's group, "left" when the bridge reported them leaving, else "none".
 *                    It says a message was seen, never that anyone is or is not in the chat. With the switch off the field is ABSENT, so
 *                    the response is byte-identical to what it was before the feature.
 *
 * WHAT NEVER LEAVES: a Telegram id or digest, a WhatsApp address or phone digit, a chat title, a chat id. They are read here to answer
 * a question and the answer is a word (a test greps the body for each).
 */
import type pg from "pg";
import type { ChatMemberInfo } from "./adapters/telegram.js";
import { featureEnabled } from "./feature-switches.js";
import { identityReadOn } from "./identity/read.js";
import { SINGLE_IDENTITY_TELEGRAM_SEEN_SWITCH } from "./identity/write.js";
import { IDENTITY_LINK_SWITCH } from "./relay/whatsapp/presence.js";
import { structuredLog } from "./redaction.js";

// ── The Telegram question, asked politely ───────────────────────────────────────────────────────────────────────────────────────

export type MemberState = "in" | "out" | "unknown";

export interface ChatMemberApi {
  getChatMember(chatId: string, userId: number): Promise<ChatMemberInfo>;
}

/**
 * One person in one group, as Telegram says it. Only a DEFINITE answer is kept ten minutes (a person who just joined shows up on the
 * next look after that); a failed or refused question is remembered for a minute so a broken token or a rate limit is not hammered by
 * every refresh. At most `callsPerMinute` questions leave this process in any minute; the rest are "unknown", never a guess. The cache
 * holds at most `maxEntries` answers (the oldest go first) and the same question asked twice at once is asked once.
 */
export class ChatMembershipChecker {
  private readonly answers = new Map<string, { state: MemberState; until: number }>();
  private readonly inFlight = new Map<string, Promise<MemberState>>();
  private windowStart = 0;
  private windowCalls = 0;
  private readonly ttlMs: number;
  private readonly failTtlMs: number;
  private readonly maxEntries: number;
  private readonly callsPerMinute: number;
  private readonly now: () => number;

  constructor(private readonly api: ChatMemberApi | undefined, options: { ttlMs?: number; failTtlMs?: number; maxEntries?: number; callsPerMinute?: number; now?: () => number } = {}) {
    this.ttlMs = options.ttlMs ?? 10 * 60_000;
    this.failTtlMs = options.failTtlMs ?? 60_000;
    this.maxEntries = options.maxEntries ?? 2000;
    this.callsPerMinute = options.callsPerMinute ?? 60;
    this.now = options.now ?? Date.now;
  }

  /** True when a question may leave now. Counts it. */
  private admit(): boolean {
    const now = this.now();
    if (now - this.windowStart >= 60_000) { this.windowStart = now; this.windowCalls = 0; }
    if (this.windowCalls >= this.callsPerMinute) return false;
    this.windowCalls += 1;
    return true;
  }

  private remember(key: string, state: MemberState, ttl: number): void {
    this.answers.delete(key);
    this.answers.set(key, { state, until: this.now() + ttl });
    while (this.answers.size > this.maxEntries) this.answers.delete(this.answers.keys().next().value as string);
  }

  async check(chatId: string, telegramUserId: string): Promise<MemberState> {
    if (!this.api || !/^-[0-9]{1,20}$/.test(chatId) || !/^[0-9]{1,20}$/.test(telegramUserId)) return "unknown";
    const key = `${chatId}:${telegramUserId}`;
    const hit = this.answers.get(key);
    if (hit && hit.until > this.now()) return hit.state;
    const pending = this.inFlight.get(key);
    if (pending) return pending;
    if (!this.admit()) return "unknown";
    const asked = (async (): Promise<MemberState> => {
      let state: MemberState = "unknown";
      let definite = false;
      try {
        const info = await this.api!.getChatMember(chatId, Number(telegramUserId));
        if (["creator", "administrator", "member"].includes(info.status)) { state = "in"; definite = true; }
        else if (["left", "kicked"].includes(info.status)) { state = "out"; definite = true; }
        // A restricted member is in the group only while `is_member` says so; without that field it is not known.
        else if (info.status === "restricted" && typeof info.is_member === "boolean") { state = info.is_member ? "in" : "out"; definite = true; }
      } catch { state = "unknown"; }
      this.remember(key, state, definite ? this.ttlMs : this.failTtlMs);
      return state;
    })().finally(() => { this.inFlight.delete(key); });
    this.inFlight.set(key, asked);
    return asked;
  }
}

// ── The trip site's traveller list, through the gateway ───────────────────────────────────────────────────────────────────────────

export interface RosterPerson {
  username: string;
  name: string;
  /**
   * The English display name, present ONLY when the site sent the key (a string, or null for a traveller with none). Its presence is the
   * capability marker for the self-link routes (x-telegram-identity-link, G3): an older site, or an older gateway, leaves it absent.
   * It is read by the guess and never copied into a `PersonView`.
   */
  nameEn?: string | null;
  role: "organizer" | "member";
  family: string | null;
  telegramLinked: boolean;
  lastLoginAt: string | null;
}

const ROSTER_FETCH_TIMEOUT_MS = 10_000;
const ROSTER_MAX_BYTES = 256 * 1024;
const ROSTER_MAX_ROWS = 500;
const USERNAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const hasControl = (value: string) => /[\u0000-\u001f\u007f]/.test(value);

/** One row, from the closed list of six (and the optional seventh, `nameEn`), or null: this process applies the rule itself, as the gateway does, and trusts neither. */
function checkedRosterPerson(row: unknown): RosterPerson | null {
  if (!row || typeof row !== "object" || Array.isArray(row)) return null;
  const { username, name, role, family, telegramLinked, lastLoginAt } = row as Record<string, unknown>;
  if (typeof username !== "string" || !USERNAME.test(username)) return null;
  if (typeof name !== "string" || name.trim() === "" || name.length > 120 || hasControl(name)) return null;
  const hasNameEn = Object.prototype.hasOwnProperty.call(row, "nameEn");
  const nameEn = (row as Record<string, unknown>).nameEn;
  if (hasNameEn && nameEn !== null && (typeof nameEn !== "string" || nameEn.trim() === "" || nameEn.length > 120 || hasControl(nameEn))) return null;
  if (role !== "organizer" && role !== "member") return null;
  if (family !== null && (typeof family !== "string" || family.length > 120 || hasControl(family))) return null;
  if (typeof telegramLinked !== "boolean") return null;
  if (lastLoginAt !== null && (typeof lastLoginAt !== "string" || !ISO_INSTANT.test(lastLoginAt) || Number.isNaN(Date.parse(lastLoginAt)))) return null;
  return { username, name, ...(hasNameEn ? { nameEn: nameEn as string | null } : {}), role, family, telegramLinked, lastLoginAt };
}

/**
 * The trip's travellers, or null for ANY failure (an older site, an older gateway, a site or gateway that is down or answers anything
 * but the closed shape): the caller then shows the account-based list. A 404 is the ordinary case and not logged; every other reason is
 * one warning line with a fixed word, never what the gateway said.
 */
export async function fetchTripRoster(
  deps: { runtimeOrigin: string; runtimeExchangeKey: string; emailAuthLog?: (line: string) => void },
  tripId: string,
): Promise<RosterPerson[] | null> {
  const log = (reason: string) => (deps.emailAuthLog ?? ((line: string) => process.stderr.write(`${line}\n`)))(structuredLog("warn", "trip_people.roster_unavailable", { reason }));
  try {
    const response = await fetch(`${deps.runtimeOrigin}/internal/t/${encodeURIComponent(tripId)}/participants`, {
      method: "GET", redirect: "manual", signal: AbortSignal.timeout(ROSTER_FETCH_TIMEOUT_MS),
      headers: { "x-api-key": deps.runtimeExchangeKey, accept: "application/json" },
    });
    if (response.status === 404) { await response.body?.cancel().catch(() => {}); return null; }
    const type = (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    if (response.status !== 200 || type !== "application/json") {
      await response.body?.cancel().catch(() => {});
      log(response.status === 200 ? "type_not_allowed" : `status_${response.status}`);
      return null;
    }
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > ROSTER_MAX_BYTES) { await response.body?.cancel().catch(() => {}); log("too_large"); return null; }
    const chunks: Buffer[] = [];
    let size = 0;
    if (response.body) {
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        size += chunk.length;
        if (size > ROSTER_MAX_BYTES) { await response.body.cancel().catch(() => {}); log("too_large"); return null; }
        chunks.push(Buffer.from(chunk));
      }
    }
    const rows = (JSON.parse(Buffer.concat(chunks).toString("utf8")) as { participants?: unknown } | null)?.participants;
    if (!Array.isArray(rows) || rows.length > ROSTER_MAX_ROWS) { log("shape"); return null; }
    const people = rows.map(checkedRosterPerson);
    if (!people.every((person): person is RosterPerson => person !== null) || new Set(people.map((person) => person.username)).size !== people.length) { log("shape"); return null; }
    return people;
  } catch (error) {
    log(error instanceof Error && error.name === "TimeoutError" ? "timeout" : "unreachable");
    return null;
  }
}

// ── The answer ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

export type SiteState = "seen" | "invited" | "none";
export type TelegramPresence = "in_group" | "not_in_group" | "not_linked" | "unknown" | "no_group";
export type WhatsAppPresence = "connected" | "unknown";

/** What the relay saw of a person in the trip's WhatsApp group (x-whatsapp-identity-link): present only with the switch on. */
export interface WhatsAppChatView { state: "seen" | "left" | "none"; at: string | null }

/**
 * ONE last seen per person (single-message-identity PR 6a), present only when the trip has `single_identity_read` on: the newest sign of life
 * across the person's Telegram, WhatsApp and web-chat senders, the trip site (their last sign-in) and their photos. `via` is a channel WORD, never
 * a sender id, a phone number or a chat id. `at` null: no sign of life is known.
 */
export type LastSeenVia = "telegram" | "whatsapp" | "web" | "site" | "photo";
export interface LastSeenView { at: string | null; via: LastSeenVia | null }

export interface PersonView {
  username: string;
  name: string;
  role: "organizer" | "member";
  family: string | null;
  site: { state: SiteState; at: string | null };
  telegram: TelegramPresence;
  whatsapp: WhatsAppPresence;
  whatsappChat?: WhatsAppChatView;
  /** Only with `single_identity_read` on (and the record readable): absent otherwise, so the answer with the switch off is the one it always was. */
  lastSeen?: LastSeenView;
}
export interface AccountView { name: string; role: string; site: { state: SiteState; at: string | null } }
export interface PeopleView {
  /** `site`: the trip's own list. `accounts`: the fallback, people who made a login on the dashboard (never the headcount). */
  source: "site" | "accounts";
  /** The roster's size for `site`, the number of accounts for `accounts`. Secondary organizers are in neither. */
  count: number;
  /** People with a site signal, and people confirmed in a chat. Null for `accounts`, which has no chat facts. */
  onSite: number;
  inChats: number | null;
  asOf: string;
  people: PersonView[];
  /** `site`: member accounts with no row on the trip's list (listed, not counted). `accounts`: every account. */
  accounts: AccountView[];
  /** Secondary organizers: first names, on their own line, not counted. */
  organizers: Array<{ name: string }>;
}

interface MembershipRow { user_id: string; display_name: string; role: string }
interface InviteRow { runtime_username: string; state: string; expires_at: Date; redeemed_by: string | null; redeemed_at: Date | null }

const later = (...times: Array<Date | string | null | undefined>): string | null => {
  let best: number | null = null;
  for (const time of times) {
    if (!time) continue;
    const value = time instanceof Date ? time.getTime() : Date.parse(time);
    if (Number.isFinite(value) && (best === null || value > best)) best = value;
  }
  return best === null ? null : new Date(best).toISOString();
};

/** How long the whole set of Telegram questions may take. A slow Bot API turns the rest into "unknown" rather than holding the page. */
const CHAT_CHECK_DEADLINE_MS = 6_000;
const CHAT_CHECK_CONCURRENCY = 5;

export async function buildPeopleView(
  deps: { db: pg.Pool; runtimeOrigin: string; runtimeExchangeKey: string; emailAuthLog?: (line: string) => void },
  checker: ChatMembershipChecker,
  tripId: string,
): Promise<PeopleView> {
  const roster = await fetchTripRoster(deps, tripId);
  const db = deps.db;
  // The switch is read once, and only the answer `true` turns it on (featureEnabled never throws). Off: nothing below reads a new table.
  const chatOn = await featureEnabled(db, tripId, IDENTITY_LINK_SWITCH, deps.emailAuthLog);
  const [memberships, invites, credentials, launches, miniApp, telegramPeople, whatsappPeople, groups, secondary] = await Promise.all([
    db.query<MembershipRow>(
      `SELECT m.user_id, u.display_name, m.role
         FROM control_plane.trip_memberships m JOIN control_plane.users u ON u.id = m.user_id
        WHERE m.trip_id = $1 AND m.status = 'active'
          AND NOT EXISTS (SELECT 1 FROM control_plane.trip_secondary_organizers so WHERE so.trip_id = m.trip_id AND so.user_id = m.user_id)
        ORDER BY m.created_at, m.id`, [tripId]),
    db.query<InviteRow>(
      "SELECT runtime_username, state, expires_at, redeemed_by, redeemed_at FROM control_plane.site_invites WHERE trip_id = $1 ORDER BY created_at DESC", [tripId]),
    db.query<{ user_id: string; runtime_username: string }>(
      "SELECT user_id, runtime_username FROM control_plane.web_password_credentials WHERE trip_id = $1", [tripId]),
    db.query<{ user_id: string; at: Date }>(
      "SELECT user_id, max(consumed_at) AS at FROM control_plane.runtime_launch_grants WHERE trip_id = $1 AND consumed_at IS NOT NULL GROUP BY user_id", [tripId]),
    db.query<{ user_id: string; at: Date }>(
      `SELECT user_id, max(last_signed_in_at) AS at FROM (
         SELECT user_id, last_signed_in_at FROM control_plane.telegram_member_links WHERE trip_id = $1 AND last_signed_in_at IS NOT NULL
         UNION ALL
         SELECT user_id, last_signed_in_at FROM control_plane.telegram_organizer_trip_links WHERE trip_id = $1 AND last_signed_in_at IS NOT NULL
       ) s GROUP BY user_id`, [tripId]),
    // A traveller's Telegram id: only a row an interview or a binding wrote; read to ask Telegram one question, never sent on.
    db.query<{ participant_username: string; telegram_user_id: string }>(
      "SELECT participant_username, telegram_user_id FROM control_plane.trip_person_links WHERE trip_id = $1 AND platform = 'telegram' AND participant_username IS NOT NULL", [tripId]),
    // A traveller with an OPEN private WhatsApp chat: the link names the traveller (or the account that made it) and its chat is still open.
    db.query<{ participant_username: string | null; account_user_id: string | null }>(
      `SELECT l.participant_username, l.account_user_id
         FROM control_plane.trip_person_links l
         JOIN control_plane.telegram_chat_bindings b ON b.trip_id = l.trip_id AND b.platform = 'whatsapp' AND b.closed_at IS NULL AND b.chat_id = l.telegram_user_id || '@p'
        WHERE l.trip_id = $1 AND l.platform = 'whatsapp'`, [tripId]),
    db.query<{ chat_id: string }>(
      "SELECT chat_id FROM control_plane.telegram_chat_bindings WHERE trip_id = $1 AND platform = 'telegram' AND chat_id ~ '^-[0-9]+$' AND closed_at IS NULL ORDER BY created_at, id", [tripId]),
    db.query<{ telegram_first_name: string | null }>(
      `SELECT s.telegram_first_name FROM control_plane.trip_secondary_organizers s
         JOIN control_plane.trip_memberships m ON m.trip_id = s.trip_id AND m.user_id = s.user_id AND m.status = 'active'
        WHERE s.trip_id = $1 AND s.revoked_at IS NULL ORDER BY s.created_at, s.id`, [tripId]),
  ]);

  // A traveller's WhatsApp link, of ANY kind and with or without an open private chat, joined to what the relay saw of that sender.
  const chatSeen = new Map<string, WhatsAppChatView>();
  if (chatOn) {
    const seen = await db.query<{ participant_username: string; state: string; at: Date | null }>(
      `SELECT l.participant_username, p.state, GREATEST(p.last_seen_at, p.last_photo_at) AS at
         FROM control_plane.trip_person_links l
         JOIN control_plane.whatsapp_chat_presence p ON p.trip_id = l.trip_id AND p.sender_id = l.telegram_user_id
        WHERE l.trip_id = $1 AND l.platform = 'whatsapp' AND l.participant_username IS NOT NULL`, [tripId]);
    for (const row of seen.rows) {
      chatSeen.set(row.participant_username, row.state === "left" ? { state: "left", at: row.at ? row.at.toISOString() : null } : row.state === "seen" ? { state: "seen", at: row.at ? row.at.toISOString() : null } : { state: "none", at: null });
    }
  }

  // ONE LAST SEEN (single_identity_read): the identity record's signs of life, by traveller. Absent (null) with the switch off, and on any failure to
  // read it: the tile then carries no `lastSeen`, as before. A row counts only if it names a traveller with a known decider and, where it records an
  // account, that account is still an active member (the resolver's own rules for "removed" and "unprovenanced"); an ignored sender is nobody.
  let identitySigns: Map<string, Array<{ via: LastSeenVia; at: number }>> | null = null;
  if (await identityReadOn(db, tripId, deps.emailAuthLog)) {
    try {
      // A Telegram row's times are SIGHTINGS only while `single_identity_telegram_seen` records them; without it the row's time is when the link was made
      // (a claim is not a message), and the tile must not present that as the person being seen on Telegram.
      const telegramSeen = await featureEnabled(db, tripId, SINGLE_IDENTITY_TELEGRAM_SEEN_SWITCH, deps.emailAuthLog);
      const rows = await db.query<{ participant_username: string; channel: string; last_seen_at: Date; last_photo_at: Date | null }>(
        `SELECT i.participant_username, i.channel, i.last_seen_at, i.last_photo_at
           FROM control_plane.trip_identities i
          WHERE i.trip_id = $1 AND i.participant_username IS NOT NULL AND i.state <> 'ignored'
            AND i.verified_via IS NOT NULL AND i.decided_by IN ('organizer', 'self', 'system', 'site')
            AND (i.account_user_id IS NULL OR EXISTS (SELECT 1 FROM control_plane.trip_memberships m
                                                       WHERE m.trip_id = i.trip_id AND m.user_id = i.account_user_id AND m.status = 'active'))`,
        [tripId],
      );
      identitySigns = new Map();
      for (const row of rows.rows) {
        const via: LastSeenVia | null = row.channel === "telegram" || row.channel === "whatsapp" || row.channel === "web" ? row.channel : null;
        if (via === null || (via === "telegram" && !telegramSeen)) continue;
        const list = identitySigns.get(row.participant_username) ?? [];
        const seen = row.last_seen_at instanceof Date ? row.last_seen_at.getTime() : NaN;
        const photo = row.last_photo_at instanceof Date ? row.last_photo_at.getTime() : NaN;
        if (Number.isFinite(seen)) list.push({ via, at: seen });
        if (Number.isFinite(photo)) list.push({ via: "photo", at: photo });
        identitySigns.set(row.participant_username, list);
      }
    } catch (error) {
      identitySigns = null;
      (deps.emailAuthLog ?? ((line: string) => process.stderr.write(`${line}\n`)))(structuredLog("warn", "trip_people.identity_read_failed", { safe_error_code: typeof (error as { code?: unknown })?.code === "string" ? (error as { code: string }).code : "UNKNOWN" }));
    }
  }

  const portalSeen = new Map<string, string | null>();
  for (const row of [...launches.rows, ...miniApp.rows]) portalSeen.set(row.user_id, later(portalSeen.get(row.user_id), row.at));
  const siteOfAccount = (userId: string): { state: SiteState; at: string | null } => {
    const at = portalSeen.get(userId) ?? null;
    return { state: at ? "seen" : "none", at };
  };
  const organizers = secondary.rows.map((row) => ({ name: (row.telegram_first_name ?? "").trim() || "Organizer" }));
  const asOf = new Date().toISOString();

  // The fallback: the people who made a login on the dashboard, said to be exactly that.
  if (!roster) {
    const accounts = memberships.rows.map((row) => ({ name: row.display_name, role: row.role, site: siteOfAccount(row.user_id) }));
    return { source: "accounts", count: accounts.length, onSite: accounts.filter((a) => a.site.state === "seen").length, inChats: null, asOf, people: [], accounts, organizers };
  }

  // Which account is which traveller: a redeemed site invite, or the trip password's own record. The owner and the other organizers
  // are travellers too, but this database never recorded which name is theirs, so their portal-side signals are not guessed at; the
  // trip site's own `lastLoginAt` covers them. (The owner's own WhatsApp chat is the one exception, below, and only when it is not a guess.)
  const userOf = new Map<string, string>();
  for (const invite of invites.rows) if (invite.state === "redeemed" && invite.redeemed_by && !userOf.has(invite.runtime_username)) userOf.set(invite.runtime_username, invite.redeemed_by);
  for (const credential of credentials.rows) if (!userOf.has(credential.runtime_username)) userOf.set(credential.runtime_username, credential.user_id);
  const invited = new Set(invites.rows.filter((invite) => invite.state === "unused" && invite.expires_at.getTime() > Date.now()).map((invite) => invite.runtime_username));
  const telegramId = new Map(telegramPeople.rows.map((row) => [row.participant_username, row.telegram_user_id]));
  const whatsappUsers = new Set(whatsappPeople.rows.map((row) => row.participant_username).filter((name): name is string => Boolean(name)));
  const whatsappAccounts = new Set(whatsappPeople.rows.map((row) => row.account_user_id).filter((id): id is string => Boolean(id)));

  // THE OWNER'S OWN WHATSAPP. A private chat made with a dashboard code names the account that made it and, for the owner, no traveller
  // (this database never recorded which roster name is the owner's), so nothing above ties it to a row. It is tied to exactly one row, and
  // only when that is not a guess: the trip has ONE active owner membership, that owner's account holds an open private WhatsApp link that
  // names no traveller, and the roster has ONE row of role organizer (secondary organizers are not that role) which no other account has
  // claimed through an invite or the trip password. Anything else is "unknown": a second organizer row, a second owner, a link of any
  // other account, a closed chat, a link that already names a traveller.
  const owners = memberships.rows.filter((row) => row.role === "owner");
  const organizerRows = roster.filter((person) => person.role === "organizer");
  const ownerHasUnnamedLink = owners.length === 1 && whatsappPeople.rows.some((row) => row.account_user_id === owners[0]!.user_id && row.participant_username === null);
  const ownerRow = ownerHasUnnamedLink && organizerRows.length === 1 && (userOf.get(organizerRows[0]!.username) ?? owners[0]!.user_id) === owners[0]!.user_id
    ? organizerRows[0]!.username
    : null;

  // Telegram, with an overall deadline: a question still open when it passes is "unknown".
  const groupIds = groups.rows.map((row) => row.chat_id);
  const telegram = new Map<string, TelegramPresence>();
  const toAsk: Array<{ username: string; id: string }> = [];
  for (const person of roster) {
    if (!person.telegramLinked) telegram.set(person.username, "not_linked");
    else if (groupIds.length === 0) telegram.set(person.username, "no_group");
    else if (!telegramId.has(person.username)) telegram.set(person.username, "unknown");
    else toAsk.push({ username: person.username, id: telegramId.get(person.username)! });
  }
  const deadline = Date.now() + CHAT_CHECK_DEADLINE_MS;
  const queue = [...toAsk];
  const results = new Map<string, TelegramPresence>();
  const worker = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      if (Date.now() >= deadline) { results.set(next.username, "unknown"); continue; }
      let anyUnknown = false;
      let verdict: TelegramPresence | null = null;
      for (const chatId of groupIds) {
        const state = await checker.check(chatId, next.id);
        if (state === "in") { verdict = "in_group"; break; }
        if (state === "unknown") anyUnknown = true;
      }
      // Absent from every group only when EVERY question was answered; one that could not be asked is "unknown", never "not in".
      results.set(next.username, verdict ?? (anyUnknown ? "unknown" : "not_in_group"));
    }
  };
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    Promise.all(Array.from({ length: Math.min(CHAT_CHECK_CONCURRENCY, queue.length) }, worker)),
    new Promise<void>((resolve) => { timer = setTimeout(resolve, CHAT_CHECK_DEADLINE_MS); }),
  ]);
  clearTimeout(timer);
  for (const entry of toAsk) telegram.set(entry.username, results.get(entry.username) ?? "unknown");

  const people: PersonView[] = roster.map((person) => {
    const userId = userOf.get(person.username);
    const at = later(person.lastLoginAt, userId ? portalSeen.get(userId) : null);
    const site: PersonView["site"] = at ? { state: "seen", at } : invited.has(person.username) ? { state: "invited", at: null } : { state: "none", at: null };
    const whatsapp: WhatsAppPresence = whatsappUsers.has(person.username) || (userId !== undefined && whatsappAccounts.has(userId)) || person.username === ownerRow ? "connected" : "unknown";
    // The newest sign of life: the record's senders and photos, and the site (the roster's own last sign-in, or the portal's).
    const lastSeen = (): LastSeenView => {
      const signs = [...(identitySigns?.get(person.username) ?? [])];
      const siteAt = site.at ? Date.parse(site.at) : NaN;
      if (Number.isFinite(siteAt)) signs.push({ via: "site", at: siteAt });
      const newest = signs.reduce<{ via: LastSeenVia; at: number } | null>((best, sign) => (best === null || sign.at > best.at ? sign : best), null);
      return newest ? { at: new Date(newest.at).toISOString(), via: newest.via } : { at: null, via: null };
    };
    return {
      username: person.username, name: person.name, role: person.role, family: person.family, site, telegram: telegram.get(person.username) ?? "unknown", whatsapp,
      ...(chatOn ? { whatsappChat: chatSeen.get(person.username) ?? { state: "none" as const, at: null } } : {}),
      ...(identitySigns !== null ? { lastSeen: lastSeen() } : {}),
    };
  });
  const onTrip = new Set(roster.map((person) => userOf.get(person.username)).filter((id): id is string => Boolean(id)));
  const accounts = memberships.rows
    .filter((row) => row.role === "member" && !onTrip.has(row.user_id))
    .map((row) => ({ name: row.display_name, role: row.role, site: siteOfAccount(row.user_id) }));
  return {
    source: "site", count: people.length,
    onSite: people.filter((person) => person.site.state === "seen").length,
    inChats: people.filter((person) => person.telegram === "in_group" || person.whatsapp === "connected" || person.whatsappChat?.state === "seen").length,
    asOf, people, accounts, organizers,
  };
}
