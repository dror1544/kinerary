/**
 * The relay's way to a trip's web chat room: through the runtime gateway, which reaches the trip with the trip's OWN key
 * (docs/specs/sprint-9/597-per-gateway-and-per-trip-keys.md). The relay holds the control-plane exchange key, as the portal and
 * the photo gateway do (`trip-photo-gateway.ts`, whose shape this copies), sends it to the gateway's origin and nowhere else, and
 * never sees a trip's key. Nothing here knows a username: the site names its own members.
 *
 *   GET   <runtimeOrigin>/internal/t/<trip>/chat/pending?after&wait   the long-poll (up to 25 s)
 *   POST  <runtimeOrigin>/internal/t/<trip>/chat/ack                  {seq, read_attachments?}
 *   POST  <runtimeOrigin>/internal/t/<trip>/chat/state                {seq, relay_state}  expired | answered | unanswered, and `delivered` for a
 *                                                                      forwarded switch-off row only (local -> delivered, D11)
 *   POST  <runtimeOrigin>/internal/t/<trip>/chat/messages             {text, request_id, reply_to_seq?, conversation_id?}  (S3: a private turn's answer)
 *   POST  <runtimeOrigin>/internal/t/<trip>/chat/images               {request_id, png_base64, reply_to_seq?, map?}  a companion picture, and the places behind it (#879)
 *   PATCH <runtimeOrigin>/internal/t/<trip>/chat/messages/<seq>       {text, conversation_id?}
 *   POST  <runtimeOrigin>/internal/t/<trip>/chat/typing               {seconds}
 *   POST  <runtimeOrigin>/internal/t/<trip>/chat/status               {key: "checking", seconds} | {key: null}  the room's status line
 *   GET   <runtimeOrigin>/internal/t/<trip>/chat/media/<id>           one attachment's bytes (S7), binary, at most 25 MB
 *
 * The routes are the site's (`server/trip-chat.js`, `registerInternalRoutes`) behind the gateway's `tripChatRoute`; this file
 * does not change them (the gateway passes `relay_state` through unchecked: it allow-lists the fields, not the values). Every answer is CLASSIFIED, never thrown:
 *
 *   ok           2xx with a JSON object
 *   feature_off  409 `feature_off`: the site says the switch is off for this trip
 *   absent       the route is not there: a 404 with no JSON error, or a 2xx that is not JSON (a site built before the chat)
 *   refused      the site (or the gateway) said no; retrying the same request cannot change it
 *   unreachable  a network failure, a timeout, a 5xx/408/429, a body cut short or over its cap: retrying may help
 *
 * A BODY THAT DOES NOT END WITHIN ITS CAP IS `unreachable`, never an empty page: a truncated long-poll answer read as "no
 * messages" would advance a cursor past rows nobody saw.
 */
import { structuredLog } from "../../redaction.js";
import type { MapPlace } from "../../map-snapshot.js";

/** The request ids the site accepts (`NONCE_PATTERN` in server/trip-chat.js). */
export const REQUEST_ID = /^[A-Za-z0-9_.:-]{1,64}$/;

export type WebCall =
  | { kind: "ok"; status: number; body: Record<string, unknown> }
  | { kind: "feature_off" }
  | { kind: "absent" }
  | { kind: "refused"; status: number; error: string; body: Record<string, unknown> }
  | { kind: "unreachable"; reason: "TIMEOUT" | "NETWORK" | "UPSTREAM" | "TRUNCATED" | "ABORTED" };

/** One attachment fetched (S7): the bytes and the type the site sniffed. Anything else is a failure with a reason code and no detail. */
export type WebMedia =
  | { kind: "ok"; bytes: Buffer; mime: string }
  | { kind: "failed"; reason: "NOT_FOUND" | "TOO_LARGE" | "TIMEOUT" | "NETWORK" | "REFUSED" | "UPSTREAM" };

/** The ids the site gives a file (`ATTACHMENT_ID` in server/trip-chat.js). */
export const ATTACHMENT_ID = /^[0-9a-f]{32}$/;
/** The most a companion picture may be (`COMPANION_IMAGE_MAX_BYTES` in server/trip-chat.js). */
export const COMPANION_IMAGE_MAX_BYTES = 2 * 1024 * 1024;
/** The site's upload cap, and so the most a media answer can be. */
export const MEDIA_MAX_BYTES = 25 * 1024 * 1024;

export interface WebRoomClient {
  pending(tripId: string, after: number, waitSeconds: number, signal?: AbortSignal): Promise<WebCall>;
  /** `readAttachments`: the ids of the files this relay took in for the row; sent only when there are some (a site from before S7 refuses an unknown field). */
  ack(tripId: string, seq: number, readAttachments?: readonly string[]): Promise<WebCall>;
  media(tripId: string, id: string, maxBytes: number): Promise<WebMedia>;
  state(tripId: string, seq: number, relayState: "expired" | "answered" | "unanswered" | "delivered"): Promise<WebCall>;
  /**
   * `conversationId`: the private conversation the message answers a turn of. It always rides with `replyToSeq` (the turn), which the site checks it
   * against; a message with a conversation and no turn is refused here and never sent.
   */
  send(tripId: string, message: { text: string; requestId: string; replyToSeq?: number; conversationId?: number }): Promise<WebCall>;
  /** A picture the companion made (the map snapshot), as its own companion row. Optional: a test fake from before it may leave it out. */
  image?(tripId: string, picture: { png: Buffer; requestId: string; replyToSeq?: number; map?: { places: readonly MapPlace[] } }): Promise<WebCall>;
  /** `conversationId`: the conversation the edited row is in (the site refuses an edit whose conversation is not the row's own). */
  edit(tripId: string, seq: number, text: string, conversationId?: number): Promise<WebCall>;
  typing(tripId: string, seconds: number): Promise<WebCall>;
  /**
   * The room's status line ("the companion is checking"): `key` null clears it. Optional: a test fake from before it may leave it out,
   * and a site from before it answers `absent`, which the relay treats as "no status line here", never as a failed turn.
   */
  status?(tripId: string, key: "checking" | null, seconds?: number): Promise<WebCall>;
}

/** The gateway holds a long-poll for the wait plus its own grace (10 s); this outlives both, so the gateway's answer is what ends it. */
const POLL_MARGIN_MS = 15_000;
const SMALL_TIMEOUT_MS = 8_000;
const SEND_TIMEOUT_MS = 15_000;
/** The site's page is bounded by 200 KB and the gateway's answer cap is 256 KB. */
const PENDING_ANSWER_MAX_BYTES = 300 * 1024;
const SMALL_ANSWER_MAX_BYTES = 8 * 1024;
/** The gateway gives the site 30 s for a file; this outlives that so the gateway's answer is what ends it. */
const MEDIA_TIMEOUT_MS = 40_000;

export interface HttpWebRoomClientOptions {
  runtimeOrigin: string;
  exchangeKey: string;
  fetchImpl?: typeof fetch;
  log?: (line: string) => void;
}

export class HttpWebRoomClient implements WebRoomClient {
  private readonly origin: string;
  private readonly fetchImpl: typeof fetch;
  private readonly log: (line: string) => void;

  constructor(private readonly options: HttpWebRoomClientOptions) {
    this.origin = options.runtimeOrigin.replace(/\/$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.log = options.log ?? (() => {});
  }

  private url(tripId: string, route: string): string {
    return `${this.origin}/internal/t/${encodeURIComponent(tripId)}/chat/${route}`;
  }

  /** Reads the body up to `max` bytes; null when it is longer (or its length is declared longer). */
  private async readCapped(response: Response, max: number): Promise<string | null> {
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > max) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    const reader = response.body?.getReader();
    if (!reader) return "";
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString("utf8");
  }

  /** One request; the key rides it, so a redirect is never followed. */
  private async call(
    tripId: string,
    route: string,
    init: { method: "GET" | "POST" | "PATCH"; body?: unknown; timeoutMs: number; answerMax: number; signal?: AbortSignal },
  ): Promise<WebCall> {
    let response: Response;
    try {
      response = await this.fetchImpl(this.url(tripId, route), {
        method: init.method,
        redirect: "manual",
        signal: init.signal ? AbortSignal.any([AbortSignal.timeout(init.timeoutMs), init.signal]) : AbortSignal.timeout(init.timeoutMs),
        headers: {
          "x-api-key": this.options.exchangeKey,
          accept: "application/json",
          ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      });
    } catch (error) {
      if (init.signal?.aborted) return { kind: "unreachable", reason: "ABORTED" };
      return { kind: "unreachable", reason: error instanceof Error && error.name === "TimeoutError" ? "TIMEOUT" : "NETWORK" };
    }
    let text: string | null;
    try {
      text = await this.readCapped(response, init.answerMax);
    } catch (error) {
      if (init.signal?.aborted) return { kind: "unreachable", reason: "ABORTED" };
      return { kind: "unreachable", reason: error instanceof Error && error.name === "TimeoutError" ? "TIMEOUT" : "NETWORK" };
    }
    if (text === null) return { kind: "unreachable", reason: "TRUNCATED" };
    if (response.status >= 300 && response.status < 400) return { kind: "refused", status: 502, error: "UPSTREAM_REDIRECT", body: {} };
    let json: Record<string, unknown> | null = null;
    try {
      const parsed: unknown = text ? JSON.parse(text) : null;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) json = parsed as Record<string, unknown>;
    } catch { /* a non-JSON answer is read by its status alone */ }
    const status = response.status;
    if (status >= 200 && status < 300) return json ? { kind: "ok", status, body: json } : { kind: "absent" };
    if (status >= 500 || status === 408 || status === 429) return { kind: "unreachable", reason: "UPSTREAM" };
    const error = typeof json?.error === "string" ? json.error.slice(0, 60) : "";
    if (status === 409 && error === "feature_off") return { kind: "feature_off" };
    // A 404 with no JSON error is the route being absent (a site from before the chat, or the gateway's own bodiless 404);
    // a 404 that says `not_found` / `reply_to_not_found` is the site answering about a row.
    if (status === 404 && !error) return { kind: "absent" };
    return { kind: "refused", status, error: error || `HTTP_${status}`, body: json ?? {} };
  }

  pending(tripId: string, after: number, waitSeconds: number, signal?: AbortSignal): Promise<WebCall> {
    const wait = Math.max(0, Math.min(25, Math.trunc(waitSeconds)));
    return this.call(tripId, `pending?after=${Math.max(0, Math.trunc(after))}&wait=${wait}`, {
      method: "GET", timeoutMs: wait * 1000 + POLL_MARGIN_MS + 10_000, answerMax: PENDING_ANSWER_MAX_BYTES, ...(signal ? { signal } : {}),
    });
  }

  ack(tripId: string, seq: number, readAttachments?: readonly string[]): Promise<WebCall> {
    const read = (readAttachments ?? []).filter((id) => ATTACHMENT_ID.test(id));
    return this.call(tripId, "ack", { method: "POST", body: read.length ? { seq, read_attachments: read } : { seq }, timeoutMs: SMALL_TIMEOUT_MS, answerMax: SMALL_ANSWER_MAX_BYTES });
  }

  /**
   * One file's bytes through the gateway's media route. Never throws and never returns a partial body: a file longer than `maxBytes`
   * (declared or actual), a cut-off stream, a redirect or any non-200 is a failure the caller logs by its reason code alone.
   */
  async media(tripId: string, id: string, maxBytes: number): Promise<WebMedia> {
    if (!ATTACHMENT_ID.test(id)) return { kind: "failed", reason: "NOT_FOUND" };
    const limit = Math.min(maxBytes, MEDIA_MAX_BYTES);
    let response: Response;
    try {
      response = await this.fetchImpl(this.url(tripId, `media/${id}`), {
        method: "GET", redirect: "manual", signal: AbortSignal.timeout(MEDIA_TIMEOUT_MS),
        headers: { "x-api-key": this.options.exchangeKey, accept: "*/*" },
      });
    } catch (error) {
      return { kind: "failed", reason: error instanceof Error && error.name === "TimeoutError" ? "TIMEOUT" : "NETWORK" };
    }
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => {});
      if (response.status === 404) return { kind: "failed", reason: "NOT_FOUND" };
      if (response.status === 401 || response.status === 403) return { kind: "failed", reason: "REFUSED" };
      return { kind: "failed", reason: "UPSTREAM" };
    }
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > limit) {
      await response.body?.cancel().catch(() => {});
      return { kind: "failed", reason: "TOO_LARGE" };
    }
    try {
      const reader = response.body?.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        if (!reader) break;
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > limit) { await reader.cancel().catch(() => {}); return { kind: "failed", reason: "TOO_LARGE" }; }
        chunks.push(value);
      }
      const bytes = Buffer.concat(chunks);
      if (Number.isFinite(declared) && declared !== bytes.length) return { kind: "failed", reason: "NETWORK" };
      return { kind: "ok", bytes, mime: (response.headers.get("content-type") ?? "application/octet-stream").split(";")[0]!.trim().toLowerCase() };
    } catch (error) {
      return { kind: "failed", reason: error instanceof Error && error.name === "TimeoutError" ? "TIMEOUT" : "NETWORK" };
    }
  }

  state(tripId: string, seq: number, relayState: "expired" | "answered" | "unanswered" | "delivered"): Promise<WebCall> {
    return this.call(tripId, "state", { method: "POST", body: { seq, relay_state: relayState }, timeoutMs: SMALL_TIMEOUT_MS, answerMax: SMALL_ANSWER_MAX_BYTES });
  }

  async send(tripId: string, message: { text: string; requestId: string; replyToSeq?: number; conversationId?: number }): Promise<WebCall> {
    if (!REQUEST_ID.test(message.requestId)) {
      this.log(structuredLog("error", "relay.web_chat_bad_request_id", {}));
      return { kind: "refused", status: 400, error: "invalid_request", body: {} };
    }
    // A private message with no turn named could not be bound to its conversation by the site: it is not sent at all (never to the room).
    if (message.conversationId !== undefined && !message.replyToSeq) {
      this.log(structuredLog("error", "relay.web_chat_private_send_unbound", {}));
      return { kind: "refused", status: 409, error: "conversation_refused", body: {} };
    }
    return this.call(tripId, "messages", {
      method: "POST",
      body: {
        text: message.text, request_id: message.requestId,
        ...(message.replyToSeq ? { reply_to_seq: message.replyToSeq } : {}),
        ...(message.conversationId !== undefined ? { conversation_id: message.conversationId } : {}),
      },
      timeoutMs: SEND_TIMEOUT_MS,
      answerMax: SMALL_ANSWER_MAX_BYTES,
    });
  }

  image(tripId: string, picture: { png: Buffer; requestId: string; replyToSeq?: number; map?: { places: readonly MapPlace[] } }): Promise<WebCall> {
    if (!REQUEST_ID.test(picture.requestId) || picture.png.length > COMPANION_IMAGE_MAX_BYTES) {
      this.log(structuredLog("error", "relay.web_chat_bad_image", {}));
      return Promise.resolve({ kind: "refused", status: 400, error: "invalid_request", body: {} });
    }
    return this.call(tripId, "images", {
      method: "POST",
      body: { request_id: picture.requestId, png_base64: picture.png.toString("base64"), ...(picture.replyToSeq ? { reply_to_seq: picture.replyToSeq } : {}), ...(picture.map ? { map: picture.map } : {}) },
      timeoutMs: SEND_TIMEOUT_MS,
      answerMax: SMALL_ANSWER_MAX_BYTES,
    });
  }

  edit(tripId: string, seq: number, text: string, conversationId?: number): Promise<WebCall> {
    return this.call(tripId, `messages/${Math.trunc(seq)}`, { method: "PATCH", body: { text, ...(conversationId !== undefined ? { conversation_id: conversationId } : {}) }, timeoutMs: SEND_TIMEOUT_MS, answerMax: SMALL_ANSWER_MAX_BYTES });
  }

  typing(tripId: string, seconds: number): Promise<WebCall> {
    return this.call(tripId, "typing", { method: "POST", body: { seconds: Math.max(0, Math.min(10, Math.trunc(seconds))) }, timeoutMs: SMALL_TIMEOUT_MS, answerMax: SMALL_ANSWER_MAX_BYTES });
  }

  status(tripId: string, key: "checking" | null, seconds?: number): Promise<WebCall> {
    const body = key === null ? { key: null } : { key, seconds: Math.max(1, Math.min(180, Math.trunc(seconds ?? 60))) };
    return this.call(tripId, "status", { method: "POST", body, timeoutMs: SMALL_TIMEOUT_MS, answerMax: SMALL_ANSWER_MAX_BYTES });
  }
}
