import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { FakeNotificationAdapter } from "../src/adapters/notification.js";
import { setFeatureSwitch } from "../src/feature-switches.js";
import { applyMigrations } from "../src/migrations.js";
import { createOutboxWebTransport, outboxRequestId, plainRoomText, WEB_PASS_BUDGET_MS, type OutboxWebTransport } from "../src/outbox-web-transport.js";
import { dispatchPendingTripNotifications } from "../src/outbox-dispatcher.js";
import { audienceNoTransport, confirmAudience, enqueueTripMessage, resolveTripAudience, setOutboxTransports } from "../src/trip-audience.js";
import type { WebCall, WebRoomClient } from "../src/relay/web/client.js";
import { setSystemSendPolicy, systemSendPolicy } from "../src/system-sends.js";
import { testDatabaseUrl, testPool } from "./support/test-database.js";

// The web chat room as an outbox channel (docs/specs/sprint-9/x-system-send-channels.md, S2; C-5, C-6): who is in the audience by policy and transport,
// the dispatcher's web branch, and the transport itself.
const skip = !testDatabaseUrl();
const migrationsDir = fileURLToPath(new URL("../../db/migrations/", import.meta.url));
const uid = (p: string) => `${p}_${randomBytes(12).toString("hex")}`;
const hex32 = () => randomBytes(16).toString("hex");
const TG = "-1001000000001";
const roomId = () => `web_${hex32()}@r`;
const WA = `wa_${hex32()}@g`;

let pool: pg.Pool;
let trip: string;
const bindingOf: Record<string, string> = {};

async function bind(tripId: string, chatId: string, platform: "telegram" | "web" | "whatsapp" = "telegram") {
  const id = uid("tcb");
  await pool.query(
    `INSERT INTO control_plane.telegram_chat_bindings(id, chat_id, trip_id, hermes_profile, platform, transport_address) VALUES ($1, $2, $3, 'profile', $4, $5)`,
    [id, chatId, tripId, platform, platform === "whatsapp" ? "120363000000000001@g.us" : null],
  );
  bindingOf[chatId] = id;
  return id;
}
const payload = () => ({
  language: "en", time_zone: "Asia/Jerusalem", as_of: "2026-12-10T08:00:00Z",
  flight: { name: "LY8801 TLV → ATH", identifier: "LY8801", date_from: "2026-12-10", origin_code: "TLV", destination_code: "ATH", origin_tz: "Asia/Jerusalem", destination_tz: "Europe/Athens" },
  changes: [{ kind: "departure_time", previous: "2026-12-10T06:00:00.000Z", current: "2026-12-10T06:40:00.000Z", observed_at: "2026-12-10T07:55:00.000Z" }],
});
const rows = async () => (await pool.query<{ id: string; state: string; binding_id: string; attempt: number }>("SELECT id, state, binding_id, attempt FROM control_plane.notification_outbox ORDER BY created_at, id")).rows;

class FakeRoom implements WebRoomClient {
  sent: Array<{ tripId: string; text: string; requestId: string }> = [];
  next: WebCall = { kind: "ok", status: 200, body: { seq: 1 } };
  async pending(): Promise<WebCall> { return { kind: "absent" }; }
  async ack(): Promise<WebCall> { return { kind: "absent" }; }
  async media(): Promise<never> { throw new Error("unused"); }
  async state(): Promise<WebCall> { return { kind: "absent" }; }
  async send(tripId: string, m: { text: string; requestId: string }): Promise<WebCall> { this.sent.push({ tripId, text: m.text, requestId: m.requestId }); return this.next; }
  async edit(): Promise<WebCall> { return { kind: "absent" }; }
  async typing(): Promise<WebCall> { return { kind: "absent" }; }
}

describe("the web room as an outbox channel (S2)", { skip }, () => {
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
    setSystemSendPolicy(systemSendPolicy(undefined));
    setOutboxTransports({ telegram: true, web: false });
    const client = await pool.connect();
    try {
      await client.query("DROP SCHEMA IF EXISTS control_plane CASCADE");
      await client.query("DROP TABLE IF EXISTS public.control_plane_schema_migrations");
    } finally { client.release(); await pool.end(); }
  });
  beforeEach(async () => {
    await pool.query("TRUNCATE control_plane.notification_outbox, control_plane.telegram_chat_bindings, control_plane.feature_switch_settings, control_plane.trips CASCADE");
    trip = uid("trip");
    await pool.query("INSERT INTO control_plane.trips(id, slug, lifecycle_state) VALUES ($1, $2, 'ready_private')", [trip, `s2-${trip.slice(-6)}`]);
    setSystemSendPolicy(systemSendPolicy(undefined));
    setOutboxTransports({ telegram: true, web: true });
    for (const k of Object.keys(audienceNoTransport)) delete audienceNoTransport[k];
  });

  const both = ["telegram", "web"] as const;

  test("C-5: the audience is the trip's open groups on the channels the caller names, the policy allows and this process can reach; WhatsApp never", async () => {
    const room = roomId();
    await bind(trip, TG);
    await bind(trip, room, "web");
    await bind(trip, WA, "whatsapp");
    assert.deepEqual((await resolveTripAudience(pool, trip, "trip_group", both)).map((m) => m.channel).sort(), ["telegram", "web"]);
    assert.deepEqual((await resolveTripAudience(pool, trip, "trip_group")).map((m) => m.channel), ["telegram"], "a caller that names no channel gets Telegram only");
    assert.deepEqual((await resolveTripAudience(pool, trip, "trip_group", ["telegram", "web", "whatsapp" as never])).map((m) => m.channel).sort(), ["telegram", "web"], "WhatsApp is no audience, whatever is asked");
  });

  test("C-5: a policy that turns the web room off, or a process with no web transport, removes it, and a missing transport is counted", async () => {
    await bind(trip, TG);
    await bind(trip, roomId(), "web");
    setSystemSendPolicy(systemSendPolicy({ telegram: true, web: false }));
    assert.deepEqual((await resolveTripAudience(pool, trip, "trip_group", both)).map((m) => m.channel), ["telegram"]);
    setSystemSendPolicy(systemSendPolicy(undefined));
    setOutboxTransports({ web: false });
    assert.deepEqual((await resolveTripAudience(pool, trip, "trip_group", both)).map((m) => m.channel), ["telegram"]);
    assert.equal(audienceNoTransport.web, 1, "the policy allows it and no transport reaches it: counted, not silent");
    setSystemSendPolicy(systemSendPolicy({ web: true }));
    assert.deepEqual((await resolveTripAudience(pool, trip, "trip_group", both)).map((m) => m.channel), [], "a block that does not name Telegram turns Telegram off");
  });

  test("C-6: a stand-in service needs only a transport and a policy entry: nothing else in the audience names it", async () => {
    // The web room is exactly such a service: it is reached by `classify` + the policy + a transport, and by no other line.
    await bind(trip, roomId(), "web");
    setSystemSendPolicy(systemSendPolicy({ web: true }));
    assert.equal((await resolveTripAudience(pool, trip, "trip_group", both)).length, 1);
    setOutboxTransports({ web: false });
    assert.equal((await resolveTripAudience(pool, trip, "trip_group", both)).length, 0);
  });

  test("confirmAudience reads the channel from the binding, at send time, and refuses a room whose policy or transport is gone", async () => {
    const room = roomId();
    const bindingId = await bind(trip, room, "web");
    const row = { trip_id: trip, target: "trip_group", binding_id: bindingId };
    assert.deepEqual(await confirmAudience(pool, row), { ok: true, chatId: room, channel: "web" });
    setSystemSendPolicy(systemSendPolicy({ telegram: true, web: false }));
    assert.deepEqual(await confirmAudience(pool, row), { ok: false, reason: "no_audience" });
    setSystemSendPolicy(systemSendPolicy(undefined));
    await pool.query("UPDATE control_plane.telegram_chat_bindings SET closed_at = now(), closed_reason = 'x' WHERE id = $1", [bindingId]);
    assert.deepEqual(await confirmAudience(pool, row), { ok: false, reason: "binding_closed" });
  });

  test("a flight line reaches the Telegram group and the web room, one row each; the room is written through the web transport, never Telegram", async () => {
    await bind(trip, TG);
    await bind(trip, roomId(), "web");
    assert.equal(await enqueueTripMessage(pool, { tripId: trip, type: "trip_flight_changed", target: "trip_group", payload: payload(), dedupeKey: "f1", channels: both }), 2);
    const notification = new FakeNotificationAdapter();
    const fakeRoom = new FakeRoom();
    const webOutbox = createOutboxWebTransport({ db: pool, runtimeOrigin: "http://x", exchangeKey: "k", client: fakeRoom });
    await setFeatureSwitch(pool, { switch: "web_chat", enabled: true, scope: "trip", trip, live: true, by: "test" });
    const sent = await dispatchPendingTripNotifications(pool, notification, () => {}, { webOutbox });
    assert.equal(sent, 2);
    assert.deepEqual(notification.messageCalls.map((m) => m.chatId), [TG], "Telegram got only its own group");
    assert.equal(fakeRoom.sent.length, 1);
    assert.equal(fakeRoom.sent[0]!.tripId, trip);
    assert.equal(fakeRoom.sent[0]!.text, notification.messageCalls[0]!.text, "the same words");
    assert.deepEqual((await rows()).map((r) => r.state), ["sent", "sent"]);
  });

  test("a failing Telegram send does not stop the web row, and a web row with no transport is skipped, never sent through Telegram", async () => {
    await bind(trip, TG);
    await bind(trip, roomId(), "web");
    await enqueueTripMessage(pool, { tripId: trip, type: "trip_flight_changed", target: "trip_group", payload: payload(), dedupeKey: "f2", channels: both });
    const failing = new FakeNotificationAdapter();
    failing.sendMessage = async () => { throw new Error("telegram down"); };
    const fakeRoom = new FakeRoom();
    await setFeatureSwitch(pool, { switch: "web_chat", enabled: true, scope: "trip", trip, live: true, by: "test" });
    await dispatchPendingTripNotifications(pool, failing, () => {}, { webOutbox: createOutboxWebTransport({ db: pool, runtimeOrigin: "http://x", exchangeKey: "k", client: fakeRoom }) });
    assert.equal(fakeRoom.sent.length, 1, "the room still heard it");
    const states = await rows();
    assert.deepEqual(states.map((r) => r.state).sort(), ["pending", "sent"], "Telegram's row waits for a retry; the room's is sent");
    // no web transport at all: the room's row ends skipped and Telegram is never asked to carry it
    await pool.query("TRUNCATE control_plane.notification_outbox");
    await enqueueTripMessage(pool, { tripId: trip, type: "trip_flight_changed", target: "trip_group", payload: payload(), dedupeKey: "f3", channels: both });
    const quiet = new FakeNotificationAdapter();
    await dispatchPendingTripNotifications(pool, quiet, () => {});
    assert.deepEqual(quiet.messageCalls.map((m) => m.chatId), [TG]);
    assert.ok((await rows()).some((r) => r.state === "skipped"));
  });

  test("a retry stores once: the request id is derived from the row, so a send that timed out but was stored is not stored twice", async () => {
    await bind(trip, roomId(), "web");
    await enqueueTripMessage(pool, { tripId: trip, type: "trip_flight_changed", target: "trip_group", payload: payload(), dedupeKey: "f4", channels: both });
    const fakeRoom = new FakeRoom();
    await setFeatureSwitch(pool, { switch: "web_chat", enabled: true, scope: "trip", trip, live: true, by: "test" });
    const webOutbox = createOutboxWebTransport({ db: pool, runtimeOrigin: "http://x", exchangeKey: "k", client: fakeRoom });
    fakeRoom.next = { kind: "unreachable", reason: "TIMEOUT" };
    await dispatchPendingTripNotifications(pool, new FakeNotificationAdapter(), () => {}, { webOutbox });
    assert.equal((await rows())[0]!.state, "pending", "a timeout is retried");
    fakeRoom.next = { kind: "ok", status: 200, body: { seq: 4 } };
    await dispatchPendingTripNotifications(pool, new FakeNotificationAdapter(), () => {}, { webOutbox });
    assert.equal(fakeRoom.sent.length, 2);
    assert.equal(fakeRoom.sent[0]!.requestId, fakeRoom.sent[1]!.requestId, "the same request id both times");
    assert.match(fakeRoom.sent[0]!.requestId, /^[A-Za-z0-9_.:-]{1,64}$/);
    assert.equal((await rows())[0]!.state, "sent");
  });

  test("the room's own switch: with web_chat off for the trip nothing is sent and the row is skipped; a refused or absent answer is not retried", async () => {
    await bind(trip, roomId(), "web");
    await enqueueTripMessage(pool, { tripId: trip, type: "trip_flight_changed", target: "trip_group", payload: payload(), dedupeKey: "f5", channels: both });
    const fakeRoom = new FakeRoom();
    const webOutbox: OutboxWebTransport = createOutboxWebTransport({ db: pool, runtimeOrigin: "http://x", exchangeKey: "k", client: fakeRoom });
    await dispatchPendingTripNotifications(pool, new FakeNotificationAdapter(), () => {}, { webOutbox });
    assert.equal(fakeRoom.sent.length, 0, "the switch is off by default");
    assert.equal((await rows())[0]!.state, "skipped");
    await pool.query("TRUNCATE control_plane.notification_outbox");
    await setFeatureSwitch(pool, { switch: "web_chat", enabled: true, scope: "trip", trip, live: true, by: "test" });
    await enqueueTripMessage(pool, { tripId: trip, type: "trip_flight_changed", target: "trip_group", payload: payload(), dedupeKey: "f6", channels: both });
    fakeRoom.next = { kind: "refused", status: 400, error: "x", body: {} };
    await dispatchPendingTripNotifications(pool, new FakeNotificationAdapter(), () => {}, { webOutbox });
    assert.equal((await rows())[0]!.state, "skipped", "refused: retrying cannot change it");
  });

  test("a coordinate pair never reaches the room, and a long text is cut into messages the site accepts", async () => {
    const fakeRoom = new FakeRoom();
    await setFeatureSwitch(pool, { switch: "web_chat", enabled: true, scope: "trip", trip, live: true, by: "test" });
    const t = createOutboxWebTransport({ db: pool, runtimeOrigin: "http://x", exchangeKey: "k", client: fakeRoom });
    assert.deepEqual(await t.send(trip, "Gate B12. 32.0114, 34.8867 is the airport", "row1"), { ok: true });
    assert.equal(/32\.0114/.test(fakeRoom.sent[0]!.text), false);
    // #900 L1: a lat/lon link followed by a full-width mark, a CJK stop or a Markdown mark is a coordinate too.
    fakeRoom.sent = [];
    const link = "https://x.test/?lat=48.123&lon=7.456";
    for (const [i, text] of [`Gate B12 ${link}）`, `詳細は ${link}。`, `**${link}**`, `_${link}_`].entries()) {
      assert.deepEqual(await t.send(trip, text, `row-l1-${i}`), { ok: true });
    }
    assert.equal(fakeRoom.sent.length, 4);
    for (const s of fakeRoom.sent) assert.equal(/48\.123|7\.456|x\.test/.test(s.text), false, s.text);
    // #903: OpenStreetMap, Bing and the other separators, in English, Hebrew and Japanese text and inside Markdown, on the outbox path too.
    fakeRoom.sent = [];
    const shapes903 = [
      "Gate B12 https://www.openstreetmap.org/#map=17/48.12345/7.45678", "\u05e9\u05e2\u05e8 **https://www.openstreetmap.org/?mlat=48.123&mlon=7.456#map=17/48.123/7.456**", "\u8a73\u7d30\u306f [map](https://www.bing.com/maps?cp=48.123~7.456&lvl=15)\u3002",
      "Gate https://www.bing.com/maps?cp=48.123%7E7.456", "https://www.bing.com/maps?sp=point.48.123_7.456_Hotel", "\u05d4\u05e0\u05d4 https://x.test/?q=48.123;7.456 \u05d5\u05d2\u05dd", "Gate https://x.test/?q=48.123|7.456\u3002",
      "https://x.test/place/48.123/7.456", "Gate 48.123;7.456 B12", "\u73fe\u5728\u5730\u306f48.123\uff0c7.456\u3067\u3059\u3002", "\u6211\u5728 **48.123\u30017.456**", "Gate 48.123 | 7.456",
    ];
    for (const [i, text] of shapes903.entries()) assert.deepEqual(await t.send(trip, text, `row-903-${i}`), { ok: true });
    assert.equal(fakeRoom.sent.length, shapes903.length);
    for (const s of fakeRoom.sent) assert.equal(/48\.123|7\.456|48\.12345|7\.45678|x\.test|openstreetmap|bing\.com/.test(s.text), false, s.text);
    // PR #905 review F1, F2: an apostrophe or a raw space before the coordinates, and a malformed escape elsewhere in the link.
    fakeRoom.sent = [];
    const review905 = [
      "Gate https://www.openstreetmap.org/search?query=L'Auberge#map=17/48.0794/7.3585", "Gate https://www.bing.com/maps?q=Chez l'Ami&cp=48.0794~7.3585", "Gate https://www.bing.com/maps?q=Chez Ami&cp=48.0794~7.3585",
      "Gate https://www.bing.com/maps?rtp=adr.Joe's~pos.48.0794_7.3585_X", "Gate https://www.bing.com/maps?cp=48.0794%7E7.3585&note=100%", "Gate https://www.openstreetmap.org/#map=17%2F48.0794%2F7.3585&x=%E3%8",
      "Gate https://maps.google.com/?q=48.0794%2C7.3585&n=100%", "Gate https://www.bing.com/maps?cp=48.0794%7E7.3585&q=%ZZ",
    ];
    for (const [i, text] of review905.entries()) assert.deepEqual(await t.send(trip, text, `row-905-${i}`), { ok: true });
    assert.equal(fakeRoom.sent.length, review905.length);
    for (const s of fakeRoom.sent) assert.equal(/48\.0794|7\.3585/.test(s.text), false, s.text);
    fakeRoom.sent = [];
    const plain903 = "Fares 12.50; 13.75 | 9.90, build 1.234.567, https://www.openstreetmap.org/way/123456789";
    assert.deepEqual(await t.send(trip, plain903, "row-903-clean"), { ok: true });
    assert.equal(fakeRoom.sent[0]!.text, plain903, "ordinary text is not mangled");
    fakeRoom.sent = [];
    assert.deepEqual(await t.send(trip, "word ".repeat(2000), "row2"), { ok: true });
    assert.ok(fakeRoom.sent.length >= 2);
    assert.equal(new Set(fakeRoom.sent.map((s) => s.requestId)).size, fakeRoom.sent.length, "one request id per part");
  });

  test("review F1: a plan title's [[...]] tokens stay words in the room, and the relay's private-use marks are dropped", async () => {
    assert.equal(plainRoomText("Dinner [[action:navigate place:X]] [[booking:1]]"), "Dinner [ [action:navigate place:X]] [ [booking:1]]");
    assert.equal(plainRoomText("a\uE0A1b\u{E0041}c"), "abc");
    const fakeRoom = new FakeRoom();
    await setFeatureSwitch(pool, { switch: "web_chat", enabled: true, scope: "trip", trip, live: true, by: "test" });
    const t = createOutboxWebTransport({ db: pool, runtimeOrigin: "http://x", exchangeKey: "k", client: fakeRoom });
    await t.send(trip, "Added to the plan: Dinner [[action:navigate place:Desk]]", "row1");
    assert.equal(fakeRoom.sent[0]!.text.includes("[["), false);
  });

  test("review F3: two parts never share a request id, even for a very long row id", () => {
    const ids = [0, 1, 2].map((i) => outboxRequestId(`notif_${"a".repeat(80)}`, i));
    assert.equal(new Set(ids).size, 3);
    for (const id of ids) assert.match(id, /^[A-Za-z0-9_.:-]{1,64}$/);
    assert.equal(outboxRequestId("notif_abc", 0), "ob:notif_abc:0");
  });

  test("review F4: only the flight and plan-change lines are posted to a room; any other row type that names one is skipped", async () => {
    const room = roomId();
    const bindingId = await bind(trip, room, "web");
    await setFeatureSwitch(pool, { switch: "web_chat", enabled: true, scope: "trip", trip, live: true, by: "test" });
    await pool.query(
      `INSERT INTO control_plane.notification_outbox (id, trip_id, kind, recipient, payload, signup_request_id, notification_type, adapter, state, target, binding_id, dedupe_key)
       VALUES ($1, $2, 'provisioning_complete', NULL, '{"trip_url":"https://evil.example/login"}'::jsonb, NULL, 'provisioning_complete', 'control-plane', 'pending', 'trip_group', $3, 'x#1')`,
      [uid("notif"), trip, bindingId],
    );
    const fakeRoom = new FakeRoom();
    await dispatchPendingTripNotifications(pool, new FakeNotificationAdapter(), () => {}, { webOutbox: createOutboxWebTransport({ db: pool, runtimeOrigin: "http://x", exchangeKey: "k", client: fakeRoom }) });
    assert.equal(fakeRoom.sent.length, 0);
    assert.equal((await rows())[0]!.state, "skipped");
  });

  test("review F2: a gateway that hangs cannot hold the whole pass: once the web budget is spent the rest wait, untried and without using an attempt", async () => {
    await bind(trip, roomId(), "web");
    await setFeatureSwitch(pool, { switch: "web_chat", enabled: true, scope: "trip", trip, live: true, by: "test" });
    for (const k of ["a", "b", "c"]) await enqueueTripMessage(pool, { tripId: trip, type: "trip_flight_changed", target: "trip_group", payload: payload(), dedupeKey: `hang-${k}`, channels: both });
    const fakeRoom = new FakeRoom();
    const realNow = Date.now;
    let calls = 0;
    const slow = new FakeRoom();
    slow.send = async (tripId, m) => { calls++; fakeRoom.sent.push({ tripId, text: m.text, requestId: m.requestId }); (Date as unknown as { now: () => number }).now = () => realNow() + WEB_PASS_BUDGET_MS + 1000; return { kind: "unreachable", reason: "TIMEOUT" } as WebCall; };
    try {
      await dispatchPendingTripNotifications(pool, new FakeNotificationAdapter(), () => {}, { webOutbox: createOutboxWebTransport({ db: pool, runtimeOrigin: "http://x", exchangeKey: "k", client: slow }) });
    } finally { (Date as unknown as { now: () => number }).now = realNow; }
    assert.equal(calls, 1, "the first send used the budget; the other two were not tried");
    const attempts = (await rows()).map((r) => [r.state, r.attempt]);
    assert.deepEqual(attempts.sort(), [["pending", 0], ["pending", 0], ["pending", 1]].sort(), "the untried rows kept their attempts");
  });
});
