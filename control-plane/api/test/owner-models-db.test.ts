/**
 * Owner model settings against a real database (docs/specs/sprint-10/x-owner-model-settings.md): who may reach the routes
 * (AC-4, AC-6), that a saved credential is sealed and never comes back out (AC-1, AC-2, AC-3, AC-5), that a chain is stored
 * where the relay and `/model` already read (AC-8, AC-9), and that the relay's poll picks a saved credential up (AC-10).
 *
 * THE MARKER. Every credential in this file contains `MARKER`. The secrecy test collects every response body, every log line,
 * every audit row and both tables, and fails if the marker (or any eight characters of it beyond the hint) is in any of them.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { buildApp } from "../src/app.js";
import { validateArchitectureProfile } from "../src/config.js";
import { applyMigrations } from "../src/migrations.js";
import { modelCredentialStore, modelCredentialStoreFromEnv, readRuntimeReport, type ModelCredentialStore } from "../src/model-credentials.js";
import { loadTaskOverrides, setTaskOverride, switchableRunner } from "../src/model-task-settings.js";
import { createOwnerAccount } from "../src/owner-auth.js";
import { totpCode } from "../src/owner-totp.js";
import { credentialKeyFromSecret } from "../src/photo-credentials.js";
import type { OwnerDependencies } from "../src/owner-routes.js";
import { modelSettingsSync } from "../src/relay/model-settings-sync.js";
import { testDatabaseUrl, testPool } from "./support/test-database.js";

const skip = !testDatabaseUrl();
const migrationsDir = fileURLToPath(new URL("../../db/migrations/", import.meta.url));
const HOST = "owner.example.test";
const ORIGIN = `https://${HOST}`;
const PASSWORD = "correct horse battery staple";
const MARKER = "sk-test-MARKER-do-not-leak-7f3a9c";
const HINT = MARKER.slice(-4);
const KEY = credentialKeyFromSecret(randomBytes(32).toString("base64"));

const profile = validateArchitectureProfile({
  version: 1, environment: "test", public_api: { bind_host: "127.0.0.1", port: 4310 },
  worker: { queue: "postgres", health_bind_host: "127.0.0.1", health_port: 4311 },
  database: { connection_secret_ref: "env://CONTROL_PLANE_DATABASE_URL" },
  adapters: { compute: "fake", ingress: "fake", agent_runtime: "fake", messaging: "fake", secrets: "fake" },
  test_resources: { enabled: false },
});

let pool: pg.Pool;
let store: ModelCredentialStore;
let clock = 1_800_000_000_000;
const logLines: string[] = [];
const bodies: string[] = [];
/** What the fake provider answers, and what it was sent. */
let providerStatus: number | "down" = 200;
const providerCalls: Array<{ url: string; headers: string }> = [];
const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
  providerCalls.push({ url: String(url), headers: JSON.stringify(init?.headers ?? {}) });
  if (providerStatus === "down") throw new Error(`socket hang up while sending ${MARKER}`);
  return new Response(JSON.stringify({ echo: MARKER }), { status: providerStatus });
}) as typeof fetch;

const apps: Array<ReturnType<typeof buildApp>> = [];
function appWith(models: OwnerDependencies["models"] | "default" = "default") {
  const owner: OwnerDependencies = {
    db: pool, origin: ORIGIN, host: HOST, secureCookies: true, sessionTtlSeconds: 3600, log: (line) => logLines.push(line), now: () => clock,
    models: models === "default" ? { credentials: store, fetch: fakeFetch, planReview: { provider: "claude", model: "opus" } } : models,
  };
  const app = buildApp(profile, { owner, log: (line: string) => logLines.push(line) });
  apps.push(app);
  return app;
}
type App = ReturnType<typeof appWith>;
const onHost = (extra: Record<string, string> = {}) => ({ host: HOST, "x-kinerary-owner-vhost": "1", ...extra });
const json = { "content-type": "application/json" };

interface Session { ownerId: string; username: string; cookies: string; csrf: string }
async function freshOwner(app: App, username: string): Promise<Session> {
  const created = await createOwnerAccount(pool, username, PASSWORD);
  assert.equal(created.ok, true);
  const enrolmentToken = (created as { enrolmentToken: string }).enrolmentToken;
  const start = await app.inject({ method: "POST", url: "/v1/owner/auth/enrol/start", headers: onHost(json), payload: { username, password: PASSWORD, enrolmentToken } });
  assert.equal(start.statusCode, 200, start.body);
  const confirm = await app.inject({
    method: "POST", url: "/v1/owner/auth/enrol/confirm", headers: onHost(json),
    payload: { username, password: PASSWORD, enrolmentToken, code: totpCode((start.json() as { secret: string }).secret, clock) },
  });
  assert.equal(confirm.statusCode, 200, confirm.body);
  const raw = confirm.headers["set-cookie"];
  const set = Object.fromEntries((Array.isArray(raw) ? raw : [String(raw)]).map((line) => {
    const pair = line.split(";")[0]!; const at = pair.indexOf("=");
    return [pair.slice(0, at), decodeURIComponent(pair.slice(at + 1))];
  }));
  const id = await pool.query<{ id: string }>("SELECT id FROM control_plane.owner_accounts WHERE username = $1", [username]);
  return {
    ownerId: id.rows[0]!.id, username,
    cookies: `kit_owner_session=${encodeURIComponent(set.kit_owner_session!)}; kit_owner_csrf=${encodeURIComponent(set.kit_owner_csrf!)}`, csrf: set.kit_owner_csrf!,
  };
}
/** A request as the page makes it: the session cookie, the CSRF header and our own Origin. */
const asSession = (s: Session, extra: Record<string, string> = {}) => onHost({ cookie: s.cookies, "x-csrf-token": s.csrf, origin: ORIGIN, ...json, ...extra });
async function ownerKey(app: App, s: Session, scope: "read" | "act"): Promise<string> {
  const made = await app.inject({ method: "POST", url: "/v1/owner/keys", headers: asSession(s), payload: { name: `k-${scope}`, scope } });
  assert.equal(made.statusCode, 201, made.body);
  return (made.json() as { secret: string }).secret;
}
async function send(app: App, method: "GET" | "PUT" | "POST" | "DELETE", url: string, headers: Record<string, string>, payload?: unknown) {
  // A JSON content type with no body is a malformed request to the router (400 before any route): only say JSON when sending some.
  const sent = { ...headers };
  if (payload === undefined) delete sent["content-type"];
  const response = await app.inject({ method, url, headers: sent, ...(payload !== undefined ? { payload: payload as object } : {}) });
  bodies.push(response.body);
  return response;
}
const credentialRows = async () => (await pool.query("SELECT * FROM control_plane.model_provider_credentials ORDER BY provider")).rows;
const CRED = (provider: string) => `/v1/owner/models/providers/${provider}/credential`;

describe("owner model settings", { skip: skip ? "no CONTROL_PLANE_TEST_DATABASE_URL" : false }, () => {
  before(async () => {
    pool = testPool();
    const client = await pool.connect();
    try {
      await client.query("DROP SCHEMA IF EXISTS control_plane CASCADE");
      await client.query("DROP TABLE IF EXISTS public.control_plane_schema_migrations");
      await applyMigrations(client, migrationsDir);
    } finally { client.release(); }
    store = modelCredentialStore(pool, KEY, (line) => logLines.push(line));
  });
  after(async () => {
    for (const app of apps) await app.close().catch(() => {});
    await pool.end();
  });
  beforeEach(async () => {
    await pool.query("DELETE FROM control_plane.owner_accounts");
    await pool.query("DELETE FROM control_plane.model_provider_credentials");
    await pool.query("DELETE FROM control_plane.model_task_settings");
    await pool.query("DELETE FROM control_plane.model_runtime_reports");
    await pool.query("DELETE FROM control_plane.model_usage_events");
    providerStatus = 200; providerCalls.length = 0; clock += 60_000;
  });

  // ── AC-4: who is refused ───────────────────────────────────────────────────────

  describe("who may write a credential (AC-4)", () => {
    test("every caller but a signed-in owner with CSRF and Origin is refused, and nothing is stored", async () => {
      const app = appWith();
      const s = await freshOwner(app, "dror");
      const readKey = await ownerKey(app, s, "read");
      const actKey = await ownerKey(app, s, "act");
      const unknown = await app.inject({ method: "PUT", url: "/v1/owner/no-such-route", headers: { host: "organizer.example.test", ...json }, payload: { value: MARKER } });
      const cases: Array<[string, Record<string, string>, number, string | null]> = [
        ["another host", { host: "organizer.example.test", cookie: s.cookies, "x-csrf-token": s.csrf, origin: ORIGIN, ...json }, unknown.statusCode, null],
        ["the owner host, but not through the owner server block", { host: HOST, cookie: s.cookies, "x-csrf-token": s.csrf, origin: ORIGIN, ...json }, unknown.statusCode, null],
        ["no credential at all", onHost(json), 401, "AUTHENTICATION_REQUIRED"],
        ["an organizer session cookie", onHost({ cookie: "kit_session=an-organizer-session", "x-csrf-token": "x", origin: ORIGIN, ...json }), 401, "AUTHENTICATION_REQUIRED"],
        ["the admin API key", onHost({ "x-api-key": "the-admin-key", ...json }), 401, "AUTHENTICATION_REQUIRED"],
        ["an organizer bearer token", onHost({ authorization: "Bearer not-an-owner-key", ...json }), 401, "AUTHENTICATION_REQUIRED"],
        ["an owner API key, read scope", onHost({ authorization: `Bearer ${readKey}`, ...json }), 403, "SESSION_REQUIRED"],
        ["an owner API key, act scope", onHost({ authorization: `Bearer ${actKey}`, ...json }), 403, "SESSION_REQUIRED"],
        ["a session with no CSRF header", onHost({ cookie: s.cookies, origin: ORIGIN, ...json }), 403, "CSRF_INVALID"],
        ["a session with a wrong CSRF header", onHost({ cookie: s.cookies, "x-csrf-token": "wrong", origin: ORIGIN, ...json }), 403, "CSRF_INVALID"],
        ["a session from another origin", onHost({ cookie: s.cookies, "x-csrf-token": s.csrf, origin: "https://evil.example", ...json }), 403, "ORIGIN_INVALID"],
      ];
      for (const [name, headers, status, error] of cases) {
        for (const [method, url] of [["PUT", CRED("anthropic")], ["DELETE", CRED("anthropic")], ["POST", "/v1/owner/models/providers/anthropic/test"]] as const) {
          const response = await send(app, method, url, headers, method === "PUT" ? { value: MARKER } : undefined);
          assert.equal(response.statusCode, status, `${name}: ${method} ${url} -> ${response.body}`);
          if (error) assert.equal((response.json() as { error: string }).error, error, name);
        }
      }
      assert.deepEqual(await credentialRows(), []);
      assert.equal(providerCalls.length, 0, "a refused caller never causes a call to the provider");
    });

    test("the two lists need an owner too: another host and an organizer get nothing", async () => {
      const app = appWith();
      for (const url of ["/v1/owner/models/providers", "/v1/owner/models/functions"]) {
        assert.equal((await send(app, "GET", url, { host: "organizer.example.test" })).statusCode, 404);
        assert.equal((await send(app, "GET", url, onHost())).statusCode, 401);
        assert.equal((await send(app, "GET", url, onHost({ cookie: "kit_session=an-organizer-session" }))).statusCode, 401);
        assert.equal((await send(app, "GET", url, onHost({ "x-api-key": "the-admin-key" }))).statusCode, 401);
      }
    });
  });

  // ── AC-1, AC-2, AC-3, AC-5: write-only ─────────────────────────────────────────

  describe("a credential is write-only", () => {
    test("saved sealed, listed by hint only, and absent from every response, log line, audit row and table (AC-1, AC-2, AC-5)", async () => {
      logLines.length = 0; bodies.length = 0;
      const app = appWith();
      const s = await freshOwner(app, "dror");

      const saved = await send(app, "PUT", CRED("anthropic"), asSession(s), { value: MARKER });
      assert.equal(saved.statusCode, 200, saved.body);
      const body = (saved.json() as { provider: Record<string, unknown> }).provider;
      assert.deepEqual({ id: body.id, configured: body.configured, source: body.source, hint: body.hint, changedBy: body.changedBy, kind: body.kind },
        { id: "anthropic", configured: true, source: "saved", hint: HINT, changedBy: "dror", kind: "api_key" });
      // The provider was asked, with the key in a header.
      assert.equal(providerCalls.length, 1);
      assert.ok(providerCalls[0]!.headers.includes(MARKER) && !providerCalls[0]!.url.includes(MARKER));

      await send(app, "PUT", CRED("claude_cli"), asSession(s), { value: `${MARKER}-token` });
      await send(app, "POST", "/v1/owner/models/providers/anthropic/test", asSession(s));
      const list = await send(app, "GET", "/v1/owner/models/providers", asSession(s));
      assert.equal(list.statusCode, 200);
      const listed = list.json() as { credentialStore: string; providers: Array<Record<string, unknown>> };
      assert.equal(listed.credentialStore, "ready");
      assert.deepEqual(listed.providers.map((p) => [p.id, p.configured, p.writable]), [["anthropic", true, true], ["openrouter", false, true], ["claude_cli", true, true], ["codex_cli", false, false]]);
      await send(app, "GET", "/v1/owner/models/functions", asSession(s));
      await send(app, "DELETE", CRED("claude_cli"), asSession(s));

      // The row: sealed, and it opens to the value only with the key.
      const rows = await credentialRows();
      assert.equal(rows.length, 1);
      assert.equal(rows[0].hint, HINT);
      assert.equal(await store.reveal("anthropic"), MARKER);
      const otherKey = modelCredentialStore(pool, credentialKeyFromSecret(randomBytes(32).toString("base64")));
      assert.equal(await otherKey.reveal("anthropic"), null, "another key opens nothing");

      // The sweep. Any eight consecutive characters of the credential, anywhere, is a leak; the four-character hint is not.
      const audit = await pool.query("SELECT action, target_ref, evidence::text AS evidence FROM control_plane.audit_events WHERE actor_ref = $1", [`owner:${s.ownerId}`]);
      const history = await pool.query("SELECT * FROM control_plane.model_task_setting_history");
      const reports = await pool.query("SELECT * FROM control_plane.model_runtime_reports");
      const everything = [...bodies, ...logLines, JSON.stringify(audit.rows), JSON.stringify(rows), JSON.stringify(history.rows), JSON.stringify(reports.rows)].join("\n");
      for (let i = 0; i + 8 <= MARKER.length; i += 1) {
        const piece = MARKER.slice(i, i + 8);
        assert.ok(!everything.includes(piece), `a piece of the credential ("${piece.slice(0, 2)}…") appears where it must not`);
      }
      // And the audit says what happened (AC-5).
      const actions = audit.rows.map((row) => `${row.action} ${row.target_ref}`);
      for (const expected of ["owner.model_credential.set anthropic", "owner.model_credential.set claude_cli", "owner.model_credential.tested anthropic", "owner.model_credential.removed claude_cli", "owner.read.models providers", "owner.read.models functions"]) {
        assert.ok(actions.includes(expected), `missing audit row: ${expected} (have ${actions.join(" | ")})`);
      }
    });

    test("a key the provider refuses is not stored; an unreachable provider stores nothing unless told to skip the check (AC-3)", async () => {
      const app = appWith();
      const s = await freshOwner(app, "dror");
      providerStatus = 401;
      const refused = await send(app, "PUT", CRED("openrouter"), asSession(s), { value: MARKER });
      assert.equal(refused.statusCode, 422);
      assert.deepEqual(refused.json(), { error: "KEY_REJECTED" });
      providerStatus = "down";
      const down = await send(app, "PUT", CRED("openrouter"), asSession(s), { value: MARKER });
      assert.equal(down.statusCode, 502);
      assert.deepEqual(down.json(), { error: "PROVIDER_UNREACHABLE" });
      assert.deepEqual(await credentialRows(), []);
      const skipped = await send(app, "PUT", CRED("openrouter"), asSession(s), { value: MARKER, skipVerify: true });
      assert.equal(skipped.statusCode, 200, skipped.body);
      assert.equal((await credentialRows()).length, 1);
      const audit = await pool.query<{ evidence: { outcome: string; stored: boolean } }>(
        "SELECT evidence FROM control_plane.audit_events WHERE actor_ref = $1 AND action = 'owner.model_credential.set' ORDER BY occurred_at, id", [`owner:${s.ownerId}`]);
      assert.deepEqual(audit.rows.map((row) => `${row.evidence.outcome}:${row.evidence.stored}`).sort(), ["rejected:false", "skipped:true", "unreachable:false"]);
    });

    test("bad input is refused by a closed word, an unknown or status-only provider is not found", async () => {
      const app = appWith();
      const s = await freshOwner(app, "dror");
      for (const [value, reason] of [["short", "length"], [`${MARKER} x`, "characters"], [42, "not_text"], [undefined, "not_text"]] as const) {
        const response = await send(app, "PUT", CRED("anthropic"), asSession(s), { value });
        assert.equal(response.statusCode, 400);
        assert.deepEqual(response.json(), { error: "INVALID_REQUEST", reason });
      }
      assert.equal((await send(app, "PUT", CRED("anthropic"), asSession(s), { value: MARKER, skipVerify: "yes" })).statusCode, 400);
      assert.equal((await send(app, "PUT", CRED("codex_cli"), asSession(s), { value: MARKER })).statusCode, 404);
      assert.equal((await send(app, "PUT", CRED("gemini"), asSession(s), { value: MARKER })).statusCode, 404);
      assert.deepEqual(await credentialRows(), []);
    });

    test("with no credential key configured nothing is stored: 503, and the list says so (AC-2)", async () => {
      const app = appWith({ fetch: fakeFetch });
      const s = await freshOwner(app, "dror");
      const response = await send(app, "PUT", CRED("anthropic"), asSession(s), { value: MARKER });
      assert.equal(response.statusCode, 503);
      assert.deepEqual(response.json(), { error: "CREDENTIAL_KEY_MISSING" });
      assert.equal((await send(app, "DELETE", CRED("anthropic"), asSession(s))).statusCode, 503);
      assert.equal((await send(app, "POST", "/v1/owner/models/providers/anthropic/test", asSession(s))).statusCode, 503);
      const list = (await send(app, "GET", "/v1/owner/models/providers", asSession(s))).json() as { credentialStore: string };
      assert.equal(list.credentialStore, "key_missing");
      assert.deepEqual(await credentialRows(), []);
      assert.equal(providerCalls.length, 0);
    });

    test("the store from the environment: unset is off, a bad key is off and says why without the value", async () => {
      const lines: string[] = [];
      assert.equal(await modelCredentialStoreFromEnv(pool, {}, (l) => lines.push(l)), undefined);
      assert.equal(lines.length, 0);
      assert.equal(await modelCredentialStoreFromEnv(pool, { MODEL_CREDENTIAL_KEY_REF: "env://NOT_A_KEY" }, (l) => lines.push(l), async () => "not-a-key-secret-value"), undefined);
      assert.equal(lines.length, 1);
      assert.ok(lines[0]!.includes("model_credentials.off") && !lines[0]!.includes("not-a-key-secret-value"));
      const good = await modelCredentialStoreFromEnv(pool, { MODEL_CREDENTIAL_KEY_REF: "env://A_KEY" }, () => {}, async () => randomBytes(32).toString("base64"));
      assert.ok(good);
    });

    test("saving is limited per provider: each save is a call to the provider with a real key (boundary review F6)", async () => {
      const app = appWith();
      const s = await freshOwner(app, "dror");
      for (let i = 0; i < 6; i += 1) assert.equal((await send(app, "PUT", CRED("anthropic"), asSession(s), { value: `${MARKER}-${i}` })).statusCode, 200);
      const seventh = await send(app, "PUT", CRED("anthropic"), asSession(s), { value: `${MARKER}-7` });
      assert.equal(seventh.statusCode, 429);
      assert.deepEqual(seventh.json(), { error: "TOO_SOON" });
      assert.equal(providerCalls.length, 6);
      assert.equal((await send(app, "PUT", CRED("openrouter"), asSession(s), { value: MARKER })).statusCode, 200, "another provider has its own budget");
      clock += 61_000;
      assert.equal((await send(app, "PUT", CRED("anthropic"), asSession(s), { value: MARKER })).statusCode, 200);
    });

    test("testing a saved key asks the provider once per ten seconds and reports a closed word", async () => {
      const app = appWith();
      const s = await freshOwner(app, "dror");
      const none = await send(app, "POST", "/v1/owner/models/providers/openrouter/test", asSession(s));
      assert.deepEqual(none.json(), { ok: false, detail: "not_configured" });
      await send(app, "PUT", CRED("anthropic"), asSession(s), { value: MARKER });
      providerStatus = 403;
      assert.deepEqual((await send(app, "POST", "/v1/owner/models/providers/anthropic/test", asSession(s))).json(), { ok: false, detail: "rejected" });
      assert.equal((await send(app, "POST", "/v1/owner/models/providers/anthropic/test", asSession(s))).statusCode, 429);
      clock += 11_000; providerStatus = 200;
      assert.deepEqual((await send(app, "POST", "/v1/owner/models/providers/anthropic/test", asSession(s))).json(), { ok: true, detail: "accepted" });
    });
  });

  // ── AC-6, AC-8, AC-9: chains ───────────────────────────────────────────────────

  describe("a functionality's chain", () => {
    const FN = (task: string) => `/v1/owner/models/functions/${task}`;
    const chain = [{ runner: "claude", model: "claude-sonnet-5-5" }, { runner: "codex", model: "gpt-6-luna" }, { runner: "openrouter", model: "anthropic/claude-haiku-5.5" }];

    test("a session or an act key may save one; a read key may only read (AC-6)", async () => {
      const app = appWith();
      const s = await freshOwner(app, "dror");
      const readKey = await ownerKey(app, s, "read");
      const actKey = await ownerKey(app, s, "act");
      const withKey = (key: string) => onHost({ authorization: `Bearer ${key}`, ...json });

      assert.equal((await send(app, "GET", "/v1/owner/models/functions", withKey(readKey))).statusCode, 200);
      const refused = await send(app, "PUT", FN("extract_intake"), withKey(readKey), { chain });
      assert.equal(refused.statusCode, 403);
      assert.deepEqual(refused.json(), { error: "INSUFFICIENT_SCOPE" });
      assert.equal((await send(app, "DELETE", FN("extract_intake"), withKey(readKey))).statusCode, 403);
      assert.equal((await send(app, "PUT", FN("extract_intake"), onHost({ cookie: s.cookies, origin: ORIGIN, ...json }), { chain })).statusCode, 403, "a session still needs its CSRF header");
      assert.equal((await loadTaskOverrides(pool)).size, 0);

      const byKey = await send(app, "PUT", FN("extract_intake"), withKey(actKey), { chain });
      assert.equal(byKey.statusCode, 200, byKey.body);
      const bySession = await send(app, "PUT", FN("group_judge"), asSession(s), { chain: [chain[2], chain[0]] });
      assert.equal(bySession.statusCode, 200, bySession.body);
      const fn = (bySession.json() as { function: Record<string, unknown> }).function;
      assert.deepEqual({ task: fn.task, source: fn.source, chain: fn.chain, editable: fn.editable }, { task: "group_judge", source: "saved", chain: [chain[2], chain[0]], editable: true });

      // Stored where the relay's poll and `/model` read it.
      const overrides = await loadTaskOverrides(pool);
      assert.deepEqual(overrides.get("extract_intake"), { runner: "claude", model: "claude-sonnet-5-5", fallbacks: [chain[1], chain[2]] });
      assert.deepEqual(overrides.get("group_judge"), { runner: "openrouter", model: "anthropic/claude-haiku-5.5", fallbacks: [chain[0]] });
      const history = await pool.query("SELECT task, runner, model, fallbacks, changed_by FROM control_plane.model_task_setting_history ORDER BY changed_at, id");
      assert.equal(history.rows.length, 2);
      assert.match(history.rows[0].changed_by, /^sha256:[a-f0-9]{64}$/);
      const audit = await pool.query<{ evidence: Record<string, unknown> }>("SELECT evidence FROM control_plane.audit_events WHERE action = 'owner.model_chain.set' AND actor_ref = $1 AND target_ref = 'extract_intake'", [`owner:${s.ownerId}`]);
      assert.deepEqual({ entries: audit.rows[0]!.evidence.entries, via: audit.rows[0]!.evidence.via }, { entries: 3, via: "key" });
    });

    test("a chain that cannot be is refused with its reason, and nothing is stored", async () => {
      const app = appWith();
      const s = await freshOwner(app, "dror");
      const cases: Array<[string, unknown, number, string]> = [
        ["nope", chain, 404, "unknown_task"], ["plan_review", chain, 400, "not_editable"], ["companion", chain, 400, "not_editable"],
        ["interpret", [], 400, "empty"], ["interpret", [...chain, { runner: "hermes", model: "a" }, { runner: "hermes", model: "b" }], 400, "too_long"],
        ["read_image", [{ runner: "codex", model: "gpt-6-luna" }], 400, "unknown_runner"],
        ["interpret", [{ runner: "openrouter", model: "openrouter/auto" }], 400, "forbidden_model"],
        ["interpret", [chain[0], chain[0]], 400, "duplicate_entry"], ["interpret", [{ runner: "claude", model: "a b" }], 400, "bad_model"],
      ];
      for (const [task, body, status, reason] of cases) {
        const response = await send(app, "PUT", FN(task), asSession(s), { chain: body });
        assert.equal(response.statusCode, status, `${task} ${reason}: ${response.body}`);
        assert.equal((response.json() as { reason: string }).reason, reason);
      }
      assert.equal((await loadTaskOverrides(pool)).size, 0);
    });

    test("back to default clears the row, and `/model` still names one model and clears the fallbacks (AC-8, AC-9)", async () => {
      const app = appWith();
      const s = await freshOwner(app, "dror");
      await send(app, "PUT", FN("interpret"), asSession(s), { chain });
      // The super admin's command: one binding, no fallbacks.
      await setTaskOverride(pool, { task: "interpret", binding: { runner: "codex", model: "gpt-5.6-luna" }, changedBy: `sha256:${"a".repeat(64)}` });
      assert.deepEqual((await loadTaskOverrides(pool)).get("interpret"), { runner: "codex", model: "gpt-5.6-luna" });
      await send(app, "PUT", FN("interpret"), asSession(s), { chain });
      const cleared = await send(app, "DELETE", FN("interpret"), asSession(s));
      assert.equal(cleared.statusCode, 200, cleared.body);
      assert.equal((cleared.json() as { function: { source: string; chain: unknown } }).function.source, "unknown");
      assert.equal((await loadTaskOverrides(pool)).has("interpret"), false);
      assert.equal((await send(app, "DELETE", FN("plan_review"), asSession(s))).statusCode, 400);
      assert.equal((await send(app, "DELETE", FN("nope"), asSession(s))).statusCode, 404);
    });

    test("a row written before this migration reads as a binding with no fallbacks", async () => {
      await pool.query("INSERT INTO control_plane.model_task_settings (task, runner, model, changed_by) VALUES ('read_image', 'claude', 'sonnet', $1)", [`sha256:${"b".repeat(64)}`]);
      assert.deepEqual((await loadTaskOverrides(pool)).get("read_image"), { runner: "claude", model: "sonnet" });
      await assert.rejects(pool.query("UPDATE control_plane.model_task_settings SET fallbacks = $1::jsonb WHERE task = 'read_image'", [JSON.stringify([1, 2, 3, 4])]), /fallbacks_check/);
    });

    test("the list shows every functionality: editable ones with their chain, the rest with where they are set, and what last served each", async () => {
      const app = appWith();
      const s = await freshOwner(app, "dror");
      await pool.query(
        `INSERT INTO control_plane.model_usage_events (id, service, provider, model, outcome, used_fallback, occurred_at) VALUES
         ($1, 'relay.judge', 'openrouter', 'vendor/old', 'ok', false, now() - interval '2 hours'),
         ($2, 'relay.judge', 'claude', 'haiku', 'ok', true, now() - interval '1 minute'),
         ($3, 'companion', 'openai-codex', 'gpt-6.2-astra', 'ok', false, now() - interval '5 minutes')`,
        [`usg_${randomBytes(12).toString("hex")}`, `usg_${randomBytes(12).toString("hex")}`, `usg_${randomBytes(12).toString("hex")}`]);
      const body = (await send(app, "GET", "/v1/owner/models/functions", asSession(s))).json() as {
        maxChain: number; recommended: unknown; runners: Array<{ id: string }>;
        functions: Array<{ task: string; group: string; editable: boolean; where: string | null; chain: unknown; source: string; allowedRunners: string[]; warning: string | null; lastServed: { provider: string; model: string; usedFallback: boolean } | null }>;
      };
      assert.equal(body.maxChain, 4);
      assert.deepEqual(body.recommended, chain);
      assert.deepEqual(body.runners.map((r) => r.id), ["claude", "codex", "openrouter", "hermes"]);
      const by = new Map(body.functions.map((f) => [f.task, f]));
      assert.deepEqual(body.functions.filter((f) => f.editable).map((f) => f.task), ["interpret", "extract_intake", "extract_itinerary", "read_image", "group_judge"]);
      assert.deepEqual(body.functions.filter((f) => !f.editable).map((f) => f.task), ["plan_review", "companion", "companion_delegation", "interview_agent", "extract_agent", "fleet_monitor"]);
      for (const f of body.functions) assert.equal(Boolean(f.where), !f.editable, `${f.task}: a row is editable or says where it is set`);
      assert.deepEqual(by.get("read_image")!.allowedRunners.sort(), ["claude", "openrouter"]);
      assert.deepEqual(by.get("group_judge")!.lastServed && { ...by.get("group_judge")!.lastServed, at: undefined }, { provider: "claude", model: "haiku", usedFallback: true, at: undefined });
      assert.equal(by.get("companion")!.lastServed!.model, "gpt-6.2-astra");
      assert.match(by.get("companion")!.where!, /anthropic claude-sonnet-5-5, then openai-codex gpt-6-luna, then openrouter anthropic\/claude-haiku-5\.5/);
      assert.deepEqual({ chain: by.get("plan_review")!.chain, source: by.get("plan_review")!.source }, { chain: [{ runner: "claude", model: "opus" }], source: "environment" });
      assert.ok(by.get("interpret")!.warning, "the interview row carries its warning");
      assert.equal(by.get("extract_intake")!.source, "unknown", "no relay report yet");
    });
  });

  // ── AC-10: the relay's side ────────────────────────────────────────────────────

  describe("the relay picks it up (AC-10)", () => {
    test("a saved credential is in the relay's binding environment at the next poll, and its report reaches the page without the value", async () => {
      logLines.length = 0;
      const app = appWith();
      const s = await freshOwner(app, "dror");
      await send(app, "PUT", CRED("openrouter"), asSession(s), { value: MARKER });
      await send(app, "PUT", "/v1/owner/models/functions/extract_intake", asSession(s), { chain: [{ runner: "openrouter", model: "vendor/a" }, { runner: "openrouter", model: "vendor/b" }] });

      const relayLog: string[] = [];
      const sync = modelSettingsSync(pool, store, (line) => relayLog.push(line), { HOME: "/nonexistent-home", CLAUDE_CODE_OAUTH_TOKEN: "env-token" });
      const built: string[] = [];
      const stub = { describe: () => ({ provider: "openrouter", model: "env/default" }), run: async () => ({ ok: false as const, reason: "FAILED" as const, attempts: 1, ms: 0 }) };
      const runner = switchableRunner(stub, (_task, entry) => { built.push(`${entry.model}:${sync.env().OPENROUTER_API_KEY === MARKER}`); return sync.env().OPENROUTER_API_KEY ? stub : undefined; });
      const hooks = sync.hooks(runner, () => stub);
      await hooks.before();
      assert.equal(sync.env().OPENROUTER_API_KEY, MARKER);
      runner.apply(await loadTaskOverrides(pool));
      await hooks.after();
      assert.deepEqual(built, ["vendor/a:true", "vendor/b:true"], "every entry of the chain was built under the saved key");

      const stored = await readRuntimeReport(pool, "relay");
      assert.deepEqual(stored!.report.providers, {
        anthropic: { available: false, source: "none" }, openrouter: { available: true, source: "saved" },
        claude_cli: { available: true, source: "environment" }, codex_cli: { available: false, source: "none" },
      });
      assert.deepEqual(stored!.report.tasks.extract_intake, { runner: "openrouter", model: "vendor/a", fallbacks: [{ runner: "openrouter", model: "vendor/b" }], source: "saved" });
      assert.deepEqual(stored!.report.tasks.interpret, { runner: "openrouter", model: "env/default", fallbacks: [], source: "environment" });

      const providers = ((await send(app, "GET", "/v1/owner/models/providers", asSession(s))).json() as { providers: Array<{ id: string; source: string; status: { available: boolean; source: string } | null }> }).providers;
      const seen = Object.fromEntries(providers.map((p) => [p.id, `${p.source}/${p.status?.available}/${p.status?.source}`]));
      assert.deepEqual(seen, { anthropic: "none/false/none", openrouter: "saved/true/saved", claude_cli: "environment/true/environment", codex_cli: "none/false/none" });
      const functions = ((await send(app, "GET", "/v1/owner/models/functions", asSession(s))).json() as { functions: Array<{ task: string; source: string; chain: unknown }> }).functions;
      assert.deepEqual(functions.find((f) => f.task === "interpret"), { ...functions.find((f) => f.task === "interpret")!, source: "environment", chain: [{ runner: "openrouter", model: "env/default" }] });

      // Removed in the dashboard: the next poll drops it, and the environment's serves again.
      await send(app, "DELETE", CRED("openrouter"), asSession(s));
      await hooks.before();
      assert.equal(sync.env().OPENROUTER_API_KEY, undefined);

      const everything = [...relayLog, JSON.stringify((await pool.query("SELECT * FROM control_plane.model_runtime_reports")).rows)].join("\n");
      assert.ok(!everything.includes(MARKER.slice(0, 12)) && !everything.includes(MARKER.slice(-12)));
      assert.ok(relayLog.some((line) => line.includes("relay.model_credentials_applied") && line.includes("OPENROUTER_API_KEY")), "the relay says which variable it applied");
    });

    test("a saved chain the relay cannot build is flagged on the page once the relay has had time to pick it up", async () => {
      const app = appWith();
      const s = await freshOwner(app, "dror");
      await send(app, "PUT", "/v1/owner/models/functions/interpret", asSession(s), { chain: [{ runner: "openrouter", model: "vendor/a" }] });
      const read = async () => ((await send(app, "GET", "/v1/owner/models/functions", asSession(s))).json() as { functions: Array<{ task: string; warning: string | null }> }).functions.find((f) => f.task === "interpret")!.warning;
      const report = JSON.stringify({ providers: {}, tasks: { interpret: { runner: "claude", model: "opus", fallbacks: [], source: "environment" } } });
      await pool.query("INSERT INTO control_plane.model_runtime_reports (reporter, report, reported_at) VALUES ('relay', $1::jsonb, now())", [report]);
      assert.doesNotMatch(String(await read()), /not running this chain/, "inside the pick-up window the page does not cry wolf");
      await pool.query("UPDATE control_plane.model_runtime_reports SET reported_at = now() + interval '5 minutes'");
      assert.match(String(await read()), /not running this chain/);
      // A report row is data: a runner that is not one of ours, or a model that is not shaped like one, is not shown (boundary review F9).
      const hostile = JSON.stringify({ providers: { anthropic: { available: "<b>", source: "<b>pwn</b>" } }, tasks: { extract_intake: { runner: "<img src=x onerror=alert(2)>", model: "m", fallbacks: [], source: "environment" }, read_image: { runner: "claude", model: "<script>", fallbacks: [], source: "environment" } } });
      await pool.query("UPDATE control_plane.model_runtime_reports SET report = $1::jsonb", [hostile]);
      const shown = await send(app, "GET", "/v1/owner/models/functions", asSession(s));
      assert.ok(!shown.body.includes("<img") && !shown.body.includes("<script>"), shown.body.slice(0, 200));
      const providersShown = await send(app, "GET", "/v1/owner/models/providers", asSession(s));
      assert.ok(!providersShown.body.includes("<b>"));
      // The same for a Hermes path in a report, and for a saved row the `/model` command (a looser check) could have written.
      await pool.query("UPDATE control_plane.model_runtime_reports SET report = $1::jsonb", [JSON.stringify({ providers: {}, tasks: { extract_itinerary: { runner: "hermes", model: "a/../../HOSTILE", fallbacks: [], source: "environment" } } })]);
      await pool.query("INSERT INTO control_plane.model_task_settings (task, runner, model, fallbacks, changed_by) VALUES ('read_image', 'claude', '<script>HOSTILE</script>', $1::jsonb, $2)", [JSON.stringify([{ runner: "hermes", model: "../../HOSTILE" }]), `sha256:${"c".repeat(64)}`]);
      const shaped = await send(app, "GET", "/v1/owner/models/functions", asSession(s));
      assert.ok(!shaped.body.includes("HOSTILE"), "an unshaped entry is not shown as it was written");
      const image = (shaped.json() as { functions: Array<{ task: string; chain: unknown }> }).functions.find((f) => f.task === "read_image")!;
      assert.deepEqual(image.chain, [{ runner: "claude", model: "unreadable" }, { runner: "hermes", model: "unreadable" }]);
      const running = JSON.stringify({ providers: {}, tasks: { interpret: { runner: "openrouter", model: "vendor/a", fallbacks: [], source: "saved" } } });
      await pool.query("UPDATE control_plane.model_runtime_reports SET report = $1::jsonb", [running]);
      assert.doesNotMatch(String(await read()), /not running this chain/);
    });
  });
});
