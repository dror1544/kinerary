/**
 * #753: a relay started before the document share mounted stays bound to the empty directory underneath it.
 * It exits once, with its own code, so the restart policy re-resolves the bind, and never in a loop.
 *
 * The clock is injected and the "processes" are separate watchdogs sharing one state file, as the relay's
 * successive lifetimes do: an in-memory back-off would pass a single-process test and fail in production.
 */
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { checkDocumentStore, DOCUMENT_STORE_MARKER, documentStoreFromEnv, filesystemDocumentStore, guardedDocumentStore } from "../src/document-store.js";
import type { DocumentStoreReadiness } from "../src/document-store.js";
import { contentDigest, storageKeyFor } from "../src/document-store.js";
import { RelayActivity } from "../src/relay/activity.js";
import {
  createStoreSelfHeal,
  fileSelfHealState,
  selfHealConfig,
  startStoreSelfHeal,
  STORE_SELF_RESTART_EXIT_CODE,
  type SelfHealConfig,
  type SelfHealStateStore,
} from "../src/relay/store-self-heal.js";

const MIN = 60_000;
const noMarker: DocumentStoreReadiness = { ok: false, reason: "NO_MARKER", detail: "x is missing the marker" };
const ready: DocumentStoreReadiness = { ok: true, root: "/srv/store" };

let dir: string;
beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), "store-self-heal-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

function config(over: Partial<SelfHealConfig> = {}): SelfHealConfig {
  return { afterMs: 10 * MIN, backoffMs: 60 * MIN, maxBackoffMs: 360 * MIN, intervalMs: MIN, quietMs: MIN, probeTimeoutMs: 50, statePath: path.join(dir, "state.json"), ...over };
}

/** A clock the test moves. */
function clock(start = 1_000_000_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => { t += ms; } };
}

/** A relay that is idle unless the test says otherwise. */
const quiet = { idle: () => true };

describe("a store that becomes ready only after the relay started (#753)", () => {
  test("is picked up without a restart: the guarded store refuses, then accepts, and the watchdog only reports it", async () => {
    const root = path.join(dir, "store");
    const env = { DOCUMENT_STORE_DIR: root, DOCUMENT_STORE_REQUIRED: "1" } as NodeJS.ProcessEnv;
    const { mkdir } = await import("node:fs/promises");
    await mkdir(root); // what Docker binds when the share is not mounted yet
    const probe = { mountinfo: async () => null };
    const store = guardedDocumentStore(filesystemDocumentStore(root), env, probe);
    const bytes = new TextEncoder().encode("voucher");
    const key = storageKeyFor("trip_ABCDEFGH1234", contentDigest(bytes), "txt");
    await assert.rejects(store.put(key, bytes), (e: { code?: string }) => e.code === "STORE_NOT_READY");

    const c = clock();
    const lines: string[] = [];
    const exits: number[] = [];
    const heal = createStoreSelfHeal({
      config: config(), check: () => checkDocumentStore(env, probe), activity: quiet,
      state: fileSelfHealState(config().statePath), exit: (code) => exits.push(code), log: (l) => lines.push(l), now: c.now,
    });
    c.advance(MIN);
    assert.equal(await heal.tick(), "waiting");

    await writeFile(path.join(root, DOCUMENT_STORE_MARKER), ""); // the volume appears under the same path
    c.advance(MIN);
    assert.equal(await heal.tick(), "recovered");
    assert.deepEqual(await store.put(key, bytes), { created: true }, "writes work again with no restart");
    assert.deepEqual(exits, [], "it did not exit");
    assert.ok(lines.some((l) => l.includes("relay.document_store_recovered")));
    // Disarmed for good: even a store that goes missing again is not this watchdog's business.
    assert.equal(heal.done, true);
  });
});

describe("a store that stays missing (#753)", () => {
  test("exits once, with the distinct code, after the window and not before", async () => {
    const c = clock();
    const state = fileSelfHealState(config().statePath);
    const exits: number[] = [];
    const lines: string[] = [];
    const heal = createStoreSelfHeal({ config: config(), check: async () => noMarker, activity: quiet, state, exit: (code) => exits.push(code), log: (l) => lines.push(l), now: c.now });

    c.advance(9 * MIN);
    assert.equal(await heal.tick(), "waiting");
    assert.deepEqual(exits, [], "nine minutes is inside the ten-minute window");
    c.advance(MIN);
    assert.equal(await heal.tick(), "exit");
    assert.deepEqual(exits, [STORE_SELF_RESTART_EXIT_CODE]);
    assert.notEqual(STORE_SELF_RESTART_EXIT_CODE, 0);
    assert.notEqual(STORE_SELF_RESTART_EXIT_CODE, 1, "distinct from a signal exit (0) and a failed start (1)");
    assert.ok(lines.some((l) => l.includes("relay.document_store_self_restart\"") && l.includes("\"level\":\"error\"")), "one clear error line");
    assert.deepEqual(await state.read(), { lastExitAt: c.now(), count: 1 });
    // Having asked to exit, it asks for nothing more.
    c.advance(5 * MIN);
    assert.equal(await heal.tick(), "done");
    assert.deepEqual(exits, [STORE_SELF_RESTART_EXIT_CODE]);
  });

  test("a NAS that stays down for six hours restarts the relay a handful of times, never faster than the back-off", async () => {
    const c = clock();
    const statePath = config().statePath;
    const exitsAt: number[] = [];
    const t0 = c.now();
    const end = t0 + 6 * 60 * MIN;
    // Each loop turn is one process lifetime: a fresh watchdog (fresh memory) over the SAME state file.
    while (c.now() < end) {
      let exited = false;
      const heal = createStoreSelfHeal({
        config: config(), check: async () => noMarker, activity: quiet,
        state: fileSelfHealState(statePath), exit: () => { exited = true; exitsAt.push(c.now()); }, log: () => {}, now: c.now,
      });
      while (!exited && c.now() < end) {
        c.advance(MIN);
        await heal.tick();
      }
      if (exited) c.advance(5_000); // Docker's restart
    }
    const gaps = exitsAt.slice(1).map((t, i) => t - exitsAt[i]!);
    assert.ok(exitsAt.length >= 3 && exitsAt.length <= 4, `restarts in six hours: ${exitsAt.length}`);
    assert.ok(gaps[0]! >= 60 * MIN, "the first gap is at least the back-off");
    for (let i = 1; i < gaps.length; i++) assert.ok(gaps[i]! >= gaps[i - 1]!, "gaps never shrink");
    assert.ok(gaps[1]! >= 120 * MIN, "and they double while the share stays away");
    assert.ok(exitsAt[0]! - t0 <= 11 * MIN, "the first restart comes at the end of the window");
  });

  test("a restart that fixed it clears the record, so a later episode starts from the short back-off", async () => {
    const statePath = config().statePath;
    const state = fileSelfHealState(statePath);
    await state.write({ lastExitAt: 1, count: 3 });
    const lines: string[] = [];
    // The next process finds the store at start.
    const handle = await startStoreSelfHeal({ readiness: ready, activity: new RelayActivity(), exit: () => assert.fail("must not exit"), log: (l) => lines.push(l), env: { DOCUMENT_STORE_REQUIRED: "1", RELAY_STORE_SELF_HEAL_STATE: statePath } });
    assert.equal(handle, null);
    assert.equal(await state.read(), null);
    assert.deepEqual(lines, [], "and says nothing: no behaviour change");
  });

  test("a chat in progress defers the exit until the relay is quiet, and the exit then happens once", async () => {
    const c = clock();
    const activity = new RelayActivity(c.now);
    let end: (() => void) | undefined;
    const exits: number[] = [];
    const heal = createStoreSelfHeal({ config: config(), check: async () => noMarker, activity, state: fileSelfHealState(config().statePath), exit: (code) => exits.push(code), log: () => {}, now: c.now });
    c.advance(11 * MIN);
    end = activity.begin(); // a turn is open
    assert.equal(await heal.tick(), "busy");
    c.advance(20 * MIN);
    assert.equal(await heal.tick(), "busy", "however long the window has passed");
    end();
    assert.equal(await heal.tick(), "busy", "nothing is open, but a turn ended a moment ago");
    activity.addProbe(() => true);
    c.advance(2 * MIN);
    assert.equal(await heal.tick(), "busy", "a lane that reports work counts");
    assert.deepEqual(exits, []);
    const quietNow = new RelayActivity(c.now);
    const heal2 = createStoreSelfHeal({ config: config(), check: async () => noMarker, activity: quietNow, state: fileSelfHealState(config().statePath), exit: (code) => exits.push(code), log: () => {}, now: c.now });
    c.advance(11 * MIN);
    assert.equal(await heal2.tick(), "exit");
    assert.deepEqual(exits, [STORE_SELF_RESTART_EXIT_CODE]);
  });

  test("only reasons a re-bind can fix lead to an exit", async () => {
    for (const reason of ["NOT_WRITABLE", "NOT_A_MOUNT", "NOT_A_DIRECTORY"] as const) {
      const c = clock();
      const exits: number[] = [];
      const heal = createStoreSelfHeal({
        config: config(), check: async () => ({ ok: false, reason, detail: "d" }), activity: quiet,
        state: fileSelfHealState(config().statePath), exit: (code) => exits.push(code), log: () => {}, now: c.now,
      });
      c.advance(60 * MIN);
      assert.equal(await heal.tick(), "not_restartable");
      assert.deepEqual(exits, [], reason);
    }
    // And MISSING (the folder under an unmounted share) does.
    const c = clock();
    const exits: number[] = [];
    const heal = createStoreSelfHeal({ config: config(), check: async () => ({ ok: false, reason: "MISSING", detail: "d" }), activity: quiet, state: fileSelfHealState(config().statePath), exit: (code) => exits.push(code), log: () => {}, now: c.now });
    c.advance(11 * MIN);
    assert.equal(await heal.tick(), "exit");
  });

  test("a check that hangs is not a failure: no exit, and probes never overlap", async () => {
    const c = clock();
    let started = 0;
    const exits: number[] = [];
    const heal = createStoreSelfHeal({
      config: config({ probeTimeoutMs: 5 }), check: () => { started += 1; return new Promise<DocumentStoreReadiness>(() => {}); },
      activity: quiet, state: fileSelfHealState(config().statePath), exit: (code) => exits.push(code), log: () => {}, now: c.now,
    });
    c.advance(60 * MIN);
    assert.equal(await heal.tick(), "hung");
    assert.equal(await heal.tick(), "hung");
    assert.equal(started, 1, "the second tick did not start a second check beside the stuck one");
    assert.deepEqual(exits, []);
  });

  test("fail closed: an unreadable or unwritable back-off record means no exit, said at error level", async () => {
    const c = clock();
    const bad = dir; // a directory where the record should be: reading it fails with something other than "not there"
    const lines: string[] = [];
    const exits: number[] = [];
    const heal = createStoreSelfHeal({ config: config({ statePath: bad }), check: async () => noMarker, activity: quiet, state: fileSelfHealState(bad), exit: (code) => exits.push(code), log: (l) => lines.push(l), now: c.now });
    c.advance(11 * MIN);
    assert.equal(await heal.tick(), "state_error");
    assert.equal(await heal.tick(), "state_error");
    assert.deepEqual(exits, []);
    assert.equal(lines.filter((l) => l.includes("relay.document_store_self_restart_blocked")).length, 1, "once, not once a minute");
    assert.match(lines[0]!, /"level":"error"/);

    const unwritable: SelfHealStateStore = { read: async () => null, write: async () => { throw Object.assign(new Error("ro"), { code: "EROFS" }); }, clear: async () => {} };
    const heal2 = createStoreSelfHeal({ config: config(), check: async () => noMarker, activity: quiet, state: unwritable, exit: (code) => exits.push(code), log: () => {}, now: c.now });
    c.advance(11 * MIN);
    assert.equal(await heal2.tick(), "state_error");
    assert.deepEqual(exits, []);
  });
});

describe("the back-off record (#753 review)", () => {
  test("an unparseable record counts as a recent exit, by the file's own time, instead of blocking for ever", async () => {
    const statePath = path.join(dir, "torn.json");
    await writeFile(statePath, '{"lastExitAt": 12'); // a write that was cut short
    const c = clock(Date.now());
    const exits: number[] = [];
    const heal = createStoreSelfHeal({ config: config({ statePath }), check: async () => noMarker, activity: quiet, state: fileSelfHealState(statePath), exit: (code) => exits.push(code), log: () => {}, now: c.now });
    c.advance(11 * MIN);
    assert.equal(await heal.tick(), "backoff", "written a moment ago: the back-off holds");
    // Hours later the same file no longer blocks, and the exit rewrites it whole.
    const old = new Date(Date.now() - 3 * 60 * MIN);
    await utimes(statePath, old, old);
    assert.equal(await heal.tick(), "exit");
    assert.deepEqual(exits, [STORE_SELF_RESTART_EXIT_CODE]);
    assert.equal((JSON.parse(await readFile(statePath, "utf8")) as { count: number }).count, 2);
  });

  test("it is written whole: no temporary file is left beside it", async () => {
    const statePath = path.join(dir, "whole.json");
    await fileSelfHealState(statePath).write({ lastExitAt: 5, count: 1 });
    await fileSelfHealState(statePath).write({ lastExitAt: 6, count: 2 });
    assert.deepEqual((await readdir(dir)).filter((n) => n.startsWith("whole")), ["whole.json"]);
  });
});

describe("work that begins while the restart is being prepared (#753 review)", () => {
  test("is not killed: the exit is looked at again right before it, and the record is put back", async () => {
    const c = clock();
    const activity = new RelayActivity(c.now);
    const file = fileSelfHealState(config().statePath);
    await file.write({ lastExitAt: c.now() - 500 * MIN, count: 1 });
    // A turn arrives while the record is being written.
    const racing: SelfHealStateStore = { ...file, write: async (st) => { await file.write(st); activity.hold("chat", 10 * MIN); } };
    const exits: number[] = [];
    const heal = createStoreSelfHeal({ config: config(), check: async () => noMarker, activity, state: racing, exit: (code) => exits.push(code), log: () => {}, now: c.now });
    c.advance(11 * MIN);
    assert.equal(await heal.tick(), "busy");
    assert.deepEqual(exits, [], "no exit with a turn open");
    assert.equal((await file.read())?.count, 1, "the attempt did not count against the back-off");
  });
});

describe("arming (#753)", () => {
  const env = (extra: Record<string, string> = {}) => ({ DOCUMENT_STORE_REQUIRED: "1", RELAY_STORE_SELF_HEAL_STATE: path.join(dir, "s.json"), ...extra }) as NodeJS.ProcessEnv;

  test("a store that is ready at start gets no timer and no log line (no behaviour change)", async () => {
    const lines: string[] = [];
    const handle = await startStoreSelfHeal({ readiness: ready, activity: new RelayActivity(), exit: () => {}, log: (l) => lines.push(l), env: env() });
    assert.equal(handle, null);
    assert.deepEqual(lines, []);
  });

  test("not armed where no store is required, none is configured, or it is switched off", async () => {
    const lines: string[] = [];
    const call = (readiness: DocumentStoreReadiness, e: NodeJS.ProcessEnv) =>
      startStoreSelfHeal({ readiness, activity: new RelayActivity(), exit: () => {}, log: (l) => lines.push(l), env: e });
    assert.equal(await call(noMarker, { RELAY_STORE_SELF_HEAL_STATE: path.join(dir, "s.json") } as NodeJS.ProcessEnv), null, "a Mac relay has no supervisor to restart it");
    assert.equal(await call({ ok: false, reason: "NOT_CONFIGURED", detail: "x" }, env()), null);
    for (const reason of ["NOT_WRITABLE", "NOT_A_MOUNT", "NOT_A_DIRECTORY"] as const) {
      assert.equal(await call({ ok: false, reason, detail: "x" }, env()), null, `${reason}: a restart cannot cure it, so nothing is watched`);
    }
    assert.deepEqual(lines, []);
    assert.equal(await call(noMarker, env({ RELAY_STORE_SELF_RESTART_AFTER_MINUTES: "0" })), null);
    assert.ok(lines.some((l) => l.includes("relay.document_store_self_heal_off")), "switched off says so");
  });

  test("armed on a failed start check: says its settings, and stop() ends the timer", async () => {
    const lines: string[] = [];
    const handle = await startStoreSelfHeal({ readiness: noMarker, activity: new RelayActivity(), exit: () => {}, log: (l) => lines.push(l), env: env({ RELAY_STORE_SELF_RESTART_AFTER_MINUTES: "7" }), check: async () => noMarker });
    assert.ok(handle);
    handle.stop();
    const armed = lines.find((l) => l.includes("relay.document_store_self_heal_armed"));
    assert.ok(armed && armed.includes("\"restart_if_not_ready_for_minutes\":7") && armed.includes(`"exit_code":${STORE_SELF_RESTART_EXIT_CODE}`));
  });

  test("settings: defaults, and an unparseable value says so and falls back instead of being ignored", () => {
    const d = selfHealConfig({} as NodeJS.ProcessEnv);
    assert.equal(d.config?.afterMs, 10 * MIN);
    assert.equal(d.config?.backoffMs, 60 * MIN);
    assert.equal(d.config?.intervalMs, MIN, "at the defaults it looks once a minute");
    assert.equal(d.config?.quietMs, MIN);
    const short = selfHealConfig({ RELAY_STORE_SELF_RESTART_AFTER_MINUTES: "0.02" } as NodeJS.ProcessEnv).config!;
    assert.ok(short.intervalMs < MIN && short.quietMs < MIN, "a short window shortens both with it");
    const bad = selfHealConfig({ RELAY_STORE_SELF_RESTART_AFTER_MINUTES: "soon" } as NodeJS.ProcessEnv);
    assert.equal(bad.config?.afterMs, 10 * MIN);
    assert.equal(bad.problems.length, 1);
    assert.equal(selfHealConfig({ RELAY_STORE_SELF_RESTART_AFTER_MINUTES: "0" } as NodeJS.ProcessEnv).config, null);
    assert.equal(selfHealConfig({ RELAY_STORE_SELF_RESTART_BACKOFF_MINUTES: "0" } as NodeJS.ProcessEnv).config?.backoffMs, MIN, "a zero back-off is floored: no back-off is a loop");
  });
});

describe("RelayActivity", () => {
  test("open work, a probe, and a recent event each stop it being idle", () => {
    const c = clock();
    const a = new RelayActivity(c.now);
    assert.equal(a.idle(MIN), false, "just started is not quiet yet");
    c.advance(MIN);
    assert.equal(a.idle(MIN), true);
    const end = a.begin();
    assert.equal(a.idle(MIN), false);
    end();
    end(); // idempotent
    assert.equal(a.busy(), false);
    a.note();
    assert.equal(a.idle(MIN), false);
    c.advance(MIN);
    a.addProbe(() => { throw new Error("x"); });
    assert.equal(a.idle(MIN), false, "a probe that throws is busy: unknown is not idle");
  });

  test("a turn handed to a companion stays open until its reply, however long it thinks, and lapses after its ttl", () => {
    const c = clock();
    const a = new RelayActivity(c.now);
    c.advance(MIN);
    a.hold("chat-1", 10 * MIN);
    c.advance(5 * MIN);
    assert.equal(a.idle(MIN), false, "five minutes of silence from the companion is not quiet");
    a.release("chat-1");
    assert.equal(a.busy(), false);
    a.hold("chat-2", 10 * MIN);
    c.advance(10 * MIN + 1);
    assert.equal(a.busy(), false, "a reply that never comes stops counting");
    assert.equal(a.idle(MIN), true);
  });
});

describe("the real store factory is unchanged", () => {
  test("documentStoreFromEnv still returns a store when configured and undefined when not", () => {
    assert.equal(documentStoreFromEnv({} as NodeJS.ProcessEnv), undefined);
    assert.ok(documentStoreFromEnv({ DOCUMENT_STORE_DIR: dir } as NodeJS.ProcessEnv));
  });
});

// Keep the import honest: the state file is JSON the operator can read.
test("the state record is plain JSON", async () => {
  const p = path.join(dir, "plain.json");
  await fileSelfHealState(p).write({ lastExitAt: 5, count: 2 });
  assert.deepEqual(JSON.parse(await readFile(p, "utf8")), { lastExitAt: 5, count: 2 });
});
