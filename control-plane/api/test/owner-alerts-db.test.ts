/**
 * Owner dashboard F6, budget and provider alerts over the owner API (docs/specs/sprint-10/x-owner-f6-provider-status-alerts.md, sections 4 to 6, 8, 9).
 *   AC-26    two evaluations on the same UTC day raise one alert and queue one notice; the notice names the subject by id and carries no credential,
 *            hint, slug, name or message text (the notice is worded and sent by the real outbox dispatcher).
 *   AC-F6-1  no route, audit row, log line or notice here carries a credential or a provider's response body.
 *   AC-F6-3  with both switches unset nothing is evaluated and nothing is queued.
 *   AC-F6-4  a cost alert over calls with unknown cost says how many calls are left out.
 * Also: the auth matrix of both routes, the thresholds (defaults, bounds, zero is off, audited), the Cost page's own cost, the 20-call floor, the
 * UTC day, no destination (written, "not sent"), the 14-day list.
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
import { dispatchPendingTripNotifications } from "../src/outbox-dispatcher.js";
import { createOwnerAccount } from "../src/owner-auth.js";
import { evaluateAlerts, startAlertLoop } from "../src/owner-alerts.js";
import { parseUsageQuery, usageReport } from "../src/owner-usage-queries.js";
import { totpCode } from "../src/owner-totp.js";
import type { NotificationAdapter } from "../src/signup.js";
import type { OwnerDependencies } from "../src/owner-routes.js";
import { testDatabaseUrl, testPool } from "./support/test-database.js";

const skip = !testDatabaseUrl();
const migrationsDir = fileURLToPath(new URL("../../db/migrations/", import.meta.url));
const HOST = "owner.example.test";
const ORIGIN = `https://${HOST}`;
const PASSWORD = "correct horse battery staple";
const suffix = randomBytes(4).toString("hex");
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
const T0 = 1_800_000_000_000; // 2027-01-15T08:00:00Z
let clock = T0;
const logLines: string[] = [];
const bodies: string[] = [];
const apps: Array<ReturnType<typeof buildApp>> = [];
function appWith(extra: Partial<OwnerDependencies> = {}) {
  const owner: OwnerDependencies = {
    db: pool, origin: ORIGIN, host: HOST, secureCookies: true, sessionTtlSeconds: 3600, log: (line) => logLines.push(line), now: () => clock,
    ...extra,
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
async function send(app: App, method: "GET" | "PUT" | "POST", url: string, headers: Record<string, string>, payload?: unknown) {
  const sent = { ...headers };
  if (payload === undefined) delete sent["content-type"];
  const response = await app.inject({ method, url, headers: sent, ...(payload !== undefined ? { payload: payload as object } : {}) });
  bodies.push(response.body);
  return response;
}

const MARKER = ["sk", "test", "F6ALERT", "do-not-leak", "7f3a9c"].join("-");
const NOTICES_CHAT = "-1009990001";
const OWNER_CHAT = "5550002";
const id = (prefix: string) => `${prefix}_${suffix}${randomBytes(6).toString("hex")}`;

async function ledger(row: { at: number | string; trip?: string | null; user?: string | null; provider?: string; model?: string; usd?: number | null; calls?: number; outcome?: string; fallback?: boolean; tokens?: [number, number]; service?: string }) {
  await pool.query(
    `INSERT INTO control_plane.model_usage_events
       (id, occurred_at, trip_id, user_id, service, provider, model, input_tokens, output_tokens, outcome, used_fallback, calls, reported_cost_usd, cost_source)
     VALUES ($1, $2, $3, $4, $14, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [
      `usg_${randomBytes(12).toString("hex")}`, new Date(row.at), row.trip ?? null, row.user ?? null, row.provider ?? "openrouter", row.model ?? "unpriced-model",
      row.tokens?.[0] ?? null, row.tokens?.[1] ?? null, row.outcome ?? "ok", row.fallback ?? false, row.calls ?? 1,
      row.usd ?? null, row.usd === null || row.usd === undefined ? null : "reported", row.service ?? "relay.interpret",
    ],
  );
}
const outboxRows = async () => (await pool.query("SELECT * FROM control_plane.notification_outbox WHERE notification_type = 'operator_owner_alert' ORDER BY created_at, id")).rows;
const alertRows = async () => (await pool.query("SELECT * FROM control_plane.owner_alerts ORDER BY kind, subject, day")).rows;
const evalDeps = (over: Partial<Parameters<typeof evaluateAlerts>[0]> = {}) => ({ db: pool, now: () => clock, recipientChatId: NOTICES_CHAT, log: (line: string) => logLines.push(line), ...over });
const sentMessages: Array<{ chatId: string; text: string }> = [];
const adapter = {
  async sendApprovalRequest() {},
  async sendMessage(p: { chatId: string; text: string }) { sentMessages.push({ chatId: p.chatId, text: p.text }); },
} as unknown as NotificationAdapter;
const dispatch = () => dispatchPendingTripNotifications(pool, adapter, (line) => logLines.push(line), { operatorNoticesChatId: NOTICES_CHAT });
const DAY = "2027-01-15";
const ALERTS = "/v1/owner/alerts";
const SETTINGS = "/v1/owner/alerts/settings";
const SAVED = { tripDailyUsd: 5, accountDailyUsd: 10, backupRatePercent: 20 };

describe("owner dashboard F6: budget and provider alerts", { skip: skip ? "no CONTROL_PLANE_TEST_DATABASE_URL" : false }, () => {
  let tripA: string; let userA: string;
  before(async () => {
    pool = testPool();
    const client = await pool.connect();
    try {
      await client.query("DROP SCHEMA IF EXISTS control_plane CASCADE");
      await client.query("DROP TABLE IF EXISTS public.control_plane_schema_migrations");
      await applyMigrations(client, migrationsDir);
    } finally { client.release(); }
  });
  after(async () => {
    for (const app of apps) await app.close().catch(() => {});
    await pool.end();
  });
  beforeEach(async () => {
    for (const table of ["owner_accounts", "model_provider_checks", "model_usage_events", "model_prices", "owner_alerts", "owner_alert_settings"]) {
      await pool.query(`DELETE FROM control_plane.${table}`);
    }
    await pool.query("DELETE FROM control_plane.notification_outbox WHERE notification_type = 'operator_owner_alert'");
    await pool.query("DELETE FROM control_plane.trips WHERE slug LIKE 'f6a-%'");
    await pool.query("DELETE FROM control_plane.users WHERE id LIKE $1", [`user_${suffix}%`]);
    tripA = id("trip"); userA = id("user");
    await pool.query("INSERT INTO control_plane.trips(id, slug, lifecycle_state, title) VALUES ($1, $2, 'active', 'Dana and Lee honeymoon in Kyoto')", [tripA, `f6a-japan-${suffix}`]);
    await pool.query("INSERT INTO control_plane.users(id, status, display_name, given_name) VALUES ($1, 'active', 'Dana Cohen', 'Dana')", [userA]);
    clock = T0; sentMessages.length = 0; logLines.length = 0; bodies.length = 0;
  });
  const at = (hhmm: string) => `${DAY}T${hhmm}:00Z`;

  test("the auth matrix: reads need a credential (a session or any key); thresholds need a session or an act key and, from a session, CSRF and our origin", async () => {
    const app = appWith();
    const s = await freshOwner(app, "dror");
    const readKey = await ownerKey(app, s, "read");
    const actKey = await ownerKey(app, s, "act");
    const wrongKey = `kok_${randomBytes(24).toString("hex")}`;
    for (const [method, url, payload] of [["GET", ALERTS, undefined], ["PUT", SETTINGS, SAVED]] as const) {
      const unknown = (await send(app, method, "/v1/owner/no-such-route", { host: "organizer.example.test" }, payload)).body;
      const elsewhere = await send(app, method, url, { host: "organizer.example.test", ...json }, payload);
      assert.equal(elsewhere.statusCode, 404, url);
      assert.equal(elsewhere.body.replace(url, "/v1/owner/no-such-route"), unknown, `${url}: another host is told what an unknown path is told`);
      assert.equal((await send(app, method, url, { host: HOST, cookie: s.cookies, "x-csrf-token": s.csrf, origin: ORIGIN, ...json }, payload)).statusCode, 404, `${url}: no owner vhost header`);
      for (const [who, headers] of [
        ["no credential", onHost(json)], ["a wrong owner key", onHost({ authorization: `Bearer ${wrongKey}`, ...json })],
        ["an organizer's session", onHost({ cookie: "kit_session=an-organizer-session", ...json })], ["the agent key", onHost({ "x-api-key": "the-agent-key", ...json })],
      ] as const) {
        const response = await send(app, method, url, headers, payload);
        assert.equal(response.statusCode, 401, `${url}: ${who}`);
        assert.deepEqual(response.json(), { error: "AUTHENTICATION_REQUIRED" });
      }
    }
    for (const [who, headers] of [["a read key", onHost({ authorization: `Bearer ${readKey}` })], ["an act key", onHost({ authorization: `Bearer ${actKey}` })], ["a session", onHost({ cookie: s.cookies })]] as const) {
      const response = await send(app, "GET", ALERTS, headers);
      assert.equal(response.statusCode, 200, `${who}: ${response.body}`);
      assert.equal(response.headers["cache-control"], "no-store");
    }
    const readPut = await send(app, "PUT", SETTINGS, onHost({ authorization: `Bearer ${readKey}`, ...json }), SAVED);
    assert.equal(readPut.statusCode, 403); assert.deepEqual(readPut.json(), { error: "INSUFFICIENT_SCOPE" });
    assert.deepEqual((await send(app, "GET", ALERTS, onHost({ authorization: `Bearer ${readKey}` }))).json().settings, { ...SAVED, changedAt: null, changedBy: null }, "a refused save changed nothing");
    assert.equal((await send(app, "PUT", SETTINGS, onHost({ cookie: s.cookies, ...json }), SAVED)).statusCode, 403, "a session with no CSRF header");
    assert.equal((await send(app, "PUT", SETTINGS, onHost({ cookie: s.cookies, "x-csrf-token": s.csrf, origin: "https://elsewhere.example.test", ...json }), SAVED)).statusCode, 403, "a foreign origin");
    assert.equal((await send(app, "PUT", SETTINGS, onHost({ authorization: `Bearer ${actKey}`, ...json }), SAVED)).statusCode, 200);
    assert.equal((await send(app, "PUT", SETTINGS, asSession(s), SAVED)).statusCode, 200);
  });

  test("thresholds: the recommended defaults until saved, then the saved ones; zero or null is off; out of bounds is 400 bad_threshold and changes nothing; every save is audited with numbers only", async () => {
    const app = appWith({ alerts: { enabled: true, destination: "notices_chat" } });
    const s = await freshOwner(app, "dror");
    const first = (await send(app, "GET", ALERTS, asSession(s))).json();
    assert.deepEqual(first, { enabled: true, destination: "notices_chat", settings: { ...SAVED, changedAt: null, changedBy: null }, alerts: [] });
    const saved = await send(app, "PUT", SETTINGS, asSession(s), { tripDailyUsd: 7.5, accountDailyUsd: 0, backupRatePercent: null });
    assert.equal(saved.statusCode, 200, saved.body);
    assert.deepEqual(saved.json().settings, { tripDailyUsd: 7.5, accountDailyUsd: null, backupRatePercent: null, changedAt: new Date(clock).toISOString(), changedBy: "dror" });
    assert.deepEqual((await send(app, "GET", ALERTS, asSession(s))).json().settings, saved.json().settings, "the same on the next read");
    for (const bad of [{ ...SAVED, tripDailyUsd: 10001 }, { ...SAVED, accountDailyUsd: -1 }, { ...SAVED, backupRatePercent: 101 }, { ...SAVED, tripDailyUsd: "5" }, { tripDailyUsd: 5 }, {}]) {
      const response = await send(app, "PUT", SETTINGS, asSession(s), bad);
      assert.equal(response.statusCode, 400, JSON.stringify(bad));
      assert.deepEqual(response.json(), { error: "bad_threshold" });
    }
    assert.deepEqual((await send(app, "GET", ALERTS, asSession(s))).json().settings, saved.json().settings, "a refused save changed nothing");
    const audit = await pool.query<{ evidence: J; target_ref: string }>("SELECT evidence, target_ref FROM control_plane.audit_events WHERE action = 'owner.alerts.settings' AND actor_ref = $1", [`owner:${s.ownerId}`]);
    assert.equal(audit.rows.length, 1, "one row, for the one save that succeeded");
    assert.equal(audit.rows[0]!.target_ref, "thresholds");
    assert.deepEqual(audit.rows[0]!.evidence, { via: "session", tripDailyUsd: 7.5, accountDailyUsd: 0, backupRatePercent: 0 });
  });

  test("AC-26: two evaluations on the same UTC day (and two at once) raise one alert and queue one notice; the notice, sent by the real dispatcher, names the trip by id and nothing else about it", async () => {
    await ledger({ at: at("06:00"), trip: tripA, user: userA, usd: 4.1, calls: 4 });
    await ledger({ at: at("07:00"), trip: tripA, user: userA, usd: 2.1, calls: 2 });
    await ledger({ at: at("07:30"), trip: tripA, user: userA, usd: null, calls: 3 });
    const [one, two] = await Promise.all([evaluateAlerts(evalDeps()), evaluateAlerts(evalDeps())]);
    assert.equal(one + two, 1, "two evaluations at once: exactly one of them raised it");
    // trip_cost raised once; account_cost (6.2 is under the account's 10) none.
    clock += 60_000;
    assert.equal(await evaluateAlerts(evalDeps()), 0, "a later pass the same day changes nothing");
    const rows = await alertRows();
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.kind, "trip_cost");
    assert.equal(rows[0]!.subject, tripA);
    assert.equal(Number(rows[0]!.value), 6.2);
    assert.equal(Number(rows[0]!.threshold), 5);
    assert.equal(Number(rows[0]!.unknown_cost_calls), 3);
    const outbox = await outboxRows();
    assert.equal(outbox.length, 1, "one notice queued");
    assert.equal(rows[0]!.outbox_id, outbox[0]!.id);
    assert.equal(outbox[0]!.trip_id, null, "it belongs to no trip row");
    assert.equal(outbox[0]!.state, "pending");
    // Before it is sent the list says queued; after the real dispatcher has sent it, sent.
    const app = appWith({ alerts: { enabled: true, destination: "notices_chat" } });
    const s = await freshOwner(app, "dror");
    assert.equal((await send(app, "GET", ALERTS, asSession(s))).json().alerts[0].sent, "queued");
    assert.equal(await dispatch(), 1);
    assert.equal(await dispatch(), 0, "sent once");
    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0]!.chatId, NOTICES_CHAT);
    const text = sentMessages[0]!.text;
    assert.match(text, new RegExp(`Trip ${tripA} cost \\$6\\.20`));
    assert.match(text, /UTC/);
    for (const leak of [`f6a-japan-${suffix}`, "honeymoon", "Kyoto", "Dana", "Cohen", userA, MARKER, "sk-"]) assert.ok(!text.includes(leak), `the notice carries ${leak}`);
    const listed = (await send(app, "GET", ALERTS, asSession(s))).json().alerts;
    assert.equal(listed.length, 1);
    assert.deepEqual(listed[0], { id: rows[0]!.id, kind: "trip_cost", subject: tripA, day: DAY, value: 6.2, threshold: 5, unknownCostCalls: 3, raisedAt: new Date(T0).toISOString(), sent: "sent", label: `f6a-japan-${suffix}` });
    assert.ok(listed[0].id.startsWith("alr_"));
  });

  test("AC-F6-4: a cost alert over calls with no known cost says how many are left out, in the row, the list and the notice", async () => {
    await ledger({ at: at("06:00"), trip: tripA, usd: 5.5, calls: 1 });
    await ledger({ at: at("06:10"), trip: tripA, usd: null, calls: 2 });
    await ledger({ at: at("06:20"), trip: tripA, usd: null, calls: 5 });
    await evaluateAlerts(evalDeps());
    assert.equal(await dispatch(), 1);
    assert.match(sentMessages[0]!.text, /7 calls have no known cost and are left out, so the real cost is at least \$5\.50\./);
    const app = appWith({ alerts: { enabled: true, destination: "notices_chat" } });
    const s = await freshOwner(app, "dror");
    assert.equal((await send(app, "GET", ALERTS, asSession(s))).json().alerts[0].unknownCostCalls, 7);
    // A trip whose every call has no cost has no figure and raises nothing: it is the Cost page's "unknown", not zero.
    await pool.query("DELETE FROM control_plane.owner_alerts"); await pool.query("DELETE FROM control_plane.model_usage_events");
    await ledger({ at: at("06:00"), trip: tripA, usd: null, calls: 50 });
    assert.equal(await evaluateAlerts(evalDeps()), 0);
  });

  test("the cost in an alert is the Cost page's: the same price table, a reported cost over a computed one, and the same count of calls left out", async () => {
    await pool.query("INSERT INTO control_plane.model_prices (provider, model, effective_from, input_usd_per_million, output_usd_per_million, set_by) VALUES ('openrouter', 'priced-model', $1, 10, 30, 'test')", [new Date("2027-01-01T00:00:00Z")]);
    await ledger({ at: at("01:00"), trip: tripA, model: "priced-model", tokens: [200_000, 100_000], calls: 1 }); // computed: 2 + 3 = 5.00
    await ledger({ at: at("02:00"), trip: tripA, model: "priced-model", tokens: [100_000, 0], usd: 1.5 }); // reported wins over the table
    await ledger({ at: at("03:00"), trip: tripA, model: "unpriced-model", tokens: [10, 10], calls: 4 }); // no price, no report: unknown
    const parsed = parseUsageQuery({ by: "trip", from: DAY, to: DAY, trip: tripA }, new Date(T0));
    assert.ok(parsed.ok);
    const page = await usageReport(pool, parsed.query);
    await evaluateAlerts(evalDeps());
    const row = (await alertRows())[0]!;
    assert.equal(row.kind, "trip_cost");
    assert.equal(Number(row.value), Number(page.totals.costUsd), "the alert's figure is the page's");
    assert.equal(Number(row.value), 6.5);
    assert.equal(Number(row.unknown_cost_calls), page.totals.unpricedCalls);
    assert.equal(page.totals.unpricedCalls, 4);
  });

  test("an account's cost, a backup rate over enough calls, and a refused key (from the ledger, and from a check) each raise one alert of their own kind; a threshold that is off raises none", async () => {
    await ledger({ at: at("01:00"), user: userA, usd: 11, calls: 3 });
    await ledger({ at: at("01:10"), usd: 99, calls: 1 }); // no trip, no user: never an alert subject
    for (let i = 0; i < 19; i++) await ledger({ at: at("02:00"), provider: "openrouter", fallback: i < 6 });
    await ledger({ at: at("02:10"), provider: "claude", outcome: "unauthorized", calls: 2 });
    await pool.query("INSERT INTO control_plane.model_provider_checks (provider, outcome, checked_at, asked_by) VALUES ('anthropic', 'rejected', $1, 'daily'), ('openrouter', 'accepted', $1, 'daily')", [new Date(T0 - 1000)]);
    // 3 + 1 + 19 + 2 = 25 calls; backups 6 of 25 = 24 percent, over 20.
    assert.equal(await evaluateAlerts(evalDeps()), 3);
    const rows = await alertRows();
    assert.deepEqual(rows.map((r) => `${r.kind}:${r.subject}`).sort(), [`account_cost:${userA}`, "backup_rate:fleet", "credential_refused:anthropic"].sort());
    const backup = rows.find((r) => r.kind === "backup_rate")!;
    assert.equal(Number(backup.value), 24); assert.equal(Number(backup.threshold), 20);
    const refused = rows.find((r) => r.kind === "credential_refused")!;
    assert.equal(Number(refused.value), 3, "two refused calls and one refused check");
    assert.equal(refused.threshold, null);
    await dispatch();
    const texts = sentMessages.map((m) => m.text).join("\n---\n");
    assert.match(texts, new RegExp(`Account ${userA} cost \\$11\\.00`));
    assert.match(texts, /24% of 25 calls .*over the 20% limit/);
    assert.match(texts, /Anthropic refused its key \(UTC day/);
    for (const leak of ["Dana", "Cohen", MARKER]) assert.ok(!texts.includes(leak), `the notices carry ${leak}`);
    // The floor: 19 calls in the day (17 and the two below), all on a backup, is not an alert; a threshold that is off raises nothing.
    await pool.query("DELETE FROM control_plane.owner_alerts"); await pool.query("DELETE FROM control_plane.model_usage_events"); await pool.query("DELETE FROM control_plane.model_provider_checks");
    for (let i = 0; i < 17; i++) await ledger({ at: at("02:00"), fallback: true });
    await ledger({ at: at("01:00"), user: userA, usd: 11 });
    await ledger({ at: at("01:00"), trip: tripA, usd: 11 });
    assert.equal(await evaluateAlerts(evalDeps()), 2, "the account and the trip, not the 17 calls");
    await pool.query("DELETE FROM control_plane.owner_alerts");
    await pool.query("INSERT INTO control_plane.owner_alert_settings (singleton, trip_daily_usd, account_daily_usd, backup_rate_percent, changed_by) VALUES (true, NULL, NULL, NULL, 'x')");
    await ledger({ at: at("02:00"), fallback: true });
    assert.equal(await evaluateAlerts(evalDeps()), 0, "all three switched off: nothing");
  });

  test("the UTC day: a pass after midnight counts only that day's calls and raises its own alert; the day before is not counted again", async () => {
    await ledger({ at: at("23:00"), trip: tripA, usd: 6 });
    clock = Date.parse(at("23:59"));
    assert.equal(await evaluateAlerts(evalDeps()), 1);
    clock = Date.parse(at("23:59")) + 2 * 60_000; // 00:01 on the 16th
    assert.equal(await evaluateAlerts(evalDeps()), 0, "yesterday's 6 dollars are not today's");
    await ledger({ at: "2027-01-16T00:00:30Z", trip: tripA, usd: 5.5 });
    assert.equal(await evaluateAlerts(evalDeps()), 1);
    assert.deepEqual((await alertRows()).map((r) => Number(r.value)).sort(), [5.5, 6]);
    assert.equal((await outboxRows()).length, 2);
  });

  test("boundary review M-1 and M-2: a provider name a sidecar reported never stalls the pass, never raises or forges an alert, and never reaches a notice", async () => {
    await ledger({ at: at("01:00"), trip: tripA, usd: 6 });
    // What an organizer's own interview token can write: any provider string in the ledger's pattern, any outcome, any fallback flag.
    for (const provider of ["constructor", "tostring", "valueof", "kinerary-keys.evil.example", "call-dana-972541234567", "claude", "openrouter", "fleet"]) {
      await ledger({ at: at("02:00"), service: "interview", provider, outcome: "unauthorized" });
    }
    for (let i = 0; i < 30; i++) await ledger({ at: at("02:05"), service: "interview", provider: "claude", fallback: true });
    // A relay row under a name nobody chose here: counted nowhere as an alert either.
    await ledger({ at: at("02:10"), provider: "some-new-runner", outcome: "unauthorized" });
    assert.equal(await evaluateAlerts(evalDeps()), 1, "the trip's cost, and nothing the sidecar said");
    assert.deepEqual((await alertRows()).map((r) => `${r.kind}:${r.subject}`), [`trip_cost:${tripA}`]);
    await dispatch();
    const texts = sentMessages.map((m) => m.text).join("\n---\n");
    for (const leak of ["evil.example", "call-dana", "constructor", "some-new-runner", "refused its key", "Backup model alert"]) assert.ok(!texts.includes(leak), `the notices carry ${leak}`);
    assert.ok(!logLines.some((line) => line.includes("evaluate_failed")), "the pass did not fail");
  });

  test("boundary review L-4: a limit crossed just before midnight UTC is raised by the first pass of the next day, for the day it happened, once", async () => {
    await ledger({ at: at("23:58"), trip: tripA, usd: 6 });
    clock = Date.parse(at("23:59")) + 2 * 60_000; // 00:01 on the 16th; no pass ran between 23:58 and midnight
    assert.equal(await evaluateAlerts(evalDeps()), 1);
    const rows = await alertRows();
    assert.equal(rows.length, 1);
    assert.equal(new Date(rows[0]!.day).toISOString().slice(0, 10) === DAY || String(rows[0]!.day).includes("15"), true, "raised for the 15th");
    assert.equal(await evaluateAlerts(evalDeps()), 0, "and only once");
    clock = Date.parse(at("23:59")) + 30 * 60_000; // 00:29: the carry-over is closed
    await pool.query("DELETE FROM control_plane.owner_alerts");
    assert.equal(await evaluateAlerts(evalDeps()), 0, "half an hour in, the day before is no longer looked at");
  });

  test("no destination: the alert is written, nothing is queued, and the list says it was not sent", async () => {
    await ledger({ at: at("06:00"), trip: tripA, usd: 6 });
    assert.equal(await evaluateAlerts(evalDeps({ recipientChatId: undefined })), 1);
    assert.equal((await outboxRows()).length, 0);
    assert.equal((await alertRows())[0]!.outbox_id, null);
    const app = appWith({ alerts: { enabled: true, destination: "none" } });
    const s = await freshOwner(app, "dror");
    const body = (await send(app, "GET", ALERTS, asSession(s))).json();
    assert.equal(body.destination, "none");
    assert.equal(body.alerts[0].sent, "not_sent");
    // With only the super-admin's chat, the notice follows the row's own recipient.
    await pool.query("DELETE FROM control_plane.owner_alerts");
    await evaluateAlerts(evalDeps({ recipientChatId: OWNER_CHAT }));
    await pool.query("UPDATE control_plane.notification_outbox SET state = 'skipped' WHERE notification_type = 'operator_owner_alert'");
    assert.equal((await send(app, "GET", ALERTS, asSession(s))).json().alerts[0].sent, "not_sent", "a skipped or failed notice is not a sent one");
    await pool.query("DELETE FROM control_plane.owner_alerts"); await pool.query("DELETE FROM control_plane.notification_outbox WHERE notification_type = 'operator_owner_alert'");
    await evaluateAlerts(evalDeps({ recipientChatId: OWNER_CHAT }));
    assert.equal(await dispatchPendingTripNotifications(pool, adapter, () => {}, {}), 1, "no notices chat configured");
    assert.equal(sentMessages.at(-1)!.chatId, OWNER_CHAT);
  });

  test("AC-F6-3: both switches unset: nothing is evaluated and nothing is queued, however far over the limits; thresholds can still be saved and the list says alerts are off", async () => {
    await ledger({ at: at("06:00"), trip: tripA, usd: 600 });
    assert.equal(startAlertLoop({ env: {}, db: pool, now: () => clock, recipientChatId: NOTICES_CHAT, log: (line) => logLines.push(line) }), null);
    assert.equal(startAlertLoop({ env: { OWNER_ALERTS_ENABLED: "0" }, db: pool, now: () => clock, recipientChatId: NOTICES_CHAT }), null);
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.deepEqual(await alertRows(), []);
    assert.deepEqual(await outboxRows(), []);
    const app = appWith();
    const s = await freshOwner(app, "dror");
    const saved = await send(app, "PUT", SETTINGS, asSession(s), { tripDailyUsd: 1, accountDailyUsd: null, backupRatePercent: 50 });
    assert.equal(saved.statusCode, 200);
    assert.equal(saved.json().enabled, false);
    assert.equal(saved.json().destination, "none");
    assert.equal((await alertRows()).length, 0, "saving a threshold evaluates nothing");
    // The loop at "1": evaluates at once, with the thresholds saved above.
    const timer = startAlertLoop({ env: { OWNER_ALERTS_ENABLED: "1" }, db: pool, now: () => clock, recipientChatId: NOTICES_CHAT, log: (line) => logLines.push(line), intervalMs: 3_600_000 });
    assert.ok(timer);
    try {
      for (let i = 0; i < 100 && (await alertRows()).length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal((await alertRows()).length, 1);
    } finally { clearInterval(timer!); }
  });

  test("a failed pass is logged with a code and no text, the loop survives, and the next pass runs", async () => {
    let calls = 0;
    const flaky = new Proxy(pool, {
      get(target, prop, receiver) {
        if (prop === "query") return () => { calls++; if (calls === 1) throw Object.assign(new Error(`boom ${MARKER}`), { code: "ECONNRESET" }); return (target.query as J)("SELECT 1"); };
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as pg.Pool;
    const timer = startAlertLoop({ env: { OWNER_ALERTS_ENABLED: "1" }, db: flaky, now: () => clock, log: (line) => logLines.push(line), intervalMs: 30 });
    try {
      for (let i = 0; i < 100 && calls < 4; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    } finally { clearInterval(timer!); }
    const failed = logLines.filter((line) => line.includes("owner_alerts.evaluate_failed"));
    assert.ok(failed.length >= 1 && failed[0]!.includes("ECONNRESET"));
    assert.ok(!logLines.join("\n").includes(MARKER));
    assert.ok(calls > 1, "a later pass ran");
  });

  test("the list is the last 14 UTC days, newest first, at most 200; a day outside it is not shown", async () => {
    const insert = (day: string, subject: string, raised: string) => pool.query(
      "INSERT INTO control_plane.owner_alerts (id, kind, subject, day, value, threshold, raised_at) VALUES ($1, 'trip_cost', $2, $3::date, 6, 5, $4)",
      [`alr_${randomBytes(12).toString("hex")}`, subject, day, raised]);
    await insert("2027-01-15", "trip_today00001", "2027-01-15T07:00:00Z");
    await insert("2027-01-15", "trip_today00002", "2027-01-15T07:30:00Z");
    await insert("2027-01-02", "trip_oldest0001", "2027-01-02T07:00:00Z"); // the 14th day back, inside
    await insert("2027-01-01", "trip_toooold001", "2027-01-01T07:00:00Z"); // outside
    const app = appWith({ alerts: { enabled: true, destination: "owner_chat" } });
    const s = await freshOwner(app, "dror");
    const body = (await send(app, "GET", ALERTS, asSession(s))).json();
    assert.equal(body.destination, "owner_chat");
    assert.deepEqual(body.alerts.map((a: J) => a.subject), ["trip_today00002", "trip_today00001", "trip_oldest0001"]);
    assert.ok(body.alerts.every((a: J) => a.sent === "not_sent"), "no notice was ever queued for these");
    for (let i = 0; i < 205; i++) await insert("2027-01-14", `trip_bulk${String(i).padStart(5, "0")}`, "2027-01-14T07:00:00Z");
    assert.equal((await send(app, "GET", ALERTS, asSession(s))).json().alerts.length, 200);
  });

  test("AC-F6-1: no response, audit row, log line or notice here carries a credential or a provider's response body", async () => {
    await ledger({ at: at("06:00"), trip: tripA, usd: 6 });
    await pool.query("INSERT INTO control_plane.model_provider_checks (provider, outcome, checked_at, asked_by) VALUES ('anthropic', 'rejected', $1, 'owner')", [new Date(T0 - 1000)]);
    const app = appWith({ alerts: { enabled: true, destination: "notices_chat" }, providerChecksEnabled: true });
    const s = await freshOwner(app, "dror");
    await evaluateAlerts(evalDeps());
    await dispatch();
    await send(app, "PUT", SETTINGS, asSession(s), SAVED);
    await send(app, "GET", ALERTS, asSession(s));
    await send(app, "GET", "/v1/owner/models/status", asSession(s));
    const haystack = [
      ...bodies, ...logLines, ...sentMessages.map((m) => m.text), JSON.stringify(await alertRows()), JSON.stringify(await outboxRows()),
      JSON.stringify((await pool.query("SELECT * FROM control_plane.audit_events WHERE actor_ref = $1", [`owner:${s.ownerId}`])).rows),
    ].join("\n");
    assert.ok(!haystack.includes(MARKER));
    assert.doesNotMatch(haystack, /sk-(ant|or|test)/);
    assert.ok(sentMessages.length >= 2, "the checks above looked at real notices");
  });
});
