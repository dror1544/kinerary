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
import { conversationOfThread, ROOM_THREAD } from "./private-scope.js";
import type { MapPlace } from "../../map-snapshot.js";

/** No web transport on this relay (no `relay.web_chat` block, or one that cannot work), and the chat's binding is a web room. */
export const WEB_PLATFORM_UNAVAILABLE = "PLATFORM_UNAVAILABLE";
export const WEB_CHAT_UNAVAILABLE = "WEB_CHAT_UNAVAILABLE";
/** A timeout, in the words Hermes classifies as one and never retries (see `GATEWAY_TIMEOUT_ERROR` in connector.ts). */
export const WEB_TIMEOUT = "web chat call timed out";
export const WEB_REFUSED = "WEB_CHAT_REFUSED";
export const WEB_NOT_IN_SCOPE = "CHAT_NOT_IN_SCOPE";
/**
 * A private conversation's answer the site (or this relay, before asking) would not place in its conversation: nothing was posted, to the
 * room or anywhere. The words are fixed: Hermes shows the string to the model, which can tell the member.
 */
export const WEB_PRIVATE_REFUSED = "PRIVATE_CONVERSATION_REFUSED: this answer could not be placed in the private conversation, so it was not sent anywhere";
/**
 * A send that comes from a private conversation's session but answers no turn of it: a message the companion started (a scheduled message, a
 * reminder, a message to the group). Refused: it is never sent to the room, Telegram or WhatsApp from a private session.
 */
export const WEB_PRIVATE_SESSION_SEND_REFUSED = "PRIVATE_SESSION_SEND_REFUSED: a private conversation cannot start a message to the group, a scheduled message or a reminder; tell the member this is not available in a private conversation";
export const TYPING_SECONDS = 8;
export const TYPING_GAP_MS = 3_000;

/** `private`: the send was posted into a private conversation (so the room's own windows are not touched by it, boundary review F4). */
export type WebDelivery = { ok: true; messageId?: string; private?: true } | { ok: false; error: string };

/** What the connector asks of the web transport. */
export interface WebRoomPort {
  enabled(tripId: string): Promise<boolean>;
  /** `threadHint`: the session thread Hermes says the send belongs to (`metadata.thread_id`), when it says one. */
  send(chatId: string, tripId: string, content: string, replyTo?: string, threadHint?: string): Promise<WebDelivery>;
  edit(chatId: string, tripId: string, messageId: string, content: string): Promise<WebDelivery>;
  typing(chatId: string, tripId: string): Promise<WebDelivery>;
  chatInfo(chatId: string, tripId: string): { name: string; type: "group" };
  /** The companion answered (or chose silence) in this room: the turn in flight is done. */
  /**
   * `ctx`: the send this answers, as the connector saw it. It releases the turn that send was BOUND to and no other (a message from the room's
   * session, or from another conversation's, does not end the turn in flight). Absent: the turn in flight, as before.
   */
  replied(chatId: string, kind: "sent" | "silent", ctx?: { replyTo?: string; threadHint?: string }): void;
  /**
   * The room's status line: "the companion is checking" for `seconds`, or cleared (`key` null). Never a message row. Optional: a transport
   * without it simply shows no status line (interim.ts).
   */
  status?(chatId: string, tripId: string, key: "checking" | null, seconds?: number, forSeq?: string): Promise<WebDelivery>;
}

export interface WebOutboundDeps {
  client: WebRoomClient;
  rooms: WebRooms;
  /** The trip's `web_chat` switch. Unreadable must read as off. */
  switchOn(tripId: string): Promise<boolean>;
  /** The trip's `web_chat_private` switch (S3). Unreadable, and absent, is off: an answer for a private conversation is then not sent. */
  privateSwitchOn?(tripId: string): Promise<boolean>;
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

/**
 * How long the same words to the same turn count as a RETRY of one send (the site stores them once). After that they are a new message: a
 * daily reminder with the same words and no room turn in between used to get yesterday's id, was taken for a retry, and was never shown
 * (re-check of #954, R2).
 */
export const SEND_RETRY_WINDOW_MS = 10 * 60_000;

/** A request id that is the same for the same words to the same turn within one send slot, and different for anything else. */
function requestIdFor(chatId: string, replySeq: number | undefined, index: number, text: string, slot = ""): string {
  const digest = createHash("sha256").update(`${chatId}\n${replySeq ?? ""}\n${index}\n${text}${slot ? `\n${slot}` : ""}`).digest("hex").slice(0, 40);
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
  /**
   * Where each companion row this relay posted went (seq -> its conversation, null for the room, and the turn it answered), bounded: an EDIT is
   * scoped to the conversation the row is in, and the rest of a long answer goes where its first part went. A seq not here is unknown (a restart):
   * its edit is sent with no conversation, which the site answers 404 for a private row.
   */
  private readonly posted = new Map<number, { conversation: number | null; replySeq: number | undefined }>();
  /**
   * When each (room, turn, part, words) was FIRST sent: a send of the same within SEND_RETRY_WINDOW_MS reuses that slot, and so the request id,
   * so a real retry is still stored once; a later one starts a new slot. In memory: a retry that straddles a relay restart can post twice,
   * which is seen, where the old id lost a repeated message unseen.
   */
  private readonly sendSlots = new Map<string, number>();
  private readonly log: (line: string) => void;
  private readonly now: () => number;

  constructor(private readonly deps: WebOutboundDeps) {
    this.log = deps.log ?? (() => {});
    this.now = deps.now ?? Date.now;
  }

  enabled(tripId: string): Promise<boolean> {
    return this.deps.switchOn(tripId).catch(() => false);
  }

  replied(chatId: string, kind: "sent" | "silent", ctx?: { replyTo?: string; threadHint?: string }): void {
    if (!ctx) { this.deps.rooms.replied(chatId, kind); return; }
    const bound = this.bind(chatId, ctx.replyTo, ctx.threadHint);
    // A send that could not be placed releases nothing. A private session's send releases ITS turn only. The room's send releases the turn in
    // flight when that is a room turn (whatever id it named: a gateway's own id is cosmetic), and never a private one.
    if (!bound.ok) return;
    if (bound.conversation !== null) { if (bound.replySeq !== undefined) this.deps.rooms.replied(chatId, kind, bound.replySeq); return; }
    if (this.deps.rooms.get(chatId)?.inFlight?.conversation === null) this.deps.rooms.replied(chatId, kind);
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
    // The site said no to the conversation (a mismatch, an unknown or closed one, the switch off): its own words, so the model can tell the member.
    if (call.kind === "refused" && call.error === "conversation_refused") return { ok: false, error: WEB_PRIVATE_REFUSED };
    return { ok: false, error: WEB_REFUSED };
  }

  /**
   * WHICH CONVERSATION THIS SEND BELONGS TO, decided from the turn it answers and never defaulted (S3, AC-10, AC-11).
   *   - What Hermes sends: for a threaded session it sets `metadata.thread_id` to the session's thread on every reply and sets NO `reply_to`
   *     (gateway/platforms/base.py `_thread_metadata_for_source`, `_reply_anchor_for_event`: a Telegram group source with a thread has no anchor).
   *     So the turn an answer belongs to is the turn IN FLIGHT (one at a time per trip), and the thread is the session's own claim.
   *   - The turn: the id Hermes named when it named one, else the turn in flight, else the last ROOM turn; never the last private one. What the relay
   *     recorded for that turn says whether it is a private conversation's. A turn it never queued is UNKNOWN, not "the room".
   *   - The thread is a claim that can only restrict: `conv-N` must answer a turn of conversation N (or one this relay no longer knows, which the
   *     site then checks); `room` is the room's session and never takes a private turn; a send from a private session that answers no turn is
   *     refused. With NO thread at all (not what Hermes sends for these sessions) a send is placed by its turn alone, and refused when the last turn
   *     forwarded was a private one and nothing says otherwise: it could be that conversation's answer. A threadless send that NAMES a turn
   *     this relay does not know (a restart forgot it) is marked `unknownTurn`: `send` refuses it while the trip's private switch is on, since
   *     an unknown turn is not shown to be the room's (boundary review 2026-12-26, F2). With the switch off no private turn was ever
   *     forwarded, so it is the room's, as before (AC-23: a gateway's own id, a row from before a restart).
   *   - `stripOk`: whether the room's reply target may be dropped when the site does not know it (`reply_to_not_found`). Only for the room's
   *     own session, or a turn this relay recorded as a room turn: a turn not known to be the room's is never stripped into the room (F2).
   */
  private bind(chatId: string, replyTo: string | undefined, threadHint: string | undefined):
    { ok: true; replySeq: number | undefined; conversation: number | null; stripOk: boolean; unknownTurn?: true; noTurn?: true } | { ok: false; reason: string; error: string } {
    const room = this.deps.rooms.get(chatId);
    const named = replyTo !== undefined && SEQ.test(replyTo) ? Number(replyTo) : undefined;
    const hinted = conversationOfThread(threadHint);
    const flying = room?.inFlight;
    if (threadHint === ROOM_THREAD) {
      // The room's own session: its answer is the room's, to the room's turn. It is not bound into a conversation because one is in flight, and it
      // never names (or, in `replied`, releases) a private turn.
      const target = named !== undefined ? { seq: named, conversation: room?.conversationOf(named) } : room?.roomAnswerTarget();
      if (typeof target?.conversation === "number") return { ok: false, reason: "room_thread_private_turn", error: WEB_PRIVATE_REFUSED };
      return { ok: true, replySeq: target?.seq, conversation: null, stripOk: true };
    }
    if (hinted !== null) {
      // A private session's message belongs to a turn OF ITS CONVERSATION: the one it names, the one in flight, or the one still open (the first
      // send freed the slot; a progress line is followed by the answer). Never another conversation's, never none.
      let seq: number | undefined;
      if (named !== undefined) {
        const known = room?.conversationOf(named);
        if (known !== undefined && known !== hinted) return { ok: false, reason: "thread_turn_mismatch", error: WEB_PRIVATE_REFUSED };
        seq = named;
      } else if (flying?.conversation === hinted) {
        seq = flying.seq;
      } else {
        seq = room?.openTurn(hinted);
      }
      if (seq === undefined) return { ok: false, reason: flying ? "thread_turn_mismatch" : "private_session_start", error: flying ? WEB_PRIVATE_REFUSED : WEB_PRIVATE_SESSION_SEND_REFUSED };
      return { ok: true, replySeq: seq, conversation: hinted, stripOk: false };
    }
    // NO thread: not what Hermes sends for the room's session or a conversation's, so it is placed by the turn it NAMES alone. Without one it is
    // refused while a private turn is in flight or was the last one forwarded: it could be that conversation's, and it is not shown to be the room's.
    if (named !== undefined) {
      const known = room?.conversationOf(named);
      if (known === undefined) return { ok: true, replySeq: named, conversation: null, stripOk: true, unknownTurn: true };
      return { ok: true, replySeq: named, conversation: known, stripOk: known === null };
    }
    if (room && (typeof flying?.conversation === "number" || (!flying && room.lastForwardedConversation !== null))) {
      return { ok: false, reason: "unplaced_while_private_turn", error: WEB_PRIVATE_REFUSED };
    }
    // Neither a thread nor a turn: `send` refuses it on a trip whose private switch is on (`noTurn`). A scheduled message to the room says it
    // is the room's: deliver=origin from the room carries the `room` thread, and `trip-room` is marked so by the connector (boundary re-check
    // of #953, N1). What is left could be a private session's answer whose thread was lost, after a restart forgot the last turn.
    const target = room?.answerTarget();
    return { ok: true, replySeq: target?.seq, conversation: null, stripOk: target === undefined || target.conversation === null, noTurn: true };
  }

  private sendSlot(key: string): string {
    const now = this.now();
    const first = this.sendSlots.get(key);
    if (first !== undefined && now - first < SEND_RETRY_WINDOW_MS) return String(first);
    this.sendSlots.delete(key);
    this.sendSlots.set(key, now);
    while (this.sendSlots.size > 2000) this.sendSlots.delete(this.sendSlots.keys().next().value as string);
    return String(now);
  }

  private async privateAllowed(tripId: string): Promise<boolean> {
    if (!this.deps.privateSwitchOn) return false;
    try { return await this.deps.privateSwitchOn(tripId); } catch { return false; }
  }

  private notePosted(seq: number, entry: { conversation: number | null; replySeq: number | undefined }): void {
    this.posted.set(seq, entry);
    while (this.posted.size > 2000) this.posted.delete(this.posted.keys().next().value as number);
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

  async send(chatId: string, tripId: string, content: string, replyTo?: string, threadHint?: string): Promise<WebDelivery> {
    const bound = this.bind(chatId, replyTo, threadHint);
    if (!bound.ok) {
      this.log(structuredLog("warn", "relay.web_chat_private_send_refused", { reason: bound.reason, effect: "nothing was sent" }));
      return { ok: false, error: bound.error };
    }
    const { replySeq, conversation, stripOk } = bound;
    if ((bound.unknownTurn || bound.noTurn) && (await this.privateAllowed(tripId))) {
      this.log(structuredLog("warn", "relay.web_chat_private_send_refused", { reason: bound.unknownTurn ? "unplaced_unknown_turn" : "unplaced_no_thread_no_turn", effect: "nothing was sent" }));
      return { ok: false, error: WEB_PRIVATE_REFUSED };
    }
    // A private answer needs the switch and the turn it answers: without either it is not sent, to the room least of all.
    if (conversation !== null) {
      if (replySeq === undefined) {
        this.log(structuredLog("warn", "relay.web_chat_private_send_refused", { reason: "no_turn", effect: "nothing was sent" }));
        return { ok: false, error: WEB_PRIVATE_REFUSED };
      }
      if (!(await this.privateAllowed(tripId))) {
        this.log(structuredLog("warn", "relay.web_chat_private_send_refused", { reason: "switch_off", effect: "nothing was sent" }));
        return { ok: false, error: WEB_PRIVATE_REFUSED };
      }
    }
    const maps = this.mapsIn(content);
    const parts = splitForWeb(await this.scrubbed("send", tripId, maps.text));
    // A picture is not posted INTO a private conversation (the site has no private picture route; S4b is files TO the companion): the words go, and a fixed word says so.
    const mapIds = conversation === null ? maps.ids : [];
    if (conversation !== null && maps.ids.length) this.log(structuredLog("warn", "relay.web_chat_map_dropped", { reason: "private_conversation" }));
    if (parts.length === 0) {
      await this.pictures(chatId, tripId, mapIds, replySeq);
      return { ok: true, ...(conversation !== null ? { private: true as const } : {}) };
    }
    let first: string | undefined;
    for (const [index, text] of parts.entries()) {
      const requestId = requestIdFor(chatId, replySeq, index, text, this.sendSlot(requestIdFor(chatId, replySeq, index, text)));
      // A private answer names its turn and its conversation on EVERY part: the site binds each one, and none can fall into the room.
      const withTurn = conversation !== null || (replySeq && index === 0);
      let call = await this.deps.client.send(tripId, { text, requestId, ...(withTurn && replySeq ? { replyToSeq: replySeq } : {}), ...(conversation !== null ? { conversationId: conversation } : {}) });
      // A reply target the site does not know (a gateway's own id, a row from before a restart) is cosmetic for the ROOM: the answer still goes.
      // Never for a private answer: stripping the turn would strip what binds it to its conversation.
      // And only for a turn known to be the room's, or the room's own session (F2): a turn this relay forgot is not stripped into the room.
      if (conversation === null && stripOk && call.kind === "refused" && call.error === "reply_to_not_found" && replySeq && index === 0) {
        call = await this.deps.client.send(tripId, { text, requestId });
      }
      if (call.kind !== "ok") return this.failure("send", call);
      const seq = call.body.seq;
      if (typeof seq === "number" && Number.isSafeInteger(seq) && seq > 0) {
        this.notePosted(seq, { conversation, replySeq });
        // What the companion said in the ROOM is part of what a private conversation may be told the room said (D-4). Only a message bound to no
        // conversation: a private answer is never offered.
        if (conversation === null) this.deps.rooms.get(chatId)?.recentRoom.note(`c${seq}`, null, text, this.now(), true);
        if (index === 0) first = String(seq);
      }
    }
    if (conversation !== null && replySeq !== undefined) this.deps.rooms.get(chatId)?.touchOpen(conversation, replySeq);
    await this.pictures(chatId, tripId, mapIds, replySeq);
    return { ok: true, ...(first ? { messageId: first } : {}), ...(conversation !== null ? { private: true as const } : {}) };
  }

  async edit(chatId: string, tripId: string, messageId: string, content: string): Promise<WebDelivery> {
    if (!SEQ.test(messageId)) {
      this.log(structuredLog("warn", "relay.web_chat_edit_refused", { reason: "not_a_message_of_this_room" }));
      return { ok: false, error: WEB_REFUSED };
    }
    // The conversation of the row being edited, as this relay posted it. A row it does not know is edited with none, which the site refuses for
    // a private row (an edit is scoped to its conversation), so a lost record costs the edit and never leaks the words.
    const where = this.posted.get(Number(messageId));
    const conversation = where?.conversation ?? null;
    if (conversation !== null && !(await this.privateAllowed(tripId))) {
      this.log(structuredLog("warn", "relay.web_chat_private_send_refused", { reason: "switch_off", effect: "nothing was edited" }));
      return { ok: false, error: WEB_PRIVATE_REFUSED };
    }
    const maps = this.mapsIn(content);
    const parts = splitForWeb(await this.scrubbed("edit", tripId, maps.text));
    const mapIds = conversation === null ? maps.ids : [];
    if (parts.length === 0) {
      await this.pictures(chatId, tripId, mapIds, undefined);
      return { ok: true };
    }
    const call = await this.deps.client.edit(tripId, Number(messageId), parts[0]!, conversation ?? undefined);
    if (call.kind !== "ok") return this.failure("edit", call);
    // An edit of a message this relay posted into the ROOM replaces the line the room context holds for it (a streamed answer is edited as it grows).
    if (where && where.conversation === null) this.deps.rooms.get(chatId)?.recentRoom.note(`c${messageId}`, null, parts[0]!, this.now(), true);
    // Text that no longer fits one message edits the first and sends the rest as new ones: nothing the companion wrote is lost. In a private
    // conversation they go to it, naming the turn the first part answered.
    for (const [index, text] of parts.slice(1).entries()) {
      if (conversation !== null && where?.replySeq === undefined) {
        this.log(structuredLog("warn", "relay.web_chat_private_send_refused", { reason: "no_turn", effect: "the rest of the edited answer was not sent" }));
        return { ok: false, error: WEB_PRIVATE_REFUSED };
      }
      const sent = await this.deps.client.send(tripId, {
        text, requestId: requestIdFor(chatId, Number(messageId), index + 1, text),
        ...(conversation !== null ? { replyToSeq: where!.replySeq!, conversationId: conversation } : {}),
      });
      if (sent.kind !== "ok") return this.failure("send", sent);
      const seq = sent.body.seq;
      if (typeof seq === "number" && Number.isSafeInteger(seq) && seq > 0) {
        this.notePosted(seq, { conversation, replySeq: where?.replySeq });
        if (conversation === null && where) this.deps.rooms.get(chatId)?.recentRoom.note(`c${seq}`, null, text, this.now(), true);
      }
    }
    await this.pictures(chatId, tripId, mapIds, undefined);
    return { ok: true };
  }

  /**
   * The status line. A site from before the route answers `absent`: said ONCE per trip (a fixed word), and it never fails anything.
   * No `rooms.replied` here: a status is not an answer, and the turn in flight stays in flight.
   */
  async status(chatId: string, tripId: string, key: "checking" | null, seconds?: number, forSeq?: string): Promise<WebDelivery> {
    if (!this.deps.client.status) return { ok: false, error: WEB_CHAT_UNAVAILABLE };
    // The status line is the ROOM's and every member reads it: a private turn never sets or clears it (its parties see the companion working from the
    // turn's own state, which only they are served). Nothing is sent, and the interim reads this as "no status here", never as a failed turn.
    if (this.isPrivateTurn(chatId, forSeq)) return { ok: false, error: WEB_CHAT_UNAVAILABLE };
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

  /** Whether the turn (a seq, else the one in flight) belongs to a private conversation. A turn this process never queued is no private turn of it (every turn it forwards is queued first). */
  private isPrivateTurn(chatId: string, forSeq?: string): boolean {
    const room = this.deps.rooms.get(chatId);
    if (forSeq !== undefined && SEQ.test(forSeq)) return typeof room?.conversationOf(Number(forSeq)) === "number";
    return typeof room?.answerTarget()?.conversation === "number";
  }

  async typing(chatId: string, tripId: string): Promise<WebDelivery> {
    // The "typing" write is the room's too: a private turn writes none.
    if (typeof this.deps.rooms.get(chatId)?.answerTarget()?.conversation === "number") return { ok: true };
    const last = this.lastTyping.get(chatId) ?? 0;
    const now = this.now();
    if (now - last < TYPING_GAP_MS) return { ok: true };
    this.lastTyping.set(chatId, now);
    if (this.lastTyping.size > 500) this.lastTyping.delete(this.lastTyping.keys().next().value as string);
    const call = await this.deps.client.typing(tripId, TYPING_SECONDS);
    return call.kind === "ok" ? { ok: true } : this.failure("typing", call);
  }
}
