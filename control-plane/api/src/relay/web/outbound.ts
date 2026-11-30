/**
 * The web transport of the connector's outbound actions (docs/specs/sprint-9/x-web-group-chat.md, S6; AC-23, AC-24). The connector
 * decides everything that is the same for every platform (the scope check, which is by the binding row's profile; the silence
 * sentinel; the moments guard; the leak filter; the reply windows) and then hands the web half here, chosen from the BINDING ROW's
 * platform, never from the frame. This file never sees a frame: it is given the chat id, the trip the scope check approved, and the
 * words, and speaks to that trip's site, through the runtime gateway, and nowhere else.
 *
 * - `enabled`: the trip's `web_chat` switch. Off, or unreadable, is off: an action in a room whose switch is off is refused
 *   CHAT_NOT_IN_SCOPE (AC-24), the word every other out-of-scope action gets.
 * - `send`: text converted from the model's Markdown to plain text (the room shows text, `text.ts`), cut into messages the site
 *   accepts, each with a request id that is the same on a re-send of the same words (a timed-out send that was in fact stored is
 *   not stored twice). `reply_to_seq` is the row the message answers: the id the gateway names when it is a seq, else the turn in
 *   flight, else the last turn forwarded. The message id returned is the site's seq of the first message: what an edit targets.
 * - Coordinates never reach the room (`location-scrub.ts`, AC-41; boundary review of PR #741): what the companion wrote is scrubbed of a
 *   latitude/longitude pair, a URL that carries one and a line shaped like the relay's own location line, after the Markdown is
 *   converted and BEFORE the text is cut into messages, on a send and on an edit alike. One fixed-word log line per call, never the value.
 * - `edit`: only a seq. The site edits companion rows only; anything else is a 404 there.
 * - `typing`: eight seconds of "the companion is writing", at most once every TYPING_GAP_MS per room.
 * - The error words are fixed, never the site's detail: Hermes reads the string with its own classifier, and a timed-out send may
 *   have been stored, so a timeout is reported as one ("timed out", as `GATEWAY_TIMEOUT_ERROR` is), never as a failure it would retry.
 */
import { createHash } from "node:crypto";
import { structuredLog } from "../../redaction.js";
import { REQUEST_ID, type WebCall, type WebRoomClient } from "./client.js";
import type { WebRooms } from "./rooms.js";
import { LOCATION_HIDDEN_EN, LOCATION_HIDDEN_HE, scrubLocation } from "./location-scrub.js";
import { splitForWeb, toWebText } from "./text.js";

/** No web transport on this relay (no `relay.web_chat` block, or one that cannot work), and the chat's binding is a web room. */
export const WEB_PLATFORM_UNAVAILABLE = "PLATFORM_UNAVAILABLE";
export const WEB_CHAT_UNAVAILABLE = "WEB_CHAT_UNAVAILABLE";
/** A timeout, in the words Hermes classifies as one and never retries (see `GATEWAY_TIMEOUT_ERROR` in connector.ts). */
export const WEB_TIMEOUT = "web chat call timed out";
export const WEB_REFUSED = "WEB_CHAT_REFUSED";
export const WEB_NOT_IN_SCOPE = "CHAT_NOT_IN_SCOPE";
export const TYPING_SECONDS = 8;
export const TYPING_GAP_MS = 3_000;

export type WebDelivery = { ok: true; messageId?: string } | { ok: false; error: string };

/** What the connector asks of the web transport. */
export interface WebRoomPort {
  enabled(tripId: string): Promise<boolean>;
  send(chatId: string, tripId: string, content: string, replyTo?: string): Promise<WebDelivery>;
  edit(chatId: string, tripId: string, messageId: string, content: string): Promise<WebDelivery>;
  typing(chatId: string, tripId: string): Promise<WebDelivery>;
  chatInfo(chatId: string, tripId: string): { name: string; type: "group" };
  /** The companion answered (or chose silence) in this room: the turn in flight is done. */
  replied(chatId: string, kind: "sent" | "silent"): void;
}

export interface WebOutboundDeps {
  client: WebRoomClient;
  rooms: WebRooms;
  /** The trip's `web_chat` switch. Unreadable must read as off. */
  switchOn(tripId: string): Promise<boolean>;
  /** The trip's language, for the phrase a scrubbed place becomes. Absent, or unreadable: English. */
  language?(tripId: string): Promise<"he" | "en">;
  log?: (line: string) => void;
  now?: () => number;
}

const SEQ = /^[1-9]\d{0,14}$/;

/** A request id that is the same for the same words to the same turn, and different for anything else. */
function requestIdFor(chatId: string, replySeq: number | undefined, index: number, text: string): string {
  const digest = createHash("sha256").update(`${chatId}\n${replySeq ?? ""}\n${index}\n${text}`).digest("hex").slice(0, 40);
  const id = `c-${digest}`;
  return REQUEST_ID.test(id) ? id : `c-${digest.slice(0, 32)}`;
}

export class WebOutbound implements WebRoomPort {
  private readonly lastTyping = new Map<string, number>();
  private readonly log: (line: string) => void;
  private readonly now: () => number;

  constructor(private readonly deps: WebOutboundDeps) {
    this.log = deps.log ?? (() => {});
    this.now = deps.now ?? Date.now;
  }

  enabled(tripId: string): Promise<boolean> {
    return this.deps.switchOn(tripId).catch(() => false);
  }

  replied(chatId: string, kind: "sent" | "silent"): void {
    this.deps.rooms.replied(chatId, kind);
  }

  chatInfo(): { name: string; type: "group" } {
    return { name: "Trip chat", type: "group" };
  }

  /** The text the room will show, with every coordinate taken out. One fixed-word line when anything was. */
  private async scrubbed(op: "send" | "edit", tripId: string, text: string): Promise<string> {
    // Cheap first: most replies carry no digit and no bracket, and then there is nothing to read the trip's language for.
    if (!/[\d[\uff3b]/u.test(text)) return text;
    let language: "he" | "en" = "en";
    try { language = (await this.deps.language?.(tripId)) === "he" ? "he" : "en"; } catch { /* unreadable reads as English */ }
    const result = scrubLocation(text, language === "he" ? LOCATION_HIDDEN_HE : LOCATION_HIDDEN_EN);
    if (result.scrubbed) this.log(structuredLog("warn", "relay.web_chat_reply_scrubbed", { op, kinds: [...result.kinds].sort().join(",") }));
    return result.text;
  }

  private failure(op: string, call: WebCall): WebDelivery {
    if (call.kind === "unreachable") {
      this.log(structuredLog("warn", "relay.web_chat_outbound_failed", { op, reason: call.reason }));
      return { ok: false, error: call.reason === "TIMEOUT" ? WEB_TIMEOUT : WEB_CHAT_UNAVAILABLE };
    }
    if (call.kind === "feature_off") {
      this.log(structuredLog("warn", "relay.web_chat_outbound_refused", { op, reason: "site_switch_off" }));
      return { ok: false, error: WEB_NOT_IN_SCOPE };
    }
    if (call.kind === "absent") {
      this.log(structuredLog("warn", "relay.web_chat_outbound_failed", { op, reason: "site_without_chat_routes" }));
      return { ok: false, error: WEB_CHAT_UNAVAILABLE };
    }
    this.log(structuredLog("warn", "relay.web_chat_outbound_refused", { op, status: call.kind === "refused" ? call.status : 0 }));
    return { ok: false, error: WEB_REFUSED };
  }

  async send(chatId: string, tripId: string, content: string, replyTo?: string): Promise<WebDelivery> {
    const parts = splitForWeb(await this.scrubbed("send", tripId, toWebText(content)));
    if (parts.length === 0) return { ok: true };
    const room = this.deps.rooms.get(chatId);
    // The row this answers: the id the gateway named when it is one of ours, else the turn in flight, else the last one forwarded.
    const replySeq = replyTo !== undefined && SEQ.test(replyTo) ? Number(replyTo) : room?.replyTarget;
    let first: string | undefined;
    for (const [index, text] of parts.entries()) {
      const requestId = requestIdFor(chatId, replySeq, index, text);
      let call = await this.deps.client.send(tripId, { text, requestId, ...(replySeq && index === 0 ? { replyToSeq: replySeq } : {}) });
      // A reply target the site does not know (a gateway's own id, a row from before a restart) is cosmetic: the answer still goes.
      if (call.kind === "refused" && call.error === "reply_to_not_found" && replySeq && index === 0) {
        call = await this.deps.client.send(tripId, { text, requestId });
      }
      if (call.kind !== "ok") return this.failure("send", call);
      const seq = call.body.seq;
      if (index === 0 && typeof seq === "number" && Number.isSafeInteger(seq) && seq > 0) first = String(seq);
    }
    return { ok: true, ...(first ? { messageId: first } : {}) };
  }

  async edit(chatId: string, tripId: string, messageId: string, content: string): Promise<WebDelivery> {
    if (!SEQ.test(messageId)) {
      this.log(structuredLog("warn", "relay.web_chat_edit_refused", { reason: "not_a_message_of_this_room" }));
      return { ok: false, error: WEB_REFUSED };
    }
    const parts = splitForWeb(await this.scrubbed("edit", tripId, toWebText(content)));
    if (parts.length === 0) return { ok: true };
    const call = await this.deps.client.edit(tripId, Number(messageId), parts[0]!);
    if (call.kind !== "ok") return this.failure("edit", call);
    // Text that no longer fits one message edits the first and sends the rest as new ones: nothing the companion wrote is lost.
    for (const [index, text] of parts.slice(1).entries()) {
      const sent = await this.deps.client.send(tripId, { text, requestId: requestIdFor(chatId, Number(messageId), index + 1, text) });
      if (sent.kind !== "ok") return this.failure("send", sent);
    }
    return { ok: true };
  }

  async typing(chatId: string, tripId: string): Promise<WebDelivery> {
    const last = this.lastTyping.get(chatId) ?? 0;
    const now = this.now();
    if (now - last < TYPING_GAP_MS) return { ok: true };
    this.lastTyping.set(chatId, now);
    if (this.lastTyping.size > 500) this.lastTyping.delete(this.lastTyping.keys().next().value as string);
    const call = await this.deps.client.typing(tripId, TYPING_SECONDS);
    return call.kind === "ok" ? { ok: true } : this.failure("typing", call);
  }
}
