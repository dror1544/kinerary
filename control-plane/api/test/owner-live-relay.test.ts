/**
 * AC-7 (docs/specs/sprint-10/x-owner-dashboard.md): "the live view shows a message on Telegram, WhatsApp and web chat within 5 seconds,
 * without its text." Each channel is driven through the relay as it is built in production, not through a stand-in for the feature:
 *
 *   Telegram   a real update through `dispatchUpdate` and `applyDecision`, into a real RelayConnector and a gateway on a real WebSocket;
 *   WhatsApp   the relay harness (test/support/whatsapp-relay-harness.ts): the bridge stand-in, the real loop, gate and connector;
 *   web chat   the real web loop and transport over the trip site's stand-in (FakeWebChatSite).
 *
 * ONE emitter, the production one (`assistantEventsFromEnv`: flush every 2 s, written to the real table), and ONE live API with the
 * PRODUCTION poll interval (1 s), so the number measured is what an owner would wait: relay -> emitter queue -> flush -> table -> poll ->
 * stream. The clock starts when the message is handed to the relay and stops at the first stream frame for that trip and channel.
 * What this cannot show is the last hop through the portal's nginx to a browser; that is a deployment observation (the handover says so).
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import type pg from "pg";
import { WebSocket } from "ws";
import { assistantEventsFromEnv, type RelayAssistantEvents } from "../src/analytics/emitter.js";
import { webRoomChatId } from "../src/identity.js";
import { RelayConnector } from "../src/relay/connector.js";
import { dispatchUpdate, DEFAULT_STRINGS } from "../src/relay/dispatch.js";
import { GroupContext } from "../src/relay/group-context.js";
import { MediaStore } from "../src/relay/media-store.js";
import { outboundScopeOptions } from "../src/relay/outbound-scope.js";
import { applyDecision } from "../src/relay/poller.js";
import { makeUpgradeToken } from "../src/relay/protocol.js";
import { HttpWebRoomClient } from "../src/relay/web/client.js";
import { WebOutbound } from "../src/relay/web/outbound.js";
import { startWebLoop } from "../src/relay/web/poller.js";
import { WebRooms } from "../src/relay/web/rooms.js";
import { FakeWebChatSite } from "./support/fake-web-chat-site.js";
import { startLiveHarness, type LiveHarness, type OpenStream } from "./support/owner-live-fixture.js";
import { testDatabaseUrl } from "./support/test-database.js";
import { dialGateway, GATEWAY_SECRET, RecordingTelegram, startRelay, waitFor, waTrip, bindPrivate, alias } from "./support/whatsapp-relay-harness.js";
import { freshDatabase, mkTrip } from "./support/whatsapp-fixture.js";

const SKIP = !testDatabaseUrl();
const ROOM_KEY = "web-chat-room-key-0123456789-0123456789";
const EXCHANGE_KEY = "web-chat-exchange-key-0123456789-01234";
const FIVE_SECONDS = 5_000;
const ALICE = "731852946107733@lid";

/** Words no owner may ever see: each is put in a message or a reply, and the stream and snapshot are searched for it afterwards. */
const SAID = {
  telegram: "SENTINEL-TELEGRAM-SAID-31337",
  telegramReply: "SENTINEL-TELEGRAM-REPLY-31337",
  whatsapp: "SENTINEL-WHATSAPP-SAID-31337",
  whatsappReply: "SENTINEL-WHATSAPP-REPLY-31337",
  web: "SENTINEL-WEB-SAID-31337",
  webReply: "SENTINEL-WEB-REPLY-31337",
};

type Msg = { seq: number; trip: string; channel: string; direction: string; kind: string; outcome: string };
const messages = (stream: OpenStream) => stream.of("message").map((f) => f.data as Msg);

describe("AC-7: a message shows on the live view within five seconds, without its text", { skip: SKIP }, () => {
  let pool: pg.Pool;
  let events: RelayAssistantEvents;
  let live: LiveHarness;
  let stream: OpenStream;
  const closers: Array<() => Promise<void> | void> = [];

  before(async () => {
    pool = await freshDatabase();
    // The relay's own constructor, as server.ts builds it: the production flush interval, the real table.
    events = assistantEventsFromEnv({ ASSISTANT_EVENTS_ENABLED: "1" }, pool, () => {})!;
    assert.ok(events, "assistant events are on");
    // The API with the production poll interval (the default), over the SAME database the relay writes.
    live = await startLiveHarness({ pool, live: {} });
    stream = await live.stream();
    await stream.next((f) => f.event === "hello");
  });
  after(async () => {
    while (closers.length) await closers.pop()!();
    await events?.stop();
    await live?.close();
    await pool?.end();
  });

  /** Waits for the first message frame for `trip` on `channel` (and `direction`), and returns how long after `startedAt` it arrived. */
  async function shown(trip: string, channel: string, direction: "in" | "out", startedAt: number): Promise<number> {
    await stream.next((f) => {
      const m = f.data as Msg;
      return f.event === "message" && m.trip === trip && m.channel === channel && m.direction === direction;
    }, 10_000);
    return Date.now() - startedAt;
  }

  test("Telegram: a private message to a bound companion chat, and the companion's reply", async () => {
    const tripId = await mkTrip(pool, { profile: "gw-tg-ac7" });
    const chatId = "700000777001";
    await pool.query("INSERT INTO control_plane.telegram_chat_bindings(id, chat_id, trip_id, hermes_profile) VALUES ('tcb_' || md5(random()::text), $1, $2, 'gw-tg-ac7')", [chatId, tripId]);
    const telegram = new RecordingTelegram();
    const connector = new RelayConnector({
      gatewaySecrets: [GATEWAY_SECRET], telegram, port: 0, log: () => {}, assistantEvents: events, ...outboundScopeOptions(pool, undefined, () => {}),
    });
    await connector.listen();
    closers.push(() => connector.close());
    const gateway = await dialGateway(connector.address!, "gw-tg-ac7");
    closers.push(() => gateway.close());
    await waitFor(() => connector.canReachProfile("gw-tg-ac7"), 3000, "gateway connected");

    const startedAt = Date.now();
    const update = { update_id: 1, message: { message_id: 7, from: { id: 777, first_name: "Dror" }, chat: { id: chatId, type: "private" }, text: SAID.telegram } };
    const decision = await dispatchUpdate(pool, update as never, DEFAULT_STRINGS, () => {}, {}, { assistantEvents: true });
    assert.equal(decision.kind, "to_gateway", "the message goes to the companion");
    await applyDecision(decision, { db: pool, telegram, connector, strings: DEFAULT_STRINGS, log: () => {}, assistantEvents: events });
    await waitFor(() => gateway.inbound().length >= 1, 3000, "the companion got the message");
    const inMs = await shown(tripId, "telegram", "in", startedAt);

    const replyAt = Date.now();
    const result = await gateway.act({ op: "send", chat_id: chatId, content: SAID.telegramReply });
    assert.equal(result.success, true);
    const outMs = await shown(tripId, "telegram", "out", replyAt);
    console.log(`EVIDENCE AC-7 telegram: in ${inMs} ms, out ${outMs} ms`);
    assert.ok(inMs < FIVE_SECONDS, `a Telegram message showed after ${inMs} ms`);
    assert.ok(outMs < FIVE_SECONDS, `a Telegram reply showed after ${outMs} ms`);
  });

  test("WhatsApp: a private message through the bridge, and the companion's reply", async () => {
    const relay = await startRelay(pool, { assistantEvents: events });
    closers.push(() => relay.stop());
    const trip = await waTrip(pool);
    const gateway = await dialGateway(relay.connector.address!, trip.profile);
    closers.push(() => gateway.close());
    await waitFor(() => relay.connector.canReachProfile(trip.profile), 3000, "gateway connected");
    await bindPrivate(pool, trip, ALICE);

    const startedAt = Date.now();
    relay.fake.control.message({ chatId: ALICE, senderId: ALICE, senderName: "Alice", text: SAID.whatsapp, messageId: "WAAC7" });
    await waitFor(() => gateway.inbound().length >= 1, 6000, "the companion got the message");
    const inMs = await shown(trip.tripId, "whatsapp", "in", startedAt);

    const replyAt = Date.now();
    const result = await gateway.act({ op: "send", chat_id: alias.private(ALICE), content: SAID.whatsappReply, reply_to: "WAAC7" });
    assert.equal(result.success, true);
    const outMs = await shown(trip.tripId, "whatsapp", "out", replyAt);
    console.log(`EVIDENCE AC-7 whatsapp: in ${inMs} ms, out ${outMs} ms`);
    assert.ok(inMs < FIVE_SECONDS, `a WhatsApp message showed after ${inMs} ms`);
    assert.ok(outMs < FIVE_SECONDS, `a WhatsApp reply showed after ${outMs} ms`);
  });

  test("web chat: a member's message in the trip site's room, and the companion's reply", async () => {
    const profile = `gw-web-${randomUUID().slice(0, 6)}`;
    const tripId = await mkTrip(pool, { profile });
    const chatId = webRoomChatId(ROOM_KEY, tripId);
    const site = new FakeWebChatSite(EXCHANGE_KEY, tripId);
    await site.listen();
    closers.push(() => site.close());
    const client = new HttpWebRoomClient({ runtimeOrigin: site.origin, exchangeKey: EXCHANGE_KEY, log: () => {} });
    const rooms = new WebRooms();
    const switchOn = async () => true;
    const connector = new RelayConnector({
      gatewaySecrets: [GATEWAY_SECRET], telegram: new RecordingTelegram(), port: 0, log: () => {}, assistantEvents: events,
      ...outboundScopeOptions(pool, "kinerary-interviewer"), web: new WebOutbound({ client, rooms, switchOn, log: () => {} }),
    });
    await connector.listen();
    closers.push(() => connector.close());
    const loop = startWebLoop(
      { db: pool, client, roomKey: ROOM_KEY, rooms, connector, groupContext: new GroupContext(), switchOn, log: () => {}, assistantEvents: events,
        media: { store: new MediaStore(), baseUrl: "http://127.0.0.1:4312", log: () => {} } },
      { waitSeconds: 1, refreshMs: 3_600_000, minBackoffMs: 20, maxBackoffMs: 100, retryMs: 20 },
    );
    closers.push(() => loop.stop());
    const ws = new WebSocket(`ws://127.0.0.1:${connector.address}/relay`, { headers: { authorization: `Bearer ${makeUpgradeToken(profile, GATEWAY_SECRET, 300)}` } });
    const frames: Array<Record<string, unknown>> = [];
    ws.on("message", (raw) => { for (const line of String(raw).split("\n")) if (line.trim()) frames.push(JSON.parse(line) as Record<string, unknown>); });
    await new Promise<void>((resolve, reject) => { ws.once("open", () => resolve()); ws.once("error", reject); });
    closers.push(() => ws.close());
    await loop.refresh();

    const startedAt = Date.now();
    const row = site.post("maya", SAID.web, { displayName: "Maya Cohen" });
    await waitFor(() => frames.some((f) => f.type === "inbound"), 6000, "the companion got the message");
    const inMs = await shown(tripId, "web", "in", startedAt);

    const replyAt = Date.now();
    ws.send(`${JSON.stringify({ type: "outbound", requestId: "req_web_1", action: { op: "send", chat_id: chatId, content: SAID.webReply, reply_to: String(row.seq) } })}\n`);
    await waitFor(() => frames.find((f) => f.type === "outbound_result" && f.requestId === "req_web_1"), 5000, "the send result");
    const outMs = await shown(tripId, "web", "out", replyAt);
    console.log(`EVIDENCE AC-7 web: in ${inMs} ms, out ${outMs} ms`);
    assert.ok(inMs < FIVE_SECONDS, `a web chat message showed after ${inMs} ms`);
    assert.ok(outMs < FIVE_SECONDS, `a web chat reply showed after ${outMs} ms`);
  });

  test("and in all three cases, nothing that was said is in the stream or the snapshot", async () => {
    const seen = messages(stream);
    assert.deepEqual([...new Set(seen.map((m) => m.channel))].sort(), ["telegram", "web", "whatsapp"], "all three channels were shown");
    // The role comes from the relay's own resolution of the sender on the trip: the WhatsApp chat was bound with a person link (a participant);
    // the Telegram and web senders have no link on their trip, so they are `unknown`, never guessed as members or organizers. A reply has none.
    const roleOf = (channel: string, direction: string) => [...new Set(seen.filter((m) => m.channel === channel && m.direction === direction).map((m) => (m as unknown as { role: string | null }).role))];
    assert.deepEqual(roleOf("whatsapp", "in"), ["member"]);
    assert.deepEqual(roleOf("telegram", "in"), ["unknown"]);
    assert.deepEqual(roleOf("web", "in"), ["unknown"]);
    for (const channel of ["telegram", "whatsapp", "web"]) assert.deepEqual(roleOf(channel, "out"), [null]);
    for (const m of seen) assert.deepEqual(Object.keys(m).sort(), ["at", "channel", "direction", "kind", "outcome", "role", "seq", "trip"]);
    const snapshot = (await live.get("/v1/owner/live/snapshot", live.asReadKey)).body;
    for (const text of Object.values(SAID)) {
      assert.ok(!stream.bytes().includes(text), `${text} is not in the stream`);
      assert.ok(!snapshot.includes(text), `${text} is not in the snapshot`);
    }
    // Nor anything that identifies where it was said: the chat ids and the WhatsApp alias stay out too.
    for (const id of ["700000777001", alias.private(ALICE), webRoomChatId(ROOM_KEY, seen[0]!.trip), ALICE, "Maya Cohen", "Alice", "gw-tg-ac7"]) {
      assert.ok(!stream.bytes().includes(id), `${id} is not in the stream`);
      assert.ok(!snapshot.includes(id), `${id} is not in the snapshot`);
    }
  });
});

