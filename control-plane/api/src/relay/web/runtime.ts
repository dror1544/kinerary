/**
 * Assembling the relay's web-chat side from the architecture profile (docs/specs/sprint-9/x-web-group-chat.md, S6). Kept out of
 * `relay/server.ts`, which runs `main()` on import, so a test can drive the real decision: what is built, and what refuses to
 * start.
 *
 * ABSENT IS ABSENT. No `relay.web_chat` block: `webChatRuntimeConfig` returns null, nothing is built, no secret is read and no
 * trip site is contacted. The relay is exactly what it was.
 *
 * PRESENT IS STRICT, AND ITS FAILURE IS WEB CHAT'S ALONE (as WhatsApp's is, `relay/whatsapp/runtime.ts`): a block that is there
 * but cannot work is refused with a `WebChatConfigError` naming the field and the rule (never a value) and the relay runs
 * WITHOUT web chat: one `relay.web_chat_disabled` line, no loop, and every action for a web room answered PLATFORM_UNAVAILABLE
 * (the connector has no transport). Telegram and WhatsApp are served as ever. What it needs:
 *
 *   relay.web_chat.room_id_secret_ref   a secret of at least 32 bytes, its own: not the exchange key (one leaked value would
 *                                       then both reach every trip site and make every room id and sender id enumerable)
 *   web.runtime_origin                  the runtime gateway the sites are reached through
 *   web.runtime_exchange_key_secret_ref the control-plane exchange key the gateway accepts
 *
 * There is NO default for any of them: a deployment that forgets one gets a loud line at start, not somebody else's gateway.
 */
import { WEB_ROOM_MIN_KEY_BYTES } from "../../identity.js";

/** The `relay.web_chat` block as the profile schema parses it (config.ts). */
export interface WebChatProfileBlock {
  room_id_secret_ref: string;
}

export interface WebChatRuntimeConfig {
  /** Keys the room's chat id (`webRoomChatId`) and the members' opaque sender ids (`webSenderId`). */
  roomKey: string;
  /** The runtime gateway's origin. */
  runtimeOrigin: string;
  /** The control-plane exchange key, sent to that origin and nowhere else. */
  exchangeKey: string;
}

/** Why a present block cannot work. `field` and `reason` (and the message) name the field and the rule, never a value. */
export class WebChatConfigError extends Error {
  readonly field: string;
  readonly reason: string;
  constructor(field: string, reason: string) {
    super(`${field} ${reason}`);
    this.name = "WebChatConfigError";
    this.field = field;
    this.reason = reason;
  }
}

const ROOM_KEY = "relay.web_chat.room_id_secret_ref";
const GATEWAY = "web.runtime_exchange_key_secret_ref";

export async function webChatRuntimeConfig(
  block: WebChatProfileBlock | undefined,
  /** The runtime gateway origin and exchange key the relay already resolved for its photo gateway; absent when it could not. */
  gateway: { runtimeOrigin: string; exchangeKey: string } | undefined,
  resolveSecretRef: (ref: string) => Promise<string>,
  /** The loader's note that a present block failed the profile schema (config.ts `setAsideInvalidWebChat`): refused here like any other. */
  invalid?: { field: string; reason: string },
): Promise<WebChatRuntimeConfig | null> {
  if (invalid) throw new WebChatConfigError(invalid.field, invalid.reason);
  if (!block) return null;
  if (!gateway) throw new WebChatConfigError(GATEWAY, "must resolve to a key, and the profile needs a web block: the relay reaches a trip's site through the runtime gateway");
  const raw = await resolveSecretRef(block.room_id_secret_ref).catch(() => {
    throw new WebChatConfigError(ROOM_KEY, "could not be resolved");
  });
  const roomKey = raw.trim();
  if (Buffer.byteLength(roomKey) < WEB_ROOM_MIN_KEY_BYTES) {
    throw new WebChatConfigError(ROOM_KEY, `must resolve to at least ${WEB_ROOM_MIN_KEY_BYTES} bytes`);
  }
  if (roomKey === gateway.exchangeKey) {
    throw new WebChatConfigError(ROOM_KEY, "must not resolve to the same value as the runtime exchange key");
  }
  return { roomKey, runtimeOrigin: gateway.runtimeOrigin, exchangeKey: gateway.exchangeKey };
}
