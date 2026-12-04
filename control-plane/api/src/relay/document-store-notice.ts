/**
 * What the relay says, at start, about whether it keeps the originals of the
 * documents it reads (#544).
 *
 * With `DOCUMENT_STORE_DIR` unset the relay registers and reads every file and
 * keeps none of the bytes, and it used to say nothing about it: the start-up
 * check only ran when the variable was set, so the unset case - the one that
 * drops every original - was the one case with no line at all. A staging run
 * on 2026-11-12 built a trip from two ticket photos, and their originals were
 * never attached to its reservation; the only trace was `stored:false` on each
 * `interview.document_read` line, read as a photo problem when it was every
 * file type. Unset is not an error here, it is a downgrade, and a downgrade is
 * said out loud.
 *
 * NEVER FATAL (#733). The relay used to exit here when the deployment required a
 * store and it was not ready, and Docker's restart policy then retried. That
 * took every family chat down with the share. The chats now stay up and the
 * guard moves to the write: `guardedDocumentStore` refuses each original while
 * the volume is missing, and the person is told it was not stored. The start-up
 * line therefore stays at error level when a required store is missing: it is the
 * first alarm, and it says what happens next. A share that mounts later is not seen
 * by a relay bound to the empty directory underneath it, so since #753 the relay
 * restarts itself ONCE after a window (`store-self-heal.ts`); where that is switched
 * off the log is the only alarm.
 *
 * Pure, so the outcomes can be asserted without a relay: the caller logs the line.
 */
import type { DocumentStoreReadiness } from "../document-store.js";
import { restartCanCure, selfHealConfig } from "./store-self-heal.js";

export interface DocumentStoreNotice {
  level: "info" | "warn" | "error";
  event: "relay.document_store_ready" | "relay.document_store_not_ready";
  fields: Record<string, unknown>;
}

export function documentStoreNotice(readiness: DocumentStoreReadiness, env: NodeJS.ProcessEnv = process.env): DocumentStoreNotice {
  if (readiness.ok) {
    return { level: "info", event: "relay.document_store_ready", fields: { keeps_originals: true } };
  }
  const required = env.DOCUMENT_STORE_REQUIRED === "1";
  const heal = selfHealConfig(env).config;
  return {
    level: required ? "error" : "warn",
    event: "relay.document_store_not_ready",
    fields: {
      keeps_originals: false,
      reason: readiness.reason,
      detail: readiness.detail,
      hint: required
        ? `the document store is not the mounted volume: chats keep working, every original sent now is refused and the person is told it was not stored. ${
            !restartCanCure(readiness)
              ? "A restart does not cure this reason: fix the store, then restart the relay"
              : heal
              ? `Mount the share: if it is still missing after ${heal.afterMs / 60_000} minutes and the chats are quiet the relay restarts itself once to pick it up; while it stays missing later restarts follow a back-off (at least ${heal.backoffMs / 60_000} minutes apart, then longer)`
              : "Mount the share and restart the relay (the self-restart is switched off)"
          }`
        : "running without keeping originals: documents are read, their files are dropped and no reservation will carry one",
    },
  };
}
