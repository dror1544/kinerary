/**
 * AC-17 (docs/specs/sprint-10/x-trip-delete.md): the inventory of a trip's data is complete.
 *
 * The control plane's half, derived from `pg_constraint` and never from a hand-kept list: every table with a foreign key to
 * `control_plane.trips` must be named in `TRIP_TABLES` (trip-data-inventory.ts), and every name in it must still be such a table.
 * `trip-clear.ts`'s module doc records four rounds (F1, R6-2, R7-4, R8-1) in which a hand-kept list of tables went stale; this
 * is the same guard, for the whole trip.
 *
 * Two further guards the foreign keys alone cannot give:
 *   - a table that keeps a trip's id with NO foreign key (a usage ledger, a history) is named in `TRIP_ID_TABLES_WITHOUT_FK`,
 *     found by looking for trip-id columns, so a new one cannot be forgotten either;
 *   - the trip site's own tables (`SITE_TABLES`) are checked against the CREATE TABLE statements in server/. The booted-site
 *     `sqlite_master` half of AC-17 is `tests/trip-site-tables.test.js`, which this task does not own (see the handover).
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import {
  CLOSE_ACTIONS, PURGE_ACTIONS, SITE_TABLES, TRIP_ID_TABLES_WITHOUT_FK, TRIP_REFERENCED_BY_VALUE, TRIP_TABLES, TRIPS_ROW,
} from "../src/trip-data-inventory.js";
import { freshDatabase } from "./support/whatsapp-fixture.js";
import { testDatabaseUrl } from "./support/test-database.js";

const SKIP = !testDatabaseUrl();
const bare = (name: string) => name.replace(/^control_plane\./, "");

describe("trip data inventory: the control-plane half (pg_constraint)", { skip: SKIP }, () => {
  let pool: pg.Pool;
  before(async () => { pool = await freshDatabase(); });
  after(async () => { await pool.end(); });

  test("every table with a foreign key to trips is named in the inventory, by pg_constraint, not by a hand-kept list", async () => {
    const found = await pool.query<{ child: string; col: string; del: string }>(
      `SELECT c.conrelid::regclass::text AS child, a.attname AS col, c.confdeltype AS del
         FROM pg_constraint c
         JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
        WHERE c.confrelid = 'control_plane.trips'::regclass AND c.contype = 'f'
        ORDER BY 1, 2`);
    const discovered = found.rows.map((r) => bare(r.child)).sort();
    assert.deepEqual(
      [...new Set(discovered)], Object.keys(TRIP_TABLES).sort(),
      "a migration added (or dropped) a table with a foreign key to trips without teaching trip-data-inventory.ts about it: " +
        "say what Close and what Purge do to its rows");
    // The column the inventory names is the column that carries the foreign key.
    for (const row of found.rows) {
      assert.equal(TRIP_TABLES[bare(row.child)]?.column, row.col, `${bare(row.child)}: the inventory names a different column than the foreign key's`);
    }
  });

  test("a table whose foreign key has ON DELETE SET NULL is marked so: its trip id goes when the trips row does, by its own constraint", async () => {
    const setNull = await pool.query<{ child: string }>(
      `SELECT c.conrelid::regclass::text AS child FROM pg_constraint c
        WHERE c.confrelid = 'control_plane.trips'::regclass AND c.contype = 'f' AND c.confdeltype = 'n'`);
    for (const row of setNull.rows) {
      const entry = TRIP_TABLES[bare(row.child)]!;
      assert.ok(entry.purge === "keep_id_only" || entry.purge === "delete", `${bare(row.child)} is ON DELETE SET NULL: the purge either deletes its rows or keeps them with no trip id`);
    }
    // And the other way round: a table marked as kept with its trip id nulled really is SET NULL.
    for (const [name, entry] of Object.entries(TRIP_TABLES)) {
      if (entry.purge !== "keep_id_only") continue;
      assert.ok(setNull.rows.some((r) => bare(r.child) === name), `${name} is marked keep_id_only but its foreign key is not ON DELETE SET NULL, so its rows would block the purge`);
    }
  });

  test("a table marked cascade really cascades, and one that does not cascade is never marked so", async () => {
    const cascades = new Set((await pool.query<{ child: string }>(
      `SELECT c.conrelid::regclass::text AS child FROM pg_constraint c
        WHERE c.confrelid = 'control_plane.trips'::regclass AND c.contype = 'f' AND c.confdeltype = 'c'`)).rows.map((r) => bare(r.child)));
    for (const [name, entry] of Object.entries(TRIP_TABLES)) {
      assert.equal(entry.purge === "cascade", cascades.has(name), `${name}: purge "${entry.purge}" disagrees with its foreign key's ON DELETE`);
    }
  });

  test("the memory copy's tables are in it, and cascade (the purge of the trip row takes them)", () => {
    for (const name of ["trip_memory_items", "trip_memory_snapshots"]) {
      assert.equal(TRIP_TABLES[name]?.purge, "cascade", name);
    }
  });

  test("every entry says what Close and Purge do, from a closed list, and the two phases never contradict", () => {
    for (const [name, entry] of Object.entries(TRIP_TABLES)) {
      assert.ok((CLOSE_ACTIONS as readonly string[]).includes(entry.close), `${name}: close "${entry.close}"`);
      assert.ok((PURGE_ACTIONS as readonly string[]).includes(entry.purge), `${name}: purge "${entry.purge}"`);
      assert.ok(entry.why.length >= 8 && !entry.why.includes("\n"), `${name} has no one-line reason`);
      // A row that is kept (id-only) is not first emptied by Close.
      if (entry.purge === "keep_id_only") assert.equal(entry.close, "kept", `${name}`);
    }
  });

  test("the rows the spec names as kept after a purge are exactly the id-only records, and nothing else is kept", () => {
    // owner, 2026-12-25: audit_events, the usage ledger, assistant_events and funnel_events stay; "Kinerary's earlier copies"
    // (trip_clear_archives, trip_suspension_history) and every teardown backup go.
    const kept = Object.entries(TRIP_TABLES).filter(([, e]) => e.purge === "keep_id_only").map(([n]) => n).sort();
    assert.deepEqual(kept, ["assistant_events", "companion_gateway_events", "funnel_events"]);
    assert.equal(TRIP_TABLES.trip_clear_archives?.purge, "delete");
    assert.equal(TRIP_TABLES.trip_suspension_history?.purge, "delete");
  });

  test("Close does to chat bindings, tokens, codes, links and the route what teardown-trip.py does (and revoke comes before close)", () => {
    assert.equal(TRIP_TABLES.telegram_chat_bindings?.close, "closed");
    assert.equal(TRIP_TABLES.telegram_group_binding_tokens?.close, "expired");
    assert.equal(TRIP_TABLES.chat_binding_codes?.close, "expired");
    assert.equal(TRIP_TABLES.telegram_organizer_trip_links?.close, "revoked");
    assert.equal(TRIP_TABLES.telegram_member_links?.close, "revoked");
    assert.equal(TRIP_TABLES.runtime_routes?.close, "cleared");
    assert.equal(TRIP_TABLES.companion_gateways?.close, "pinned_off");
    assert.equal(TRIP_TABLES.trip_documents?.close, "unstored");
  });

  test("the trips row itself: its slug is retired at Close and the row is deleted at Purge", () => {
    assert.equal(TRIPS_ROW.close, "slug_retired");
    assert.equal(TRIPS_ROW.purge, "delete");
  });

  test("every table that keeps a trip id with no foreign key is named, found by looking for trip-id columns", async () => {
    const found = await pool.query<{ table_name: string; column_name: string }>(
      `SELECT c.table_name, c.column_name
         FROM information_schema.columns c
         JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
        WHERE c.table_schema = 'control_plane' AND c.column_name ~ '(^|_)trip_id$'
          AND NOT EXISTS (
            SELECT 1 FROM pg_constraint k
             WHERE k.contype = 'f' AND k.confrelid = 'control_plane.trips'::regclass
               AND k.conrelid = ('control_plane.' || c.table_name)::regclass
               AND (SELECT attnum FROM pg_attribute WHERE attrelid = k.conrelid AND attname = c.column_name) = ANY (k.conkey))
        ORDER BY 1, 2`);
    const discovered = found.rows.map((r) => `${r.table_name}.${r.column_name}`).sort();
    assert.deepEqual(
      discovered, Object.entries(TRIP_ID_TABLES_WITHOUT_FK).map(([t, e]) => `${t}.${e.column}`).sort(),
      "a table keeps a trip id with no foreign key to trips: say in trip-data-inventory.ts whether the purge deletes it or keeps it");
  });

  test("a trip's id kept by value (audit_events.target_ref, owner_alerts.subject) is named, its column exists, and the rows stay", async () => {
    assert.deepEqual(Object.keys(TRIP_REFERENCED_BY_VALUE).sort(), ["audit_events", "owner_alerts"]);
    for (const [table, entry] of Object.entries(TRIP_REFERENCED_BY_VALUE)) {
      const column = await pool.query(
        `SELECT 1 FROM information_schema.columns WHERE table_schema = 'control_plane' AND table_name = $1 AND column_name = $2`,
        [table, entry.column]);
      assert.equal(column.rowCount, 1, `${table}.${entry.column}`);
      assert.equal(entry.purge, "keep_id_only", table);
    }
  });

  test("the tombstone is kept, and it has no foreign key to trips (it must outlive the purge)", async () => {
    assert.equal(TRIP_ID_TABLES_WITHOUT_FK.trip_deletion_requests?.purge, "keep_id_only");
    const fk = await pool.query(
      `SELECT 1 FROM pg_constraint WHERE conrelid = 'control_plane.trip_deletion_requests'::regclass AND contype = 'f'`);
    assert.equal(fk.rowCount, 0, "trip_deletion_requests must have no foreign key at all");
  });
});

describe("trip data inventory: the trip site's tables", () => {
  const repo = fileURLToPath(new URL("../../../", import.meta.url));
  /** Every table the site's own code creates, by its CREATE TABLE statements (server/, not node_modules). */
  function createdTables(): string[] {
    const found = new Set<string>();
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        if (entry === "node_modules") continue;
        const path = join(dir, entry);
        if (statSync(path).isDirectory()) { walk(path); continue; }
        if (!entry.endsWith(".js")) continue;
        for (const m of readFileSync(path, "utf8").matchAll(/CREATE\s+(?:VIRTUAL\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-z_][a-z0-9_]*)\s*[(\s]/gi)) {
          found.add(m[1]!.toLowerCase());
        }
      }
    };
    walk(join(repo, "server"));
    // "IF" and "does" are English in a comment that follows the words CREATE TABLE; they are not tables.
    for (const noise of ["if", "does"]) found.delete(noise);
    return [...found].sort();
  }

  test("every table the trip site creates is named, and every name is still created (the static half of AC-17)", () => {
    assert.deepEqual(createdTables(), Object.keys(SITE_TABLES).sort(),
      "the trip site creates (or stopped creating) a table the inventory does not name: say what Purge does to it");
  });

  test("every site table is deleted with the store directory: nothing in the site's database is kept after a purge", () => {
    for (const [name, entry] of Object.entries(SITE_TABLES)) {
      assert.equal(entry.purge, "with_store", name);
      assert.ok(["archived", "archived_never_in_memory_copy"].includes(entry.archive), `${name}: ${entry.archive}`);
    }
  });

  test("what the spec says is never in the memory copy (location history, OAuth rows, chat identities, raw config) is marked so", () => {
    assert.equal(SITE_TABLES.chat_locations?.archive, "archived_never_in_memory_copy");
    for (const name of ["control_plane_identities", "identity_mirror", "whatsapp_senders", "trip_config_versions"]) assert.equal(SITE_TABLES[name]?.archive, "archived_never_in_memory_copy", name);
    for (const name of ["mcp_oauth_clients", "mcp_oauth_codes", "mcp_oauth_grants", "mcp_oauth_tokens"]) assert.equal(SITE_TABLES[name]?.archive, "archived_never_in_memory_copy", name);
    assert.equal(SITE_TABLES.photos?.archive, "archived");
  });
});
