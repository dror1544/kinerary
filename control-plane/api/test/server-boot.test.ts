import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { applyMigrations } from "../src/migrations.js";
import { testDatabaseUrl, testPool } from "./support/test-database.js";

/**
 * Boots the real server entrypoint — `src/server.ts`, the file the container
 * actually runs — rather than calling buildApp() with test-constructed
 * dependencies.
 *
 * Sprint 1 shipped a fully tested signup flow that returned 503 from every
 * route in a real deployment, because server.ts never assembled the signup
 * dependency block. Every test passed, because every test built the app
 * itself. This file exists so that failure mode is caught by the suite
 * instead of by someone deploying it.
 */

const apiDirectory = fileURLToPath(new URL("../", import.meta.url));
const serverEntrypoint = fileURLToPath(new URL("../src/server.ts", import.meta.url));

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.on("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      if (address === null || typeof address === "string") {
        probe.close(() => reject(new Error("could not determine a free port")));
        return;
      }
      const { port } = address;
      probe.close(() => resolve(port));
    });
  });
}

function baseProfile(port: number, workerPort: number): Record<string, unknown> {
  return {
    version: 1,
    environment: "test",
    public_api: { bind_host: "127.0.0.1", port },
    worker: { queue: "postgres", health_bind_host: "127.0.0.1", health_port: workerPort },
    database: { connection_secret_ref: "env://CONTROL_PLANE_DATABASE_URL" },
    adapters: { compute: "fake", ingress: "fake", agent_runtime: "fake", messaging: "fake", secrets: "fake" },
    test_resources: { enabled: true, label_key: "kinerary.test_run_id", allowed_name_prefix: "kinerary-test-local" },
  };
}

const signupBlock = {
  telegram_bot_token_secret_ref: "env://CONTROL_PLANE_TELEGRAM_BOT_TOKEN",
  super_admin_subject_digest: `sha256:${"0".repeat(64)}`,
  action_secret_ref: "env://CONTROL_PLANE_ACTION_SECRET",
  action_ttl_seconds: 3600,
  signup_rate_limit_cooldown_seconds: 3600,
  webhook_secret_ref: "env://CONTROL_PLANE_TELEGRAM_WEBHOOK_SECRET",
};

interface BootedServer {
  port: number;
  stop: () => Promise<void>;
  /** Everything the server has written to stderr so far. */
  stderr: () => string;
}

/**
 * Waits for a process expected to die on its own.
 *
 * The bound matters: if a boot that should fail instead succeeds, the process
 * runs forever and an unbounded wait would hang the suite rather than fail it.
 * A hang reads as "still working" in CI, which is exactly how a regression
 * here would go unnoticed.
 */
async function exitCodeWithin(child: ChildProcess, timeoutMs: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`process was still running after ${timeoutMs}ms; it was expected to exit`));
    }, timeoutMs);
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve(code ?? 0);
    });
  });
}

async function bootServer(profile: Record<string, unknown>, port: number, extraEnv: Record<string, string> = {}): Promise<BootedServer> {
  const directory = await mkdtemp(join(tmpdir(), "kinerary-control-plane-boot-"));
  const profilePath = join(directory, "architecture.json");
  await writeFile(profilePath, JSON.stringify(profile), "utf8");

  const child: ChildProcess = spawn(process.execPath, ["--import", "tsx", serverEntrypoint], {
    cwd: apiDirectory,
    env: {
      ...process.env,
      CONTROL_PLANE_ARCHITECTURE_PROFILE: profilePath,
      // Satisfies the profile's env:// database reference. The pool is lazy,
      // so a syntactically valid URL is enough to boot; no route under test
      // touches the database.
      CONTROL_PLANE_DATABASE_URL: "postgresql://unused.invalid:5432/unused",
      CONTROL_PLANE_TELEGRAM_BOT_TOKEN: "12345678:AAFakeBootTestBotToken",
      CONTROL_PLANE_ACTION_SECRET: "boot-test-action-secret",
      KINERARY_TEST_RUNTIME_EXCHANGE_KEY: "boot-runtime-exchange-secret",
      CONTROL_PLANE_TELEGRAM_WEBHOOK_SECRET: "boot-test-webhook-secret",
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stderr = "";
  child.stderr?.on("data", (chunk) => { stderr += String(chunk); });
  let exited: number | null = null;
  child.on("exit", (code) => { exited = code ?? 0; });

  const stop = async () => {
    child.kill("SIGTERM");
    await rm(directory, { recursive: true, force: true });
  };

  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (exited !== null) {
      await stop();
      throw new Error(`server exited with code ${exited} before listening:\n${stderr}`);
    }
    try {
      const response = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(500) });
      if (response.ok) return { port, stop, stderr: () => stderr };
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  await stop();
  throw new Error(`server did not listen within 20s:\n${stderr}`);
}

test("the real server entrypoint mounts the signup routes when the profile configures them", async () => {
  const port = await freePort();
  const workerPort = await freePort();
  const server = await bootServer({ ...baseProfile(port, workerPort), signup: signupBlock }, port);
  try {
    // An empty body is a validation failure, not a configuration failure. The
    // distinction is the whole point: 400 proves the route is mounted with a
    // real signup dependency block, 503 would mean server.ts never wired one.
    const response = await fetch(`http://127.0.0.1:${port}/v1/signup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.notEqual(response.status, 503, "signup routes are not wired into the real server entrypoint");
    assert.equal(response.status, 400);

    // The callback route is reachable too, and refuses an unsigned caller
    // rather than reporting itself unconfigured.
    const callback = await fetch(`http://127.0.0.1:${port}/v1/signup/callback`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ callback_query: { from: { id: 1 }, data: "x" } }),
    });
    assert.equal(callback.status, 401);

    // Sprint 2: the interview routes are also mounted when the signup block is
    // configured. A missing enrollment token is 401, not 503.
    const interview = await fetch(`http://127.0.0.1:${port}/v1/interview`, { method: "POST" });
    assert.notEqual(interview.status, 503, "interview route is not wired into the real server entrypoint");
    assert.equal(interview.status, 401);

    // Sprint 3: the planner routes are also mounted when signup is configured.
    // A missing Telegram login header is 401, not 503.
    const releases = await fetch(`http://127.0.0.1:${port}/v1/releases`);
    assert.notEqual(releases.status, 503, "planner routes are not wired into the real server entrypoint");
    assert.equal(releases.status, 401);

    // Sprint 4: intake correction route is also mounted when signup is configured.
    const correction = await fetch(`http://127.0.0.1:${port}/v1/trips/trip_test/intake/correct`, { method: "POST" });
    assert.notEqual(correction.status, 503, "intake correction route is not wired into the real server entrypoint");
    assert.equal(correction.status, 401);
  } finally {
    await server.stop();
  }
});

test("the real server entrypoint still reports 503 when the profile omits signup", async () => {
  // Without this, the test above could pass for the wrong reason — a route
  // that never returns 503 would satisfy it whether or not wiring happened.
  const port = await freePort();
  const workerPort = await freePort();
  const server = await bootServer(baseProfile(port, workerPort), port);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/v1/signup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("content-type")?.includes("application/json"), true);
  } finally {
    await server.stop();
  }
});

test("the real server entrypoint resolves the database reference from the profile", async () => {
  // Previously server.ts read CONTROL_PLANE_DATABASE_URL_FILE directly and
  // ignored profile.database.connection_secret_ref, so an env:// or vault://
  // database reference validated and was then silently unused. Leaving the
  // reference unresolvable must now stop the boot.
  const port = await freePort();
  const workerPort = await freePort();
  const directory = await mkdtemp(join(tmpdir(), "kinerary-control-plane-boot-"));
  try {
    const profilePath = join(directory, "architecture.json");
    await writeFile(profilePath, JSON.stringify(baseProfile(port, workerPort)), "utf8");

    const child = spawn(process.execPath, ["--import", "tsx", serverEntrypoint], {
      cwd: apiDirectory,
      env: {
        ...process.env,
        CONTROL_PLANE_ARCHITECTURE_PROFILE: profilePath,
        // The profile's env:// reference has nothing behind it.
        CONTROL_PLANE_DATABASE_URL: "",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr?.on("data", (chunk) => { stderr += String(chunk); });

    const code = await exitCodeWithin(child, 20_000);
    assert.notEqual(code, 0, "an unresolvable database reference must fail the boot");
    assert.match(stderr, /env:\/\/CONTROL_PLANE_DATABASE_URL is unset or empty/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the real server entrypoint refuses to start when a signup secret cannot be resolved", async () => {
  const port = await freePort();
  const workerPort = await freePort();
  const directory = await mkdtemp(join(tmpdir(), "kinerary-control-plane-boot-"));
  try {
    const profilePath = join(directory, "architecture.json");
    await writeFile(profilePath, JSON.stringify({ ...baseProfile(port, workerPort), signup: signupBlock }), "utf8");

    const child = spawn(process.execPath, ["--import", "tsx", serverEntrypoint], {
      cwd: apiDirectory,
      env: {
        ...process.env,
        CONTROL_PLANE_ARCHITECTURE_PROFILE: profilePath,
        CONTROL_PLANE_DATABASE_URL: "postgresql://unused.invalid:5432/unused",
        // CONTROL_PLANE_TELEGRAM_BOT_TOKEN deliberately unset — a missing
        // secret must stop the boot rather than yield a half-configured
        // server that 503s at request time.
        CONTROL_PLANE_ACTION_SECRET: "boot-test-action-secret",
      KINERARY_TEST_RUNTIME_EXCHANGE_KEY: "boot-runtime-exchange-secret",
        CONTROL_PLANE_TELEGRAM_WEBHOOK_SECRET: "boot-test-webhook-secret",
        CONTROL_PLANE_TELEGRAM_BOT_TOKEN: "",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr?.on("data", (chunk) => { stderr += String(chunk); });

    const code = await exitCodeWithin(child, 20_000);
    assert.notEqual(code, 0, "a missing signup secret must fail the boot");
    assert.match(stderr, /CONTROL_PLANE_TELEGRAM_BOT_TOKEN is unset or empty/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

// Issue #649: the ops chat for operator notices is optional, but a profile that NAMES one it cannot read
// must stop the boot. Falling back would put build notices back in the owner's own chat, and nothing would say so.
test("the real server entrypoint refuses to start when the named operator-notices chat cannot be resolved", async () => {
  const port = await freePort();
  const workerPort = await freePort();
  const directory = await mkdtemp(join(tmpdir(), "kinerary-control-plane-boot-"));
  try {
    const profilePath = join(directory, "architecture.json");
    await writeFile(profilePath, JSON.stringify({
      ...baseProfile(port, workerPort),
      signup: { ...signupBlock, operator_notices_chat_id_secret_ref: "env://CONTROL_PLANE_OPERATOR_NOTICES_BOOT_TEST" },
    }), "utf8");
    const child = spawn(process.execPath, ["--import", "tsx", serverEntrypoint], {
      cwd: apiDirectory,
      env: {
        ...process.env,
        CONTROL_PLANE_ARCHITECTURE_PROFILE: profilePath,
        CONTROL_PLANE_DATABASE_URL: "postgresql://unused.invalid:5432/unused",
        CONTROL_PLANE_TELEGRAM_BOT_TOKEN: "12345678:AAFakeBootTestBotToken",
        CONTROL_PLANE_ACTION_SECRET: "boot-test-action-secret",
        KINERARY_TEST_RUNTIME_EXCHANGE_KEY: "boot-runtime-exchange-secret",
        CONTROL_PLANE_TELEGRAM_WEBHOOK_SECRET: "boot-test-webhook-secret",
        // The ref's variable is deliberately empty.
        CONTROL_PLANE_OPERATOR_NOTICES_BOOT_TEST: "",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr?.on("data", (chunk) => { stderr += String(chunk); });
    const code = await exitCodeWithin(child, 20_000);
    assert.notEqual(code, 0, "an unreadable operator-notices ref must fail the boot");
    assert.match(stderr, /CONTROL_PLANE_OPERATOR_NOTICES_BOOT_TEST is unset or empty/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

// Found in a boundary review before the Sprint 6 -> main merge (2026-10-06):
// every comment next to these five env vars asserts they are distinct keys
// for distinct trust tiers (admin, operator, interview-agent, chat-routing,
// assistant-events ingest) — nothing enforced it. An operator who copy-pastes
// the same value into two of them would silently let one credential pass as
// another.
test("the real server entrypoint refuses to start when two shared secret keys collide", async () => {
  const port = await freePort();
  const workerPort = await freePort();
  const directory = await mkdtemp(join(tmpdir(), "kinerary-control-plane-boot-"));
  try {
    const profilePath = join(directory, "architecture.json");
    await writeFile(profilePath, JSON.stringify(baseProfile(port, workerPort)), "utf8");

    const child = spawn(process.execPath, ["--import", "tsx", serverEntrypoint], {
      cwd: apiDirectory,
      env: {
        ...process.env,
        CONTROL_PLANE_ARCHITECTURE_PROFILE: profilePath,
        CONTROL_PLANE_DATABASE_URL: "postgresql://unused.invalid:5432/unused",
        CONTROL_PLANE_ADMIN_KEY: "shared-secret-by-mistake",
        ASSISTANT_EVENTS_INGEST_KEY: "shared-secret-by-mistake",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr?.on("data", (chunk) => { stderr += String(chunk); });

    const code = await exitCodeWithin(child, 20_000);
    assert.notEqual(code, 0, "two colliding shared-secret keys must fail the boot");
    assert.match(stderr, /ASSISTANT_EVENTS_INGEST_KEY must not equal CONTROL_PLANE_ADMIN_KEY/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the real server entrypoint boots when several shared secret keys are all genuinely distinct", async () => {
  const port = await freePort();
  const workerPort = await freePort();
  const directory = await mkdtemp(join(tmpdir(), "kinerary-control-plane-boot-"));
  try {
    const profilePath = join(directory, "architecture.json");
    await writeFile(profilePath, JSON.stringify(baseProfile(port, workerPort)), "utf8");

    const child = spawn(process.execPath, ["--import", "tsx", serverEntrypoint], {
      cwd: apiDirectory,
      env: {
        ...process.env,
        CONTROL_PLANE_ARCHITECTURE_PROFILE: profilePath,
        CONTROL_PLANE_DATABASE_URL: "postgresql://unused.invalid:5432/unused",
        CONTROL_PLANE_ADMIN_KEY: "boot-test-admin-key",
        ASSISTANT_EVENTS_INGEST_KEY: "boot-test-ingest-key",
        CONTROL_PLANE_OPERATOR_KEY: "boot-test-operator-key",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr?.on("data", (chunk) => { stderr += String(chunk); });
    let exited: number | null = null;
    child.on("exit", (code) => { exited = code ?? 0; });

    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if (exited !== null) throw new Error(`server exited with code ${exited} before listening:\n${stderr}`);
      try {
        const response = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(500) });
        if (response.ok) { child.kill("SIGTERM"); return; }
      } catch {
        // not listening yet
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    child.kill("SIGTERM");
    throw new Error(`server did not listen within 20s:\n${stderr}`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

/**
 * The boot tests above prove server.ts mounts the operator and admin routes
 * when CONTROL_PLANE_OPERATOR_KEY / CONTROL_PLANE_ADMIN_KEY are set in the
 * process's own env — but nothing proved those two keys ever REACH the
 * container's env in the first place. Today's regression plan found exactly
 * that gap live: compose.vm.yml's `api:` service had no passthrough for
 * either, so every operator-key-gated route (including #410's
 * trip-force-clear) 503'd on the VM no matter what vm.env held. This is a
 * plain-text check on the compose files rather than a `docker compose up`
 * boot, because nothing in this repo runs compose in CI and adding that
 * weight for two YAML lines would be disproportionate — see the handover for
 * this task for why that tradeoff was made explicitly, not by default.
 */
function extractServiceBlock(composeText: string, serviceName: string): string {
  const lines = composeText.split("\n");
  const startIndex = lines.findIndex((line) => line === `  ${serviceName}:`);
  assert.notEqual(startIndex, -1, `service '${serviceName}' not found in compose file`);
  let endIndex = lines.length;
  for (let i = startIndex + 1; i < lines.length; i++) {
    // A line indented exactly two spaces, with non-whitespace next, is the
    // next top-level service (or top-level key like `secrets:`/`networks:`).
    if (/^ {2}\S/.test(lines[i])) {
      endIndex = i;
      break;
    }
  }
  return lines.slice(startIndex, endIndex).join("\n");
}

for (const composeFile of ["compose.vm.yml", "compose.local.yml"]) {
  test(`${composeFile}'s api service passes CONTROL_PLANE_OPERATOR_KEY and CONTROL_PLANE_ADMIN_KEY through, optionally`, async () => {
    const composePath = fileURLToPath(new URL(`../../deployment/${composeFile}`, import.meta.url));
    const composeText = await readFile(composePath, "utf8");
    const apiBlock = extractServiceBlock(composeText, "api");

    // Present, and optional (`:-`) — server.ts treats an unset operator or
    // admin key as "route stays unmounted, 503", not a boot failure, so `:?`
    // (which fails `docker compose up` outright) would be wrong here. See
    // server.ts's operatorKey/adminKey blocks for why.
    assert.match(
      apiBlock,
      /CONTROL_PLANE_OPERATOR_KEY: \$\{CONTROL_PLANE_OPERATOR_KEY:-\}/,
      `${composeFile}'s api service must pass CONTROL_PLANE_OPERATOR_KEY through as an optional var`,
    );
    assert.match(
      apiBlock,
      /CONTROL_PLANE_ADMIN_KEY: \$\{CONTROL_PLANE_ADMIN_KEY:-\}/,
      `${composeFile}'s api service must pass CONTROL_PLANE_ADMIN_KEY through as an optional var`,
    );

    // Neither of the two most-privileged API keys should be wired into any
    // OTHER service in this file — they gate api-only routes, and a stray
    // passthrough elsewhere would widen who can present them.
    const withoutApiBlock = composeText.replace(apiBlock, "");
    assert.doesNotMatch(
      withoutApiBlock,
      /CONTROL_PLANE_OPERATOR_KEY/,
      `${composeFile} must not reference CONTROL_PLANE_OPERATOR_KEY outside the api service`,
    );
    assert.doesNotMatch(
      withoutApiBlock,
      /CONTROL_PLANE_ADMIN_KEY/,
      `${composeFile} must not reference CONTROL_PLANE_ADMIN_KEY outside the api service`,
    );
  });
}

// #649: `env://CONTROL_PLANE_OPERATOR_CHAT_ID` is how a profile names the ops chat, so the processes that read the
// profile must receive it. Optional (`:-`): an unset one must not stop `docker compose up`.
for (const [composeFile, services] of [["compose.vm.yml", ["api", "relay"]], ["compose.local.yml", ["api"]]] as const) {
  test(`${composeFile} passes CONTROL_PLANE_OPERATOR_CHAT_ID to ${services.join(" and ")}, optionally`, async () => {
    const composeText = await readFile(fileURLToPath(new URL(`../../deployment/${composeFile}`, import.meta.url)), "utf8");
    for (const service of services) {
      assert.match(
        extractServiceBlock(composeText, service),
        /CONTROL_PLANE_OPERATOR_CHAT_ID: \$\{CONTROL_PLANE_OPERATOR_CHAT_ID:-\}/,
        `${composeFile}'s ${service} service must pass CONTROL_PLANE_OPERATOR_CHAT_ID through as an optional var`,
      );
    }
  });
}

// Owner dashboard S6: a profile names the announcement keys as env:// refs (owner.announcements.unsubscribe_secret_ref and
// address_key_secret_ref); the api reads them, so it must receive them. Optional: unset means no email channel.
test("compose.vm.yml passes the announcement keys to the api, optionally", async () => {
  const composeText = await readFile(fileURLToPath(new URL("../../deployment/compose.vm.yml", import.meta.url)), "utf8");
  const api = extractServiceBlock(composeText, "api");
  for (const name of ["OWNER_UNSUBSCRIBE_KEY", "OWNER_ADDRESS_KEY"]) {
    assert.match(api, new RegExp(`${name}: \\$\\{${name}:-\\}`), `compose.vm.yml's api service must pass ${name} through as an optional var`);
  }
});

// Owner dashboard S2: the usage ledger switch is read by the api and the relay (usageLedgerFromEnv), so both must
// receive it, or setting it on the host does nothing. Optional (`:-`): unset is "off".
for (const [composeFile, services] of [["compose.vm.yml", ["api", "relay"]], ["compose.local.yml", ["api"]]] as const) {
  test(`${composeFile} passes USAGE_LEDGER_ENABLED to ${services.join(" and ")}, optionally`, async () => {
    const composeText = await readFile(fileURLToPath(new URL(`../../deployment/${composeFile}`, import.meta.url)), "utf8");
    for (const service of services) {
      assert.match(
        extractServiceBlock(composeText, service),
        /USAGE_LEDGER_ENABLED: \$\{USAGE_LEDGER_ENABLED:-\}/,
        `${composeFile}'s ${service} service must pass USAGE_LEDGER_ENABLED through as an optional var`,
      );
    }
  });
}

// Owner dashboard S4: the live view's switch is read by the api (it mounts the routes) and by the relay (it writes its heartbeat), so both
// must receive it, or setting it on the host does nothing. Optional (`:-`): unset is "off", and the boot lines below say so.
for (const [composeFile, services] of [["compose.vm.yml", ["api", "relay"]], ["compose.local.yml", ["api"]]] as const) {
  test(`${composeFile} passes OWNER_LIVE_ENABLED to ${services.join(" and ")}, optionally`, async () => {
    const composeText = await readFile(fileURLToPath(new URL(`../../deployment/${composeFile}`, import.meta.url)), "utf8");
    for (const service of services) {
      assert.match(
        extractServiceBlock(composeText, service),
        /OWNER_LIVE_ENABLED: \$\{OWNER_LIVE_ENABLED:-\}/,
        `${composeFile}'s ${service} service must pass OWNER_LIVE_ENABLED through as an optional var`,
      );
    }
  });
}

// Owner dashboard S4, through the real entrypoint: with OWNER_LIVE_ENABLED=1 the live routes are mounted (an unauthenticated call is 401, which
// only a mounted route gives on the owner host); unset, the same call is the 404 of any path that was never there, and the boot line SAYS the view
// is off. Without the second half the first could pass for a route that is always mounted.
async function ownerHostGet(port: number, path: string): Promise<{ status: number; body: string }> {
  const { request } = await import("node:http");
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method: "GET", headers: { host: "owner.example.test", "x-kinerary-owner-vhost": "1" } }, (res) => {
      let body = "";
      res.on("data", (chunk) => { body += String(chunk); });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

const ownerProfile = (port: number, workerPort: number) => ({
  ...baseProfile(port, workerPort),
  public_api: { bind_host: "127.0.0.1", port, trust_proxy: ["127.0.0.1"] },
  owner: { origin: "https://owner.example.test" },
});

test("the real server mounts the owner live view only when OWNER_LIVE_ENABLED=1, and says which at boot", async () => {
  const onPort = await freePort(), onWorker = await freePort();
  const on = await bootServer(ownerProfile(onPort, onWorker), onPort, { OWNER_LIVE_ENABLED: "1" });
  try {
    assert.match(on.stderr(), /"event":"owner_live.enabled"/);
    for (const path of ["/v1/owner/live", "/v1/owner/live/snapshot"]) {
      const answer = await ownerHostGet(onPort, path);
      assert.equal(answer.status, 401, `${path} is mounted: a caller with no credential is refused, not told the path does not exist`);
      assert.match(answer.body, /AUTHENTICATION_REQUIRED/);
    }
  } finally {
    await on.stop();
  }

  const offPort = await freePort(), offWorker = await freePort();
  const off = await bootServer(ownerProfile(offPort, offWorker), offPort);
  try {
    assert.match(off.stderr(), /"event":"owner_live.disabled"/);
    assert.doesNotMatch(off.stderr(), /"event":"owner_live.enabled"/);
    for (const path of ["/v1/owner/live", "/v1/owner/live/snapshot"]) {
      assert.equal((await ownerHostGet(offPort, path)).status, 404, `${path} is not mounted with the switch off`);
    }
    // The rest of the owner surface is still there: the switch takes away the live view and nothing else.
    assert.equal((await ownerHostGet(offPort, "/v1/owner/session")).status, 401);
  } finally {
    await off.stop();
  }

  const badPort = await freePort(), badWorker = await freePort();
  const bad = await bootServer(ownerProfile(badPort, badWorker), badPort, { OWNER_LIVE_ENABLED: "true" });
  try {
    assert.match(bad.stderr(), /"event":"owner_live.setting_unrecognized"/, "a value that is not exactly 1 is said to be ignored, not silently off");
    assert.equal((await ownerHostGet(badPort, "/v1/owner/live")).status, 404);
  } finally {
    await bad.stop();
  }
});

test("the real portal server boots without Google credentials and advertises email login", async () => {
  const port = await freePort(), workerPort = await freePort();
  const server = await bootServer({ ...baseProfile(port, workerPort), web: {
    public_origin: `http://127.0.0.1:${port}`, runtime_origin: "http://127.0.0.1:4320",
    runtime_exchange_key_secret_ref: "env://KINERARY_TEST_RUNTIME_EXCHANGE_KEY",
    runtime_upstream_host_suffixes: ["internal"], telegram_bot_username: "kinerary_bot",
  } }, port);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/v1/auth/capabilities`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { google: false, emailPassword: true, emailSignUp: false, telegramMiniApp: false });
    const google = await fetch(`http://127.0.0.1:${port}/v1/auth/google`, {
      method: "POST", headers: { "content-type": "application/json", origin: `http://127.0.0.1:${port}` }, body: JSON.stringify({ credential: "x" }),
    });
    assert.equal(google.status, 503);
    // Unset is a downgrade, not an error, so the boot log says so.
    assert.match(server.stderr(), /"event":"google_sign_in.disabled"/);
    // No web.telegram_bot_token_secret_ref: the Mini App feature is off and the
    // boot log says why (a downgrade nobody can see in the conversation).
    assert.match(server.stderr(), /"event":"mini_app.disabled"/);
    const miniApp = await fetch(`http://127.0.0.1:${port}/v1/auth/telegram-mini-app`, {
      method: "POST", headers: { "content-type": "application/json", origin: `http://127.0.0.1:${port}` }, body: "{}",
    });
    assert.equal(miniApp.status, 503);
  } finally { await server.stop(); }
});

test("the real portal server says why email sign-up is off, and answers 503 SIGN_UP_UNAVAILABLE rather than pretending", async () => {
  const port = await freePort(), workerPort = await freePort();
  const web = (extra: Record<string, unknown>) => ({
    public_origin: `http://127.0.0.1:${port}`, runtime_origin: "http://127.0.0.1:4320",
    runtime_exchange_key_secret_ref: "env://KINERARY_TEST_RUNTIME_EXCHANGE_KEY",
    runtime_upstream_host_suffixes: ["internal"], telegram_bot_username: "kinerary_bot", ...extra,
  });
  const asks = (origin: string) => fetch(`${origin}/v1/auth/sign-up`, {
    method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify({ email: "a@b.example.test", password: "long enough pw" }),
  });
  // No email_provider at all.
  const off = await bootServer({ ...baseProfile(port, workerPort), web: web({}) }, port);
  try {
    assert.match(off.stderr(), /"event":"email_auth.disabled"/);
    const response = await asks(`http://127.0.0.1:${port}`);
    assert.deepEqual([response.status, await response.json()], [503, { error: "SIGN_UP_UNAVAILABLE" }]);
  } finally { await off.stop(); }

  // Resend, with a key reference that resolves to nothing: still 503, and the log names the cause.
  const port2 = await freePort(), workerPort2 = await freePort();
  const unresolved = await bootServer({ ...baseProfile(port2, workerPort2), web: { ...web({}), public_origin: `http://127.0.0.1:${port2}`, email_provider: "resend", email_api_key_secret_ref: "env://KINERARY_TEST_EMAIL_KEY_UNSET", email_from: "noreply@mail.example.test" } }, port2);
  try {
    assert.match(unresolved.stderr(), /"event":"email_auth.key_unresolved"/);
    assert.equal((await asks(`http://127.0.0.1:${port2}`)).status, 503);
    assert.equal(((await (await fetch(`http://127.0.0.1:${port2}/v1/auth/capabilities`)).json()) as { emailSignUp: boolean }).emailSignUp, false);
  } finally { await unresolved.stop(); }

  // The log provider (development only): on, and loud that nothing is delivered.
  const port3 = await freePort(), workerPort3 = await freePort();
  const logOnly = await bootServer({ ...baseProfile(port3, workerPort3), web: { ...web({}), public_origin: `http://127.0.0.1:${port3}`, email_provider: "log" } }, port3);
  try {
    assert.match(logOnly.stderr(), /"event":"email_auth.log_only"/);
    assert.equal(((await (await fetch(`http://127.0.0.1:${port3}/v1/auth/capabilities`)).json()) as { emailSignUp: boolean }).emailSignUp, true);
  } finally { await logOnly.stop(); }
});

test("the real portal server keeps Mini App sign-in off when its token cannot be read, and says so", async () => {
  const port = await freePort(), workerPort = await freePort();
  const server = await bootServer({ ...baseProfile(port, workerPort), web: {
    public_origin: `http://127.0.0.1:${port}`, runtime_origin: "http://127.0.0.1:4320",
    runtime_exchange_key_secret_ref: "env://KINERARY_TEST_RUNTIME_EXCHANGE_KEY",
    runtime_upstream_host_suffixes: ["internal"], telegram_bot_username: "kinerary_bot",
    telegram_bot_token_secret_ref: "env://KINERARY_TEST_MINI_APP_TOKEN_UNSET",
  } }, port);
  try {
    // An unreadable Mini App token must not take the whole API down with it.
    const response = await fetch(`http://127.0.0.1:${port}/v1/auth/capabilities`);
    assert.equal((await response.json() as { telegramMiniApp: boolean }).telegramMiniApp, false);
    assert.match(server.stderr(), /"event":"mini_app.token_unresolved"/);
    assert.doesNotMatch(server.stderr(), /KINERARY_TEST_MINI_APP_TOKEN_UNSET.*[0-9]{6,}:AA/);
  } finally { await server.stop(); }
});

test("the real portal server stays off until getMe names the configured bot, and never logs the token", async () => {
  const port = await freePort(), workerPort = await freePort();
  const token = "987654:AAFakeMiniAppBootTokenNeverLogged";
  const server = await bootServer({ ...baseProfile(port, workerPort), web: {
    public_origin: `http://127.0.0.1:${port}`, runtime_origin: "http://127.0.0.1:4320",
    runtime_exchange_key_secret_ref: "env://KINERARY_TEST_RUNTIME_EXCHANGE_KEY",
    runtime_upstream_host_suffixes: ["internal"], telegram_bot_username: "kinerary_bot",
    telegram_bot_token_secret_ref: "env://KINERARY_TEST_MINI_APP_TOKEN",
  } }, port, { KINERARY_TEST_MINI_APP_TOKEN: token });
  try {
    // Telegram answers this fake token with an error (or is unreachable from
    // CI): either way getMe did not confirm the bot, so the feature is off.
    const response = await fetch(`http://127.0.0.1:${port}/v1/auth/capabilities`);
    assert.equal((await response.json() as { telegramMiniApp: boolean }).telegramMiniApp, false);
    assert.match(server.stderr(), /"event":"mini_app\.bot_check_(failed|unusable)"/);
    assert.equal(server.stderr().includes(token), false);
    assert.equal(server.stderr().includes("AAFakeMiniAppBootTokenNeverLogged"), false);
  } finally { await server.stop(); }
});

test("the real server entrypoint puts the Mini App's state on /readyz (and keeps the token off it)", { skip: !testDatabaseUrl() }, async () => {
  // /readyz needs a migrated database; everything else here boots without one.
  const pool = testPool();
  const client = await pool.connect();
  try {
    await client.query("DROP SCHEMA IF EXISTS control_plane CASCADE");
    await client.query("DROP TABLE IF EXISTS public.control_plane_schema_migrations");
    await applyMigrations(client, fileURLToPath(new URL("../../db/migrations/", import.meta.url)));
  } finally {
    client.release();
    await pool.end();
  }
  const port = await freePort(), workerPort = await freePort();
  const token = "987654:AAFakeMiniAppReadyzTokenNeverShown";
  const server = await bootServer({ ...baseProfile(port, workerPort), web: {
    public_origin: `http://127.0.0.1:${port}`, runtime_origin: "http://127.0.0.1:4320",
    runtime_exchange_key_secret_ref: "env://KINERARY_TEST_RUNTIME_EXCHANGE_KEY",
    runtime_upstream_host_suffixes: ["internal"], telegram_bot_username: "kinerary_bot",
    telegram_bot_token_secret_ref: "env://KINERARY_TEST_MINI_APP_TOKEN",
  } }, port, { KINERARY_TEST_MINI_APP_TOKEN: token, CONTROL_PLANE_DATABASE_URL: testDatabaseUrl() ?? "" });
  try {
    const response = await fetch(`http://127.0.0.1:${port}/readyz`);
    assert.equal(response.status, 200);
    const body = await response.text();
    // Token configured, but getMe could not confirm the bot (a fake token): enabled is false and
    // has_main_web_app is unknown - null, not false. Only a real answer from Telegram says "no".
    assert.deepEqual(JSON.parse(body).telegram_mini_app, { configured: true, enabled: false, has_main_web_app: null });
    assert.equal(body.includes(token), false);
  } finally { await server.stop(); }
});

test("the real server entrypoint reports the Mini App as not configured on /readyz when the profile has no token", { skip: !testDatabaseUrl() }, async () => {
  const port = await freePort(), workerPort = await freePort();
  const server = await bootServer({ ...baseProfile(port, workerPort), web: {
    public_origin: `http://127.0.0.1:${port}`, runtime_origin: "http://127.0.0.1:4320",
    runtime_exchange_key_secret_ref: "env://KINERARY_TEST_RUNTIME_EXCHANGE_KEY",
    runtime_upstream_host_suffixes: ["internal"], telegram_bot_username: "kinerary_bot",
  } }, port, { CONTROL_PLANE_DATABASE_URL: testDatabaseUrl() ?? "" });
  try {
    const response = await fetch(`http://127.0.0.1:${port}/readyz`);
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json() as { telegram_mini_app: unknown }).telegram_mini_app, { configured: false, enabled: false, has_main_web_app: null });
  } finally { await server.stop(); }
});

/**
 * 2026-11-14, the first VM end-to-end after the Sprint 8 release: two ticket photos sent during the
 * interview were never read, so no reservation reached the site. model-runner.ts reads photos and scans
 * only when VISION_RUNNER is set ("unset = not read"), and compose.vm.yml's relay passed INTERPRET_* and
 * EXTRACT_* but no VISION_*, so whatever vm.env held never reached the process. Unset is a silent
 * downgrade, not an error, which is why it went unseen until a run checked the reservations.
 */
test("compose.vm.yml's relay passes through every model binding the interview reads, photos included", async () => {
  const composePath = fileURLToPath(new URL("../../deployment/compose.vm.yml", import.meta.url));
  const relayBlock = extractServiceBlock(await readFile(composePath, "utf8"), "relay");
  for (const name of [
    "INTERPRET_RUNNER", "INTERPRET_MODEL", "INTERPRET_EFFORT",
    "EXTRACT_RUNNER", "EXTRACT_MODEL", "EXTRACT_EFFORT",
    "VISION_RUNNER", "VISION_MODEL", "VISION_EFFORT",
  ]) {
    assert.match(relayBlock, new RegExp(`\\n\\s+${name}: \\$\\{${name}:`), `compose.vm.yml's relay must pass ${name} through`);
  }
});

/**
 * 2026-11-15: the agreed document store (originals on the trips' NFS export, one mount shared by the
 * worker and the relay, so an original hard-links into <slug>/documents) was built on 2026-09-18 but its
 * compose wiring never reached main, so every VM reservation came without its ticket (#544). Required on
 * both services: unset means originals are silently dropped, which is the failure this exists to prevent.
 */
test("compose.vm.yml's worker and relay both mount the document store on the trips' NFS export, required", async () => {
  const composeText = await readFile(fileURLToPath(new URL("../../deployment/compose.vm.yml", import.meta.url)), "utf8");
  for (const service of ["worker", "relay"]) {
    const block = extractServiceBlock(composeText, service);
    assert.match(block, /DOCUMENT_STORE_DIR: \S+/, `${service} must set DOCUMENT_STORE_DIR`);
    assert.match(block, /DOCUMENT_STORE_REQUIRED: "1"/, `${service} must require the store`);
    assert.match(block, /- \$\{KINERARY_NFS_ROOT:\?[^}]*\}/, `${service} must mount KINERARY_NFS_ROOT, required`);
  }
  assert.match(extractServiceBlock(composeText, "worker"), /PROVISIONER_TRIP_NFS_LOCAL_BASE: \/srv\/kinerary-nfs/);
});
