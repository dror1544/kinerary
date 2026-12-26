/**
 * Owner dashboard F6, provider status over the owner API (docs/specs/sprint-10/x-owner-f6-provider-status-alerts.md, sections 4, 5.1, 5.2, 8, 9).
 *   AC-25    a ledger row that is `unauthorized` or `rate_limited` is that provider's last failure on the next read, with no other process involved.
 *   AC-F6-1  no response, audit row, log line, table or fake-provider echo carries the credential, a part of it, or a provider's response body.
 *   AC-F6-2  "Check now" is refused for a read key and an act key, and stores nothing (no provider call, no row, no audit row).
 *   AC-F6-3  with the switch unset the daily check starts nothing (the pure half is owner-provider-status.test.ts).
 * Also: the auth matrix of both routes, the 30-second rule, 503 without the store, credit for OpenRouter only, and a daily check that a restart does not repeat.
 * Test credentials are built at run time: a source literal that looks like a key is refused by the commit hook's secret scan.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { buildApp } from "../src/app.js";
import { validateArchitectureProfile } from "../src/config.js";
import { applyMigrations } from "../src/migrations.js";
import { modelCredentialStore, writeRuntimeReport, type ModelCredentialStore } from "../src/model-credentials.js";
import { createOwnerAccount } from "../src/owner-auth.js";
import { runDailyChecks, startProviderCheckLoop } from "../src/owner-provider-status.js";
import { totpCode } from "../src/owner-totp.js";
import { credentialKeyFromSecret } from "../src/photo-credentials.js";
import type { OwnerDependencies } from "../src/owner-routes.js";
import { testDatabaseUrl, testPool } from "./support/test-database.js";

const skip = !testDatabaseUrl();
const migrationsDir = fileURLToPath(new URL("../../db/migrations/", import.meta.url));
const HOST = "owner.example.test";
const ORIGIN = `https://${HOST}`;
const PASSWORD = "correct horse battery staple";
const suffix = randomBytes(4).toString("hex");
const MARKER = ["sk", "test", "F6MARKER", "do-not-leak", "7f3a9c"].join("-");
const OR_MARKER = ["sk", "or", "v1", "F6MARKER", "5d1e8b"].join("-");
const ECHO = "PROVIDER-BODY-ECHO-must-never-be-kept";
const KEY = credentialKeyFromSecret(randomBytes(32).toString("base64"));
const profile = validateArchitectureProfile({
  version: 1, environment: "test", public_api: { bind_host: "127.0.0.1", port: 4310 },
  worker: { queue: "postgres", health_bind_host: "127.0.0.1", health_port: 4311 },
  database: { connection_secret_ref: "env://CONTROL_PLANE_DATABASE_URL" },
  adapters: { compute: "fake", ingress: "fake", agent_runtime: "fake", messaging: "fake", secrets: "fake" },
  test_resources: { enabled: false },
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type J = any;
let pool: pg.Pool;
let store: ModelCredentialStore;
const T0 = 1_800_000_000_000; // 2027-01-15T08:00:00Z
let clock = T0;
const logLines: string[] = [];
const bodies: string[] = [];
let anthropicStatus = 200;
let openrouterStatus = 200;
let openrouterBody: unknown = { data: { label: ECHO, limit: 50, limit_remaining: 12.4, usage: 37.6 } };
const providerCalls: Array<{ url: string; headers: string }> = [];
const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
  providerCalls.push({ url: String(url), headers: JSON.stringify(init?.headers ?? {}) });
  if (String(url).includes("anthropic")) return new Response(JSON.stringify({ echo: ECHO }), { status: anthropicStatus });
  return new Response(JSON.stringify(openrouterBody), { status: openrouterStatus });
}) as typeof fetch;

const apps: Array<ReturnType<typeof buildApp>> = [];
function appWith(models: OwnerDependencies["models"] | "default" = "default", extra: Partial<OwnerDependencies> = {}) {
  const owner: OwnerDependencies = {
    db: pool, origin: ORIGIN, host: HOST, secureCookies: true, sessionTtlSeconds: 3600, log: (line) => logLines.push(line), now: () => clock,
    models: models === "default" ? { credentials: store, fetch: fakeFetch } : models, ...extra,
  };
  const app = buildApp(profile, { owner, log: (line: string) => logLines.push(line) });
  apps.push(app);
  return app;
}
type App = ReturnType<typeof appWith>;
const onHost = (extra: Record<string, string> = {}) => ({ host: HOST, "x-kinerary-owner-vhost": "1", ...extra });
const json = { "content-type": "application/json" };
interface Session { ownerId: string; cookies: string; csrf: string }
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
    ownerId: id.rows[0]!.id,
    cookies: `kit_owner_session=${encodeURIComponent(set.kit_owner_session!)}; kit_owner_csrf=${encodeURIComponent(set.kit_owner_csrf!)}`, csrf: set.kit_owner_csrf!,
  };
}
const asSession = (s: Session, extra: Record<string, string> = {}) => onHost({ cookie: s.cookies, "x-csrf-token": s.csrf, origin: ORIGIN, ...json, ...extra });
async function ownerKey(app: App, s: Session, scope: "read" | "act"): Promise<string> {
  const made = await app.inject({ method: "POST", url: "/v1/owner/keys", headers: asSession(s), payload: { name: `k-${scope}`, scope } });
  assert.equal(made.statusCode, 201, made.body);
  return (made.json() as { secret: string }).secret;
}
async function send(app: App, method: "GET" | "POST", url: string, headers: Record<string, string>) {
  const sent = { ...headers };
  delete sent["content-type"];
  const response = await app.inject({ method, url, headers: sent });
  bodies.push(response.body);
  return response;
}
async function ledger(row: { at: number; provider: string | null; outcome?: string; fallback?: boolean; calls?: number; service?: string }) {
  await pool.query(
    `INSERT INTO control_plane.model_usage_events (id, occurred_at, service, provider, model, outcome, used_fallback, calls)
     VALUES ($1, $2, $3, $4, 'some-model', $5, $6, $7)`,
    [`usg_${randomBytes(12).toString("hex")}`, new Date(row.at), row.service ?? "relay.interpret", row.provider, row.outcome ?? "ok", row.fallback ?? false, row.calls ?? 1],
  );
}
const STATUS = "/v1/owner/models/status";
const CHECK = "/v1/owner/models/status/check";
const providerOf = (body: J, id: string): J => body.providers.find((p: J) => p.id === id);
const checkRows = async () => (await pool.query("SELECT * FROM control_plane.model_provider_checks ORDER BY provider")).rows;

describe("owner dashboard F6: provider status", { skip: skip ? "no CONTROL_PLANE_TEST_DATABASE_URL" : false }, () => {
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
    for (const table of ["owner_accounts", "model_provider_credentials", "model_provider_checks", "model_usage_events", "model_runtime_reports", "owner_alerts", "owner_alert_settings"]) {
      await pool.query(`DELETE FROM control_plane.${table}`);
    }
    anthropicStatus = 200; openrouterStatus = 200;
    openrouterBody = { data: { label: ECHO, limit: 50, limit_remaining: 12.4, usage: 37.6 } };
    providerCalls.length = 0; clock = T0;
  });

  test("the auth matrix: no credential, a wrong key, another host and an organizer's session are refused; a read key, an act key and a session read; a check needs a person", async () => {
    const app = appWith();
    const s = await freshOwner(app, "dror");
    const readKey = await ownerKey(app, s, "read");
    const actKey = await ownerKey(app, s, "act");
    const wrongKey = `kok_${randomBytes(24).toString("hex")}`;
    for (const [method, url] of [["GET", STATUS], ["POST", CHECK]] as const) {
      const unknown = (await send(app, method, "/v1/owner/no-such-route", { host: "organizer.example.test" })).body;
      const elsewhere = await send(app, method, url, { host: "organizer.example.test" });
      assert.equal(elsewhere.statusCode, 404, url);
      assert.equal(elsewhere.body.replace(url, "/v1/owner/no-such-route"), unknown, `${url}: another host is told what an unknown path is told`);
      assert.equal((await send(app, method, url, { host: HOST, cookie: s.cookies, "x-csrf-token": s.csrf, origin: ORIGIN })).statusCode, 404, `${url}: no owner vhost header`);
      for (const [who, headers] of [
        ["no credential", onHost()], ["a wrong owner key", onHost({ authorization: `Bearer ${wrongKey}` })],
        ["an organizer's session", onHost({ cookie: "kit_session=an-organizer-session" })], ["the agent key", onHost({ "x-api-key": "the-agent-key" })],
      ] as const) {
        const response = await send(app, method, url, headers);
        assert.equal(response.statusCode, 401, `${url}: ${who}`);
        assert.deepEqual(response.json(), { error: "AUTHENTICATION_REQUIRED" });
      }
    }
    for (const [who, headers] of [["a read key", onHost({ authorization: `Bearer ${readKey}` })], ["an act key", onHost({ authorization: `Bearer ${actKey}` })], ["a session", onHost({ cookie: s.cookies })]] as const) {
      const response = await send(app, "GET", STATUS, headers);
      assert.equal(response.statusCode, 200, `status: ${who}: ${response.body}`);
      assert.equal(response.headers["cache-control"], "no-store");
    }
    // "Check now": a session, with its CSRF header and our own origin. Nothing else.
    assert.equal((await send(app, "POST", CHECK, onHost({ authorization: `Bearer ${readKey}` }))).statusCode, 403);
    assert.equal((await send(app, "POST", CHECK, onHost({ authorization: `Bearer ${actKey}` }))).statusCode, 403);
    assert.equal((await send(app, "POST", CHECK, onHost({ cookie: s.cookies }))).statusCode, 403, "a session with no CSRF header");
    assert.equal((await send(app, "POST", CHECK, onHost({ cookie: s.cookies, "x-csrf-token": s.csrf, origin: "https://elsewhere.example.test" }))).statusCode, 403, "a foreign origin");
    assert.equal((await send(app, "POST", CHECK, asSession(s))).statusCode, 200);
  });

  test("AC-F6-2: a read key and an act key are refused 'Check now' and nothing is stored: no provider call, no check row, no audit row", async () => {
    await store.set("anthropic", MARKER, "ownr_x");
    const app = appWith();
    const s = await freshOwner(app, "dror");
    const readKey = await ownerKey(app, s, "read");
    const actKey = await ownerKey(app, s, "act");
    providerCalls.length = 0;
    for (const key of [readKey, actKey]) {
      const response = await send(app, "POST", CHECK, onHost({ authorization: `Bearer ${key}` }));
      assert.equal(response.statusCode, 403);
      assert.deepEqual(response.json(), { error: "SESSION_REQUIRED" });
    }
    assert.equal(providerCalls.length, 0, "no credential was unsealed or sent anywhere");
    assert.deepEqual(await checkRows(), []);
    assert.equal(Number((await pool.query("SELECT count(*) AS n FROM control_plane.audit_events WHERE action = 'owner.models.check' AND actor_ref = $1", [`owner:${s.ownerId}`])).rows[0]!.n), 0);
  });

  test("boundary review M-1, M-2 and L-3: a provider name a sidecar reported is never listed or counted under its own name, a prototype key breaks nothing, and at most ten unknown providers are listed", async () => {
    const app = appWith();
    const s = await freshOwner(app, "dror");
    const at = (minutesAgo: number) => clock - minutesAgo * 60_000;
    for (const provider of ["constructor", "tostring", "valueof", "kinerary-keys.evil.example"]) {
      await ledger({ at: at(5), provider, outcome: "unauthorized", service: "interview" });
    }
    await ledger({ at: at(6), provider: "claude", outcome: "unauthorized", service: "interview", fallback: true }); // even under a known name a sidecar's word is not a card fact
    await ledger({ at: at(7), provider: "constructor", outcome: "ok", service: "relay.interpret" }); // a relay row under an odd name: listed, as text
    for (let i = 0; i < 14; i++) await ledger({ at: at(8), provider: `runner-${String(i).padStart(2, "0")}`, outcome: "ok", service: "relay.interpret", calls: i + 1 });
    const res = await send(app, "GET", STATUS, asSession(s));
    assert.equal(res.statusCode, 200);
    const body = res.json() as { providers: Array<{ id: unknown; label: unknown; known: boolean; lastDay: { calls: number } }> };
    for (const p of body.providers) { assert.equal(typeof p.id, "string"); assert.equal(typeof p.label, "string"); }
    assert.ok(!res.body.includes("evil.example"), "the sidecar's string is not served");
    assert.equal(providerOf(body, "anthropic").lastDay.calls, 0);
    assert.equal(providerOf(body, "anthropic").lastFailure, null);
    const unknown = body.providers.filter((p) => !p.known);
    assert.equal(unknown.length, 10, "the ten busiest, not all fifteen");
    assert.ok(!unknown.some((p) => p.id === "runner-00"), "the quietest are the ones left out");
  });

  test("AC-25: an `unauthorized` or `rate_limited` ledger row is that provider's last failure on the next read, with no other process involved", async () => {
    const app = appWith();
    const s = await freshOwner(app, "dror");
    const at = (minutesAgo: number) => clock - minutesAgo * 60_000;
    await ledger({ at: at(300), provider: "claude", outcome: "unauthorized", service: "relay.extract" });
    await ledger({ at: at(41), provider: "claude", outcome: "rate_limited", service: "relay.interpret" });
    await ledger({ at: at(10), provider: "claude", outcome: "ok" });
    await ledger({ at: at(20), provider: "openrouter", outcome: "unauthorized", service: "relay.judge" });
    const body = (await send(app, "GET", STATUS, asSession(s))).json();
    assert.deepEqual(providerOf(body, "anthropic").lastFailure, { outcome: "rate_limited", at: new Date(at(41)).toISOString(), service: "relay.interpret" }, "the LATEST call that was not ok");
    assert.deepEqual(providerOf(body, "openrouter").lastFailure, { outcome: "unauthorized", at: new Date(at(20)).toISOString(), service: "relay.judge" });
    assert.equal(providerOf(body, "claude_cli").lastFailure, null);
    assert.equal(providerOf(body, "codex_cli").lastFailure, null);
    // A failure that happens after the read is on the next read.
    await ledger({ at: at(1), provider: "claude", outcome: "unauthorized", service: "relay.vision" });
    const next = (await send(app, "GET", STATUS, asSession(s))).json();
    assert.deepEqual(providerOf(next, "anthropic").lastFailure, { outcome: "unauthorized", at: new Date(at(1)).toISOString(), service: "relay.vision" });
  });

  test("the 24-hour counts, the backup rate, a failure older than a day (still the last failure, not in the day), and a ledger provider the catalogue does not know", async () => {
    const app = appWith();
    const s = await freshOwner(app, "dror");
    const h = (hoursAgo: number) => clock - hoursAgo * 3_600_000;
    await ledger({ at: h(1), provider: "claude", calls: 400 });
    await ledger({ at: h(2), provider: "claude", fallback: true, calls: 9 });
    await ledger({ at: h(3), provider: "claude", outcome: "timed_out", calls: 3 });
    await ledger({ at: h(30), provider: "claude", outcome: "upstream_error", calls: 50 });
    await ledger({ at: h(1), provider: "hermes", calls: 2 });
    await ledger({ at: h(2), provider: "hermes", outcome: "failed", service: "companion" });
    const body = (await send(app, "GET", STATUS, asSession(s))).json();
    assert.equal(body.checksEnabled, false);
    assert.equal(body.generatedAt, new Date(clock).toISOString());
    assert.deepEqual(providerOf(body, "anthropic").lastDay, { calls: 412, failed: 3, backupCalls: 9, backupRate: 0.0218 });
    assert.equal(providerOf(body, "anthropic").lastFailure.outcome, "timed_out");
    assert.deepEqual(providerOf(body, "openrouter").lastDay, { calls: 0, failed: 0, backupCalls: 0, backupRate: null });
    const unknown = providerOf(body, "hermes");
    assert.equal(unknown.known, false);
    assert.equal(unknown.label, "hermes");
    assert.deepEqual(unknown.credential, { configured: false, source: "unknown" });
    assert.equal(unknown.check, null); assert.equal(unknown.credit, null);
    assert.deepEqual(unknown.lastDay, { calls: 3, failed: 1, backupCalls: 0, backupRate: 0 });
    assert.deepEqual(body.providers.map((p: J) => p.id), ["anthropic", "openrouter", "claude_cli", "codex_cli", "hermes"], "the catalogue's four, in its order, then the unknown ones");
    assert.ok(providerOf(body, "anthropic").known);
  });

  test("credential.source: saved when a credential is saved, else what the relay reported, else unknown (never a value)", async () => {
    await store.set("anthropic", MARKER, "ownr_x");
    await writeRuntimeReport(pool, "relay", { providers: { openrouter: { available: true, source: "environment" }, claude_cli: { available: false, source: "none" } }, tasks: {} });
    const app = appWith();
    const s = await freshOwner(app, "dror");
    const body = (await send(app, "GET", STATUS, asSession(s))).json();
    assert.deepEqual(providerOf(body, "anthropic").credential, { configured: true, source: "saved" });
    assert.deepEqual(providerOf(body, "openrouter").credential, { configured: true, source: "environment" });
    assert.deepEqual(providerOf(body, "claude_cli").credential, { configured: false, source: "none" });
    assert.deepEqual(providerOf(body, "codex_cli").credential, { configured: false, source: "unknown" });
  });

  test("'Check now': every saved credential is checked, the answer is the status body, the audit row carries a count and no outcome; the 30-second rule; then it works again", async () => {
    await store.set("anthropic", MARKER, "ownr_x");
    await store.set("openrouter", OR_MARKER, "ownr_x");
    await store.set("claude_cli", `${MARKER}-cli`, "ownr_x");
    const app = appWith();
    const s = await freshOwner(app, "dror");
    const first = await send(app, "POST", CHECK, asSession(s));
    assert.equal(first.statusCode, 200, first.body);
    const body = first.json();
    assert.deepEqual(providerOf(body, "anthropic").check, { outcome: "accepted", checkedAt: new Date(clock).toISOString(), by: "owner" });
    assert.deepEqual(providerOf(body, "openrouter").check, { outcome: "accepted", checkedAt: new Date(clock).toISOString(), by: "owner" });
    assert.deepEqual(providerOf(body, "claude_cli").check, { outcome: "not_checkable", checkedAt: new Date(clock).toISOString(), by: "owner" });
    assert.deepEqual(providerOf(body, "openrouter").credit, { remainingUsd: 12.4, checkedAt: new Date(clock).toISOString() }, "OpenRouter documents a key endpoint");
    assert.equal(providerOf(body, "anthropic").credit, null, "no other provider is asked for credit");
    assert.equal(providerOf(body, "codex_cli").check, null);
    assert.ok(providerCalls.every((c) => c.url.startsWith("https://api.anthropic.com/") || c.url === "https://openrouter.ai/api/v1/key"), "only the two documented endpoints are ever called");
    const audit = await pool.query<{ target_ref: string; evidence: J; actor_ref: string }>("SELECT target_ref, evidence, actor_ref FROM control_plane.audit_events WHERE action = 'owner.models.check' AND actor_ref = $1", [`owner:${s.ownerId}`]);
    assert.equal(audit.rows.length, 1, "the audit row exists");
    assert.equal(audit.rows[0]!.target_ref, "providers");
    assert.deepEqual(audit.rows[0]!.evidence, { via: "session", checked: 3, failed: false });
    // Too soon: nothing is asked of a provider.
    const calls = providerCalls.length;
    clock += 29_000;
    const soon = await send(app, "POST", CHECK, asSession(s));
    assert.equal(soon.statusCode, 429);
    assert.deepEqual(soon.json(), { error: "too_soon" });
    assert.equal(providerCalls.length, calls);
    clock += 2_000;
    assert.equal((await send(app, "POST", CHECK, asSession(s))).statusCode, 200);
    assert.ok(providerCalls.length > calls);
  });

  test("a refused key is `rejected`, an unreachable provider `unreachable`; an unlimited OpenRouter key has no credit; a removed credential shows no check", async () => {
    await store.set("anthropic", MARKER, "ownr_x");
    await store.set("openrouter", OR_MARKER, "ownr_x");
    anthropicStatus = 401;
    openrouterBody = { data: { limit: null, limit_remaining: null } };
    const app = appWith();
    const s = await freshOwner(app, "dror");
    let body = (await send(app, "POST", CHECK, asSession(s))).json();
    assert.equal(providerOf(body, "anthropic").check.outcome, "rejected");
    assert.equal(providerOf(body, "openrouter").check.outcome, "accepted");
    assert.equal(providerOf(body, "openrouter").credit, null);
    anthropicStatus = 503;
    clock += 60_000;
    body = (await send(app, "POST", CHECK, asSession(s))).json();
    assert.equal(providerOf(body, "anthropic").check.outcome, "unreachable");
    await store.remove("anthropic");
    body = (await send(app, "GET", STATUS, asSession(s))).json();
    assert.equal(providerOf(body, "anthropic").check, null, "a credential that is gone has no check to show");
  });

  test("without the credential store: 503 {error: unavailable}, nothing stored, nothing sent; the status still answers from the ledger", async () => {
    const app = appWith({});
    const s = await freshOwner(app, "dror");
    const response = await send(app, "POST", CHECK, asSession(s));
    assert.equal(response.statusCode, 503);
    assert.deepEqual(response.json(), { error: "unavailable" });
    assert.deepEqual(await checkRows(), []);
    assert.equal(providerCalls.length, 0);
    assert.equal((await send(app, "GET", STATUS, asSession(s))).statusCode, 200);
  });

  test("the daily check: once per UTC day per credential, not repeated by a restart, and again the next day", async () => {
    await store.set("anthropic", MARKER, "ownr_x");
    await store.set("openrouter", OR_MARKER, "ownr_x");
    const deps = () => ({ db: pool, credentials: modelCredentialStore(pool, KEY), fetch: fakeFetch, now: () => clock, log: (line: string) => logLines.push(line) });
    assert.equal(await runDailyChecks(deps()), 2);
    const calls = providerCalls.length;
    assert.ok(calls >= 2);
    assert.deepEqual((await checkRows()).map((r) => r.asked_by), ["daily", "daily"]);
    clock += 3 * 3_600_000; // later the same UTC day, a fresh store as after a restart
    assert.equal(await runDailyChecks(deps()), 0);
    assert.equal(providerCalls.length, calls, "no provider was asked again");
    // A check made by hand also counts as today's.
    clock += 24 * 3_600_000;
    await pool.query("UPDATE control_plane.model_provider_checks SET checked_at = $1, asked_by = 'owner' WHERE provider = 'anthropic'", [new Date(clock)]);
    assert.equal(await runDailyChecks(deps()), 1, "only openrouter was due");
    assert.deepEqual((await pool.query("SELECT provider FROM control_plane.model_provider_checks WHERE asked_by = 'daily' AND checked_at = $1", [new Date(clock)])).rows, [{ provider: "openrouter" }]);
  });

  test("AC-F6-3: with the switch unset nothing is checked; with it at 1 the loop checks at once and a failure is logged with a code and never thrown", async () => {
    await store.set("anthropic", MARKER, "ownr_x");
    assert.equal(startProviderCheckLoop({ env: {}, db: pool, credentials: store, fetch: fakeFetch, now: () => clock }), null);
    assert.equal(providerCalls.length, 0);
    assert.deepEqual(await checkRows(), []);
    const timer = startProviderCheckLoop({ env: { OWNER_PROVIDER_CHECKS_ENABLED: "1" }, db: pool, credentials: store, fetch: fakeFetch, now: () => clock, log: (line) => logLines.push(line), intervalMs: 3_600_000 });
    assert.ok(timer);
    try {
      for (let i = 0; i < 50 && (await checkRows()).length === 0; i++) await new Promise((r) => setTimeout(r, 20));
      assert.equal((await checkRows()).length, 1);
    } finally { clearInterval(timer!); }
    // A failing pass: the loop logs the code and survives.
    const failing = { list: async () => { throw Object.assign(new Error(`boom ${MARKER}`), { code: "ECONNRESET" }); } } as unknown as ModelCredentialStore;
    const timer2 = startProviderCheckLoop({ env: { OWNER_PROVIDER_CHECKS_ENABLED: "1" }, db: pool, credentials: failing, now: () => clock, log: (line) => logLines.push(line), intervalMs: 3_600_000 });
    try {
      for (let i = 0; i < 50 && !logLines.some((l) => l.includes("owner_provider_checks.failed")); i++) await new Promise((r) => setTimeout(r, 20));
      const line = logLines.find((l) => l.includes("owner_provider_checks.failed"))!;
      assert.ok(line.includes("ECONNRESET"));
    } finally { clearInterval(timer2!); }
  });

  test("AC-F6-1: no credential, part of one, or provider response body is in any response, audit row, log line, check row or request line of a command", async () => {
    await store.set("anthropic", MARKER, "ownr_x");
    await store.set("openrouter", OR_MARKER, "ownr_x");
    const app = appWith();
    const s = await freshOwner(app, "dror");
    await ledger({ at: clock - 1000, provider: "claude", outcome: "unauthorized" });
    anthropicStatus = 401;
    await send(app, "POST", CHECK, asSession(s));
    clock += 60_000;
    anthropicStatus = 200;
    await send(app, "POST", CHECK, asSession(s));
    await send(app, "GET", STATUS, asSession(s));
    const haystack = [
      ...bodies, ...logLines,
      JSON.stringify((await pool.query("SELECT * FROM control_plane.audit_events WHERE actor_ref = $1", [`owner:${s.ownerId}`])).rows),
      JSON.stringify(await checkRows()),
    ].join("\n");
    for (const secret of [MARKER, OR_MARKER, ECHO]) {
      assert.ok(!haystack.includes(secret), `${secret.slice(0, 8)}... is somewhere it must not be`);
      for (let i = 0; i + 8 <= secret.length - 4; i += 4) assert.ok(!haystack.includes(secret.slice(i, i + 8)), `a part of ${secret.slice(0, 8)}... is somewhere it must not be`);
    }
    // The only table the check writes holds outcome words and numbers.
    for (const row of await checkRows()) assert.deepEqual(Object.keys(row).sort(), ["asked_by", "checked_at", "credit_checked_at", "credit_remaining_usd", "outcome", "provider"]);
    // The provider was sent the credential (that is the check), but only in a header.
    assert.ok(providerCalls.some((c) => c.headers.includes(MARKER)));
  });
});
