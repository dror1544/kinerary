/**
 * #544: a relay that does not keep the originals of the documents it reads says
 * so at start - including when DOCUMENT_STORE_DIR is simply unset, the case that
 * used to have no line at all.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { checkDocumentStore, DOCUMENT_STORE_MARKER } from "../src/document-store.js";
import { documentStoreNotice } from "../src/relay/document-store-notice.js";

describe("the relay's start-up line about keeping originals (#544)", () => {
  test("unset: a warning that says originals are dropped - not silence", async () => {
    const env = {} as NodeJS.ProcessEnv;
    const notice = documentStoreNotice(await checkDocumentStore(env), env);
    assert.equal(notice.level, "warn");
    assert.equal(notice.event, "relay.document_store_not_ready");
    assert.equal(notice.fields.reason, "NOT_CONFIGURED");
    assert.equal(notice.fields.keeps_originals, false);
    assert.match(String(notice.fields.hint), /dropped/);
  });

  test("a store that is required and not ready: an error line, and the relay stays up (#733)", async () => {
    // An empty directory is what Docker binds when the share is not mounted yet.
    const root = await mkdtemp(path.join(tmpdir(), "doc-store-notice-"));
    try {
      const env = { DOCUMENT_STORE_DIR: root, DOCUMENT_STORE_REQUIRED: "1" } as NodeJS.ProcessEnv;
      const notice = documentStoreNotice(await checkDocumentStore(env, { mountinfo: async () => null }), env);
      assert.equal(notice.level, "error", "the first alarm: it stays an error even though the relay may restart itself later (#753)");
      assert.equal(notice.fields.reason, "NO_MARKER");
      assert.equal(notice.fields.keeps_originals, false);
      assert.match(String(notice.fields.hint), /chats keep working/);
      assert.match(String(notice.fields.hint), /restarts itself once/, "the line says what happens next (#753)");
      assert.equal("fatal" in notice, false, "the relay no longer exits: family chats must outlive a missing share");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("the line promises a self-restart only for a reason a restart can cure (#753)", () => {
    const env = { DOCUMENT_STORE_DIR: "/x", DOCUMENT_STORE_REQUIRED: "1" } as NodeJS.ProcessEnv;
    const cured = documentStoreNotice({ ok: false, reason: "NO_MARKER", detail: "d" }, env);
    assert.match(String(cured.fields.hint), /restarts itself once/);
    assert.match(String(cured.fields.hint), /back-off/, "and that later restarts are spaced out (#753 review)");
    const notCured = documentStoreNotice({ ok: false, reason: "NOT_WRITABLE", detail: "d" }, env);
    assert.doesNotMatch(String(notCured.fields.hint), /restarts itself/);
    assert.match(String(notCured.fields.hint), /does not cure/);
    const off = documentStoreNotice({ ok: false, reason: "NO_MARKER", detail: "d" }, { ...env, RELAY_STORE_SELF_RESTART_AFTER_MINUTES: "0" });
    assert.match(String(off.fields.hint), /switched off/);
  });

  test("a ready store is one info line saying originals are kept", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "doc-store-notice-"));
    try {
      await writeFile(path.join(root, DOCUMENT_STORE_MARKER), "");
      const env = { DOCUMENT_STORE_DIR: root } as NodeJS.ProcessEnv;
      const readiness = await checkDocumentStore(env, { mountinfo: async () => null });
      const notice = documentStoreNotice(readiness, env);
      assert.equal(notice.level, "info");
      assert.equal(notice.event, "relay.document_store_ready");
      assert.equal(notice.fields.keeps_originals, true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
