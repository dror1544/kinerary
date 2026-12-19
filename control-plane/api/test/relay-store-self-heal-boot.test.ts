/**
 * #753 at the REAL relay entrypoint: `src/relay/server.ts` is the file the relay container runs, and the unit tests inject `exit`.
 * Here the process is started with a required document store that is an empty directory (what Docker binds when the share is
 * not mounted yet) and a window of about a second, and its exit status is read.
 *
 *   - first lifetime: exits 75, after writing the back-off record;
 *   - second lifetime over the SAME record, the store still missing: stays up (the back-off holds across the real exit);
 *   - a store that is ready at start: stays up, arms nothing.
 *
 * Conformance mode (`RELAY_GATEWAY_SECRET` alone): no database, no bot token, so nothing here needs a database or leaves the machine.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { DOCUMENT_STORE_MARKER } from "../src/document-store.js";

const apiDirectory = fileURLToPath(new URL("../", import.meta.url));
const relayEntrypoint = fileURLToPath(new URL("../src/relay/server.ts", import.meta.url));

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.on("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      if (address === null || typeof address === "string") { probe.close(() => reject(new Error("no port"))); return; }
      probe.close(() => resolve(address.port));
    });
  });
}

interface Booted {
  stderr(): string;
  exited(): number | null;
  stop(): Promise<void>;
}

async function boot(env: Record<string, string>): Promise<Booted> {
  const child: ChildProcess = spawn(process.execPath, ["--import", "tsx", relayEntrypoint], {
    cwd: apiDirectory,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: process.env.HOME ?? "/tmp",
      RELAY_GATEWAY_SECRET: "boot-gateway-secret",
      RELAY_PORT: String(await freePort()),
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr?.on("data", (chunk) => { stderr += String(chunk); });
  child.stdout?.on("data", () => {});
  let exitCode: number | null = null;
  child.on("exit", (code) => { exitCode = code ?? 0; });
  return {
    stderr: () => stderr,
    exited: () => exitCode,
    async stop() {
      if (exitCode === null) {
        child.kill("SIGTERM");
        await new Promise((resolve) => (exitCode !== null ? resolve(null) : child.once("exit", resolve)));
      }
    },
  };
}

async function until(check: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe("the relay entrypoint restarts itself once for a store that never mounted (#753)", () => {
  let work: string;
  before(async () => { work = await mkdtemp(path.join(tmpdir(), "relay-self-heal-boot-")); });
  after(async () => { await rm(work, { recursive: true, force: true }); });

  test("exits 75 after the window; the next lifetime, with the record still there, does not exit again", async () => {
    const store = path.join(work, "empty-store");
    await mkdir(store);
    const statePath = path.join(work, "state.json");
    const env = {
      DOCUMENT_STORE_DIR: store,
      DOCUMENT_STORE_REQUIRED: "1",
      RELAY_STORE_SELF_RESTART_AFTER_MINUTES: "0.02", // 1.2 seconds
      RELAY_STORE_SELF_RESTART_BACKOFF_MINUTES: "60",
      RELAY_STORE_SELF_HEAL_STATE: statePath,
    };

    const first = await boot(env);
    try {
      await until(() => first.exited() !== null, 20_000, "the first relay to exit");
      assert.equal(first.exited(), 75, first.stderr());
      assert.match(first.stderr(), /relay\.document_store_self_heal_armed/);
      assert.match(first.stderr(), /"event":"relay\.document_store_self_restart"/);
      const record = JSON.parse(await readFile(statePath, "utf8")) as { count: number };
      assert.equal(record.count, 1);
    } finally {
      await first.stop();
    }

    // What Docker's restart policy does: the same command, the same record, the store still missing.
    const second = await boot(env);
    try {
      await until(() => /relay\.document_store_self_restart_deferred/.test(second.stderr()), 20_000, "the second relay to defer");
      assert.equal(second.exited(), null, "still running: the back-off held across the real exit");
      assert.match(second.stderr(), /still not there/);
    } finally {
      await second.stop();
    }
    assert.equal(second.exited(), 0, "a signal still ends it with 0");
  });

  test("a store that is ready at start arms nothing and the relay stays up", async () => {
    // On Linux the store check refuses a directory on the root filesystem (NOT_A_MOUNT: a CI runner's /tmp is one), so a store that must
    // read as READY lives on /dev/shm, a real mount; elsewhere (macOS has no /proc/self/mountinfo) the temp directory does.
    const readyRoot = existsSync("/dev/shm") ? await mkdtemp("/dev/shm/relay-self-heal-ready-") : work;
    const store = path.join(readyRoot, "ready-store");
    await mkdir(store);
    await writeFile(path.join(store, DOCUMENT_STORE_MARKER), "");
    const relay = await boot({
      DOCUMENT_STORE_DIR: store,
      DOCUMENT_STORE_REQUIRED: "1",
      RELAY_STORE_SELF_RESTART_AFTER_MINUTES: "0.02",
      RELAY_STORE_SELF_HEAL_STATE: path.join(work, "ready-state.json"),
    });
    try {
      await until(() => /relay\.ready/.test(relay.stderr()), 20_000, "relay.ready");
      await new Promise((r) => setTimeout(r, 2_500)); // past the window it would have used
      assert.equal(relay.exited(), null);
      assert.doesNotMatch(relay.stderr(), /self_heal_armed|self_restart/);
      assert.match(relay.stderr(), /relay\.document_store_ready/);
    } finally {
      await relay.stop();
      if (readyRoot !== work) await rm(readyRoot, { recursive: true, force: true });
    }
  });
});
