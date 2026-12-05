/**
 * `/v1/owner/announcements/*` (slice S6), mounted INSIDE the owner plugin by owner-routes.ts, so it inherits the host gate, the
 * credential rules and the CSRF rule of every other owner route (the page calls these routes and no others, AC-8):
 *
 *   read    GET   /announcements                    list, with delivery counts per channel and result
 *           GET   /announcements/consent            how many explicit product-news choices exist per channel (never who)
 *           GET   /announcements/:id                one announcement with its delivery counts
 *           GET   /announcements/:id/preview        recipient counts per channel, and what was left out and why (AC-11)
 *   act     POST  /announcements                    create a draft
 *           PATCH /announcements/:id                edit a draft (409 once it is not one)
 *           POST  /announcements/:id/test           send to the OWNER only (AC-15): the destination is read from the profile, never the request
 *           POST  /announcements/:id/send           send (409 once it is not a draft)
 *           PUT   /announcements/consent/:userId    turn ONE person's product news OFF (on a complaint). It can never turn anyone on.
 *
 * A read key on any `act` route is 403; no credential is 401; an unknown id is 404. The audit rows hold ids and counts, never an address,
 * a chat id or the text (AC-14). The announcement text is the owner's own writing and is served back to them, as the page needs it.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import type { Mailer } from "./mailer.js";
import { pageOf } from "./owner-queries.js";
import { emailMessage, pickLanguage, telegramText } from "./announcement-worker.js";
import {
  consentCounts, createDraft, deliveryCounts, EMPTY_FIELDS, getAnnouncement, listAnnouncements, parseDraft, planAnnouncement, readiness,
  setConsent, snapshotSend, tripExists, updateDraft, userExists, PERSON_CHANNELS,
  type AnnouncementEnv, type AnnouncementFields, type AnnouncementPlan, type PersonChannel,
} from "./announcements.js";
import type { OwnerAuditAction } from "./owner-auth.js";

/** What the announcements need from the deployment. Every field is optional on purpose: a missing one turns its channel off, loudly (409). */
export interface AnnouncementDeps {
  mailer?: Mailer;
  /** Where an address comes from. The control plane stores none; without this resolver every email recipient is "no address". */
  addressFor?: (userId: string) => Promise<string | null>;
  /** The organizer portal's origin and the key that signs unsubscribe links. Without both there is no email channel. */
  unsubscribe?: { secret: string; origin: string };
  telegram?: { sendMessage(params: { chatId: string; text: string }): Promise<void> };
  /** The owner's own destinations for a test send (the profile's `owner.announcements` block). */
  testDestination?: { email?: string; telegramChatId?: string };
  zoneFor?: (tripId: string) => Promise<string | null>;
}

interface Who { owner: { id: string }; via: "session" | "key"; keyId?: string }
type Guard = (request: FastifyRequest, reply: FastifyReply, need: "read" | "act" | "session", mutation: boolean) => Promise<Who | null>;

export interface AnnouncementRouteContext {
  scope: FastifyInstance;
  db: pg.Pool;
  deps: AnnouncementDeps;
  guard: Guard;
  audit: (action: OwnerAuditAction, ownerId: string | null, target: string, evidence?: Record<string, string | boolean | number>) => Promise<void>;
  now: () => number;
}

const bodyOf = (request: FastifyRequest): unknown => request.body;

export function previewBody(plan: AnnouncementPlan) {
  const channel = (p: NonNullable<AnnouncementPlan["email"]>) => ({ available: p.available, recipients: p.recipients.length, excluded: p.excluded });
  return {
    audience: { candidates: plan.candidates, excludedTripRunning: plan.excludedTripRunning, excludedNoSite: plan.excludedNoSite },
    ...(plan.email ? { email: channel(plan.email) } : {}),
    ...(plan.telegramDm ? { telegramDm: channel(plan.telegramDm) } : {}),
    ...(plan.group ? { group: { groups: plan.group.trips.length, excluded: plan.group.excluded } } : {}),
  };
}

export function registerAnnouncementRoutes(ctx: AnnouncementRouteContext): void {
  const { scope, db, deps, guard, audit, now } = ctx;
  const env = (): AnnouncementEnv => ({
    ...(deps.addressFor ? { addressFor: deps.addressFor } : {}),
    emailAvailable: Boolean(deps.mailer && deps.unsubscribe),
    telegramAvailable: Boolean(deps.telegram),
    now: new Date(now()),
  });
  const read = (who: Who, target: string) => audit("owner.read.announcements", who.owner.id, target, { via: who.via, ...(who.keyId ? { keyRef: who.keyId } : {}) });
  const evidence = (who: Who, extra: Record<string, string | boolean | number> = {}) => ({ via: who.via, ...(who.keyId ? { keyRef: who.keyId } : {}), ...extra });
  const idOf = (request: FastifyRequest) => String((request.params as { id?: unknown }).id ?? "");
  const fieldsOf = (a: { subjectEn: string; subjectHe: string; textEn: string; textHe: string; audience: AnnouncementFields["audience"]; channels: PersonChannel[]; groupPost: boolean }): AnnouncementFields => ({
    subjectEn: a.subjectEn, subjectHe: a.subjectHe, textEn: a.textEn, textHe: a.textHe, audience: a.audience, channels: a.channels, groupPost: a.groupPost,
  });

  scope.get("/v1/owner/announcements", async (request, reply) => {
    const who = await guard(request, reply, "read", false);
    if (!who) return reply;
    await read(who, "all_announcements");
    return listAnnouncements(db, pageOf((request.query ?? {}) as Record<string, unknown>));
  });

  scope.post("/v1/owner/announcements", async (request, reply) => {
    const who = await guard(request, reply, "act", true);
    if (!who) return reply;
    const parsed = parseDraft(bodyOf(request), EMPTY_FIELDS);
    if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
    if (parsed.value.audience.tripId && !(await tripExists(db, parsed.value.audience.tripId))) return reply.code(400).send({ error: "TRIP_NOT_FOUND" });
    const created = await createDraft(db, who.owner.id, parsed.value);
    await audit("owner.announcement.created", who.owner.id, created.id, evidence(who));
    return reply.code(201).send({ announcement: created });
  });

  scope.get("/v1/owner/announcements/consent", async (request, reply) => {
    const who = await guard(request, reply, "read", false);
    if (!who) return reply;
    await read(who, "consent_counts");
    return { consent: await consentCounts(db) };
  });

  scope.put("/v1/owner/announcements/consent/:userId", async (request, reply) => {
    const who = await guard(request, reply, "act", true);
    if (!who) return reply;
    const userId = String((request.params as { userId?: unknown }).userId ?? "");
    const body = (request.body && typeof request.body === "object" ? request.body : {}) as Record<string, unknown>;
    if (typeof body.channel !== "string" || !(PERSON_CHANNELS as readonly string[]).includes(body.channel)) return reply.code(400).send({ error: "INVALID_CHANNEL" });
    // Consent is the person's own to give: an owner can only switch product news OFF for someone, never on.
    if (body.status !== "out") return reply.code(400).send({ error: "ONLY_OPT_OUT_ALLOWED" });
    if (!(await userExists(db, userId))) return reply.code(404).send({ error: "USER_NOT_FOUND" });
    await setConsent(db, userId, body.channel as PersonChannel, "out", "owner");
    await audit("owner.announcement.consent_out", who.owner.id, userId, evidence(who, { channel: body.channel }));
    return { ok: true };
  });

  scope.get("/v1/owner/announcements/:id", async (request, reply) => {
    const who = await guard(request, reply, "read", false);
    if (!who) return reply;
    const announcement = await getAnnouncement(db, idOf(request));
    if (!announcement) return reply.code(404).send({ error: "ANNOUNCEMENT_NOT_FOUND" });
    await read(who, announcement.id);
    return { announcement, deliveries: (await deliveryCounts(db, [announcement.id])).get(announcement.id) ?? { email: {}, telegram_dm: {}, telegram_group: {} } };
  });

  scope.patch("/v1/owner/announcements/:id", async (request, reply) => {
    const who = await guard(request, reply, "act", true);
    if (!who) return reply;
    const current = await getAnnouncement(db, idOf(request));
    if (!current) return reply.code(404).send({ error: "ANNOUNCEMENT_NOT_FOUND" });
    if (current.state !== "draft") return reply.code(409).send({ error: "NOT_A_DRAFT" });
    const parsed = parseDraft(bodyOf(request), fieldsOf(current));
    if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
    if (parsed.value.audience.tripId && !(await tripExists(db, parsed.value.audience.tripId))) return reply.code(400).send({ error: "TRIP_NOT_FOUND" });
    const updated = await updateDraft(db, current.id, parsed.value);
    if (!updated) return reply.code(409).send({ error: "NOT_A_DRAFT" });
    await audit("owner.announcement.updated", who.owner.id, updated.id, evidence(who));
    return { announcement: updated };
  });

  scope.get("/v1/owner/announcements/:id/preview", async (request, reply) => {
    const who = await guard(request, reply, "read", false);
    if (!who) return reply;
    const announcement = await getAnnouncement(db, idOf(request));
    if (!announcement) return reply.code(404).send({ error: "ANNOUNCEMENT_NOT_FOUND" });
    await read(who, announcement.id);
    return { ...previewBody(await planAnnouncement(db, fieldsOf(announcement), env())), readiness: readiness(fieldsOf(announcement)) };
  });

  scope.post("/v1/owner/announcements/:id/test", async (request, reply) => {
    const who = await guard(request, reply, "act", true);
    if (!who) return reply;
    const announcement = await getAnnouncement(db, idOf(request));
    if (!announcement) return reply.code(404).send({ error: "ANNOUNCEMENT_NOT_FOUND" });
    const body = (request.body && typeof request.body === "object" ? request.body : {}) as Record<string, unknown>;
    // The request chooses WHICH channels and WHICH language, never where: the destination is the owner's own, from the profile.
    const wanted = body.channels === undefined ? announcement.channels : body.channels;
    if (!Array.isArray(wanted) || !wanted.every((c) => typeof c === "string" && (PERSON_CHANNELS as readonly string[]).includes(c)) || wanted.length === 0) {
      return reply.code(400).send({ error: "INVALID_CHANNELS" });
    }
    const language = body.language === "he" ? "he" : "en";
    if (!announcement.textEn.trim() && !announcement.textHe.trim()) return reply.code(400).send({ error: "TEXT_REQUIRED" });
    const picked = pickLanguage({ subject_en: announcement.subjectEn, subject_he: announcement.subjectHe, text_en: announcement.textEn, text_he: announcement.textHe }, language);
    const results: Record<string, "sent" | "failed" | "not_configured"> = {};
    for (const channel of wanted as PersonChannel[]) {
      try {
        if (channel === "email") {
          const to = deps.testDestination?.email;
          if (!deps.mailer || !deps.unsubscribe || !to) { results.email = "not_configured"; continue; }
          await deps.mailer.send(emailMessage({ ...picked, subject: `[Test] ${picked.subject}` }, `${deps.unsubscribe.origin.replace(/\/$/, "")}/v1/news/unsubscribe`, to));
        } else {
          const chatId = deps.testDestination?.telegramChatId;
          if (!deps.telegram || !chatId) { results.telegram_dm = "not_configured"; continue; }
          await deps.telegram.sendMessage({ chatId, text: `[Test]\n${telegramText(picked, true)}` });
        }
        results[channel] = "sent";
      } catch {
        results[channel] = "failed";
      }
    }
    await audit("owner.announcement.test_sent", who.owner.id, announcement.id, evidence(who, Object.fromEntries(Object.entries(results).map(([c, r]) => [`${c}_result`, r]))));
    if (Object.values(results).every((r) => r === "not_configured")) return reply.code(409).send({ error: "TEST_DESTINATION_NOT_CONFIGURED", results });
    return { results };
  });

  scope.post("/v1/owner/announcements/:id/send", async (request, reply) => {
    const who = await guard(request, reply, "act", true);
    if (!who) return reply;
    const announcement = await getAnnouncement(db, idOf(request));
    if (!announcement) return reply.code(404).send({ error: "ANNOUNCEMENT_NOT_FOUND" });
    if (announcement.state !== "draft") return reply.code(409).send({ error: "NOT_A_DRAFT" });
    const fields = fieldsOf(announcement);
    const notReady = readiness(fields);
    if (notReady) return reply.code(400).send({ error: notReady });
    const environment = env();
    // A channel the deployment cannot send on is refused here, not queued to die: the owner learns it now.
    if (fields.channels.includes("email") && !environment.emailAvailable) return reply.code(409).send({ error: "CHANNEL_UNAVAILABLE", channel: "email" });
    if ((fields.channels.includes("telegram_dm") || fields.groupPost) && !environment.telegramAvailable) return reply.code(409).send({ error: "CHANNEL_UNAVAILABLE", channel: "telegram" });
    const plan = await planAnnouncement(db, fields, environment);
    const result = await snapshotSend(db, announcement.id, plan);
    if (!result.ok) return reply.code(409).send({ error: result.error });
    await audit("owner.announcement.sent", who.owner.id, announcement.id, evidence(who, { email: result.counts.email, telegram_dm: result.counts.telegramDm, telegram_group: result.counts.telegramGroup }));
    return reply.code(202).send({ queued: result.counts, state: result.counts.email + result.counts.telegramDm + result.counts.telegramGroup === 0 ? "sent" : "sending" });
  });
}
