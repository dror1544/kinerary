/**
 * Owner dashboard S4 at the REAL relay entrypoint (`src/relay/server.ts`, the file the relay container runs): the heartbeat the health panel
 * reads exists only because the relay writes it, so a test that builds the beat itself would prove nothing about the deployment.
 *
 *   - OWNER_LIVE_ENABLED=1: the relay says `owner_live.enabled`, and a `relay` row and a `whatsapp_bridge` row (the bridge stand-in answers
 *     healthy) appear in control_plane.relay_health, the bridge's as the closed word `connected`;
 *   - the same with ASSISTANT_EVENTS_ENABLED unset: it also says `owner_live.no_events`, because the view's messages are those events and
 *     nothing else would tell an owner why the view is empty;
 *   - unset: it says `owner_live.disabled` and writes no row at all.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { startFakeWhatsApp, type FakeWhatsApp } from "../tools/fake-whatsapp.js";
import { testDatabaseUrl } from "./support/test-database.js";
import { freshDatabase } from "./support/whatsapp-fixture.js";

const databaseUrl = testDatabaseUrl();
const apiDirectory = fileURLToPath(new URL("../", import.meta.url));
const relayEntrypoint = fileURLToPath(new URL("../src/relay/server.ts", import.meta.url));
const examplePath = fileURLToPath(new URL("../../config/architecture.example.json", import.meta.url));
const BRIDGE_SECRET = `boot-bridge-${randomBytes(16).toString("hex")}`;
const SENDER_KEY = `boot-sender-${randomBytes(16).toString("hex")}`;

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

async function boot(fake: FakeWhatsApp, extraEnv: Record<string, string>): Promise<{ stderr: () => string; exited: () => number | null; stop: () => Promise<void> }> {
  const base = JSON.parse(await readFile(examplePath, "utf8")) as Record<string, unknown>;
  delete base.signup;
  delete base.web;
  const profile = {
    ...base,
    relay: {
      bind_host: "127.0.0.1", port: await freePort(), gateway_secret_refs: ["env://BOOT_GATEWAY_SECRET"], telegram_bot_token_secret_ref: "env://BOOT_TELEGRAM_TOKEN",
      whatsapp: { bridge_url: fake.url, bridge_secret_ref: "env://BOOT_BRIDGE_SECRET", sender_id_secret_ref: "env://BOOT_SENDER_KEY", number: "15550100123" },
    },
  };
  const directory = await mkdtemp(join(tmpdir(), "kinerary-owner-live-boot-"));
  const profilePath = join(directory, "architecture.json");
  await writeFile(profilePath, JSON.stringify(profile), "utf8");
  const child: ChildProcess = spawn(process.execPath, ["--import", "tsx", relayEntrypoint], {
    cwd: apiDirectory,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/tmp",
      CONTROL_PLANE_ARCHITECTURE_PROFILE: profilePath, CONTROL_PLANE_DATABASE_URL: databaseUrl!,
      BOOT_GATEWAY_SECRET: "boot-gateway-secret-boot-gateway", BOOT_TELEGRAM_TOKEN: "123456:boot-test-token",
      BOOT_BRIDGE_SECRET: BRIDGE_SECRET, BOOT_SENDER_KEY: SENDER_KEY,
      // A closed loopback port: nothing leaves this machine.
      TELEGRAM_API_ROOT: `http://127.0.0.1:${await freePort()}`, RELAY_GATEWAY_WAIT_SECONDS: "0",
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr?.on("data", (chunk) => { stderr += String(chunk); });
  child.stdout?.on("data", () => {});
  let exitCode: number | null = null;
  child.on("exit", (code) => { exitCode = code ?? 0; });
  return {
    stderr: () => stderr, exited: () => exitCode,
    async stop() {
      if (exitCode === null) { child.kill("SIGTERM"); await new Promise((resolve) => (exitCode !== null ? resolve(null) : child.once("exit", resolve))); }
      await rm(directory, { recursive: true, force: true });
    },
  };
}

async function until(check: () => boolean | Promise<boolean>, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe("the real relay entrypoint and the live view's heartbeat", { skip: !databaseUrl }, () => {
  let pool: pg.Pool;
  let fake: FakeWhatsApp;
  before(async () => {
    pool = await freshDatabase();
    fake = await startFakeWhatsApp({ secret: BRIDGE_SECRET });
  });
  after(async () => { await fake?.close(); await pool?.end(); });

  const health = async () => (await pool.query<{ component: string; state: string }>("SELECT component, state FROM control_plane.relay_health ORDER BY component DESC")).rows;

  test("OWNER_LIVE_ENABLED=1 with assistant events on: the relay and the bridge report themselves, in closed words", async () => {
    await pool.query("DELETE FROM control_plane.relay_health");
    const relay = await boot(fake, { OWNER_LIVE_ENABLED: "1", ASSISTANT_EVENTS_ENABLED: "1" });
    try {
      await until(async () => (await health()).length === 2 || relay.exited() !== null, 40_000, "both heartbeat rows");
      assert.equal(relay.exited(), null, relay.stderr());
      assert.deepEqual(await health(), [{ component: "whatsapp_bridge", state: "connected" }, { component: "relay", state: "up" }]);
      assert.match(relay.stderr(), /"event":"owner_live.enabled"/);
      assert.doesNotMatch(relay.stderr(), /"event":"owner_live.no_events"/);
    } finally { await relay.stop(); }
  });

  const storeRow = async () => (await pool.query<{ s: string | null; r: string | null; at: Date | null }>(
    "SELECT document_store_state AS s, document_store_reason AS r, document_store_checked_at AS at FROM control_plane.relay_health WHERE component = 'relay'")).rows[0];

  test("F7: the relay records its document store's check at start, in codes, on its own heartbeat row (unset store, then a directory that is not the volume)", async () => {
    await pool.query("DELETE FROM control_plane.relay_health");
    const unset = await boot(fake, { OWNER_LIVE_ENABLED: "1" });
    try {
      await until(async () => (await storeRow())?.s != null || unset.exited() !== null, 40_000, "the store state");
      assert.equal(unset.exited(), null, unset.stderr());
      const row = (await storeRow())!;
      assert.deepEqual([row.s, row.r], ["not_ready", "NOT_CONFIGURED"]);
      assert.ok(row.at instanceof Date);
    } finally { await unset.stop(); }

    await pool.query("DELETE FROM control_plane.relay_health");
    const directory = await mkdtemp(join(tmpdir(), "kinerary-store-boot-"));
    const empty = await boot(fake, { OWNER_LIVE_ENABLED: "1", DOCUMENT_STORE_DIR: directory });
    try {
      await until(async () => (await storeRow())?.s != null || empty.exited() !== null, 40_000, "the store state");
      assert.equal(empty.exited(), null, empty.stderr());
      const row = (await storeRow())!;
      assert.deepEqual([row.s, row.r], ["not_ready", "NO_MARKER"], "a directory without the volume's marker");
      assert.equal(JSON.stringify(row).includes(directory), false, "the path is never recorded");
    } finally { await empty.stop(); await rm(directory, { recursive: true, force: true }); }
  });

  test("OWNER_LIVE_ENABLED=1 with assistant events off: it says the view will be empty, and why", async () => {
    await pool.query("DELETE FROM control_plane.relay_health");
    const relay = await boot(fake, { OWNER_LIVE_ENABLED: "1" });
    try {
      await until(() => relay.stderr().includes('"event":"owner_live.no_events"') || relay.exited() !== null, 40_000, "the warning");
      assert.equal(relay.exited(), null, relay.stderr());
      assert.match(relay.stderr(), /"event":"owner_live.enabled"/);
      assert.match(relay.stderr(), /ASSISTANT_EVENTS_ENABLED/);
    } finally { await relay.stop(); }
  });

  test("unset: it says the view is off and writes nothing", async () => {
    await pool.query("DELETE FROM control_plane.relay_health");
    const relay = await boot(fake, {});
    try {
      await until(() => relay.stderr().includes('"event":"relay.ready"') || relay.exited() !== null, 40_000, "relay.ready");
      assert.equal(relay.exited(), null, relay.stderr());
      await new Promise((r) => setTimeout(r, 2_000));
      assert.match(relay.stderr(), /"event":"owner_live.disabled"/);
      assert.deepEqual(await health(), [], "no heartbeat row: the health panel will say the relay has not reported");
    } finally { await relay.stop(); }
  });
});
