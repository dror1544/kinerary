/**
 * /trips and /switch — the two questions a shared bot otherwise cannot answer.
 *
 * The assertions here are chosen for what their ABSENCE would allow, not for
 * coverage: every one of them is a way one organizer could have been shown, or
 * handed, another organizer's trip.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { applyMigrations } from "../src/migrations.js";
import { issueEnrollment } from "../src/enrollment.js";
import { startFromDeepLink, switchCallbackData, parseCallbackData, parseInbound } from "../src/chat-router.js";
import { dispatchUpdate, DEFAULT_STRINGS } from "../src/relay/dispatch.js";
import { linkTelegramOrganizerInTx, listOrganizerTrips, switchChatToTrip } from "../src/organizer-trips.js";
import { isTripOrganizer } from "../src/chat-router.js";
import { unlinkTelegramLink } from "../src/telegram-mini-app.js";
import { digestTelegramId } from "../src/identity.js";
import { uiString } from "../src/intake-copy.js";
import type { TelegramUpdate } from "../src/relay/normalize.js";
import { testDatabaseUrl, testPool } from "./support/test-database.js";

const databaseUrl = testDatabaseUrl();
const SKIP = !databaseUrl;
const migrationsDir = fileURLToPath(new URL("../../db/migrations/", import.meta.url));

function testId(prefix: string): string {
  return `${prefix}_${randomBytes(16).toString("hex")}`;
}

/** Dror's chat in the live deployment; a private chat id IS the person's id. */
const ORGANIZER_CHAT = "391627336";
const OTHER_CHAT = "884422113";

interface Fixture {
  pool: pg.Pool;
  /** Two trips owned by the SAME telegram person through two different user_ids. */
  italyId: string;
  japanId: string;
  /** A third trip belonging to somebody else entirely. */
  strangerTripId: string;
}

/**
 * One schema, one pool, for the whole file.
 *
 * The sibling suites rebuild the schema per test — DROP SCHEMA plus every
 * migration, thirteen times over in this file. That is seconds of pure setup
 * per suite, and it is what pushed `interview-transcript` past its 60s
 * per-test timeout when this file was added to the run. Isolation here comes
 * from truncating between tests instead, which buys the same guarantee for a
 * fraction of the cost.
 */
let schemaReady: Promise<pg.Pool> | null = null;

function migratedPool(): Promise<pg.Pool> {
  schemaReady ??= (async () => {
    const pool = testPool();
    const client = await pool.connect();
    try {
      await client.query("DROP SCHEMA IF EXISTS control_plane CASCADE");
      await client.query("DROP TABLE IF EXISTS public.control_plane_schema_migrations");
      await applyMigrations(client, migrationsDir);
    } finally {
      client.release();
    }
    return pool;
  })();
  return schemaReady;
}

after(async () => {
  if (schemaReady) await (await schemaReady).end();
});

/**
 * Reproduces the shape the live database is actually in: one physical
 * organizer owning several trips through several user_ids, because each test
 * signup used a differently plus-addressed email. A fixture with one user per
 * person would pass while the real deployment failed.
 */
async function withFixture(fn: (fix: Fixture) => Promise<void>): Promise<void> {
  const pool = await migratedPool();
  // CASCADE reaches every table with a path back to these two, so a new
  // dependent table added later is cleaned without this list being updated —
  // the failure mode of an explicit list is a test that passes on residue.
  await pool.query("TRUNCATE control_plane.users, control_plane.trips CASCADE");
  {
    const make = async (slug: string, state: string, chat: string | null) => {
      const userId = testId("user");
      const tripId = testId("trip");
      await pool.query("INSERT INTO control_plane.users(id, status, display_name) VALUES ($1,'active',$2)", [userId, slug]);
      await pool.query("INSERT INTO control_plane.trips(id, slug, lifecycle_state, title) VALUES ($1,$2,$3,$4)", [tripId, slug, state, slug]);
      await pool.query(
        "INSERT INTO control_plane.trip_memberships(id, trip_id, user_id, role, status) VALUES ($1,$2,$3,'owner','active')",
        [testId("memb"), tripId, userId],
      );
      if (chat) {
        await pool.query(
          `INSERT INTO control_plane.telegram_organizer_trip_links(id, user_id, trip_id, telegram_subject_digest, verified_via)
           VALUES ($1,$2,$3,$4,'enrollment_redemption')`,
          [testId("otl"), userId, tripId, digestTelegramId(chat)],
        );
      }
      return tripId;
    };

    const italyId = await make("italy-2026", "ready_private", ORGANIZER_CHAT);
    const japanId = await make("japan-2026", "active", ORGANIZER_CHAT);
    const strangerTripId = await make("stranger-2026", "active", OTHER_CHAT);

    await fn({ pool, italyId, japanId, strangerTripId });
  }
}

async function bind(pool: pg.Pool, chatId: string, tripId: string, profile: string | null): Promise<void> {
  await pool.query(
    "INSERT INTO control_plane.telegram_chat_bindings(id, chat_id, trip_id, hermes_profile) VALUES ($1,$2,$3,$4)",
    [testId("tcb"), chatId, tripId, profile],
  );
}

/** A consumed enrollment, because intake_sessions may not exist without one. */
async function consumedEnrollment(pool: pg.Pool, tripId: string, userId: string): Promise<string> {
  const id = testId("enr");
  await pool.query(
    `INSERT INTO control_plane.interview_enrollments(id, trip_id, user_id, token_digest, state, expires_at, consumed_at)
     VALUES ($1,$2,$3,$4,'consumed', now() + interval '1 hour', now())`,
    [id, tripId, userId, `sha256:${randomBytes(32).toString("hex")}`],
  );
  return id;
}

function msg(chatId: string, text: string, chatType = "private", fromId = chatId): TelegramUpdate {
  return {
    update_id: 1,
    message: {
      message_id: 7,
      from: { id: fromId, first_name: "Dror" },
      chat: { id: chatId, type: chatType },
      text,
    },
  };
}

function tap(chatId: string, data: string, fromId = chatId): TelegramUpdate {
  return {
    update_id: 2,
    callback_query: {
      id: "cbq_1",
      data,
      from: { id: fromId, first_name: "Dror" },
      message: { message_id: 9, chat: { id: chatId, type: "private" } },
    },
  };
}

async function openBinding(pool: pg.Pool, chatId: string): Promise<string | null> {
  const { rows } = await pool.query<{ trip_id: string }>(
    "SELECT trip_id FROM control_plane.telegram_chat_bindings WHERE chat_id = $1 AND closed_at IS NULL",
    [chatId],
  );
  return rows[0]?.trip_id ?? null;
}

describe("the command parser carries an argument", () => {
  test("a command's trailing text survives, because /switch needs it", () => {
    assert.deepEqual(parseInbound("/switch italy-2026"), {
      kind: "command", name: "switch", argument: "italy-2026",
    });
    assert.deepEqual(parseInbound("/switch@kinerary_bot  italy-2026 "), {
      kind: "command", name: "switch", argument: "italy-2026",
    });
    assert.deepEqual(parseInbound("/trips"), { kind: "command", name: "trips", argument: null });
  });

  test("a switch tap parses, and is not confused with an interview button", () => {
    const tripId = "trip_1e35d697ca5dfd1b2a95d32181b8fc18";
    assert.deepEqual(parseCallbackData(switchCallbackData(tripId)), { kind: "switch", tripId });
    // The interview vocabulary is untouched by the new prefix.
    assert.deepEqual(parseCallbackData("a:trip_type:family"), {
      kind: "answer", questionId: "trip_type", optionId: "family",
    });
    // Not a trip id: refused rather than half-parsed.
    assert.deepEqual(parseCallbackData("s:not_a_trip"), { kind: "unknown" });
  });
});

describe("/trips (DB)", { skip: SKIP }, () => {
  test("lists every trip this Telegram person owns, across all their user_ids", async () => {
    await withFixture(async ({ pool, italyId, japanId }) => {
      await bind(pool, ORGANIZER_CHAT, japanId, "japan2026");

      const trips = await listOrganizerTrips(pool, ORGANIZER_CHAT, ORGANIZER_CHAT);
      assert.deepEqual(
        trips.map((t) => t.slug).sort(),
        ["italy-2026", "japan-2026"],
        "both trips, though they hang off two different user_ids",
      );

      // The whole point of the command: which one is this chat on?
      assert.equal(trips.find((t) => t.tripId === japanId)?.current, true);
      assert.equal(trips.find((t) => t.tripId === italyId)?.current, false);
    });
  });

  test("never lists a trip that was torn down", async () => {
    // Membership alone was the filter until 2026-09-20, when 39 of 40
    // `ready_private` rows on a staging database were torn-down trips and the
    // list was unusable. There is deliberately nothing on the trip row to test
    // — teardown leaves `lifecycle_state` exactly as it was — so the markers
    // are the two it does write.
    await withFixture(async ({ pool, italyId, japanId }) => {
      await pool.query(
        "UPDATE control_plane.trips SET slug = 'retired-italy-2026-20260920' WHERE id = $1",
        [italyId],
      );
      const trips = await listOrganizerTrips(pool, ORGANIZER_CHAT, ORGANIZER_CHAT);
      assert.deepEqual(trips.map((t) => t.tripId), [japanId], "the retired slug is gone");
    });
  });

  test("a trip whose every binding was closed as destroyed is gone too", async () => {
    await withFixture(async ({ pool, italyId, japanId }) => {
      await pool.query(
        `INSERT INTO control_plane.telegram_chat_bindings(id, chat_id, trip_id, hermes_profile, closed_at, closed_reason)
         VALUES ('tcb_' || md5(random()::text), $1, $2, 'italy-companion', now(), 'trip_destroyed')`,
        [OTHER_CHAT, italyId],
      );
      const trips = await listOrganizerTrips(pool, ORGANIZER_CHAT, ORGANIZER_CHAT);
      assert.deepEqual(trips.map((t) => t.tripId), [japanId]);
    });
  });

  test("a trip that never had a companion is REVIVABLE and stays listed", async () => {
    // The distinction the rule turns on. A binding with no `hermes_profile` is
    // migration 0043's normal state, and the provisioner's
    // `attach_profile_to_orphan_bindings` fills it on the next run. Hiding
    // those would strand an organizer with a trip they can never reach.
    await withFixture(async ({ pool, italyId, japanId }) => {
      await pool.query(
        `INSERT INTO control_plane.telegram_chat_bindings(id, chat_id, trip_id, hermes_profile)
         VALUES ('tcb_' || md5(random()::text), $1, $2, NULL)`,
        [OTHER_CHAT, italyId],
      );
      const trips = await listOrganizerTrips(pool, ORGANIZER_CHAT, ORGANIZER_CHAT);
      assert.equal(trips.some((t) => t.tripId === italyId), true);
      assert.equal(trips.find((t) => t.tripId === italyId)?.hasCompanion, false,
        "listed, and reported as having no companion yet");
      assert.equal(trips.some((t) => t.tripId === japanId), true);
    });
  });

  test("carries why a trip is unreachable through to the /trips reply (#296)", async () => {
    await withFixture(async ({ pool, italyId }) => {
      const setReason = (reason: string) => pool.query(
        "UPDATE control_plane.trips SET reachability = 'unreachable', unreachable_reason = $2 WHERE id = $1",
        [italyId, reason],
      );
      const italyLine = async (): Promise<string> => {
        const decision = await dispatchUpdate(pool, msg(ORGANIZER_CHAT, "/trips"), DEFAULT_STRINGS);
        assert.equal(decision.kind, "reply");
        return decision.kind === "reply" ? decision.reply.text.split("\n").find((l) => l.includes("italy-2026")) ?? "" : "";
      };

      await setReason("TRIP_MCP_BRIDGE_FAILED");
      const listed = await listOrganizerTrips(pool, ORGANIZER_CHAT, ORGANIZER_CHAT);
      assert.equal(listed.find((t) => t.tripId === italyId)?.unreachableReason, "TRIP_MCP_BRIDGE_FAILED");
      assert.ok((await italyLine()).includes(uiString("tripBridgeUnreachable", "en")));

      await setReason("COMPANION_INSTALL_FAILED");
      assert.ok((await italyLine()).includes(uiString("tripUnreachable", "en")));
      assert.ok(!(await italyLine()).includes(uiString("tripBridgeUnreachable", "en")));
    });
  });

  test("never lists a trip belonging to somebody else", async () => {
    await withFixture(async ({ pool, strangerTripId }) => {
      const trips = await listOrganizerTrips(pool, ORGANIZER_CHAT, ORGANIZER_CHAT);
      assert.equal(trips.some((t) => t.tripId === strangerTripId), false);
    });
  });

  test("a sender with no identity row is answered exactly like one with no trips", async () => {
    await withFixture(async ({ pool }) => {
      // Nothing has ever linked this Telegram id to a user.
      const unknown = await dispatchUpdate(pool, msg("505050505", "/trips"), DEFAULT_STRINGS);
      // A linked person whose trips are all gone.
      await pool.query("DELETE FROM control_plane.trip_memberships");
      const emptied = await dispatchUpdate(pool, msg(ORGANIZER_CHAT, "/trips"), DEFAULT_STRINGS);

      assert.equal(unknown.kind, "reply");
      assert.equal(emptied.kind, "reply");
      assert.equal(
        unknown.kind === "reply" ? unknown.reply.text : "",
        emptied.kind === "reply" ? emptied.reply.text : "",
        "a distinguishable answer would tell a stranger whether an account exists",
      );
    });
  });

  test("refuses to list in a group, where the room has no claim to the answer", async () => {
    await withFixture(async ({ pool, japanId }) => {
      await bind(pool, "-1004305582269", japanId, "japan2026");
      const decision = await dispatchUpdate(pool, msg("-1004305582269", "/trips", "supergroup", ORGANIZER_CHAT), DEFAULT_STRINGS);
      assert.equal(decision.kind, "reply");
      assert.equal(decision.kind === "reply" && decision.reply.text, uiString("tripsInGroup", "en"));
    });
  });

  test("answers in the organizer's language, not in DEFAULT_STRINGS' English", async () => {
    await withFixture(async ({ pool, japanId }) => {
      const { rows } = await pool.query<{ user_id: string }>(
        "SELECT user_id FROM control_plane.trip_memberships WHERE trip_id = $1", [japanId]);
      const enrollmentId = await consumedEnrollment(pool, japanId, rows[0]?.user_id ?? "");
      // The interview recorded what the organizer actually wrote.
      await pool.query(
        `INSERT INTO control_plane.intake_sessions(id, trip_id, user_id, enrollment_id, session_token_digest, state, answers, telegram_chat_id, language)
         VALUES ($1,$2,$3,$4,$5,'confirmed','{}'::jsonb,$6,'he')`,
        [testId("sess"), japanId, rows[0]?.user_id, enrollmentId, `sha256:${"b".repeat(64)}`, ORGANIZER_CHAT],
      );
      await bind(pool, ORGANIZER_CHAT, japanId, "japan2026");

      const listed = await dispatchUpdate(pool, msg(ORGANIZER_CHAT, "/trips"), DEFAULT_STRINGS);
      assert.equal(listed.kind, "reply");
      if (listed.kind !== "reply") return;
      assert.match(listed.reply.text, /[\u0590-\u05FF]/, "a Hebrew interview must not get an English list");
      assert.equal(listed.reply.text.includes(uiString("tripsHeader", "he")), true);

      // And so does a refusal — the path most likely to be left in English.
      const refused = await dispatchUpdate(pool, msg(ORGANIZER_CHAT, "/switch nowhere-9999"), DEFAULT_STRINGS);
      assert.equal(refused.kind === "reply" && refused.reply.text, uiString("switchRefused", "he"));
    });
  });

  test("marks the current trip and offers the rest as buttons", async () => {
    await withFixture(async ({ pool, italyId, japanId }) => {
      await bind(pool, ORGANIZER_CHAT, japanId, "japan2026");
      const decision = await dispatchUpdate(pool, msg(ORGANIZER_CHAT, "/trips"), DEFAULT_STRINGS);
      assert.equal(decision.kind, "reply");
      if (decision.kind !== "reply") return;

      assert.match(decision.reply.text, /japan-2026/);
      assert.match(decision.reply.text, /italy-2026/);
      assert.match(decision.reply.text, /← this chat/);
      // The site is up, so the organizer is told that in words they recognise.
      assert.match(decision.reply.text, /site ready/);
      assert.doesNotMatch(decision.reply.text, /ready_private/, "the raw enum is not organizer-facing");

      const data = decision.reply.replyMarkup?.inline_keyboard.flat().map((b) => b.callback_data);
      assert.deepEqual(data?.sort(), [switchCallbackData(italyId), switchCallbackData(japanId)].sort());
    });
  });
});

describe("/switch (DB)", { skip: SKIP }, () => {
  test("moves this chat, and CLOSES the old binding rather than overwriting it", async () => {
    await withFixture(async ({ pool, italyId, japanId }) => {
      await bind(pool, ORGANIZER_CHAT, japanId, "japan2026");

      const outcome = await switchChatToTrip(pool, ORGANIZER_CHAT, ORGANIZER_CHAT, italyId);
      assert.equal(outcome.kind, "switched");
      assert.equal(await openBinding(pool, ORGANIZER_CHAT), italyId);

      // Migration 0029's entire point: the history stays readable, and says why.
      const { rows } = await pool.query<{ trip_id: string; closed_reason: string | null }>(
        "SELECT trip_id, closed_reason FROM control_plane.telegram_chat_bindings WHERE chat_id = $1 AND closed_at IS NOT NULL",
        [ORGANIZER_CHAT],
      );
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.trip_id, japanId, "the previous binding is still there to read");
      assert.equal(rows[0]?.closed_reason, "organizer_switch");
    });
  });

  test("a RETIRED trip the sender still holds a membership on is refused as NOT_YOURS, and binds nothing (#105)", async () => {
    await withFixture(async ({ pool, italyId }) => {
      // Ownership survives retirement: teardown renames the slug, it does not
      // remove the membership or the organizer link. Called directly, bypassing
      // the list that dispatch resolves the target from.
      await pool.query(
        "UPDATE control_plane.trips SET slug = 'retired-italy-2026-20260920' WHERE id = $1",
        [italyId],
      );
      const outcome = await switchChatToTrip(pool, ORGANIZER_CHAT, ORGANIZER_CHAT, italyId);
      assert.deepEqual(outcome, { kind: "refused", reason: "NOT_YOURS" });
      assert.equal(await openBinding(pool, ORGANIZER_CHAT), null, "no binding row was written");
      const { rows } = await pool.query(
        "SELECT 1 FROM control_plane.telegram_chat_bindings WHERE chat_id = $1 AND trip_id = $2",
        [ORGANIZER_CHAT, italyId],
      );
      assert.equal(rows.length, 0, "not even a closed row");
    });
  });

  test("a trip that is not yours and a trip that does not exist get the SAME sentence", async () => {
    await withFixture(async ({ pool, strangerTripId }) => {
      const notMine = await switchChatToTrip(pool, ORGANIZER_CHAT, ORGANIZER_CHAT, strangerTripId);
      const noSuch = await switchChatToTrip(pool, ORGANIZER_CHAT, ORGANIZER_CHAT, testId("trip"));
      assert.deepEqual(notMine, { kind: "refused", reason: "NOT_YOURS" });
      assert.deepEqual(noSuch, { kind: "refused", reason: "NOT_YOURS" });

      const typed = await dispatchUpdate(pool, msg(ORGANIZER_CHAT, "/switch stranger-2026"), DEFAULT_STRINGS);
      const invented = await dispatchUpdate(pool, msg(ORGANIZER_CHAT, "/switch nowhere-9999"), DEFAULT_STRINGS);
      assert.equal(
        typed.kind === "reply" ? typed.reply.text : "x",
        invented.kind === "reply" ? invented.reply.text : "y",
      );
      assert.equal(await openBinding(pool, ORGANIZER_CHAT), null, "nothing was bound by a refused switch");
    });
  });

  test("a tapped button from someone else's list is re-checked and refused", async () => {
    await withFixture(async ({ pool, japanId, strangerTripId }) => {
      await bind(pool, ORGANIZER_CHAT, japanId, "japan2026");
      // A forged/replayed payload naming a real trip the tapper does not own.
      const decision = await dispatchUpdate(pool, tap(ORGANIZER_CHAT, switchCallbackData(strangerTripId)), DEFAULT_STRINGS);

      assert.equal(decision.kind, "callback_reply");
      assert.equal(decision.kind === "callback_reply" && decision.text, uiString("switchRefused", "en"));
      assert.equal(await openBinding(pool, ORGANIZER_CHAT), japanId, "the payload could not widen what the tapper may reach");
    });
  });

  test("in a group it changes nothing — neither the group's binding nor the DM's", async () => {
    await withFixture(async ({ pool, italyId, japanId }) => {
      const group = "-1004305582269";
      await bind(pool, group, japanId, "japan2026");
      await bind(pool, ORGANIZER_CHAT, japanId, "japan2026");

      const decision = await dispatchUpdate(pool, msg(group, "/switch italy-2026", "supergroup", ORGANIZER_CHAT), DEFAULT_STRINGS);
      assert.equal(decision.kind, "reply");
      assert.equal(decision.kind === "reply" && decision.reply.text, uiString("switchInGroup", "en"));

      assert.equal(await openBinding(pool, group), japanId, "the family's room did not move");
      assert.equal(await openBinding(pool, ORGANIZER_CHAT), japanId, "and neither did the DM");
      // Even called directly, past the dispatcher.
      assert.deepEqual(
        await switchChatToTrip(pool, ORGANIZER_CHAT, group, italyId),
        { kind: "refused", reason: "NOT_PRIVATE_CHAT" },
      );
    });
  });

  test("during a live interview it is refused, not silently applied", async () => {
    await withFixture(async ({ pool, italyId, japanId }) => {
      await bind(pool, ORGANIZER_CHAT, japanId, "japan2026");
      const { rows } = await pool.query<{ user_id: string }>(
        "SELECT user_id FROM control_plane.trip_memberships WHERE trip_id = $1", [italyId]);
      const enrollmentId = await consumedEnrollment(pool, italyId, rows[0]?.user_id ?? "");
      await pool.query(
        `INSERT INTO control_plane.intake_sessions(id, trip_id, user_id, enrollment_id, session_token_digest, state, answers, telegram_chat_id)
         VALUES ($1,$2,$3,$4,$5,'interviewing','{}'::jsonb,$6)`,
        [testId("sess"), italyId, rows[0]?.user_id, enrollmentId, `sha256:${"a".repeat(64)}`, ORGANIZER_CHAT],
      );

      assert.deepEqual(
        await switchChatToTrip(pool, ORGANIZER_CHAT, ORGANIZER_CHAT, italyId),
        { kind: "refused", reason: "IN_INTERVIEW" },
      );
      assert.equal(await openBinding(pool, ORGANIZER_CHAT), japanId);
    });
  });

  test("an interview closed for idleness does NOT refuse the switch", async () => {
    // The divergence this pair exists to prevent. `resolveChatRoute` calls a
    // session live on `state <> 'confirmed' AND expired_at IS NULL`; this
    // function restated the first half and dropped the second. An interview
    // closed for idleness therefore stopped routing the chat — correctly — and
    // went on blocking every switch in it, permanently, while a companion
    // answered in the same chat. Nothing clears it: teardown's own cleanup
    // expires sessions, it does not confirm them. Found live 2026-09-20.
    await withFixture(async ({ pool, italyId, japanId }) => {
      await bind(pool, ORGANIZER_CHAT, japanId, "japan2026");
      const { rows } = await pool.query<{ user_id: string }>(
        "SELECT user_id FROM control_plane.trip_memberships WHERE trip_id = $1", [italyId]);
      const enrollmentId = await consumedEnrollment(pool, italyId, rows[0]?.user_id ?? "");
      await pool.query(
        `INSERT INTO control_plane.intake_sessions(id, trip_id, user_id, enrollment_id, session_token_digest, state, answers, telegram_chat_id, expired_at)
         VALUES ($1,$2,$3,$4,$5,'interviewing','{}'::jsonb,$6, now())`,
        [testId("sess"), italyId, rows[0]?.user_id, enrollmentId, `sha256:${"b".repeat(64)}`, ORGANIZER_CHAT],
      );

      const outcome = await switchChatToTrip(pool, ORGANIZER_CHAT, ORGANIZER_CHAT, italyId);
      assert.equal(outcome.kind, "switched", `expected a switch, got ${JSON.stringify(outcome)}`);
      assert.equal(await openBinding(pool, ORGANIZER_CHAT), italyId);
    });
  });

  test("switching to the trip you are already on says so, and writes nothing", async () => {
    await withFixture(async ({ pool, japanId }) => {
      await bind(pool, ORGANIZER_CHAT, japanId, "japan2026");
      assert.deepEqual(
        await switchChatToTrip(pool, ORGANIZER_CHAT, ORGANIZER_CHAT, japanId),
        { kind: "unchanged", tripId: japanId },
      );
      const { rows } = await pool.query("SELECT 1 FROM control_plane.telegram_chat_bindings WHERE chat_id = $1", [ORGANIZER_CHAT]);
      assert.equal(rows.length, 1, "no second row, open or closed");
    });
  });

  test("carries the trip's companion, and says so plainly when there is none", async () => {
    await withFixture(async ({ pool, italyId, japanId }) => {
      // japan has a companion recorded on an older binding; italy never had one.
      await bind(pool, "-1004305582269", japanId, "japan2026");
      await bind(pool, ORGANIZER_CHAT, italyId, null);

      const toJapan = await switchChatToTrip(pool, ORGANIZER_CHAT, ORGANIZER_CHAT, japanId);
      assert.equal(toJapan.kind === "switched" && toJapan.hermesProfile, "japan2026",
        "inherited from the trip's most recent binding that had one");

      const back = await dispatchUpdate(pool, msg(ORGANIZER_CHAT, "/switch italy-2026"), DEFAULT_STRINGS);
      assert.equal(back.kind, "reply");
      if (back.kind !== "reply") return;
      // Bound anyway (migration 0043) — but the organizer is told, at the moment
      // of switching, rather than discovering it by asking a question.
      assert.equal(await openBinding(pool, ORGANIZER_CHAT), italyId);
      assert.match(back.reply.text, /still finishing this trip's assistant/);
    });
  });

  test("a typed name must match exactly; an ambiguous one falls back to the list", async () => {
    await withFixture(async ({ pool, italyId }) => {
      // A prefix must not select anything.
      const prefix = await dispatchUpdate(pool, msg(ORGANIZER_CHAT, "/switch italy"), DEFAULT_STRINGS);
      assert.equal(prefix.kind === "reply" && prefix.reply.text, uiString("switchRefused", "en"));
      assert.equal(await openBinding(pool, ORGANIZER_CHAT), null);

      // The exact slug does, and case is not the organizer's problem.
      const exact = await dispatchUpdate(pool, msg(ORGANIZER_CHAT, "/switch ITALY-2026"), DEFAULT_STRINGS);
      assert.equal(exact.kind, "reply");
      assert.equal(await openBinding(pool, ORGANIZER_CHAT), italyId);
    });
  });

  test("bare /switch draws the list rather than guessing", async () => {
    await withFixture(async ({ pool, japanId }) => {
      await bind(pool, ORGANIZER_CHAT, japanId, "japan2026");
      const decision = await dispatchUpdate(pool, msg(ORGANIZER_CHAT, "/switch"), DEFAULT_STRINGS);
      assert.equal(decision.kind, "reply");
      assert.equal(decision.kind === "reply" && Boolean(decision.reply.replyMarkup), true);
      assert.equal(await openBinding(pool, ORGANIZER_CHAT), japanId, "drawing the list changes nothing");
    });
  });
});

describe("the identity link the commands depend on (DB)", { skip: SKIP }, () => {
  test("redeeming an interview link records the Telegram person who redeemed it", async () => {
    await withFixture(async ({ pool, italyId }) => {
      const { rows } = await pool.query<{ user_id: string }>(
        "SELECT user_id FROM control_plane.trip_memberships WHERE trip_id = $1", [italyId]);
      const ownerId = rows[0]?.user_id ?? "";
      await pool.query("UPDATE control_plane.trips SET lifecycle_state = 'draft' WHERE id = $1", [italyId]);
      await pool.query("DELETE FROM control_plane.telegram_organizer_trip_links WHERE user_id = $1", [ownerId]);

      const issued = await issueEnrollment(pool, ownerId, italyId, { enrollmentTtlSeconds: 900 });
      assert.equal(issued.ok, true);
      if (!issued.ok) return;

      const started = await startFromDeepLink(pool, "606060606", issued.token);
      assert.equal(started.kind, "started");

      // One row, FOR THIS TRIP — not an account-wide row. The table the previous
      // release read is not written any more.
      const link = await pool.query<{ user_id: string; trip_id: string; verified_via: string }>(
        "SELECT user_id, trip_id, verified_via FROM control_plane.telegram_organizer_trip_links WHERE telegram_subject_digest = $1",
        [digestTelegramId("606060606")],
      );
      assert.deepEqual(link.rows, [{ user_id: ownerId, trip_id: italyId, verified_via: "enrollment_redemption" }]);
      const legacy = await pool.query(
        "SELECT 1 FROM control_plane.telegram_organizer_links WHERE telegram_subject_digest = $1", [digestTelegramId("606060606")]);
      assert.equal(legacy.rowCount, 0, "no account-wide row is written any more");
    });
  });

  test("the backfill (0052) and the per-trip snapshot (20261021120000) recover links from interviews that already happened", async () => {
    await withFixture(async ({ pool, italyId, japanId }) => {
      const owners = await pool.query<{ user_id: string; trip_id: string }>(
        "SELECT user_id, trip_id FROM control_plane.trip_memberships WHERE trip_id = ANY($1)", [[italyId, japanId]]);
      for (const row of owners.rows) {
        const enrollmentId = await consumedEnrollment(pool, row.trip_id, row.user_id);
        await pool.query(
          `INSERT INTO control_plane.intake_sessions(id, trip_id, user_id, enrollment_id, session_token_digest, state, answers, telegram_chat_id)
           VALUES ($1,$2,$3,$4,$5,'confirmed','{}'::jsonb,$6)`,
          [testId("sess"), row.trip_id, row.user_id, enrollmentId, `sha256:${randomBytes(32).toString("hex")}`, ORGANIZER_CHAT],
        );
      }
      // Erase the links and re-run the migrations' OWN statements — 0052's
      // backfill into the account-wide table, then the snapshot that turns each
      // account-wide row into per-trip rows — so this tests the shipped SQL
      // rather than a paraphrase of it.
      await pool.query("DELETE FROM control_plane.telegram_organizer_trip_links");
      await pool.query("DELETE FROM control_plane.telegram_organizer_links");
      const sql = await readFile(`${migrationsDir}/0052_telegram_organizer_links.sql`, "utf8");
      const backfill = sql.slice(sql.lastIndexOf("INSERT INTO control_plane.telegram_organizer_links"));
      const perTrip = await readFile(`${migrationsDir}/20261021120000_telegram_organizer_trip_links.sql`, "utf8");
      const snapshot = perTrip.slice(
        perTrip.indexOf("INSERT INTO control_plane.telegram_organizer_trip_links"),
        perTrip.indexOf(";", perTrip.indexOf("INSERT INTO control_plane.telegram_organizer_trip_links")) + 1,
      );
      await pool.query(backfill);
      await pool.query(snapshot);

      const trips = await listOrganizerTrips(pool, ORGANIZER_CHAT, ORGANIZER_CHAT);
      assert.deepEqual(trips.map((t) => t.slug).sort(), ["italy-2026", "japan-2026"]);

      // Idempotent: the migrations are re-runnable and so are their backfills.
      await pool.query(backfill);
      await pool.query(snapshot);
      const count = await pool.query<{ c: string }>(
        "SELECT count(*) AS c FROM control_plane.telegram_organizer_trip_links WHERE telegram_subject_digest = $1",
        [digestTelegramId(ORGANIZER_CHAT)],
      );
      assert.equal(count.rows[0]?.c, "2");
    });
  });

  test("the migration re-runs harmlessly, because a database that applied it as 0050 runs it again as 0052", async () => {
    // applyMigrations keys on the FILENAME. The dev control plane recorded
    // 0050_telegram_organizer_links.sql before the file was renumbered to follow
    // sprint 5's sequence, so it will execute this file a second time. That
    // must be a no-op: no error, no duplicated links.
    await withFixture(async ({ pool }) => {
      const sql = await readFile(`${migrationsDir}/0052_telegram_organizer_links.sql`, "utf8");
      const count = async () =>
        (await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM control_plane.telegram_organizer_links")).rows[0]?.n;
      const before = await count();
      await pool.query(sql);
      await pool.query(sql);
      assert.equal(await count(), before);
    });
  });

  test("the per-trip migration re-runs harmlessly too", async () => {
    await withFixture(async ({ pool }) => {
      const sql = await readFile(`${migrationsDir}/20261021120000_telegram_organizer_trip_links.sql`, "utf8");
      // 20261022120000 replaces a function this file defines; re-running the earlier file alone would put
      // the old body back in this shared schema, so the later one is replayed after it, as the runner would.
      const later = await readFile(`${migrationsDir}/20261022120000_membership_end_demotes_person_link.sql`, "utf8");
      const count = async () =>
        (await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM control_plane.telegram_organizer_trip_links")).rows[0]?.n;
      const before = await count();
      await pool.query(sql);
      await pool.query(sql);
      const latest = await readFile(`${migrationsDir}/20261023120000_person_link_demotion_marker.sql`, "utf8");
      await pool.query(later);
      await pool.query(later);
      await pool.query(latest);
      await pool.query(latest);
      assert.equal(await count(), before);
    });
  });

  test("a group chat id is never recorded as a person", async () => {
    await withFixture(async ({ pool }) => {
      assert.deepEqual(await listOrganizerTrips(pool, "-1004305582269", "-1004305582269"), []);
    });
  });
});

/**
 * A second trip for the same organizer — the case the whole feature exists for.
 *
 * Their private chat is bound to the first trip when the second is built, and
 * every step of getting them across to it used to lose the one fact that makes
 * the new trip usable: which companion serves it.
 */
describe("a returning organizer's second trip (DB)", { skip: SKIP }, () => {
  test("a switch finds the companion on the trip, not only on a binding", async () => {
    await withFixture(async ({ pool, italyId, japanId }) => {
      // Exactly the state a returning organizer's second trip is left in: the
      // companion installed, the binding REFUSED because the chat still belongs
      // to their first trip, so japan has no binding row at all.
      await bind(pool, ORGANIZER_CHAT, italyId, "familytrip-italy2026");
      await pool.query("UPDATE control_plane.trips SET hermes_profile = $2 WHERE id = $1",
        [japanId, "familytrip-japan2026"]);

      const outcome = await switchChatToTrip(pool, ORGANIZER_CHAT, ORGANIZER_CHAT, japanId);
      assert.equal(outcome.kind, "switched");
      assert.equal(await openBinding(pool, ORGANIZER_CHAT), japanId);

      const { rows } = await pool.query<{ hermes_profile: string | null }>(
        "SELECT hermes_profile FROM control_plane.telegram_chat_bindings WHERE chat_id = $1 AND closed_at IS NULL",
        [ORGANIZER_CHAT],
      );
      // Without this the chat routes to a trip whose assistant it cannot name,
      // and the companion answers "I'm still finishing your assistant" for
      // good — with the assistant installed and running beside it.
      assert.equal(rows[0]?.hermes_profile, "familytrip-japan2026");
    });
  });

  test("a trip built before the column existed still switches, through its binding", async () => {
    await withFixture(async ({ pool, italyId, japanId }) => {
      await bind(pool, ORGANIZER_CHAT, italyId, "familytrip-italy2026");
      await bind(pool, "-1009999", japanId, "familytrip-japan2026");
      // trips.hermes_profile deliberately left NULL: the backfill covers the
      // trips that already existed, and this is one of them.

      const outcome = await switchChatToTrip(pool, ORGANIZER_CHAT, ORGANIZER_CHAT, japanId);
      assert.equal(outcome.kind, "switched");
      const { rows } = await pool.query<{ hermes_profile: string | null }>(
        "SELECT hermes_profile FROM control_plane.telegram_chat_bindings WHERE chat_id = $1 AND closed_at IS NULL",
        [ORGANIZER_CHAT],
      );
      assert.equal(rows[0]?.hermes_profile, "familytrip-japan2026");
    });
  });

  test("AC-15 an account that has had a trip built before is recognised as returning; a Telegram shared with another account is not enough", async () => {
    await withFixture(async ({ pool, italyId, japanId, strangerTripId }) => {
      const { hasEarlierBuiltTrip } = await import("../src/organizer-trips.js");
      // italy-2026 is ready_private and its Telegram link is the very chat that opened japan-2026, but it belongs to a
      // DIFFERENT user_id. Since #523 a Telegram is one account's main Telegram, so that is another account's history:
      // the Sprint 8 staging run welcomed a brand-new account "back" because its Telegram had built trips as test accounts.
      assert.equal(await hasEarlierBuiltTrip(pool, japanId), false, "another account's built trip is not this account's");
      // The same account that owns a built trip is returning when it starts another.
      const owner = await pool.query<{ user_id: string }>(
        "SELECT user_id FROM control_plane.trip_memberships WHERE trip_id = $1 AND role = 'owner'", [japanId]);
      await pool.query(
        "INSERT INTO control_plane.trip_memberships(id, trip_id, user_id, role, status) VALUES ($1,$2,$3,'owner','active')",
        [testId("memb"), italyId, owner.rows[0]!.user_id]);
      assert.equal(await hasEarlierBuiltTrip(pool, japanId), true, "the same account owns italy-2026, which was built");
      // The stranger's trip has no other owned trip at all.
      assert.equal(await hasEarlierBuiltTrip(pool, strangerTripId), false);
    });
  });

  test("an abandoned draft is not a previous trip, and neither is a torn-down one", async () => {
    await withFixture(async ({ pool, italyId, japanId }) => {
      const { hasEarlierBuiltTrip } = await import("../src/organizer-trips.js");

      await pool.query("UPDATE control_plane.trips SET lifecycle_state = 'draft' WHERE id = $1", [italyId]);
      assert.equal(await hasEarlierBuiltTrip(pool, japanId), false,
        "a draft they never finished was greeted as a previous trip");

      await pool.query(
        "UPDATE control_plane.trips SET lifecycle_state = 'ready_private', slug = 'retired-italy-20260101' WHERE id = $1",
        [italyId]);
      assert.equal(await hasEarlierBuiltTrip(pool, japanId), false,
        "a torn-down trip was greeted as one they still have");
    });
  });
});

describe("an unlinked Telegram account loses the bot too (DB)", { skip: SKIP }, () => {
  // An organizer link is also a Mini App sign-in path (#442), so "revocable"
  // has to mean revoked everywhere it is read, not only where it signs in.
  async function linkOf(pool: pg.Pool, tripId: string) {
    const { rows } = await pool.query<{ id: string; user_id: string }>(
      `SELECT l.id, l.user_id FROM control_plane.telegram_organizer_trip_links l
        WHERE l.trip_id = $1 AND l.telegram_subject_digest = $2 AND l.revoked_at IS NULL`,
      [tripId, digestTelegramId(ORGANIZER_CHAT)],
    );
    return rows[0]!;
  }

  test("after Unlink, /trips stops listing that account's trips, /switch refuses it uniformly, and the rest behave as before", async () => {
    await withFixture(async ({ pool, italyId, japanId }) => {
      const before = await listOrganizerTrips(pool, ORGANIZER_CHAT, ORGANIZER_CHAT);
      assert.deepEqual(before.map((t) => t.slug).sort(), ["italy-2026", "japan-2026"]);
      assert.equal(await isTripOrganizer(pool, italyId, ORGANIZER_CHAT), true);
      assert.equal(await hasEarlier(pool, japanId), false, "italy-2026 is another account's trip: sharing a Telegram does not make japan's owner returning");

      const italy = await linkOf(pool, italyId);
      assert.equal(await unlinkTelegramLink(pool, italy.user_id, italy.id), true);

      const after = await listOrganizerTrips(pool, ORGANIZER_CHAT, ORGANIZER_CHAT);
      assert.deepEqual(after.map((t) => t.slug), ["japan-2026"], "the unlinked account's trip is gone, the other is untouched");
      const refused = await switchChatToTrip(pool, ORGANIZER_CHAT, ORGANIZER_CHAT, italyId);
      const nonexistent = await switchChatToTrip(pool, ORGANIZER_CHAT, ORGANIZER_CHAT, testId("trip"));
      assert.deepEqual(refused, { kind: "refused", reason: "NOT_YOURS" });
      assert.deepEqual(refused, nonexistent, "the existing uniform refusal");
      assert.equal(await openBinding(pool, ORGANIZER_CHAT), null, "nothing was bound");
      assert.equal(await isTripOrganizer(pool, italyId, ORGANIZER_CHAT), false);
      assert.equal(await hasEarlier(pool, japanId), false, "and still not after the Unlink");

      const still = await switchChatToTrip(pool, ORGANIZER_CHAT, ORGANIZER_CHAT, japanId);
      assert.equal(still.kind, "switched");

      const japan = await linkOf(pool, japanId);
      assert.equal(await unlinkTelegramLink(pool, japan.user_id, japan.id), true);
      assert.deepEqual(await listOrganizerTrips(pool, ORGANIZER_CHAT, ORGANIZER_CHAT), []);
    });
  });

  async function hasEarlier(pool: pg.Pool, tripId: string) {
    const { hasEarlierBuiltTrip } = await import("../src/organizer-trips.js");
    return hasEarlierBuiltTrip(pool, tripId);
  }
});

/**
 * #442 round 4: a Telegram link is per TRIP. The fixture above gives every trip
 * its own user, which cannot tell a per-trip link from an account-wide one; this
 * one user owns two trips, which can.
 */
describe("a Telegram link is per trip (DB)", { skip: SKIP }, () => {
  async function oneOrganizerTwoTrips(pool: pg.Pool) {
    await pool.query("TRUNCATE control_plane.users, control_plane.trips CASCADE");
    const userId = testId("user");
    await pool.query("INSERT INTO control_plane.users(id, status, display_name) VALUES ($1,'active','Olive')", [userId]);
    const trips: Record<string, string> = {};
    for (const slug of ["rome-2027", "oslo-2027"]) {
      const tripId = testId("trip");
      trips[slug] = tripId;
      await pool.query("INSERT INTO control_plane.trips(id, slug, lifecycle_state, title) VALUES ($1,$2,'ready_private',$3)", [tripId, slug, slug]);
      await pool.query(
        "INSERT INTO control_plane.trip_memberships(id, trip_id, user_id, role, status) VALUES ($1,$2,$3,'owner','active')",
        [testId("memb"), tripId, userId]);
    }
    return { userId, rome: trips["rome-2027"]!, oslo: trips["oslo-2027"]! };
  }
  async function link(pool: pg.Pool, userId: string, tripId: string, chat = ORGANIZER_CHAT) {
    const client = await pool.connect();
    try { await linkTelegramOrganizerInTx(client, chat, userId, tripId); } finally { client.release(); }
    const { rows } = await pool.query<{ id: string }>(
      "SELECT id FROM control_plane.telegram_organizer_trip_links WHERE user_id = $1 AND trip_id = $2 AND telegram_subject_digest = $3 AND revoked_at IS NULL",
      [userId, tripId, digestTelegramId(chat)]);
    return rows[0]?.id ?? null;
  }

  test("unlinking Rome leaves Oslo in /trips, /switch, the organizer check and the returning-organizer opening", async () => {
    const pool = await migratedPool();
    const { userId, rome, oslo } = await oneOrganizerTwoTrips(pool);
    const romeLink = await link(pool, userId, rome);
    await link(pool, userId, oslo);
    assert.deepEqual((await listOrganizerTrips(pool, ORGANIZER_CHAT, ORGANIZER_CHAT)).map((t) => t.slug).sort(), ["oslo-2027", "rome-2027"]);

    assert.equal(await unlinkTelegramLink(pool, userId, romeLink!), true);

    assert.deepEqual((await listOrganizerTrips(pool, ORGANIZER_CHAT, ORGANIZER_CHAT)).map((t) => t.slug), ["oslo-2027"],
      "the owner's other trip is still listed — before this change the Unlink took both");
    assert.deepEqual(await switchChatToTrip(pool, ORGANIZER_CHAT, ORGANIZER_CHAT, rome), { kind: "refused", reason: "NOT_YOURS" });
    assert.equal((await switchChatToTrip(pool, ORGANIZER_CHAT, ORGANIZER_CHAT, oslo)).kind, "switched");
    assert.equal(await isTripOrganizer(pool, rome, ORGANIZER_CHAT), false);
    assert.equal(await isTripOrganizer(pool, oslo, ORGANIZER_CHAT), true);
    const { hasEarlierBuiltTrip } = await import("../src/organizer-trips.js");
    // A new trip under ANOTHER user_id: the only thing tying it to Olive's built trips is the Telegram link, and since
    // #523 that is not an account's history (AC-15).
    const other = testId("user");
    const third = testId("trip");
    await pool.query("INSERT INTO control_plane.users(id, status, display_name) VALUES ($1,'active','Olive again')", [other]);
    await pool.query("INSERT INTO control_plane.trips(id, slug, lifecycle_state, title) VALUES ($1,'new-2028','draft','new')", [third]);
    await pool.query("INSERT INTO control_plane.trip_memberships(id, trip_id, user_id, role, status) VALUES ($1,$2,$3,'owner','active')", [testId("memb"), third, other]);
    assert.equal(await hasEarlierBuiltTrip(pool, third), false, "Oslo is linked to this Telegram but belongs to Olive, not to the new account");
    // The same account starting a third trip IS returning, whatever happens to a Telegram link: the history is the
    // account's, not the link's.
    const fourth = testId("trip");
    await pool.query("INSERT INTO control_plane.trips(id, slug, lifecycle_state, title) VALUES ($1,'again-2028','draft','again')", [fourth]);
    await pool.query("INSERT INTO control_plane.trip_memberships(id, trip_id, user_id, role, status) VALUES ($1,$2,$3,'owner','active')", [testId("memb"), fourth, userId]);
    assert.equal(await hasEarlierBuiltTrip(pool, fourth), true, "Olive's own Rome and Oslo were built");
    const osloLink = await pool.query<{ id: string }>(
      "SELECT id FROM control_plane.telegram_organizer_trip_links WHERE trip_id = $1 AND revoked_at IS NULL", [oslo]);
    await unlinkTelegramLink(pool, userId, osloLink.rows[0]!.id);
    assert.equal(await hasEarlierBuiltTrip(pool, fourth), true, "unlinking changes who may reach a trip, not whether it was built");
  });

  test("an Unlink closes the chat's hold on THAT trip only", async () => {
    const pool = await migratedPool();
    const { userId, rome, oslo } = await oneOrganizerTwoTrips(pool);
    const romeLink = await link(pool, userId, rome);
    await link(pool, userId, oslo);
    await bind(pool, ORGANIZER_CHAT, oslo, "familytrip-oslo");
    await unlinkTelegramLink(pool, userId, romeLink!);
    assert.equal(await openBinding(pool, ORGANIZER_CHAT), oslo, "the DM binding to Oslo is untouched by unlinking Rome");

    const { rows } = await pool.query<{ id: string }>(
      "SELECT id FROM control_plane.telegram_organizer_trip_links WHERE trip_id = $1 AND revoked_at IS NULL", [oslo]);
    await unlinkTelegramLink(pool, userId, rows[0]!.id);
    assert.equal(await openBinding(pool, ORGANIZER_CHAT), null, "unlinking Oslo closes the DM's routing to Oslo");
    const closed = await pool.query<{ closed_reason: string }>(
      "SELECT closed_reason FROM control_plane.telegram_chat_bindings WHERE trip_id = $1", [oslo]);
    assert.deepEqual(closed.rows, [{ closed_reason: "telegram_unlinked" }]);
  });

  test("a forwarded interview link cannot undo an Unlink of the same trip, and a link for another trip is not affected", async () => {
    const pool = await migratedPool();
    const { userId, rome, oslo } = await oneOrganizerTwoTrips(pool);
    const romeLink = await link(pool, userId, rome);
    await unlinkTelegramLink(pool, userId, romeLink!);
    assert.equal(await link(pool, userId, rome), null, "redeeming again writes nothing for the unlinked trip");
    assert.notEqual(await link(pool, userId, oslo), null, "another trip still links by the ordinary route");
    assert.deepEqual((await listOrganizerTrips(pool, ORGANIZER_CHAT, ORGANIZER_CHAT)).map((t) => t.slug), ["oslo-2027"]);
  });

  test("an account-wide row from the previous release becomes one live link per active membership, sign-in history kept; an ended membership gets none", async () => {
    const pool = await migratedPool();
    const { userId, rome, oslo } = await oneOrganizerTwoTrips(pool);
    const ended = testId("trip");
    await pool.query("INSERT INTO control_plane.trips(id, slug, lifecycle_state, title) VALUES ($1,'ended-2020','ready_private','ended')", [ended]);
    await pool.query("INSERT INTO control_plane.trip_memberships(id, trip_id, user_id, role, status) VALUES ($1,$2,$3,'owner','revoked')", [testId("memb"), ended, userId]);
    await pool.query(
      `INSERT INTO control_plane.telegram_organizer_links(id, user_id, telegram_subject_digest, verified_via, first_signed_in_at, last_signed_in_at)
       VALUES ($1,$2,$3,'enrollment_redemption', '2026-10-01T10:00:00Z', '2026-10-02T10:00:00Z')`,
      [testId("tol"), userId, digestTelegramId(ORGANIZER_CHAT)]);
    const perTrip = await readFile(`${migrationsDir}/20261021120000_telegram_organizer_trip_links.sql`, "utf8");
    const start = perTrip.indexOf("INSERT INTO control_plane.telegram_organizer_trip_links");
    await pool.query(perTrip.slice(start, perTrip.indexOf(";", start) + 1));

    const { rows } = await pool.query<{ trip_id: string; first_signed_in_at: Date | null }>(
      "SELECT trip_id, first_signed_in_at FROM control_plane.telegram_organizer_trip_links WHERE user_id = $1 ORDER BY trip_id", [userId]);
    assert.deepEqual(rows.map((r) => r.trip_id).sort(), [rome, oslo].sort());
    assert.ok(rows.every((r) => r.first_signed_in_at?.toISOString() === "2026-10-01T10:00:00.000Z"), "an already-announced link is not announced again");
    assert.deepEqual((await listOrganizerTrips(pool, ORGANIZER_CHAT, ORGANIZER_CHAT)).map((t) => t.slug).sort(), ["oslo-2027", "rome-2027"],
      "the organizer keeps every trip they had until they change one");
  });

  test("ROLLBACK SAFETY: a per-trip Unlink leaves the previous release's reader (account-wide table) blind to the pair", async () => {
    const pool = await migratedPool();
    const { userId, rome, oslo } = await oneOrganizerTwoTrips(pool);
    const legacyId = testId("tol");
    await pool.query(
      "INSERT INTO control_plane.telegram_organizer_links(id, user_id, telegram_subject_digest, verified_via) VALUES ($1,$2,$3,'enrollment_redemption')",
      [legacyId, userId, digestTelegramId(ORGANIZER_CHAT)]);
    const romeLink = await link(pool, userId, rome);
    await link(pool, userId, oslo);
    // A session the account-wide link minted before the upgrade.
    const sessionId = testId("wsess");
    await pool.query(
      "INSERT INTO control_plane.web_sessions(id,user_id,token_digest,csrf_digest,expires_at,telegram_link_id) VALUES ($1,$2,$3,$4,now() + interval '1 hour',$5)",
      [sessionId, userId, `sha256:${randomBytes(32).toString("hex")}`, `sha256:${randomBytes(32).toString("hex")}`, legacyId]);

    // The previous release's trip list, in shape: every membership of every user the digest links.
    const oldReader = () => pool.query(
      `SELECT m.trip_id FROM control_plane.trip_memberships m
        WHERE m.status = 'active' AND m.user_id IN (SELECT user_id FROM control_plane.telegram_organizer_links WHERE telegram_subject_digest = $1)`,
      [digestTelegramId(ORGANIZER_CHAT)]);
    assert.equal((await oldReader()).rowCount, 2, "before the Unlink the old reader sees both trips");

    assert.equal(await unlinkTelegramLink(pool, userId, romeLink!), true);

    assert.equal((await oldReader()).rowCount, 0, "after ANY per-trip Unlink the old reader sees none of the pair's trips — it cannot be left holding Rome");
    const history = await pool.query("SELECT 1 FROM control_plane.telegram_organizer_link_revocations WHERE id = $1", [legacyId]);
    assert.equal(history.rowCount, 1, "the account-wide row was moved, not lost");
    const session = await pool.query<{ revoked_at: Date | null }>("SELECT revoked_at FROM control_plane.web_sessions WHERE id = $1", [sessionId]);
    assert.notEqual(session.rows[0]?.revoked_at, null, "a session the account-wide link opened ends with it");
    // This release is unaffected: Oslo is still linked for it.
    assert.deepEqual((await listOrganizerTrips(pool, ORGANIZER_CHAT, ORGANIZER_CHAT)).map((t) => t.slug), ["oslo-2027"]);
  });

  test("a membership that ends takes the trip's Telegram link with it for good, and the link does not come back with the membership", async () => {
    const pool = await migratedPool();
    const { userId, rome } = await oneOrganizerTwoTrips(pool);
    const linkId = await link(pool, userId, rome);
    await pool.query("UPDATE control_plane.trip_memberships SET status = 'revoked' WHERE trip_id = $1 AND user_id = $2", [rome, userId]);
    const ended = await pool.query<{ revoked_reason: string | null }>("SELECT revoked_reason FROM control_plane.telegram_organizer_trip_links WHERE id = $1", [linkId]);
    assert.equal(ended.rows[0]?.revoked_reason, "membership_ended");
    await pool.query("UPDATE control_plane.trip_memberships SET status = 'active' WHERE trip_id = $1 AND user_id = $2", [rome, userId]);
    assert.deepEqual(await listOrganizerTrips(pool, ORGANIZER_CHAT, ORGANIZER_CHAT), [], "re-adding the person does not revive a link made when they ran the trip");
  });
});

/**
 * Boundary review R1: a forwardee whose Telegram account was unlinked used to keep
 * the bot's organizer powers, because the person link written at provisioning
 * ('organizer', from whoever ran the interview) was never touched.
 */
describe("an unlink takes the bot's organizer powers too (DB)", { skip: SKIP }, () => {
  async function trip(pool: pg.Pool) {
    await pool.query("TRUNCATE control_plane.users, control_plane.trips CASCADE");
    const userId = testId("user"), tripId = testId("trip");
    await pool.query("INSERT INTO control_plane.users(id, status, display_name) VALUES ($1,'active','Olive')", [userId]);
    await pool.query("INSERT INTO control_plane.trips(id, slug, lifecycle_state, title) VALUES ($1,'rome-r1','ready_private','Rome')", [tripId]);
    await pool.query("INSERT INTO control_plane.trip_memberships(id, trip_id, user_id, role, status) VALUES ($1,$2,$3,'owner','active')", [testId("memb"), tripId, userId]);
    return { userId, tripId };
  }
  const personLink = (pool: pg.Pool, tripId: string, telegramId: string) => pool.query(
    `INSERT INTO control_plane.trip_person_links(id, trip_id, telegram_user_id, participant_username, display_name, role, verified_via)
     VALUES ($1,$2,$3,'ron','Ron','organizer','interview_chat')
     ON CONFLICT (trip_id, telegram_user_id) DO UPDATE SET role = 'organizer'`, [testId("tpl"), tripId, telegramId]);
  async function liveLink(pool: pg.Pool, userId: string, tripId: string, chat: string) {
    const client = await pool.connect();
    try { await linkTelegramOrganizerInTx(client, chat, userId, tripId); } finally { client.release(); }
    return (await pool.query<{ id: string }>(
      "SELECT id FROM control_plane.telegram_organizer_trip_links WHERE trip_id = $1 AND telegram_subject_digest = $2 AND revoked_at IS NULL",
      [tripId, digestTelegramId(chat)])).rows[0]!.id;
  }
  const roleOf = async (pool: pg.Pool, tripId: string, chat: string) =>
    (await pool.query<{ role: string }>("SELECT role FROM control_plane.trip_person_links WHERE trip_id = $1 AND telegram_user_id = $2", [tripId, chat])).rows[0]?.role;

  test("Unlink demotes the person link: isTripOrganizer is false afterwards, the name stays, and a re-provision cannot bring the role back", async () => {
    const pool = await migratedPool();
    const { userId, tripId } = await trip(pool);
    const { resolveTripPerson } = await import("../src/chat-router.js");
    await personLink(pool, tripId, OTHER_CHAT);
    const linkId = await liveLink(pool, userId, tripId, OTHER_CHAT);
    assert.equal(await isTripOrganizer(pool, tripId, OTHER_CHAT), true, "the forwardee runs the trip before the Unlink");

    assert.equal(await unlinkTelegramLink(pool, userId, linkId), true);
    assert.equal(await isTripOrganizer(pool, tripId, OTHER_CHAT), false);
    assert.equal(await roleOf(pool, tripId, OTHER_CHAT), "participant", "the stored fact is demoted, not only read differently");
    assert.equal((await resolveTripPerson(pool, tripId, OTHER_CHAT))?.displayName, "Ron", "the assistant still knows who they are");

    // The provisioner's upsert puts 'organizer' back on a re-provision; the read still says no.
    await personLink(pool, tripId, OTHER_CHAT);
    assert.equal(await roleOf(pool, tripId, OTHER_CHAT), "organizer");
    assert.equal(await isTripOrganizer(pool, tripId, OTHER_CHAT), false, "a revoked link overrides the person link whatever order things happened in");
    assert.equal((await resolveTripPerson(pool, tripId, OTHER_CHAT))?.role, "participant");

    // A relink from the dashboard (a live link; the interview route would be refused) lifts the override.
    await pool.query(
      `INSERT INTO control_plane.telegram_organizer_trip_links(id, user_id, trip_id, telegram_subject_digest, verified_via)
       VALUES ($1,$2,$3,$4,'dashboard_link_token')`, [testId("otl"), userId, tripId, digestTelegramId(OTHER_CHAT)]);
    assert.equal(await isTripOrganizer(pool, tripId, OTHER_CHAT), true);
  });

  test("an organizer with NO link history is unaffected, and an unlink on another trip does not touch this one", async () => {
    const pool = await migratedPool();
    const { userId, tripId } = await trip(pool);
    await personLink(pool, tripId, ORGANIZER_CHAT);
    assert.equal(await isTripOrganizer(pool, tripId, ORGANIZER_CHAT), true, "a person link alone still counts (the pre-existing, unlinked case)");
    const other = testId("trip");
    await pool.query("INSERT INTO control_plane.trips(id, slug, lifecycle_state, title) VALUES ($1,'oslo-r1','ready_private','Oslo')", [other]);
    await pool.query("INSERT INTO control_plane.trip_memberships(id, trip_id, user_id, role, status) VALUES ($1,$2,$3,'owner','active')", [testId("memb"), other, userId]);
    const otherLink = await liveLink(pool, userId, other, ORGANIZER_CHAT);
    await unlinkTelegramLink(pool, userId, otherLink);
    assert.equal(await isTripOrganizer(pool, tripId, ORGANIZER_CHAT), true);
  });

  test("member removal / a membership that ends demotes the person link through the trigger", async () => {
    const pool = await migratedPool();
    const { userId, tripId } = await trip(pool);
    await personLink(pool, tripId, OTHER_CHAT);
    await liveLink(pool, userId, tripId, OTHER_CHAT);
    await pool.query("UPDATE control_plane.trip_memberships SET status = 'revoked' WHERE trip_id = $1 AND user_id = $2", [tripId, userId]);
    assert.equal(await roleOf(pool, tripId, OTHER_CHAT), "participant");
    assert.equal(await isTripOrganizer(pool, tripId, OTHER_CHAT), false);
  });
});

/**
 * Review S2: a relink must give back what an Unlink took. The co-organizer is the
 * case that matters - the owner path of `isTripOrganizer` does not cover them, so
 * the demoted person link is their ONLY organizer fact in the bot.
 */
describe("a relink restores the bot's organizer fact an unlink demoted (DB)", { skip: SKIP }, () => {
  async function coOrganizerTrip(pool: pg.Pool) {
    await pool.query("TRUNCATE control_plane.users, control_plane.trips CASCADE");
    const owner = testId("user"), co = testId("user"), tripId = testId("trip");
    for (const [u, n] of [[owner, "Owner"], [co, "Co-organizer"]] as const) await pool.query("INSERT INTO control_plane.users(id, status, display_name) VALUES ($1,'active',$2)", [u, n]);
    await pool.query("INSERT INTO control_plane.trips(id, slug, lifecycle_state, title) VALUES ($1,'rome-s2','ready_private','Rome')", [tripId]);
    await pool.query("INSERT INTO control_plane.trip_memberships(id, trip_id, user_id, role, status, dashboard_access) VALUES ($1,$2,$3,'owner','active',true)", [testId("memb"), tripId, owner]);
    await pool.query("INSERT INTO control_plane.trip_memberships(id, trip_id, user_id, role, status, dashboard_access) VALUES ($1,$2,$3,'organizer','active',true)", [testId("memb"), tripId, co]);
    return { owner, co, tripId };
  }
  const person = (pool: pg.Pool, tripId: string, chat: string, role = "organizer") => pool.query(
    `INSERT INTO control_plane.trip_person_links(id, trip_id, telegram_user_id, participant_username, display_name, role, verified_via)
     VALUES ($1,$2,$3,'dana-' || $3,'Dana',$4,'interview_chat')`, [testId("tpl"), tripId, chat, role]);
  // A traveller has ONE Telegram account per trip (migration 20261206120000, x-telegram-identity-link): each fixture account is its own traveller.
  const link = async (pool: pg.Pool, userId: string, tripId: string, chat: string) => {
    const client = await pool.connect();
    try { await linkTelegramOrganizerInTx(client, chat, userId, tripId); } finally { client.release(); }
    return (await pool.query<{ id: string }>(
      "SELECT id FROM control_plane.telegram_organizer_trip_links WHERE user_id = $1 AND trip_id = $2 AND telegram_subject_digest = $3 AND revoked_at IS NULL",
      [userId, tripId, digestTelegramId(chat)])).rows[0]!.id;
  };
  const roleOf = async (pool: pg.Pool, tripId: string, chat: string) =>
    (await pool.query<{ role: string }>("SELECT role FROM control_plane.trip_person_links WHERE trip_id = $1 AND telegram_user_id = $2", [tripId, chat])).rows[0]?.role;

  test("a co-organizer who is unlinked and relinked regains isTripOrganizer and linkRole=organizer", async () => {
    const pool = await migratedPool();
    const { co, tripId } = await coOrganizerTrip(pool);
    const { resolveTripPerson } = await import("../src/chat-router.js");
    const { issueTelegramLinkToken, redeemTelegramLinkToken } = await import("../src/telegram-link-token.js");
    await person(pool, tripId, OTHER_CHAT);
    const linkId = await link(pool, co, tripId, OTHER_CHAT);
    assert.equal(await isTripOrganizer(pool, tripId, OTHER_CHAT), true);

    await unlinkTelegramLink(pool, co, linkId);
    assert.equal(await isTripOrganizer(pool, tripId, OTHER_CHAT), false);
    assert.equal((await resolveTripPerson(pool, tripId, OTHER_CHAT))?.role, "participant");

    const issued = await issueTelegramLinkToken(pool, { userId: co, tripId });
    assert.ok(issued.ok);
    const redeemed = await redeemTelegramLinkToken(pool, issued.ok ? issued.token : "", OTHER_CHAT);
    assert.equal(redeemed.ok, true);
    assert.equal(await roleOf(pool, tripId, OTHER_CHAT), "organizer", "the stored fact is restored");
    assert.equal(await isTripOrganizer(pool, tripId, OTHER_CHAT), true);
    assert.equal((await resolveTripPerson(pool, tripId, OTHER_CHAT))?.role, "organizer", "linkRole is organizer again");
  });

  test("MF2 (reviewer's P/Q): a person who was a participant all along stays one after redeeming a co-organizer's link, even with an old Unlinked link of their own", async () => {
    const pool = await migratedPool();
    const { owner, co, tripId } = await coOrganizerTrip(pool);
    const { issueTelegramLinkToken, redeemTelegramLinkToken } = await import("../src/telegram-link-token.js");
    const P = OTHER_CHAT, Q = "551100331";
    await person(pool, tripId, P);                                   // P: the organizer-side person (co-organizer's Telegram)
    await person(pool, tripId, Q, "participant");                    // Q: a participant throughout
    // Q's Telegram account once had a link to the trip (as the OWNER's), and it was Unlinked.
    const old = await link(pool, owner, tripId, Q);
    await unlinkTelegramLink(pool, owner, old);
    assert.equal((await pool.query("SELECT demoted_from_role FROM control_plane.trip_person_links WHERE trip_id = $1 AND telegram_user_id = $2", [tripId, Q])).rows[0].demoted_from_role, null,
      "Q was never an organizer, so nothing was demoted and nothing is recorded");
    const issued = await issueTelegramLinkToken(pool, { userId: co, tripId });
    assert.equal((await redeemTelegramLinkToken(pool, issued.ok ? issued.token : "", Q)).ok, true);
    assert.equal(await roleOf(pool, tripId, Q), "participant", "Q is NOT promoted");
    assert.equal(await isTripOrganizer(pool, tripId, Q), false);
    void P;
  });

  test("MF2: the demotion is recorded by the Unlink and by the membership trigger, restored by the relink, and the marker is cleared", async () => {
    const pool = await migratedPool();
    const { owner, co, tripId } = await coOrganizerTrip(pool);
    const { issueTelegramLinkToken, redeemTelegramLinkToken } = await import("../src/telegram-link-token.js");
    const marker = async (chat: string) => (await pool.query("SELECT demoted_from_role AS m FROM control_plane.trip_person_links WHERE trip_id = $1 AND telegram_user_id = $2", [tripId, chat])).rows[0]?.m ?? null;
    // Owner, by an Unlink.
    await person(pool, tripId, ORGANIZER_CHAT);
    await unlinkTelegramLink(pool, owner, await link(pool, owner, tripId, ORGANIZER_CHAT));
    assert.equal(await marker(ORGANIZER_CHAT), "organizer");
    let issued = await issueTelegramLinkToken(pool, { userId: owner, tripId });
    assert.equal((await redeemTelegramLinkToken(pool, issued.ok ? issued.token : "", ORGANIZER_CHAT)).ok, true);
    assert.equal(await roleOf(pool, tripId, ORGANIZER_CHAT), "organizer", "the owner's own relink restores");
    assert.equal(await marker(ORGANIZER_CHAT), null, "and the marker is cleared");
    // Co-organizer, by the membership-end trigger (S2b): removed, re-added, relinked.
    await person(pool, tripId, OTHER_CHAT);
    await link(pool, co, tripId, OTHER_CHAT);
    await pool.query("UPDATE control_plane.trip_memberships SET status = 'revoked' WHERE trip_id = $1 AND user_id = $2", [tripId, co]);
    assert.equal(await roleOf(pool, tripId, OTHER_CHAT), "participant");
    assert.equal(await marker(OTHER_CHAT), "organizer", "the trigger records it too");
    await pool.query("UPDATE control_plane.trip_memberships SET status = 'active' WHERE trip_id = $1 AND user_id = $2", [tripId, co]);
    assert.equal(await roleOf(pool, tripId, OTHER_CHAT), "participant", "being added back does not revive the role");
    issued = await issueTelegramLinkToken(pool, { userId: co, tripId });
    assert.equal((await redeemTelegramLinkToken(pool, issued.ok ? issued.token : "", OTHER_CHAT)).ok, true);
    assert.equal(await roleOf(pool, tripId, OTHER_CHAT), "organizer");
    assert.equal(await marker(OTHER_CHAT), null, "the marker is cleared on this path too");
    assert.equal(await isTripOrganizer(pool, tripId, OTHER_CHAT), true);
  });

  test("a relink promotes only a row an unlink demoted: a person who was a participant all along stays one", async () => {
    const pool = await migratedPool();
    const { co, tripId } = await coOrganizerTrip(pool);
    const { issueTelegramLinkToken, redeemTelegramLinkToken } = await import("../src/telegram-link-token.js");
    await person(pool, tripId, OTHER_CHAT, "participant");        // never an organizer, never unlinked
    const issued = await issueTelegramLinkToken(pool, { userId: co, tripId });
    assert.equal((await redeemTelegramLinkToken(pool, issued.ok ? issued.token : "", OTHER_CHAT)).ok, true);
    assert.equal(await roleOf(pool, tripId, OTHER_CHAT), "participant");
  });

  test("a relink whose issuer no longer runs the trip restores nothing", async () => {
    const pool = await migratedPool();
    const { co, tripId } = await coOrganizerTrip(pool);
    const { issueTelegramLinkToken, redeemTelegramLinkToken } = await import("../src/telegram-link-token.js");
    await person(pool, tripId, OTHER_CHAT);
    await unlinkTelegramLink(pool, co, await link(pool, co, tripId, OTHER_CHAT));
    const issued = await issueTelegramLinkToken(pool, { userId: co, tripId });
    await pool.query("UPDATE control_plane.trip_memberships SET status = 'revoked' WHERE trip_id = $1 AND user_id = $2", [tripId, co]);
    assert.equal((await redeemTelegramLinkToken(pool, issued.ok ? issued.token : "", OTHER_CHAT)).ok, false);
    assert.equal(await roleOf(pool, tripId, OTHER_CHAT), "participant");
  });

  test("an Unlink does not demote while another user's live link of the same Telegram account still stands on the trip (the trigger's guard)", async () => {
    const pool = await migratedPool();
    const { owner, co, tripId } = await coOrganizerTrip(pool);
    await person(pool, tripId, OTHER_CHAT);
    const coLink = await link(pool, co, tripId, OTHER_CHAT);
    await link(pool, owner, tripId, OTHER_CHAT);                   // the same Telegram account is also linked as the owner
    await unlinkTelegramLink(pool, co, coLink);
    assert.equal(await roleOf(pool, tripId, OTHER_CHAT), "organizer");
    assert.equal(await isTripOrganizer(pool, tripId, OTHER_CHAT), true);
  });
});
