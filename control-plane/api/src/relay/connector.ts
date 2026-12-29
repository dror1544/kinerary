/**
 * The relay connector server — the socket the Hermes gateway dials OUT to.
 *
 * Per the contract, the gateway never listens; it initiates. So this is a
 * WebSocket SERVER at `/relay`, and the direction of the connection is the
 * reason a hosted or NAT'd gateway needs no inbound port at all.
 *
 * Lifecycle of one gateway link:
 *
 *   1. Gateway upgrades `/relay` with `Authorization: Bearer <token>`.
 *      Rejected with close code 4401 on a bad token — the code the gateway
 *      treats as a revocation once it has handshaked successfully before.
 *   2. Gateway sends `hello` (one per fronted identity).
 *   3. We answer each `hello` with a `descriptor`.
 *   4. We push `inbound` frames; the gateway sends `outbound` actions and we
 *      answer each with an `outbound_result` keyed by its `requestId`.
 *
 * The gateway blocks on a per-request future for every outbound action, so
 * **every `outbound` frame must get exactly one `outbound_result`**, including
 * for ops we do not implement. A missing result is not a dropped message; it
 * is a stalled gateway turn until its timeout.
 *
 * Outbound actions are scoped to the caller's own chats: the gateway id from
 * the upgrade token (never a frame field) must own the chat the action names,
 * by the same rule inbound routing follows (`outbound-scope.ts`; spec
 * docs/specs/sprint-9/x-relay-chat-scope.md). A refused action has no side
 * effect and is answered `CHAT_NOT_IN_SCOPE` or `SCOPE_CHECK_FAILED`.
 */
import { reportSystemSendRefusal } from "./health-recordings.js";
import { InboundClock, SYSTEM_SEND_NOT_ALLOWED, systemSendPolicy, type SystemSendPolicy } from "../system-sends.js";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import type { InlineKeyboard } from "../chat-router.js";
import { chatKind, chatPlatformOf, digestTelegramId, WEB_ROOM_CHAT_ID } from "../identity.js";
import { structuredLog } from "../redaction.js";
import { classifyHermesNotice, HERMES_NOTICE_NOT_TAKEN, HERMES_NOTICE_REPLACEMENT, type NoticeVerdict } from "./hermes-failure-notice.js";
import { detectInternalLeak, type LeakVerdict } from "./internal-leak.js";
import {
  CHAT_NOT_IN_SCOPE,
  SCOPE_CHECK_FAILED,
  outboundChatAllowed,
  type OutboundRouteKind,
  type ScopeRoute,
} from "./outbound-scope.js";
import { ExplicitTurns, silenceVerdict } from "./stay-silent.js";
import { GroupExchanges } from "./group-exchange.js";
import {
  InterimNotices,
  interimText,
  WEB_STATUS_SECONDS,
  type InterimContext,
  type InterimDelivery,
  type InterimPlatform,
  type InterimScheduler,
  type InterimTurn,
} from "./interim.js";
import { toWebText } from "./web/text.js";
import { isHermesResetBanner, PendingResets, resetAcknowledgement, SESSION_RESET_WIRE_TEXT } from "./start-fresh.js";
import {
  decodeFrame,
  encodeFrame,
  splitFrames,
  parseOutboundAction,
  TELEGRAM_DESCRIPTOR,
  gatewayKeyMasterProblem,
  verifyUpgradeToken,
  type GatewayKeyMode,
  type OutboundResult,
  type WireMessageEvent,
} from "./protocol.js";
import { TIMEOUT_ERROR, type TelegramClient } from "./telegram-api.js";
import type { WhatsAppClient } from "./whatsapp/client.js";
import { PLATFORM_UNAVAILABLE, WhatsAppOutbound } from "./whatsapp/outbound.js";
import type { RelayActivity } from "./activity.js";
import { WEB_NOT_IN_SCOPE, type WebRoomPort } from "./web/outbound.js";
import { conversationOfThread, ROOM_THREAD } from "./web/private-scope.js";
/** A private web conversation's session asked to send somewhere that is not its conversation (F3). */
export const PRIVATE_THREAD_OFF_WEB = "PRIVATE_THREAD_OFF_WEB";
import { isTripChatAlias, TRIP_ROOM_ALIAS } from "./trip-chat-alias.js";
import { rewriteChatTokens } from "./web/tokens.js";
import { extractMapTokens } from "./map-tokens.js";
import { BridgeStateTracker, WhatsAppMessageLedger } from "./whatsapp/state.js";

/**
 * What the gateway is told when a send or edit to Telegram TIMED OUT (#225,
 * round 2). Not the client's bare word "TIMEOUT": Hermes reads the error string
 * with its own classifier (gateway/platforms/base.py, `_is_timeout_error` and
 * `_is_retryable_error`), and "timeout" is neither - so it fell to the
 * plain-text fallback and re-sent the reply, prefixed "(Response formatting
 * failed, plain text:)". A timed-out send may well have been delivered, so the
 * family could see the reply twice. "timed out" is what Hermes reads as a
 * timeout - returned as-is, never retried, never re-sent, exactly as its own 30 s
 * "relay outbound timed out" was before - and the phrase carries none of its
 * retryable words ("network", "connecttimeout" and the rest). Fixed, like the
 * word it replaces: no URL, no token. Only the gateway sees it; the interview
 * reads the client's result directly and still gets a transient failure.
 *
 * Hermes' side of this is not copied here or in the tests: the two predicates'
 * substrings are captured from Hermes' source into
 * `test/fixtures/hermes-mirror.json` (scripts/capture-hermes-mirror.py, at the
 * revision `hermes-patches/BASE_REV` pins) and `test/hermes-mirror.test.ts`
 * (AC-1) fails if this phrase stops being a timeout, or becomes retryable, to
 * the captured classifier.
 */
export const GATEWAY_TIMEOUT_ERROR = "telegram call timed out";

/** The client's error, in words the gateway classifies correctly. */
function gatewayError(error: string | undefined, fallback: string): string {
  if (error === TIMEOUT_ERROR) return GATEWAY_TIMEOUT_ERROR;
  return error ?? fallback;
}
import type { ReplyObserver } from "../analytics/emitter.js";

/**
 * A `Content-Disposition` value that Node will actually accept.
 *
 * Node throws ERR_INVALID_CHAR for any non-ASCII byte in a header value, and
 * this header is built from a filename the ORGANIZER chose and Telegram
 * carried. On 2026-09-07 that was a Hebrew filename on an uploaded trip plan:
 * the throw happened inside the HTTP request handler, took the whole relay
 * process down, and the bot went silent mid-interview with nothing in the
 * interview logs to explain it — the failure was in the media plane, triggered
 * by the gateway fetching a document the organizer had uploaded successfully.
 *
 * RFC 6266 already answers this: `filename` is the ASCII-only fallback and
 * `filename*` carries the real name as percent-encoded UTF-8. Both are sent.
 *
 * Also strips the characters that would let a filename escape its own header —
 * quotes end the quoted-string early, CR/LF inject a header outright.
 */
export function contentDispositionFor(filename: string | undefined): string {
  const name = (filename ?? "").trim();
  if (!name) return "attachment";
  // The ASCII fallback: printable ASCII only, minus the quoting hazards.
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "");
  const extended = encodeURIComponent(name);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${extended}`;
}

/** Close codes. 4401 is the contract's "unauthorized"; the gateway keys revocation off it. */
const CLOSE_UNAUTHORIZED = 4401;

// Generous next to any real frame (a descriptor is well under 1 KB, an inbound
// event a few KB), small enough that a peer sending an endless unterminated
// stream cannot exhaust memory.
const MAX_PARTIAL_FRAME_BYTES = 1_000_000;

const SCOPE_LOOKUP_TIMEOUT_MS = 5_000;

class ScopeLookupTimeout extends Error {}

/** The longest a forwarded turn counts as open when its companion never answers. */
const TURN_HOLD_MS = 10 * 60_000;

export interface ConnectorOptions {
  /**
   * Told once for each refused system send, with the service's name (`telegram`, `whatsapp`, `web`) and nothing else: the owner's count
   * (health-recordings.ts). Fire-and-forget: it is never awaited and a throw or a rejection is swallowed, so it cannot change what the
   * sender is told or delay the answer. Absent: nothing is recorded.
   */
  recordSystemSendRefusal?: (channel: string) => unknown;
  /**
   * Told when a turn reaches a gateway and while a gateway's action is being performed, so the relay can tell "in the middle of a
   * chat" from "quiet" before it restarts itself (activity.ts, store-self-heal.ts, #753). Absent: nothing is recorded.
   */
  activity?: RelayActivity;
  /**
   * Re-host store for inbound attachments. Absent, `/relay/media/{id}` 404s —
   * which is the correct degraded behaviour for a connector that forwards no
   * media rather than a reason to fail startup.
   */
  mediaStore?: { get(id: string): { mime: string; bytes: Buffer; filename?: string } | null };
  /**
   * HMAC verify list for the upgrade token in `shared` and `both` mode
   * (`relay.gateway_secret_refs`). Multiple entries support rotation. Not
   * consulted in `derived` mode.
   */
  gatewaySecrets: readonly string[];
  /**
   * The derivation masters (`relay.gateway_key_master_refs`, #597 K1): what
   * `both` and `derived` derive per-gateway keys from. Required in those modes
   * (the constructor refuses without it) and never equal to a `gatewaySecrets`
   * entry: a derivation master is one no gateway profile has held.
   */
  gatewayKeyMasters?: readonly string[];
  /**
   * Which key a gateway signs with (`relay.gateway_key_mode`, #597 K1).
   * Absent is `shared`: a token is signed with a secret itself, as before. One
   * value for both bearer checks, the upgrade and the media plane, because two
   * settings would be two ways to leave one of them on the weaker scheme.
   */
  gatewayKeyMode?: GatewayKeyMode;
  /**
   * The gateway that receives turns no per-trip gateway serves.
   *
   * Under the per-trip architecture (`docs/per-trip-gateway-architecture.md`)
   * a gateway's authenticated id IS the Hermes profile it serves, and routing
   * is exact. This option exists for exactly one transitional reason: the
   * multiplexing gateway serves every profile from one process under one id,
   * so nothing it serves would ever match.
   *
   * Declared rather than inferred. A "if only one gateway is connected, send
   * it everything" rule would look equivalent and behave very differently the
   * moment the single connected gateway happened to be a trip's own — it would
   * hand that companion another trip's conversation. Naming the multiplexing
   * gateway makes the exception visible, auditable, and deletable: remove this
   * option when `multiplex_profiles` goes off and routing becomes strict with
   * no further change.
   */
  fallbackGatewayId?: string;
  telegram: TelegramClient;
  /**
   * The WhatsApp bridge's client (#625 S3), present only when the profile has a
   * `relay.whatsapp` block. The transport of an action is chosen from the chat's
   * BINDING ROW (`route.platform`), never from the frame: a WhatsApp chat with no
   * client here is refused `PLATFORM_UNAVAILABLE`, and no Telegram call is made.
   */
  whatsapp?: WhatsAppClient;
  /**
   * The open WhatsApp binding's real address for a chat alias (`transport_address`),
   * asked once per WhatsApp action after the scope check and never for a Telegram one.
   * Absent with a client: every WhatsApp action fails closed.
   */
  whatsappAddressOf?: (alias: string, tripId: string) => Promise<string | null>;
  /** Shared with the WhatsApp loop, so the two halves agree (edit targets, reply targets, one state line). */
  whatsappLedger?: WhatsAppMessageLedger;
  whatsappState?: BridgeStateTracker;
  /**
   * The web chat room's transport (docs/specs/sprint-9/x-web-group-chat.md, S6), present only when the profile has a working
   * `relay.web_chat` block. Chosen from the chat's BINDING ROW (`route.platform === "web"`), never from the frame, exactly as
   * WhatsApp's is: a web room with no transport here is refused `PLATFORM_UNAVAILABLE` and no Telegram call is made, and a room
   * whose trip has the `web_chat` switch off (or unreadable) is refused `CHAT_NOT_IN_SCOPE` before any side effect.
   */
  web?: WebRoomPort;
  port: number;
  host?: string;
  path?: string;
  log?: (line: string) => void;
  /**
   * Resolves a chat to its route (`resolveChatRoute`), once per outbound
   * action and never cached: it decides whether the calling gateway may act in
   * that chat at all (`outbound-scope.ts`), and whether the chat is
   * mid-interview and therefore one the agent may not write to directly.
   *
   * A function rather than a database handle on purpose: the connector's job is
   * the wire, and giving it a pool would make every relay test carry a schema.
   * Absent, every outbound action is refused (`SCOPE_CHECK_FAILED`): fail
   * closed, the direction inbound routing takes with no database.
   */
  resolveRoute?: (chatId: string) => Promise<ScopeRoute>;
  /**
   * `trip-group` / `trip-room` (trip-chat-alias.ts): a scheduled message made from a private chat names the trip's chat by word, and this
   * turns the word into the gateway's own trip's chat id. Absent or null: the send is refused, as any chat the gateway may not act in.
   */
  resolveChatAlias?: (gatewayId: string, alias: string) => Promise<string | null>;
  /**
   * A reminder aimed at a private chat that once belonged to this gateway's profile and now belongs to another trip's companion is
   * refused CHAT_NOT_IN_SCOPE; with this set (and `relay.private_chat_reroute` allowing the chat's service) a system-started `send` goes to
   * the profile's own trip chat instead (trip-chat-alias.ts). Absent: no reroute.
   */
  resolvePrivateReminder?: (gatewayId: string, chatId: string) => Promise<{ chatId: string; sourcePlatform: string } | null>;
  /**
   * `relay.interviewer_profile`: the id the interviewer's gateway may
   * authenticate under, allowed on interview chats alongside the declared
   * `fallbackGatewayId`. Unset, interview chats belong to the fallback gateway
   * alone.
   */
  interviewerProfile?: string;
  /**
   * How long the route lookup may take before the action is refused
   * (`SCOPE_CHECK_FAILED`). The gateway blocks on a result per frame, so a
   * database that accepts the connection and never answers must not leave it
   * waiting for its own timeout. Default 5 seconds.
   */
  scopeLookupTimeoutMs?: number;
  /**
   * Whether a Hermes profile has an open chat binding. Used for one thing only:
   * the `relay.gateway_identity_unmatched` warning when a gateway connects. It
   * never changes routing or any outbound decision. Absent, the warning is not
   * judged at all (nothing to compare a companion id against).
   */
  profileHasOpenBinding?: (profile: string) => Promise<boolean>;
  /**
   * Delivers an agent message on an interview chat through the router.
   *
   * A1 dropped these outright, and the 2026-09-05 run showed why that is the
   * wrong half of the rule: 17 refused sends against 3 `say_for_chat` calls.
   * The agent kept writing prose, the organizer silently got less
   * conversation, and — worse — a turn that produced nothing looked STALLED,
   * so the watchdog fired on every turn and re-asked the same question over
   * and over.
   *
   * Converting instead of dropping keeps the invariant that matters (the
   * router is still the only writer, and still owns the keyboard, the record
   * and the order) while removing the failure mode: nothing the agent says to
   * the organizer is lost, and a turn that spoke is not mistaken for a stall.
   */
  interviewSay?: (chatId: string, text: string) => Promise<boolean>;
  /**
   * Records whether the assistant's last companion (group) send expects a
   * reply, so the router's addressing gate can auto-capture the very next
   * message in that chat for one turn (migration 0053). `expects` mirrors
   * `SendAction.expectsReply`.
   *
   * Never called on an interview chat — that branch above returns before
   * reaching Telegram at all, so this option only ever sees companion sends.
   * A predicate/setter pair rather than a database handle, same reasoning as
   * `resolveRoute`/`interviewSay`: the connector's job is the wire.
   */
  setExpectsReply?: (chatId: string, expects: boolean) => Promise<void>;
  /**
   * Called after every companion send that reached Telegram, to renew the
   * per-person conversation window on the chat's binding (the member the
   * assistant is talking with keeps being heard without its name for five
   * minutes after its last message). Unlike `setExpectsReply` it does not
   * depend on whether the message was a question. Same failure rule: a write
   * error is logged and never turns a delivered message into a failure. Never
   * called on an interview chat.
   */
  renewConversation?: (chatId: string) => Promise<void>;
  /**
   * The relay's assistant-event emitter (#177), told what became of each
   * companion `send` once Telegram has answered. Synchronous and unable to
   * throw, so the reply's own result is never delayed by it. Absent — the
   * default — records nothing. Never called for an interview chat.
   */
  assistantEvents?: ReplyObserver;
  /**
   * Trip moments (trip-moments.ts): asked about each companion send, with the id the send replies to and the latest turn this
   * connector forwarded to the chat, whether it may go out and with what buttons. A moment turn is the one case where the answer
   * is not "deliver": the companion's reply to it posts nothing (organizer_draft, publish) or is one draft with a Save button
   * (ask_in_chat). Absent - the default - every send is delivered as it always was. Never called on an interview chat.
   */
  outboundGuard?: (chatId: string, replyTo: string | undefined, latestTurnId: string | undefined, content: string) =>
    | { kind: "deliver"; replyMarkup?: InlineKeyboard; sent?: (messageId: string) => void }
    | { kind: "suppress"; reason: string };
  /**
   * The trip's language, for the relay's own reply to `/new` (start-fresh.ts, `resetAcknowledgement`). A function rather than
   * a database handle, like `resolveRoute`. Absent or failing, the reply is English: the family still gets one.
   */
  languageOf?: (tripId: string) => Promise<"he" | "en">;
  /**
   * The trip site's address (the trip's `companion_intro.private_url`, as the group intro reads it), for the links a Telegram or
   * WhatsApp message gets in place of the companion's id-only tokens (web/tokens.ts; S8, AC-32). A function rather than a database
   * handle, like `languageOf`. Absent, failing or null: recognised tokens are removed from those messages and the relay logs it
   * once per trip; a host is never guessed. The web room is not rewritten at all (the site draws its own cards).
   */
  siteUrlOf?: (tripId: string) => Promise<string | null>;
  /**
   * Which services may receive what the system starts (docs/specs/sprint-9/x-system-send-channels.md). A `send` to a chat on a service that is
   * off, when no person wrote in that chat within the reply window, is refused SYSTEM_SEND_NOT_ALLOWED before any transport. Absent: the default
   * policy (Telegram and web on, WhatsApp off).
   */
  systemSends?: SystemSendPolicy;
  /** The clock for the pending-reset markers (`PendingResets`); tests move it. Default `Date.now`. */
  now?: () => number;
  /**
   * The "one moment, checking" notice's clock (interim.ts). Tests only: the production values are the constants in interim.ts, and a
   * scheduler is how a test moves time without touching the global `setTimeout` the rest of the harness waits on.
   */
  /** The matcher for Hermes failure notices (hermes-failure-notice.ts). Tests only: it defaults to the one over the data file. */
  hermesNoticeMatcher?: (text: string) => NoticeVerdict;
  interim?: { scheduler?: InterimScheduler; delayMs?: number; retireMs?: number; capMs?: number; renewMs?: Partial<Record<InterimPlatform, number>> };
}

/** Ids the relay gives its own turns (trip-moments.ts): never a Telegram message id. */
const SYNTHETIC_TURN_ID = /^k(?:moment|save)-/;
const KEYBOARDS_MAX = 200;
const NO_NOTICE: NoticeVerdict = { kind: "none" };

/**
 * The leak verdict for an outbound text. On the web path the text the room will show (toWebText undoes MarkdownV2 escapes) is
 * checked too (boundary review of S6, Low 1): a notice on the raw text can hide a worse kind behind an escape, and the worse wins.
 */
function leakVerdictFor(content: string, web: boolean): LeakVerdict {
  const raw = detectInternalLeak(content);
  if (!web || (raw.leaks && raw.kind !== "gateway_notice")) return raw;
  const shown = detectInternalLeak(toWebText(content));
  return shown.leaks && (!raw.leaks || shown.kind !== "gateway_notice") ? shown : raw;
}

/** Whether a send is only a Hermes gateway notice (#807): the companion's turn is still running, so nothing about it settles. */
function isGatewayNoticeOnly(content: string, web: boolean): boolean {
  const verdict = leakVerdictFor(content, web);
  return verdict.leaks && verdict.kind === "gateway_notice";
}

export class RelayConnector {
  private readonly wss: WebSocketServer;
  private readonly http: Server;
  /**
   * Connected gateways, keyed by the Hermes profile each one serves.
   *
   * The key comes from the authenticated upgrade token, never from anything a
   * gateway says about itself in-band — same authority rule the tenant stamp
   * follows in `normalize.ts`. A Set per key rather than a single socket
   * because a restarting gateway can briefly overlap with itself, and dropping
   * the old socket early would lose the turn in flight on it.
   */
  private readonly gateways = new Map<string, Set<WebSocket>>();
  private readonly log: (line: string) => void;
  /** Which forwarded group turns named the assistant, so a silence reply to one is counted (stay-silent.ts). */
  private readonly explicitTurns = new ExplicitTurns();
  /** When a person last wrote in each chat: a send inside the reply window of it is an answer, not system-started. */
  private readonly inboundClock: InboundClock;
  private readonly systemSends: SystemSendPolicy;
  /** Refusals since start, per service: counted for the owner, never with text or a chat id. */
  readonly systemSendRefusals: Record<string, number> = {};
  /**
   * Hermes failure notices the relay kept out of a reply, per trip per UTC day (`<trip>|<yyyy-mm-dd>`), since start. A count and nothing
   * else: no text, no chat id. The same event is a `relay.hermes_failure_notice` log line, which is what survives a restart.
   */
  readonly hermesNoticeCounts = new Map<string, number>();
  /** When the relay last said its own line in place of a notice, per chat and turn (hermes-failure-notice.ts): once per turn. */
  private readonly noticeLines = new Map<string, number>();
  /**
   * `/new` messages handed to a gateway whose Hermes reset banner has not come back yet (start-fresh.ts, `PendingResets`).
   * Public for tests, which read it; nothing outside this class writes to it.
   */
  readonly pendingResets: PendingResets;
  /** Buttons the relay put on a message (trip moments' Save), by chat and message id, so an edit does not lose them. Bounded. */
  private readonly keyboards = new Map<string, InlineKeyboard>();
  private readonly path: string;
  /**
   * What was asked of the companion in a group and what it answered (group-exchange.ts). The connector is where a reply is known to
   * have been DELIVERED, so it writes the answers; the pollers' gate writes the asks and reads both, through this same object
   * (both pollers hold the connector, so there is one store and no wiring in server.ts to forget).
   */
  readonly groupExchanges: GroupExchanges;
  /** The WhatsApp transport, when a client is configured. */
  private readonly whatsapp: WhatsAppOutbound | null;
  /** Trips whose missing site address has been logged: once each, so a trip with none does not flood the log. */
  private readonly tokenSiteWarned = new Set<string>();
  /** The "one moment, checking" notices of the turns in flight (interim.ts). Sent straight to the transport, never through `send`. */
  private readonly interim: InterimNotices;

  constructor(private readonly options: ConnectorOptions) {
    this.groupExchanges = new GroupExchanges(options.now);
    this.inboundClock = new InboundClock(options.now);
    this.systemSends = options.systemSends ?? systemSendPolicy(undefined);
    // A connector in `both`/`derived` with no usable derivation master, or one
    // that equals a shared secret, would authenticate nothing it should: refuse
    // to be built (field names only, never a value).
    const masterProblem = gatewayKeyMasterProblem(
      options.gatewayKeyMode ?? "shared",
      options.gatewaySecrets,
      options.gatewayKeyMasters ?? [],
    );
    if (masterProblem) throw new Error(masterProblem);
    this.log = options.log ?? (() => {});
    this.interim = new InterimNotices({
      deliver: (turn) => this.deliverInterim(turn),
      ...(options.interim?.scheduler ? { scheduler: options.interim.scheduler } : {}),
      ...(options.interim?.delayMs !== undefined ? { delayMs: options.interim.delayMs } : {}),
      ...(options.interim?.retireMs !== undefined ? { retireMs: options.interim.retireMs } : {}),
      ...(options.interim?.capMs !== undefined ? { capMs: options.interim.capMs } : {}),
      ...(options.interim?.renewMs ? { renewMs: options.interim.renewMs } : {}),
      resolve: (turn) => this.interimContext(turn.chatId),
      pulse: (chatId, ctx) => this.pulseWorking(chatId, ctx),
      stopPulse: (chatId, ctx) => this.stopWorking(chatId, ctx),
      // One fixed-word line per outcome, never an id or a word of the notice. The platform and the trip id say where it went: ids, no text.
      log: (outcome, ctx) => this.log(structuredLog(outcome === "failed" ? "warn" : "info", "relay.interim_notice", {
        outcome, ...(ctx ? { platform: ctx.platform, trip_id: ctx.tripId } : {}),
      })),
      logWorking: (event, info) => this.log(structuredLog(info.reason === "failures" ? "warn" : "info", "relay.working_indicator", {
        phase: event, platform: info.ctx.platform, trip_id: info.ctx.tripId, ...(info.reason ? { reason: info.reason } : {}), pulses: info.pulses,
      })),
    });
    this.pendingResets = new PendingResets(options.now);
    this.path = options.path ?? "/relay";
    this.whatsapp = options.whatsapp
      ? new WhatsAppOutbound({
          client: options.whatsapp,
          addressOf: options.whatsappAddressOf ?? (async () => null),
          ledger: options.whatsappLedger ?? new WhatsAppMessageLedger(),
          state: options.whatsappState ?? new BridgeStateTracker(this.log),
          log: this.log,
        })
      : null;
    this.http = createServer((req, res) => {
      // The media plane is the one HTTP surface here: the gateway GETs a
      // re-hosted attachment it was handed by reference on an inbound event.
      // Same bearer scheme as the WS upgrade (contract §"Inbound media"), so
      // an unauthenticated caller cannot read an organizer's document.
      const url = new URL(req.url ?? "/", "http://localhost");
      const media = /^\/relay\/media\/([0-9a-f]{32})$/.exec(url.pathname);
      if (media && req.method === "GET") {
        if (!this.authorizeBearer(req)) {
          res.writeHead(401, { "content-type": "text/plain" });
          res.end("Unauthorized");
          return;
        }
        const entry = this.options.mediaStore?.get(media[1]!);
        if (!entry) {
          // Unknown and expired are one answer on purpose: distinguishing them
          // would confirm that an id was once valid.
          res.writeHead(404, { "content-type": "text/plain" });
          res.end("Not found");
          return;
        }
        res.writeHead(200, {
          "content-type": entry.mime || "application/octet-stream",
          "content-length": String(entry.bytes.length),
          "content-disposition": contentDispositionFor(entry.filename),
        });
        res.end(entry.bytes);
        return;
      }
      // The relay endpoint is WS-only; a plain GET is a misconfiguration, not
      // a health check, so it should say so rather than 200.
      res.writeHead(426, { "content-type": "text/plain" });
      res.end("Upgrade required");
    });
    this.wss = new WebSocketServer({ noServer: true });
    this.http.on("upgrade", (request, socket, head) => {
      if (!this.authorizeUpgrade(request)) {
        // Reject at the HTTP layer before the WS handshake completes; the
        // gateway reads this as a refused upgrade.
        socket.write(`HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n`);
        socket.destroy();
        this.log(structuredLog("warn", "relay.upgrade_rejected", {}));
        return;
      }
      const url = new URL(request.url ?? "/", "http://localhost");
      if (url.pathname !== this.path) {
        socket.write(`HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n`);
        socket.destroy();
        return;
      }
      // The identity is re-derived rather than carried from authorizeUpgrade:
      // one place decides what a token means, and the routing key is that
      // decision rather than a copy of it.
      const gatewayId = this.bearerIdentity(request);
      if (!gatewayId) {
        socket.write(`HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n`);
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(request, socket, head, (ws) => this.onConnection(ws, gatewayId));
    });
  }

  /**
   * Verifies the `Authorization: Bearer` upgrade token (§6.1).
   *
   * The authenticated identity comes from the token payload alone. The
   * contract is explicit that the tenant must never be taken from the `hello`
   * frame, so nothing the gateway asserts about itself in-band is trusted
   * here.
   */
  private authorizeUpgrade(request: IncomingMessage): boolean {
    const gatewayId = this.bearerIdentity(request);
    if (!gatewayId) return false;
    this.log(structuredLog("info", "relay.gateway_authenticated", { gateway_id: gatewayId }));
    return true;
  }

  /** The media plane uses the same token scheme, without the connect log line. */
  private authorizeBearer(request: IncomingMessage): boolean {
    return this.bearerIdentity(request) !== null;
  }

  private bearerIdentity(request: IncomingMessage): string | null {
    const header = request.headers.authorization;
    if (typeof header !== "string") return null;
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    if (!match?.[1]) return null;
    return verifyUpgradeToken(
      match[1],
      this.options.gatewaySecrets,
      undefined,
      this.options.gatewayKeyMode ?? "shared",
      this.options.gatewayKeyMasters ?? [],
    ) ?? null;
  }

  /** Gateway ids already warned about as matching no identity: once per id per process, not once per reconnect. */
  private readonly unmatchedWarned = new Set<string>();

  /**
   * A gateway whose id is neither an interviewer identity (`interviewerProfile`
   * or the declared multiplex id) nor a companion profile with an open binding
   * is logged once (`relay.gateway_identity_unmatched`, gateway id and a fixed
   * reason, no chat data). Observation only: it runs off the connection path,
   * never throws, and changes no routing. A failed lookup warns nothing, since
   * nothing can be concluded from it.
   */
  private async checkGatewayIdentity(gatewayId: string): Promise<void> {
    const lookup = this.options.profileHasOpenBinding;
    if (!lookup || this.unmatchedWarned.has(gatewayId)) return;
    if (gatewayId === this.options.interviewerProfile || gatewayId === this.options.fallbackGatewayId) return;
    try {
      if (await lookup(gatewayId)) return;
    } catch {
      return;
    }
    if (this.unmatchedWarned.has(gatewayId)) return;
    this.unmatchedWarned.add(gatewayId);
    this.log(structuredLog("warn", "relay.gateway_identity_unmatched", {
      gateway_id: gatewayId,
      reason: "matches_no_interviewer_identity_and_no_open_binding",
    }));
  }

  private onConnection(ws: WebSocket, gatewayId: string): void {
    void this.checkGatewayIdentity(gatewayId);
    let peers = this.gateways.get(gatewayId);
    if (!peers) {
      peers = new Set<WebSocket>();
      this.gateways.set(gatewayId, peers);
    }
    peers.add(ws);
    this.log(
      structuredLog("info", "relay.gateway_connected", {
        gateway_id: gatewayId,
        gateways: this.gateways.size,
        sockets: this.socketCount,
      }),
    );

    // Newline-delimited over the socket, NOT one frame per WS message. The
    // gateway happens to send one per message today, but the protocol is
    // defined by the delimiter, so carry a partial across chunks rather than
    // assuming message boundaries line up with frame boundaries.
    let carry = "";
    ws.on("message", (raw) => {
      const split = splitFrames(String(raw), carry);
      carry = split.carry;
      // A peer that never sends a newline would otherwise grow this buffer
      // without bound. Drop the partial rather than accumulate it: the next
      // newline resynchronises the stream, and one lost frame beats unbounded
      // memory growth driven by whatever is on the other end of the socket.
      if (carry.length > MAX_PARTIAL_FRAME_BYTES) {
        this.log(structuredLog("warn", "relay.partial_frame_discarded", { bytes: carry.length }));
        carry = "";
      }
      for (const frame of split.frames) void this.onFrame(ws, frame, gatewayId);
    });
    ws.on("close", () => {
      const set = this.gateways.get(gatewayId);
      set?.delete(ws);
      // Drop the empty key rather than leave it: `canReachProfile` answers off
      // this map, and a key with no sockets would report a stopped trip as
      // reachable — precisely the false healthy state migration 0042 exists to
      // stop us from reporting.
      if (set && set.size === 0) this.gateways.delete(gatewayId);
      this.log(
        structuredLog("info", "relay.gateway_disconnected", {
          gateway_id: gatewayId,
          gateways: this.gateways.size,
          sockets: this.socketCount,
        }),
      );
    });
    ws.on("error", (error) => {
      this.log(
        structuredLog("warn", "relay.socket_error", {
          safe_error_code: error instanceof Error ? error.name : "UNKNOWN",
        }),
      );
    });
  }

  private async onFrame(ws: WebSocket, raw: string, gatewayId: string): Promise<void> {
    const frame = decodeFrame(raw);
    // A malformed frame must not close the socket: the gateway would redial
    // straight into the same failure and spin.
    if (!frame) {
      this.log(structuredLog("warn", "relay.malformed_frame", {}));
      return;
    }

    switch (frame.type) {
      case "hello":
        // One descriptor per hello — the gateway may front several identities
        // on one socket and resolves its handshake on the first descriptor.
        this.send(ws, { type: "descriptor", descriptor: TELEGRAM_DESCRIPTOR });
        return;
      case "outbound":
        await this.onOutbound(ws, frame, gatewayId);
        return;
      case "interrupt":
      case "going_idle":
      case "inbound_ack":
        // Accepted and ignored: none of these need an answer, and a connector
        // that closed on them would break a gateway that legitimately sends
        // them. Buffered delivery and scale-to-zero are not implemented.
        return;
      default:
        this.log(structuredLog("info", "relay.unknown_frame_type", { frame_type: String(frame.type) }));
        return;
    }
  }

  private async onOutbound(ws: WebSocket, frame: Record<string, unknown>, gatewayId: string): Promise<void> {
    const requestId = frame.requestId;
    if (typeof requestId !== "string") {
      // Without a requestId there is nothing to resolve, so this can only be
      // logged — answering would resolve some other request.
      this.log(structuredLog("warn", "relay.outbound_without_request_id", {}));
      return;
    }

    const action = parseOutboundAction(frame.action);
    if (!action) {
      // Unimplemented or malformed op. The gateway is blocked on this
      // requestId, so it gets an explicit failure rather than a timeout.
      this.send(ws, {
        type: "outbound_result",
        requestId,
        result: { success: false, error: "UNSUPPORTED_OP" },
      });
      return;
    }

    let result: OutboundResult;
    const endActivity = this.options.activity?.begin();
    // The companion's message in a chat answers the turn it was handed (a typing indicator or an edit does not: it is still working).
    if (action.op === "send") this.options.activity?.release(action.chat_id);
    try {
      result = await this.performAction(action, gatewayId);
    } catch (error) {
      this.log(
        structuredLog("error", "relay.outbound_failed", {
          op: action.op,
          safe_error_code: error instanceof Error ? error.name : "UNKNOWN",
        }),
      );
      result = { success: false, error: "SEND_FAILED" };
    } finally {
      endActivity?.();
    }
    this.send(ws, { type: "outbound_result", requestId, result });
  }

  /**
   * `gatewayId` is the authenticated id closed over at connection, never
   * anything read from a frame. The scope check is the first thing here: a
   * refused action reaches no branch below, so it has no side effect.
   */
  private async performAction(
    action: ReturnType<typeof parseOutboundAction>,
    gatewayId: string,
  ): Promise<OutboundResult> {
    if (!action) return { success: false, error: "UNSUPPORTED_OP" };
    // A trip chat named by word (a scheduled message made from a private chat): `send` only, replaced by the real id BEFORE the scope check,
    // so everything below treats it as the id the gateway had sent. An unresolved word is refused like any chat out of scope.
    if (action.op === "send" && isTripChatAlias(action.chat_id)) {
      let resolved: string | null = null;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        // Bounded like the scope lookup that follows it: a database that never answers is a refusal, not a hung gateway.
        const timedOut = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new ScopeLookupTimeout()), this.options.scopeLookupTimeoutMs ?? SCOPE_LOOKUP_TIMEOUT_MS);
        });
        resolved = (await Promise.race([Promise.resolve(this.options.resolveChatAlias?.(gatewayId, action.chat_id) ?? null), timedOut])) ?? null;
      } catch (error) {
        if (error instanceof ScopeLookupTimeout) {
          this.log(structuredLog("warn", "relay.chat_alias_unresolved", { op: action.op, gateway_id: gatewayId, alias: action.chat_id, reason: "lookup_timeout" }));
          return { success: false, error: SCOPE_CHECK_FAILED };
        }
        resolved = null;
      } finally {
        clearTimeout(timer);
      }
      if (!resolved) {
        this.log(structuredLog("warn", "relay.chat_alias_unresolved", { op: action.op, gateway_id: gatewayId, alias: action.chat_id }));
        return { success: false, error: CHAT_NOT_IN_SCOPE };
      }
      // The send comes from another chat: its reply_to names a message there, and must not pass for an answer in this one.
      const { reply_to: _dropped, ...rest } = action;
      // `trip-room` names the web room itself, so the send is the ROOM's: it carries the room's thread unless it already carries one (a
      // private session's own thread is kept, and the web transport refuses it there). Without this, a scheduled message to the room was
      // refused after any private turn (boundary re-check of #953, N1).
      const roomAlias = action.chat_id === TRIP_ROOM_ALIAS && rest.threadId === undefined;
      action = { ...rest, chat_id: resolved, ...(roomAlias ? { threadId: ROOM_THREAD } : {}) };
    }
    let scope = await this.checkScope(action, gatewayId);
    // A system-started reminder to a private chat this profile no longer owns: the trip's own chat gets it (never the private chat).
    // Only a send the scheduler marks as its own (a well-formed `metadata.job_id`) is a reminder. An answer, a picture in an answer, a
    // question, a notice carry none and are never rerouted, even when the relay no longer holds the question (after a restart). A
    // send that names a message it answers is an answer too: a scheduled delivery carries no reply_to (Hermes at the pinned revision).
    if (!scope.ok && scope.result.error === CHAT_NOT_IN_SCOPE && action.op === "send" && this.options.resolvePrivateReminder
      && action.jobId !== undefined && action.reply_to === undefined
      && !this.inboundClock.recent(action.chat_id, this.systemSends.replyWindowMs)
      && !this.inboundClock.answers(action.chat_id, action.reply_to)) {
      let fallback: { chatId: string; sourcePlatform: string } | null = null;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        // Bounded like the alias lookup: a database that never answers is a refusal, not a hung gateway or a late send.
        const timedOut = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new ScopeLookupTimeout()), this.options.scopeLookupTimeoutMs ?? SCOPE_LOOKUP_TIMEOUT_MS); });
        fallback = (await Promise.race([Promise.resolve(this.options.resolvePrivateReminder(gatewayId, action.chat_id)), timedOut])) ?? null;
      } catch (error) {
        if (error instanceof ScopeLookupTimeout) return { success: false, error: SCOPE_CHECK_FAILED };
        fallback = null;
      } finally { clearTimeout(timer); }
      if (fallback && this.systemSends.reroutesPrivate(fallback.sourcePlatform)) {
        this.log(structuredLog("info", "relay.private_reminder_rerouted", { gateway_id: gatewayId, source_platform: fallback.sourcePlatform }));
        const { reply_to: _dropped, ...rest } = action;
        // Rerouted to the trip's WEB ROOM (a trip with no Telegram group): it is the room's, as a `trip-room` send is, unless it already
        // carries a thread of its own (re-check of #954, R1: with no thread it was refused on a trip with private conversations on).
        const toRoom = WEB_ROOM_CHAT_ID.test(fallback.chatId) && rest.threadId === undefined;
        action = { ...rest, chat_id: fallback.chatId, ...(toRoom ? { threadId: ROOM_THREAD } : {}) };
        scope = await this.checkScope(action, gatewayId);
      }
    }
    if (!scope.ok) return scope.result;
    const route = scope.route;
    const telegram = this.options.telegram;
    // The transport, from the binding row (checkScope has already refused a chat whose
    // id shape and row platform disagree). A WhatsApp chat on a relay with no WhatsApp
    // client is refused here, before any branch below, so no Telegram call is made.
    const whatsapp = route.kind === "companion" && route.platform === "whatsapp";
    // The trip the scope check approved: the WhatsApp address is read for THIS trip's binding only.
    const tripId = route.kind === "companion" ? route.tripId : "";
    if (whatsapp && !this.whatsapp) {
      this.log(structuredLog("warn", "relay.outbound_platform_unavailable", { op: action.op, platform: "whatsapp" }));
      return { success: false, error: PLATFORM_UNAVAILABLE };
    }
    // A web chat room (`web_<hex>@r`) is refused BEFORE the switch below unless it has a transport and its trip's switch is on, for
    // every op: that switch sends anything that is not WhatsApp to Telegram, and a room must never reach Telegram. The scope check
    // has already run, so only the room's own gateway gets this far; the trip is the one the scope check approved.
    const web = route.kind === "companion" && route.platform === "web";
    const webPort = this.options.web;
    // Which transport this action reaches, for a log line that must say so without carrying text.
    const platform = web ? "web" : whatsapp ? "whatsapp" : "telegram";
    if (web) {
      if (!webPort) {
        this.log(structuredLog("warn", "relay.outbound_platform_unavailable", { op: action.op, platform: "web" }));
        return { success: false, error: PLATFORM_UNAVAILABLE };
      }
      // AC-24: with the switch off for the trip, outbound to its room is refused. Unreadable is off.
      if (!(await webPort.enabled(tripId))) {
        this.log(structuredLog("warn", "relay.outbound_platform_switched_off", { op: action.op, platform: "web" }));
        return { success: false, error: WEB_NOT_IN_SCOPE };
      }
    }
    // A private web conversation's session (`conv-N`) speaks only into its own conversation on the site. A send from it to any
    // other chat (the trip's Telegram or WhatsApp group, a DM) is refused here, whatever it names: those transports have no private
    // conversation to put it in (boundary review 2026-12-26, F3). The guard plugin blocks the tools that would ask for it; this is the wire.
    // Only a send carries its session's thread (an edit is placed by the row it edits, web/outbound.ts).
    const privateThread = action.op === "send" && conversationOfThread(action.threadId) !== null;
    if (!web && privateThread) {
      this.log(structuredLog("warn", "relay.private_thread_off_web_refused", { op: action.op, platform }));
      return { success: false, error: PRIVATE_THREAD_OFF_WEB };
    }
    // WHICH SERVICES MAY RECEIVE WHAT THE SYSTEM STARTS (x-system-send-channels.md, C-2 to C-4). A `send` is an ANSWER when a person wrote in this chat within the
    // reply window, or when it names (`reply_to`) a message the relay delivered from this chat in the last two hours (a slow turn's answer); otherwise it is
    // system-started (a scheduled message, a reminder) and goes only to a service the profile allows. An `edit` can start new messages too (WhatsApp sends
    // every chunk after the first as a NEW message), so it is held to the window. Refused BEFORE any transport, with a closed line (the service and the
    // operation, never the text or the chat id). Typing and chat-info are not messages.
    if ((action.op === "send" || action.op === "edit") && route.kind === "companion" && !this.systemSends.allows(platform)
      && !this.inboundClock.recent(action.chat_id, this.systemSends.replyWindowMs)
      && !(action.op === "send" && this.inboundClock.answers(action.chat_id, action.reply_to))) {
      this.systemSendRefusals[platform] = (this.systemSendRefusals[platform] ?? 0) + 1;
      this.log(structuredLog("warn", "relay.system_send_refused", { op: action.op, platform, refused_total: this.systemSendRefusals[platform] }));
      reportSystemSendRefusal(platform, this.options.recordSystemSendRefusal);
      return { success: false, error: SYSTEM_SEND_NOT_ALLOWED };
    }
    switch (action.op) {
      case "send": {
        // Last gate before the organizer. See internal-leak.ts: the agent has
        // been told three times not to narrate its own plumbing and each new
        // model finds a new way to do it, so the check lives here rather than
        // in a prompt. Suppressed, not rewritten — a half-redacted sentence is
        // worse than a missing one.
        // TRACK 4 · one voice, one writer.
        //
        // On an interview chat the agent has exactly two ways to reach the
        // organizer — `say_for_chat` and `ask_question_for_chat` — and both go
        // through the router, which owns the keyboard, the record and the
        // order of things. Anything arriving here instead is the agent talking
        // past all of that, and six live runs say what that produces:
        // chain-of-thought narration, third-person commentary about "the
        // router", its own correction notes read back to the organizer,
        // option questions degraded to numbered lists, prose requests for an
        // approval no tool could act on, and two floods.
        //
        // Every one of those was a prompt rule first, and every prompt rule
        // failed live at least once. This is the same rule expressed where it
        // cannot be talked around.
        if (route.kind === "interview") {
          // The leak filter still applies, and still DROPS rather than
          // converts: a message naming field ids or tool names is one the
          // organizer must not read, whichever door it arrives through.
          const interviewLeak = detectInternalLeak(action.content);
          if (interviewLeak.leaks) {
            this.log(structuredLog("warn", "relay.internal_leak_suppressed", {
              matched: interviewLeak.term,
              op: action.op,
              platform,
            }));
            return { success: true };
          }
          const converted =
            this.options.interviewSay
              ? await this.options.interviewSay(action.chat_id, action.content)
              : false;
          this.log(structuredLog("info", converted ? "relay.agent_send_converted" : "relay.agent_send_refused", {
            chat_id: action.chat_id,
            reason: converted ? "ROUTED_THROUGH_SAY" : "INTERVIEW_ROUTES_THROUGH_ROUTER",
            length: action.content.length,
          }));
          // Reported as delivered either way: the gateway's per-request future
          // has to resolve, and there is nothing here it could usefully retry.
          return { success: true };
        }

        // The companion has answered, or chosen not to, or been held back: whichever it was, the turn this send names is over, and its
        // "one moment, checking" notice (interim.ts) goes with it. Here, before the verdicts below, so every outcome - delivered, the
        // silence sentinel, a leak suppression, the moments hold-back, a reset-banner replacement - cancels it, and no later branch can
        // forget to. Fire and forget: the notice's removal never delays or fails the answer.
        // Except a Hermes gateway NOTICE ("Redirected current run", "/sethome", the "⏳ Working" heartbeat): the turn is still running,
        // so its notice stays (#807). Decided exactly as the notice branch below decides it, raw text and the room's text alike.
        // A Hermes FAILURE notice (hermes-failure-notice.ts) is the opposite: the turn it reports is over, so it settles like any send. Its verdict
        // wins over the gateway-notice stems above: a failure notice that happens to carry one of them still ends the turn. One kind is about a
        // message Hermes REFUSED (another turn running, the gateway draining): the reply names the refused message, so only that turn's notice and
        // cap go - never the chat's ticker, and never the turn that is running (it is still being worked on and will be answered).
        const earlyNotice = route.kind === "companion" ? this.hermesNotice(action.content) : NO_NOTICE;
        if (earlyNotice.kind === "notice") {
          if (earlyNotice.refused && earlyNotice.keep === "") void this.interim.settleNamed(action.chat_id, action.reply_to);
          else void this.interim.settle(action.chat_id, action.reply_to);
        } else if (!isGatewayNoticeOnly(action.content, web)) void this.interim.settle(action.chat_id, action.reply_to);

        // The companion chose not to answer a message in the conversation
        // window that was not meant for it (stay-silent.ts). Nothing goes to
        // Telegram, success goes back to the gateway (its per-request future has
        // to resolve), and NOTHING else changes: the conversation window is not
        // renewed and the "?" window is neither opened nor cleared, because the
        // companion said nothing. Booleans only in the log.
        const verdict = silenceVerdict(action.content);
        // The room shows toWebText(content), which undoes MarkdownV2 escapes, so an escaped sentinel would pass the check
        // on the raw text and appear clean in the room. Check what the room will show too (boundary review of S6, Low 1).
        const webVerdict = web ? silenceVerdict(toWebText(action.content)) : null;
        if (verdict.kind === "silent" || webVerdict?.kind === "silent") {
          if (route.kind === "companion" && !web) this.groupExchanges.closed(action.chat_id, tripId, action.reply_to);
          this.log(structuredLog("info", "trip_bot.companion_stayed_silent", { silent: true }));
          // WhatsApp keeps "typing..." up until it is switched off or expires (~25 s), unlike
          // Telegram's 5 s: the companion's own typing would hang over a reply that never comes.
          if (whatsapp) await this.whatsapp!.typing(action.chat_id, tripId, "paused").catch(() => undefined);
          // The room's turn is over: the companion chose to say nothing, so the next addressed message may go.
          if (web) webPort!.replied(action.chat_id, "silent", { replyTo: action.reply_to, threadHint: action.threadId });
          // Silence on a message that NAMED the assistant is a defect, not a
          // judgement call: nothing can be sent (no answer to invent), but it is
          // logged and recorded so the daily report counts it. Booleans only.
          const onAddressed = this.explicitTurns.wasExplicit(action.chat_id, action.reply_to);
          if (onAddressed) this.log(structuredLog("warn", "trip_bot.silence_on_addressed_turn", { silent: true }));
          this.options.assistantEvents?.replySent(
            action.chat_id, "suppressed", action.content.length, action.reply_to,
            onAddressed ? { silentOnAddressed: true } : undefined,
          );
          return { success: true };
        }
        let content = verdict.content;
        let expectsReply = action.expectsReply;
        // Whether this send is the companion's answer to a member, for the group's recent-exchange memory. The relay's own
        // replacement for a `/new` banner is not.
        let isAnswer = true;

        // Hermes's reply to a `/new` this relay forwarded: its banner names the model and the provider, in English, and the leak
        // check does not catch it. It is DROPPED and the relay's own short reply goes out in its place (start-fresh.ts). Only a
        // banner, and only with a marker made by a `/new` forwarded to this chat a moment ago; anything else - a confirmation
        // prompt, an error, an ordinary answer, a banner nobody asked for - is left to the checks below as it came. The reset
        // itself already happened in Hermes: this changes the words, never the effect. The replacement ends the matter, so it
        // never opens the reply-capture window, whatever the banner's random tip ended with.
        if (route.kind === "companion" && this.pendingResets.count(action.chat_id) > 0 && isHermesResetBanner(content)) {
          const marker = this.pendingResets.claim(action.chat_id, action.reply_to);
          if (marker) {
            const language = await this.options.languageOf?.(route.tripId).catch(() => "en" as const) ?? "en";
            content = resetAcknowledgement(language);
            expectsReply = false;
            isAnswer = false;
            this.log(structuredLog("info", "trip_bot.session_reset_banner_replaced", { language }));
          }
        }

        // A Hermes FAILURE or EXPLAINER notice in the reply (hermes-failure-notice.ts): operator language that names a model, a provider or a
        // command, delivered to a family because a turn went wrong. What the companion itself wrote is kept; the notice is not.
        //   a real answer with the notice appended      -> the answer goes on, alone, through every check below;
        //   a notice by itself, in a GROUP (Telegram, WhatsApp) -> nothing is delivered, and the turn is settled exactly as the silence sentinel
        //       settles it (the interim and the indicator went above; the group's exchange is closed, WhatsApp typing is switched off);
        //   a notice by itself, in a private chat or the web room -> the relay's own short line instead, so the person who asked is not left
        //       waiting on nothing (the reset-banner precedent: never an answer, never opens the reply window);
        //   a notice about a message Hermes REFUSED (another turn running, gateway draining) -> only that message's interim and cap went above; in a
        //       group nothing is said, in a private chat or the room the relay's own "send it again" line is, and the room's slot is not freed
        //       (the turn that is running still holds it).
        // The web room is a group by `chatKind` but is decided here on its own: one member is waiting in front of it for this turn.
        const notice = route.kind === "companion" && isAnswer ? this.hermesNotice(content) : NO_NOTICE;
        let keepsRoomTurn = false;
        // The claim on this turn's one relay line (below): given back when the send fails, so the gateway's retry is not swallowed.
        let noticeLineKey: string | undefined;
        const releaseNoticeLine = (): void => { if (noticeLineKey !== undefined) this.noticeLines.delete(noticeLineKey); };
        if (notice.kind === "notice") {
          const group = !web && chatKind(action.chat_id) !== "private";
          const base = { op: action.op, platform, chat_kind: chatKind(action.chat_id), key: notice.key, trip_id: tripId };
          if (notice.keep !== "") {
            content = notice.keep;
            this.noteHermesNotice("stripped", base);
          } else if (group) {
            // WhatsApp typing is the chat's, and for a refused message the running turn still owns it: only a failed turn switches it off.
            if (notice.refused) {
              if (action.reply_to) this.groupExchanges.closed(action.chat_id, tripId, action.reply_to);
            } else {
              this.groupExchanges.closed(action.chat_id, tripId, action.reply_to);
              if (whatsapp) await this.whatsapp!.typing(action.chat_id, tripId, "paused").catch(() => undefined);
            }
            this.noteHermesNotice(notice.refused ? "dropped" : "suppressed", base);
            this.options.assistantEvents?.replySent(action.chat_id, "suppressed", content.length, action.reply_to);
            return { success: true };
          } else {
            // A failed turn can arrive as two notice-only sends (the explainer, then the failed-turn line): one line to the person, not two.
            const claimed = this.claimNoticeLine(action.chat_id, action.reply_to, notice.refused);
            if (claimed === "duplicate") {
              this.noteHermesNotice("deduped", base);
              return { success: true };
            }
            noticeLineKey = claimed;
            const language = await this.options.languageOf?.(tripId).catch(() => "en" as const) ?? "en";
            const words = notice.refused ? HERMES_NOTICE_NOT_TAKEN : HERMES_NOTICE_REPLACEMENT;
            content = words[language] ?? words.en;
            expectsReply = false;
            isAnswer = false;
            keepsRoomTurn = notice.refused;
            this.noteHermesNotice("replaced", { ...base, language });
          }
        }

        const leak = leakVerdictFor(content, web);

        // A gateway NOTICE (internal-leak.ts, `gateway_notice`): Hermes reporting on itself - "/sethome" on a session's first
        // message, "Redirected current run", a model fallback - while the companion's turn is STILL RUNNING. It is not an answer
        // and is not the end of anything, so it is dropped and nothing about the turn changes: the web room's slot stays taken and the
        // member's row stays in progress, the group's pending question stays open, no reply is counted, and the typing indicator is
        // left alone (the turn is still running). Live 2026-12-05 (Alsace): the notice settled the member's message as
        // "did not answer" and freed the slot, so the next message interrupted the running turn; the real answer came 66 s later.
        // BEFORE the moments guard below, which would take a notice for the turn's one draft (ask_in_chat) or count it as a held-back
        // reply. If the real answer never comes, HOLD_MS (web/rooms.ts) still releases a web room; a group has no slot to hold.
        // Reported as delivered, like every suppression here: the gateway's per-request future has to resolve.
        // The one thing it does touch is a guard on the group's exchange memory: a notice that NAMES the turn makes that turn's
        // answer name it too (`noticed`), so a later send that names nothing is not filed as the member's answer. The turn stays open.
        if (leak.leaks && leak.kind === "gateway_notice") {
          if (route.kind === "companion" && !web) this.groupExchanges.noticed(action.chat_id, tripId, action.reply_to);
          this.log(structuredLog("warn", "relay.internal_leak_suppressed", {
            matched: leak.term,
            notice: true,
            op: action.op,
            platform,
          }));
          return { success: true };
        }

        // A reply to a trip-moment turn (trip-moments.ts): held back, or sent with its Save button. Reported as delivered, like
        // the suppressions around it: the gateway's per-request future has to resolve and there is nothing it could retry.
        const guarded = this.options.outboundGuard?.(action.chat_id, action.reply_to, this.explicitTurns.latestMessageId(action.chat_id), content);
        if (guarded?.kind === "suppress") {
          if (route.kind === "companion" && !web) this.groupExchanges.closed(action.chat_id, tripId, action.reply_to);
          this.log(structuredLog("warn", "relay.moment_reply_held_back", { reason: guarded.reason }));
          if (whatsapp) await this.whatsapp!.typing(action.chat_id, tripId, "paused").catch(() => undefined);
          if (web) webPort!.replied(action.chat_id, "silent", { replyTo: action.reply_to, threadHint: action.threadId });
          this.options.assistantEvents?.replySent(action.chat_id, "suppressed", content.length, action.reply_to);
          return { success: true };
        }

        // `leak` was read above, before the guard (a notice never reaches the guard). What is left here is what the model wrote, or
        // an approval prompt: both end the turn, as before.
        if (leak.leaks) {
          if (route.kind === "companion" && !web) this.groupExchanges.closed(action.chat_id, tripId, action.reply_to);
          this.log(structuredLog("warn", "relay.internal_leak_suppressed", {
            matched: leak.term,
            op: action.op,
            platform,
          }));
          if (web) webPort!.replied(action.chat_id, "silent", { replyTo: action.reply_to, threadHint: action.threadId });
          this.options.assistantEvents?.replySent(action.chat_id, "suppressed", content.length, action.reply_to);
          // Reported as delivered on purpose: the gateway's per-request future
          // has to resolve, and this is not a transport failure it could
          // usefully retry.
          return { success: true };
        }
        // The companion's id-only tokens become links to the trip site on the platforms that cannot draw a card (the web room's own
        // site does, from the same tokens). After the leak check on purpose: that check reads what the model wrote.
        if (route.kind === "companion" && !web) {
          const linked = await this.withSiteLinks(content, tripId);
          if (linked === null) {
            this.options.assistantEvents?.replySent(action.chat_id, "suppressed", content.length, action.reply_to);
            return { success: true };
          }
          content = linked;
        }
        // A send that THROWS is a failed delivery too: recorded, then rethrown
        // untouched so onOutbound answers the gateway exactly as before. The
        // WhatsApp transport (chosen from the row above) converts its own dialect.
        const sent = web
          ? await webPort!.send(action.chat_id, tripId, content, action.reply_to, action.threadId).catch((error: unknown) => {
              releaseNoticeLine();
              this.options.assistantEvents?.replySent(action.chat_id, "failed", content.length, action.reply_to);
              throw error;
            })
          : whatsapp
          ? await this.whatsapp!.send(action.chat_id, tripId, content, action.reply_to).catch((error: unknown) => {
              releaseNoticeLine();
              this.options.assistantEvents?.replySent(action.chat_id, "failed", content.length, action.reply_to);
              throw error;
            })
          : await telegram.sendMessage({
          chatId: action.chat_id,
          // Agent-authored, so it is written in the dialect TELEGRAM_DESCRIPTOR
          // advertises. Sending it unparsed was why formatting arrived as
          // literal asterisks: we were announcing markdown_v2 and then not
          // honouring it.
          //
          // ...and announcing it while sending RAW was the other half. MarkdownV2
          // reserves the punctuation ordinary prose is made of, so a message with
          // a full stop in it is rejected whole, and telegram-api.ts's fallback
          // re-sends it with no parse_mode at all — words delivered, every link
          // dropped. Reported as "the link is not identified, it looks like plain
          // text". Escaping the prose and leaving the entities alone is what
          // makes the dialect we advertise true.
          //
          // THE ESCAPE BELONGS TO ONE LAYER, and it is telegram-api.ts:
          // `sendMessage` converts whenever parseMode is set. Escaping here as
          // well ran the converter twice, and \. became \\\., which Telegram
          // rejects as an entity — so the fallback fired and delivered the
          // FIRST escaping as plain text. Live on 2026-09-12: a companion's
          // message reached the organizer as "יש בעיה טכנית עם הדפדפן שלי\." and
          // a link written "japan\-2026\.ara\-united\.store". Raw here; the
          // dialect is honoured one layer down, once.
          text: content,
          // The relay's own turn ids (a moment turn, a Save tap) are not Telegram messages: replying to one would fail the send.
          replyTo: action.reply_to && !SYNTHETIC_TURN_ID.test(action.reply_to) ? action.reply_to : undefined,
          parseMode: "MarkdownV2",
          ...(guarded?.replyMarkup ? { replyMarkup: guarded.replyMarkup } : {}),
        }).catch((error: unknown) => {
          releaseNoticeLine();
          this.options.assistantEvents?.replySent(action.chat_id, "failed", content.length, action.reply_to);
          throw error;
        });
        if (!sent.ok) releaseNoticeLine();
        this.options.assistantEvents?.replySent(
          action.chat_id, sent.ok ? "delivered" : "failed", content.length, action.reply_to,
        );
        // The companion's answer reached the room: the turn in flight is done and the next addressed message may be forwarded.
        if (web && sent.ok && !keepsRoomTurn) webPort!.replied(action.chat_id, "sent", { replyTo: action.reply_to, threadHint: action.threadId });
        // The words the group actually received, remembered for the next member who talks to the companion (group-exchange.ts).
        // Here and not earlier: after the silence verdict, the moment guard, the leak guard and the link rewrite, and only for a
        // send that was delivered. Never the web room (one shared session there), and never an interview chat (returned above).
        if (sent.ok && isAnswer && route.kind === "companion" && !web) {
          const paired = this.groupExchanges.answered(action.chat_id, tripId, action.reply_to, content, sent.messageId);
          // Booleans only. A group whose replies stop pairing carries nothing, and nothing else would say so.
          if (paired === "unpaired") this.log(structuredLog("warn", "relay.group_exchange_unpaired", { reply_to_present: action.reply_to !== undefined }));
        }
        // Only a message that actually reached Telegram may open (or clear) a
        // capture window — a failed send asked nothing, so nothing here
        // should change. A write failure is logged and swallowed: the send
        // itself already succeeded or failed on its own terms, and there is
        // nothing about this side-effect worth reporting a delivered message
        // as failed over.
        // Not for a private conversation's answer: the "?" window is the ROOM's, and a question asked in private must not open it, nor a
        // statement there close it (boundary review 2026-12-26, F4).
        const intoPrivate = privateThread || (web && sent.ok && "private" in sent && sent.private === true);
        if (sent.ok && this.options.setExpectsReply && !intoPrivate) {
          try {
            await this.options.setExpectsReply(action.chat_id, expectsReply);
            // The "?" window is the only one of the two that was invisible: a
            // missed capture could not be told from a window that never opened.
            if (expectsReply) this.log(structuredLog("info", "relay.reply_window_opened", { expects: true }));
          } catch (error) {
            this.log(structuredLog("warn", "relay.expects_reply_write_failed", {
              safe_error_code: error instanceof Error ? error.name : "UNKNOWN",
            }));
          }
        }
        // The per-person conversation window: every delivered companion send,
        // question or not, pushes its deadline out (a no-op unless a
        // conversation is open). Separate from the "?" window above on
        // purpose - a statement clears that one and must not touch this one.
        // Not for a private answer either: the conversation window is the ROOM's (boundary re-check of #953, N2).
        if (sent.ok && this.options.renewConversation && !intoPrivate) {
          try {
            await this.options.renewConversation(action.chat_id);
          } catch (error) {
            this.log(structuredLog("warn", "relay.conversation_renew_failed", {
              safe_error_code: error instanceof Error ? error.name : "UNKNOWN",
            }));
          }
        }
        // A message that went out with buttons keeps them through the companion's own edits of it (a streamed reply is a send and
        // then edits), and a reply to it can be recognised.
        if (sent.ok && sent.messageId && guarded?.replyMarkup) {
          this.keyboards.set(`${action.chat_id}:${sent.messageId}`, guarded.replyMarkup);
          while (this.keyboards.size > KEYBOARDS_MAX) {
            const oldest = this.keyboards.keys().next();
            if (oldest.done) break;
            this.keyboards.delete(oldest.value);
          }
        }
        if (sent.ok && sent.messageId) {
          try { guarded?.sent?.(sent.messageId); } catch { /* bookkeeping about a delivered message never fails it */ }
        }
        return sent.ok
          ? { success: true, message_id: sent.messageId }
          : { success: false, error: gatewayError(sent.error, "SEND_FAILED") };
      }
      case "edit": {
        // The sentinel must not reach the chat through an edit either (a
        // streaming reply edits a message into its final text). Silence on an
        // edit leaves the message as it stands.
        const editVerdict = silenceVerdict(action.content);
        if (editVerdict.kind === "silent") {
          this.log(structuredLog("info", "trip_bot.companion_stayed_silent", { silent: true }));
          return { success: true };
        }
        // A Hermes failure notice on an edit (hermes-failure-notice.ts): a streamed answer that finishes with the notice appended is cut back to
        // the answer; an edit that is only the notice leaves the message as it stands (nothing is sent, and a private chat's line is not made
        // by an edit: the send path owns that).
        let editBase = editVerdict.content;
        if (route.kind === "companion") {
          const notice = this.hermesNotice(editBase);
          if (notice.kind === "notice") {
            const base = { op: action.op, platform, chat_kind: chatKind(action.chat_id), key: notice.key, trip_id: tripId };
            if (notice.keep === "") {
              this.noteHermesNotice("suppressed", base);
              return { success: true };
            }
            editBase = notice.keep;
            this.noteHermesNotice("stripped", base);
          }
        }
        let editContent = editBase;
        if (route.kind === "companion" && !web) {
          // A streamed answer finishes through edits: the same rewrite as a send, or the final text would carry raw tokens. An edit
          // of nothing but unlinkable tokens leaves the message as it stands.
          const linked = await this.withSiteLinks(editContent, tripId);
          if (linked === null) return { success: true };
          editContent = linked;
        }
        if (web) {
          const done = await webPort!.edit(action.chat_id, tripId, action.message_id, editBase);
          return done.ok ? { success: true } : { success: false, error: done.error };
        }
        if (whatsapp) {
          const done = await this.whatsapp!.edit(action.chat_id, tripId, action.message_id, editContent);
          if (done.ok) this.noteEditedReply(action.chat_id, tripId, action.message_id, editContent);
          return done.ok ? { success: true } : { success: false, error: done.error };
        }
        const edited = await telegram.editMessageText({
          chatId: action.chat_id,
          messageId: action.message_id,
          // Same reason as `send`: an edit is agent prose too, and an edit that
          // fails to parse leaves the ORIGINAL message on screen, so the loss
          // is even quieter. Escaped once, by telegram-api.ts.
          text: editContent,
          parseMode: "MarkdownV2",
          ...(this.keyboards.get(`${action.chat_id}:${action.message_id}`)
            ? { replyMarkup: this.keyboards.get(`${action.chat_id}:${action.message_id}`)! }
            : {}),
        });
        if (edited.ok) this.noteEditedReply(action.chat_id, tripId, action.message_id, editContent);
        return edited.ok ? { success: true } : { success: false, error: gatewayError(edited.error, "EDIT_FAILED") };
      }
      case "typing":
        // The relay is keeping this chat's "typing..." up itself for a turn in flight (interim.ts): Hermes' own ping, every two seconds,
        // would be the same call again. Acknowledged, not forwarded. When the relay's ticker is not live (it stopped for its failures, or
        // there is no turn it armed for) the ping goes through as ever.
        if (this.interim.workingFor(action.chat_id)) return { success: true };
        if (web) {
          const typed = await webPort!.typing(action.chat_id, tripId);
          return typed.ok ? { success: true } : { success: false, error: typed.error };
        }
        if (whatsapp) {
          const typed = await this.whatsapp!.typing(action.chat_id, tripId);
          return typed.ok ? { success: true } : { success: false, error: typed.error };
        }
        await telegram.sendChatAction({ chatId: action.chat_id });
        return { success: true };
      case "get_chat_info": {
        if (web) {
          const info = webPort!.chatInfo(action.chat_id, tripId);
          return { success: true, name: info.name, type: info.type };
        }
        if (whatsapp) {
          const info = await this.whatsapp!.chatInfo(action.chat_id, tripId);
          return info.ok ? { success: true, name: info.name, type: info.type } : { success: false, error: info.error };
        }
        const info = await telegram.getChatInfo(action.chat_id);
        return info
          ? { success: true, name: info.name, type: info.type }
          : { success: false, error: "CHAT_NOT_FOUND" };
      }
    }
  }

  /**
   * A streamed reply finishing through `edit`: what the group now reads replaces what the exchange memory holds for that message
   * (group-exchange.ts). An edit is not leak-checked on its way out, so it is checked here before it is remembered: text the
   * leak filter would have suppressed is not carried into another member's turn either.
   */
  private noteEditedReply(chatId: string, tripId: string, messageId: string, content: string): void {
    if (!tripId || detectInternalLeak(content).leaks) return;
    this.groupExchanges.edited(chatId, tripId, messageId, content);
  }

  /**
   * Resolves the action's chat once and decides whether `gatewayId` may act in
   * it. Never throws: a failed or missing lookup is a refusal
   * (`SCOPE_CHECK_FAILED`), like every other input this cannot place.
   * One `relay.outbound_out_of_scope` line per refusal: the op, the gateway,
   * a digest of the chat (never the raw id) and whether it is a group or a
   * private chat, and the kind of route; never content, length, reply or
   * message ids, or a profile other than the caller's own.
   */
  private async checkScope(
    action: NonNullable<ReturnType<typeof parseOutboundAction>>,
    gatewayId: string,
  ): Promise<{ ok: true; route: ScopeRoute } | { ok: false; result: OutboundResult }> {
    const refuse = (error: string, routeKind: OutboundRouteKind | "lookup_failed", reason: string) => {
      // The chat is named by its digest (the form `CHAT_DIGEST_SQL` matches, so
      // a refusal can be traced to a chat in the database) and never by its raw
      // id, which is a person's identifier.
      this.log(structuredLog("warn", "relay.outbound_out_of_scope", {
        op: action.op,
        gateway_id: gatewayId,
        chat_ref: digestTelegramId(action.chat_id),
        chat_kind: chatKind(action.chat_id),
        route_kind: routeKind,
        reason,
      }));
      return { ok: false as const, result: { success: false as const, error } };
    };
    const resolveRoute = this.options.resolveRoute;
    if (!resolveRoute) return refuse(SCOPE_CHECK_FAILED, "lookup_failed", "no_route_resolver");
    let route: ScopeRoute;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timedOut = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ScopeLookupTimeout()), this.options.scopeLookupTimeoutMs ?? SCOPE_LOOKUP_TIMEOUT_MS);
      });
      route = await Promise.race([resolveRoute(action.chat_id), timedOut]);
    } catch (error) {
      return refuse(
        SCOPE_CHECK_FAILED,
        "lookup_failed",
        error instanceof ScopeLookupTimeout ? "route_lookup_timeout" : "route_lookup_failed",
      );
    } finally {
      clearTimeout(timer);
    }
    const verdict = outboundChatAllowed(route, gatewayId, {
      interviewerProfile: this.options.interviewerProfile,
      multiplexGatewayId: this.options.fallbackGatewayId,
    });
    if (!verdict.allowed) return refuse(CHAT_NOT_IN_SCOPE, verdict.routeKind, verdict.reason);
    // One chat id, one platform (spec 625, Chat ids): a WhatsApp alias never goes
    // through Telegram and a Telegram id never through WhatsApp. The row decides; an id
    // whose shape disagrees with its row is refused, whichever way round.
    const rowIsWhatsapp = route.kind === "companion" && route.platform === "whatsapp";
    const idIsWhatsapp = chatPlatformOf(action.chat_id) === "whatsapp";
    // The same for a web room: a `web_<hex>@r` id on any other row (or another id on a web row) is refused, whichever way round.
    const rowIsWeb = route.kind === "companion" && route.platform === "web";
    const idIsWeb = chatPlatformOf(action.chat_id) === "web";
    if (rowIsWhatsapp !== idIsWhatsapp || rowIsWeb !== idIsWeb) {
      return refuse(CHAT_NOT_IN_SCOPE, route.kind === "companion" ? "companion" : "unbound", "platform_mismatch");
    }
    return { ok: true, route };
  }

  /**
   * Pushes one normalized event to the gateway that serves its trip.
   *
   * Addressed, not broadcast. `source.profile` is the trip context decided by
   * `normalize.ts` from the chat binding, and under one-gateway-process-per-trip
   * it is also the destination: the profile a gateway serves is the identity it
   * authenticated as. Sending a turn to a gateway that serves a different trip
   * would put one family's conversation in front of another family's companion,
   * so a turn with no gateway of its own goes nowhere rather than everywhere.
   *
   * Returns whether it reached at least one socket. A `false` is significant:
   * the turn is lost, because nothing here queues. Buffered delivery is part
   * of the contract this connector does not implement yet, so the caller
   * should tell the organizer rather than leave them waiting on an answer that
   * will never come.
   */
  pushInbound(event: WireMessageEvent, turn?: { explicit?: boolean }): boolean {
    const profile = event.source.profile;
    const targets = this.socketsFor(profile);
    let delivered = false;
    this.options.activity?.note();
    for (const ws of targets) {
      if (ws.readyState !== ws.OPEN) continue;
      this.send(ws, { type: "inbound", event });
      delivered = true;
    }
    // Remembered only for a turn that reached a companion, and only when the
    // caller says what it was (a group turn): the companion's silence reply is
    // judged against it in performAction.
    // A turn that reached a companion is open work until it answers in that chat (a send), however long it thinks; a reply that
    // never comes stops counting after TURN_HOLD_MS. The relay does not restart itself in the middle of one (store-self-heal.ts).
    if (delivered && event.source.chat_id) this.options.activity?.hold(event.source.chat_id, TURN_HOLD_MS);
    if (delivered && event.source.chat_id) this.inboundClock.note(event.source.chat_id, event.message_id);
    if (delivered && turn && event.source.chat_id) {
      this.explicitTurns.note(event.source.chat_id, event.message_id, turn.explicit === true);
    }
    // The "one moment, checking" notice: only for a turn the companion must answer (see `wantsInterim`).
    if (delivered && turn && this.wantsInterim(event, turn)) {
      this.interim.arm({
        chatId: event.source.chat_id,
        messageId: event.message_id!,
        group: event.source.chat_type !== "dm",
      });
    }
    // A bare `/new` that reached a gateway will be answered with Hermes's reset banner: remember it, so the banner can be told
    // from any other reply and swapped for the relay's own (performAction, "send"). The wire text is exact on purpose - it is
    // what Hermes reads as the command, and the only thing the gate ever sends for a reset (start-fresh.ts).
    if (delivered && event.source.chat_id && event.text.trim() === SESSION_RESET_WIRE_TEXT) {
      this.pendingResets.note(event.source.chat_id, event.source.user_id ?? "", event.message_id);
    }
    if (!delivered) {
      this.log(
        structuredLog("warn", "relay.inbound_undelivered", {
          chat_id_present: Boolean(event.source.chat_id),
          profile_present: Boolean(profile),
          gateways: this.gateways.size,
        }),
      );
    }
    return delivered;
  }

  /**
   * Whether a turn just handed to a gateway is one the companion MUST answer, so a slow answer deserves a "one moment" (interim.ts).
   *
   * Yes: a private chat, and a group turn that explicitly addressed the companion (`turn.explicit`: its name, an @mention, a reply to
   * it, the web room's own "Ask companion" switch). No: a call with no `turn` (the interview's pushes, which are not the companion's);
   * a turn with no id to match its answer to; one of the relay's own synthetic turns (a trip-moment turn: its reply is held back or
   * carries a Save button, and its id is no message of the platform); a `/new` (answered by the relay's own line within moments);
   * and a group turn let in only by a window or the judge, which may end in the silence sentinel.
   */
  private wantsInterim(event: WireMessageEvent, turn: { explicit?: boolean }): boolean {
    const messageId = event.message_id;
    if (!event.source.chat_id || !messageId || SYNTHETIC_TURN_ID.test(messageId)) return false;
    if (event.text.trim() === SESSION_RESET_WIRE_TEXT) return false;
    return event.source.chat_type === "dm" || turn.explicit === true;
  }

  /** The chat's binding row, bounded by the scope lookup's own timeout; null for anything that is not a companion chat, or cannot be read. */
  /** Turns the relay is holding a notice or an indicator for. Tests read it to prove nothing outlives its turn. */
  /** The Hermes failure-notice verdict for an outbound text; a matcher fault is handled inside (fails open for plain text, closed for notice-looking text). */
  private hermesNotice(text: string): NoticeVerdict {
    return classifyHermesNotice(text, this.options.hermesNoticeMatcher);
  }

  /**
   * One counted event per notice kept out of a reply: a log line (action, platform, chat kind, catalogue key, trip: never the text or the chat
   * id) and a per-trip-per-day counter. `stripped` is a real answer delivered without its footer; `suppressed` and `replaced` are a notice that
   * stood alone (nothing sent / the relay's own line sent); `dropped` is a notice about a refused message, with the running turn left alone.
   */
  private noteHermesNotice(action: "stripped" | "suppressed" | "replaced" | "dropped" | "deduped", fields: Record<string, unknown>): void {
    const day = new Date((this.options.now ?? Date.now)()).toISOString().slice(0, 10);
    const key = `${String(fields.trip_id ?? "")}|${day}`;
    const total = (this.hermesNoticeCounts.get(key) ?? 0) + 1;
    this.hermesNoticeCounts.set(key, total);
    while (this.hermesNoticeCounts.size > 2_000) {
      const oldest = this.hermesNoticeCounts.keys().next();
      if (oldest.done) break;
      this.hermesNoticeCounts.delete(oldest.value);
    }
    this.log(structuredLog("warn", "relay.hermes_failure_notice", { action, ...fields, trip_day_total: total }));
  }

  /**
   * The relay's own line for a notice goes out once per turn. "duplicate" when this chat and turn already had it; otherwise the key it is now
   * claimed under (the caller gives it back if the send fails), or undefined when the send names no turn: two sends with no reply_to cannot be
   * told to be one turn's, so each gets its line. Bounded.
   */
  private claimNoticeLine(chatId: string, replyTo: string | undefined, notTaken: boolean): "duplicate" | string | undefined {
    if (!replyTo) return undefined;
    const now = (this.options.now ?? Date.now)();
    const key = `${chatId}\n${replyTo}\n${notTaken ? "n" : "f"}`;
    const at = this.noticeLines.get(key);
    if (at !== undefined && now - at < 120_000) return "duplicate";
    this.noticeLines.set(key, now);
    while (this.noticeLines.size > 200) {
      const oldest = this.noticeLines.keys().next();
      if (oldest.done) break;
      this.noticeLines.delete(oldest.value);
    }
    return key;
  }

  get pendingInterims(): number { return this.interim.pending; }

  private async companionRoute(chatId: string): Promise<Extract<ScopeRoute, { kind: "companion" }> | null> {
    const resolveRoute = this.options.resolveRoute;
    if (!resolveRoute) return null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timedOut = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ScopeLookupTimeout()), this.options.scopeLookupTimeoutMs ?? SCOPE_LOOKUP_TIMEOUT_MS);
        timer.unref?.();
      });
      const route = await Promise.race([resolveRoute(chatId), timedOut]);
      return route.kind === "companion" ? route : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /** What a turn's chat is, read once when the turn is armed (interim.ts): the transport and the trip, for the indicator and the logs. */
  private async interimContext(chatId: string): Promise<InterimContext | null> {
    const route = await this.companionRoute(chatId);
    return route ? { platform: route.platform, tripId: route.tripId } : null;
  }

  /**
   * One "typing..." for a chat the relay is keeping alive (interim.ts), straight on the transport the binding row names. Never throws, and
   * never touches `send`: no answer, no window, no exchange record, no assistant event, no `replied` on the web room (which has no ticker).
   */
  private async pulseWorking(chatId: string, ctx: InterimContext): Promise<"ok" | "failed"> {
    try {
      if (ctx.platform === "whatsapp") {
        if (!this.whatsapp) return "failed";
        return (await this.whatsapp.typing(chatId, ctx.tripId)).ok ? "ok" : "failed";
      }
      if (ctx.platform === "telegram") {
        const telegram = this.options.telegram;
        if (telegram.sendChatActionChecked) return (await telegram.sendChatActionChecked({ chatId })) ? "ok" : "failed";
        await telegram.sendChatAction({ chatId });
        return "ok";
      }
    } catch { /* cosmetic */ }
    return "failed";
  }

  /** The chat's last turn is over: WhatsApp's presence is switched off (it would otherwise run on to its own expiry); Telegram's lapses alone. */
  private async stopWorking(chatId: string, ctx: InterimContext): Promise<void> {
    if (ctx.platform === "whatsapp") await this.whatsapp?.typing(chatId, ctx.tripId, "paused").catch(() => undefined);
  }

  /**
   * Puts the notice up, straight on the transport the chat's BINDING ROW names (never the frame), and returns how to take it back.
   * Resolved afresh when the delay is over: a chat that is no longer a companion chat, or whose route cannot be read, gets nothing.
   * Nothing here touches `performAction`'s send: no exchange pairing, no "?" window, no conversation renewal, no assistant event, no
   * `replied` on the web room.
   */
  private async deliverInterim(turn: InterimTurn): Promise<InterimDelivery> {
    const route = await this.companionRoute(turn.chatId);
    if (!route) return null;
    const tripId = route.tripId;
    const language = await this.options.languageOf?.(tripId).catch(() => "en" as const) ?? "en";
    const text = interimText(language === "he" ? "he" : "en", turn.messageId);

    if (route.platform === "web") {
      const web = this.options.web;
      if (!web?.status || !(await web.enabled(tripId))) return null;
      // `turn.messageId` names the turn: a private conversation's turn sets no status line (the line is the room's, read by every member).
      const set = await web.status(turn.chatId, tripId, "checking", WEB_STATUS_SECONDS, turn.messageId);
      if (!set.ok) return null;
      return { retract: async () => { await web.status?.(turn.chatId, tripId, null, undefined, turn.messageId); } };
    }
    if (route.platform === "whatsapp") {
      if (!this.whatsapp) return null;
      // The bridge has no delete route: the line stays, and says only that the companion is working.
      const sent = await this.whatsapp.interim(turn.chatId, tripId, text, turn.group ? turn.messageId : undefined);
      return sent.ok ? { retract: null } : null;
    }
    // A group's notice is a reply to the member's message (who it is for); a private chat's is a plain line.
    const telegram = this.options.telegram;
    const sent = await telegram.sendMessage({
      chatId: turn.chatId,
      text,
      ...(turn.group ? { replyTo: turn.messageId } : {}),
    });
    const sentId = sent.ok ? sent.messageId : undefined;
    if (!sent.ok) return null;
    if (!sentId || !telegram.deleteMessage) return { retract: null };
    return { retract: async () => { await telegram.deleteMessage!({ chatId: turn.chatId, messageId: sentId }); } };
  }

  /**
   * Whether a turn for this trip would reach a gateway right now.
   *
   * The router asks before it accepts a turn, so an organizer whose companion
   * is not running is told so instead of waiting on an answer that cannot come
   * (`COMPANION_PENDING`). This reads live socket state on purpose: a binding
   * row proves a companion was installed, never that it is serving.
   */
  canReachProfile(profile: string): boolean {
    for (const ws of this.socketsFor(profile)) {
      if (ws.readyState === ws.OPEN) return true;
    }
    return false;
  }

  /**
   * S8 (AC-32): the companion's id-only tokens as links to the trip site, for a Telegram or WhatsApp message (never the web room).
   * Runs on the model's Markdown, before the transport converts it. `null` means the message was nothing but tokens and there is no
   * site address to link them to: there is nothing left to send.
   */
  private async withSiteLinks(content: string, tripId: string): Promise<string | null> {
    if (!content.includes("[[") && !content.includes("\\[")) return content;
    // A map picture (`[[map:<id>]]`) is for the web room only, for now: here the token goes, and the words carry the order and links.
    const withoutMaps = extractMapTokens(content);
    if (withoutMaps.ids.length || withoutMaps.text !== content) {
      content = withoutMaps.text;
      if (!content.trim()) return null;
      if (!content.includes("[[")) return content;
    }
    let siteUrl: string | null = null;
    try { siteUrl = (await this.options.siteUrlOf?.(tripId)) ?? null; } catch { siteUrl = null; }
    const language = await this.options.languageOf?.(tripId).catch(() => "en" as const) ?? "en";
    const rewritten = rewriteChatTokens(content, { siteUrl, language });
    if (rewritten.stripped > 0 && !this.tokenSiteWarned.has(tripId)) {
      this.tokenSiteWarned.add(tripId);
      this.log(structuredLog("warn", "relay.chat_tokens_without_site_url", { stripped: rewritten.stripped }));
    }
    return rewritten.text.trim() ? rewritten.text : null;
  }

  /**
   * The sockets allowed to receive a turn for `profile`.
   *
   * Exact match first; the declared fallback gateway only when the trip has no
   * gateway of its own. An unstamped event resolves to nothing but the
   * fallback — with no trip context there is no correct destination to pick,
   * and picking one anyway is the mistake the stamp exists to prevent.
   */
  private socketsFor(profile: string | undefined): Iterable<WebSocket> {
    const own = profile ? this.gateways.get(profile) : undefined;
    if (own && own.size > 0) return own;
    const fallbackId = this.options.fallbackGatewayId;
    if (fallbackId) return this.gateways.get(fallbackId) ?? [];
    return [];
  }

  /** Open sockets across every connected gateway. */
  private get socketCount(): number {
    let total = 0;
    for (const peers of this.gateways.values()) total += peers.size;
    return total;
  }

  private send(ws: WebSocket, frame: Parameters<typeof encodeFrame>[0]): void {
    try {
      ws.send(encodeFrame(frame));
    } catch (error) {
      this.log(
        structuredLog("warn", "relay.send_failed", {
          safe_error_code: error instanceof Error ? error.name : "UNKNOWN",
        }),
      );
    }
  }

  get connectedGateways(): number {
    let open = 0;
    for (const peers of this.gateways.values()) {
      for (const ws of peers) if (ws.readyState === ws.OPEN) open += 1;
    }
    return open;
  }

  /** The profiles with a gateway connected — the trips that are reachable. */
  get servedProfiles(): readonly string[] {
    return [...this.gateways.keys()];
  }

  async listen(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.http.listen(this.options.port, this.options.host ?? "127.0.0.1", () => resolve());
    });
    this.log(
      structuredLog("info", "relay.listening", { port: this.options.port, path: this.path }),
    );
  }

  /** The bound port — useful when the caller asked for port 0. */
  get address(): number | null {
    const addr = this.http.address();
    return addr && typeof addr === "object" ? addr.port : null;
  }

  async close(): Promise<void> {
    // No notice timer outlives the relay, and a notice that is up is taken back if that is quick (bounded).
    await this.interim.shutdown();
    for (const peers of this.gateways.values()) for (const ws of peers) ws.close();
    this.gateways.clear();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
    await new Promise<void>((resolve) => this.http.close(() => resolve()));
  }
}

export { CLOSE_UNAUTHORIZED };
