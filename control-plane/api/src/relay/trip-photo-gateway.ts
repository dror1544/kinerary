/**
 * The relay's way to a trip's site for photos (docs/specs/sprint-9/x-trip-photos-and-moments.md, Part B): through the runtime
 * gateway, which reaches the trip with the trip's OWN key (docs/specs/sprint-9/597-per-gateway-and-per-trip-keys.md, K2). The relay
 * holds the control-plane exchange key, as the portal and the group-line poller do, sends it to the gateway's origin and nowhere
 * else, and never sees a trip's key. For Telegram it never names a username: it sends the sender's Telegram id and the site maps it.
 * A WhatsApp sender has no Telegram id, so the relay sends the username its own control plane linked them to, and the site checks it.
 *
 *   POST <runtimeOrigin>/internal/t/<trip>/photos         one photo (bytes in base64, JSON)
 *   GET  <runtimeOrigin>/internal/t/<trip>/photo-settings the two organizer settings and whether the group was told
 *   POST <runtimeOrigin>/internal/t/<trip>/photo-notice   the group was told
 *
 * And, for the Telegram identity link (docs/specs/sprint-9/x-telegram-identity-link.md), the same client reaches three more gateway routes:
 *   PUT    <runtimeOrigin>/internal/t/<trip>/participants/<username>/telegram   set the traveller's Telegram id, only where it is empty
 *   DELETE <runtimeOrigin>/internal/t/<trip>/participants/<username>/telegram   clear it, only if it still equals the id sent
 *   POST   <runtimeOrigin>/internal/t/<trip>/photos/credit                      move guest photos to the person who just claimed
 *
 * Every answer is classified, never thrown: a photo save is `saved`, `refused` (the site said no; retrying cannot change it) or
 * `unreachable` (a network failure, a timeout or a 5xx; retrying may). That split is what keeps the retry bounded and honest.
 */
import { structuredLog } from "../redaction.js";

export type MomentMode = "ask_in_chat" | "organizer_draft" | "publish";

/** A participant as the SITE maps them by Telegram id: the one definition of "someone on the trip" a photo is attributed by. */
export interface SiteParticipant {
  telegramId: string;
  username: string;
  name: string | null;
  nameEn: string | null;
}

/** What the site says about this trip's photos. Anything not exactly `true` reads as false; an unknown mode as organizer_draft. */
export interface SitePhotoSettings {
  photosSwitch: boolean;
  momentsSwitch: boolean;
  autosave: boolean;
  mode: MomentMode;
  noticePending: boolean;
  participants: SiteParticipant[];
}

export interface PhotoToSave {
  /** The sender's platform id (a Telegram user id), or null when the platform did not say. */
  sender: string | null;
  /**
   * WhatsApp only: the participant the control plane linked the sender to, in place of a Telegram id (a WhatsApp sender has none).
   * The site checks it against its own users and files an unknown name as a guest, exactly as it does an unknown Telegram id.
   */
  senderUsername?: string | null;
  /**
   * WhatsApp, sender not linked to a member: who WhatsApp says sent it. `senderRef` is the relay's stable anonymous id for the
   * sender; the name and the number are for the trip's organizers to identify them once (x-whatsapp-photo-senders). The number is
   * never logged here and the site shows it to organizers only.
   */
  senderRef?: string;
  senderName?: string;
  senderPhone?: string;
  /** What the sender wrote with the photo, when it was not addressed to the assistant. The site cleans and caps it. */
  caption?: string;
  /** Chat id and message id: the site's idempotency key. */
  messageKey: string;
  /** `auto` is automatic saving; `requested` is somebody asking. The site enforces the setting against `auto`. */
  mode: "auto" | "requested";
  sentAtMs: number;
  mime: string;
  bytes: Buffer;
}

export type SaveOutcome =
  | { kind: "saved"; photoId: string; duplicate: boolean; guest: boolean }
  | { kind: "refused"; status: number; error: string }
  | { kind: "unreachable"; reason: string };

export type CaptionOutcome = { kind: "ok"; updated: number } | { kind: "refused"; status: number; error: string } | { kind: "unreachable"; reason: string };

/**
 * The site's answer to a refused or unavailable write, as one fixed word (derived from the HTTP status and the error code, never the
 * body, never an id), so a log line can say why without carrying anything the site wrote. `other` is every code not named here.
 */
export type SiteIdentityWhy = "invalid_telegram_id" | "organizer_not_claimable" | "user_not_found" | "other";

/** What the site said to a write of a traveller's Telegram id (x-telegram-identity-link). Never carries the id. */
export type SiteIdentityWrite =
  /** `unchanged`: the site already held exactly this id for this traveller, so THIS call wrote nothing and must undo nothing. */
  | { kind: "ok"; unchanged?: true }
  /** Someone else holds the id, or the traveller already has one: nobody is written. */
  | { kind: "taken" }
  /** The trip's site has not got the switch (it reads it at boot): not a refusal of this person, and nothing to retry until the rollout. */
  | { kind: "feature_off" }
  /** The traveller is an organizer, or the site refuses them for another fixed reason. */
  | { kind: "refused"; why?: SiteIdentityWhy }
  /** An older site, or a gateway that has no such route: 404. The feature does nothing there. */
  | { kind: "unavailable"; why?: SiteIdentityWhy }
  /** A network failure, a timeout, a 5xx: the write may or may not have happened; the caller must not assume either. */
  | { kind: "unreachable"; reason: string };

export interface TripPhotoGateway {
  settings(tripId: string): Promise<SitePhotoSettings | null>;
  /** Sets the traveller's Telegram id on the site, only where it is empty (the first write of a claim). Optional like `captionPhotos`. */
  setTelegramId?(tripId: string, username: string, telegramId: string): Promise<SiteIdentityWrite>;
  /** Clears it, only if the site still holds exactly this id (Release, and the undo of a claim whose second write failed). */
  clearTelegramId?(tripId: string, username: string, telegramId: string): Promise<SiteIdentityWrite & { cleared?: boolean }>;
  /** Moves the guest-owned photos among `photoIds` to `username`. The count the site moved, or null when it could not be asked. */
  creditPhotos?(tripId: string, username: string, photoIds: string[]): Promise<{ kind: "ok"; credited: number } | { kind: "none" }>;
  /**
   * Puts a caption on photos already saved from the chat, by their message keys, only where they have none. Optional: a gateway
   * without it leaves a caption said after the save unsaved (the relay then says so).
   */
  captionPhotos?(tripId: string, messageKeys: string[], caption: string): Promise<CaptionOutcome>;
  savePhoto(tripId: string, photo: PhotoToSave): Promise<SaveOutcome>;
  ackNotice(tripId: string): Promise<boolean>;
}

type CallAnswer = { ok: true; status: number; json: unknown } | { ok: false; unreachable: true; reason: string };

const SETTINGS_TIMEOUT_MS = 5_000;
const SAVE_TIMEOUT_MS = 30_000;
const ANSWER_MAX_BYTES = 64 * 1024;

export interface HttpTripPhotoGatewayOptions {
  runtimeOrigin: string;
  exchangeKey: string;
  fetchImpl?: typeof fetch;
  log?: (line: string) => void;
}

function readParticipants(value: unknown): SiteParticipant[] {
  if (!Array.isArray(value)) return [];
  const out: SiteParticipant[] = [];
  for (const entry of value.slice(0, 200)) {
    if (typeof entry !== "object" || entry === null) continue;
    const row = entry as Record<string, unknown>;
    if (typeof row.telegram_id !== "string" || !/^\d{1,20}$/.test(row.telegram_id) || typeof row.username !== "string" || !row.username) continue;
    out.push({
      telegramId: row.telegram_id,
      username: row.username.slice(0, 64),
      name: typeof row.name === "string" ? row.name.slice(0, 80) : null,
      nameEn: typeof row.name_en === "string" ? row.name_en.slice(0, 80) : null,
    });
  }
  return out;
}

export class HttpTripPhotoGateway implements TripPhotoGateway {
  private readonly origin: string;
  private readonly fetchImpl: typeof fetch;
  private readonly log: (line: string) => void;

  constructor(private readonly options: HttpTripPhotoGatewayOptions) {
    this.origin = options.runtimeOrigin.replace(/\/$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.log = options.log ?? (() => {});
  }

  private url(tripId: string, route: string): string {
    return `${this.origin}/internal/t/${encodeURIComponent(tripId)}/${route}`;
  }

  /** One request, answer read no further than a small cap. A redirect is never followed: the key rides this request. */
  private async call(tripId: string, route: string, init: { method: "GET" | "POST" | "PUT" | "DELETE"; body?: unknown; timeoutMs: number }): Promise<CallAnswer> {
    let response: Response;
    try {
      response = await this.fetchImpl(this.url(tripId, route), {
        method: init.method,
        redirect: "manual",
        signal: AbortSignal.timeout(init.timeoutMs),
        headers: {
          "x-api-key": this.options.exchangeKey,
          accept: "application/json",
          ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      });
    } catch (error) {
      return { ok: false, unreachable: true, reason: error instanceof Error && error.name === "TimeoutError" ? "TIMEOUT" : "NETWORK" };
    }
    let text = "";
    try {
      const declared = Number(response.headers.get("content-length"));
      if (Number.isFinite(declared) && declared > ANSWER_MAX_BYTES) {
        await response.body?.cancel().catch(() => {});
      } else {
        text = (await response.text()).slice(0, ANSWER_MAX_BYTES);
      }
    } catch {
      return { ok: false, unreachable: true, reason: "NETWORK" };
    }
    let json: unknown = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* a non-JSON answer is read by its status alone */ }
    if (response.status >= 300 && response.status < 400) return { ok: true, status: 502, json: { error: "UPSTREAM_REDIRECT" } };
    return { ok: true, status: response.status, json };
  }

  async settings(tripId: string): Promise<SitePhotoSettings | null> {
    const answer = await this.call(tripId, "photo-settings", { method: "GET", timeoutMs: SETTINGS_TIMEOUT_MS });
    if (!answer.ok || answer.status !== 200 || typeof answer.json !== "object" || answer.json === null) {
      this.log(structuredLog("warn", "relay.photo_settings_unreadable", { reason: answer.ok ? `HTTP_${answer.status}` : answer.reason }));
      return null;
    }
    const body = answer.json as Record<string, unknown>;
    const mode = body.moment_capture_mode;
    return {
      photosSwitch: body.chat_photos_to_album === true,
      momentsSwitch: body.trip_moments_capture === true,
      // The setting reads as ON only when the site says exactly true: a body that does not say is "do not save".
      autosave: body.group_photo_autosave === true,
      // The most restrictive mode for anything unrecognised (the site's own rule): nothing reaches the chat or the site unreviewed.
      mode: mode === "ask_in_chat" || mode === "publish" || mode === "organizer_draft" ? mode : "organizer_draft",
      noticePending: body.autosave_notice_pending === true,
      participants: readParticipants(body.participants),
    };
  }

  async savePhoto(tripId: string, photo: PhotoToSave): Promise<SaveOutcome> {
    const answer = await this.call(tripId, "photos", {
      method: "POST",
      timeoutMs: SAVE_TIMEOUT_MS,
      body: {
        tripId,
        sender: photo.sender,
        ...(photo.senderUsername ? { senderUsername: photo.senderUsername } : {}),
        ...(photo.senderRef ? { senderRef: photo.senderRef } : {}),
        ...(photo.senderName ? { senderName: photo.senderName } : {}),
        ...(photo.senderPhone ? { senderPhone: photo.senderPhone } : {}),
        ...(photo.caption ? { caption: photo.caption } : {}),
        messageKey: photo.messageKey,
        mode: photo.mode,
        sentAt: new Date(photo.sentAtMs).toISOString(),
        mime: photo.mime,
        data: photo.bytes.toString("base64"),
      },
    });
    if (!answer.ok) return { kind: "unreachable", reason: answer.reason };
    const body = (typeof answer.json === "object" && answer.json !== null ? answer.json : {}) as Record<string, unknown>;
    if (answer.status === 200 && body.ok === true) {
      const saved = (typeof body.photo === "object" && body.photo !== null ? body.photo : {}) as Record<string, unknown>;
      if (typeof saved.id === "string" && saved.id) {
        return { kind: "saved", photoId: saved.id, duplicate: body.duplicate === true, guest: saved.guest === true };
      }
      return { kind: "refused", status: 200, error: "ANSWER_HAS_NO_PHOTO_ID" };
    }
    // A server fault, the gateway's 502/503/504 or its timeout: the site may be back in a minute.
    if (answer.status >= 500 || answer.status === 408 || answer.status === 429) return { kind: "unreachable", reason: `HTTP_${answer.status}` };
    const error = typeof body.error === "string" ? body.error.slice(0, 60) : `HTTP_${answer.status}`;
    return { kind: "refused", status: answer.status, error };
  }

  async captionPhotos(tripId: string, messageKeys: string[], caption: string): Promise<CaptionOutcome> {
    const answer = await this.call(tripId, "photo-captions", { method: "POST", timeoutMs: SETTINGS_TIMEOUT_MS, body: { tripId, messageKeys, caption } });
    if (!answer.ok) return { kind: "unreachable", reason: answer.reason };
    const body = (typeof answer.json === "object" && answer.json !== null ? answer.json : {}) as Record<string, unknown>;
    if (answer.status === 200 && body.ok === true) return { kind: "ok", updated: typeof body.updated === "number" ? body.updated : 0 };
    if (answer.status >= 500 || answer.status === 408 || answer.status === 429) return { kind: "unreachable", reason: `HTTP_${answer.status}` };
    return { kind: "refused", status: answer.status, error: typeof body.error === "string" ? body.error.slice(0, 60) : `HTTP_${answer.status}` };
  }

  private identityWrite(answer: CallAnswer): SiteIdentityWrite & { cleared?: boolean } {
    if (!answer.ok) return { kind: "unreachable", reason: answer.reason };
    const body = (typeof answer.json === "object" && answer.json !== null ? answer.json : {}) as Record<string, unknown>;
    if (answer.status === 200 && body.ok === true) {
      return { kind: "ok", ...(body.unchanged === true ? { unchanged: true as const } : {}), ...(typeof body.cleared === "boolean" ? { cleared: body.cleared } : {}) };
    }
    if (answer.status === 404) return { kind: "unavailable", why: body.error === "user_not_found" ? "user_not_found" : "other" };
    if (answer.status === 409 && (body.error === "already_linked" || body.error === "telegram_id_taken")) return { kind: "taken" };
    if (answer.status === 409 && body.error === "feature_off") return { kind: "feature_off" };
    if (answer.status === 409 || answer.status === 403 || answer.status === 400) {
      const why: SiteIdentityWhy = answer.status === 400 && body.error === "invalid_telegram_id" ? "invalid_telegram_id"
        : answer.status === 403 && body.error === "organizer_not_claimable" ? "organizer_not_claimable" : "other";
      return { kind: "refused", why };
    }
    return { kind: "unreachable", reason: `HTTP_${answer.status}` };
  }

  async setTelegramId(tripId: string, username: string, telegramId: string): Promise<SiteIdentityWrite> {
    const answer = await this.call(tripId, `participants/${encodeURIComponent(username)}/telegram`, { method: "PUT", timeoutMs: SETTINGS_TIMEOUT_MS, body: { telegramId } });
    const write = this.identityWrite(answer);
    return write.kind === "ok" ? { kind: "ok", ...(write.unchanged ? { unchanged: true as const } : {}) } : write;
  }

  async clearTelegramId(tripId: string, username: string, telegramId: string): Promise<SiteIdentityWrite & { cleared?: boolean }> {
    const answer = await this.call(tripId, `participants/${encodeURIComponent(username)}/telegram`, { method: "DELETE", timeoutMs: SETTINGS_TIMEOUT_MS, body: { telegramId } });
    return this.identityWrite(answer);
  }

  async creditPhotos(tripId: string, username: string, photoIds: string[]): Promise<{ kind: "ok"; credited: number } | { kind: "none" }> {
    const ids = photoIds.filter((id) => /^[A-Za-z0-9_-]{1,64}$/.test(id)).slice(0, 50);
    if (ids.length === 0) return { kind: "none" };
    const answer = await this.call(tripId, "photos/credit", { method: "POST", timeoutMs: SETTINGS_TIMEOUT_MS, body: { username, photoIds: ids } });
    const body = answer.ok && typeof answer.json === "object" && answer.json !== null ? answer.json as Record<string, unknown> : {};
    if (answer.ok && answer.status === 200 && body.ok === true && typeof body.credited === "number") return { kind: "ok", credited: body.credited };
    return { kind: "none" };
  }

  async ackNotice(tripId: string): Promise<boolean> {
    const answer = await this.call(tripId, "photo-notice", { method: "POST", timeoutMs: SETTINGS_TIMEOUT_MS, body: { tripId } });
    return answer.ok && answer.status === 200;
  }
}
