import { createHash } from "node:crypto";
import { HttpWebRoomClient, REQUEST_ID, type WebRoomClient } from "./relay/web/client.js";
import { featureEnabled } from "./feature-switches.js";
import type pg from "pg";
import { structuredLog } from "./redaction.js";
import { LOCATION_HIDDEN_EN, scrubLocation } from "./relay/web/location-scrub.js";
import { splitForWeb } from "./relay/web/text.js";

/**
 * The outbox's way into a trip's web chat room (docs/specs/sprint-9/x-system-send-channels.md, S2). The flight line and the plan-change line reach
 * the room as a companion row, through the runtime gateway with the control-plane exchange key: the road the relay's web transport already uses, so
 * the site's own checks apply (the trip's `web_chat` switch, the room's rules), and nothing here knows a username or a chat id.
 *
 * - The text is plain already (the lines are fixed templates over validated data); a coordinate pair is scrubbed all the same
 *   (location-scrub.ts) and the text is cut into messages the site accepts.
 * - IDEMPOTENT: each message's request id is derived from the outbox row's id, so a send that timed out but was stored is stored once when the
 *   dispatcher retries.
 * - The trip's `web_chat` switch is read at send time (unreadable is off): a trip that switched the chat off gets nothing.
 */
export interface OutboxWebTransport {
  /**
   * Whether the text reached the room (or was already there). `retry` means a later pass may succeed; `defer` means this pass's time for web
   * sends is spent and the row was not tried at all (it stays pending and does not use up an attempt).
   */
  send(tripId: string, text: string, rowId: string): Promise<{ ok: true } | { ok: false; retry: boolean; defer?: boolean }>;
  /** The dispatcher calls this at the start of each pass: web sends get a fixed share of it, so a hanging gateway cannot hold every other kind of notice. */
  beginPass?(): void;
}

/** The notification types the web room accepts (x-system-send-channels.md, S2): the flight and plan-change lines, and nothing else a row could be worded as. */
export const WEB_OUTBOX_TYPES: ReadonlySet<string> = new Set(["trip_flight_changed", "trip_plan_changed"]);
/** How long web sends may take in one dispatcher pass (the gateway gives one send 15 s). */
export const WEB_PASS_BUDGET_MS = 20_000;

/**
 * The room parses `[[...]]` in a companion row into interactive blocks (a button that navigates, calls, opens a confirmation); a plan title an organizer
 * typed must stay words. `[[` is broken, and the private-use and tag characters the relay uses as its own marks are dropped, as on the relay's path.
 */
export function plainRoomText(text: string): string {
  return text.replace(/[\uE000-\uF8FF\u{E0000}-\u{E007F}]/gu, "").replace(/\[\[/g, "[ [");
}

/** `ob:<row id>:<part>`; a row id that would make it too long or not a valid id is hashed, so two parts never share an id. */
export function outboxRequestId(rowId: string, part: number): string {
  const plain = `ob:${rowId}:${part}`;
  return REQUEST_ID.test(plain) ? plain : `ob:${createHash("sha256").update(`${rowId}:${part}`).digest("hex").slice(0, 40)}`;
}

export interface OutboxWebTransportOptions {
  db: pg.Pool;
  runtimeOrigin: string;
  exchangeKey: string;
  client?: WebRoomClient;
  fetchImpl?: typeof fetch;
  log?: (line: string) => void;
}

export function createOutboxWebTransport(options: OutboxWebTransportOptions): OutboxWebTransport {
  const log = options.log ?? (() => {});
  const client = options.client ?? new HttpWebRoomClient({ runtimeOrigin: options.runtimeOrigin, exchangeKey: options.exchangeKey, ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}), log });
  let passStartedAt = 0;
  return {
    beginPass() { passStartedAt = Date.now(); },
    async send(tripId, text, rowId) {
      if (passStartedAt !== 0 && Date.now() - passStartedAt > WEB_PASS_BUDGET_MS) return { ok: false, retry: true, defer: true };
      if (!(await featureEnabled(options.db, tripId, "web_chat", log))) {
        log(structuredLog("info", "outbox.web_switched_off", { notification_id: rowId }));
        return { ok: false, retry: false };
      }
      const parts = splitForWeb(plainRoomText(scrubLocation(text, LOCATION_HIDDEN_EN).text));
      for (let i = 0; i < parts.length; i++) {
        const requestId = outboxRequestId(rowId, i);
        const call = await client.send(tripId, { text: parts[i]!, requestId });
        if (call.kind === "ok") continue;
        // `feature_off`, `absent` and `refused` cannot change by asking again; a timeout or a 5xx may.
        log(structuredLog("warn", "outbox.web_send_failed", { notification_id: rowId, outcome: call.kind }));
        return { ok: false, retry: call.kind === "unreachable" };
      }
      return { ok: true };
    },
  };
}
