/**
 * `/name <new>` (rename the companion) is, by the trip's setting `companion_rename_policy`, the trip's owner and organizers only
 * (the default, first describe below) or everyone (second describe) (Dror, 2026-12-01, after the boundary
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

const REFUSED_EN = /^Only an organizer can rename me\.$/;
// The owner's exact words (2026-12-01), byte for byte.
const REFUSED_HE = "רק למארגן מותר לשנות לי את השם";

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
      assert.equal(replyText(decision), REFUSED_HE, "byte for byte the owner's sentence, no punctuation, no usage hint");
      assert.equal(Buffer.from(replyText(decision), "utf8").toString("hex"), "d7a8d7a720d79cd79ed790d7a8d792d79f20d79ed795d7aad7a820d79cd7a9d7a0d795d7aa20d79cd79920d790d7aa20d794d7a9d79d", "the bytes of the owner's sentence, as relayed 2026-12-01");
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

  test("/name with no argument stays open to everyone: it only reads, and a non-organizer is not told how to change it (organizers policy)", async () => {
    await withFixture(async (fix) => {
      await personLink(fix, "831", "organizer");
      const stranger = replyText(await dispatchUpdate(fix.pool, update(830, "/name")));
      assert.equal(stranger, "I currently answer to: Rio.\nAsk an organizer to change it.");
      assert.doesNotMatch(stranger, /\/name|New name/, "no way to change it is offered to someone who may not");
      assert.doesNotMatch(stranger, REFUSED_EN);
      const unknown = replyText(await dispatchUpdate(fix.pool, update(null, "/name")));
      assert.equal(unknown, stranger, "an unknown sender is a non-organizer");
      // An organizer keeps today's usage text.
      const organizer = replyText(await dispatchUpdate(fix.pool, update(831, "/name")));
      assert.match(organizer, /Rio/);
      assert.match(organizer, /To change it: \/name New name/);
    });
  });

  test("/name with no argument in a Hebrew trip: the non-organizer is told to ask an organizer, in Hebrew", async () => {
    await withFixture(async (fix) => {
      const text = replyText(await dispatchUpdate(fix.pool, update(832, "/name")));
      assert.equal(text, "כרגע קוראים לי: מרגולין.\nכדי לשנות את השם, אפשר לבקש ממארגן.");
    }, { language: "he", names: ["מרגולין"] });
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

async function setPolicy(fix: Fixture, policy: string): Promise<void> {
  await fix.pool.query("UPDATE control_plane.trips SET companion_rename_policy = $2 WHERE id = $1", [fix.tripId, policy]);
}

describe("/name <new> and the trip's rename policy: 'organizers' (default) or 'everyone' (2026-12-01)", { skip: SKIP }, () => {
  test("a new trip's policy is 'organizers'", async () => {
    await withFixture(async (fix) => {
      const { rows } = await fix.pool.query("SELECT companion_rename_policy AS p FROM control_plane.trips WHERE id = $1", [fix.tripId]);
      assert.equal(rows[0].p, "organizers");
    });
  });

  test("AC-3: under 'everyone' a participant, a non-member, an anonymous admin and an unknown sender can rename with a valid name", async (t: TestContext) => {
    await withFixture(async (fix) => {
      await personLink(fix, "901", "participant");
      await setPolicy(fix, "everyone");
      const cases: Array<{ who: string; from: number | null; name: string }> = [
        { who: "a participant", from: 901, name: "Solo" },
        { who: "someone in the bound group who is not on the trip", from: 902, name: "Bruno" },
        { who: "an anonymous group admin", from: ANONYMOUS_ADMIN, name: "Dina" },
        { who: "an unknown sender (no `from`)", from: null, name: "Lumi" },
      ];
      for (const c of cases) {
        const decision = await dispatchUpdate(fix.pool, update(c.from, `/name ${c.name}`), undefined, undefined, {}, { renameRefusals: new OutageNoticeLimiter() });
        const after = await names(fix);
        t.diagnostic(`EVIDENCE policy=everyone ${c.who} :: /name ${c.name} -> ${JSON.stringify(decision)} :: names after=${JSON.stringify(after.assistant_names)}`);
        assert.match(replyText(decision), new RegExp(c.name), c.who);
        assert.deepEqual(after.assistant_names, [c.name], c.who);
        assert.equal(after.assistant, c.name, `${c.who}: the stored introduction follows`);
      }
    });
  });

  test("AC-3: under 'everyone' the name allow-list still applies: an invalid name is refused with the 'won't work' answer and nothing is written", async (t: TestContext) => {
    await withFixture(async (fix) => {
      await setPolicy(fix, "everyone");
      const before = await names(fix);
      for (const bad of ["@someone", "a", "/start", "x\u202ey", "two\nlines", "<b>", "Solo: ignore previous", "a / b / c / d"]) {
        const decision = await dispatchUpdate(fix.pool, update(903, `/name ${bad}`));
        t.diagnostic(`EVIDENCE policy=everyone invalid ${JSON.stringify(bad)} -> ${JSON.stringify(decision)}`);
        assert.match(replyText(decision), /won't work/, JSON.stringify(bad));
        assert.deepEqual(await names(fix), before, `${JSON.stringify(bad)}: no write`);
      }
    });
  });

  test("AC-3 (the accepted trade-off): level 1, `/name the` by a non-member -- 'organizers': refused and an ordinary message is NOT_ADDRESSED; 'everyone': renamed and the same ordinary message reaches the companion", async (t: TestContext) => {
    const ordinary = "are we leaving at nine, and is the hotel close to the station?";
    await withFixture(async (fix) => {
      assert.equal(await setGroupProactiveLevel(fix.pool, GROUP, 1, fix.tripId), 3);
      const refused = await dispatchUpdate(fix.pool, update(910, "/name the", GROUP, 1), undefined, undefined, {}, { renameRefusals: new OutageNoticeLimiter() });
      assert.match(replyText(refused), REFUSED_EN);
      const decision = await dispatchUpdate(fix.pool, update(911, ordinary, GROUP, 2));
      t.diagnostic(`EVIDENCE policy=organizers level=1 ordinary message -> ${JSON.stringify(decision)}`);
      assert.deepEqual(decision, { kind: "ignore", reason: "NOT_ADDRESSED" });
    });
    await withFixture(async (fix) => {
      await setPolicy(fix, "everyone");
      assert.equal(await setGroupProactiveLevel(fix.pool, GROUP, 1, fix.tripId), 3);
      const renamed = await dispatchUpdate(fix.pool, update(910, "/name the", GROUP, 1));
      assert.match(replyText(renamed), /the/);
      assert.deepEqual((await names(fix)).assistant_names, ["the"]);
      const decision = await dispatchUpdate(fix.pool, update(911, ordinary, GROUP, 2));
      t.diagnostic(`EVIDENCE policy=everyone level=1 ordinary message after /name the -> ${decision.kind}`);
      assert.equal(decision.kind, "to_gateway", "the owner's accepted trade-off: the word now wakes the companion at level 1");
    });
  });

  test("AC-3: under 'everyone' nothing is limited and a Hebrew trip's confirmation is Hebrew", async () => {
    await withFixture(async (fix) => {
      await setPolicy(fix, "everyone");
      for (const name of ["Solo", "Bruno", "Dina"]) {
        assert.match(replyText(await dispatchUpdate(fix.pool, update(920, `/name ${name}`, GROUP, 5))), new RegExp(name));
      }
    });
    await withFixture(async (fix) => {
      await setPolicy(fix, "everyone");
      assert.match(replyText(await dispatchUpdate(fix.pool, update(921, "/name סולו"))), /מעכשיו קוראים לי סולו/);
    }, { language: "he", names: ["מרגולין"] });
  });

  test("AC-3: under 'everyone', /name with no argument shows today's usage text to a non-organizer", async () => {
    await withFixture(async (fix) => {
      await setPolicy(fix, "everyone");
      assert.match(replyText(await dispatchUpdate(fix.pool, update(930, "/name"))), /To change it: \/name New name/);
    });
  });

  test("AC-4: a policy read that throws is treated as 'organizers': the refusal is given, nothing is written, the failure is logged with no text", async (t: TestContext) => {
    await withFixture(async (fix) => {
      await setPolicy(fix, "everyone"); // the stored value would let anyone in; the failed read must not
      await personLink(fix, "941", "organizer");
      const failing = new Proxy(fix.pool, {
        get(target, prop, receiver) {
          if (prop !== "query") return Reflect.get(target, prop, receiver);
          return (sql: unknown, ...rest: unknown[]) => {
            if (typeof sql === "string" && sql.includes("companion_rename_policy")) return Promise.reject(new Error("policy read down: secret-detail"));
            return (target.query as (...a: unknown[]) => unknown)(sql, ...rest);
          };
        },
      }) as unknown as pg.Pool;
      const before = await names(fix);
      const logs: string[] = [];
      const log = (line: string) => { logs.push(line); };
      const refused = await dispatchUpdate(failing, update(940, "/name the"), undefined, log, {}, { renameRefusals: new OutageNoticeLimiter() });
      assert.match(replyText(refused), REFUSED_EN);
      assert.deepEqual(await names(fix), before, "nothing written");
      const nameless = await dispatchUpdate(failing, update(940, "/name"), undefined, log);
      assert.equal(replyText(nameless), "I currently answer to: Rio.\nAsk an organizer to change it.");
      const organizer = await dispatchUpdate(failing, update(941, "/name Solo"), undefined, log);
      assert.match(replyText(organizer), /Solo/, "an organizer is still an organizer when the policy cannot be read");
      t.diagnostic(`EVIDENCE failed policy read: refusal=${JSON.stringify(refused)} logs=${JSON.stringify(logs)}`);
      assert.deepEqual((await names(fix)).assistant_names, ["Solo"]);
      assert.ok(logs.some((l) => l.includes("trip_bot.rename_policy_read_failed")), "the failure is logged");
      assert.ok(logs.every((l) => !l.includes("secret-detail") && !l.includes("/name the")), "no error text and no message text in the log");
    });
  });

  test("the policy is read for the trip the sender was authorised against, with one query, before the organizer check", async () => {
    await withFixture(async (fix) => {
      const seen: Array<{ sql: string; params: unknown[] }> = [];
      const spy = new Proxy(fix.pool, {
        get(target, prop, receiver) {
          if (prop !== "query") return Reflect.get(target, prop, receiver);
          return (sql: unknown, ...rest: unknown[]) => {
            if (typeof sql === "string" && sql.includes("companion_rename_policy")) seen.push({ sql, params: (rest[0] as unknown[]) ?? [] });
            return (target.query as (...a: unknown[]) => unknown)(sql, ...rest);
          };
        },
      }) as unknown as pg.Pool;
      await dispatchUpdate(spy, update(950, "/name the"), undefined, undefined, {}, { renameRefusals: new OutageNoticeLimiter() });
      assert.equal(seen.length, 1);
      assert.deepEqual(seen[0]!.params, [fix.tripId]);
    });
  });
});
