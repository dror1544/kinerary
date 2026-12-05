/**
 * The announcement delivery worker (slice S6). It only SENDS rows the owner's send already queued (announcements.ts `snapshotSend`); it
 * never decides who. Per tick, for each queued row:
 *   1. Re-check what may have changed since the click: the person opted out (-> `opted_out`), became a member of a running trip
 *      (-> `trip_running`), their trip's group is now running or its owner opted out. These close at ANY hour: a person who said stop is
 *      not made to wait for morning to be left alone.
 *   2. Hold until the TRIP's local daytime, 09:00-20:00. An unknown zone holds too (fail safe), and a row held for seven days ends as
 *      `expired`, so a trip whose zone can never be read does not queue forever.
 *   3. Claim the row (`queued` -> `sending`, one UPDATE), look up the address or chat now, send, and close it with a result word.
 *      A claim is made BEFORE sending, so a crash after sending cannot send the same person twice; a claim older than ten minutes is
 *      closed as `failed` (never retried: a possible duplicate to a person is worse than one missed product note).
 * RATE: a fixed number of sends per channel per tick (`RATE_PER_TICK`); the rest wait for the next one.
 * NEVER LOGGED OR STORED: an address, a chat id, the text. A log line carries counts and result words.
 */
import type pg from "pg";
import type { Mailer } from "./mailer.js";
import { structuredLog } from "./redaction.js";
import { resolveTripAudience } from "./trip-audience.js";
import { NOT_RETIRED_SQL } from "./trip-retirement.js";
import {
  consentAllows, inDaytime, loadConsentFacts, loadMemberships, ownerAllowsGroupPost, phaseOf, reachPerson, resolveDmChats, unsubscribeUrl,
  type AudienceKind, type DeliveryChannel, type DeliveryResult, type PersonChannel,
} from "./announcements.js";

export const RATE_PER_TICK: Record<DeliveryChannel, number> = { email: 5, telegram_dm: 10, telegram_group: 3 };
export const TICK_INTERVAL_MS = 15_000;
export const CLAIM_STALE_MINUTES = 10;
export const EXPIRE_AFTER_DAYS = 7;
const BATCH = 200;
const ZONE_TTL_MS = 60 * 60_000;

export interface AnnouncementWorkerDeps {
  db: pg.Pool;
  mailer?: Mailer;
  /** The control plane keeps no address: where one comes from is the deployment's choice. */
  addressFor?: (userId: string) => Promise<string | null>;
  telegram?: { sendMessage(params: { chatId: string; text: string }): Promise<void> };
  unsubscribe?: { secret: string; origin: string };
  /** The trip's IANA time zone, or null when it cannot be read. */
  zoneFor?: (tripId: string) => Promise<string | null>;
  now?: () => Date;
  log?: (line: string) => void;
}

interface Pending {
  id: string; announcement_id: string; user_id: string | null; trip_id: string; channel: DeliveryChannel; created_at: Date;
  subject_en: string; subject_he: string; text_en: string; text_he: string;
  audience_kind: AudienceKind; audience_trip_id: string | null;
}

export interface TickSummary { sent: number; failed: number; closed: number; held: number }

const zoneCache = new Map<string, { zone: string | null; at: number }>();
export function clearZoneCache(): void { zoneCache.clear(); }

async function zoneOf(deps: AnnouncementWorkerDeps, tripId: string, nowMs: number): Promise<string | null> {
  const hit = zoneCache.get(tripId);
  if (hit && nowMs - hit.at < ZONE_TTL_MS) return hit.zone;
  let zone: string | null = null;
  try { zone = deps.zoneFor ? await deps.zoneFor(tripId) : null; } catch { zone = null; }
  // An unreadable zone is not cached for an hour: the next tick asks again.
  if (zone) zoneCache.set(tripId, { zone, at: nowMs });
  return zone;
}

const FOOTER = {
  en: "To stop product news, reply STOP this week, or send /news off any time.",
  he: "כדי להפסיק לקבל עדכוני מוצר, השיבו STOP השבוע, או שלחו /news off בכל עת.",
};
const EMAIL_UNSUBSCRIBE = { en: "Unsubscribe from product news", he: "הסרה מעדכוני מוצר" };

/** The recipient's language's subject and text, falling back to the other language when theirs is empty. */
export function pickLanguage(a: { subject_en: string; subject_he: string; text_en: string; text_he: string }, language: "he" | "en"): { subject: string; text: string; language: "he" | "en" } {
  const other = language === "he" ? "en" : "he";
  const text = (l: "he" | "en") => (l === "he" ? a.text_he : a.text_en);
  const subject = (l: "he" | "en") => (l === "he" ? a.subject_he : a.subject_en);
  const use = text(language).trim() ? language : other;
  return { subject: subject(use).trim() || subject(other).trim(), text: text(use).trim(), language: use };
}

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function telegramText(picked: { subject: string; text: string; language: "he" | "en" }, withFooter: boolean): string {
  return [picked.subject, picked.text, withFooter ? FOOTER[picked.language] : ""].filter((s) => s.length > 0).join("\n\n");
}

export function emailMessage(picked: { subject: string; text: string; language: "he" | "en" }, link: string, to: string) {
  const label = EMAIL_UNSUBSCRIBE[picked.language];
  const dir = picked.language === "he" ? ' dir="rtl"' : "";
  return {
    to,
    subject: picked.subject || "Kinerary",
    text: `${picked.text}\n\n--\n${label}: ${link}`,
    html: `<div${dir}><p>${escapeHtml(picked.text).replace(/\n/g, "<br>")}</p><hr><p><a href="${escapeHtml(link)}">${escapeHtml(label)}</a></p></div>`,
    // RFC 8058: a mail client's own "unsubscribe" button POSTs to the same link.
    headers: { "List-Unsubscribe": `<${link}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
  };
}

async function tripLanguageOf(db: pg.Pool, tripId: string): Promise<"he" | "en"> {
  const r = await db.query<{ language: string | null }>("SELECT companion_intro ->> 'language' AS language FROM control_plane.trips WHERE id = $1", [tripId]);
  return r.rows[0]?.language === "he" ? "he" : "en";
}

/**
 * Whether a person may still be addressed, as of now and through the trip the row was queued for: the SAME `reachPerson` and
 * `consentAllows` the preview uses, so the two cannot disagree. `skipped` is a person who can no longer be addressed at all (the account
 * is not active, the membership was revoked, or they no longer organize that trip), before any question of consent arises.
 */
async function personVerdict(db: pg.Pool, row: Pending, now: Date): Promise<"ok" | "opted_out" | "trip_running" | "skipped"> {
  const userId = row.user_id!;
  const rows = (await loadMemberships(db, [userId])).get(userId) ?? []; // active accounts, active memberships, trips not retired
  const audience = { kind: row.audience_kind, state: null, tripId: row.audience_trip_id };
  const reach = reachPerson(audience, rows, now, row.trip_id);
  if (!reach.ok) return reach.why === "trip_running" ? "trip_running" : "skipped";
  const channel = row.channel as PersonChannel;
  const facts = (await loadConsentFacts(db, [userId])).get(userId)![channel];
  return consentAllows(reach.path, facts) ? "ok" : "opted_out";
}

async function tripIsRunning(db: pg.Pool, tripId: string, now: Date): Promise<boolean> {
  const r = await db.query<{ lifecycle_state: string; start_date: string | null; end_date: string | null }>(
    `SELECT t.lifecycle_state, t.start_date::text AS start_date, t.end_date::text AS end_date FROM control_plane.trips t WHERE t.id = $1 AND ${NOT_RETIRED_SQL}`, [tripId]);
  const t = r.rows[0];
  // A trip we cannot find (or that was torn down) is treated as running: nothing is sent to it.
  return !t || phaseOf({ lifecycle: t.lifecycle_state, startDate: t.start_date, endDate: t.end_date }, now) === "active";
}

export async function runAnnouncementTick(deps: AnnouncementWorkerDeps): Promise<TickSummary> {
  const { db } = deps;
  const log = deps.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  const now = (deps.now ?? (() => new Date()))();
  const summary: TickSummary = { sent: 0, failed: 0, closed: 0, held: 0 };

  await db.query(
    `UPDATE control_plane.announcement_deliveries SET result = 'failed', updated_at = now()
      WHERE result = 'sending' AND updated_at < now() - make_interval(mins => $1)`, [CLAIM_STALE_MINUTES]);

  const rows = (await db.query<Pending>(
    `SELECT d.id, d.announcement_id, d.user_id, d.trip_id, d.channel, d.created_at, a.subject_en, a.subject_he, a.text_en, a.text_he,
            a.audience_kind, a.audience_trip_id
       FROM control_plane.announcement_deliveries d JOIN control_plane.announcements a ON a.id = d.announcement_id
      WHERE d.result = 'queued' AND a.state = 'sending' ORDER BY d.created_at, d.id LIMIT ${BATCH}`)).rows;

  const budget: Record<DeliveryChannel, number> = { ...RATE_PER_TICK };
  const close = async (id: string, result: DeliveryResult, sentAt = false) => {
    await db.query(
      `UPDATE control_plane.announcement_deliveries SET result = $2, updated_at = now(), sent_at = ${sentAt ? "now()" : "sent_at"} WHERE id = $1`, [id, result]);
  };

  for (const row of rows) {
    // 1. things that may have changed since the click: closed at any hour
    if (now.getTime() - row.created_at.getTime() > EXPIRE_AFTER_DAYS * 86_400_000) { await close(row.id, "expired"); summary.closed++; continue; }
    if (row.channel === "telegram_group") {
      if (await tripIsRunning(db, row.trip_id, now)) { await close(row.id, "trip_running"); summary.closed++; continue; }
      if (!(await ownerAllowsGroupPost(db, row.trip_id))) { await close(row.id, "opted_out"); summary.closed++; continue; }
    } else {
      const verdict = await personVerdict(db, row, now);
      if (verdict !== "ok") { await close(row.id, verdict); summary.closed++; continue; }
    }
    // Nothing can be sent without its sender: said so on the row, not silently left queued.
    const configured = row.channel === "email" ? Boolean(deps.mailer && deps.unsubscribe) : Boolean(deps.telegram);
    if (!configured) { await close(row.id, "not_configured"); summary.closed++; continue; }

    // 2. the trip's local daytime, and the channel's rate
    const zone = await zoneOf(deps, row.trip_id, now.getTime());
    if (!inDaytime(now, zone) || budget[row.channel] <= 0) { summary.held++; continue; }

    // 3. claim, resolve, send
    const claimed = await db.query("UPDATE control_plane.announcement_deliveries SET result = 'sending', updated_at = now() WHERE id = $1 AND result = 'queued'", [row.id]);
    if (claimed.rowCount !== 1) continue;
    budget[row.channel]--;
    try {
      const language = await tripLanguageOf(db, row.trip_id);
      const picked = pickLanguage(row, language);
      if (row.channel === "email") {
        const address = deps.addressFor ? await deps.addressFor(row.user_id!) : null;
        if (!address) { await close(row.id, "no_address"); summary.closed++; continue; }
        await deps.mailer!.send(emailMessage(picked, unsubscribeUrl(deps.unsubscribe!.origin, deps.unsubscribe!.secret, row.user_id!), address));
      } else if (row.channel === "telegram_dm") {
        const chat = (await resolveDmChats(db, [row.user_id!])).get(row.user_id!);
        if (!chat) { await close(row.id, "no_chat"); summary.closed++; continue; }
        await deps.telegram!.sendMessage({ chatId: chat, text: telegramText(picked, true) });
      } else {
        const groups = await resolveTripAudience(db, row.trip_id, "trip_group");
        if (groups.length === 0) { await close(row.id, "no_chat"); summary.closed++; continue; }
        for (const g of groups) await deps.telegram!.sendMessage({ chatId: g.chatId, text: telegramText(picked, false) });
      }
      await close(row.id, "sent", true);
      summary.sent++;
    } catch (error) {
      await close(row.id, "failed");
      summary.failed++;
      // The class of failure only: a provider's message can quote the address.
      log(structuredLog("warn", "announcement.delivery_failed", { channel: row.channel, safe_error_code: error instanceof Error ? error.name : "UNKNOWN" }));
    }
  }

  // An announcement with nothing left waiting is sent.
  await db.query(
    `UPDATE control_plane.announcements a SET state = 'sent', completed_at = now(), updated_at = now()
      WHERE a.state = 'sending' AND NOT EXISTS (SELECT 1 FROM control_plane.announcement_deliveries d WHERE d.announcement_id = a.id AND d.result IN ('queued', 'sending'))`);
  if (summary.sent + summary.failed + summary.closed > 0) log(structuredLog("info", "announcement.tick", { ...summary }));
  return summary;
}

/** Starts the loop in the API process (single process, as the outbox dispatcher: an overlap guard is enough). */
export function startAnnouncementWorker(getDeps: AnnouncementWorkerDeps | (() => AnnouncementWorkerDeps)): { stop(): void } {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    // A function is read at each tick, so a sender wired after the worker started (the Telegram bot) is used from the next tick on.
    const deps = typeof getDeps === "function" ? getDeps() : getDeps;
    runAnnouncementTick(deps)
      .catch((error) => (deps.log ?? ((l: string) => process.stderr.write(`${l}\n`)))(structuredLog("error", "announcement.worker_error", { safe_error_code: error instanceof Error ? error.name : "UNKNOWN" })))
      .finally(() => { running = false; });
  }, TICK_INTERVAL_MS);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}
