/**
 * `/name <new>` (rename the companion) is the trip's owner and organizers only (Dror, 2026-12-01, after the boundary
 * review of #760: anyone in a bound group, a non-member included, could set the name to "the", and with the group on
 * "waits to be called" (proactive level 1) every ordinary message then reached the companion).
 *
 * The proof is the one `/proactive` makes (`isTripOrganizer`): server-side facts, never the message text. A refusal is
 * ONE short reply that names nobody, changes nothing, and is limited per chat so spamming the command is not a loop of
 * replies. `/name` with no argument stays open to everyone.
 *
 * The matrix below is the evidence the boundary review reads: every case prints its update, the decision and the
 * trip's names before and after (`t.diagnostic`).
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { applyMigrations } from "../src/migrations.js";
import { setGroupProactiveLevel } from "../src/chat-router.js";
import { dispatchUpdate, OutageNoticeLimiter, type RelayDecision } from "../src/relay/dispatch.js";
import { digestTelegramId } from "../src/identity.js";
import type { TelegramUpdate } from "../src/relay/normalize.js";
import { testDatabaseUrl, testPool } from "./support/test-database.js";

const SKIP = !testDatabaseUrl();
const migrationsDir = fileURLToPath(new URL("../../db/migrations/", import.meta.url));

const GROUP = "-1002000777";
// Telegram's own id for "a message sent as the group" (an anonymous group admin).
const ANONYMOUS_ADMIN = 1087968824;

function opaque(prefix: string): string {
  return `${prefix}_${randomBytes(12).toString("hex")}`;
}

interface Fixture {
  pool: pg.Pool;
  tripId: string;
  ownerUserId: string;
}

async function withFixture(
  fn: (fix: Fixture) => Promise<void>,
  options: { language?: "en" | "he"; names?: string[] } = {},
): Promise<void> {
  const pool = testPool();
  const client = await pool.connect();
  try {
    await client.query("DROP SCHEMA IF EXISTS control_plane CASCADE");
    await client.query("DROP TABLE IF EXISTS public.control_plane_schema_migrations");
    await applyMigrations(client, migrationsDir);
  } finally {
    client.release();
  }
  try {
    const ownerUserId = opaque("user");
    const tripId = opaque("trip");
    const names = options.names ?? ["Rio"];
    await pool.query("INSERT INTO control_plane.users(id, status, display_name) VALUES ($1, 'active', 'Owner')", [ownerUserId]);
    await pool.query(
      `INSERT INTO control_plane.trips(id, slug, lifecycle_state, assistant_names, companion_intro)
       VALUES ($1, $2, 'draft', $3, $4::jsonb)`,
      [tripId, tripId.replace(/_/g, "-"), names, JSON.stringify({ assistant_name: names[0], language: options.language ?? "en" })],
    );
    await pool.query(
      "INSERT INTO control_plane.trip_memberships(id, trip_id, user_id, role, status) VALUES ($1, $2, $3, 'owner', 'active')",
      [opaque("memb"), tripId, ownerUserId],
    );
    await pool.query(
      "INSERT INTO control_plane.telegram_chat_bindings(id, chat_id, trip_id, hermes_profile) VALUES ($1, $2, $3, 'companion-test')",
      [opaque("tcb"), GROUP, tripId],
    );
    await fn({ pool, tripId, ownerUserId });
  } finally {
    await pool.end();
  }
}

/** The main organizer by the trip's own person link (what the interview writes). */
async function personLink(fix: Fixture, telegramId: string, role: "organizer" | "participant"): Promise<void> {
  await fix.pool.query(
    `INSERT INTO control_plane.trip_person_links
       (id, trip_id, telegram_user_id, participant_username, display_name, role, verified_via)
     VALUES ($1, $2, $3, $4, 'Someone', $5, 'interview_chat')`,
    [opaque("tpl"), fix.tripId, telegramId, `u${telegramId}`, role],
  );
}

/** The main organizer by a verified identity linked FOR THIS TRIP to the active owner membership. */
async function ownerTripLink(fix: Fixture, telegramId: string): Promise<void> {
  await fix.pool.query(
    `INSERT INTO control_plane.telegram_organizer_trip_links(id, user_id, trip_id, telegram_subject_digest, verified_via)
     VALUES ($1, $2, $3, $4, 'enrollment_redemption')`,
    [opaque("otl"), fix.ownerUserId, fix.tripId, digestTelegramId(telegramId)],
  );
}

/** A secondary organizer (#523): added by the main organizer to organize THIS trip only. */
async function secondaryOrganizer(fix: Fixture, telegramId: string): Promise<void> {
  const userId = opaque("user");
  await fix.pool.query("INSERT INTO control_plane.users(id, status, display_name) VALUES ($1, 'active', 'Second')", [userId]);
  await fix.pool.query(
    `INSERT INTO control_plane.trip_memberships(id, trip_id, user_id, role, status, dashboard_access, runtime_access)
     VALUES ($1, $2, $3, 'organizer', 'active', false, true)`,
    [opaque("memb"), fix.tripId, userId],
  );
  await fix.pool.query(
    `INSERT INTO control_plane.trip_secondary_organizers(id, trip_id, user_id, telegram_subject_digest, added_by)
     VALUES ($1, $2, $3, $4, $5)`,
    [opaque("so"), fix.tripId, userId, digestTelegramId(telegramId), fix.ownerUserId],
  );
}

function update(from: number | null, text: string, chat = GROUP, id = 1): TelegramUpdate {
  return {
    update_id: id,
    message: {
      message_id: id,
      ...(from === null ? {} : { from: { id: from, first_name: "Sender" } }),
      chat: { id: chat, type: chat.startsWith("-") ? "supergroup" : "private" },
      text,
    },
  } as TelegramUpdate;
}

async function names(fix: Fixture): Promise<{ assistant_names: string[]; assistant: string | null }> {
  const { rows } = await fix.pool.query(
    "SELECT assistant_names, companion_intro->>'assistant_name' AS assistant FROM control_plane.trips WHERE id = $1",
    [fix.tripId],
  );
  return rows[0];
}

function replyText(decision: RelayDecision): string {
  assert.equal(decision.kind, "reply", `expected a reply, got ${JSON.stringify(decision)}`);
  return decision.kind === "reply" ? decision.reply.text : "";
}

const REFUSED_EN = /^Only the trip organizer can rename me\./;

describe("/name <new> is for the trip's owner and organizers (2026-12-01)", { skip: SKIP }, () => {
  test("AC-1/AC-2: the owner and an organizer rename the assistant, whichever proof they hold", async () => {
    await withFixture(async (fix) => {
      await personLink(fix, "801", "organizer");          // the trip's own person link
      await ownerTripLink(fix, "802");                    // verified identity linked for this trip to the owner membership
      await secondaryOrganizer(fix, "803");               // a secondary organizer: /proactive allows them, so does /name
      for (const [sender, name] of [[801, "Solo"], [802, "Bruno"], [803, "Dina"]] as const) {
        const decision = await dispatchUpdate(fix.pool, update(sender, `/name ${name}`));
        assert.match(replyText(decision), new RegExp(name), `${sender} is told the new name`);
        assert.deepEqual((await names(fix)).assistant_names, [name], `${sender} changed it`);
      }
    });
  });

  test("AC-3: everyone else is refused with one reply, and the names are untouched (the matrix)", async (t: TestContext) => {
    await withFixture(async (fix) => {
      await personLink(fix, "811", "participant");        // a member of the trip
      await personLink(fix, "812", "organizer");          // (control: the sender that IS allowed, in the same fixture)
      const before = await names(fix);
      // A pool whose organizer lookup fails: the sender is "no", never "yes", and the relay does not crash.
      const failing = new Proxy(fix.pool, {
        get(target, prop, receiver) {
          if (prop !== "query") return Reflect.get(target, prop, receiver);
          return (sql: unknown, ...rest: unknown[]) => {
            if (typeof sql === "string" && sql.includes("trip_person_links")) return Promise.reject(new Error("lookup down"));
            return (target.query as (...a: unknown[]) => unknown)(sql, ...rest);
          };
        },
      }) as unknown as pg.Pool;
      const cases: Array<{ who: string; pool: pg.Pool; update: TelegramUpdate }> = [
        { who: "a member of the trip (participant link)", pool: fix.pool, update: update(811, "/name the") },
        { who: "someone in the bound group who is not on the trip", pool: fix.pool, update: update(813, "/name the") },
        { who: "an anonymous group admin (the GroupAnonymousBot id)", pool: fix.pool, update: update(ANONYMOUS_ADMIN, "/name the") },
        { who: "an unknown sender (no `from` at all)", pool: fix.pool, update: update(null, "/name the") },
        { who: "an organizer whose lookup throws", pool: failing, update: update(812, "/name the") },
        { who: "a non-member, using /rename", pool: fix.pool, update: update(814, "/rename the") },
        { who: "a non-member, in the bot-addressed form", pool: fix.pool, update: update(815, "/name@Kinerary_bot the") },
      ];
      for (const c of cases) {
        const decision = await dispatchUpdate(c.pool, c.update, undefined, undefined, { id: "8463178587", username: "Kinerary_bot" }, {
          renameRefusals: new OutageNoticeLimiter(),
        });
        const after = await names(fix);
        t.diagnostic(`EVIDENCE ${c.who} :: ${JSON.stringify(c.update.message)} -> ${JSON.stringify(decision)} :: names before=${JSON.stringify(before.assistant_names)} after=${JSON.stringify(after.assistant_names)}`);
        assert.match(replyText(decision), REFUSED_EN, c.who);
        assert.deepEqual(after, before, `${c.who}: no write`);
      }
    });
  });

  test("a refusal in a Hebrew trip is Hebrew, and names nobody", async () => {
    await withFixture(async (fix) => {
      const decision = await dispatchUpdate(fix.pool, update(820, "/name the"), undefined, undefined, {}, { renameRefusals: new OutageNoticeLimiter() });
      assert.match(replyText(decision), /רק מי שארגן את הטיול יכול לשנות את השם שלי/);
      assert.deepEqual((await names(fix)).assistant_names, ["מרגולין"]);
    }, { language: "he", names: ["מרגולין"] });
  });

  test("a refusal is not a reason to skip the argument check: the organizer still gets the 'won't work' answer", async () => {
    await withFixture(async (fix) => {
      await personLink(fix, "821", "organizer");
      const decision = await dispatchUpdate(fix.pool, update(821, "/name @someone_else"));
      assert.match(replyText(decision), /won't work/);
      assert.deepEqual((await names(fix)).assistant_names, ["Rio"]);
    });
  });

  test("/name with no argument stays open to everyone: it only reads", async () => {
    await withFixture(async (fix) => {
      const decision = await dispatchUpdate(fix.pool, update(830, "/name"));
      const text = replyText(decision);
      assert.match(text, /Rio/);
      assert.doesNotMatch(text, REFUSED_EN);
    });
  });

  test("AC-4 (the reviewer's case): level 1, a non-member sends `/name the`; the names stay and an ordinary message is still NOT_ADDRESSED", async () => {
    await withFixture(async (fix) => {
      // The owner turned the group down to "waits to be called".
      assert.equal(await setGroupProactiveLevel(fix.pool, GROUP, 1, fix.tripId), 3);
      const limiter = new OutageNoticeLimiter();
      const refused = await dispatchUpdate(fix.pool, update(840, "/name the", GROUP, 1), undefined, undefined, {}, { renameRefusals: limiter });
      assert.match(replyText(refused), REFUSED_EN);
      assert.deepEqual((await names(fix)).assistant_names, ["Rio"]);

      // An ordinary message that happens to contain the word, from the sender who tried and from a third person.
      for (const sender of [840, 841]) {
        const ordinary = await dispatchUpdate(
          fix.pool, update(sender, "are we leaving at nine, and is the hotel close to the station?", GROUP, 2 + sender),
          undefined, undefined, {}, { renameRefusals: limiter },
        );
        assert.deepEqual(ordinary, { kind: "ignore", reason: "NOT_ADDRESSED" }, `sender ${sender}`);
      }
      // The level is still the owner's.
      const { rows } = await fix.pool.query("SELECT proactive_level FROM control_plane.telegram_chat_bindings WHERE chat_id = $1", [GROUP]);
      assert.equal(rows[0].proactive_level, 1);
    });
  });

  test("AC-5: a spammed refusal is answered once per window and then ignored; an organizer is never limited", async () => {
    await withFixture(async (fix) => {
      await personLink(fix, "851", "organizer");
      let clock = 1_000_000;
      const limiter = new OutageNoticeLimiter({ now: () => clock });
      const decisions: RelayDecision[] = [];
      for (let i = 0; i < 6; i += 1) {
        decisions.push(await dispatchUpdate(fix.pool, update(850, `/name the${i}`, GROUP, 10 + i), undefined, undefined, {}, { renameRefusals: limiter }));
      }
      assert.equal(decisions.filter((d) => d.kind === "reply").length, 1, "one reply for six attempts");
      assert.deepEqual(decisions[1], { kind: "ignore", reason: "RENAME_REFUSAL_LIMITED" });
      assert.deepEqual((await names(fix)).assistant_names, ["Rio"]);

      // Another chat's refusals are not eaten by this chat's window (keyed per chat) - checked on the limiter itself.
      assert.equal(limiter.allow("-100other"), true);

      // The organizer's renames are never the limited path.
      for (const name of ["Solo", "Bruno", "Dina"]) {
        const decision = await dispatchUpdate(fix.pool, update(851, `/name ${name}`, GROUP, 30), undefined, undefined, {}, { renameRefusals: limiter });
        assert.match(replyText(decision), new RegExp(name));
      }
      // After the window the next refusal is answered again.
      clock += OutageNoticeLimiter.WINDOW_MS + 1;
      const later = await dispatchUpdate(fix.pool, update(850, "/name the", GROUP, 40), undefined, undefined, {}, { renameRefusals: limiter });
      assert.match(replyText(later), REFUSED_EN);
    });
  });
});
