/**
 * AC-26a, the switch half (docs/specs/sprint-10/x-trip-delete.md, S1): `trip_delete` and `owner_memory` are registered, and OFF by default.
 * "A new feature ships switched off": no trip, and no trip created from now on, has either switch on until an operator says so, and one
 * switch never turns the other on. (The other half of AC-26a, `MEMORY_MCP_ENABLED` unset answering 404 on `/mcp/memory` and `/v1/memory`,
 * belongs to S6, which builds those routes.)
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { FEATURE_SWITCHES, findSwitch, isRegisteredSwitch } from "../../../shared/feature-switches.js";
import { featureEnabled, setFeatureSwitch } from "../src/feature-switches.js";
import { testDatabaseUrl } from "./support/test-database.js";
import { freshDatabase, mkTrip } from "./support/whatsapp-fixture.js";

const SKIP = !testDatabaseUrl();

describe("trip_delete and owner_memory: the registry entries", () => {
  test("both are registered, control-plane surfaces, and not member-visible (the name of an unreleased feature is withheld)", () => {
    for (const name of ["trip_delete", "owner_memory"]) {
      const entry = findSwitch(name);
      assert.ok(entry, `${name} is not registered`);
      assert.deepEqual([...entry.surfaces], ["control_plane"], name);
      assert.equal(entry.memberVisible, false, name);
      assert.ok(entry.summary.length > 10 && !entry.summary.includes("\n"), name);
      assert.ok(isRegisteredSwitch(name));
    }
    assert.equal(FEATURE_SWITCHES.filter((s) => s.name === "trip_delete").length, 1);
  });

  test("the summaries are the spec's own words", () => {
    assert.equal(findSwitch("trip_delete")?.summary, "The owner can archive a trip or remove everything from the dashboard, through the worker and the teardown order");
    assert.equal(findSwitch("owner_memory")?.summary, "Archiving this trip makes the owner's memory copy, readable through the owner memory API and the memory MCP");
  });

  test("a neighbour name or a different case is not the switch: an unregistered name is off, everywhere", () => {
    for (const name of ["trip_deletes", "Trip_Delete", "tripdelete", "owner-memory", "trip_delete ", "memory"]) assert.equal(isRegisteredSwitch(name), false, name);
  });
});

describe("trip_delete and owner_memory: off by default, for every trip", { skip: SKIP }, () => {
  let pool: pg.Pool;
  before(async () => { pool = await freshDatabase(); });
  after(async () => { await pool.end(); });

  test("a trip that exists, and one created after, has both switches off; no setting row exists for either", async () => {
    const first = await mkTrip(pool);
    const later = await mkTrip(pool, { lifecycle: "draft" });
    for (const tripId of [first, later]) {
      for (const name of ["trip_delete", "owner_memory"]) assert.equal(await featureEnabled(pool, tripId, name), false, `${tripId} ${name}`);
    }
    const settings = await pool.query("SELECT count(*)::int AS n FROM control_plane.feature_switch_settings WHERE switch IN ('trip_delete', 'owner_memory')");
    assert.equal(settings.rows[0].n, 0, "nothing in the database turns either on");
  });

  test("turning one on for one trip turns on neither the other switch nor another trip", async () => {
    const a = await mkTrip(pool); const b = await mkTrip(pool);
    assert.ok((await setFeatureSwitch(pool, { switch: "trip_delete", enabled: true, scope: "trip", trip: a, live: true, by: "test" })).ok);
    assert.equal(await featureEnabled(pool, a, "trip_delete"), true);
    assert.equal(await featureEnabled(pool, a, "owner_memory"), false);
    assert.equal(await featureEnabled(pool, b, "trip_delete"), false);
  });

  test("a name the registry does not know cannot be set, and so can never read as on", async () => {
    const trip = await mkTrip(pool);
    const result = await setFeatureSwitch(pool, { switch: "trip_deletes", enabled: true, scope: "trip", trip, live: true, by: "test" });
    assert.equal(result.ok, false);
    assert.equal(await featureEnabled(pool, trip, "trip_deletes"), false);
  });
});
