import { randomBytes } from "node:crypto";
import type pg from "pg";
import { structuredLog } from "./redaction.js";

/**
 * The operator is told when the interview's reader (the model that reads typed answers) cannot answer - once per task
 * and failure reason per hour, and never with anything an organizer wrote.
 *
 * Until 2026-12-19 nobody was told: a production interview failed six reads in a row on an empty credit balance and
 * the operator learned of it from the organizer. docs/specs/sprint-10/x-interview-reader-faults.md, AC-9.
 *
 * WHERE IT GOES. To the operator-notices chat the relay already holds (`opsChatId`, resolved by
 * `resolveOperatorNoticesChatId` in operator-chats.ts, the chat every `operator_*` notice goes to). Telegram only, by
 * construction: this module is handed a Telegram sender and nothing else, and nothing system-started is ever sent to
 * WhatsApp. No chat configured means nothing is sent and nothing fails.
 *
 * WHY NOT THE OUTBOX DISPATCHER. The dispatcher words an `operator_*` row from its payload, always leading with the
 * trip's title, and sends only rows that name a trip. A reader fault belongs to no trip and must carry no title, so a
 * row queued for it would be skipped unworded. The outbox table is used here only as the LEDGER of what has been said
 * (a row with no trip, which the dispatcher never selects): the hour is read from the database, so it survives a relay
 * restart and holds across sessions and across processes.
 */
export const READER_FAULT_NOTICE_TYPE = "operator_reader_fault";
export const READER_FAULT_NOTICE_WINDOW = "1 hour";

export interface ReaderFaultNotice {
  /** The model task that failed, e.g. "interpret". */
  task: string;
  /** What kind of runner served it (claude, codex, openrouter, hermes), or null when unknown. */
  runnerKind: string | null;
  /** The failure reason code: RATE_LIMITED, FAILED, TIMED_OUT, ... */
  reason: string;
  /** The runner's own words matched an out-of-credit text (`isOutOfCreditText`). Only this boolean travels, never the words. */
  outOfCredit: boolean;
}

/** A token that is safe to put in an operator's message: a short code, nothing a person typed. */
const code = (value: string | null | undefined, fallback: string): string =>
  value && /^[A-Za-z0-9_.-]{1,40}$/.test(value) ? value : fallback;

/** The operator's message. Names the task, the runner kind and the reason code; carries no organizer text, no answers and no trip. */
export function readerFaultNoticeText(notice: ReaderFaultNotice): string {
  return [
    "Interview reader fault",
    `Task: ${code(notice.task, "unknown")}`,
    `Runner: ${code(notice.runnerKind, "unknown")}`,
    `Reason: ${code(notice.reason, "UNKNOWN")}${notice.outOfCredit ? " (out of credit)" : ""}`,
    "Typed answers are not being read. Organizers are told it is on our side and what they wrote is kept. This is said once an hour per task and reason.",
  ].join("\n");
}

export type ReaderFaultNoticeOutcome = "sent" | "throttled" | "no_ops_chat" | "failed";

export interface ReaderFaultNoticeDeps {
  db: pg.Pool;
  telegram: { sendMessage(params: { chatId: string; text: string }): Promise<unknown> };
  /** The operator-notices chat; absent means nothing is sent. */
  opsChatId?: string | undefined;
  log?: (line: string) => void;
}

/**
 * Says it, unless this task and reason have been said in the last hour. The slot is taken BEFORE the send, under a
 * lock, so two sessions failing together make one notice, and a Telegram outage cannot turn into one attempt per
 * failed read. A send that fails is logged (`interview.reader_fault_notice_failed`, no content) and the slot stays
 * taken: the operator will be told at the next hour, not at every failure. Never throws.
 */
export async function queueReaderFaultNotice(
  deps: ReaderFaultNoticeDeps,
  notice: ReaderFaultNotice,
): Promise<ReaderFaultNoticeOutcome> {
  const log = deps.log ?? (() => {});
  if (!deps.opsChatId) return "no_ops_chat";
  const payload = {
    task: code(notice.task, "unknown"),
    runner_kind: code(notice.runnerKind, "unknown"),
    reason: code(notice.reason, "UNKNOWN"),
    out_of_credit: notice.outOfCredit,
  };
  let id: string | null = null;
  try {
    const client = await deps.db.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [READER_FAULT_NOTICE_TYPE]);
      const taken = await client.query<{ id: string }>(
        `INSERT INTO control_plane.notification_outbox
           (id, trip_id, kind, recipient, payload, signup_request_id, notification_type, adapter, state)
         SELECT $1, NULL, $2, NULL, $3::jsonb, NULL, $2, 'relay', 'pending'
          WHERE NOT EXISTS (
            SELECT 1 FROM control_plane.notification_outbox
             WHERE notification_type = $2
               AND payload->>'task' = $4 AND payload->>'reason' = $5
               AND created_at > now() - interval '${READER_FAULT_NOTICE_WINDOW}')
         RETURNING id`,
        [`notif_${randomBytes(16).toString("hex")}`, READER_FAULT_NOTICE_TYPE, JSON.stringify(payload), payload.task, payload.reason],
      );
      await client.query("COMMIT");
      id = taken.rows[0]?.id ?? null;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    log(structuredLog("warn", "interview.reader_fault_notice_failed", {
      task: payload.task, reason: payload.reason, stage: "ledger", safe_error_code: error instanceof Error ? error.name : "UNKNOWN",
    }));
    return "failed";
  }
  if (!id) return "throttled";

  try {
    // The relay's Telegram client answers a refusal as `{ ok: false }` rather than throwing; both are a failed notice.
    const sent = await deps.telegram.sendMessage({ chatId: deps.opsChatId, text: readerFaultNoticeText(notice) });
    if (sent !== null && typeof sent === "object" && (sent as { ok?: unknown }).ok === false) throw new Error("TELEGRAM_REFUSED");
    await deps.db.query(
      "UPDATE control_plane.notification_outbox SET state = 'sent', sent_at = now(), updated_at = now() WHERE id = $1", [id],
    ).catch(() => undefined);
    log(structuredLog("info", "interview.reader_fault_notice_queued", {
      task: payload.task, runner_kind: payload.runner_kind, reason: payload.reason, out_of_credit: payload.out_of_credit,
    }));
    return "sent";
  } catch (error) {
    await deps.db.query(
      "UPDATE control_plane.notification_outbox SET state = 'failed', updated_at = now() WHERE id = $1", [id],
    ).catch(() => undefined);
    log(structuredLog("warn", "interview.reader_fault_notice_failed", {
      task: payload.task, reason: payload.reason, stage: "send", safe_error_code: error instanceof Error ? error.name : "UNKNOWN",
    }));
    return "failed";
  }
}
