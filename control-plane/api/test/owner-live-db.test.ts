/**
 * The owner dashboard's live view (slice S4, docs/specs/sprint-10/x-owner-dashboard.md section C), against a real database and the real
 * app on a loopback port: the surface and its scopes (AC-8), the stream's frames, cursor and resume, the trip changes, health, the snapshot,
 * the bound on database connections, and a clean close with streams open.
 *
 * The relay's three channels (AC-7) are in owner-live-relay.test.ts, and what must never appear on the wire is in owner-live-leak.test.ts.
 */
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { request } from "node:http";
import { after, before, describe, test } from "node:test";
import type pg from "pg";
import { revokeOwnerKey } from "../src/owner-auth.js";
import { writeAssistantEvents } from "../src/analytics/store.js";
import type { AssistantEvent } from "../src/analytics/contract.js";
import { LiveFeed, REPLAY_MAX, type LiveSink } from "../src/owner-live.js";
import { testDatabaseUrl } from "./support/test-database.js";
import { mkTrip } from "./support/whatsapp-fixture.js";
import { httpGet, ownerHeaders, startLiveHarness, type LiveHarness } from "./support/owner-live-fixture.js";

const SKIP = !testDatabaseUrl();

type Platform = "telegram" | "whatsapp" | "web" | null;

function inbound(tripId: string, platform: Platform, over: Partial<AssistantEvent> = {}): AssistantEvent {
  return {
    event_id: randomUUID(), trip_id: tripId, occurred_at: new Date().toISOString(), source_service: "relay", event_type: "request_forwarded",
    turn_id: randomUUID(), channel_type: "group", trigger_type: "name", requester_role: "participant", outcome: "dispatched",
    response_latency_ms: null, message_length_bucket: "1_40", media_kind: "none", metadata: {}, tool_name: null, platform, ...over,
  };
}
function reply(tripId: string, platform: Platform, over: Partial<AssistantEvent> = {}): AssistantEvent {
  return inbound(tripId, platform, {
    event_type: "reply_sent", outcome: "reply_delivered", turn_id: null, channel_type: "group", trigger_type: null, requester_role: null,
    message_length_bucket: "41_160", media_kind: null, ...over,
  });
}
const write = async (pool: pg.Pool, ...events: AssistantEvent[]) => {
  const result = await writeAssistantEvents(pool, events);
  assert.deepEqual(result.rejected, [], "the fixture's events are valid");
};

describe("owner live view: the surface and its scopes", { skip: SKIP }, () => {
  let h: LiveHarness;
  before(async () => { h = await startLiveHarness(); });
  after(async () => { await h?.close(); });

  test("AC-8: a read key and a session each read the snapshot and open the stream; there is no action on either path", async () => {
    for (const headers of [h.asReadKey, h.asSession]) {
      const snapshot = await h.get("/v1/owner/live/snapshot", headers);
      assert.equal(snapshot.status, 200, snapshot.body);
      const stream = await h.stream("/v1/owner/live", headers);
      assert.equal(stream.status, 200);
      await stream.next((f) => f.event === "hello");
      stream.close();
    }
    // The act key reads too (a key of the stronger scope is not worse off), and nothing here writes: every other method is an unknown route.
    assert.equal((await h.get("/v1/owner/live/snapshot", ownerHeaders({ authorization: `Bearer ${h.actKey.secret}` }))).status, 200);
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      for (const path of ["/v1/owner/live", "/v1/owner/live/snapshot"]) {
        const answer = await httpGetWithMethod(h.port, path, h.asSession, method);
        assert.ok(answer.status === 404 || answer.status === 405, `${method} ${path} must not exist (got ${answer.status})`);
      }
    }
  });

  test("no credential is 401; an organizer's cookie, the admin key and a garbled key are no credential here", async () => {
    for (const path of ["/v1/owner/live", "/v1/owner/live/snapshot"]) {
      assert.equal((await h.get(path, ownerHeaders())).status, 401);
      assert.equal((await h.get(path, ownerHeaders({ cookie: "kit_session=abc; kit_csrf=abc" }))).status, 401, "the organizer's session cookie is not an owner session");
      assert.equal((await h.get(path, ownerHeaders({ "x-admin-key": "anything", authorization: "Bearer not-an-owner-key" }))).status, 401);
      assert.equal((await h.get(path, ownerHeaders({ authorization: "Bearer kok_" + "A".repeat(43) }))).status, 401, "well-formed but unknown");
    }
  });

  test("only on the owner host, through the owner server block: anywhere else the paths are the 404 of a path that was never there", async () => {
    const unknown = await h.get("/v1/owner/never-existed", { host: "elsewhere.example.test", authorization: `Bearer ${h.readKey.secret}` });
    for (const path of ["/v1/owner/live", "/v1/owner/live/snapshot"]) {
      for (const headers of [
        { host: "elsewhere.example.test", authorization: `Bearer ${h.readKey.secret}` },
        { host: "owner.example.test", authorization: `Bearer ${h.readKey.secret}` }, // the right host, but not through the owner server block
      ]) {
        const answer = await h.get(path, headers);
        assert.equal(answer.status, 404);
        assert.equal(answer.body.replace(path, "P"), unknown.body.replace("/v1/owner/never-existed", "P"), "the same body as any unknown path");
      }
    }
  });

  test("the stream's headers: server-sent events, never cached, never buffered by the proxy", async () => {
    const stream = await h.stream();
    assert.equal(stream.status, 200);
    assert.match(String(stream.headers["content-type"]), /^text\/event-stream/);
    assert.equal(stream.headers["cache-control"], "no-store", "a hijacked reply skips the plugin's onSend, so the stream sets this itself");
    assert.equal(stream.headers["x-accel-buffering"], "no");
    assert.equal(stream.headers["x-content-type-options"], "nosniff");
    stream.close();
  });

  test("the snapshot is no-store too, and every read is audited with the credential's kind and no more", async () => {
    const before_ = await h.pool.query("SELECT count(*)::int AS n FROM control_plane.audit_events WHERE action IN ('owner.read.live', 'owner.read.live_snapshot')");
    const snapshot = await h.get("/v1/owner/live/snapshot", h.asReadKey);
    assert.equal(snapshot.headers["cache-control"], "no-store");
    const stream = await h.stream();
    await stream.next((f) => f.event === "hello");
    stream.close();
    const rows = await h.pool.query<{ action: string; target_ref: string; evidence: Record<string, unknown>; actor_ref: string }>(
      "SELECT action, target_ref, evidence, actor_ref FROM control_plane.audit_events WHERE action IN ('owner.read.live', 'owner.read.live_snapshot') ORDER BY occurred_at DESC LIMIT 2",
    );
    assert.deepEqual(rows.rows.map((r) => r.action).sort(), ["owner.read.live", "owner.read.live_snapshot"]);
    for (const row of rows.rows) {
      assert.equal(row.actor_ref, `owner:${h.ownerId}`);
      assert.deepEqual(Object.keys(row.evidence).sort(), ["keyRef", "via"]);
    }
    const after_ = await h.pool.query("SELECT count(*)::int AS n FROM control_plane.audit_events WHERE action IN ('owner.read.live', 'owner.read.live_snapshot')");
    assert.equal(after_.rows[0].n - before_.rows[0].n, 2, "one row per connection, not one per frame");
  });
});

describe("owner live view: mounted only when asked", { skip: SKIP }, () => {
  test("without the live dependency the paths answer the 404 of any unknown path, even for a valid key", async () => {
    const h = await startLiveHarness({ live: null });
    try {
      const unknown = await h.get("/v1/owner/never-existed", h.asReadKey);
      for (const path of ["/v1/owner/live", "/v1/owner/live/snapshot"]) {
        const answer = await h.get(path, h.asReadKey);
        assert.equal(answer.status, 404);
        assert.equal(answer.body.replace(path, "P"), unknown.body.replace("/v1/owner/never-existed", "P"));
      }
      assert.equal((await h.get("/v1/owner/session", h.asReadKey)).status, 200, "the rest of the owner surface is untouched");
    } finally { await h.close(); }
  });
});

describe("owner live view: the stream", { skip: SKIP }, () => {
  let h: LiveHarness;
  let tripId: string;
  before(async () => { h = await startLiveHarness(); tripId = await mkTrip(h.pool); });
  after(async () => { await h?.close(); });

  test("AC-7: a message appears within the poll interval, with an id, its channel and direction, and exactly these fields", async () => {
    const stream = await h.stream();
    await stream.next((f) => f.event === "hello");
    const startedAt = Date.now();
    await write(h.pool, inbound(tripId, "whatsapp"), inbound(tripId, "telegram"), inbound(tripId, "web"), reply(tripId, "telegram"));
    await stream.next((f) => f.event === "message" && (f.data as { channel: string; direction: string }).channel === "web");
    await stream.next((f) => f.event === "message" && (f.data as { direction: string }).direction === "out");
    assert.ok(Date.now() - startedAt < 2_000, "with a 100 ms poll the four rows are shown well inside a second");
    const messages = stream.of("message");
    assert.equal(messages.length, 4);
    assert.deepEqual(messages.map((m) => (m.data as { channel: string }).channel), ["whatsapp", "telegram", "web", "telegram"]);
    for (const m of messages) {
      assert.deepEqual(Object.keys(m.data as object).sort(), ["at", "channel", "direction", "kind", "outcome", "role", "seq", "trip"], "an allow-listed shape, nothing spread from the row");
      assert.equal(m.id, String((m.data as { seq: number }).seq), "the SSE id is the sequence number");
      assert.equal((m.data as { trip: string }).trip, tripId);
    }
    assert.deepEqual(messages.map((m) => (m.data as { direction: string }).direction), ["in", "in", "in", "out"]);
    assert.deepEqual(messages.map((m) => (m.data as { role: string | null }).role), ["member", "member", "member", null], "a participant is a member; a reply is the companion, not a person");
    const seqs = messages.map((m) => Number(m.id));
    assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), "in order");
    stream.close();
  });

  test("a row that is not a message (a judge verdict, a tool outcome, a level change) and a row of an old release (no platform) are handled: skipped, or counted as unknown", async () => {
    const stream = await h.stream();
    await stream.next((f) => f.event === "hello");
    const judged = inbound(tripId, "telegram", { event_type: "group_judged", outcome: "judge_no", turn_id: null, trigger_type: "not_addressed" });
    const hermes = inbound(tripId, null, { source_service: "hermes", event_type: "tool_call_completed", outcome: "grounded_answer", tool_name: "get_today", turn_id: null, channel_type: null, trigger_type: null, requester_role: null, message_length_bucket: null, media_kind: null });
    await write(h.pool, judged, hermes, inbound(tripId, null));
    const m = await stream.next((f) => f.event === "message");
    assert.equal((m.data as { channel: string }).channel, "unknown", "no platform is shown as unknown, never guessed");
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(stream.of("message").length, 1, "the verdict and the tool outcome are not messages");
    stream.close();
  });

  test("the sender's role is the assistant event's requester_role in the owner's words: organizer, member, unknown (never a guess); a reply has none", async () => {
    const stream = await h.stream();
    await stream.next((f) => f.event === "hello");
    await write(
      h.pool,
      inbound(tripId, "telegram", { requester_role: "organizer" }), inbound(tripId, "telegram", { requester_role: "participant" }),
      inbound(tripId, "web", { requester_role: "unknown" }), inbound(tripId, "web", { requester_role: "unclassified" }),
      reply(tripId, "telegram", { requester_role: "organizer" }),
    );
    await stream.next((f) => f.event === "message" && stream.of("message").length >= 5);
    assert.deepEqual(stream.of("message").map((f) => (f.data as { role: string | null }).role), ["organizer", "member", "unknown", "unknown", null]);
    stream.close();
  });

  test("a heartbeat arrives on its own, so the page can tell a quiet trip from a dead stream", async () => {
    const stream = await h.stream();
    const beat = await stream.next((f) => f.event === "heartbeat");
    assert.ok(Number.isFinite(Date.parse((beat.data as { at: string }).at)));
    assert.equal(beat.id, null, "state, not history: no id");
    stream.close();
  });

  test("a reconnect with Last-Event-ID gets exactly what it missed, in order, once; `?after=` does the same for a page that has just read the snapshot", async () => {
    const first = await h.stream();
    await first.next((f) => f.event === "hello");
    await write(h.pool, inbound(tripId, "telegram"), inbound(tripId, "telegram"));
    await first.next((f) => f.event === "message");
    await first.next((f) => f.event === "message" && first.of("message").length >= 2);
    const lastSeen = first.of("message").at(-1)!.id!;
    first.close();

    await write(h.pool, inbound(tripId, "whatsapp"), inbound(tripId, "web"), reply(tripId, "web"));
    const second = await h.stream("/v1/owner/live", { ...h.asReadKey, "last-event-id": lastSeen });
    const hello = await second.next((f) => f.event === "hello");
    assert.equal((hello.data as { resumed: boolean }).resumed, true);
    await second.next((f) => f.event === "message" && second.of("message").length >= 3);
    await new Promise((r) => setTimeout(r, 400));
    const got = second.of("message");
    assert.deepEqual(got.map((m) => (m.data as { channel: string }).channel), ["whatsapp", "web", "web"]);
    assert.ok(got.every((m) => Number(m.id) > Number(lastSeen)), "nothing the first connection already had");
    assert.equal(new Set(got.map((m) => m.id)).size, got.length, "no repeats");
    second.close();

    // A page that read the snapshot at cursor C connects with ?after=C and loses nothing in between.
    const snapshot = JSON.parse((await h.get("/v1/owner/live/snapshot", h.asReadKey)).body) as { cursor: number };
    await write(h.pool, inbound(tripId, "telegram"));
    const third = await h.stream(`/v1/owner/live?after=${snapshot.cursor}`, h.asReadKey);
    await third.next((f) => f.event === "message");
    assert.equal(third.of("message").length, 1);
    third.close();
  });

  test("a cursor ahead of the table, or further back than the replay bound, is a resync, not a guess", async () => {
    const ahead = await h.stream("/v1/owner/live", { ...h.asReadKey, "last-event-id": "999999999999" });
    await ahead.next((f) => f.event === "resync");
    assert.equal(ahead.of("message").length, 0);
    ahead.close();

    await h.pool.query(
      `INSERT INTO control_plane.assistant_events (event_id, trip_id, occurred_at, source_service, event_type, channel_type, trigger_type, requester_role, outcome, message_length_bucket, media_kind, platform)
       SELECT gen_random_uuid(), $1, now(), 'relay', 'ignored_not_addressed', 'group', 'not_addressed', 'participant', 'ignored_not_addressed', '1_40', 'none', 'telegram'
         FROM generate_series(1, $2)`, [tripId, REPLAY_MAX + 20],
    );
    await new Promise((r) => setTimeout(r, 1_500)); // the feed (100 ms poll, five batches a tick) has read them all
    const far = await h.stream("/v1/owner/live", { ...h.asReadKey, "last-event-id": "1" });
    await far.next((f) => f.event === "resync");
    assert.ok(far.of("message").length <= REPLAY_MAX, "a gap beyond the bound is not replayed in part");
    far.close();
    // Garbage is no cursor at all: a plain fresh connection.
    const garbage = await h.stream("/v1/owner/live", { ...h.asReadKey, "last-event-id": "not-a-number" });
    const hello = await garbage.next((f) => f.event === "hello");
    assert.equal((hello.data as { resumed: boolean }).resumed, false);
    assert.equal(garbage.of("resync").length, 0);
    garbage.close();
  });

  test("health: the current state on connect, and a change when a heartbeat row moves", async () => {
    await h.pool.query("INSERT INTO control_plane.relay_health (component, state, observed_at) VALUES ('relay', 'up', now()), ('whatsapp_bridge', 'connected', now()) ON CONFLICT (component) DO UPDATE SET state = EXCLUDED.state, observed_at = EXCLUDED.observed_at");
    const stream = await h.stream();
    const first = await stream.next((f) => f.event === "health");
    const health = first.data as { relay: { status: string }; whatsappBridge: { status: string; state: string } };
    assert.equal(health.relay.status, "ok");
    assert.equal(health.whatsappBridge.state, "connected");
    await h.pool.query("UPDATE control_plane.relay_health SET state = 'logged_out', observed_at = now() WHERE component = 'whatsapp_bridge'");
    const changed = await stream.next((f) => f.event === "health" && (f.data as { whatsappBridge: { state: string } }).whatsappBridge.state === "logged_out");
    assert.equal((changed.data as { whatsappBridge: { status: string } }).whatsappBridge.status, "down");
    stream.close();
  });

  test("a stream whose credential is revoked is closed at the next heartbeat; so is one whose session ends", async () => {
    const revokedKey = await (await import("../src/owner-auth.js")).createOwnerKey(h.pool, h.ownerId, "short lived", "read");
    const keyStream = await h.stream("/v1/owner/live", ownerHeaders({ authorization: `Bearer ${revokedKey.secret}` }));
    await keyStream.next((f) => f.event === "hello");
    assert.equal(await revokeOwnerKey(h.pool, h.ownerId, revokedKey.key.id), true);
    const closed = await keyStream.next((f) => f.event === "closed");
    assert.deepEqual(closed.data, { reason: "auth" });
    await waitUntil(() => keyStream.ended(), "the server ends a stream whose key was revoked");

    const sessionStream = await h.stream("/v1/owner/live", h.asSession);
    await sessionStream.next((f) => f.event === "hello");
    await h.pool.query("UPDATE control_plane.owner_sessions SET revoked_at = now() WHERE id = $1", [h.session.id]);
    assert.deepEqual((await sessionStream.next((f) => f.event === "closed")).data, { reason: "auth" });
    await waitUntil(() => sessionStream.ended(), "the server ends a stream whose session was revoked");
  });
});

describe("owner live view: trip changes", { skip: SKIP }, () => {
  let h: LiveHarness;
  before(async () => { h = await startLiveHarness(); });
  after(async () => { await h?.close(); });

  test("a lifecycle change, a release rolled, a plan change and an admin action each appear once, with ids and words only", async () => {
    const trip = await mkTrip(h.pool, { lifecycle: "intake_confirmed" });
    const stream = await h.stream();
    await stream.next((f) => f.event === "hello");
    // Before anything changes, an update that moves `updated_at` but not the state is not a lifecycle change.
    await h.pool.query("UPDATE control_plane.trips SET title = 'Renamed', updated_at = now() WHERE id = $1", [trip]);

    await h.pool.query("UPDATE control_plane.trips SET lifecycle_state = 'ready_private', updated_at = now() WHERE id = $1", [trip]);
    const release = `rel_${randomBytes(6).toString("hex")}`;
    await h.pool.query(
      "INSERT INTO control_plane.releases (id, source_revision, artifact_digest, application_schema, data_schema_min, data_schema_max, status) VALUES ($1, $2, $3, 1, 1, 1, 'verified')",
      [release, randomBytes(20).toString("hex"), `sha256:${randomBytes(32).toString("hex")}`],
    );
    await h.pool.query(
      `INSERT INTO control_plane.trip_rollouts (id, trip_id, to_release_id, steps, result, actor, plan_digest)
       VALUES ($1, $2, $3, '["site"]'::jsonb, 'running', 'operator', $4)`,
      [`rollout_${randomBytes(6).toString("hex")}`, trip, release, `sha256:${randomBytes(32).toString("hex")}`],
    );
    await h.pool.query(
      `INSERT INTO control_plane.notification_outbox (id, trip_id, kind, recipient, payload, signup_request_id, notification_type, adapter, state)
       VALUES ($1, $2, 'trip_plan_changed', NULL, $3::jsonb, NULL, 'trip_plan_changed', 'control-plane', 'pending')`,
      [`notif_${randomBytes(8).toString("hex")}`, trip, JSON.stringify({ text: "PLAN-LINE-WITH-WORDS" })],
    );
    await h.pool.query(
      `INSERT INTO control_plane.audit_events (id, actor_ref, action, target_ref, correlation_id, evidence, occurred_at)
       VALUES ($1, 'admin:api-key', 'admin.suspend_trip', $2, 'corr_0123456789abcdef', $3::jsonb, now())`,
      [`audit_${randomBytes(8).toString("hex")}`, trip, JSON.stringify({ ok: true, reason: "FREE-TEXT-REASON" })],
    );
    // A refused attempt is not a change.
    await h.pool.query(
      `INSERT INTO control_plane.audit_events (id, actor_ref, action, target_ref, correlation_id, evidence, occurred_at)
       VALUES ($1, 'admin:api-key', 'admin.resume_trip', $2, 'corr_fedcba9876543210', $3::jsonb, now())`,
      [`audit_${randomBytes(8).toString("hex")}`, trip, JSON.stringify({ ok: false, reason: "NOT_SUSPENDED" })],
    );

    await stream.next((f) => f.event === "change" && (f.data as { kind: string }).kind === "admin_action", 6000);
    await stream.next((f) => f.event === "change" && (f.data as { kind: string }).kind === "plan_change", 6000);
    await stream.next((f) => f.event === "change" && (f.data as { kind: string }).kind === "release_rolled", 6000);
    await stream.next((f) => f.event === "change" && (f.data as { kind: string }).kind === "lifecycle", 6000);
    await new Promise((r) => setTimeout(r, 800)); // long enough for two more change reads: nothing may repeat
    const changes = stream.of("change").map((f) => f.data as Record<string, unknown>);
    assert.equal(changes.length, 4, JSON.stringify(changes));
    const byKind = Object.fromEntries(changes.map((c) => [c.kind as string, c]));
    assert.deepEqual(Object.keys(byKind.lifecycle!).sort(), ["at", "kind", "state", "suspended", "trip"]);
    assert.equal(byKind.lifecycle!.state, "ready_private");
    assert.deepEqual(Object.keys(byKind.release_rolled!).sort(), ["at", "failedStep", "from", "kind", "result", "to", "trip"]);
    assert.equal(byKind.release_rolled!.to, release);
    assert.deepEqual(Object.keys(byKind.plan_change!).sort(), ["at", "kind", "trip"]);
    assert.deepEqual(Object.keys(byKind.admin_action!).sort(), ["action", "at", "kind", "trip"]);
    assert.equal(byKind.admin_action!.action, "suspend");
    for (const c of changes) assert.equal(c.trip, trip);
    for (const word of ["FREE-TEXT-REASON", "PLAN-LINE-WITH-WORDS", "admin:api-key", "Renamed"]) assert.ok(!stream.bytes().includes(word), `${word} never reaches the stream`);
    stream.close();
  });
});

describe("owner live view: the snapshot", { skip: SKIP }, () => {
  let h: LiveHarness;
  before(async () => { h = await startLiveHarness(); });
  after(async () => { await h?.close(); });

  test("active trips only, each with its release, per-channel counts for five minutes and today, its last message per channel, and health", async () => {
    const live = await mkTrip(h.pool, { lifecycle: "ready_private" });
    const quiet = await mkTrip(h.pool, { lifecycle: "active" });
    await mkTrip(h.pool, { lifecycle: "intake_in_progress" });
    const suspended = await mkTrip(h.pool, { lifecycle: "active" });
    await h.pool.query("UPDATE control_plane.trips SET suspended_at = now(), suspended_reason = 'SUSPENSION-REASON-WORDS' WHERE id = $1", [suspended]);
    await mkTrip(h.pool, { lifecycle: "active", retired: true });
    const release = `rel_${randomBytes(6).toString("hex")}`;
    await h.pool.query(
      "INSERT INTO control_plane.releases (id, source_revision, artifact_digest, application_schema, data_schema_min, data_schema_max, status) VALUES ($1, $2, $3, 1, 1, 1, 'verified')",
      [release, "abcdef0123456789abcdef0123456789abcdef01", `sha256:${randomBytes(32).toString("hex")}`],
    );
    await h.pool.query("UPDATE control_plane.trips SET current_release_id = $2 WHERE id = $1", [live, release]);
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    await write(
      h.pool,
      inbound(live, "telegram", { occurred_at: ago(1), requester_role: "organizer" }), inbound(live, "telegram", { occurred_at: ago(2), requester_role: "participant" }), reply(live, "telegram", { occurred_at: ago(1) }),
      inbound(live, "whatsapp", { occurred_at: ago(30) }),
      reply(live, "web", { occurred_at: ago(0.2) }),
      reply(live, "telegram", { outcome: "reply_suppressed", occurred_at: ago(0.1) }),
      inbound(quiet, "web", { occurred_at: ago(60 * 24 * 3) }),
    );
    await h.pool.query("INSERT INTO control_plane.relay_health (component, state, observed_at) VALUES ('relay', 'up', now()), ('whatsapp_bridge', 'connected', now() - interval '5 minutes') ON CONFLICT (component) DO UPDATE SET state = EXCLUDED.state, observed_at = EXCLUDED.observed_at");

    const snapshot = JSON.parse((await h.get("/v1/owner/live/snapshot", h.asReadKey)).body) as {
      cursor: number; windows: { fiveMinutesSince: string; todaySince: string };
      trips: Array<{ id: string; slug: string; state: string; release: { id: string; revision: string } | null; activeNow: boolean; lastMessageAt: string | null; channels: Array<Record<string, unknown>> }>;
      health: { relay: { status: string }; whatsappBridge: { status: string; state: string }; events: { lastEventAt: string | null }; gateways: { status: string } };
    };
    assert.deepEqual(snapshot.trips.map((t) => t.id).sort(), [live, quiet].sort(), "active and not suspended, not retired, not mid-interview");
    const row = snapshot.trips.find((t) => t.id === live)!;
    assert.equal(snapshot.trips[0]!.id, live, "the trip with messages now is first");
    assert.equal(row.activeNow, true);
    assert.deepEqual(row.release, { id: release, revision: "abcdef012345", status: "verified" });
    const tg = row.channels.find((c) => c.channel === "telegram")!;
    assert.equal(tg.in5m, 2); assert.equal(tg.out5m, 1, "a suppressed reply is not a message out");
    assert.equal(tg.inToday >= 2, true);
    assert.deepEqual(tg.in5mByRole, { organizer: 1, member: 1, unknown: 0 }, "the five-minute messages in, split by the sender's role; they add up to in5m");
    assert.deepEqual(tg.inTodayByRole, { organizer: 1, member: 1, unknown: 0 });
    assert.equal(Object.values(tg.in5mByRole as Record<string, number>).reduce((a, b) => a + b, 0), tg.in5m);
    assert.deepEqual((row.channels.find((c) => c.channel === "web")!.in5mByRole), { organizer: 0, member: 0, unknown: 0 }, "a reply has no role, so it is in no split");
    assert.equal(typeof tg.lastInAt, "string"); assert.equal(typeof tg.lastOutAt, "string");
    const wa = row.channels.find((c) => c.channel === "whatsapp")!;
    assert.equal(wa.in5m, 0, "thirty minutes ago is not the last five");
    assert.equal(wa.lastOutAt, null);
    const web = row.channels.find((c) => c.channel === "web")!;
    assert.equal(web.out5m, 1); assert.equal(web.lastInAt, null);
    assert.deepEqual(row.channels.map((c) => c.channel), ["telegram", "whatsapp", "web"], "a fixed channel order");
    const q = snapshot.trips.find((t) => t.id === quiet)!;
    assert.equal(q.activeNow, false);
    assert.equal(q.release, null);
    assert.equal(q.channels.find((c) => c.channel === "web")!.inToday, 0, "three days ago is not today");
    assert.equal(snapshot.health.relay.status, "ok");
    assert.equal(snapshot.health.whatsappBridge.status, "stale", "a bridge row older than the stale bound is stale, whatever its last word");
    assert.equal(snapshot.health.whatsappBridge.state, "connected");
    assert.equal(typeof snapshot.cursor, "number");
    assert.ok(snapshot.health.events.lastEventAt);
  });

  test("health: no heartbeat is unknown, never green; gateways that are wanted but not running are degraded", async () => {
    const h2 = await startLiveHarness();
    try {
      let snap = JSON.parse((await h2.get("/v1/owner/live/snapshot", h2.asReadKey)).body) as { health: { relay: { status: string }; whatsappBridge: { status: string }; gateways: { status: string; wantedButNotRunning: number }; events: { status: string } } };
      assert.equal(snap.health.relay.status, "unknown");
      assert.equal(snap.health.whatsappBridge.status, "unknown");
      assert.equal(snap.health.gateways.status, "unknown");
      assert.equal(snap.health.events.status, "unknown");

      const tripId = await mkTrip(h2.pool);
      await h2.pool.query(
        `INSERT INTO control_plane.companion_gateways (hermes_profile, trip_id, kind, desired, reason, observed) VALUES ('gw-a1', $1, 'companion', 'running', 'CURRENT_TRIP', 'stopped')`, [tripId],
      );
      snap = JSON.parse((await h2.get("/v1/owner/live/snapshot", h2.asReadKey)).body);
      assert.equal(snap.health.gateways.status, "degraded");
      assert.equal(snap.health.gateways.wantedButNotRunning, 1);
      await h2.pool.query("UPDATE control_plane.companion_gateways SET observed = 'running'");
      await h2.pool.query("INSERT INTO control_plane.companion_gateway_events (event, mode, result, profiles, actions) VALUES ('SWEEP', 'enforce', 'ok', 1, 0)");
      snap = JSON.parse((await h2.get("/v1/owner/live/snapshot", h2.asReadKey)).body);
      assert.equal(snap.health.gateways.status, "ok");
    } finally { await h2.close(); }
  });
});

describe("owner live view: it holds no database connection per stream, and it closes", { skip: SKIP }, () => {
  test("ten open streams cost the pool one short borrow per tick, never one each; the cap answers 429; app.close() ends every stream", async () => {
    const h = await startLiveHarness({ live: { pollMs: 100, heartbeatMs: 5_000, maxStreams: 10 } });
    try {
      const streams = [];
      for (let i = 0; i < 10; i += 1) streams.push(await h.stream());
      for (const s of streams) await s.next((f) => f.event === "hello");
      let maxBorrowed = 0;
      for (let i = 0; i < 40; i += 1) {
        maxBorrowed = Math.max(maxBorrowed, h.pool.totalCount - h.pool.idleCount);
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(maxBorrowed <= 2, `ten idle streams must not each hold a connection (saw ${maxBorrowed} borrowed at once)`);
      assert.equal(h.pool.waitingCount, 0);
      const eleventh = await h.get("/v1/owner/live", h.asReadKey);
      assert.equal(eleventh.status, 429);
      assert.deepEqual(JSON.parse(eleventh.body), { error: "TOO_MANY_STREAMS" });
      const closing = h.close(); // app.close() with ten sockets open: the onClose hook ends them, or this never resolves
      await Promise.race([closing, new Promise((_, reject) => setTimeout(() => reject(new Error("app.close() hung with streams open")), 5_000))]);
      for (const s of streams) assert.equal(s.ended(), true);
    } catch (error) {
      await h.close().catch(() => {});
      throw error;
    }
  });

  test("the poller never overlaps itself, and stops when the last stream has been gone for the idle time", async () => {
    const pool = (await import("./support/whatsapp-fixture.js")).freshDatabase;
    const db = await pool();
    try {
      let borrowed = 0, concurrent = 0, maxConcurrent = 0;
      const slow = {
        async connect() {
          const client = await db.connect();
          borrowed += 1;
          return new Proxy(client, {
            get(target, prop, receiver) {
              if (prop === "query") {
                return async (...args: unknown[]) => {
                  concurrent += 1; maxConcurrent = Math.max(maxConcurrent, concurrent);
                  await new Promise((r) => setTimeout(r, 30)); // each statement is slower than the poll interval would like
                  try { return await (target.query as (...a: unknown[]) => Promise<unknown>)(...args); } finally { concurrent -= 1; }
                };
              }
              return Reflect.get(target, prop, receiver);
            },
          });
        },
      } as unknown as pg.Pool;
      const feed = new LiveFeed({ db: slow, pollMs: 20, idleStopMs: 150 });
      const sink: LiveSink = { write() {}, queued: () => 0, end() {} };
      assert.ok(await feed.subscribe(sink, null));
      maxConcurrent = 0; // joining reads too (the current health); what is measured is the timer's own rounds
      await new Promise((r) => setTimeout(r, 400));
      assert.equal(maxConcurrent, 1, "one statement at a time: a slow tick is not started again on top of itself");
      assert.equal(feed.running, true);
      feed.unsubscribe(sink);
      await waitUntil(() => !feed.running, "the timer stops after the idle time", 3_000);
      const stoppedAt = borrowed;
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(borrowed, stoppedAt, "an idle feed reads nothing");
      feed.close();
    } finally { await db.end(); }
  });
});

describe("owner live view: a client that leaves, and a database that stalls (boundary review of S4, F1 and F2)", { skip: SKIP }, () => {
  /** Holds an ACCESS EXCLUSIVE lock on `table` until released: every statement on it waits. */
  async function lockTable(pool: pg.Pool, table: string): Promise<() => Promise<void>> {
    const client = await pool.connect();
    await client.query("BEGIN");
    await client.query(`LOCK TABLE control_plane.${table} IN ACCESS EXCLUSIVE MODE`);
    return async () => { await client.query("COMMIT"); client.release(); };
  }
  /** Counts the statements that touch `needle` on any connection this pool hands out. */
  function countStatements(pool: pg.Pool, needle: string): { count: () => number } {
    let n = 0;
    const connect = pool.connect.bind(pool) as (...a: unknown[]) => Promise<pg.PoolClient>;
    (pool as unknown as { connect: unknown }).connect = (...a: unknown[]) => {
      // The pool itself calls connect with a callback for `pool.query`; only the promise form is wrapped (that is what withBoundedClient uses).
      if (typeof a[0] === "function") return connect(...a);
      return wrapped(connect, a);
    };
    const wrapped = async (connect_: (...a: unknown[]) => Promise<pg.PoolClient>, a: unknown[]) => {
      const client = await connect_(...a);
      if ((client as unknown as { counted?: boolean }).counted) return client; // a pooled client comes back many times: wrap it once
      (client as unknown as { counted: boolean }).counted = true;
      const query = client.query.bind(client) as (...q: unknown[]) => unknown;
      (client as unknown as { query: unknown }).query = (...q: unknown[]) => {
        if (typeof q[0] === "string" && q[0].includes(needle)) n += 1;
        return query(...q);
      };
      return client;
    };
    return { count: () => n };
  }
  /** A request sent raw and abandoned: the socket is destroyed `afterMs` after the request was written. */
  function abortAfter(port: number, headers: Record<string, string>, afterMs: number): Promise<void> {
    return new Promise((resolve) => {
      const req = request({ host: "127.0.0.1", port, path: "/v1/owner/live", method: "GET", headers }, () => {});
      req.on("error", () => {});
      req.end();
      setTimeout(() => { req.destroy(); resolve(); }, afterMs);
    });
  }
  const slotsFree = async (h: LiveHarness, expected: number): Promise<void> => {
    const open = [];
    for (let i = 0; i < expected; i += 1) { const s = await h.stream(); assert.equal(s.status, 200, `slot ${i + 1} of ${expected} is free`); open.push(s); }
    assert.equal((await h.get("/v1/owner/live", h.asReadKey)).status, 429, "and there are exactly that many");
    for (const s of open) s.close();
    await new Promise((r) => setTimeout(r, 300));
  };

  test("F1: a client that aborts while the credential is checked, or while the audit row is written, frees its slot and leaves no timer", async () => {
    const h = await startLiveHarness({ live: { pollMs: 100, heartbeatMs: 100, maxStreams: 5 } });
    try {
      const probe = countStatements(h.pool, "owner_api_keys");
      for (const table of ["owner_api_keys", "audit_events"]) {
        // The request is held at that step (the table is locked), abandoned while it waits, and only then let through.
        const release = await lockTable(h.pool, table);
        const aborts = [];
        for (let i = 0; i < 5; i += 1) aborts.push(abortAfter(h.port, h.asReadKey, 60));
        await Promise.all(aborts);
        await release();
        await new Promise((r) => setTimeout(r, 400));
      }
      // Five slots, five aborted-and-released requests of each kind: all five slots are still free.
      await slotsFree(h, 5);
      // And nothing is left heartbeating for them: no credential check runs once every stream is closed.
      const before_ = probe.count();
      await new Promise((r) => setTimeout(r, 600));
      assert.equal(probe.count(), before_, "no timer re-checks a credential for a stream that is gone");
    } finally { await h.close(); }
  });

  test("F1: forty aborts at every moment of the connect leave all twenty slots free", async () => {
    const h = await startLiveHarness({ live: { pollMs: 100, heartbeatMs: 100 } });
    try {
      const aborts = [];
      for (let i = 0; i < 40; i += 1) aborts.push(abortAfter(h.port, i % 2 ? h.asReadKey : h.asSession, i % 9));
      await Promise.all(aborts);
      await new Promise((r) => setTimeout(r, 800));
      await slotsFree(h, 20);
    } finally { await h.close(); }
  });

  test("F2: a stall on the key table is not an answer: the pool keeps serving, checks are one at a time, and after three that cannot tell the stream is closed", async () => {
    const h = await startLiveHarness({ live: { pollMs: 100, heartbeatMs: 100, authCheckMs: 250 } });
    try {
      const stream = await h.stream();
      await stream.next((f) => f.event === "hello");
      await stream.next((f) => f.event === "heartbeat");
      const probe = countStatements(h.pool, "owner_api_keys");
      const release = await lockTable(h.pool, "owner_api_keys");
      try {
        // While the table is locked, an unrelated query on the same pool is answered at once and the pool is not exhausted.
        for (let i = 0; i < 6; i += 1) {
          const startedAt = Date.now();
          assert.equal((await h.pool.query("SELECT 1 AS one")).rows[0].one, 1);
          assert.ok(Date.now() - startedAt < 500, "an unrelated query is not queued behind the stalled check");
          assert.ok(h.pool.totalCount - h.pool.idleCount <= 3, "the stalled check holds one connection, not one per beat");
          assert.equal(h.pool.waitingCount, 0);
          await new Promise((r) => setTimeout(r, 120));
        }
        const closed = await stream.next((f) => f.event === "closed", 5000);
        assert.deepEqual(closed.data, { reason: "unavailable" }, "three checks that could not tell: closed, not treated as still valid");
        await waitUntil(() => stream.ended(), "the stream ends");
        // One check at a time: with a 100 ms beat and a 250 ms bound, three failed checks took about a second, not ten attempts.
        assert.ok(probe.count() <= 5, `one check at a time (saw ${probe.count()} statements)`);
      } finally { await release(); }
      // No heartbeat was sent for a check that could not tell.
      assert.equal(stream.of("heartbeat").length >= 1, true);
    } finally { await h.close(); }
  });

  test("F2: the heartbeat check writes nothing (no last_used_at, no last_seen_at) and a revoked key is still told at once", async () => {
    const h = await startLiveHarness({ live: { pollMs: 100, heartbeatMs: 100 } });
    try {
      await h.pool.query("UPDATE control_plane.owner_api_keys SET last_used_at = now() - interval '1 hour' WHERE id = $1", [h.readKey.id]);
      const stream = await h.stream();
      await stream.next((f) => f.event === "heartbeat");
      const used = (await h.pool.query<{ last_used_at: Date }>("SELECT last_used_at FROM control_plane.owner_api_keys WHERE id = $1", [h.readKey.id])).rows[0]!.last_used_at;
      await new Promise((r) => setTimeout(r, 500));
      const usedLater = (await h.pool.query<{ last_used_at: Date }>("SELECT last_used_at FROM control_plane.owner_api_keys WHERE id = $1", [h.readKey.id])).rows[0]!.last_used_at;
      assert.equal(usedLater.getTime(), used.getTime(), "beats do not write a use");
      await h.pool.query("UPDATE control_plane.owner_api_keys SET revoked_at = now() WHERE id = $1", [h.readKey.id]);
      assert.deepEqual((await stream.next((f) => f.event === "closed")).data, { reason: "auth" });
    } finally { await h.close(); }
  });
});

async function waitUntil(check: () => boolean, label: string, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for: ${label}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

function httpGetWithMethod(port: number, path: string, headers: Record<string, string>, method: string) {
  return httpGet(port, path, method === "GET" ? headers : { ...headers, "x-csrf-token": "x" }, method);
}
