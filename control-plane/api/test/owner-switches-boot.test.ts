/**
 * The owner dashboard's four later switches through the REAL entrypoint (`src/server.ts`), with a signed-in owner and a real database:
 * OWNER_PROVIDER_CHECKS_ENABLED, OWNER_ALERTS_ENABLED (F6), OWNER_OPERATIONS_ENABLED (F7), OWNER_PASSWORD_RESET_ENABLED (F8).
 *
 * Every other suite of those slices builds the app itself, so a switch that server.ts reads wrongly, or does not pass on, would pass them all
 * (server-boot.test.ts tells how that happened once). No provider, Telegram or mail is contacted: nothing is saved to check, the profile has
 * no notification bot, and the reset is asked for an account that does not exist.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { httpGet, OWNER_HOST, startLiveHarness, type LiveHarness } from "./support/owner-live-fixture.js";
import { testDatabaseUrl } from "./support/test-database.js";

const DATABASE_URL = testDatabaseUrl();
const SKIP = DATABASE_URL ? false : "no CONTROL_PLANE_TEST_DATABASE_URL";
const SWITCHES = ["OWNER_PROVIDER_CHECKS_ENABLED", "OWNER_ALERTS_ENABLED", "OWNER_OPERATIONS_ENABLED", "OWNER_PASSWORD_RESET_ENABLED"];
const apiDirectory = fileURLToPath(new URL("../", import.meta.url));
const entrypoint = fileURLToPath(new URL("../src/server.ts", import.meta.url));

const freePort = () => new Promise<number>((resolve, reject) => {
  const probe = createServer();
  probe.on("error", reject);
  probe.listen(0, "127.0.0.1", () => { const { port } = probe.address() as AddressInfo; probe.close(() => resolve(port)); });
});

async function until(check: () => boolean | Promise<boolean>, what: string, log: () => string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`${what} did not happen within 20 s:\n${log()}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function boot(switches: Record<string, string>) {
  const [port, workerPort] = [await freePort(), await freePort()];
  const directory = await mkdtemp(join(tmpdir(), "kinerary-owner-switches-boot-"));
  const profilePath = join(directory, "architecture.json");
  await writeFile(profilePath, JSON.stringify({
    version: 1, environment: "test",
    public_api: { bind_host: "127.0.0.1", port, trust_proxy: ["127.0.0.1"] },
    worker: { queue: "postgres", health_bind_host: "127.0.0.1", health_port: workerPort },
    database: { connection_secret_ref: "env://CONTROL_PLANE_DATABASE_URL" },
    adapters: { compute: "fake", ingress: "fake", agent_runtime: "fake", messaging: "fake", secrets: "fake" },
    test_resources: { enabled: true, label_key: "kinerary.test_run_id", allowed_name_prefix: "kinerary-test-local" },
    owner: { origin: `https://${OWNER_HOST}` },
  }), "utf8");
  // Only what the process needs: a key in the developer's own shell must not reach a provider check.
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", TMPDIR: tmpdir(),
    CONTROL_PLANE_ARCHITECTURE_PROFILE: profilePath, CONTROL_PLANE_DATABASE_URL: DATABASE_URL!,
    MODEL_CREDENTIAL_KEY_REF: "env://BOOT_TEST_MODEL_KEY", BOOT_TEST_MODEL_KEY: randomBytes(32).toString("base64"),
    ...switches,
  };
  const child: ChildProcess = spawn(process.execPath, ["--import", "tsx", entrypoint], { cwd: apiDirectory, env, stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr?.on("data", (chunk) => { stderr += String(chunk); });
  const exited = new Promise<void>((resolve) => child.on("exit", () => resolve()));
  const stop = async () => { child.kill("SIGTERM"); await exited; await rm(directory, { recursive: true, force: true }); };
  try {
    await until(async () => {
      if (child.exitCode !== null) throw new Error(`server exited with ${child.exitCode}:\n${stderr}`);
      return fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(500) }).then((r) => r.ok, () => false);
    }, "listening", () => stderr);
  } catch (error) { await stop(); throw error; }
  return { port, stop, stderr: () => stderr };
}

describe("the real server and the owner dashboard's later switches", { skip: SKIP }, () => {
  let h: LiveHarness;
  let trip: string;
  const alerts = async () => (await h.pool.query<{ kind: string; subject: string }>("SELECT kind, subject FROM control_plane.owner_alerts")).rows;
  before(async () => {
    h = await startLiveHarness();
    trip = `trip_${randomBytes(8).toString("hex")}`;
    await h.pool.query("INSERT INTO control_plane.trips (id, slug, lifecycle_state) VALUES ($1, $2, 'active')", [trip, trip.replace("_", "-")]);
    await h.pool.query(
      `INSERT INTO control_plane.model_usage_events (id, occurred_at, trip_id, service, provider, model, outcome, used_fallback, calls, reported_cost_usd, cost_source)
       VALUES ($1, now(), $2, 'relay.interpret', 'openrouter', 'a-model', 'ok', false, 1, 50, 'reported')`,
      [`usg_${randomBytes(12).toString("hex")}`, trip],
    );
  });
  after(async () => { await h?.close(); });

  const reset = async (port: number) => {
    const { cookie } = h.session;
    const csrf = decodeURIComponent(/kit_owner_csrf=([^;]+)/.exec(cookie)![1]!);
    // node:http and not fetch: fetch does not send a Host of the caller's.
    return httpGet(port, "/v1/owner/accounts/user_000000000000000000000000/password-reset", { ...h.asSession, origin: `https://${OWNER_HOST}`, "x-csrf-token": csrf, "x-kit-csrf": csrf }, "POST");
  };

  test("all off: the pages that ship dark are not mounted, the others say they are off, and no alert is evaluated", async () => {
    const server = await boot({});
    try {
      assert.equal((await httpGet(server.port, "/v1/owner/session", h.asSession)).status, 200, "the owner is signed in through the real server");
      for (const path of ["signups", "failures", "releases", `trips/${trip}`]) assert.equal((await httpGet(server.port, `/v1/owner/ops/${path}`, h.asSession)).status, 404, path);
      const asked = await reset(server.port);
      assert.equal(asked.status, 404);
      assert.match(asked.body, /Route POST:/, "not mounted: the answer of any path that was never there");
      const answer = await httpGet(server.port, "/v1/owner/alerts", h.asSession);
      assert.deepEqual([answer.status, JSON.parse(answer.body).enabled], [200, false]);
      assert.equal(server.stderr().includes("owner_alerts.enabled"), false);
      assert.deepEqual(await alerts(), []);
    } finally { await server.stop(); }
  });

  test("all on: each is mounted for a signed-in owner, each says so at boot, and the alert loop evaluates", async () => {
    const server = await boot(Object.fromEntries(SWITCHES.map((name) => [name, "1"])));
    try {
      for (const path of ["signups", "failures", "releases", `trips/${trip}`]) {
        const answer = await httpGet(server.port, `/v1/owner/ops/${path}`, h.asSession);
        assert.equal(answer.status, 200, `${path}: ${answer.body}`);
        assert.equal((await httpGet(server.port, `/v1/owner/ops/${path}`, { host: OWNER_HOST, "x-kinerary-owner-vhost": "1" })).status, 401, `${path} without a sign-in`);
      }
      assert.equal((await httpGet(server.port, "/v1/owner/models/status", h.asSession)).status, 200);
      const answer = await httpGet(server.port, "/v1/owner/alerts", h.asSession);
      assert.deepEqual([answer.status, JSON.parse(answer.body).enabled], [200, true]);
      const asked = await reset(server.port);
      assert.deepEqual([asked.status, JSON.parse(asked.body)], [404, { error: "ACCOUNT_NOT_FOUND" }], "the reset route's own answer, not an unmounted path's");
      for (const event of ["owner_provider_checks.enabled", "owner_alerts.enabled", "owner_ops.enabled", "owner_password_reset.enabled"]) assert.ok(server.stderr().includes(`"event":"${event}"`), `${event} is said at boot:\n${server.stderr()}`);
      await until(async () => (await alerts()).length > 0, "the first alert", server.stderr);
      assert.deepEqual(await alerts(), [{ kind: "trip_cost", subject: trip }]);
      assert.doesNotMatch(server.stderr(), /evaluate_failed|owner_provider_checks\.failed/);
    } finally { await server.stop(); }
  });

  test("a value that is not exactly 1 leaves each off and says so", async () => {
    const server = await boot(Object.fromEntries(SWITCHES.map((name) => [name, "true"])));
    try {
      for (const event of ["owner_provider_checks", "owner_alerts", "owner_ops", "owner_password_reset"]) {
        assert.ok(server.stderr().includes(`"event":"${event}.not_enabled"`), `${event}:\n${server.stderr()}`);
        assert.equal(server.stderr().includes(`"event":"${event}.enabled"`), false, event);
      }
    } finally { await server.stop(); }
  });
});
