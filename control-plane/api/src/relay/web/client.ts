/**
 * The relay's way to a trip's web chat room: through the runtime gateway, which reaches the trip with the trip's OWN key
 * (docs/specs/sprint-9/597-per-gateway-and-per-trip-keys.md). The relay holds the control-plane exchange key, as the portal and
 * the photo gateway do (`trip-photo-gateway.ts`, whose shape this copies), sends it to the gateway's origin and nowhere else, and
 * never sees a trip's key. Nothing here knows a username: the site names its own members.
 *
 *   GET   <runtimeOrigin>/internal/t/<trip>/chat/pending?after&wait   the long-poll (up to 25 s)
 *   POST  <runtimeOrigin>/internal/t/<trip>/chat/ack                  {seq}
 *   POST  <runtimeOrigin>/internal/t/<trip>/chat/state                {seq, relay_state}
 *   POST  <runtimeOrigin>/internal/t/<trip>/chat/messages             {text, request_id, reply_to_seq?}
 *   PATCH <runtimeOrigin>/internal/t/<trip>/chat/messages/<seq>       {text}
 *   POST  <runtimeOrigin>/internal/t/<trip>/chat/typing               {seconds}
 *
 * The routes are the site's (`server/trip-chat.js`, `registerInternalRoutes`) behind the gateway's `tripChatRoute`; this file
 * does not change them. Every answer is CLASSIFIED, never thrown:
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

/** The request ids the site accepts (`NONCE_PATTERN` in server/trip-chat.js). */
export const REQUEST_ID = /^[A-Za-z0-9_.:-]{1,64}$/;

export type WebCall =
  | { kind: "ok"; status: number; body: Record<string, unknown> }
  | { kind: "feature_off" }
  | { kind: "absent" }
  | { kind: "refused"; status: number; error: string; body: Record<string, unknown> }
  | { kind: "unreachable"; reason: "TIMEOUT" | "NETWORK" | "UPSTREAM" | "TRUNCATED" | "ABORTED" };

export interface WebRoomClient {
  pending(tripId: string, after: number, waitSeconds: number, signal?: AbortSignal): Promise<WebCall>;
  ack(tripId: string, seq: number): Promise<WebCall>;
  state(tripId: string, seq: number, relayState: "expired" | "answered" | "unanswered"): Promise<WebCall>;
  send(tripId: string, message: { text: string; requestId: string; replyToSeq?: number }): Promise<WebCall>;
  edit(tripId: string, seq: number, text: string): Promise<WebCall>;
  typing(tripId: string, seconds: number): Promise<WebCall>;
}

/** The gateway holds a long-poll for the wait plus its own grace (10 s); this outlives both, so the gateway's answer is what ends it. */
const POLL_MARGIN_MS = 15_000;
const SMALL_TIMEOUT_MS = 8_000;
const SEND_TIMEOUT_MS = 15_000;
/** The site's page is bounded by 200 KB and the gateway's answer cap is 256 KB. */
const PENDING_ANSWER_MAX_BYTES = 300 * 1024;
const SMALL_ANSWER_MAX_BYTES = 8 * 1024;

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

  ack(tripId: string, seq: number): Promise<WebCall> {
    return this.call(tripId, "ack", { method: "POST", body: { seq }, timeoutMs: SMALL_TIMEOUT_MS, answerMax: SMALL_ANSWER_MAX_BYTES });
  }

  state(tripId: string, seq: number, relayState: "expired" | "answered" | "unanswered"): Promise<WebCall> {
    return this.call(tripId, "state", { method: "POST", body: { seq, relay_state: relayState }, timeoutMs: SMALL_TIMEOUT_MS, answerMax: SMALL_ANSWER_MAX_BYTES });
  }

  async send(tripId: string, message: { text: string; requestId: string; replyToSeq?: number }): Promise<WebCall> {
    if (!REQUEST_ID.test(message.requestId)) {
      this.log(structuredLog("error", "relay.web_chat_bad_request_id", {}));
      return { kind: "refused", status: 400, error: "invalid_request", body: {} };
    }
    return this.call(tripId, "messages", {
      method: "POST",
      body: { text: message.text, request_id: message.requestId, ...(message.replyToSeq ? { reply_to_seq: message.replyToSeq } : {}) },
      timeoutMs: SEND_TIMEOUT_MS,
      answerMax: SMALL_ANSWER_MAX_BYTES,
    });
  }

  edit(tripId: string, seq: number, text: string): Promise<WebCall> {
    return this.call(tripId, `messages/${Math.trunc(seq)}`, { method: "PATCH", body: { text }, timeoutMs: SEND_TIMEOUT_MS, answerMax: SMALL_ANSWER_MAX_BYTES });
  }

  typing(tripId: string, seconds: number): Promise<WebCall> {
    return this.call(tripId, "typing", { method: "POST", body: { seconds: Math.max(0, Math.min(10, Math.trunc(seconds))) }, timeoutMs: SMALL_TIMEOUT_MS, answerMax: SMALL_ANSWER_MAX_BYTES });
  }
}
