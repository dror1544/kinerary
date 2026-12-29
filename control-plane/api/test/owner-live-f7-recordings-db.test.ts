/**
 * The relay's two health recordings for the owner (x-owner-f7-operations.md, sections 5 and 6), against a real database, and what the
 * Live page's answer shows of them over real HTTP: `health.documentStore`, `health.systemSendRefusals` and the `switch_changed` change.
 * Without a database (a write that throws, the connector's answer) see health-recordings.test.ts.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, test } from "node:test";
import type pg from "pg";
import { issueChatBindingCode } from "../src/chat-binding-codes.js";
import { startRelayHealthBeat } from "../src/owner-live-health.js";
import { HealthRecordings, setSystemSendRefusalSink } from "../src/relay/health-recordings.js";
import { setSystemSendPolicy, systemSendPolicy } from "../src/system-sends.js";
import { testDatabaseUrl } from "./support/test-database.js";
import { startLiveHarness, type LiveHarness } from "./support/owner-live-fixture.js";
import { mkTrip, freshDatabase } from "./support/whatsapp-fixture.js";
import { alias, dialGateway, startRelay, waTrip, waitFor } from "./support/whatsapp-relay-harness.js";

const SKIP = !testDatabaseUrl();

interface Health {
  relay: { status: string }; whatsappBridge: { status: string }; gateways: unknown; database: unknown; events: unknown;
  documentStore: { state: string; reason: string | null; at: string } | null;
  systemSendRefusals: { today: number; last7Days: number; byChannel: Array<{ channel: string; today: number; last7Days: number }> } | null;
}
const snapshot = async (h: LiveHarness) => {
  const answer = await h.get("/v1/owner/live/snapshot", h.asReadKey);
  assert.equal(answer.status, 200, answer.body);
  return { body: answer.body, json: JSON.parse(answer.body) as { health: Health; changes: Array<Record<string, unknown>> } };
};
const beatRelayRow = (pool: pg.Pool) => pool.query("INSERT INTO control_plane.relay_health (component, state, observed_at) VALUES ('relay', 'up', now()) ON CONFLICT (component) DO UPDATE SET observed_at = now()");
const settle = async () => { for (let i = 0; i < 12; i += 1) await new Promise((r) => setTimeout(r, 15)); };

describe("the Live page's health: the document store and the refused system sends", { skip: SKIP }, () => {
  let h: LiveHarness;
  before(async () => { h = await startLiveHarness(); });
  after(async () => { await h?.close(); });

  test("nothing recorded: the document store is null, the refusals are zeros (a real answer), and every existing field is where it was", async () => {
    const { json } = await snapshot(h);
    assert.equal(json.health.documentStore, null);
    assert.deepEqual(json.health.systemSendRefusals, { today: 0, last7Days: 0, byChannel: [] });
    assert.deepEqual(Object.keys(json.health).sort(), ["at", "database", "documentStore", "events", "gateways", "relay", "systemSendRefusals", "whatsappBridge"]);
    assert.equal(json.health.relay.status, "unknown");
  });

  test("AC-F7-3: a refused send adds one to that day's and channel's count; the answer counts today and the last seven UTC days, by channel", async () => {
    const recordings = new HealthRecordings(h.pool, () => {});
    recordings.systemSendRefused("whatsapp");
    recordings.systemSendRefused("whatsapp");
    recordings.systemSendRefused("telegram");
    recordings.systemSendRefused("not-a-service");
    await settle();
    const rows = await h.pool.query<{ day: string; channel: string; count: string }>("SELECT day::text, channel, count::text FROM control_plane.system_send_refusals ORDER BY channel");
    assert.deepEqual(rows.rows.map((r) => [r.channel, r.count]), [["other", "1"], ["telegram", "1"], ["whatsapp", "2"]]);
    const today = (await h.pool.query<{ d: string }>("SELECT (now() AT TIME ZONE 'utc')::date::text AS d")).rows[0]!.d;
    assert.ok(rows.rows.every((r) => r.day === today), "the UTC day, the database's own");

    // Older days: three days back is inside the seven, eight days back is not.
    await h.pool.query("INSERT INTO control_plane.system_send_refusals (day, channel, count) VALUES ((now() AT TIME ZONE 'utc')::date - 3, 'whatsapp', 5), ((now() AT TIME ZONE 'utc')::date - 6, 'web', 2), ((now() AT TIME ZONE 'utc')::date - 7, 'web', 40), ((now() AT TIME ZONE 'utc')::date - 8, 'telegram', 99)");
    const { json } = await snapshot(h);
    assert.deepEqual(json.health.systemSendRefusals, {
      today: 4, last7Days: 4 + 5 + 2,
      byChannel: [
        { channel: "telegram", today: 1, last7Days: 1 },
        { channel: "whatsapp", today: 2, last7Days: 7 },
        { channel: "web", today: 0, last7Days: 2 },
        { channel: "other", today: 1, last7Days: 1 },
      ],
    });
  });

  test("the document store's state arrives through the heartbeat, in codes; the check's detail (a path) never reaches the answer", async () => {
    const lines: string[] = [];
    const recordings = new HealthRecordings(h.pool, (l) => lines.push(l));
    recordings.noteDocumentStore({ ok: false, reason: "NO_MARKER", detail: "/srv/the-private-volume/.kinerary-document-store is missing" });
    await recordings.flushDocumentStore(); // no heartbeat row yet: nothing is created, the result is kept
    assert.equal((await h.pool.query("SELECT 1 FROM control_plane.relay_health WHERE component = 'relay'")).rowCount, 0, "an UPDATE never makes the relay look alive");
    assert.equal((await snapshot(h)).json.health.documentStore, null);

    // The heartbeat itself, with the recording riding it.
    const stop = startRelayHealthBeat(h.pool, { whatsappBridge: () => null }, (l) => lines.push(l), { intervalMs: 50, afterBeat: () => recordings.flushDocumentStore() });
    await waitFor(async () => (await snapshot(h)).json.health.documentStore !== null, 6000, "the state to be recorded").catch(() => undefined);
    stop();
    const { body, json } = await snapshot(h);
    assert.equal(json.health.relay.status === "ok" || json.health.relay.status === "stale", true);
    console.log(`EVIDENCE GET /v1/owner/live/snapshot (read key) -> health.documentStore=${JSON.stringify(json.health.documentStore)} health.systemSendRefusals=${JSON.stringify(json.health.systemSendRefusals)}`);
    assert.deepEqual(Object.keys(json.health.documentStore!).sort(), ["at", "reason", "state"]);
    assert.equal(json.health.documentStore!.state, "not_ready");
    assert.equal(json.health.documentStore!.reason, "NO_MARKER");
    assert.ok(!Number.isNaN(Date.parse(json.health.documentStore!.at)));
    assert.equal(/the-private-volume|kinerary-document-store|\/srv/.test(body), false, "no path in the answer");
    assert.deepEqual(lines.filter((l) => l.includes("failed") || l.includes("not_recorded")), []);

    recordings.noteDocumentStore({ ok: true, root: "/srv/the-private-volume" });
    await recordings.flushDocumentStore();
    const ready = (await snapshot(h)).json.health.documentStore!;
    assert.deepEqual([ready.state, ready.reason], ["ready", null]);
  });

  test("the stream's health frame carries both, and a value that is not a code is not shown", async () => {
    const stream = await h.stream();
    const frame = await stream.next((f) => f.event === "health");
    const health = frame.data as Health;
    assert.equal(health.documentStore?.state, "ready");
    assert.equal(health.systemSendRefusals?.today, 4);
    stream.close();
    await h.pool.query("UPDATE control_plane.relay_health SET document_store_state = 'ready', document_store_reason = NULL");
    // Constraints keep a bad word out of the table at all.
    await assert.rejects(h.pool.query("UPDATE control_plane.relay_health SET document_store_reason = '/srv/some/path'"), /check/);
    await assert.rejects(h.pool.query("INSERT INTO control_plane.system_send_refusals (day, channel, count) VALUES (current_date, 'a recipient name', 1)"), /check/);
    await assert.rejects(h.pool.query("INSERT INTO control_plane.system_send_refusals (day, channel, count) VALUES (current_date, 'whatsapp', -1)"), /check/);
  });
});

describe("the Live page's change: a feature switch changed", { skip: SKIP }, () => {
  let h: LiveHarness;
  before(async () => { h = await startLiveHarness(); });
  after(async () => { await h?.close(); });

  const history = (pool: pg.Pool, row: { switch: string; scope: "trip" | "all_trips" | "new_trips"; trip?: string; on: boolean }) => pool.query(
    "INSERT INTO control_plane.feature_switch_history (id, switch, scope, trip_id, old_enabled, new_enabled, changed_by) VALUES ($1, $2, $3, $4, NULL, $5, $6)",
    [`fsh_${randomBytes(8).toString("hex")}`, row.switch, row.scope, row.trip ?? null, row.on, `sha256:${randomBytes(32).toString("hex")}`],
  );

  test("each change appears once, in the existing envelope, with the switch, on/off, scope and the trip when it is a trip; never who changed it", async () => {
    const trip = await mkTrip(h.pool, { lifecycle: "ready_private" });
    const stream = await h.stream();
    await stream.next((f) => f.event === "hello");
    await history(h.pool, { switch: "web_chat", scope: "trip", trip, on: true });
    await history(h.pool, { switch: "web_chat", scope: "all_trips", on: false });
    await history(h.pool, { switch: "scheduled_messages", scope: "new_trips", on: true });
    await waitFor(() => stream.of("change").filter((f) => (f.data as { kind: string }).kind === "switch_changed").length >= 3, 8000, "three switch changes");
    await new Promise((r) => setTimeout(r, 800)); // two more reads: nothing may repeat
    const changes = stream.of("change").map((f) => f.data as Record<string, unknown>).filter((c) => c.kind === "switch_changed");
    assert.equal(changes.length, 3, JSON.stringify(changes));
    for (const c of changes) assert.deepEqual(Object.keys(c).sort(), ["at", "kind", "on", "scope", "switch", "trip"]);
    const by = Object.fromEntries(changes.map((c) => [c.scope as string, c]));
    console.log(`EVIDENCE stream change frames -> ${JSON.stringify(changes)}`);
    assert.deepEqual({ ...by.trip!, at: "" }, { kind: "switch_changed", at: "", trip, switch: "web_chat", on: true, scope: "trip" });
    assert.deepEqual({ ...by.all_trips!, at: "" }, { kind: "switch_changed", at: "", trip: null, switch: "web_chat", on: false, scope: "all_trips" });
    assert.deepEqual({ ...by.new_trips!, at: "" }, { kind: "switch_changed", at: "", trip: null, switch: "scheduled_messages", on: true, scope: "new_trips" });
    assert.equal(JSON.stringify(stream.of("change")).includes("sha256"), false, "the digest of who changed it is never selected");
    stream.close();

    // The snapshot's recent changes carry the same three, in the same shape.
    const { json, body } = await snapshot(h);
    assert.equal(json.changes.filter((c) => c.kind === "switch_changed").length, 3);
    assert.equal(body.includes("sha256"), false);
  });

  test("the snapshot names each trip that changed in the last day, active or not, and no quiet or retired one", async () => {
    const [switched, moved, quiet, retired] = [await mkTrip(h.pool, { lifecycle: "draft" }), await mkTrip(h.pool, { lifecycle: "draft" }), await mkTrip(h.pool, { lifecycle: "draft" }), await mkTrip(h.pool, { lifecycle: "draft" })];
    await h.pool.query("UPDATE control_plane.trips SET updated_at = now() - interval '3 days' WHERE id = ANY($1::text[])", [[switched, quiet]]);
    await h.pool.query("UPDATE control_plane.trips SET slug = 'retired-' || slug WHERE id = $1", [retired]);
    await history(h.pool, { switch: "web_chat", scope: "trip", trip: switched, on: true });
    await history(h.pool, { switch: "web_chat", scope: "trip", trip: retired, on: true });
    const { json, body } = await snapshot(h);
    const slugs = (json as unknown as { tripSlugs: Record<string, string> }).tripSlugs;
    const rows = await h.pool.query<{ id: string; slug: string; old: boolean }>("SELECT id, slug, updated_at < now() - interval '1 day' AS old FROM control_plane.trips");
    const row = (id: string) => rows.rows.find((r) => r.id === id)!;
    assert.equal(row(quiet).old, true, "the fixture's quiet trip is really old");
    assert.equal(slugs[switched], row(switched).slug, "named by a switch change");
    assert.equal(slugs[moved], row(moved).slug, "named because its row moved: the stream announces that as a lifecycle change");
    assert.deepEqual([quiet in slugs, retired in slugs, body.includes("retired-")], [false, false, false]);
  });
});

describe("an older database (no migration yet): the page still answers, the new fields are null, the relay's recordings stay quiet", { skip: SKIP }, () => {
  let h: LiveHarness;
  before(async () => { h = await startLiveHarness(); });
  after(async () => { await h?.close(); });

  test("columns and table dropped: the snapshot and the stream answer, every existing field is unchanged, the new ones are null", async () => {
    await beatRelayRow(h.pool);
    const before = (await snapshot(h)).json.health;
    assert.equal(before.relay.status, "ok");
    await h.pool.query("ALTER TABLE control_plane.relay_health DROP COLUMN document_store_state, DROP COLUMN document_store_reason, DROP COLUMN document_store_checked_at");
    await h.pool.query("DROP TABLE control_plane.system_send_refusals");
    const { json } = await snapshot(h);
    assert.equal(json.health.documentStore, null);
    assert.equal(json.health.systemSendRefusals, null);
    assert.equal(json.health.relay.status, "ok");
    assert.deepEqual({ ...json.health, at: "", documentStore: null, systemSendRefusals: null }, { ...before, at: "", documentStore: null, systemSendRefusals: null }, "the existing fields are what they were");
    const stream = await h.stream();
    const frame = await stream.next((f) => f.event === "health");
    assert.equal((frame.data as Health).systemSendRefusals, null);
    stream.close();
  });

  test("the relay's recordings meet 42703 and 42P01: ONE line per process, the heartbeat itself is unharmed", async () => {
    const lines: string[] = [];
    const recordings = new HealthRecordings(h.pool, (l) => lines.push(l));
    for (let i = 0; i < 10; i += 1) { recordings.systemSendRefused("whatsapp"); await settle(); }
    recordings.noteDocumentStore({ ok: false, reason: "MISSING", detail: "/x" });
    for (let i = 0; i < 4; i += 1) await recordings.flushDocumentStore();
    assert.equal(lines.filter((l) => l.includes("health_recording_schema_missing")).length, 1, lines.join("\n"));
    assert.equal(lines.length, 1, "nothing else is said");
    const beatLines: string[] = [];
    const stop = startRelayHealthBeat(h.pool, { whatsappBridge: () => null }, (l) => beatLines.push(l), { intervalMs: 40, afterBeat: () => recordings.flushDocumentStore() });
    await new Promise((r) => setTimeout(r, 300));
    stop();
    assert.deepEqual(beatLines, [], "the heartbeat did not fail and said nothing");
    assert.equal((await snapshot(h)).json.health.relay.status, "ok");
  });
});

// The WhatsApp loop's own refusal (an owner notice to a service that is off): counted where it is refused, and never a reason it changes.
describe("the WhatsApp loop: a notice refused because WhatsApp is off is counted, and a count that throws changes nothing", { skip: SKIP }, () => {
  let pool: pg.Pool;
  before(async () => { pool = await freshDatabase(); });
  after(async () => { setSystemSendRefusalSink(null); setSystemSendPolicy(systemSendPolicy({ telegram: true, web: true, whatsapp: true })); await pool?.end(); });

  const ALICE = "731852946107733@lid";
  const BOB = "731852946107744@lid";

  async function replacedOwnerNotice(sink: ((channel: string) => unknown) | null) {
    await pool.query("UPDATE control_plane.telegram_chat_bindings SET closed_at = now(), closed_reason = 'test_reset', transport_address = NULL, phone_last4 = NULL WHERE closed_at IS NULL");
    await pool.query("DELETE FROM control_plane.trip_person_links WHERE platform = 'whatsapp'");
    await pool.query("DELETE FROM control_plane.chat_binding_codes");
    const relay = await startRelay(pool);
    const trip = await waTrip(pool);
    const gateway = await dialGateway(relay.connector.address!, trip.profile);
    try {
      await waitFor(() => relay.connector.canReachProfile(trip.profile), 3000, "gateway connected");
      const first = await issueChatBindingCode(pool, { tripId: trip.tripId, userId: trip.ownerId, kind: "me" });
      assert.ok(first.ok);
      relay.fake.control.message({ chatId: ALICE, senderId: ALICE, text: first.code, messageId: "WAO1" });
      await relay.until("whatsapp.code_attempt", { ok: true, kind: "me" });
      // WhatsApp goes off for what the system starts; the owner's second number then replaces the first.
      setSystemSendPolicy(systemSendPolicy({ telegram: true, web: true, whatsapp: false }));
      setSystemSendRefusalSink(sink);
      const second = await issueChatBindingCode(pool, { tripId: trip.tripId, userId: trip.ownerId, kind: "me" });
      assert.ok(second.ok);
      relay.fake.control.message({ chatId: BOB, senderId: BOB, senderPhoneLast4: "7744", text: second.code, messageId: "WAO2" });
      await relay.until("whatsapp.code_attempt", { ok: true, kind: "me" }, 2);
      await relay.until("whatsapp.owner_notice", {}, 1);
      const sends = relay.fake.control.sent().filter((c) => c.kind === "send");
      return {
        toAlice: sends.filter((s) => s.chatId === alias.private(ALICE) || s.chatId === ALICE).length,
        total: sends.length,
        notice: relay.events("whatsapp.owner_notice").map((e) => e.channels),
        failed: relay.events("whatsapp.owner_notice_failed").map((e) => e.fallback),
      };
    } finally {
      setSystemSendRefusalSink(null);
      setSystemSendPolicy(systemSendPolicy({ telegram: true, web: true, whatsapp: true }));
      gateway.close();
      await relay.stop();
    }
  }

  test("the refusal reports `whatsapp`; with a sink that throws, or rejects, the notice falls back exactly as with none", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => { unhandled.push(e); };
    process.on("unhandledRejection", onUnhandled);
    try {
      const none = await replacedOwnerNotice(null);
      const told: string[] = [];
      const counting = await replacedOwnerNotice((c) => { told.push(c); });
      const throwing = await replacedOwnerNotice(() => { throw new Error("count exploded"); });
      const rejecting = await replacedOwnerNotice(() => Promise.reject(new Error("count rejected")));
      await settle();
      assert.ok(told.length >= 1 && told.every((c) => c === "whatsapp"), `the sink was told ${JSON.stringify(told)}`);
      assert.equal(none.toAlice, 1, "the first connection's own reply only: the replaced-number notice was refused, not sent");
      assert.ok(none.failed.includes("telegram"), "the notice moved to its fallback");
      for (const run of [counting, throwing, rejecting]) assert.deepEqual(run, none, "the outcome is the one with no recording at all");
      assert.deepEqual(unhandled, []);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
