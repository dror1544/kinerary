/**
 * The owner dashboard's flight service panel (the shared flight status service, docs/specs/sprint-9/x-flight-status-service.md): the read route
 * over a real database and the real app. Counts and states only; nothing that names a flight, a person or the key.
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { testDatabaseUrl } from "./support/test-database.js";
import { mkTrip } from "./support/whatsapp-fixture.js";
import { ownerHeaders, startLiveHarness, type LiveHarness } from "./support/owner-live-fixture.js";

const SKIP = !testDatabaseUrl();
const SETUP = { started: true, reason: null, monthlyCalls: 180, tripCalls: 45 } as const;

describe("owner flight service panel", { skip: SKIP }, () => {
  let h: LiveHarness;
  before(async () => { h = await startLiveHarness({ live: null, flightService: SETUP }); });
  after(async () => { await h?.close(); });
  const month = () => new Date().toISOString().slice(0, 7);
  const read = async (headers = h.asReadKey) => {
    const r = await h.get("/v1/owner/flight-service", headers);
    return { status: r.status, text: r.body, body: r.status === 200 ? JSON.parse(r.body) : null };
  };

  test("no credential, an organizer cookie and a garbled key are 401; another host is the 404 of a path that was never there", async () => {
    for (const headers of [ownerHeaders(), ownerHeaders({ cookie: "kit_session=abc; kit_csrf=abc" }), ownerHeaders({ authorization: "Bearer kok_" + "A".repeat(43) })]) {
      assert.equal((await h.get("/v1/owner/flight-service", headers)).status, 401);
    }
    assert.equal((await h.get("/v1/owner/flight-service", { host: "elsewhere.example.test", authorization: `Bearer ${h.readKey.secret}` })).status, 404);
  });

  test("a read key and a session read it; it is read-only", async () => {
    assert.equal((await read(h.asReadKey)).status, 200);
    assert.equal((await read(h.asSession)).status, 200);
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const r = await (await import("./support/owner-live-fixture.js")).httpGet(h.port, "/v1/owner/flight-service", h.asSession, method);
      assert.ok(r.status === 404 || r.status === 405, `${method} → ${r.status}`);
    }
  });

  test("a fresh service: running, key unknown, nothing used", async () => {
    const { body } = await read();
    assert.deepEqual(body.feed, { state: "running", reason: null });
    assert.equal(body.key, "unknown");
    assert.equal(body.used, 0);
    assert.equal(body.cap, 180);
    assert.equal(body.remaining, 180);
    assert.equal(body.spent, false);
    assert.deepEqual(body.trips, []);
    assert.equal(body.lastSuccessAt, null);
  });

  test("calls per trip against their share, the month against its cap, and the notices", async () => {
    const a = await mkTrip(h.pool);
    const b = await mkTrip(h.pool);
    const slug = async (id: string) => (await h.pool.query<{ slug: string }>("SELECT slug FROM control_plane.trips WHERE id = $1", [id])).rows[0]!.slug;
    await h.pool.query("INSERT INTO control_plane.flight_provider_usage (month, trip_id, calls) VALUES ($1,$2,45), ($1,$3,100)", [month(), a, b]);
    const { body } = await read();
    assert.equal(body.used, 145);
    assert.equal(body.remaining, 35);
    assert.equal(body.nearlySpent, true);
    assert.equal(body.spent, false);
    assert.deepEqual(body.trips.map((t: { slug: string; calls: number; spent: boolean }) => [t.slug, t.calls, t.spent]), [[await slug(b), 100, true], [await slug(a), 45, true]]);
    await h.pool.query("UPDATE control_plane.flight_provider_usage SET calls = 180 WHERE trip_id = $1", [b]);
    assert.equal((await read()).body.spent, true);
  });

  test("the key state follows the provider's latest answer; the failure code is a closed code", async () => {
    await h.pool.query("INSERT INTO control_plane.flight_provider_status (id, last_success_at) VALUES (1, now() - interval '2 hours') ON CONFLICT (id) DO UPDATE SET last_success_at = EXCLUDED.last_success_at, last_key_refused_at = NULL");
    assert.equal((await read()).body.key, "accepted");
    await h.pool.query("UPDATE control_plane.flight_provider_status SET last_key_refused_at = now(), last_failure_at = now(), last_failure_code = 'PROVIDER_HTTP_401' WHERE id = 1");
    const refused = (await read()).body;
    assert.equal(refused.key, "refused");
    assert.equal(refused.lastFailureCode, "PROVIDER_HTTP_401");
    await h.pool.query("UPDATE control_plane.flight_provider_status SET last_success_at = now() + interval '1 minute' WHERE id = 1");
    assert.equal((await read()).body.key, "accepted", "a later success wins");
    await assert.rejects(h.pool.query("UPDATE control_plane.flight_provider_status SET last_failure_code = 'not a code!' WHERE id = 1"));
  });

  test("a failure code outside the provider client's own words reads as a generic one", async () => {
    await h.pool.query("UPDATE control_plane.flight_provider_status SET last_failure_code = 'UPPERCANARY123', last_key_refused_at = NULL WHERE id = 1");
    const { body, text } = await read();
    assert.equal(body.lastFailureCode, "PROVIDER_ERROR");
    assert.equal(text.includes("CANARY"), false);
  });

  test("the answer names no flight, no person, no key: its keys are the closed set", async () => {
    const { status, body, text } = await read();
    assert.equal(status, 200, text);
    assert.deepEqual(Object.keys(body).sort(), ["cap", "feed", "key", "lastFailureAt", "lastFailureCode", "lastKeyRefusedAt", "lastSuccessAt", "month", "nearlySpent", "remaining", "spent", "trips", "tripCap", "used"].sort());
    assert.equal(/AERODATABOX|api[_-]?key|passenger|confirmation/i.test(text), false);
  });

  test("each read is audited", async () => {
    const rows = await h.pool.query("SELECT count(*)::int AS n FROM control_plane.audit_events WHERE action = 'owner.read.flight_service'");
    assert.ok(rows.rows[0].n >= 1);
  });
  test("a disabled feed says why, from a closed word", async () => {
    const off = await startLiveHarness({ live: null, flightService: { started: false, reason: "no_key", monthlyCalls: 180, tripCalls: 45 } });
    try {
      const r = await off.get("/v1/owner/flight-service", off.asReadKey);
      assert.deepEqual(JSON.parse(r.body).feed, { state: "disabled", reason: "no_key" });
    } finally { await off.close(); }
  });

  test("the feed's setup is read at request time: a poller that starts later turns the panel from disabled to running", async () => {
    const setup = { started: false, reason: "no_notifications" as const, monthlyCalls: 180, tripCalls: 45 };
    const live = await startLiveHarness({ live: null, flightService: setup });
    try {
      assert.deepEqual(JSON.parse((await live.get("/v1/owner/flight-service", live.asReadKey)).body).feed, { state: "disabled", reason: "no_notifications" });
      setup.started = true; (setup as { reason: string | null }).reason = null;
      assert.deepEqual(JSON.parse((await live.get("/v1/owner/flight-service", live.asReadKey)).body).feed, { state: "running", reason: null });
    } finally { await live.close(); }
  });

});
