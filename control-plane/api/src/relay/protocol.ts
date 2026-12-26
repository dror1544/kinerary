/**
 * Relay ↔ connector wire protocol — the connector half.
 *
 * We are implementing the CONNECTOR side of Hermes's relay contract
 * (`~/.hermes/hermes-agent/docs/relay-connector-contract.md`, v1). The gateway
 * dials OUT to us over a WebSocket; we own the Telegram connection and every
 * platform secret, and the gateway holds none.
 *
 * Frame protocol (`gateway/relay/ws_transport.py`'s module doc is the
 * authority; newline-delimited JSON):
 *
 *   gateway -> connector : hello, outbound, interrupt
 *   connector -> gateway : descriptor, inbound, outbound_result, interrupt_inbound
 *
 * The contract is marked EXPERIMENTAL and may change without a deprecation
 * cycle until two Class-1 platforms have validated it. Everything here is
 * therefore pinned to `CONTRACT_VERSION` and kept in one file, so a contract
 * bump is a diff in one place rather than a hunt.
 *
 * Why the connector is where Sprint 5's rules live: the contract states that
 * tenant is resolved from the event's own discriminator "never from which
 * token/socket/process delivered it", and the gateway "re-validates nothing".
 * That makes this module the trust boundary. `source.profile` — the field that
 * decides WHICH trip's Hermes profile serves a turn — is stamped here from a
 * database lookup on the chat id, and can never be influenced by message
 * content or by the model.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export const CONTRACT_VERSION = 1;

// ── Capability descriptor (handshake reply) ──────────────────────────────────

export interface CapabilityDescriptor {
  contract_version: number;
  platform: string;
  label: string;
  max_message_length: number;
  supports_draft_streaming: boolean;
  supports_edit: boolean;
  supports_threads: boolean;
  markdown_dialect: string;
  len_unit: string;
  emoji?: string;
  platform_hint?: string;
  pii_safe?: boolean;
  supports_context?: boolean;
  supports_inchannel_continuable?: boolean;
  supports_block_formatting?: boolean;
  supported_ops?: string[];
}

/**
 * What this connector advertises for Telegram.
 *
 * `len_unit: "utf16"` is not cosmetic — Telegram counts message length in
 * UTF-16 code units, so a message of emoji or Hebrew hits the 4096 limit at a
 * different point than `String.length` suggests. The contract has a dedicated
 * field for this precisely because getting it wrong truncates mid-character.
 *
 * `supported_ops` is deliberately narrow. The contract's rule is that a NEW op
 * is used only when explicitly advertised, so listing only what is actually
 * implemented means the gateway degrades instead of calling into a hole. Media
 * and prompt ops are absent until their Telegram lanes are built.
 */
export const TELEGRAM_DESCRIPTOR: CapabilityDescriptor = {
  contract_version: CONTRACT_VERSION,
  platform: "telegram",
  label: "Kinerary Trip Bot",
  max_message_length: 4096,
  supports_draft_streaming: false,
  // Telegram's editMessageText exists, so the gateway may stream by editing
  // rather than posting one message per segment.
  supports_edit: true,
  supports_threads: false,
  markdown_dialect: "markdown_v2",
  len_unit: "utf16",
  emoji: "🧭",
  platform_hint: "Telegram",
  pii_safe: true,
  // Model B (passive buffer) is not implemented, so no `context` is attached.
  supports_context: false,
  supports_inchannel_continuable: false,
  supports_block_formatting: false,
  supported_ops: ["send", "edit", "typing", "get_chat_info"],
};

// ── SessionSource (the wire surface, §3) ─────────────────────────────────────

export type ChatType = "dm" | "group" | "channel" | "thread" | "forum";

export interface WireSessionSource {
  platform: string;
  chat_id: string;
  chat_type: ChatType;
  chat_name: string | null;
  user_id: string | null;
  user_name: string | null;
  thread_id: string | null;
  chat_topic: string | null;
  /**
   * The Hermes profile this turn is routed to. THE Trip Context Gateway
   * decision, on the wire.
   *
   * The gateway honours this only when `multiplex_profiles` is enabled, and
   * uses it to namespace session keys (`agent:<profile>:…`) as well as to pick
   * the HERMES_HOME that serves the turn — so it is simultaneously the trip
   * selector and the session-isolation boundary. It is stamped from a chat-id
   * lookup this control plane performs itself; nothing an organizer or a model
   * can say reaches it.
   */
  profile?: string;
  message_id?: string;
}

export type MessageTypeName = "text" | "command" | "image" | "audio" | "document";

/**
 * One inbound attachment's metadata, parallel to `media_urls` and in the same
 * order. Contract §"Phase 2 media ingress".
 */
export interface WireMediaDescriptor {
  kind: "image" | "voice" | "audio" | "video" | "document";
  mime: string;
  size: number;
  filename?: string;
  caption?: string;
  /**
   * The message this attachment arrived in. Set when a burst is combined,
   * because the combined event keeps only the LAST message's id — and a
   * document's delivery record needs its own, or two files sent in two
   * messages look like one delivery.
   */
  message_id?: string;
}

export interface WireMessageEvent {
  text: string;
  message_type: MessageTypeName;
  source: WireSessionSource;
  message_id?: string;
  reply_to_message_id?: string;
  /**
   * Fetchable references, never platform URLs. A Telegram file URL embeds the
   * bot token, so attachments are downloaded connector-side and re-hosted as
   * `{connector}/relay/media/{id}` — the platform credential never crosses.
   */
  media_urls?: string[];
  /** Same order as `media_urls`. */
  media?: WireMediaDescriptor[];
}

// ── Frames ───────────────────────────────────────────────────────────────────

/** gateway -> connector */
export interface HelloFrame {
  type: "hello";
  platform: string;
  botId?: string;
  command_manifest?: unknown;
}

export interface OutboundFrame {
  type: "outbound";
  requestId: string;
  action: OutboundAction;
}

export interface InterruptFrame {
  type: "interrupt";
  session_key: string;
  reason?: string;
}

export interface GoingIdleFrame {
  type: "going_idle";
}

export interface InboundAckFrame {
  type: "inbound_ack";
  bufferId: string;
}

export type GatewayFrame = HelloFrame | OutboundFrame | InterruptFrame | GoingIdleFrame | InboundAckFrame;

/** connector -> gateway */
export interface DescriptorFrame {
  type: "descriptor";
  descriptor: CapabilityDescriptor;
}

export interface InboundFrame {
  type: "inbound";
  event: WireMessageEvent;
  bufferId?: string;
}

export interface OutboundResultFrame {
  type: "outbound_result";
  requestId: string;
  result: OutboundResult;
}

export type ConnectorFrame = DescriptorFrame | InboundFrame | OutboundResultFrame;

// ── Outbound actions (§4) ────────────────────────────────────────────────────

export interface SendAction {
  op: "send";
  chat_id: string;
  content: string;
  reply_to?: string;
  metadata?: Record<string, unknown>;
  /**
   * True when this send is a question the assistant wants answered — the one
   * bit of `metadata` this connector reads (migration 0053's reply-capture
   * gate). Required rather than optional: "absent" and "explicitly false"
   * mean the same thing to every consumer, so there is nothing a third state
   * would distinguish.
   */
  expectsReply: boolean;
  /**
   * The session thread Hermes says this send belongs to (`metadata.thread_id`), when it says one. Only the web room reads it: a private
   * conversation's session is `conv-<id>` (relay/web/poller.ts `webThreadFor`), and a send that claims one is checked against the turn it answers
   * (relay/web/outbound.ts). A hint, never an authority: it can only make a send MORE restricted.
   */
  threadId?: string;
  /**
   * The scheduled job this send delivers (`metadata.job_id`, set by Hermes' scheduler on its delivery frame, never by a model-facing tool),
   * when it is well formed. Only the private-chat reminder reroute reads it: a send without it is never rerouted (connector.ts).
   */
  jobId?: string;
}

export interface EditAction {
  op: "edit";
  chat_id: string;
  message_id: string;
  content: string;
  metadata?: Record<string, unknown>;
}

export interface TypingAction {
  op: "typing";
  chat_id: string;
  content?: string;
  metadata?: Record<string, unknown>;
}

export interface GetChatInfoAction {
  op: "get_chat_info";
  chat_id: string;
}

export type OutboundAction = SendAction | EditAction | TypingAction | GetChatInfoAction;

export interface OutboundResult {
  success: boolean;
  message_id?: string;
  error?: string;
  name?: string;
  type?: string;
}

/**
 * Reads `metadata.expects_reply`, failing closed on anything but a literal
 * `true` — wrong type, absent, or non-object metadata all mean "no capture",
 * same as the field being unset.
 */
function readsExpectsReply(metadata: unknown): boolean {
  return (
    typeof metadata === "object" &&
    metadata !== null &&
    (metadata as Record<string, unknown>).expects_reply === true
  );
}

/** Whether the gateway said ANYTHING about this field, either way. */
function statesExpectsReply(metadata: unknown): boolean {
  return (
    typeof metadata === "object" &&
    metadata !== null &&
    "expects_reply" in (metadata as Record<string, unknown>)
  );
}

/**
 * Does this message end by asking something?
 *
 * INTERIM, and narrow on purpose. The contract puts the judgement on the agent
 * — it knows whether it wants an answer — and that half is a cross-repo change
 * that has not landed (#122). Until it does, `expects_reply` is never set by
 * anyone, so the window never opens, so an untagged answer to the assistant's
 * own question is dropped: it asks a family a question in their group and
 * cannot hear the reply unless somebody repeats its name. Reported live,
 * 2026-09-20.
 *
 * A gateway that DOES state the field always wins, in both directions — this
 * only fills a silence, and disappears on its own the day the other half
 * lands.
 *
 * The test is deliberately narrow rather than general, so a chatty assistant
 * does not capture the family's next sentence every time (the behaviour
 * addressing.ts exists to prevent). It reads two shapes, in any of the scripts
 * this product speaks:
 *
 *   (a) the message ENDS with a question mark, followed by nothing but emoji,
 *       symbols, whitespace or invisible direction marks
 *       ("Are you at the market now? 🙂"); and
 *   (b) a question mark ENDS A SENTENCE anywhere in the LAST paragraph, and is
 *       not inside a URL ("...or have you moved on? I will suggest something close by.").
 *
 * (b) and the emoji half of (a) exist because of 2026-12-04, in a family group:
 * the companion answered a member with a question in the MIDDLE of its reply,
 * the old last-character rule saw a full stop, no window opened, and the next
 * member's one-word answer was judged alone, as a bare fragment, and dropped.
 * A question in an EARLIER paragraph is not read: the last thing the assistant
 * said was not a question.
 *
 * A false positive costs one captured message, not one unwanted reply: the
 * window is one-shot and expires in 150s, and the turn it admits is forwarded
 * WITHOUT the "addressed to you directly" mark and with the "may stay silent"
 * fence (companion-gate.ts), so the companion can answer it with the silence
 * sentinel and the connector drops it.
 */
export function looksLikeAQuestion(content: string): boolean {
  const trimmed = content.trimEnd();
  if (!trimmed) return false;
  // (a) "?" Latin/Hebrew, U+061F Arabic, U+FF1F full-width. Hebrew writes "?" but the sentence runs right-to-left, so a trailing
  // marker may sit after an invisible direction mark; a chat message ends in an emoji as often as in a full stop.
  const last = lastCharacterBeforeTrailingMarks(trimmed);
  if (last === "?" || last === "\u061f" || last === "\uff1f") return true;
  // (b) the last paragraph only, with links taken out first: "menu?day=1" is a query string, not a question.
  const paragraphs = trimmed.split(/\n[ \t\u200e\u200f]*\n/u);
  const lastParagraph = (paragraphs[paragraphs.length - 1] ?? "").replace(/(?:https?:\/\/|www\.)\S+/giu, " ");
  return SENTENCE_ENDING_QUESTION_MARK.test(lastParagraph);
}

/**
 * What may stand after a question mark without hiding it: whitespace, invisible direction marks, closing quotes and brackets,
 * and emoji (with their skin-tone modifiers, variation selectors, joiners and flags) and other symbols. One code point is tested
 * at a time (the class is written out again in the sentence-ending pattern below: keep the two in step).
 */
const MAY_FOLLOW_THE_MARK =
  /^[\s\u200e\u200f\u202a-\u202e\u2066-\u2069"'\u201d\u2019)\]\u200d\ufe0e\ufe0f\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\p{So}\p{Sk}]$/u;

/**
 * The last character that is not part of the trailing run of {@link MAY_FOLLOW_THE_MARK} characters ("" when the whole string is
 * such a run). A scan from the END, one code point at a time: this used to be `replace(/[...]+$/u, "")`, which retries the match
 * from every start of a long run and is quadratic (28 000 spaces cost 7.5 s of relay CPU, #878). The scan is linear in the
 * length of the run, and the run is not capped: a cap would have to say what a message ending in 2 000 symbols and a question
 * mark means, and the scan of 100 000 of them costs milliseconds.
 */
function lastCharacterBeforeTrailingMarks(text: string): string {
  let end = text.length;
  while (end > 0) {
    // A trailing surrogate with a leading one in front of it is one code point (an emoji); a lone half is its own.
    const low = text.charCodeAt(end - 1);
    const start = low >= 0xdc00 && low <= 0xdfff && end >= 2 && text.charCodeAt(end - 2) >= 0xd800 && text.charCodeAt(end - 2) <= 0xdbff ? end - 2 : end - 1;
    const character = text.slice(start, end);
    if (!MAY_FOLLOW_THE_MARK.test(character)) return character.slice(-1);
    end = start;
  }
  return "";
}

/** A question mark, then only what may follow one, then a space or the end of the paragraph: the mark ended a sentence. */
const SENTENCE_ENDING_QUESTION_MARK =
  /[?\u061f\uff1f][\s\u200e\u200f\u202a-\u202e\u2066-\u2069"'\u201d\u2019)\]\u200d\ufe0e\ufe0f\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\p{So}\p{Sk}]*(?:\s|$)/u;

/**
 * Narrows a decoded frame to a known outbound action.
 *
 * An unrecognised op returns null rather than throwing: the contract's
 * versioning policy is additive, so a newer gateway may send an op this
 * connector predates. Answering that with `success: false` keeps the gateway's
 * per-request future resolving instead of hanging until its timeout.
 */
function isThreadHint(metadata: unknown): boolean {
  if (typeof metadata !== "object" || metadata === null || Array.isArray(metadata)) return false;
  const id = (metadata as Record<string, unknown>).thread_id;
  return typeof id === "string" && id.length > 0 && id.length <= 64;
}

/** A scheduler job id: Hermes makes it with `uuid4().hex[:12]`; anything else (missing, empty, "unknown", another shape) is not one. */
export const SCHEDULED_JOB_ID = /^[0-9a-f]{12}$/;
function scheduledJobId(metadata: unknown): string | undefined {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return undefined;
  const id = (metadata as Record<string, unknown>).job_id;
  return typeof id === "string" && SCHEDULED_JOB_ID.test(id) ? id : undefined;
}

export function parseOutboundAction(raw: unknown): OutboundAction | null {
  if (typeof raw !== "object" || raw === null) return null;
  const action = raw as Record<string, unknown>;
  const op = action.op;
  const chatId = action.chat_id;
  if (typeof op !== "string" || typeof chatId !== "string" || chatId.length === 0) return null;

  switch (op) {
    case "send":
      return typeof action.content === "string"
        ? {
            op: "send",
            chat_id: chatId,
            content: action.content,
            reply_to: typeof action.reply_to === "string" ? action.reply_to : undefined,
            ...(isThreadHint(action.metadata) ? { threadId: (action.metadata as Record<string, unknown>).thread_id as string } : {}),
            ...(scheduledJobId(action.metadata) ? { jobId: scheduledJobId(action.metadata)! } : {}),
            expectsReply: statesExpectsReply(action.metadata)
              ? readsExpectsReply(action.metadata)
              : looksLikeAQuestion(action.content),
          }
        : null;
    case "edit":
      return typeof action.content === "string" && typeof action.message_id === "string"
        ? { op: "edit", chat_id: chatId, message_id: action.message_id, content: action.content }
        : null;
    case "typing":
      return { op: "typing", chat_id: chatId };
    case "get_chat_info":
      return { op: "get_chat_info", chat_id: chatId };
    default:
      return null;
  }
}

// ── Frame codec ──────────────────────────────────────────────────────────────

/**
 * Decodes one newline-delimited JSON frame. Returns null for anything that is
 * not a JSON object carrying a string `type` — a malformed frame must not take
 * the socket down, since the gateway would then reconnect into the same
 * failure and spin.
 */
export function decodeFrame(raw: string): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const frame = parsed as Record<string, unknown>;
  return typeof frame.type === "string" ? frame : null;
}

/**
 * Encodes one frame for the wire.
 *
 * The trailing newline is REQUIRED, not cosmetic. The gateway's reader
 * accumulates chunks and does `*lines, buf = buf.split("\n")`, handling only
 * complete lines and keeping the remainder as a partial
 * (`gateway/relay/ws_transport.py` ~877). A frame sent without the newline is
 * never handled — it sits in that buffer, and the gateway hangs at handshake
 * waiting for a descriptor it has in fact already received. The gateway sends
 * `json.dumps(frame) + "\n"` for the same reason (~857).
 */
export function encodeFrame(frame: ConnectorFrame): string {
  return `${JSON.stringify(frame)}\n`;
}

/**
 * Splits an inbound chunk into complete frames, returning any trailing partial
 * for the caller to prepend to the next chunk.
 *
 * The gateway sends one frame per WS message today, so a naive
 * one-message-one-frame reader happens to work. This does not rely on that:
 * the protocol is defined as newline-delimited over the socket, so two frames
 * coalesced into one message, or one frame split across two, are both legal
 * and would silently break a reader that assumed otherwise.
 */
export function splitFrames(chunk: string, carry = ""): { frames: string[]; carry: string } {
  const parts = (carry + chunk).split("\n");
  const trailing = parts.pop() ?? "";
  return { frames: parts.filter((line) => line.trim().length > 0), carry: trailing };
}

// ── Per-gateway keys (#597 K1) ───────────────────────────────────────────────

/** `relay.gateway_key_mode`: see `verifyUpgradeToken`. */
export const GATEWAY_KEY_MODES = ["shared", "both", "derived"] as const;
export type GatewayKeyMode = (typeof GATEWAY_KEY_MODES)[number];

/** Versioned and fixed: a key made for this purpose is never valid for another. */
export const GATEWAY_KEY_LABEL = "kinerary-relay-gateway:v1:";
/** What no gateway id may begin with, in any mode (domain separation, see `isDerivableGatewayId`). */
const GATEWAY_KEY_LABEL_PREFIX = "kinerary-relay-gateway:";

/**
 * Whether a gateway id may take part in key derivation at all. Derived keys and
 * token signatures are kept in separate domains: an id never begins with the
 * derivation label, and a derived key is only made for an id with no `:` (the
 * separator the signed token uses). Real gateway ids are profile names, which
 * contain neither. Checked by the verifier, by `deriveGatewayKey`, and by both
 * minters (`enroll_relay`, `scripts/relay-rekey.py`).
 */
export function isDerivableGatewayId(gatewayId: string): boolean {
  return gatewayId.length > 0 && !gatewayId.includes(":");
}

/** An id that starts with the derivation label is refused in every mode. */
export function startsWithGatewayKeyLabel(gatewayId: string): boolean {
  return gatewayId.startsWith(GATEWAY_KEY_LABEL_PREFIX);
}

/**
 * The key one gateway holds: `hex(HMAC-SHA256(master, label + id))`.
 *
 * `master` is the DERIVATION master (`relay.gateway_key_master_refs`): a secret
 * no gateway profile has held, and never one of `relay.gateway_secret_refs`.
 *
 * Returned as the hex STRING the gateway then uses, unchanged, as the HMAC key
 * string it signs "<id>:<exp>" with. Mirrored by `enroll_relay` in
 * `scripts/companion-install-host.sh` and by `scripts/relay-rekey.py`; the
 * three are pinned to one vector file, `test/fixtures/relay-key-vectors.json`.
 */
export function deriveGatewayKey(master: string, gatewayId: string): string {
  if (!master) throw new Error("deriveGatewayKey: empty master");
  if (!gatewayId) throw new Error("deriveGatewayKey: empty gateway id");
  if (!isDerivableGatewayId(gatewayId)) throw new Error("deriveGatewayKey: a gateway id with ':' has no derived key");
  return createHmac("sha256", master).update(GATEWAY_KEY_LABEL + gatewayId, "utf8").digest("hex");
}

// ── Upgrade-token auth (§6.1) ────────────────────────────────────────────────

/**
 * Verifies the `Authorization: Bearer <token>` the gateway presents on the
 * `/relay` WebSocket upgrade.
 *
 * This is a byte-for-byte mirror of the gateway's `gateway/relay/auth.py`
 * (`verify_token`), which in turn mirrors the reference connector's
 * `relayAuthToken.ts`. Three implementations of one HMAC scheme is exactly the
 * shape that drifts silently, so the test suite pins it against vectors
 * generated by running the real Python.
 *
 *   token = base64url("<payload>:<exp>:<sig>")   (unpadded)
 *   sig   = HMAC_SHA256("<payload>:<exp>", secret) as lowercase hex
 *   exp   = unix seconds, 0 meaning never
 *
 * `secrets` is a verify LIST so a secret rotation does not invalidate tokens
 * already in flight. Returns the payload (the gateway id) or null.
 *
 * `mode` (`relay.gateway_key_mode`, #597 K1) says which key material applies:
 *   shared   a token is signed with an entry of `secrets` itself (today's
 *            behaviour); `derivationMasters` is not consulted;
 *   derived  a token is signed with `deriveGatewayKey(master, <the id it names>)`
 *            for a master in `derivationMasters`; `secrets` is not consulted at
 *            all, so a token signed with a shared secret, or with a key derived
 *            from one, is refused;
 *   both     either: signed with an entry of `secrets`, or derived from an entry
 *            of `derivationMasters`, for the changeover.
 * `derivationMasters` (`relay.gateway_key_master_refs`) must be secrets no
 * gateway profile has held; the callers refuse to start when one equals an
 * entry of `secrets` (`gatewayKeyMasterProblem`). The key a gateway holds is a
 * hex STRING used as the HMAC key exactly as a master string is, so the gateway
 * signs the same way in every mode. Because the candidate is derived from the id
 * the token NAMES, a key derived for one id never verifies a token for another.
 * An id beginning with the derivation label is refused in every mode, and a
 * derived key is only considered for an id with no `:`. Absent means `shared`,
 * and anything that is not one of the three names verifies nothing: an unknown
 * mode falling through to an accepting one is the failure this exists to prevent.
 */
export function verifyUpgradeToken(
  token: string,
  secrets: readonly string[],
  nowSeconds?: number,
  mode: GatewayKeyMode = "shared",
  derivationMasters: readonly string[] = [],
): string | null {
  let decoded: string;
  try {
    decoded = Buffer.from(token, "base64url").toString("utf8");
  } catch {
    return null;
  }

  // Split from the RIGHT: a payload may itself contain colons in `shared` mode
  // (`gw:with:colons` is in the conformance vectors); `derived` refuses such an id.
  const parts = decoded.split(":");
  if (parts.length < 3) return null;
  const sig = parts[parts.length - 1] ?? "";
  const expRaw = parts[parts.length - 2] ?? "";
  const payload = parts.slice(0, -2).join(":");

  if (!/^\d+$/.test(expRaw)) return null;
  const exp = Number(expRaw);
  const now = nowSeconds ?? Math.floor(Date.now() / 1000);
  if (exp !== 0 && now > exp) return null;

  // Domain separation: no gateway id begins with the derivation label.
  if (startsWithGatewayKeyLabel(payload)) return null;

  const candidates = gatewayKeyCandidates(secrets, derivationMasters, payload, mode);
  return verifySignature(`${payload}:${exp}`, sig, candidates) ? payload : null;
}

/**
 * Which keys may sign a token for `gatewayId` in this mode. Empty for an unknown
 * mode. `shared` reads `secrets` only, `derived` reads `derivationMasters` only,
 * `both` reads each for its own kind of key.
 */
function gatewayKeyCandidates(
  secrets: readonly string[],
  derivationMasters: readonly string[],
  gatewayId: string,
  mode: GatewayKeyMode,
): string[] {
  if (mode !== "shared" && mode !== "both" && mode !== "derived") return [];
  const out: string[] = [];
  if (mode === "shared" || mode === "both") out.push(...secrets.filter(Boolean));
  // A token naming no gateway, or an id with a `:` in it, has no derived key to be signed with.
  if ((mode === "derived" || mode === "both") && isDerivableGatewayId(gatewayId)) {
    for (const master of derivationMasters.filter(Boolean)) out.push(deriveGatewayKey(master, gatewayId));
  }
  return out;
}

/**
 * The start-up check every process that verifies tokens runs: in `both` and
 * `derived` the derivation masters must resolve to something and none may equal
 * a shared secret (the derivation master is one no gateway profile has held).
 * Returns a problem that names FIELDS, never a value, or null. `shared` has no
 * derivation master to check.
 */
export function gatewayKeyMasterProblem(
  mode: GatewayKeyMode,
  sharedSecrets: readonly string[],
  derivationMasters: readonly string[],
): string | null {
  if (mode !== "both" && mode !== "derived") return null;
  const masters = derivationMasters.filter(Boolean);
  if (masters.length === 0) {
    return `relay.gateway_key_master_refs resolves to no secret, and relay.gateway_key_mode is ${mode}`;
  }
  const shared = new Set(sharedSecrets.filter(Boolean));
  if (masters.some((m) => shared.has(m))) {
    return "a relay.gateway_key_master_refs secret equals a relay.gateway_secret_refs secret; "
      + "the derivation master must be one no gateway profile has held";
  }
  return null;
}

/** Constant-time HMAC check against any secret in the rotation list. */
export function verifySignature(payload: string, sigHex: string, secrets: readonly string[]): boolean {
  if (!/^[0-9a-f]+$/i.test(sigHex) || sigHex.length === 0 || sigHex.length % 2 !== 0) return false;
  const provided = Buffer.from(sigHex, "hex");
  if (provided.length === 0) return false;

  let matched = false;
  for (const secret of secrets) {
    if (!secret) continue;
    const expected = createHmac("sha256", secret).update(payload, "utf8").digest();
    // Compare every candidate rather than returning on the first hit: an early
    // return leaks, through timing, WHICH secret in a rotation list matched.
    if (expected.length === provided.length && timingSafeEqual(expected, provided)) matched = true;
  }
  return matched;
}

/** Builds a token — used by the tests and by any local harness standing in for a gateway. */
export function makeUpgradeToken(payload: string, secret: string, ttlSeconds = 0): string {
  const exp = ttlSeconds > 0 ? Math.floor(Date.now() / 1000) + ttlSeconds : 0;
  const signed = `${payload}:${exp}`;
  const sig = createHmac("sha256", secret).update(signed, "utf8").digest("hex");
  return Buffer.from(`${signed}:${sig}`, "utf8").toString("base64url");
}
