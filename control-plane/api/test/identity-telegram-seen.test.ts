/**
 * Telegram's last seen (single-message-identity project, PR 4): `identity/telegram-seen.ts`, the gate's `sighting` hook and `dispatchUpdate`.
 *
 * A person writes in a bound trip chat: one background sighting, behind `single_identity` AND `single_identity_telegram_seen`, throttled, never
 * a group id or a bot as a sender, never delaying or failing the message.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, test } from "node:test";
import type pg from "pg";
import { setFeatureSwitch } from "../src/feature-switches.js";
import { resetShadowCaches, shadowSettled } from "../src/identity/shadow.js";
import { noteTelegramSighting, resetTelegramSightingThrottle, sightingSender } from "../src/identity/telegram-seen.js";
import { SIGHTING_THROTTLE_MS } from "../src/identity/write.js";
import { DEFAULT_STRINGS, dispatchUpdate } from "../src/relay/dispatch.js";
import type { TelegramMessage, TelegramUpdate } from "../src/relay/normalize.js";
import { testDatabaseUrl } from "./support/test-database.js";
import { freshDatabase } from "./support/whatsapp-fixture.js";

const SKIP = !testDatabaseUrl();
const GROUP = "-1003000777";
const ZACK = 6001;

describe("sightingSender (pure)", () => {
  test("a person yes; a bot, a group id, a channel or anonymous-admin post, a missing or malformed id no", () => {
    assert.equal(sightingSender({ from: { id: 6001 } }), "6001");
    assert.equal(sightingSender({ from: { id: "6001" } }), "6001");
    assert.equal(sightingSender({ from: { id: 6001, is_bot: true } }), null);
    // Telegram's own service account (what an auto-forwarded channel post is "from") is not a person, however the id is written.
    assert.equal(sightingSender({ from: { id: 777000, is_bot: false } }), null);
    assert.equal(sightingSender({ from: { id: "777000" } }), null);
    assert.equal(sightingSender({ from: { id: "0777000" } }), null);
    assert.equal(sightingSender({ from: { id: 777001 } }), "777001", "only that id");
    assert.equal(sightingSender({ from: { id: -1003000777 } }), null, "a group id is never a sender");
    assert.equal(sightingSender({ from: { id: "-100" } }), null);
    assert.equal(sightingSender({ from: { id: 6001 }, sender_chat: { id: -1003000777 } }), null, "posted as the group or a channel");
    assert.equal(sightingSender({ from: { id: "6001; DROP" } }), null);
    assert.equal(sightingSender({}), null);
    assert.equal(sightingSender({ from: {} }), null);
  });
  test("never throws and never awaits: a database that throws and a hostile message are both silent", () => {
    const db = { query: () => { throw new Error("db down postgres://u:secret@h/x"); } } as unknown as pg.Pool;
    assert.doesNotThrow(() => noteTelegramSighting(db, { tripId: "t", message: null as never, photo: false }));
    assert.doesNotThrow(() => noteTelegramSighting(db, { tripId: "", message: { from: { id: 1 } }, photo: false }));
    assert.doesNotThrow(() => noteTelegramSighting(db, { tripId: "t", message: { from: { id: 1 } }, photo: false }));
  });
});

describe("Telegram last seen (database)", { skip: SKIP }, () => {
  let pool: pg.Pool;
  before(async () => { pool = await freshDatabase(); });
  after(async () => { await pool?.end(); });

  const enable = async (tripId: string, name: string, enabled = true) => {
    const result = await setFeatureSwitch(pool, { switch: name, enabled, scope: "trip", trip: tripId, live: true, by: "test" });
    assert.ok(result.ok);
    resetShadowCaches(pool);
  };
  const world = async (switches: { identity?: boolean; seen?: boolean } = { identity: true, seen: true }) => {
    const tripId = `trip_${randomBytes(16).toString("hex")}`;
    const chat = `-100${Math.floor(Math.random() * 1e9) + 1e9}`;
    await pool.query("INSERT INTO control_plane.trips(id, slug, lifecycle_state, assistant_names) VALUES ($1, $2, 'draft', $3)", [tripId, tripId.replace(/_/g, "-"), ["ליב", "Liv"]]);
    await pool.query("INSERT INTO control_plane.telegram_chat_bindings(id, chat_id, trip_id, hermes_profile) VALUES ('tcb_' || md5(random()::text), $1, $2, 'companion-japan')", [chat, tripId]);
    if (switches.identity) await enable(tripId, "single_identity");
    if (switches.seen) await enable(tripId, "single_identity_telegram_seen");
    resetTelegramSightingThrottle(pool);
    return { tripId, chat };
  };
  let mid = 1000;
  const message = (chat: string, from: TelegramMessage["from"], fields: Partial<TelegramMessage> = {}): TelegramMessage =>
    ({ message_id: ++mid, from, chat: { id: chat, type: "supergroup", title: "Trip" }, text: "hello everyone", date: Math.floor(Date.now() / 1000), ...fields });
  const send = (chat: string, msg: TelegramMessage, log: (l: string) => void = () => {}) =>
    dispatchUpdate(pool, { update_id: mid, message: msg } as TelegramUpdate, DEFAULT_STRINGS, log, { username: "Kinerary_bot", id: "9000" }, {});
  const rows = async (tripId: string) => (await pool.query("SELECT * FROM control_plane.trip_identities WHERE trip_id = $1 ORDER BY sender_key", [tripId])).rows as Array<Record<string, any>>;

  test("a message in the bound chat records a Telegram sighting for its sender, even when the assistant is not addressed", async () => {
    const { tripId, chat } = await world();
    const decision = await send(chat, message(chat, { id: ZACK, first_name: "Zack", username: "zack_handle" }));
    assert.equal(decision.kind, "ignore", "not addressed: the old path's answer is unchanged");
    await shadowSettled();
    const [row] = await rows(tripId);
    assert.ok(row);
    assert.deepEqual([row!.channel, row!.sender_key, row!.state, row!.participant_username, row!.decided_by], ["telegram", String(ZACK), "seen", null, null]);
    assert.equal(row!.display_name, "Zack", "the cleaned first name only: never the handle");
    assert.equal(row!.last_photo_at, null);
    assert.ok(!JSON.stringify(row).includes("hello everyone") && !JSON.stringify(row).includes("zack_handle") && !JSON.stringify(row).includes(chat));
  });
  test("a photo also records last_photo_at, and a second message inside ten minutes is not written again", async () => {
    const { tripId, chat } = await world();
    const from = { id: ZACK, first_name: "Zack" };
    await send(chat, message(chat, from));
    await shadowSettled();
    const first = (await rows(tripId))[0]!;
    await send(chat, message(chat, from, { text: "again" }));
    await shadowSettled();
    assert.deepEqual((await rows(tripId))[0]!.last_seen_at, first.last_seen_at, "inside the throttle: nothing new");
    await send(chat, message(chat, from, { text: undefined, photo: [{ file_id: "p1", file_size: 10 }] }));
    await shadowSettled();
    const withPhoto = (await rows(tripId))[0]!;
    assert.ok(withPhoto.last_photo_at, "a photo has its own throttle slot");
    assert.ok(SIGHTING_THROTTLE_MS === 600_000);
  });
  test("a bot, a group id, a channel post and an anonymous admin are never recorded as a sender", async () => {
    const { tripId, chat } = await world();
    await send(chat, message(chat, { id: 7001, first_name: "Robot", is_bot: true }));
    await send(chat, message(chat, { id: Number(chat) as number, first_name: "Group" }));
    await send(chat, { ...message(chat, { id: 7002, first_name: "Channel" }), sender_chat: { id: -100999 } } as TelegramMessage);
    await shadowSettled();
    assert.deepEqual(await rows(tripId), []);
  });
  test("with the sub-switch off, or single_identity off, or both off, nothing is written; the sub-switch alone does nothing", async () => {
    for (const switches of [{ identity: true, seen: false }, { identity: false, seen: true }, { identity: false, seen: false }]) {
      const { tripId, chat } = await world(switches);
      const decision = await send(chat, message(chat, { id: ZACK, first_name: "Zack" }));
      assert.equal(decision.kind, "ignore");
      await shadowSettled();
      assert.deepEqual(await rows(tripId), [], JSON.stringify(switches));
    }
  });
  test("a message in a chat that is not bound to a trip records nothing", async () => {
    const { tripId } = await world();
    await send("-100555555", message("-100555555", { id: ZACK, first_name: "Zack" }));
    await shadowSettled();
    assert.deepEqual(await rows(tripId), []);
  });
  test("a sender who is already a decided traveller keeps their name and decision; only the times move", async () => {
    const { tripId, chat } = await world();
    await pool.query(
      `INSERT INTO control_plane.trip_identities (id, trip_id, channel, sender_key, participant_username, display_name, verified_via, decided_by, decided_at, state, first_seen_at, last_seen_at)
       VALUES ($1, $2, 'telegram', $3, 'zack', 'Zack Trip Name', 'group_chat_claim', 'self', now() - interval '2 days', 'seen', now() - interval '2 days', now() - interval '2 days')`,
      [`tid_${randomBytes(16).toString("hex")}`, tripId, String(ZACK)]);
    await send(chat, message(chat, { id: ZACK, first_name: "Totally Different" }));
    await shadowSettled();
    const row = (await rows(tripId))[0]!;
    assert.equal(row.participant_username, "zack"); assert.equal(row.display_name, "Zack Trip Name");
    assert.ok(row.last_seen_at.getTime() > Date.now() - 60_000, "last seen moved to now");
  });
  test("a database that fails never fails or delays the message, and the log line names no sender", async () => {
    const { tripId, chat } = await world();
    await pool.query("ALTER TABLE control_plane.trip_identities RENAME TO trip_identities_gone");
    const lines: string[] = [];
    try {
      const decision = await send(chat, message(chat, { id: ZACK, first_name: "Zack" }), (l) => lines.push(l));
      assert.equal(decision.kind, "ignore");
      await shadowSettled();
    } finally {
      await pool.query("ALTER TABLE control_plane.trip_identities_gone RENAME TO trip_identities");
    }
    assert.ok(lines.some((l) => l.includes("identity.shadow_write_failed")), lines.join("\n"));
    assert.ok(lines.every((l) => !l.includes(String(ZACK)) && !l.includes(tripId) && !l.includes("Zack")));
  });
});
