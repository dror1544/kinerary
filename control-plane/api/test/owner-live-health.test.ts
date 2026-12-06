/**
 * The live view's switch and the relay's heartbeat (owner dashboard S4): `OWNER_LIVE_ENABLED` is on only for exactly "1" and says so either
 * way; the bridge's own words are reduced to the table's closed list before they are stored; the heartbeat writes the database's clock,
 * survives a failing database without a pile-up and says so once; and a deployment with the view on and the events off is told in the log.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type pg from "pg";
import { announceOwnerLive, bridgeStateWord, ownerLiveSetting, startRelayHealthBeat, RELAY_HEALTH_STATES } from "../src/owner-live-health.js";
import { readHealth } from "../src/owner-live.js";
import { testDatabaseUrl } from "./support/test-database.js";
import { freshDatabase } from "./support/whatsapp-fixture.js";

describe("OWNER_LIVE_ENABLED", () => {
  test("only the exact string 1 turns it on; anything else is off, and a near miss is said to be ignored", () => {
    assert.deepEqual(ownerLiveSetting({ OWNER_LIVE_ENABLED: "1" }), { enabled: true, unrecognized: false });
    assert.deepEqual(ownerLiveSetting({}), { enabled: false, unrecognized: false });
    assert.deepEqual(ownerLiveSetting({ OWNER_LIVE_ENABLED: "" }), { enabled: false, unrecognized: false });
    assert.deepEqual(ownerLiveSetting({ OWNER_LIVE_ENABLED: "0" }), { enabled: false, unrecognized: false });
    for (const raw of ["true", "yes", "on", " 1", "1 ", "2"]) assert.deepEqual(ownerLiveSetting({ OWNER_LIVE_ENABLED: raw }), { enabled: false, unrecognized: true }, raw);
  });

  test("every process says which state it is in, once, at start", () => {
    const lines: string[] = [];
    assert.equal(announceOwnerLive({}, (l) => lines.push(l), "api"), false);
    assert.equal(announceOwnerLive({ OWNER_LIVE_ENABLED: "1" }, (l) => lines.push(l), "relay", { assistant_events: false }), true);
    assert.equal(announceOwnerLive({ OWNER_LIVE_ENABLED: "yes" }, (l) => lines.push(l), "api"), false);
    assert.match(lines[0]!, /"event":"owner_live.disabled".*"level":"warn"|"level":"warn".*"event":"owner_live.disabled"/);
    assert.match(lines[1]!, /"event":"owner_live.enabled"/);
    assert.match(lines[1]!, /"assistant_events":false/);
    assert.match(lines[2]!, /"event":"owner_live.setting_unrecognized"/);
    assert.match(lines[3]!, /"event":"owner_live.disabled"/);
  });
});

describe("the bridge's state, reduced to a closed word", () => {
  test("the words the table allows pass; anything else, including a word that merely looks like one, is `other`", () => {
    assert.equal(bridgeStateWord(null), null, "no answer from the bridge yet: nothing is written");
    for (const word of ["connected", "unavailable", "logged_out", "disconnected"]) assert.equal(bridgeStateWord(word), word);
    for (const word of ["up", "Connected", "connecting", "closed", "", "+15550001111", "SENTINEL TEXT from a bridge"]) assert.equal(bridgeStateWord(word), "other", word);
    for (const word of ["connected", "x", "logged_out"]) assert.ok((RELAY_HEALTH_STATES as readonly string[]).includes(bridgeStateWord(word)!));
  });
});

describe("the relay's heartbeat", { skip: !testDatabaseUrl() }, () => {
  test("it writes the relay's row at once and the bridge's when it has answered, with the database's clock, and a later beat moves them", async () => {
    const pool = await freshDatabase();
    try {
      let bridge: string | null = null;
      const stop = startRelayHealthBeat(pool, { whatsappBridge: () => bridge }, () => {}, { intervalMs: 50 });
      try {
        await waitFor(async () => (await rows(pool)).some((r) => r.component === "relay"));
        assert.deepEqual((await rows(pool)).map((r) => r.component), ["relay"], "no bridge answer, no bridge row");
        bridge = "connected";
        await waitFor(async () => (await rows(pool)).some((r) => r.component === "whatsapp_bridge"));
        const first = (await rows(pool)).find((r) => r.component === "relay")!.observed_at;
        await waitFor(async () => (await rows(pool)).find((r) => r.component === "relay")!.observed_at > first);
        bridge = "something the bridge made up";
        await waitFor(async () => (await rows(pool)).find((r) => r.component === "whatsapp_bridge")?.state === "other");
        // What the API reads of it.
        const client = await pool.connect();
        try {
          const health = await readHealth(client, new Date());
          assert.equal(health.relay.status, "ok");
          assert.equal(health.whatsappBridge.state, "other");
          assert.equal(health.whatsappBridge.status, "down", "a bridge in a state that is not `connected` is down, and the panel says so");
        } finally { client.release(); }
      } finally { stop(); }
      // Once stopped, it is stale: the reader says so rather than showing the last word.
      await pool.query("UPDATE control_plane.relay_health SET observed_at = now() - interval '2 minutes'");
      const client = await pool.connect();
      try {
        const health = await readHealth(client, new Date());
        assert.equal(health.relay.status, "stale");
        assert.equal(health.whatsappBridge.status, "stale");
      } finally { client.release(); }
    } finally { await pool.end(); }
  });

  test("a database that fails is logged once, not once per beat, and a beat never overlaps the last; recovery is said once", async () => {
    let calls = 0, concurrent = 0, maxConcurrent = 0, failing = true;
    const broken = {
      async connect() {
        calls += 1; concurrent += 1; maxConcurrent = Math.max(maxConcurrent, concurrent);
        await new Promise((r) => setTimeout(r, 40));
        concurrent -= 1;
        if (failing) throw new Error("connection refused: SENTINEL-DB-DETAIL");
        return { query: async () => ({ rows: [] }), release() {} } as unknown as pg.PoolClient;
      },
    } as unknown as pg.Pool;
    const lines: string[] = [];
    const stop = startRelayHealthBeat(broken, { whatsappBridge: () => null }, (l) => lines.push(l), { intervalMs: 10 });
    try {
      await new Promise((r) => setTimeout(r, 300));
      assert.ok(calls >= 3, "it keeps trying");
      assert.equal(maxConcurrent, 1, "never two writes at once, however slow the database");
      assert.equal(lines.filter((l) => l.includes("owner_live.heartbeat_failed")).length, 1, "one line per run of failures");
      assert.ok(!lines.join("\n").includes("SENTINEL-DB-DETAIL"), "the driver's message is not logged");
      failing = false;
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(lines.filter((l) => l.includes("owner_live.heartbeat_recovered")).length, 1);
    } finally { stop(); }
  });
});

async function rows(pool: pg.Pool): Promise<Array<{ component: string; state: string; observed_at: Date }>> {
  return (await pool.query("SELECT component, state, observed_at FROM control_plane.relay_health ORDER BY component DESC")).rows;
}
async function waitFor(check: () => Promise<boolean>, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) assert.fail("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}
