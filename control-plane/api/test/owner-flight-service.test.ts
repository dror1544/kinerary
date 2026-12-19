/**
 * The owner dashboard's flight service panel (the shared flight status service, docs/specs/sprint-9/x-flight-status-service.md, S-10 and S-11): the
 * read route over a real database and the real app, with one block per provider. Counts and states only; nothing that names a flight, a person or a key.
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { FlightServiceSetup } from "../src/owner-flight-service.js";
import { testDatabaseUrl } from "./support/test-database.js";
import { mkTrip } from "./support/whatsapp-fixture.js";
import { httpGet, ownerHeaders, startLiveHarness, type LiveHarness } from "./support/owner-live-fixture.js";

const SKIP = !testDatabaseUrl();
const SETUP: FlightServiceSetup = {
  started: true, reason: null, order: ["aerodatabox", "aviationstack"],
  providers: [
    { id: "aerodatabox", configured: true, available: true, monthlyCalls: 180, tripCalls: 45 },
    { id: "aviationstack", configured: false, available: false, monthlyCalls: 90, tripCalls: 22 },
  ],
};

describe("owner flight service panel", { skip: SKIP }, () => {
  let h: LiveHarness;
  before(async () => { h = await startLiveHarness({ live: null, flightService: SETUP }); });
  after(async () => { await h?.close(); });
  const month = () => new Date().toISOString().slice(0, 7);
  const read = async (headers = h.asReadKey) => {
    const r = await h.get("/v1/owner/flight-service", headers);
    return { status: r.status, text: r.body, body: r.status === 200 ? JSON.parse(r.body) : null };
  };
  const adb = (body: { providers: Array<{ id: string }> }) => body.providers.find((p) => p.id === "aerodatabox") as Record<string, any>;
  const avs = (body: { providers: Array<{ id: string }> }) => body.providers.find((p) => p.id === "aviationstack") as Record<string, any>;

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
      const r = await httpGet(h.port, "/v1/owner/flight-service", h.asSession, method);
      assert.ok(r.status === 404 || r.status === 405, `${method} → ${r.status}`);
    }
  });

  test("a fresh service: running, the order, one block per provider; a provider with no key says so", async () => {
    const { body } = await read();
    assert.deepEqual(body.feed, { state: "running", reason: null });
    assert.deepEqual(body.order, ["aerodatabox", "aviationstack"]);
    assert.equal(adb(body).setup, "ready");
    assert.equal(adb(body).key, "unknown");
    assert.deepEqual([adb(body).used, adb(body).cap, adb(body).remaining, adb(body).tripCap], [0, 180, 180, 45]);
    assert.equal(avs(body).setup, "no_key");
    assert.equal(avs(body).cap, 90);
  });

  test("each provider's calls count against its own cap and its own trip share", async () => {
    const a = await mkTrip(h.pool);
    const b = await mkTrip(h.pool);
    const slug = async (id: string) => (await h.pool.query<{ slug: string }>("SELECT slug FROM control_plane.trips WHERE id = $1", [id])).rows[0]!.slug;
    await h.pool.query("INSERT INTO control_plane.flight_provider_calls (month, provider, trip_id, calls) VALUES ($1,'aerodatabox',$2,45), ($1,'aerodatabox',$3,100), ($1,'aviationstack',$2,7)", [month(), a, b]);
    const { body } = await read();
    assert.equal(adb(body).used, 145);
    assert.equal(adb(body).remaining, 35);
    assert.equal(adb(body).nearlySpent, true);
    assert.equal(adb(body).spent, false);
    assert.deepEqual(adb(body).trips.map((t: { slug: string; calls: number; spent: boolean }) => [t.slug, t.calls, t.spent]), [[await slug(b), 100, true], [await slug(a), 45, true]]);
    assert.equal(avs(body).used, 7, "the other provider's calls are its own");
    assert.equal(avs(body).spent, false);
    await h.pool.query("UPDATE control_plane.flight_provider_calls SET calls = 180 WHERE trip_id = $1 AND provider = 'aerodatabox'", [b]);
    assert.equal(adb((await read()).body).spent, true);
  });

  test("a provider's key state follows ITS latest answer; the failure code is a closed code", async () => {
    await h.pool.query("INSERT INTO control_plane.flight_provider_state (provider, last_success_at) VALUES ('aerodatabox', now() - interval '2 hours') ON CONFLICT (provider) DO UPDATE SET last_success_at = EXCLUDED.last_success_at, last_key_refused_at = NULL");
    assert.equal(adb((await read()).body).key, "accepted");
    assert.equal(avs((await read()).body).key, "unknown");
    await h.pool.query("UPDATE control_plane.flight_provider_state SET last_key_refused_at = now(), last_failure_at = now(), last_failure_code = 'PROVIDER_HTTP_401' WHERE provider = 'aerodatabox'");
    const refused = adb((await read()).body);
    assert.equal(refused.key, "refused");
    assert.equal(refused.lastFailureCode, "PROVIDER_HTTP_401");
    await h.pool.query("UPDATE control_plane.flight_provider_state SET last_success_at = now() + interval '1 minute' WHERE provider = 'aerodatabox'");
    assert.equal(adb((await read()).body).key, "accepted", "a later success wins");
    await assert.rejects(h.pool.query("UPDATE control_plane.flight_provider_state SET last_failure_code = 'not a code!' WHERE provider = 'aerodatabox'"));
    await assert.rejects(h.pool.query("INSERT INTO control_plane.flight_provider_state (provider) VALUES ('somebody-else')"), "only the two providers");
  });

  test("a failure code outside the provider client's own words reads as a generic one", async () => {
    await h.pool.query("UPDATE control_plane.flight_provider_state SET last_failure_code = 'UPPERCANARY123', last_key_refused_at = NULL WHERE provider = 'aerodatabox'");
    const { body, text } = await read();
    assert.equal(adb(body).lastFailureCode, "PROVIDER_ERROR");
    assert.equal(text.includes("CANARY"), false);
  });

  test("the answer names no flight, no person, no key: its keys are the closed set", async () => {
    const { status, body, text } = await read();
    assert.equal(status, 200, text);
    assert.deepEqual(Object.keys(body).sort(), ["feed", "month", "order", "providers"]);
    for (const p of body.providers) {
      assert.deepEqual(Object.keys(p).sort(), ["cap", "id", "key", "lastFailureAt", "lastFailureCode", "lastKeyRefusedAt", "lastSuccessAt", "nearlySpent", "remaining", "setup", "spent", "tripCap", "trips", "used"].sort());
    }
    assert.equal(/AERODATABOX_API|AVIATIONSTACK_API|access_key|passenger|confirmation/i.test(text), false);
  });

  test("each read is audited", async () => {
    const rows = await h.pool.query("SELECT count(*)::int AS n FROM control_plane.audit_events WHERE action = 'owner.read.flight_service'");
    assert.ok(rows.rows[0].n >= 1);
  });

  // These start a second harness, which resets the shared test database: they stay last.
  test("a disabled feed says why, from a closed word; the order follows the setup", async () => {
    const off = await startLiveHarness({ live: null, flightService: { ...SETUP, started: false, reason: "no_key", order: ["aviationstack", "aerodatabox"] } });
    try {
      const r = JSON.parse((await off.get("/v1/owner/flight-service", off.asReadKey)).body);
      assert.deepEqual(r.feed, { state: "disabled", reason: "no_key" });
      assert.deepEqual(r.order, ["aviationstack", "aerodatabox"]);
    } finally { await off.close(); }
  });

  test("the feed's setup is read at request time: a poller that starts later turns the panel from disabled to running", async () => {
    const setup: FlightServiceSetup = { ...SETUP, started: false, reason: "no_notifications" };
    const live = await startLiveHarness({ live: null, flightService: setup });
    try {
      assert.deepEqual(JSON.parse((await live.get("/v1/owner/flight-service", live.asReadKey)).body).feed, { state: "disabled", reason: "no_notifications" });
      setup.started = true; setup.reason = null;
      assert.deepEqual(JSON.parse((await live.get("/v1/owner/flight-service", live.asReadKey)).body).feed, { state: "running", reason: null });
    } finally { await live.close(); }
  });
});
