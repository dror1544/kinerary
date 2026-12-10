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
  /** Whether the text reached the room (or was already there). False means the dispatcher may retry. */
  send(tripId: string, text: string, rowId: string): Promise<{ ok: true } | { ok: false; retry: boolean }>;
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
  return {
    async send(tripId, text, rowId) {
      if (!(await featureEnabled(options.db, tripId, "web_chat", log))) {
        log(structuredLog("info", "outbox.web_switched_off", { notification_id: rowId }));
        return { ok: false, retry: false };
      }
      const parts = splitForWeb(scrubLocation(text, LOCATION_HIDDEN_EN).text);
      for (let i = 0; i < parts.length; i++) {
        const requestId = `ob:${rowId}:${i}`.slice(0, 64);
        if (!REQUEST_ID.test(requestId)) return { ok: false, retry: false };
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
