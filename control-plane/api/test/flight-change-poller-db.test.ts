import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { after, before, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { setFeatureSwitch } from "../src/feature-switches.js";
import { applyMigrations } from "../src/migrations.js";
import { dispatchPendingTripNotifications } from "../src/outbox-dispatcher.js";
import type { NotificationAdapter } from "../src/signup.js";
import { MAX_CHANGE_AGE_MS, pollFlightChangesOnce, type FlightChangePollerDeps } from "../src/flight-change-poller.js";
import { bindGroup, seedTrip } from "./support/plan-change-site.js";
import { testDatabaseUrl, testPool } from "./support/test-database.js";

// The flight line's trigger (docs/specs/sprint-9/x-flight-status-watch.md, AC-15 to AC-20). A stand-in for the runtime gateway answers
// the one route the poller reads, from `answer`; the clock is injected. Not the plan-change tests' stub site: that one answers a
// different route.
const databaseUrl = testDatabaseUrl();
const skip = !databaseUrl;
const migrationsDir = fileURLToPath(new URL("../../db/migrations/", import.meta.url));
const KEY = "test-exchange-key-not-a-real-one";
const GROUP = "-1001000000021";
const at = (iso: string) => new Date(iso);
const min = 60_000;

let pool: pg.Pool;
let gateway: Server;
let origin = "";
let tripId: string;
let clock: Date;
let logs: string[];
let requests: Array<{ url: string; key: string | undefined }>;
let answer: Record<string, unknown>;
let status = 200;

const change = (id: number, over: Record<string, unknown> = {}) => ({
  id, flight_key: "2026-12-02|LY8801", flight_name: "LY 8801 TLV → ATH", identifier: "LY8801", date_from: "2026-12-02", kind: "gate_origin",
  previous: "B12", current: "B42", observed_at: new Date(clock.getTime() - 5 * min).toISOString(), origin_code: "TLV", destination_code: "ATH",
  origin_tz: "Asia/Jerusalem", destination_tz: "Europe/Athens", effective_departure: "2026-12-02T09:00:00.000Z", effective_arrival: "2026-12-02T12:30:00.000Z", ...over,
});
const site = (last: number, changes: Array<Record<string, unknown>> = [], over: Record<string, unknown> = {}) => {
  answer = { last_change_id: last, flight_status_check: true, flight_group_report: true, flight_gate_report: true, time_zone: "Europe/Paris", language: "en", today: "2026-12-02", now_local: "10:00", changes, changes_omitted: 0, ...over };
};

const deps = (over: Partial<FlightChangePollerDeps> = {}): FlightChangePollerDeps => ({
  db: pool, exchangeKey: KEY, runtimeOrigin: origin, upstreamHostSuffixes: ["localhost"], now: () => clock, log: (line) => logs.push(line), ...over,
});
const tick = () => pollFlightChangesOnce(deps());
const outbox = async () => (await pool.query<{ state: string; target: string | null; recipient: string | null; payload: { flight: { name: string }; changes: Array<{ kind: string }> }; dedupe_key: string }>(
  "SELECT state, target, recipient, payload, dedupe_key FROM control_plane.notification_outbox WHERE notification_type = 'trip_flight_changed' ORDER BY created_at, id",
)).rows;
const cursor = async () => (await pool.query<{ last_change_id: number; last_sent_at: Date | null }>(
  "SELECT last_change_id, last_sent_at FROM control_plane.flight_change_cursors WHERE trip_id = $1", [tripId],
)).rows[0] ?? null;

describe("the flight line's trigger", { skip }, () => {
  before(async () => {
    gateway = createServer((req, res) => {
      requests.push({ url: req.url ?? "", key: req.headers["x-api-key"] as string | undefined });
      if (req.headers["x-api-key"] !== KEY) { res.writeHead(401); return res.end("{}"); }
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(answer));
    });
    await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", () => resolve()));
    origin = `http://127.0.0.1:${(gateway.address() as { port: number }).port}`;
    pool = testPool();
    const client = await pool.connect();
    try {
      await client.query("DROP SCHEMA IF EXISTS control_plane CASCADE");
      await client.query("DROP TABLE IF EXISTS public.control_plane_schema_migrations");
      await applyMigrations(client, migrationsDir);
    } finally { client.release(); }
  });
  after(async () => {
    await new Promise<void>((resolve) => { gateway.closeAllConnections(); gateway.close(() => resolve()); });
    const client = await pool.connect();
    try {
      await client.query("DROP SCHEMA IF EXISTS control_plane CASCADE");
      await client.query("DROP TABLE IF EXISTS public.control_plane_schema_migrations");
    } finally { client.release(); await pool.end(); }
  });
  beforeEach(async () => {
    await pool.query("TRUNCATE control_plane.notification_outbox, control_plane.flight_change_cursors, control_plane.telegram_chat_bindings, control_plane.runtime_routes, control_plane.jobs, control_plane.plans, control_plane.feature_switch_settings, control_plane.trips CASCADE");
    tripId = await seedTrip(pool, "flight-test", "http://localhost:9");
    await bindGroup(pool, tripId, GROUP);
    const on = await setFeatureSwitch(pool, { switch: "flight_status_watch", enabled: true, scope: "trip", trip: tripId, live: true, by: "test" });
    assert.equal(on.ok, true);
    clock = at("2026-12-02T08:00:00Z");
    logs = [];
    requests = [];
    status = 200;
    site(0);
  });

  test("AC-15: first sight stores the newest change id and sends nothing, however many changes the site holds; the first ask has no since", async () => {
    site(7, [change(5), change(6), change(7)]);
    assert.deepEqual(await tick(), { polled: 1, enqueued: 0, failed: 0 });
    assert.equal((await cursor())?.last_change_id, 7);
    assert.deepEqual(await outbox(), []);
    assert.equal(requests[0]!.url, `/internal/t/${tripId}/flight-changes`);
    assert.equal(requests[0]!.key, KEY);
  });

  test("AC-16: new changes are ONE targeted row per flight, in the cursor's transaction; the same poll again writes nothing", async () => {
    await tick();
    site(3, [change(1), change(2, { kind: "departure_time", previous: "2026-12-02T09:00:00.000Z", current: "2026-12-02T09:40:00.000Z" }), change(3, { flight_key: "2026-12-02|DL496", flight_name: "DL 496", identifier: "DL496" })]);
    const summary = await tick();
    assert.deepEqual(summary, { polled: 1, enqueued: 1, failed: 0 });
    const rows = await outbox();
    assert.equal(rows.length, 2, "two flights, two messages");
    assert.deepEqual(rows.map((r) => r.target), ["trip_group", "trip_group"]);
    assert.deepEqual(rows.map((r) => r.recipient), [null, null], "the chat is never named: the dispatcher resolves it");
    const first = rows.find((r) => r.payload.flight.name === "LY 8801 TLV → ATH")!;
    assert.deepEqual(first.payload.changes.map((c) => c.kind), ["gate_origin", "departure_time"]);
    assert.match(first.dedupe_key, new RegExp(`^flight-change:${tripId}:2026-12-02\\|LY8801:2#`));
    assert.equal((await cursor())?.last_change_id, 3);
    assert.equal(requests.at(-1)!.url, `/internal/t/${tripId}/flight-changes?since=0`);
    assert.deepEqual(await tick(), { polled: 1, enqueued: 0, failed: 0 });
    assert.equal((await outbox()).length, 2);
  });

  test("AC-17: with the group line or the check off, the cursor moves and nothing is written; turning it back on starts from then", async () => {
    await tick();
    site(2, [change(1), change(2)], { flight_group_report: false });
    await tick();
    assert.deepEqual(await outbox(), []);
    assert.equal((await cursor())?.last_change_id, 2);
    site(3, [change(1), change(2), change(3)].slice(2));
    await tick();
    assert.equal((await outbox()).length, 1, "only what happened after it was turned back on");
    site(4, [change(4)], { flight_status_check: false });
    await tick();
    assert.equal((await outbox()).length, 1);
    assert.equal((await cursor())?.last_change_id, 4);
  });

  test("AC-18: a change more than two hours old, or on a flight that landed over an hour ago, is not sent, and the cursor moves past it", async () => {
    await tick();
    const old = new Date(clock.getTime() - MAX_CHANGE_AGE_MS - min).toISOString();
    site(2, [change(1, { observed_at: old }), change(2, { flight_key: "2026-12-02|XX1", effective_arrival: new Date(clock.getTime() - 61 * min).toISOString() })]);
    assert.deepEqual(await tick(), { polled: 1, enqueued: 0, failed: 0 });
    assert.deepEqual(await outbox(), []);
    assert.equal((await cursor())?.last_change_id, 2);
  });

  test("AC-19: with the switch off, or no open Telegram group, the trip is not polled and its cursor is deleted", async () => {
    await tick();
    assert.notEqual(await cursor(), null);
    await setFeatureSwitch(pool, { switch: "flight_status_watch", enabled: false, scope: "trip", trip: tripId, live: true, by: "test" });
    requests.length = 0;
    assert.deepEqual(await tick(), { polled: 0, enqueued: 0, failed: 0 });
    assert.equal(await cursor(), null);
    assert.deepEqual(requests, []);
    await setFeatureSwitch(pool, { switch: "flight_status_watch", enabled: true, scope: "trip", trip: tripId, live: true, by: "test" });
    await pool.query("UPDATE control_plane.telegram_chat_bindings SET closed_at = now(), closed_reason = 'left_group' WHERE trip_id = $1", [tripId]);
    assert.deepEqual(await tick(), { polled: 0, enqueued: 0, failed: 0 });
  });

  test("a switch read that fails is not 'off': no cursor is deleted that tick", async () => {
    await tick();
    const summary = await pollFlightChangesOnce(deps({ switchOn: async () => { throw new Error("db down"); } }));
    assert.equal(summary.polled, 0);
    assert.notEqual(await cursor(), null);
    assert.ok(logs.some((l) => l.includes("flight_change_poll.cleanup_skipped")));
  });

  test("AC-20: the key goes to the gateway only, the site is not contacted, and a failure does not move the cursor", async () => {
    await tick();
    status = 502;
    site(5, [change(5)]);
    assert.deepEqual(await tick(), { polled: 1, enqueued: 0, failed: 1 });
    assert.equal((await cursor())?.last_change_id, 0);
    assert.ok(logs.some((l) => l.includes("SITE_HTTP_502")));
    status = 200;
    assert.deepEqual(await tick(), { polled: 1, enqueued: 1, failed: 0 });
    assert.ok(requests.every((r) => r.key === KEY));
  });

  test("a body that is not the contract is refused whole, and one bad entry is dropped on its own", async () => {
    await tick();
    answer = { nonsense: true };
    assert.equal((await tick()).failed, 1);
    site(2, [change(1), { id: 2, kind: "seat_number" }]);
    assert.deepEqual(await tick(), { polled: 1, enqueued: 1, failed: 0 });
    assert.ok(logs.some((l) => l.includes("flight_change_poll.entries_dropped")));
  });

  test("a site whose ids start over (a restored database) says nothing and starts again from there", async () => {
    site(9, [change(9)]);
    await tick();
    site(2, [change(2)]);
    assert.deepEqual(await tick(), { polled: 1, enqueued: 0, failed: 0 });
    assert.equal((await cursor())?.last_change_id, 2);
  });

  test("AC-22: the real dispatcher words the row and sends it to the trip's own open group, once, in the trip's language", async () => {
    await tick();
    site(2, [change(1), change(2, { kind: "departure_time", previous: "2026-12-02T09:00:00.000Z", current: "2026-12-02T09:40:00.000Z" })], { language: "he" });
    await tick();
    const sent: Array<{ chatId: string; text: string }> = [];
    const adapter = {
      sendApprovalRequest: async () => {},
      sendMessage: async (params: { chatId: string; text: string }) => { sent.push({ chatId: params.chatId, text: params.text }); },
    } as unknown as NotificationAdapter;
    await dispatchPendingTripNotifications(pool, adapter, (line) => logs.push(line));
    await dispatchPendingTripNotifications(pool, adapter, (line) => logs.push(line));
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.chatId, GROUP);
    assert.equal(sent[0]!.text, "עדכון טיסה: LY 8801 TLV → ATH — יום רביעי, 2 בדצמבר\n• שער עלייה B42 (במקום B12)\n• המראה עכשיו ב-11:40 (במקום 11:00)");
    assert.equal((await outbox())[0]!.state, "sent");
  });

  test("only a time change, a cancellation or a diversion reaches the group by default; gate, terminal and baggage need the organizer's third switch", async () => {
    await tick();
    const time = { kind: "departure_time", previous: "2026-12-02T09:00:00.000Z", current: "2026-12-02T09:40:00.000Z" };
    site(3, [change(1), change(2, { kind: "baggage_claim", previous: null, current: "4" }), change(3, time)], { flight_gate_report: false });
    await tick();
    const rows = await outbox();
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0]!.payload.changes.map((c) => c.kind), ["departure_time"], "the gate and the belt stay on the site");
    assert.equal((await cursor())?.last_change_id, 3);
    site(4, [change(4)], { flight_gate_report: false });
    await tick();
    assert.equal((await outbox()).length, 1, "a gate-only batch writes nothing, and the cursor still moves");
    assert.equal((await cursor())?.last_change_id, 4);
    site(5, [change(5)], { flight_gate_report: true });
    await tick();
    assert.equal((await outbox()).length, 2, "with the third switch on, the gate goes too");
  });
});
