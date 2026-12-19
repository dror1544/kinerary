/**
 * The Telegram identity link at the REAL relay entrypoint (`src/relay/server.ts`, the file the relay container runs): the link is built
 * only when the relay can reach the trip sites (a `web` block with a resolvable exchange key). A relay without one never constructs it,
 * never sees a group message through it, and logs nothing about a trip's switch, so the start says so in ONE line:
 *
 *   - no `web` block: `relay.identity_link.built` built=false, reason `no_trip_site`, at warn;
 *   - a `web` block whose exchange key resolves: built=true, at info.
 *
 * Telegram is a loopback stand-in; the "runtime gateway" is a closed loopback port, so nothing leaves this machine.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, type Server } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { testDatabaseUrl } from "./support/test-database.js";
import { freshDatabase } from "./support/whatsapp-fixture.js";

const databaseUrl = testDatabaseUrl();
const SKIP = !databaseUrl;
const apiDirectory = fileURLToPath(new URL("../", import.meta.url));
const relayEntrypoint = fileURLToPath(new URL("../src/relay/server.ts", import.meta.url));
const examplePath = fileURLToPath(new URL("../../config/architecture.example.json", import.meta.url));
const EXCHANGE_KEY = `boot-exchange-${randomBytes(16).toString("hex")}`;
const GATEWAY_SECRET = "boot-gateway-secret-boot-gateway";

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

async function profileWith(withWeb: boolean): Promise<Record<string, unknown>> {
  const base = JSON.parse(await readFile(examplePath, "utf8")) as Record<string, unknown>;
  delete base.signup;
  return {
    ...base,
    ...(withWeb ? {
      web: {
        public_origin: "http://portal.boot.test", runtime_origin: `http://127.0.0.1:${await freePort()}`,
        runtime_exchange_key_secret_ref: "env://BOOT_EXCHANGE_KEY", runtime_upstream_host_suffixes: ["boot.test"], telegram_bot_username: "boot_test_bot",
      },
    } : {}),
    relay: {
      bind_host: "127.0.0.1", port: await freePort(), gateway_secret_refs: ["env://BOOT_GATEWAY_SECRET"],
      telegram_bot_token_secret_ref: "env://BOOT_TELEGRAM_TOKEN",
    },
  };
}

async function startTelegramApi(): Promise<{ root: string; close(): Promise<void> }> {
  const server: Server = createHttpServer((req, res) => {
    const method = (req.url ?? "").split("?")[0]!.split("/").at(-1) ?? "";
    const result = method === "getMe" ? { id: 4242, is_bot: true, first_name: "Boot", username: "boot_test_bot" } : method === "getUpdates" ? [] : true;
    const reply = () => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true, result })); };
    if (method === "getUpdates") setTimeout(reply, 200); else reply();
  });
  const port = await new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));
  return { root: `http://127.0.0.1:${port}`, close: () => new Promise<void>((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }) };
}

interface Booted { stderr: () => string; exited: () => number | null; stop: () => Promise<void> }

async function boot(profile: Record<string, unknown>, telegramRoot: string): Promise<Booted> {
  const directory = await mkdtemp(join(tmpdir(), "kinerary-identity-boot-"));
  const profilePath = join(directory, "architecture.json");
  await writeFile(profilePath, JSON.stringify(profile), "utf8");
  const child: ChildProcess = spawn(process.execPath, ["--import", "tsx", relayEntrypoint], {
    cwd: apiDirectory,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: process.env.HOME ?? "/tmp",
      CONTROL_PLANE_ARCHITECTURE_PROFILE: profilePath,
      CONTROL_PLANE_DATABASE_URL: databaseUrl!,
      BOOT_GATEWAY_SECRET: GATEWAY_SECRET,
      BOOT_TELEGRAM_TOKEN: "123456:boot-test-token",
      BOOT_EXCHANGE_KEY: EXCHANGE_KEY,
      TELEGRAM_API_ROOT: telegramRoot,
      RELAY_GATEWAY_WAIT_SECONDS: "0",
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
      await rm(directory, { recursive: true, force: true });
    },
  };
}

async function until(check: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

const builtLines = (stderr: string) => stderr.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.event === "relay.identity_link.built");

describe("the relay says at start whether the Telegram identity link is built", { skip: SKIP }, () => {
  let pool: pg.Pool;
  let telegram: { root: string; close(): Promise<void> };
  before(async () => { pool = await freshDatabase(); telegram = await startTelegramApi(); });
  after(async () => { await telegram?.close(); await pool?.end(); });

  test("no web block: one warn line, built=false, reason no_trip_site", async () => {
    const relay = await boot(await profileWith(false), telegram.root);
    try {
      await until(() => relay.stderr().includes('"event":"relay.ready"') || relay.exited() !== null, 30_000, "relay.ready");
      assert.equal(relay.exited(), null, relay.stderr());
      const lines = builtLines(relay.stderr());
      console.log(`EVIDENCE no web block: ${JSON.stringify(lines)}`);
      assert.equal(lines.length, 1, "exactly one line");
      assert.equal(lines[0]!.level, "warn");
      assert.equal(lines[0]!.built, false);
      assert.equal(lines[0]!.reason, "no_trip_site");
      assert.ok(!relay.stderr().includes(EXCHANGE_KEY));
    } finally { await relay.stop(); }
  });

  test("a web block with a resolvable exchange key: one info line, built=true", async () => {
    const relay = await boot(await profileWith(true), telegram.root);
    try {
      await until(() => relay.stderr().includes('"event":"relay.ready"') || relay.exited() !== null, 30_000, "relay.ready");
      assert.equal(relay.exited(), null, relay.stderr());
      const lines = builtLines(relay.stderr());
      console.log(`EVIDENCE web block: ${JSON.stringify(lines)}`);
      assert.equal(lines.length, 1, "exactly one line");
      assert.equal(lines[0]!.level, "info");
      assert.equal(lines[0]!.built, true);
      assert.ok(!relay.stderr().includes(EXCHANGE_KEY), "the key is never logged");
    } finally { await relay.stop(); }
  });
});
