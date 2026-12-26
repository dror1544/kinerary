/**
 * What the relay records for the owner's Operations and Live pages (docs/specs/sprint-10/x-owner-f7-operations.md, section 6):
 *   - a REFUSED SYSTEM SEND, one count per UTC day and channel (`control_plane.system_send_refusals`);
 *   - the DOCUMENT STORE's last check, as codes (`relay_health.document_store_*`).
 *
 * A RECORDING NEVER CHANGES WHAT THE RELAY DOES. Each write is fire-and-forget: the caller does not wait on it, a failure is caught
 * and logged as a closed code (never the error's text, which can carry a connection string or a path), and neither function can throw
 * or reject into the message path. What is recorded is a count and a word: no recipient, no chat id, no message text, no path.
 *
 * THE RELAY MAY RUN BEFORE THE MIGRATION IS APPLIED (a rollback, an older database). A missing column or table (42703, 42P01) is said
 * ONCE per process and then the relay stops asking for `RETRY_AFTER_MISSING_MS`, so it is neither noisy nor permanently deaf.
 */
import type pg from "pg";
import { DocumentStoreError, type DocumentBlobStore, type DocumentStoreReadiness } from "../document-store.js";
import { withBoundedClient } from "../owner-live-health.js";
import { structuredLog } from "../redaction.js";

/** The services a system send can be refused for (connector.ts `platform`). Anything else is stored as `other`. */
export const REFUSAL_CHANNELS = ["telegram", "whatsapp", "web", "other"] as const;
export type RefusalChannel = (typeof REFUSAL_CHANNELS)[number];

export const channelOf = (name: string): RefusalChannel => ((REFUSAL_CHANNELS as readonly string[]).includes(name) && name !== "other" ? (name as RefusalChannel) : "other");

/** The check's own reasons (document-store.ts `DocumentStoreReadiness`): the only codes stored. */
const STORE_REASONS = ["NOT_CONFIGURED", "MISSING", "NOT_A_DIRECTORY", "NO_MARKER", "NOT_WRITABLE", "NOT_A_MOUNT"] as const;
export type StoreState = { state: "ready" | "not_ready"; reason: string | null };

const WRITE_MS = 5_000;
/** After a missing column or table, this long before the relay tries again (an operator may have applied the migration meanwhile). */
export const RETRY_AFTER_MISSING_MS = 5 * 60_000;

/** A code for the log: the database's own five-character code, or the error's class name. Never the message. */
export function safeErrorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^[A-Za-z0-9_]{2,24}$/.test(code)) return code;
  const name = (error as { name?: unknown } | null)?.name;
  return typeof name === "string" && /^[A-Za-z0-9_]{2,40}$/.test(name) ? name : "UNKNOWN";
}
const isMissingSchema = (error: unknown): boolean => {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "42703" || code === "42P01";
};

export interface HealthRecordingsOptions {
  now?: () => number;
}

export class HealthRecordings {
  private readonly now: () => number;
  private pending = new Map<RefusalChannel, number>();
  private draining = false;
  private missingUntil = 0;
  private saidMissing = false;
  /** The failures already said, by event: one line per run of failures, not per message. */
  private readonly failing = new Set<string>();

  private storeSeen: StoreState | null = null;
  private storeDirty: { state: StoreState; checkedAt: Date } | null = null;
  private storeFlushing = false;

  constructor(private readonly db: Pick<pg.Pool, "connect">, private readonly log: (line: string) => void, options: HealthRecordingsOptions = {}) {
    this.now = options.now ?? Date.now;
  }

  // ── Refused system sends ─────────────────────────────────────────────────────────────────────────────────────────────────────

  /** One refused system send on `channel`. Returns at once; never throws. */
  systemSendRefused(channel: string): void {
    try {
      const key = channelOf(channel);
      this.pending.set(key, (this.pending.get(key) ?? 0) + 1);
      if (this.draining) return; // the one write in flight picks this up: a burst is one connection, not a queue on the pool
      this.draining = true;
      void this.drain();
    } catch {
      // A recording is never the reason a send fails.
    }
  }

  private async drain(): Promise<void> {
    try {
      while (this.pending.size > 0) {
        const batch = this.pending;
        this.pending = new Map();
        if (this.now() < this.missingUntil) return; // the table is not there: counts are dropped, quietly, until the next try
        try {
          await withBoundedClient(this.db, WRITE_MS, async (client) => {
            for (const [channel, count] of batch) {
              await client.query(
                // The database's UTC day, so no two hosts' clocks decide which day a refusal belongs to.
                `INSERT INTO control_plane.system_send_refusals (day, channel, count) VALUES ((now() AT TIME ZONE 'utc')::date, $1, $2)
                 ON CONFLICT (day, channel) DO UPDATE SET count = control_plane.system_send_refusals.count + EXCLUDED.count`,
                [channel, count],
              );
            }
          });
          if (this.failing.delete("relay.system_send_refusal_not_recorded")) this.log(structuredLog("info", "relay.system_send_refusal_recorded_again", {}));
        } catch (error) {
          this.noteFailure("relay.system_send_refusal_not_recorded", error, "the refusal itself is unchanged; the owner's count misses these");
        }
      }
    } finally {
      this.draining = false;
    }
  }

  private noteFailure(event: string, error: unknown, effect: string): void {
    try {
      if (isMissingSchema(error)) {
        this.missingUntil = this.now() + RETRY_AFTER_MISSING_MS;
        if (!this.saidMissing) {
          this.saidMissing = true;
          this.log(structuredLog("warn", "relay.health_recording_schema_missing", { safe_error_code: safeErrorCode(error), hint: "apply the control-plane migrations; the relay asks again every few minutes", effect }));
        }
        return;
      }
      if (!this.failing.has(event)) this.log(structuredLog("warn", event, { safe_error_code: safeErrorCode(error), effect }));
      this.failing.add(event);
    } catch {
      // Logging must not throw into the relay either.
    }
  }

  // ── The document store ───────────────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * The document store check's result, as it becomes available. Kept in memory; written to the relay's own heartbeat row by
   * `flushDocumentStore`, which the heartbeat calls once per beat, so this is never a write per message. Only a CHANGE is kept: an
   * unchanged result leaves the recorded time alone. Never throws.
   */
  noteDocumentStore(readiness: DocumentStoreReadiness): void {
    try {
      this.noteStoreState(readiness.ok ? { state: "ready", reason: null } : { state: "not_ready", reason: readiness.reason });
    } catch {
      // Never into the relay's path.
    }
  }

  noteStoreState(next: StoreState): void {
    const seen = this.storeSeen;
    if (seen && seen.state === next.state && seen.reason === next.reason) return;
    this.storeSeen = next;
    this.storeDirty = { state: next, checkedAt: new Date(this.now()) };
  }

  /** Writes the kept result when there is one. Called by the heartbeat after its own write; never throws, never rejects. */
  async flushDocumentStore(): Promise<void> {
    if (!this.storeDirty || this.storeFlushing || this.now() < this.missingUntil) return;
    const dirty = this.storeDirty;
    this.storeFlushing = true;
    try {
      const rowCount = await withBoundedClient(this.db, WRITE_MS, async (client) => {
        // The relay's own row only: an UPDATE never creates one, so this cannot make the relay look healthy before its first beat.
        const result = await client.query(
          `UPDATE control_plane.relay_health SET document_store_state = $1, document_store_reason = $2, document_store_checked_at = $3
            WHERE component = 'relay'`,
          [dirty.state.state, dirty.state.reason, dirty.checkedAt],
        );
        return result.rowCount ?? 0;
      });
      // No row yet (the first beat has not landed): keep it, try at the next beat. A newer result replaced it meanwhile: keep that.
      if (rowCount > 0 && this.storeDirty === dirty) this.storeDirty = null;
      this.failing.delete("relay.document_store_state_not_recorded");
    } catch (error) {
      this.noteFailure("relay.document_store_state_not_recorded", error, "the Live page shows no document store state until this recovers");
    } finally {
      this.storeFlushing = false;
    }
  }
}

/**
 * The document store as the relay uses it, with each original's check noted on the way past. `put` already runs the full check
 * (`guardedDocumentStore`): success means it passed, STORE_NOT_READY means it did not and the reason is the message's code prefix.
 * Anything else the inner store throws is not a readiness result and is not noted. The result and the error are the inner store's own.
 */
export function recordedDocumentStore(inner: DocumentBlobStore, recordings: HealthRecordings): DocumentBlobStore {
  // A note is never allowed to turn a stored original into a failure, or to replace the store's own error.
  const note = (next: StoreState): void => { try { recordings.noteStoreState(next); } catch { /* never into the store's path */ } };
  return {
    ...inner,
    async put(key, bytes) {
      try {
        const result = await inner.put(key, bytes);
        note({ state: "ready", reason: null });
        return result;
      } catch (error) {
        if (error instanceof DocumentStoreError && error.code === "STORE_NOT_READY") {
          const prefix = /^([A-Z_]+):/.exec(error.message)?.[1];
          note({ state: "not_ready", reason: (STORE_REASONS as readonly string[]).includes(prefix ?? "") ? prefix! : null });
        }
        throw error;
      }
    },
  };
}

// ── The process-wide sink, for the one caller that has no options to carry it (the WhatsApp loop's owner notices) ───────────────

let sink: ((channel: string) => void) | null = null;
export function setSystemSendRefusalSink(next: ((channel: string) => void) | null): void { sink = next; }

/** Hands a refusal to `fn` (or the process sink) without letting it throw or reject into the caller. */
export function reportSystemSendRefusal(channel: string, fn: ((channel: string) => unknown) | null | undefined = sink): void {
  if (!fn) return;
  try {
    const result = fn(channel) as { then?: unknown } | undefined;
    if (result && typeof result.then === "function") void (result as Promise<unknown>).then(undefined, () => {});
  } catch {
    // A recording is never the reason a send fails.
  }
}
