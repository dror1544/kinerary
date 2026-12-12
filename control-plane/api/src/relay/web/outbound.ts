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
 * - Map pictures: a `[[map:<id>]]` token never reaches the room as text. It is taken out of the words BEFORE anything else reads them,
 *   and the stored picture is posted after the text as its own companion row, once per (room, map): its request id is the same on
 *   every send and edit that names it, so a streamed answer that is edited many times posts the picture once. A picture that cannot be
 *   found or posted is logged by a fixed word and dropped; the words have already gone, and they carry the order and the links.
 *   The places behind the pins (#879) ride the same call as `map: {places}`. A site, or a gateway, from before the field refuses it with a
 *   400: the picture is then posted again WITHOUT it (the same request id, so the site keeps one row) and a fixed word is logged. A site
 *   that took the picture but kept no places (it checks them again) says so in its answer, and a fixed word is logged too.
 * - `typing`: eight seconds of "the companion is writing", at most once every TYPING_GAP_MS per room.
 * - `status`: the room's status line ("the companion is checking", interim.ts): a key from a closed set, never words. Set once and cleared
 *   once per turn, so the room's `chat` revision moves twice and not on every tick.
 * - The error words are fixed, never the site's detail: Hermes reads the string with its own classifier, and a timed-out send may
 *   have been stored, so a timeout is reported as one ("timed out", as `GATEWAY_TIMEOUT_ERROR` is), never as a failure it would retry.
 */
import { createHash } from "node:crypto";
import { structuredLog } from "../../redaction.js";
import { REQUEST_ID, type WebCall, type WebRoomClient } from "./client.js";
import type { WebRooms } from "./rooms.js";
import { LOCATION_HIDDEN_EN, LOCATION_HIDDEN_HE, scrubLocation } from "./location-scrub.js";
import { splitForWeb, toWebText } from "./text.js";
import { extractMapTokens, MAP_PICTURES_PER_MESSAGE } from "../map-tokens.js";
import type { MapPlace } from "../../map-snapshot.js";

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
  /**
   * The room's status line: "the companion is checking" for `seconds`, or cleared (`key` null). Never a message row. Optional: a transport
   * without it simply shows no status line (interim.ts).
   */
  status?(chatId: string, tripId: string, key: "checking" | null, seconds?: number): Promise<WebDelivery>;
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
  /** A map picture the companion stored (`[[map:<id>]]`), only when it is this trip's: `storedMapPng` (map-tokens.ts). Absent: none. */
  mapImage?(tripId: string, id: string): Promise<Buffer | null>;
  /** The places behind a stored map (#879): `storedMapPlaces` (map-tokens.ts), by (id, trip). Absent: the picture goes alone, and one fixed word says so. */
  mapPlaces?(tripId: string, id: string): Promise<MapPlace[] | null>;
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
  /** Trips whose site has no status route: said once each, so a trip on an older site does not fill the log. */
  private readonly statusAbsentSaid = new Set<string>();
  /** (room, map) pairs already posted: a streamed answer repeats the token in every edit, and the picture is read and sent once. */
  private readonly postedMaps = new Set<string>();
  /** Said once per process: this relay was built without a places reader, so maps reach the chat as pictures only. */
  private placesUnwiredSaid = false;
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

  /**
   * The room's text with no map token, and the maps it named. Read AFTER the Markdown is converted, so an escaped token (`\\[\\[map:…`) or
   * one inside bold or code is found too, and nothing around it is left behind (boundary review of #788, Low 2).
   */
  private mapsIn(content: string): { text: string; ids: string[] } {
    const raw = extractMapTokens(content);
    const web = extractMapTokens(toWebText(content));
    const ids = [...web.ids];
    for (const id of raw.ids) if (!ids.includes(id) && ids.length < MAP_PICTURES_PER_MESSAGE) ids.push(id);
    // A token toWebText changed past recognition was still found in the raw words: the text then comes from them, converted.
    const text = raw.ids.some((id) => !web.ids.includes(id)) ? extractMapTokens(toWebText(raw.text)).text : web.text;
    return { text, ids };
  }

  /** Posts each stored map picture the words named, once per (room, map). Never fails the delivery the words already made. */
  private async pictures(chatId: string, tripId: string, ids: readonly string[], replySeq: number | undefined): Promise<void> {
    for (const id of ids) {
      const key = `${chatId}\n${id}`;
      if (this.postedMaps.has(key)) continue;
      if (!this.deps.client.image || !this.deps.mapImage) {
        this.log(structuredLog("warn", "relay.web_chat_map_dropped", { reason: "no_picture_route" }));
        return;
      }
      let png: Buffer | null = null;
      try { png = await this.deps.mapImage(tripId, id); } catch { png = null; }
      if (!png) { this.log(structuredLog("warn", "relay.web_chat_map_dropped", { reason: "not_found" })); continue; }
      const requestId = `m-${createHash("sha256").update(`${chatId}\n${id}`).digest("hex").slice(0, 40)}`;
      let places: MapPlace[] | null = null;
      if (this.deps.mapPlaces) {
        try { places = await this.deps.mapPlaces(tripId, id); } catch { places = null; }
      } else if (!this.placesUnwiredSaid) {
        this.placesUnwiredSaid = true;
        this.log(structuredLog("warn", "relay.web_chat_map_places_unwired", {}));
      }
      let map: { places: readonly MapPlace[] } | undefined = places ? { places } : undefined;
      let reply = replySeq;
      let call: WebCall = { kind: "unreachable", reason: "NETWORK" };
      // At most two retries: the reply target the site does not know, and the places a site from before the field refuses. Each is dropped
      // alone; the picture is never given up for either.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        call = await this.deps.client.image(tripId, { png, requestId, ...(reply ? { replyToSeq: reply } : {}), ...(map ? { map } : {}) });
        if (call.kind === "refused" && call.error === "reply_to_not_found" && reply) { reply = undefined; continue; }
        // A site from before the field says `invalid_request` (its own words), a gateway from before it `INVALID_REQUEST`; a refusal of the picture itself is another word.
        if (call.kind === "refused" && call.status === 400 && map && call.error.toLowerCase() === "invalid_request") {
          map = undefined;
          this.log(structuredLog("warn", "relay.web_chat_map_dropped", { reason: "site_refused_map" }));
          continue;
        }
        break;
      }
      if (call.kind !== "ok") { this.failure("image", call); continue; }
      if (map && call.body.map_stored === false) this.log(structuredLog("warn", "relay.web_chat_map_dropped", { reason: "site_did_not_store_map" }));
      this.postedMaps.add(key);
      if (this.postedMaps.size > 1000) this.postedMaps.delete(this.postedMaps.values().next().value as string);
      this.log(structuredLog("info", "relay.web_chat_map_posted", { bytes: png.length }));
    }
  }

  async send(chatId: string, tripId: string, content: string, replyTo?: string): Promise<WebDelivery> {
    const maps = this.mapsIn(content);
    const parts = splitForWeb(await this.scrubbed("send", tripId, maps.text));
    const room = this.deps.rooms.get(chatId);
    // The row this answers: the id the gateway named when it is one of ours, else the turn in flight, else the last one forwarded.
    const replySeq = replyTo !== undefined && SEQ.test(replyTo) ? Number(replyTo) : room?.replyTarget;
    if (parts.length === 0) {
      await this.pictures(chatId, tripId, maps.ids, replySeq);
      return { ok: true };
    }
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
    await this.pictures(chatId, tripId, maps.ids, replySeq);
    return { ok: true, ...(first ? { messageId: first } : {}) };
  }

  async edit(chatId: string, tripId: string, messageId: string, content: string): Promise<WebDelivery> {
    if (!SEQ.test(messageId)) {
      this.log(structuredLog("warn", "relay.web_chat_edit_refused", { reason: "not_a_message_of_this_room" }));
      return { ok: false, error: WEB_REFUSED };
    }
    const maps = this.mapsIn(content);
    const parts = splitForWeb(await this.scrubbed("edit", tripId, maps.text));
    if (parts.length === 0) {
      await this.pictures(chatId, tripId, maps.ids, undefined);
      return { ok: true };
    }
    const call = await this.deps.client.edit(tripId, Number(messageId), parts[0]!);
    if (call.kind !== "ok") return this.failure("edit", call);
    // Text that no longer fits one message edits the first and sends the rest as new ones: nothing the companion wrote is lost.
    for (const [index, text] of parts.slice(1).entries()) {
      const sent = await this.deps.client.send(tripId, { text, requestId: requestIdFor(chatId, Number(messageId), index + 1, text) });
      if (sent.kind !== "ok") return this.failure("send", sent);
    }
    await this.pictures(chatId, tripId, maps.ids, undefined);
    return { ok: true };
  }

  /**
   * The status line. A site from before the route answers `absent`: said ONCE per trip (a fixed word), and it never fails anything.
   * No `rooms.replied` here: a status is not an answer, and the turn in flight stays in flight.
   */
  async status(_chatId: string, tripId: string, key: "checking" | null, seconds?: number): Promise<WebDelivery> {
    if (!this.deps.client.status) return { ok: false, error: WEB_CHAT_UNAVAILABLE };
    const call = await this.deps.client.status(tripId, key, seconds);
    if (call.kind === "ok") return { ok: true };
    if (call.kind === "absent" || (call.kind === "refused" && call.status === 404)) {
      if (!this.statusAbsentSaid.has(tripId)) {
        this.statusAbsentSaid.add(tripId);
        this.log(structuredLog("info", "relay.web_chat_status_unsupported", {}));
      }
      return { ok: false, error: WEB_CHAT_UNAVAILABLE };
    }
    return this.failure("status", call);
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
