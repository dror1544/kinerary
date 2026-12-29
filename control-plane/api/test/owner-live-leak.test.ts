/**
 * What the live view must never serve (owner dashboard S4, a security path: a new owner route over data about families).
 *
 * A value is put in EVERY place in the database where a text, a name, a phone number, a chat id, a WhatsApp alias, a transport address, a
 * Hermes profile or a free-text reason can rest, on the trips the view is about, and the view is driven through everything it serves:
 * messages in and out on all three channels, a lifecycle change, a rollout, a plan change, an admin action, health. The bytes of the
 * stream as received, and of the snapshot, are then searched for each value.
 *
 * The same test pins the one deliberate exception, so it cannot widen: a trip's slug is in the SNAPSHOT (as in /v1/owner/trips, to tell one
 * trip from another) and never on the stream, whose events name a trip by id.
 */
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { writeAssistantEvents } from "../src/analytics/store.js";
import type { AssistantEvent } from "../src/analytics/contract.js";
import { startLiveHarness, type LiveHarness } from "./support/owner-live-fixture.js";
import { mkTrip, openBinding } from "./support/whatsapp-fixture.js";
import { testDatabaseUrl } from "./support/test-database.js";

const SKIP = !testDatabaseUrl();

const LEAKS = {
  title: "SENTINEL-TRIP-TITLE-4417",
  slug: "sentinel-slug-cohen-family-4417",
  suspendedReason: "SENTINEL-SUSPEND-REASON-4417",
  profile: "sentinel-hermes-profile-4417",
  userName: "SENTINEL-USER-NAME-4417",
  personName: "SENTINEL-PERSON-NAME-4417",
  telegramChatId: "-1004417000111",
  chatTitle: "SENTINEL-CHAT-TITLE-4417",
  transportAddress: "sentinel-4417-15550004417@s.whatsapp.net",
  phoneLast4: "4417",
  planText: "SENTINEL-PLAN-LINE-4417",
  auditReason: "SENTINEL-AUDIT-REASON-4417",
  auditActor: "operator:sentinel-actor-4417",
  rolloutActor: "sentinel-actor-4417",
  messageText: "SENTINEL-MESSAGE-TEXT-4417",
};

function event(tripId: string, over: Partial<AssistantEvent>): AssistantEvent {
  return {
    event_id: randomUUID(), trip_id: tripId, occurred_at: new Date().toISOString(), source_service: "relay", event_type: "request_forwarded",
    turn_id: randomUUID(), channel_type: "group", trigger_type: "name", requester_role: "participant", outcome: "dispatched",
    response_latency_ms: 120, message_length_bucket: "1_40", media_kind: "none", metadata: {}, tool_name: null, platform: "telegram", ...over,
  };
}

describe("the live view serves no text, name, number or identifier of a person", { skip: SKIP }, () => {
  let h: LiveHarness;
  before(async () => { h = await startLiveHarness(); });
  after(async () => { await h?.close(); });

  test("every sentinel in the database stays out of the stream's bytes and the snapshot's", async () => {
    const pool = h.pool;
    const tripId = await mkTrip(pool, { lifecycle: "intake_confirmed", profile: LEAKS.profile, title: LEAKS.title });
    await pool.query("UPDATE control_plane.trips SET slug = $2, assistant_names = ARRAY[$3], companion_intro = $4::jsonb WHERE id = $1", [
      tripId, LEAKS.slug, LEAKS.personName, JSON.stringify({ assistant_name: LEAKS.personName, organizer: LEAKS.userName, login_password: LEAKS.messageText }),
    ]);
    const userId = `user_${randomBytes(8).toString("hex")}`;
    await pool.query("INSERT INTO control_plane.users(id, status, display_name, given_name) VALUES ($1, 'active', $2, $2)", [userId, LEAKS.userName]);
    await pool.query("INSERT INTO control_plane.trip_memberships(id, trip_id, user_id, role, status) VALUES ($1, $2, $3, 'owner', 'active')", [`memb_${randomBytes(8).toString("hex")}`, tripId, userId]);
    // A Telegram group and a WhatsApp private chat, each with everything that identifies it.
    await openBinding(pool, { tripId, chatId: LEAKS.telegramChatId, platform: "telegram", profile: LEAKS.profile, title: LEAKS.chatTitle });
    const waAlias = `wa_${randomBytes(16).toString("hex")}@p`;
    await openBinding(pool, { tripId, chatId: waAlias, platform: "whatsapp", profile: LEAKS.profile, title: LEAKS.chatTitle, transportAddress: LEAKS.transportAddress, phoneLast4: LEAKS.phoneLast4 });
    await pool.query(
      `INSERT INTO control_plane.trip_person_links (id, trip_id, telegram_user_id, participant_username, display_name, role, verified_via)
       VALUES ($1, $2, '4417000999', $3, $3, 'organizer', 'interview_chat')`, [`tpl_${randomBytes(8).toString("hex")}`, tripId, LEAKS.personName],
    );
    await pool.query("INSERT INTO control_plane.companion_gateways (hermes_profile, trip_id, kind, desired, reason, observed) VALUES ($1, $2, 'companion', 'running', 'CURRENT_TRIP', 'running')", [LEAKS.profile, tripId]);
    await pool.query("INSERT INTO control_plane.relay_health (component, state, observed_at) VALUES ('relay', 'up', now()), ('whatsapp_bridge', 'connected', now())");

    const stream = await h.stream();
    await stream.next((f) => f.event === "hello");

    // Messages in and out on all three channels, with every dimension the contract has.
    const rows: AssistantEvent[] = [];
    for (const platform of ["telegram", "whatsapp", "web", null] as const) {
      rows.push(event(tripId, { platform }));
      rows.push(event(tripId, { platform, event_type: "ignored_not_addressed", outcome: "ignored_not_addressed", turn_id: null, trigger_type: "not_addressed" }));
      rows.push(event(tripId, { platform, event_type: "turn_lost", outcome: "lost_gateway_unavailable", turn_id: null }));
      rows.push(event(tripId, { platform, event_type: "reply_sent", outcome: "reply_delivered", turn_id: randomUUID(), trigger_type: null, requester_role: null, message_length_bucket: "161_640", media_kind: null }));
    }
    const written = await writeAssistantEvents(pool, rows);
    assert.deepEqual(written.rejected, []);

    // Every kind of change, each with its free text beside it.
    await pool.query("UPDATE control_plane.trips SET lifecycle_state = 'ready_private', suspended_at = now(), suspended_reason = $2, updated_at = now() WHERE id = $1", [tripId, LEAKS.suspendedReason]);
    const release = `rel_${randomBytes(6).toString("hex")}`;
    await pool.query("INSERT INTO control_plane.releases (id, source_revision, artifact_digest, application_schema, data_schema_min, data_schema_max, status) VALUES ($1, $2, $3, 1, 1, 1, 'verified')", [release, randomBytes(20).toString("hex"), `sha256:${randomBytes(32).toString("hex")}`]);
    await pool.query("UPDATE control_plane.trips SET current_release_id = $2 WHERE id = $1", [tripId, release]);
    await pool.query(
      "INSERT INTO control_plane.trip_rollouts (id, trip_id, to_release_id, steps, result, actor, plan_digest) VALUES ($1, $2, $3, '[\"site\"]'::jsonb, 'running', $4, $5)",
      [`rollout_${randomBytes(6).toString("hex")}`, tripId, release, LEAKS.rolloutActor, `sha256:${randomBytes(32).toString("hex")}`],
    );
    await pool.query(
      "INSERT INTO control_plane.notification_outbox (id, trip_id, kind, recipient, payload, signup_request_id, notification_type, adapter, state) VALUES ($1, $2, 'trip_plan_changed', NULL, $3::jsonb, NULL, 'trip_plan_changed', 'control-plane', 'pending')",
      [`notif_${randomBytes(8).toString("hex")}`, tripId, JSON.stringify({ text: LEAKS.planText })],
    );
    await pool.query(
      "INSERT INTO control_plane.audit_events (id, actor_ref, action, target_ref, correlation_id, evidence, occurred_at) VALUES ($1, $2, 'admin.suspend_trip', $3, 'corr_0123456789abcdef', $4::jsonb, now())",
      [`audit_${randomBytes(8).toString("hex")}`, LEAKS.auditActor, tripId, JSON.stringify({ ok: true, reason: LEAKS.auditReason })],
    );

    // Wait until every kind of frame has been served, then a little longer for a late one.
    for (const kind of ["lifecycle", "release_rolled", "plan_change", "admin_action"]) {
      await stream.next((f) => f.event === "change" && (f.data as { kind: string }).kind === kind, 6000);
    }
    await stream.next((f) => f.event === "message" && stream.of("message").length >= rows.length, 6000);
    await stream.next((f) => f.event === "health");
    const snapshotBody = (await h.get("/v1/owner/live/snapshot", h.asReadKey)).body;
    const snapshot = JSON.parse(snapshotBody) as { trips: Array<{ id: string; slug: string }> };
    assert.equal(snapshot.trips.length, 0, "a suspended trip is not an active one: the snapshot lists none of this fixture's trips");
    // The suspension was a change on the stream; resume it so the snapshot has the trip too and is searched with its rows in it.
    await pool.query("UPDATE control_plane.trips SET suspended_at = NULL WHERE id = $1", [tripId]);
    const withTrip = (await h.get("/v1/owner/live/snapshot", h.asReadKey)).body;
    const parsed = JSON.parse(withTrip) as { trips: Array<{ id: string; slug: string; channels: unknown[] }>; changes: unknown[] };
    assert.equal(parsed.trips.length, 1);
    assert.ok(parsed.trips[0]!.channels.length >= 3, "the snapshot is searched with real activity in it");
    assert.ok(parsed.changes.length >= 3, "and real changes");
    await new Promise((r) => setTimeout(r, 600));

    const streamBytes = stream.bytes();
    assert.ok(streamBytes.length > 2_000, "a stream with all of that on it, not an empty one");
    assert.ok(streamBytes.includes(tripId) && withTrip.includes(tripId), "the search can find a value that IS served (the trip's id), so a clean result means something");
    // `phoneLast4` is four digits: it is seeded (the bridge's binding row holds it) but cannot be searched for, since four digits occur in a random id by chance.
    const { slug, phoneLast4: _last4, ...secrets } = LEAKS;
    for (const [name, value] of Object.entries(secrets)) {
      assert.ok(!streamBytes.includes(value), `${name} must not be on the stream`);
      assert.ok(!snapshotBody.includes(value) && !withTrip.includes(value), `${name} must not be in the snapshot`);
    }
    // The alias, the profile, the chat ids and every uuid the rows carried (a turn id or an event id is a join key to a conversation).
    for (const value of [waAlias, LEAKS.profile, LEAKS.telegramChatId]) {
      assert.ok(!streamBytes.includes(value) && !withTrip.includes(value), `${value} must not be served`);
    }
    for (const row of rows) for (const uuid of [row.event_id, row.turn_id]) if (uuid) assert.ok(!streamBytes.includes(uuid) && !withTrip.includes(uuid), "no event or turn id is served");
    // The one deliberate exception, and only where it is meant to be.
    assert.ok(!streamBytes.includes(slug), "the slug is never on the stream: events name a trip by its id");
    assert.equal(parsed.trips[0]!.slug, slug, "the snapshot names the trip by slug, as /v1/owner/trips does");

    // Every frame of the stream has exactly the key set of its kind: a column added to a table later cannot ride along.
    const keysOf = (event: string, kind?: string) => [...new Set(stream.of(event).filter((f) => kind === undefined || (f.data as { kind: string }).kind === kind).map((f) => Object.keys(f.data as object).sort().join(",")))];
    assert.deepEqual(keysOf("message"), ["at,channel,direction,kind,outcome,role,seq,trip"]);
    assert.deepEqual(keysOf("change", "lifecycle"), ["at,kind,state,suspended,trip"]);
    assert.deepEqual(keysOf("change", "release_rolled"), ["at,failedStep,from,kind,result,to,trip"]);
    assert.deepEqual(keysOf("change", "plan_change"), ["at,kind,trip"]);
    assert.deepEqual(keysOf("change", "admin_action"), ["action,at,kind,trip"]);
    assert.deepEqual(keysOf("hello"), ["cursor,heartbeatMs,resumed"]);
    assert.deepEqual(keysOf("heartbeat"), ["at"]);
    const healthKeys = [...new Set(stream.of("health").map((f) => Object.keys(f.data as object).sort().join(",")))];
    assert.deepEqual(healthKeys, ["at,database,documentStore,events,gateways,relay,systemSendRefusals,whatsappBridge"]);
    // The vocabulary of every closed field: nothing outside it.
    for (const f of stream.of("message")) {
      const m = f.data as { channel: string; direction: string; trip: string };
      assert.ok(["telegram", "whatsapp", "web", "unknown"].includes(m.channel));
      assert.ok(["in", "out"].includes(m.direction));
      const role = (f.data as { role: string | null }).role;
      assert.ok(role === null ? m.direction === "out" : ["organizer", "member", "unknown"].includes(role), "role is one of three words, and only on a message in");
      assert.equal(m.trip, tripId);
    }
    stream.close();
  });
});
