/**
 * Which message services may receive what the SYSTEM starts (docs/specs/sprint-9/x-system-send-channels.md).
 *
 * A message is system-started when nobody just wrote to the chat and it is not an answer to them: a scheduled briefing or reminder, a
 * plan-change line, a flight line, any notification. The owner decided (2026-12-09) that WhatsApp stays quiet (the unofficial client's number
 * can be blocked), that Telegram and the web chat may receive them, and that WHICH service receives them is configuration, so that another
 * service is a transport plus a setting and not a code change.
 *
 * The setting is `relay.system_sends` in the architecture profile: a map from service to a boolean. CLOSED AND FAIL-SAFE, like the feature
 * switches: a service the profile does not name is OFF, a value that is not exactly `true` is OFF, and a name the code does not know is OFF
 * (and said once at start). Absent block: Telegram and the web chat on, WhatsApp off. An answer to a person who just wrote is never restricted.
 */

export const SYSTEM_SEND_SERVICES = ["telegram", "web", "whatsapp"] as const;
export type SystemSendService = (typeof SYSTEM_SEND_SERVICES)[number];

/** What a deployment that never heard of the setting does: the owner's decision. */
export const DEFAULT_SYSTEM_SENDS: Readonly<Record<SystemSendService, boolean>> = Object.freeze({ telegram: true, web: true, whatsapp: false });
export const DEFAULT_REPLY_WINDOW_SECONDS = 900;
export const SYSTEM_SEND_NOT_ALLOWED = "SYSTEM_SEND_NOT_ALLOWED";

export interface SystemSendPolicy {
  /** Whether a service may receive a system-started message. A service this code does not know is false. */
  allows(service: string | null | undefined): boolean;
  /** How long after a person wrote in a chat a message to it counts as an answer. */
  readonly replyWindowMs: number;
  /** Whether a reminder aimed at a private chat of this service that no longer belongs to the sender may go to the trip's own chat (`relay.private_chat_reroute`). Unknown is false. */
  reroutesPrivate(service: string | null | undefined): boolean;
  /** The services, as the policy reads them, for the start-up line and the owner dashboard. */
  readonly services: Readonly<Record<SystemSendService, boolean>>;
  /** Names in the profile this code does not know (each is off); a count, never the names. */
  readonly unknownNames: number;
}

/** Reads the profile's `relay.system_sends` and `relay.reply_window_seconds`. Never throws: anything unreadable is the default's opposite, off. */
export function systemSendPolicy(raw: unknown, replyWindowSeconds?: unknown, reroute?: unknown): SystemSendPolicy {
  const block = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  const services = { ...DEFAULT_SYSTEM_SENDS } as Record<SystemSendService, boolean>;
  let unknownNames = 0;
  if (block) {
    // A block is present: it says everything. A service it does not name is off, whatever the default would have been.
    for (const service of SYSTEM_SEND_SERVICES) services[service] = Object.prototype.hasOwnProperty.call(block, service) && block[service] === true;
    unknownNames = Object.keys(block).filter((name) => !(SYSTEM_SEND_SERVICES as readonly string[]).includes(name)).length;
  }
  const seconds = typeof replyWindowSeconds === "number" && Number.isInteger(replyWindowSeconds) && replyWindowSeconds >= 60 && replyWindowSeconds <= 86_400
    ? replyWindowSeconds : DEFAULT_REPLY_WINDOW_SECONDS;
  // The private-chat reroute: absent block = Telegram and WhatsApp on (aligned); a block says everything, an unnamed service or a value that is not `true` is off.
  const rerouteBlock = reroute && typeof reroute === "object" && !Array.isArray(reroute) ? (reroute as Record<string, unknown>) : null;
  const reroutes: Record<string, boolean> = { telegram: true, whatsapp: true };
  // Present but not a block (false, "off", a list): off, never the default. Only an ABSENT setting is the default.
  if (reroute !== undefined && reroute !== null && !rerouteBlock) for (const key of Object.keys(reroutes)) reroutes[key] = false;
  if (rerouteBlock) for (const key of Object.keys(reroutes)) reroutes[key] = rerouteBlock[key] === true;
  return {
    reroutesPrivate: (service) => typeof service === "string" && Object.prototype.hasOwnProperty.call(reroutes, service) && reroutes[service] === true,
    allows: (service) => typeof service === "string" && (SYSTEM_SEND_SERVICES as readonly string[]).includes(service) && services[service as SystemSendService] === true,
    replyWindowMs: seconds * 1000,
    services,
    unknownNames,
  };
}

/** The deployment's policy as one process holds it: set once at start (the relay and the API each read the profile), the default until then. */
let current: SystemSendPolicy = systemSendPolicy(undefined);
export const currentSystemSendPolicy = (): SystemSendPolicy => current;
export function setSystemSendPolicy(policy: SystemSendPolicy): void { current = policy; }

/** A slow answer still names the message it answers: for this long after a person's message arrived, a `send` carrying that message's id is an answer. */
export const TURN_ANSWER_MAX_MS = 2 * 60 * 60_000;
const IDS_PER_CHAT = 20;

/** When a person last wrote in each chat, and which messages they wrote, bounded: an answer is a send inside the reply window of that moment, or one that names a message the relay delivered. */
export class InboundClock {
  private readonly chats = new Map<string, { at: number; ids: Array<{ id: string; at: number }> }>();
  constructor(private readonly now: () => number = Date.now, private readonly max = 5000) {}
  note(chatId: string, messageId?: string): void {
    const previous = this.chats.get(chatId);
    const at = this.now();
    const ids = previous?.ids ?? [];
    if (typeof messageId === "string" && messageId !== "") { ids.push({ id: messageId, at }); while (ids.length > IDS_PER_CHAT) ids.shift(); }
    this.chats.delete(chatId); // re-insert: the map's order is least-recently-noted first
    this.chats.set(chatId, { at, ids });
    while (this.chats.size > this.max) this.chats.delete(this.chats.keys().next().value as string);
  }
  /** Did a person write in this chat within `windowMs`? Unknown is no: a send with no recent inbound is system-started. */
  recent(chatId: string, windowMs: number): boolean {
    const entry = this.chats.get(chatId);
    return entry !== undefined && this.now() - entry.at <= windowMs;
  }
  /** Does `replyTo` name a message the relay delivered from this chat, no longer than `maxMs` ago? A made-up id never does (C-3); a long turn's answer does (C-4). */
  answers(chatId: string, replyTo: string | undefined, maxMs: number = TURN_ANSWER_MAX_MS): boolean {
    if (typeof replyTo !== "string" || replyTo === "") return false;
    const entry = this.chats.get(chatId);
    return entry !== undefined && entry.ids.some((m) => m.id === replyTo && this.now() - m.at <= maxMs);
  }
}
