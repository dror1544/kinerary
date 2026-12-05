/**
 * Product news in the bot's private chat (slice S6, relay/product-news.ts): `STOP` opts out, `/news on|off` opts a person in or out, and
 * neither swallows what the same words mean anywhere else. Both directions are pinned: the word that must act, and the many that must not.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { issueEnrollment } from "../src/enrollment.js";
import { startFromDeepLink } from "../src/chat-router.js";
import { applyMigrations } from "../src/migrations.js";
import { createOwnerAccount } from "../src/owner-auth.js";
import { digestTelegramId } from "../src/identity.js";
import { dispatchUpdate } from "../src/relay/dispatch.js";
import { STOP_WINDOW_DAYS } from "../src/relay/product-news.js";
import type { TelegramUpdate } from "../src/relay/normalize.js";
import { testDatabaseUrl, testPool } from "./support/test-database.js";

const skip = !testDatabaseUrl();
const migrationsDir = fileURLToPath(new URL("../../db/migrations/", import.meta.url));
const hex = (n: number) => randomBytes(n).toString("hex");

let pool: pg.Pool;
let ownerId: string;

const dm = (from: string, text: string, chatType = "private", chatId = from): TelegramUpdate => ({
  update_id: 1, message: { message_id: 7, from: { id: Number(from), first_name: "P" }, chat: { id: chatId, type: chatType }, text },
});

/** A person with a linked Telegram (the digest) and, optionally, a product-news DM that was sent `daysAgo` days ago. */
async function person(telegramId: string, sentDaysAgo: number | null): Promise<{ userId: string; tripId: string }> {
  const userId = `user_${hex(8)}`; const tripId = `trip_${hex(8)}`;
  await pool.query("INSERT INTO control_plane.users(id,status,display_name) VALUES ($1,'active','P')", [userId]);
  await pool.query("INSERT INTO control_plane.trips(id,slug,lifecycle_state) VALUES ($1,$2,'draft')", [tripId, `t-${hex(6)}`]);
  await pool.query("INSERT INTO control_plane.trip_memberships(id,trip_id,user_id,role,status) VALUES ($1,$2,$3,'owner','active')", [`mbr_${hex(8)}`, tripId, userId]);
  await pool.query("INSERT INTO control_plane.telegram_organizer_links(id,user_id,telegram_subject_digest,verified_via) VALUES ($1,$2,$3,'enrollment_redemption')", [`tol_${hex(8)}`, userId, digestTelegramId(telegramId)]);
  if (sentDaysAgo !== null) {
    const ann = `ann_${hex(16)}`;
    await pool.query("INSERT INTO control_plane.announcements(id,owner_id,text_en,audience_kind,channels,state,sent_at) VALUES ($1,$2,'x','organizers','{telegram_dm}','sent',now())", [ann, ownerId]);
    await pool.query(
      "INSERT INTO control_plane.announcement_deliveries(id,announcement_id,user_id,trip_id,channel,result,sent_at) VALUES ($1,$2,$3,$4,'telegram_dm','sent', now() - make_interval(days => $5))",
      [`andl_${hex(16)}`, ann, userId, tripId, sentDaysAgo]);
  }
  return { userId, tripId };
}
const consent = async (userId: string) => (await pool.query("SELECT channel, status, source FROM control_plane.product_news_consent WHERE user_id = $1", [userId])).rows;
const replyText = (d: Awaited<ReturnType<typeof dispatchUpdate>>) => (d.kind === "reply" ? d.reply.text : null);

describe("relay: product news (STOP, /news)", { skip: skip ? "no CONTROL_PLANE_TEST_DATABASE_URL" : false }, () => {
  before(async () => {
    pool = testPool();
    const client = await pool.connect();
    try {
      await client.query("DROP SCHEMA IF EXISTS control_plane CASCADE");
      await client.query("DROP TABLE IF EXISTS public.control_plane_schema_migrations");
      await applyMigrations(client, migrationsDir);
    } finally { client.release(); }
    const created = await createOwnerAccount(pool, `newsowner${hex(3)}`, "correct horse battery staple");
    ownerId = (created as { ownerId: string }).ownerId;
  });
  after(async () => { await pool.end(); });
  beforeEach(async () => {
    await pool.query("DELETE FROM control_plane.announcement_deliveries");
    await pool.query("DELETE FROM control_plane.announcements");
    await pool.query("DELETE FROM control_plane.product_news_consent");
  });

  test("STOP, as the whole message, from someone we recently messaged, opts them out of Telegram product news and nothing else", async () => {
    const p = await person("700002001", 2);
    for (const word of ["STOP", "stop", "  Stop \n"]) {
      await pool.query("DELETE FROM control_plane.product_news_consent");
      const d = await dispatchUpdate(pool, dm("700002001", word));
      assert.equal(d.kind, "reply", word);
      assert.match(replyText(d)!, /product news/i);
      assert.deepEqual(await consent(p.userId), [{ channel: "telegram_dm", status: "out", source: "stop_reply" }]);
    }
  });

  test("a Hebrew-language chat is answered in Hebrew", async () => {
    await person("700002002", 1);
    const update = dm("700002002", "STOP");
    (update.message!.from as { language_code?: string }).language_code = "he";
    const d = await dispatchUpdate(pool, update);
    assert.match(replyText(d)!, /עדכוני מוצר/);
  });

  test("STOP means nothing here, and falls through untouched, when: nobody told them product news, the news is old, it is not the whole message, it is a group, or it is a command", async () => {
    const never = await person("700002003", null);
    const old = await person("700002004", STOP_WINDOW_DAYS + 1);
    const recent = await person("700002005", 1);
    for (const [from, text, type] of [
      ["700002003", "STOP", "private"], ["700002004", "STOP", "private"],
      ["700002005", "stop the car", "private"], ["700002005", "please stop", "private"], ["700002005", "STOP!", "private"], ["700002005", "/stop", "private"], ["700002005", "stop stop", "private"],
      ["700002005", "STOP", "supergroup"], ["700002005", "STOP", "group"],
    ] as const) {
      const d = await dispatchUpdate(pool, dm(from, text, type, type === "private" ? from : "-100123"));
      assert.ok(!/product news/i.test(replyText(d) ?? ""), `${JSON.stringify(text)} in ${type}: not ours (${d.kind})`);
    }
    assert.equal((await consent(never.userId)).length + (await consent(old.userId)).length + (await consent(recent.userId)).length, 0, "no consent row was written by any of them");
  });

  test("STOP inside an interview is the interviewer's, even from someone we recently messaged", async () => {
    const p = await person("700002006", 1);
    await pool.query("UPDATE control_plane.trips SET lifecycle_state = 'draft' WHERE id = $1", [p.tripId]);
    const issued = await issueEnrollment(pool, p.userId, p.tripId, { enrollmentTtlSeconds: 3600 });
    assert.ok(issued.ok);
    const started = await startFromDeepLink(pool, "700002006", issued.token);
    assert.equal(started.kind, "started");
    const d = await dispatchUpdate(pool, dm("700002006", "STOP"));
    assert.ok(d.kind !== "reply" || !/product news/i.test(d.reply.text), `not swallowed (${d.kind})`);
    assert.deepEqual(await consent(p.userId), [], "and no opt-out was recorded");
    const news = await dispatchUpdate(pool, dm("700002006", "/news off"));
    assert.ok(news.kind !== "reply" || !/product news/i.test(news.reply.text), "/news is not answered mid-interview either");
  });

  test("/news on is how a member says yes; /news off and the bare command; /new and /news are different commands", async () => {
    const p = await person("700002007", null);
    assert.match(replyText(await dispatchUpdate(pool, dm("700002007", "/news on")))!, /product news here/i);
    assert.deepEqual(await consent(p.userId), [{ channel: "telegram_dm", status: "in", source: "news_command" }]);
    assert.match(replyText(await dispatchUpdate(pool, dm("700002007", "/news OFF")))!, /will not get product news/i);
    assert.deepEqual(await consent(p.userId), [{ channel: "telegram_dm", status: "out", source: "news_command" }]);
    assert.match(replyText(await dispatchUpdate(pool, dm("700002007", "/news")))!, /\/news on/);
    assert.match(replyText(await dispatchUpdate(pool, dm("700002007", "/news maybe")))!, /\/news on/);
    const before = await consent(p.userId);
    const fresh = await dispatchUpdate(pool, dm("700002007", "/new"));
    assert.ok(!/product news/i.test(replyText(fresh) ?? ""), "/new keeps its own meaning");
    assert.deepEqual(await consent(p.userId), before);
  });

  test("on a private chat BOUND TO A COMPANION (where a real recipient's chat is), STOP and /news act, and ordinary words, including 'stop the car' and /new, still reach the companion", async () => {
    const p = await person("700002010", 1);
    await pool.query("INSERT INTO control_plane.telegram_chat_bindings(id,chat_id,trip_id,hermes_profile) VALUES ($1,$2,$3,'prof')", [`bind_${hex(8)}`, "700002010", p.tripId]);
    for (const text of ["stop the car", "please STOP", "/stop", "/new", "hello"]) {
      const d = await dispatchUpdate(pool, dm("700002010", text));
      assert.ok(!/product news/i.test(replyText(d) ?? ""), `${JSON.stringify(text)} is not ours (${d.kind})`);
    }
    assert.deepEqual(await consent(p.userId), []);
    const on = await dispatchUpdate(pool, dm("700002010", "/news on"));
    assert.match(replyText(on)!, /product news here/i);
    assert.equal((await pool.query("SELECT telegram_chat_id FROM control_plane.product_news_consent WHERE user_id = $1", [p.userId])).rows[0].telegram_chat_id, "700002010", "the chat they said yes from is kept, to write to");
    const stop = await dispatchUpdate(pool, dm("700002010", "STOP"));
    assert.match(replyText(stop)!, /Done/);
    assert.deepEqual(await consent(p.userId), [{ channel: "telegram_dm", status: "out", source: "stop_reply" }]);
    assert.equal((await pool.query("SELECT telegram_chat_id FROM control_plane.product_news_consent WHERE user_id = $1", [p.userId])).rows[0].telegram_chat_id, null);
  });

  test("/news from a chat that is linked to no account changes nothing and says so; in a group it is not answered", async () => {
    const d = await dispatchUpdate(pool, dm("700002099", "/news on"));
    assert.match(replyText(d)!, /cannot tell which Kinerary account/i);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM control_plane.product_news_consent")).rows[0].n, 0);
    await person("700002008", null);
    const g = await dispatchUpdate(pool, dm("700002008", "/news on", "supergroup", "-100777"));
    assert.ok(!/product news here/i.test(replyText(g) ?? ""));
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM control_plane.product_news_consent")).rows[0].n, 0);
  });
});
