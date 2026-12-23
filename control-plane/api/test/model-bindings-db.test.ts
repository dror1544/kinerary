/**
 * Owner dashboard F3 (docs/specs/sprint-10/x-owner-f3-scoped-bindings.md): the store for a trip's or an account's model chain.
 * Save, replace, remove, the history, the limit, and what a deleted trip or account takes with it.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { applyMigrations } from "../src/migrations.js";
import {
  listScopedBindings, loadScopedBindings, MAX_SCOPED_BINDINGS, setScopedBinding, TooManyBindingsError,
} from "../src/model-bindings.js";
import { testDatabaseUrl, testPool } from "./support/test-database.js";

const skip = !testDatabaseUrl();
const migrationsDir = fileURLToPath(new URL("../../db/migrations/", import.meta.url));
const suffix = randomBytes(4).toString("hex");
const id = (prefix: string) => `${prefix}_${suffix}${randomBytes(6).toString("hex")}`;
const WHO = `sha256:${"a".repeat(64)}`;

let pool: pg.Pool;
async function trip(): Promise<string> {
  const tripId = id("trip");
  await pool.query("INSERT INTO control_plane.trips(id, slug, lifecycle_state, title) VALUES ($1, $2, 'active', 't')", [tripId, `f3-${randomBytes(5).toString("hex")}`]);
  return tripId;
}
async function user(): Promise<string> {
  const userId = id("user");
  await pool.query("INSERT INTO control_plane.users(id, status, display_name) VALUES ($1, 'active', 'n')", [userId]);
  return userId;
}
const history = async () => (await pool.query("SELECT scope, scope_id, task, runner, model, fallbacks FROM control_plane.model_binding_history ORDER BY changed_at, id")).rows;

describe("scoped model bindings store", { skip: skip ? "no CONTROL_PLANE_TEST_DATABASE_URL" : false }, () => {
  before(async () => {
    pool = testPool();
    const client = await pool.connect();
    try {
      await client.query("DROP SCHEMA IF EXISTS control_plane CASCADE");
      await client.query("DROP TABLE IF EXISTS public.control_plane_schema_migrations");
      await applyMigrations(client, migrationsDir);
    } finally { client.release(); }
  });
  after(async () => { await pool.end(); });
  beforeEach(async () => {
    await pool.query("DELETE FROM control_plane.model_bindings");
  });

  test("nothing saved loads as nothing", async () => {
    const loaded = await loadScopedBindings(pool);
    assert.equal(loaded.trip.size, 0);
    assert.equal(loaded.user.size, 0);
  });

  test("a chain saved for a trip and one for an account load under their own scope, fallbacks included", async () => {
    const t = await trip();
    const u = await user();
    await setScopedBinding(pool, { scope: "trip", scopeId: t, task: "interpret", binding: { runner: "claude", model: "claude-sonnet-5-5", fallbacks: [{ runner: "openrouter", model: "x/y" }] }, changedBy: WHO });
    await setScopedBinding(pool, { scope: "user", scopeId: u, task: "read_image", binding: { runner: "codex", model: "m" }, changedBy: WHO });
    const loaded = await loadScopedBindings(pool);
    assert.deepEqual(loaded.trip.get(t)?.get("interpret"), { runner: "claude", model: "claude-sonnet-5-5", fallbacks: [{ runner: "openrouter", model: "x/y" }] });
    assert.deepEqual(loaded.user.get(u)?.get("read_image"), { runner: "codex", model: "m" });
    assert.equal(loaded.trip.get(t)?.get("read_image"), undefined);
    assert.equal((await listScopedBindings(pool)).length, 2);
  });

  test("replacing keeps one row and drops fallbacks the new chain does not carry; each change is one history row", async () => {
    const t = await trip();
    const before = (await history()).length;
    await setScopedBinding(pool, { scope: "trip", scopeId: t, task: "interpret", binding: { runner: "claude", model: "a", fallbacks: [{ runner: "codex", model: "b" }] }, changedBy: WHO });
    await setScopedBinding(pool, { scope: "trip", scopeId: t, task: "interpret", binding: { runner: "codex", model: "c" }, changedBy: WHO });
    assert.deepEqual((await loadScopedBindings(pool)).trip.get(t)?.get("interpret"), { runner: "codex", model: "c" });
    await setScopedBinding(pool, { scope: "trip", scopeId: t, task: "interpret", binding: null, changedBy: WHO });
    assert.equal((await loadScopedBindings(pool)).trip.size, 0);
    const rows = (await history()).slice(before);
    assert.deepEqual(rows.map((row) => [row.scope_id, row.runner, row.model]), [[t, "claude", "a"], [t, "codex", "c"], [t, null, null]]);
    // Removing what is not there is not a change.
    await setScopedBinding(pool, { scope: "trip", scopeId: t, task: "interpret", binding: null, changedBy: WHO });
    assert.equal((await history()).length, before + 3);
  });

  test("the history is append-only", async () => {
    const t = await trip();
    await setScopedBinding(pool, { scope: "trip", scopeId: t, task: "interpret", binding: { runner: "claude", model: "a" }, changedBy: WHO });
    await assert.rejects(pool.query("DELETE FROM control_plane.model_binding_history"), /append-only/);
    await assert.rejects(pool.query("UPDATE control_plane.model_binding_history SET task = 'x_y'"), /append-only/);
  });

  test("an unknown trip or account, and an id of the other kind, are refused by the table", async () => {
    const u = await user();
    await assert.rejects(setScopedBinding(pool, { scope: "trip", scopeId: id("trip"), task: "interpret", binding: { runner: "claude", model: "a" }, changedBy: WHO }));
    await assert.rejects(setScopedBinding(pool, { scope: "user", scopeId: id("user"), task: "interpret", binding: { runner: "claude", model: "a" }, changedBy: WHO }));
    await assert.rejects(setScopedBinding(pool, { scope: "trip", scopeId: u, task: "interpret", binding: { runner: "claude", model: "a" }, changedBy: WHO }));
    assert.equal((await listScopedBindings(pool)).length, 0);
  });

  test("a deleted trip or account takes its chains with it and leaves the history", async () => {
    const t = await trip();
    const u = await user();
    await setScopedBinding(pool, { scope: "trip", scopeId: t, task: "interpret", binding: { runner: "claude", model: "a" }, changedBy: WHO });
    await setScopedBinding(pool, { scope: "user", scopeId: u, task: "interpret", binding: { runner: "claude", model: "a" }, changedBy: WHO });
    const recorded = (await history()).length;
    await pool.query("DELETE FROM control_plane.trips WHERE id = $1", [t]);
    await pool.query("DELETE FROM control_plane.users WHERE id = $1", [u]);
    assert.equal((await listScopedBindings(pool)).length, 0);
    assert.equal((await history()).length, recorded);
  });

  test("the relay's load leaves out a retired trip's and a deleted account's chains; the list for the pages keeps them", async () => {
    const live = await trip();
    const retired = id("trip");
    await pool.query("INSERT INTO control_plane.trips(id, slug, lifecycle_state, title) VALUES ($1, $2, 'sealed', 't')", [retired, `retired-f3-${randomBytes(5).toString("hex")}`]);
    const here = await user();
    const gone = await user();
    for (const [scope, scopeId] of [["trip", live], ["trip", retired], ["user", here], ["user", gone]] as const) {
      await setScopedBinding(pool, { scope, scopeId, task: "interpret", binding: { runner: "claude", model: "a" }, changedBy: WHO });
    }
    await pool.query("UPDATE control_plane.users SET status = 'deleted' WHERE id = $1", [gone]);
    const loaded = await loadScopedBindings(pool);
    assert.deepEqual([...loaded.trip.keys()], [live]);
    assert.deepEqual([...loaded.user.keys()], [here]);
    assert.equal((await listScopedBindings(pool)).length, 4);
  });

  test("a new chain over the limit is refused; replacing one that exists is not", async () => {
    const t = await trip();
    const u = await user();
    const users: string[] = [];
    for (let i = 0; i < MAX_SCOPED_BINDINGS / 5; i += 1) users.push(await user());
    const tasks = ["interpret", "extract_intake", "extract_itinerary", "read_image", "group_judge"] as const;
    for (const each of users) {
      for (const task of tasks) await setScopedBinding(pool, { scope: "user", scopeId: each, task, binding: { runner: "claude", model: "a" }, changedBy: WHO });
    }
    assert.equal((await listScopedBindings(pool)).length, MAX_SCOPED_BINDINGS);
    await assert.rejects(setScopedBinding(pool, { scope: "trip", scopeId: t, task: "interpret", binding: { runner: "claude", model: "a" }, changedBy: WHO }), TooManyBindingsError);
    await assert.rejects(setScopedBinding(pool, { scope: "user", scopeId: u, task: "interpret", binding: { runner: "claude", model: "a" }, changedBy: WHO }), TooManyBindingsError);
    await setScopedBinding(pool, { scope: "user", scopeId: users[0]!, task: "interpret", binding: { runner: "codex", model: "b" }, changedBy: WHO });
    assert.deepEqual((await loadScopedBindings(pool)).user.get(users[0]!)?.get("interpret"), { runner: "codex", model: "b" });
  });
});
