import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { applyMigrations } from "../src/migrations.js";
import { testDatabaseUrl, testPool } from "./support/test-database.js";

// Single message identity, PR 1: the table only. Nothing reads or writes it yet, so this file is the whole behaviour.
const databaseUrl = testDatabaseUrl();
const migrationsDir = fileURLToPath(new URL("../../db/migrations/", import.meta.url));
const FILE = "20261216100000_trip_identities.sql";

async function reset(client: pg.PoolClient) {
  await client.query("DROP SCHEMA IF EXISTS control_plane CASCADE");
  await client.query("DROP TABLE IF EXISTS public.control_plane_schema_migrations");
}

test("the trip_identities header says compatible and the file is a new-objects-only migration", async () => {
  const sql = await readFile(`${migrationsDir}/${FILE}`, "utf8");
  assert.match(sql.split("\n")[0]!, /^-- rollback: compatible — /);
  // PR 1 creates a table and its indexes: it must not alter, drop, or backfill anything that already exists.
  const code = sql.split("\n").filter((l) => !l.trimStart().startsWith("--")).join("\n");
  assert.doesNotMatch(code, /\b(ALTER|DROP|UPDATE|TRUNCATE)\b|(?<!ON )\bDELETE\b/i);
  assert.doesNotMatch(code, /\bINSERT\b/i);
});

test("20261216100000 creates trip_identities: keyed by trip + channel + sender, shapes and the decided rule enforced, safe to run twice", { skip: !databaseUrl }, async () => {
  const sql = await readFile(`${migrationsDir}/${FILE}`, "utf8");
  const pool = testPool();
  const client = await pool.connect();
  try {
    await reset(client);
    assert.ok((await applyMigrations(client, migrationsDir)).includes(FILE));
    // Twice-safe: the runner never re-runs a recorded version, but a database that ran an earlier name of this file must tolerate the body again.
    await client.query(sql);
    assert.deepEqual(await applyMigrations(client, migrationsDir), []);
    await client.query("INSERT INTO control_plane.trips(id, slug, lifecycle_state) VALUES ('trip_identity1','identity-one','ready_private'), ('trip_identity2','identity-two','ready_private')");

    await client.query("INSERT INTO control_plane.users(id,status,display_name) VALUES ('user_abcdefgh','active','Test')");
    const tid = (n: number) => `tid_${n.toString(16).padStart(32, "0")}`;
    const wa = (c: string) => `wa_${c.repeat(32)}`;
    const web = (c: string) => `webu_${c.repeat(32)}`;
    const at = "2026-12-16T10:00:00Z";
    let n = 0;
    const insert = (over: Record<string, unknown> = {}) => {
      const row: Record<string, unknown> = { id: tid(++n), trip_id: "trip_identity1", channel: "whatsapp", sender_key: wa("a"), first_seen_at: at, last_seen_at: at, ...over };
      const cols = Object.keys(row);
      return client.query(`INSERT INTO control_plane.trip_identities(${cols.join(",")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(",")})`, cols.map((c) => row[c]));
    };
    const decided = { participant_username: "zack", verified_via: "organizer_confirmed", decided_by: "organizer", decided_at: at };

    // An undecided sender: no username, no provenance, defaults to 'seen' with zeroed prompt counters.
    await insert();
    const undecided = await client.query("SELECT participant_username, verified_via, decided_by, state, prompt_count, last_photo_at FROM control_plane.trip_identities");
    assert.deepEqual(undecided.rows[0], { participant_username: null, verified_via: null, decided_by: null, state: "seen", prompt_count: 0, last_photo_at: null });

    // One row per (trip, channel, sender key); the same key on another trip is a different row.
    await assert.rejects(insert(), /trip_identities_sender_idx/);
    await insert({ trip_id: "trip_identity2" });

    // Accepted: each channel's own provenance, and a site assignment on Telegram and WhatsApp.
    await insert({ channel: "web", sender_key: web("a"), participant_username: "ana", verified_via: "site_login", decided_by: "system", decided_at: at });
    await insert({ channel: "telegram", sender_key: "123456789", participant_username: "ben", verified_via: "group_chat_claim", decided_by: "self", decided_at: at });
    await insert({ channel: "telegram", sender_key: "42", participant_username: "dee", verified_via: "site_assignment", decided_by: "site", decided_at: at });
    await insert({ channel: "telegram", sender_key: "43", participant_username: "eve", verified_via: "interview_chat", decided_by: "organizer", decided_at: at });
    await insert({ sender_key: wa("b"), ...decided });
    await insert({ sender_key: wa("c"), participant_username: "cal", verified_via: "site_assignment", decided_by: "site", decided_at: at });
    await insert({ sender_key: wa("d"), participant_username: "fay", verified_via: "dashboard_code", decided_by: "organizer", decided_at: at, account_user_id: "user_abcdefgh" });
    await assert.rejects(insert({ sender_key: wa("8"), account_user_id: "user_nosuchuser" }), /foreign key/i, "unknown account");
    await insert({ sender_key: wa("e"), participant_username: "gil", verified_via: "group_membership", decided_by: "self", decided_at: at });

    // One live row per traveller per channel per trip; an ignored row does not hold the slot; another channel or trip is fine.
    await assert.rejects(insert({ sender_key: wa("f"), ...decided }), /trip_identities_traveller_idx/);
    await insert({ sender_key: wa("f"), ...decided, state: "ignored" });
    await insert({ trip_id: "trip_identity2", sender_key: wa("f"), ...decided });
    await insert({ channel: "web", sender_key: web("b"), participant_username: "zack", verified_via: "site_login", decided_by: "system", decided_at: at });
    // 'left' still holds the slot (only 'ignored' frees it).
    await assert.rejects(insert({ sender_key: wa("1"), ...decided, state: "left" }), /trip_identities_traveller_idx/);

    const bad = async (over: Record<string, unknown>, constraint: RegExp, label: string) => {
      await assert.rejects(insert({ sender_key: wa("9"), ...over }), constraint, label);
    };
    // Shapes: the key must fit the channel, the id must be opaque, the channel and state are closed lists.
    await bad({ id: "tid_short" }, /trip_identities_id_shape/, "id shape");
    await bad({ channel: "sms" }, /trip_identities_channel_check/, "unknown channel");
    await bad({ channel: "telegram", sender_key: wa("9") }, /trip_identities_sender_shape/, "wa hash under telegram");
    await bad({ channel: "telegram", sender_key: "-100123" }, /trip_identities_sender_shape/, "group id as a person");
    await bad({ channel: "web", sender_key: wa("9") }, /trip_identities_sender_shape/, "wa hash under web");
    await bad({ channel: "whatsapp", sender_key: web("9") }, /trip_identities_sender_shape/, "web hash under whatsapp");
    await bad({ sender_key: `wa_${"A".repeat(32)}` }, /trip_identities_sender_shape/, "uppercase hash");
    await bad({ sender_key: "+15551234567" }, /trip_identities_sender_shape/, "a phone number");
    await bad({ state: "banned" }, /trip_identities_state_check/, "unknown state");
    await bad({ decided_by: "bot" }, /trip_identities_decided_by_check/, "unknown decider");
    await bad({ verified_via: "magic" }, /trip_identities_verified_via_check/, "unknown provenance");
    await bad({ verified_via: "site_login" }, /trip_identities_verified_via_check/, "web provenance on whatsapp");
    await bad({ channel: "web", sender_key: web("9"), verified_via: "organizer_confirmed" }, /trip_identities_verified_via_check/, "whatsapp provenance on web");
    await bad({ channel: "telegram", sender_key: "99", verified_via: "group_membership" }, /trip_identities_verified_via_check/, "whatsapp provenance on telegram");
    await bad({ ...decided, participant_username: "" },/trip_identities_username_check/, "empty username");
    await bad({ display_name: "x".repeat(81) }, /trip_identities_name_check/, "long name");
    await bad({ display_name: "" }, /trip_identities_name_check/, "empty name");
    // A named traveller must say how, by whom and when.
    await bad({ participant_username: "hal" }, /trip_identities_decided_check/, "username with no provenance");
    await bad({ participant_username: "hal", verified_via: "organizer_confirmed", decided_by: "organizer" }, /trip_identities_decided_check/, "username with no decided_at");
    await bad({ participant_username: "hal", verified_via: "organizer_confirmed", decided_at: at }, /trip_identities_decided_check/, "username with no decided_by");
    // An ignored sender keeps no name; counters and the clock stay in range.
    await bad({ state: "ignored", display_name: "Someone" }, /trip_identities_ignored_name/, "ignored with a name");
    await bad({ prompt_count: -1 }, /trip_identities_prompt_count/, "negative prompt count");
    await bad({ last_seen_at: "2026-12-16T09:00:00Z" }, /trip_identities_seen_order/, "last seen before first seen");
    // NOT NULL columns and the trip foreign key.
    await bad({ first_seen_at: null }, /null value|not-null/i, "no first_seen_at");
    await bad({ trip_id: "trip_nosuchtrip" }, /foreign key/i, "unknown trip");

    // Deleting a trip deletes its identity rows (no orphaned sender keys).
    await client.query("DELETE FROM control_plane.trips WHERE id = 'trip_identity2'");
    const left = await client.query("SELECT count(*)::int AS n FROM control_plane.trip_identities WHERE trip_id = 'trip_identity2'");
    assert.equal(left.rows[0].n, 0);
  } finally {
    await reset(client);
    client.release();
    await pool.end();
  }
});
