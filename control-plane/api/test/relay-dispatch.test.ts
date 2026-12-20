import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, test } from "node:test";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { applyMigrations } from "../src/migrations.js";
import { issueEnrollment } from "../src/enrollment.js";
import {
  startFromDeepLink,
  answerCallbackData,
  CONFIRM_CALLBACK_DATA,
  setCompanionExpectsReply,
} from "../src/chat-router.js";
import { dispatchUpdate, DEFAULT_STRINGS, OutageNoticeLimiter } from "../src/relay/dispatch.js";
import { uiString } from "../src/intake-copy.js";
import { GroupContext } from "../src/relay/group-context.js";
import { PendingAttachments } from "../src/relay/pending-attachments.js";
import { addressedMark, conversationMark, reactionAnswerMark, senderNotLinkedLine, SILENCE_SENTINEL, windowAnswerMark } from "../src/relay/stay-silent.js";
import { confirmIntakeForChat, getSessionForChat, submitAnswerForChat } from "../src/interview.js";
import { issueGroupBindingToken } from "../src/group-binding.js";
import { groupAddLinkLine, groupAddUrl, organizerIntroText } from "../src/companion-intro.js";
import type { TelegramUpdate } from "../src/relay/normalize.js";
import { testDatabaseUrl, testPool } from "./support/test-database.js";
import { agentTextIsInLanguage } from "../src/relay/internal-leak.js";
import { digestTelegramId } from "../src/identity.js";
import { CODEX_ISOLATION_FEATURES, runnerForBinding, type StructuredModelRunner } from "../src/model-runner.js";
import { withFakeBinDir, withPlantedEnv, writeFakeBin } from "./support/child-env-harness.js";
import { switchableRunner } from "../src/model-task-settings.js";

const databaseUrl = testDatabaseUrl();
const SKIP = !databaseUrl;
const migrationsDir = fileURLToPath(new URL("../../db/migrations/", import.meta.url));

/**
 * `/model ... codex:` runs the real isolation probe (`codex features list`, #192)
 * through $CODEX_BIN before it saves anything. A test that relies on whatever
 * codex the host has passes on a laptop and fails on a CI runner, so these two
 * helpers give the probe a codex the test controls, in both directions.
 */
async function withProbedCodex<T>(kind: "verified" | "missing" | "broken", fn: () => Promise<T>): Promise<T> {
  return withFakeBinDir("kinerary-dispatch-codex-", async (dir) => {
    let bin = join(dir, "no-such-codex");
    if (kind === "verified") {
      // Knows every feature the isolation list disables: what a matching codex prints.
      bin = await writeFakeBin(dir, "codex", [
        `const features = ${JSON.stringify(CODEX_ISOLATION_FEATURES)};`,
        "if (process.argv[2] === 'features' && process.argv[3] === 'list') {",
        "  process.stdout.write(features.map((f) => f + '  stable  false').join('\\n') + '\\n');",
        "} else process.exit(2);",
      ]);
    } else if (kind === "broken") {
      bin = await writeFakeBin(dir, "codex", ["process.stderr.write('boom'); process.exit(1);"]);
    }
    return withPlantedEnv({ CODEX_BIN: bin }, fn);
  });
}

function testId(prefix: string): string {
  return `${prefix}_${randomBytes(16).toString("hex")}`;
}

interface Fixture {
  pool: pg.Pool;
  tripId: string;
  userId: string;
}

async function withFixture(fn: (fix: Fixture) => Promise<void>): Promise<void> {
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
    const userId = testId("user");
    const tripId = testId("trip");
    await pool.query(
      "INSERT INTO control_plane.users(id, status, display_name) VALUES ($1, 'active', 'Owner')",
      [userId],
    );
    await pool.query("INSERT INTO control_plane.trips(id, slug, lifecycle_state) VALUES ($1, $2, 'draft')", [
      tripId,
      tripId.replace(/_/g, "-"),
    ]);
    await pool.query(
      "INSERT INTO control_plane.trip_memberships(id, trip_id, user_id, role, status) VALUES ($1, $2, $3, 'owner', 'active')",
      [testId("memb"), tripId, userId],
    );
    await fn({ pool, tripId, userId });
  } finally {
    await pool.end();
  }
}

function msg(chatId: string, text: string, chatType = "private"): TelegramUpdate {
  return {
    update_id: 1,
    message: {
      message_id: 7,
      from: { id: 777, first_name: "Dror" },
      chat: { id: chatId, type: chatType },
      text,
    },
  };
}

function tap(chatId: string | null, data: string, fromId = 777): TelegramUpdate {
  return {
    update_id: 2,
    callback_query: {
      id: "cbq_1",
      data,
      from: { id: fromId },
      ...(chatId === null ? {} : { message: { message_id: 7, chat: { id: chatId, type: "private" } } }),
    },
  };
}

async function bindCompanion(fix: Fixture, chatId: string, profile: string | null): Promise<void> {
  await fix.pool.query(
    "INSERT INTO control_plane.telegram_chat_bindings(id, chat_id, trip_id, hermes_profile) VALUES ('tcb_' || md5(random()::text), $1, $2, $3)",
    [chatId, fix.tripId, profile],
  );
}

/** Telegram user `telegramUserId` is this trip's organizer (what isTripOrganizer reads); msg() sends from 777. */
async function makeOrganizer(fix: Fixture, telegramUserId = "777"): Promise<void> {
  await fix.pool.query(
    `INSERT INTO control_plane.trip_person_links
       (id, trip_id, telegram_user_id, participant_username, display_name, role, verified_via)
     VALUES ('tpl_' || md5(random()::text), $1, $2, 'organizer1', 'Dror', 'organizer', 'interview_chat')`,
    [fix.tripId, telegramUserId],
  );
}

describe("dispatchUpdate — the branch table", () => {
  test("a valid deep link starts the interview and replies with the first question", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      const issued = await issueEnrollment(fix.pool, fix.userId, fix.tripId, { enrollmentTtlSeconds: 3600 });
      assert.ok(issued.ok);

      const decision = await dispatchUpdate(fix.pool, msg("700000111", `/start ${issued.token}`));
      assert.equal(decision.kind, "reply");
      if (decision.kind !== "reply") return;
      assert.equal(decision.reply.chatId, "700000111");
      // The question comes back on the first tap — no "hold on while I set up".
      assert.ok(decision.reply.text.length > 0);
      assert.ok(decision.reply.replyMarkup, "the first intake question is a choice, so it carries buttons");
    });
  });

  test("a /start is never forwarded to the gateway", { skip: SKIP }, async () => {
    // The entire reason the connector owns the socket: Hermes's gateway
    // discards every /start before an agent sees it.
    await withFixture(async (fix) => {
      await bindCompanion(fix, "700000222", "companion");
      const decision = await dispatchUpdate(fix.pool, msg("700000222", "/start something"));
      assert.notEqual(decision.kind, "to_gateway");
    });
  });

  test("a bound chat's ordinary message goes to the gateway with its profile", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      await bindCompanion(fix, "700000333", "companion-japan");
      const decision = await dispatchUpdate(fix.pool, msg("700000333", "what time is our flight?"));
      assert.equal(decision.kind, "to_gateway");
      if (decision.kind !== "to_gateway") return;
      assert.equal(decision.event.source.profile, "companion-japan");
      assert.equal(decision.event.text, `${senderNotLinkedLine()}\nwhat time is our flight?`);
    });
  });

  test("Hermes's own commands never reach the gateway", { skip: SKIP }, async () => {
    // The hole this closes: /help, /model, /sethome are Hermes's, not
    // the trip's, and under the relay they arrive as ordinary text. Forwarded,
    // they handed a family group the controls of the runtime their assistant
    // runs on — on 2026-09-12 a group's first contact answered "type /help to
    // see the available commands" and the leak guard started catching
    // `sethome` on its way into the room.
    await withFixture(async (fix) => {
      await bindCompanion(fix, "700000555", "companion-japan");
      await fix.pool.query(
        `UPDATE control_plane.trips SET companion_intro = $2::jsonb WHERE id = $1`,
        [fix.tripId, JSON.stringify({
          assistant_name: "Rio", private_url: "https://japan-2026.example", language: "en",
        })],
      );
      // `/new` and `/reset` are NOT in this list since 2026-11-28: on a bound chat the relay forwards them, bare, so the
      // companion can start fresh (relay-start-fresh.test.ts). Every other command of Hermes's stays here.
      for (const command of ["/help", "/model gpt-5", "/sethome", "/clear", "/restart"]) {
        const decision = await dispatchUpdate(fix.pool, msg("700000555", command));
        assert.equal(decision.kind, "reply", `${command} must not reach a gateway`);
        if (decision.kind !== "reply") return;
        assert.match(decision.reply.text, /Rio/);
        // The answer is the opposite of a command list: there is nothing here
        // to operate, and saying so is the point.
        assert.match(decision.reply.text, /just talk to me/i);
        // ...except the one command that does exist for starting over, which the help names.
        assert.match(decision.reply.text, /\/new — start a fresh conversation/);
      }
    });
  });

  test("the super admin switches a task's model from their own DM, and it is recorded", { skip: SKIP }, async () => {
    await withProbedCodex("verified", () => withFixture(async (fix) => {
      await bindCompanion(fix, "700000560", "companion-japan");
      const superAdmin = digestTelegramId("777");
      const pinned: StructuredModelRunner = {
        describe: () => ({ provider: "claude", model: "claude-sonnet-5" }),
        run: async () => ({ ok: false, error: "NOT_CONFIGURED", attempts: 0, ms: 0 }) as never,
      };
      const runner = switchableRunner(pinned, (task, b) => runnerForBinding(b.runner, b.model, 90_000, task, {}));
      const options = { superAdminSubjectDigest: superAdmin, modelRunner: runner };

      const listing = await dispatchUpdate(fix.pool, msg("700000560", "/models"), DEFAULT_STRINGS, () => {}, {}, options);
      assert.equal(listing.kind, "reply");
      if (listing.kind !== "reply") return;
      assert.match(listing.reply.text, /extract_intake: claude:claude-sonnet-5 — environment/);

      const set = await dispatchUpdate(
        fix.pool, msg("700000560", "/model extract_intake codex:gpt-5.6-luna"), DEFAULT_STRINGS, () => {}, {}, options,
      );
      assert.equal(set.kind === "reply" && /extract_intake → codex:gpt-5.6-luna \(override\)/.test(set.reply.text), true);
      assert.deepEqual(runner.describe?.("extract_intake"), { provider: "codex", model: "gpt-5.6-luna" }, "applied at once");
      assert.deepEqual(runner.describe?.("interpret"), { provider: "claude", model: "claude-sonnet-5" });

      // Refused bindings change nothing and record nothing.
      for (const refused of ["/model extract_intake openrouter:openrouter/auto", "/model extract_intake openrouter:vendor/model", "/model plan_review codex:x"]) {
        const reply = await dispatchUpdate(fix.pool, msg("700000560", refused), DEFAULT_STRINGS, () => {}, {}, options);
        assert.equal(reply.kind, "reply", refused);
      }
      const cleared = await dispatchUpdate(
        fix.pool, msg("700000560", "/model extract_intake default"), DEFAULT_STRINGS, () => {}, {}, options,
      );
      assert.equal(cleared.kind === "reply" && /\(environment\)/.test(cleared.reply.text), true);

      const settings = await fix.pool.query("SELECT task FROM control_plane.model_task_settings");
      assert.equal(settings.rowCount, 0, "cleared");
      const history = await fix.pool.query<{ task: string; runner: string | null; model: string | null; changed_by: string }>(
        "SELECT task, runner, model, changed_by FROM control_plane.model_task_setting_history ORDER BY changed_at, id",
      );
      assert.deepEqual(history.rows.map((r) => [r.task, r.runner, r.model]).sort((a, b) => String(a[1]).localeCompare(String(b[1]))), [
        ["extract_intake", "codex", "gpt-5.6-luna"],
        ["extract_intake", null, null],
      ]);
      assert.ok(history.rows.every((r) => r.changed_by === superAdmin));
      await assert.rejects(
        fix.pool.query("DELETE FROM control_plane.model_task_setting_history"),
        /append-only/,
      );
    }));
  });

  for (const [kind, why] of [["missing", "no codex to run"], ["broken", "a codex whose probe exits non-zero"]] as const) {
    test(`a codex that cannot be verified is refused, not trusted: ${why} (#192)`, { skip: SKIP }, async () => {
      await withProbedCodex(kind, () => withFixture(async (fix) => {
        await bindCompanion(fix, "700000562", "companion-japan");
        const pinned: StructuredModelRunner = {
          describe: () => ({ provider: "claude", model: "claude-sonnet-5" }),
          run: async () => ({ ok: false, error: "NOT_CONFIGURED", attempts: 0, ms: 0 }) as never,
        };
        const runner = switchableRunner(pinned, (task, b) => runnerForBinding(b.runner, b.model, 90_000, task, {}));
        const options = { superAdminSubjectDigest: digestTelegramId("777"), modelRunner: runner };

        const set = await dispatchUpdate(
          fix.pool, msg("700000562", "/model extract_intake codex:gpt-5.6-luna"), DEFAULT_STRINGS, () => {}, {}, options,
        );
        assert.equal(set.kind, "reply");
        if (set.kind !== "reply") return;
        assert.match(set.reply.text, /codex:gpt-5\.6-luna cannot serve calls on this relay \(.*\)\. Nothing changed\./);
        assert.deepEqual(runner.describe?.("extract_intake"), { provider: "claude", model: "claude-sonnet-5" }, "still the environment's binding");
        const written = await fix.pool.query("SELECT 1 FROM control_plane.model_task_settings");
        assert.equal(written.rowCount, 0, "nothing saved");
        const history = await fix.pool.query("SELECT 1 FROM control_plane.model_task_setting_history");
        assert.equal(history.rowCount, 0, "nothing recorded");
      }));
    });
  }

  test("/model is nobody else's, and nowhere else: it answers like any unknown command", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      await bindCompanion(fix, "700000561", "companion-japan");
      await bindCompanion(fix, "-1002000561", "companion-japan");
      await fix.pool.query(
        `UPDATE control_plane.trips SET companion_intro = $2::jsonb WHERE id = $1`,
        [fix.tripId, JSON.stringify({ assistant_name: "Rio", language: "en" })],
      );
      const runner = switchableRunner(
        { describe: () => ({ provider: "claude", model: "claude-sonnet-5" }), run: async () => ({}) as never },
        () => undefined,
      );
      const notTheAdmin = { superAdminSubjectDigest: digestTelegramId("999"), modelRunner: runner };
      const theAdmin = { superAdminSubjectDigest: digestTelegramId("777"), modelRunner: runner };

      const cases: [TelegramUpdate, typeof theAdmin | Record<string, never>][] = [
        [msg("700000561", "/model extract_intake codex:gpt-5.6-luna"), notTheAdmin],
        [msg("700000561", "/models"), {}],
        [msg("-1002000561", "/model extract_intake codex:gpt-5.6-luna", "supergroup"), theAdmin],
      ];
      for (const [update, options] of cases) {
        const decision = await dispatchUpdate(fix.pool, update, DEFAULT_STRINGS, () => {}, {}, options);
        assert.equal(decision.kind, "reply");
        if (decision.kind !== "reply") return;
        assert.match(decision.reply.text, /Rio/, "the companion's answer to an unknown command");
        assert.doesNotMatch(decision.reply.text, /extract_intake|override|environment/);
      }
      const written = await fix.pool.query("SELECT 1 FROM control_plane.model_task_setting_history");
      assert.equal(written.rowCount, 0);
    });
  });

  test("an unknown command says so; /help simply helps", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      await bindCompanion(fix, "700000556", "companion-japan");
      await fix.pool.query(
        `UPDATE control_plane.trips SET companion_intro = $2::jsonb WHERE id = $1`,
        [fix.tripId, JSON.stringify({ assistant_name: "Rio", language: "en" })],
      );
      const unknown = await dispatchUpdate(fix.pool, msg("700000556", "/sethome"));
      assert.equal(unknown.kind === "reply" && /\/sethome isn't one of my commands/.test(unknown.reply.text), true);
      const help = await dispatchUpdate(fix.pool, msg("700000556", "/help"));
      assert.equal(help.kind === "reply" && /isn't one of my commands/.test(help.reply.text), false,
        "asking for help is not an error");
    });
  });

  test("the group is told in its own language, and only the organizer is told about /group", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      await bindCompanion(fix, "-1002000999", "companion-japan");
      await fix.pool.query(
        `UPDATE control_plane.trips SET companion_intro = $2::jsonb WHERE id = $1`,
        [fix.tripId, JSON.stringify({ assistant_name: "יפו", language: "he" })],
      );
      const inGroup = await dispatchUpdate(fix.pool, msg("-1002000999", "/help", "supergroup"));
      assert.equal(inGroup.kind, "reply");
      if (inGroup.kind !== "reply") return;
      assert.match(inGroup.reply.text, /יפו/);
      // /group binds a group to a trip and is issued from the organizer's own
      // chat. Naming it inside the group would be an invitation to nothing.
      assert.doesNotMatch(inGroup.reply.text, /\/group/);

      await bindCompanion(fix, "700000557", "companion-japan");
      const inDm = await dispatchUpdate(fix.pool, msg("700000557", "/help"));
      assert.equal(inDm.kind === "reply" && /\/group/.test(inDm.reply.text), true);
    });
  });

  test("a known sender reaches the assistant by their name on the trip", { skip: SKIP }, async () => {
    // Telegram's display name is set by the sender, so it is not identity —
    // and in a family group it was the only thing the assistant had. The trip
    // person link is the control plane's own record, written at provisioning
    // from the interview chat.
    await withFixture(async (fix) => {
      await bindCompanion(fix, "-1002000111", "companion-japan");
      // A group message only reaches the assistant when it addresses it by
      // name — the relevance gate the shared bot depends on.
      await fix.pool.query(
        "UPDATE control_plane.trips SET assistant_names = $2 WHERE id = $1",
        [fix.tripId, ["Rio"]],
      );
      await fix.pool.query(
        `INSERT INTO control_plane.trip_person_links
           (id, trip_id, telegram_user_id, participant_username, display_name, role, verified_via)
         VALUES ('tpl_' || md5(random()::text), $1, '777', 'ronmargolin', $2, 'organizer', 'interview_chat')`,
        [fix.tripId, "רון מרגולין"],
      );

      const update = msg("-1002000111", "Rio, what time do we leave?", "supergroup");
      const decision = await dispatchUpdate(fix.pool, update);
      assert.equal(decision.kind, "to_gateway");
      if (decision.kind !== "to_gateway") return;
      // msg() sends from Telegram user 777 calling themselves "Dror".
      assert.equal(decision.event.source.user_name, "רון מרגולין");
      assert.equal(decision.event.source.user_id, "777");
    });
  });

  test("a sender the trip does not know keeps their Telegram name", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      await bindCompanion(fix, "-1002000222", "companion-japan");
      await fix.pool.query(
        "UPDATE control_plane.trips SET assistant_names = $2 WHERE id = $1",
        [fix.tripId, ["Rio"]],
      );
      const decision = await dispatchUpdate(
        fix.pool, msg("-1002000222", "Rio, where are we staying?", "supergroup"),
      );
      assert.equal(decision.kind, "to_gateway");
      if (decision.kind !== "to_gateway") return;
      assert.equal(decision.event.source.user_name, "Dror");
    });
  });

  test("/name renames the assistant (organizer) — and the router hears the new name", { skip: SKIP }, async () => {
    // 2026-09-13: a family renamed their assistant in the group, it agreed, and
    // every message that used the new name was dropped as NOT_ADDRESSED — the
    // router only listens for `trips.assistant_names`, and nothing could change
    // them after provisioning.
    await withFixture(async (fix) => {
      const group = "-1002000444";
      await bindCompanion(fix, group, "companion-japan");
      await makeOrganizer(fix); // msg() sends from 777; /name <new> is for the trip's owner and organizers (2026-12-01)
      await fix.pool.query(
        "UPDATE control_plane.trips SET assistant_names = $2, companion_intro = $3::jsonb WHERE id = $1",
        [fix.tripId, ["מרגולין"], JSON.stringify({ assistant_name: "מרגולין", language: "he" })],
      );

      const renamed = await dispatchUpdate(fix.pool, msg(group, "/name סולו / Solo", "supergroup"));
      assert.equal(renamed.kind, "reply");
      assert.equal(renamed.kind === "reply" && /סולו/.test(renamed.reply.text), true);

      const { rows } = await fix.pool.query(
        "SELECT assistant_names, companion_intro->>'assistant_name' AS intro FROM control_plane.trips WHERE id = $1",
        [fix.tripId],
      );
      assert.deepEqual(rows[0].assistant_names, ["סולו", "Solo"]);
      assert.equal(rows[0].intro, "סולו", "the next group welcome uses the new name too");

      const byNewName = await dispatchUpdate(fix.pool, msg(group, "סולו, מה התוכנית מחר?", "supergroup"));
      assert.equal(byNewName.kind, "to_gateway", "the new name now reaches the companion");
      // From ANOTHER member: the sender of the line above is now in conversation
      // with the assistant (2026-10-16) and would be heard whatever they said.
      const byOldName = await dispatchUpdate(fix.pool, {
        update_id: 2,
        message: { message_id: 8, from: { id: 888, first_name: "Noa" }, chat: { id: group, type: "supergroup" }, text: "משפחת מרגולין יוצאת מחר" },
      });
      assert.equal(byOldName.kind, "ignore", "a rename replaces — the old name no longer wakes it");
    });
  });

  test("/name alone says what the assistant answers to, and how to change it", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      await bindCompanion(fix, "700000611", "companion-japan");
      await fix.pool.query(
        "UPDATE control_plane.trips SET assistant_names = $2, companion_intro = $3::jsonb WHERE id = $1",
        [fix.tripId, ["Rio"], JSON.stringify({ assistant_name: "Rio", language: "en" })],
      );
      // A sender who is not an organizer (the trip's rename policy is `organizers` by default, 2026-12-01) is told what it answers to
      // and who can change it, not how.
      const stranger = await dispatchUpdate(fix.pool, msg("700000611", "/name"));
      assert.equal(stranger.kind, "reply");
      if (stranger.kind !== "reply") return;
      assert.match(stranger.reply.text, /Rio/);
      assert.match(stranger.reply.text, /Ask an organizer/);
      assert.doesNotMatch(stranger.reply.text, /\/name/);
      await makeOrganizer(fix); // msg() sends from 777
      const decision = await dispatchUpdate(fix.pool, msg("700000611", "/name"));
      assert.equal(decision.kind, "reply");
      if (decision.kind !== "reply") return;
      assert.match(decision.reply.text, /Rio/);
      assert.match(decision.reply.text, /\/name/);
    });
  });

  test("a name nobody could type is refused, and the names stay as they were", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      await bindCompanion(fix, "700000612", "companion-japan");
      await makeOrganizer(fix);
      await fix.pool.query(
        "UPDATE control_plane.trips SET assistant_names = $2, companion_intro = $3::jsonb WHERE id = $1",
        [fix.tripId, ["Rio"], JSON.stringify({ assistant_name: "Rio", language: "en" })],
      );
      const decision = await dispatchUpdate(fix.pool, msg("700000612", "/name @someone_else"));
      assert.equal(decision.kind === "reply" && /won't work/.test(decision.reply.text), true);
      const { rows } = await fix.pool.query("SELECT assistant_names FROM control_plane.trips WHERE id = $1", [fix.tripId]);
      assert.deepEqual(rows[0].assistant_names, ["Rio"]);
    });
  });

  test("/name in a chat with no trip renames nothing", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      const decision = await dispatchUpdate(fix.pool, msg("700000613", "/name Rio"));
      assert.equal(decision.kind === "reply" && decision.reply.text, DEFAULT_STRINGS.unbound);
    });
  });

  test("an unknown chat is refused, never routed", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      const decision = await dispatchUpdate(fix.pool, msg("700000444", "hello?"));
      assert.equal(decision.kind, "reply");
      assert.equal(decision.kind === "reply" && decision.reply.text, DEFAULT_STRINGS.unbound);
    });
  });

  test("a bound chat with no assistant yet is answered honestly, not told it has no trip", { skip: SKIP }, async () => {
    // The whole point of A4, at the only layer the organizer sees. On
    // 2026-09-06 a trip provisioned perfectly — site up, HTTP 200 — and the
    // organizer messaging the bot was told "I don't have a trip for this
    // chat", because the companion install had failed and routing was gated
    // behind it. Routing now exists independently, so the honest answer is
    // available: we know your trip, the assistant is not ready yet.
    await withFixture(async (fix) => {
      await bindCompanion(fix, "700000666", null);
      const decision = await dispatchUpdate(fix.pool, msg("700000666", "מתי הטיסה שלנו?"));
      assert.equal(decision.kind, "reply");
      assert.equal(
        decision.kind === "reply" && decision.reply.text,
        DEFAULT_STRINGS.companionPending,
      );
      assert.notEqual(
        decision.kind === "reply" && decision.reply.text,
        DEFAULT_STRINGS.unbound,
        "never claim the trip is unknown — it is bound, and the site is already up",
      );
    });
  });

  test("a bare /start explains itself instead of failing silently", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      const decision = await dispatchUpdate(fix.pool, msg("700000555", "/start"));
      assert.equal(decision.kind === "reply" && decision.reply.text, DEFAULT_STRINGS.noPayload);
    });
  });

  test("a dead link gets a different sentence from a bare /start", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      const decision = await dispatchUpdate(fix.pool, msg("700000666", "/start deadtokenxyz"));
      assert.equal(decision.kind === "reply" && decision.reply.text, DEFAULT_STRINGS.badLink);
    });
  });

  test("a code we could never have issued is refused, not welcomed", { skip: SKIP }, async () => {
    // Dror, 2026-09-18: "I gave it invalid token and got a greeting, it should
    // have said unknown". `deadtokenxyz` above is refused because it LOOKS like
    // a token and misses; anything outside Telegram's payload alphabet never
    // reaches the lookup at all, and that shortcut was answering with the
    // welcome meant for someone who arrived with no link — which reads as if
    // the code had been accepted.
    await withFixture(async (fix) => {
      for (const bad of ["/start not a token", "/start ../../etc/passwd", "/start " + "a".repeat(65)]) {
        const decision = await dispatchUpdate(fix.pool, msg("700000777", bad));
        assert.equal(
          decision.kind === "reply" && decision.reply.text,
          DEFAULT_STRINGS.badLink,
          `${bad} must be refused as a bad link`,
        );
      }
      // And the real case it was being confused with still gets the welcome.
      const bare = await dispatchUpdate(fix.pool, msg("700000777", "/start"));
      assert.equal(bare.kind === "reply" && bare.reply.text, DEFAULT_STRINGS.noPayload);
    });
  });

  test("a deep link opened in a group is redirected to a DM", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      const issued = await issueEnrollment(fix.pool, fix.userId, fix.tripId, { enrollmentTtlSeconds: 3600 });
      assert.ok(issued.ok);
      const decision = await dispatchUpdate(
        fix.pool,
        msg("-1005550000", `/start ${issued.token}`, "supergroup"),
      );
      assert.equal(decision.kind === "reply" && decision.reply.text, DEFAULT_STRINGS.notPrivate);

      const state = await fix.pool.query(
        "SELECT state FROM control_plane.interview_enrollments WHERE id = $1",
        [issued.enrollmentId],
      );
      assert.equal(state.rows[0].state, "issued", "the link must survive to be used in a DM");
    });
  });

  test("the bot's own message is ignored, not echoed back into a turn", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      await bindCompanion(fix, "700000777", "companion");
      const update = msg("700000777", "an earlier reply of mine");
      update.message!.from = { id: 999, is_bot: true };
      const decision = await dispatchUpdate(fix.pool, update);
      assert.deepEqual(decision, { kind: "ignore", reason: "FROM_BOT" });
    });
  });
});

describe("dispatchUpdate — callback routing", () => {
  test("an interview button is routed to that chat's own session", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      const issued = await issueEnrollment(fix.pool, fix.userId, fix.tripId, { enrollmentTtlSeconds: 3600 });
      assert.ok(issued.ok);
      const started = await startFromDeepLink(fix.pool, "700001000", issued.token);
      assert.equal(started.kind, "started");

      const decision = await dispatchUpdate(
        fix.pool,
        tap("700001000", answerCallbackData("trip_type", "family")),
      );
      assert.equal(decision.kind, "interview_callback");
      if (decision.kind !== "interview_callback") return;
      assert.equal(decision.chatId, "700001000");
      assert.equal(
        decision.sessionId,
        started.kind === "started" ? started.sessionId : "",
        "the session must come from the chat, not from the payload",
      );
    });
  });

  test("a replayed interview button cannot reach another organizer's session", { skip: SKIP }, async () => {
    // parseCallbackData yields only WHICH option was tapped. The session comes
    // from the chat the tap arrived in, so a stolen payload lands nowhere.
    await withFixture(async (fix) => {
      const issued = await issueEnrollment(fix.pool, fix.userId, fix.tripId, { enrollmentTtlSeconds: 3600 });
      assert.ok(issued.ok);
      await startFromDeepLink(fix.pool, "700001100", issued.token);

      const decision = await dispatchUpdate(
        fix.pool,
        tap("700001199", answerCallbackData("trip_type", "family")),
      );
      assert.deepEqual(decision, { kind: "ignore", reason: "STALE_INTERVIEW_CALLBACK" });
    });
  });

  test("a confirm tap from a finished session is stale, not an approval token", { skip: SKIP }, async () => {
    // The dangerous confusion would be an interview-shaped callback falling
    // through to the signup-approval path, which acts on a signed token.
    await withFixture(async (fix) => {
      await bindCompanion(fix, "700001200", "companion");
      const decision = await dispatchUpdate(fix.pool, tap("700001200", CONFIRM_CALLBACK_DATA));
      assert.deepEqual(decision, { kind: "ignore", reason: "STALE_INTERVIEW_CALLBACK" });
    });
  });

  // #206: a typed-change button (`pc:<draft>:<digest>:a|c|r:<k>`) is routed by the
  // chat it arrives in, and ANSWERED wherever it lands - an ignored tap leaves the
  // button spinning for whoever pressed it.
  const PC = `pc:pchg_${"0123456789abcdef".repeat(2)}:0a1b2c3d:a`;

  test("a typed-change tap from the owning chat reaches the interview, with the session from the chat", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      const issued = await issueEnrollment(fix.pool, fix.userId, fix.tripId, { enrollmentTtlSeconds: 3600 });
      assert.ok(issued.ok);
      const started = await startFromDeepLink(fix.pool, "700001400", issued.token);
      assert.equal(started.kind, "started");
      const decision = await dispatchUpdate(fix.pool, tap("700001400", PC));
      assert.equal(decision.kind, "interview_callback");
      if (decision.kind !== "interview_callback") return;
      assert.equal(decision.data, PC, "the tap is handed to the interview whole, digest included");
      assert.equal(decision.sessionId, started.kind === "started" ? started.sessionId : "");
    });
  });

  test("a typed-change tap from another chat, a group, and a confirmed session is answered, not dropped", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      const issued = await issueEnrollment(fix.pool, fix.userId, fix.tripId, { enrollmentTtlSeconds: 3600 });
      assert.ok(issued.ok);
      await startFromDeepLink(fix.pool, "700001500", issued.token);

      const inGroup = (chatId: string): TelegramUpdate => ({
        update_id: 3,
        callback_query: { id: "cbq_g", data: PC, from: { id: 777 }, message: { message_id: 7, chat: { id: chatId, type: "supergroup" } } },
      });
      // Another organizer's chat (no interview of its own).
      const stranger = await dispatchUpdate(fix.pool, tap("700001599", PC));
      assert.deepEqual(stranger, { kind: "callback_ack", callbackQueryId: "cbq_1", text: "That change is no longer waiting." });
      // A group.
      const group = await dispatchUpdate(fix.pool, inGroup("-1001234567890"));
      assert.deepEqual(group, { kind: "callback_ack", callbackQueryId: "cbq_g", text: "That change is no longer waiting." });
      // The owning chat once its interview is confirmed.
      await fix.pool.query("UPDATE control_plane.intake_sessions SET state = 'confirmed' WHERE telegram_chat_id = $1", ["700001500"]);
      const confirmed = await dispatchUpdate(fix.pool, tap("700001500", PC));
      assert.equal(confirmed.kind, "callback_ack");
      assert.equal((confirmed as { text?: string }).text, "That change is no longer waiting.");
    });
  });

  test("an approval-shaped callback reaches the approval path with its sender", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      const decision = await dispatchUpdate(fix.pool, tap("700001300", "cbk_deadbeefdeadbeef", 12345));
      assert.equal(decision.kind, "approval_callback");
      if (decision.kind !== "approval_callback") return;
      // The sender identity comes off the observed Telegram event, never from
      // the payload — the webhook/callback trust boundary.
      assert.equal(decision.fromId, "12345");
      assert.equal(decision.data, "cbk_deadbeefdeadbeef");
    });
  });

  test("a callback with no sender is dropped", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      const update = tap(null, "cbk_deadbeefdeadbeef");
      update.callback_query!.from = undefined;
      assert.deepEqual(await dispatchUpdate(fix.pool, update), {
        kind: "ignore",
        reason: "NO_CALLBACK_SENDER",
      });
    });
  });
});

describe("chat-addressed session writes", () => {
  // The router holds a router-verified chat id and never a session token.
  // These assert that the chat alone is a sufficient AND correctly scoped
  // credential — the reason submitAnswerForChat exists rather than the router
  // storing a token at rest to satisfy submitAnswer's signature.

  test("an answer written by chat id lands in that chat's session", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      const issued = await issueEnrollment(fix.pool, fix.userId, fix.tripId, { enrollmentTtlSeconds: 3600 });
      assert.ok(issued.ok);
      const started = await startFromDeepLink(fix.pool, "700002000", issued.token);
      assert.equal(started.kind, "started");

      const result = await submitAnswerForChat(fix.pool, "700002000", "trip_type", "family");
      assert.ok(result.ok);
      assert.equal(result.ok && result.view.sessionId, started.kind === "started" ? started.sessionId : "");
      assert.equal(result.ok && result.view.nextQuestion?.id, "destination");
    });
  });

  test("a chat with no interview can write nothing", { skip: SKIP }, async () => {
    // Fail closed. The chat id is a routing fact; where it resolves to no
    // session it must grant nothing, not fall back to any default.
    await withFixture(async (fix) => {
      const result = await submitAnswerForChat(fix.pool, "700002001", "trip_type", "family");
      assert.equal(result.ok, false);
      assert.equal(result.ok === false && result.reason, "NOT_FOUND");
    });
  });

  test("one organizer's chat cannot write into another's session", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      const first = await issueEnrollment(fix.pool, fix.userId, fix.tripId, { enrollmentTtlSeconds: 3600 });
      assert.ok(first.ok);
      await startFromDeepLink(fix.pool, "700002002", first.token);

      // A second chat, no session of its own, submitting the same payload.
      const result = await submitAnswerForChat(fix.pool, "700002003", "trip_type", "couple");
      assert.equal(result.ok, false);

      const victim = await getSessionForChat(fix.pool, "700002002");
      assert.ok(victim.ok);
      assert.equal(victim.ok && victim.view.nextQuestion?.id, "trip_type", "untouched");
    });
  });

  test("a confirmed session refuses further answers but still confirms idempotently", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      const issued = await issueEnrollment(fix.pool, fix.userId, fix.tripId, { enrollmentTtlSeconds: 3600 });
      assert.ok(issued.ok);
      await startFromDeepLink(fix.pool, "700002004", issued.token);
      await fix.pool.query(
        `UPDATE control_plane.intake_sessions
         SET answers = $1, state = 'awaiting_confirmation'
         WHERE telegram_chat_id = $2`,
        [
          JSON.stringify({
            trip_type: { kind: "choice", option_id: "family", schema_version: 2, other_text: null },
            destination: { kind: "text", schema_version: 2, text: "Japan" },
            group_size: { kind: "choice", option_id: "3_to_5", schema_version: 2, other_text: null },
            trip_duration: { kind: "choice", option_id: "week", schema_version: 2, other_text: null },
            departure_date: { kind: "text", schema_version: 2, text: "2026-09-06" },
            return_date: { kind: "text", schema_version: 2, text: "2026-09-13" },
            travelers: { kind: "structured", schema_version: 2, data: [{ name: "Dror" }] },
            phases: { kind: "structured", schema_version: 2, data: [{ name: "Tokyo" }] },
            bot_name: { kind: "text", schema_version: 2, text: "Rio" },
            bot_gender: { kind: "choice", option_id: "neutral", schema_version: 2, other_text: null },
            bot_tone: { kind: "choice", option_id: "warm", schema_version: 2, other_text: null },
            // Required as of 2026-09-11: without it no companion is built.
            organizer_identity: { kind: "text", schema_version: 2, text: "Dror" },
            // The assistant's identity became required on 2026-09-07, so a
            // session that can confirm has to carry it.
            bot_name: { kind: "text", schema_version: 2, text: "Rio" },
            bot_gender: { kind: "choice", option_id: "neutral", schema_version: 2, other_text: null },
            bot_tone: { kind: "choice", option_id: "warm", schema_version: 2, other_text: null },
            // Required as of 2026-09-11: without it no companion is built.
            organizer_identity: { kind: "text", schema_version: 2, text: "Dror" },
          }),
          "700002004",
        ],
      );

      const first = await confirmIntakeForChat(fix.pool, "700002004");
      assert.ok(first.ok);

      // Locating by chat must NOT exclude confirmed sessions, or this second
      // call — an organizer double-tapping Confirm — would report NOT_FOUND
      // for a confirmation that in fact succeeded.
      const second = await confirmIntakeForChat(fix.pool, "700002004");
      assert.ok(second.ok);
      assert.equal(
        second.ok && second.intakeVersionId,
        first.ok ? first.intakeVersionId : "",
        "the same version, not a second one",
      );

      const late = await submitAnswerForChat(fix.pool, "700002004", "trip_type", "couple");
      assert.equal(late.ok === false && late.reason, "SESSION_CONFIRMED");
    });
  });

  test("a second interview in the same chat is the one that gets written", { skip: SKIP }, async () => {
    // An organizer who finished one trip must be able to start another from
    // the same DM (Sprint 5's "re-enter interview mode for a new trip"). The
    // chat then owns two sessions, so lockSession's ordering — live first — is
    // what decides where the answer goes, and it is load-bearing rather than
    // cosmetic.
    await withFixture(async (fix) => {
      const chatId = "700002005";

      // The first trip, taken all the way to confirmed through the real path
      // so the row has the shape the schema actually requires.
      const firstIssued = await issueEnrollment(fix.pool, fix.userId, fix.tripId, { enrollmentTtlSeconds: 3600 });
      assert.ok(firstIssued.ok);
      const firstStarted = await startFromDeepLink(fix.pool, chatId, firstIssued.token);
      assert.equal(firstStarted.kind, "started");
      const firstSessionId = firstStarted.kind === "started" ? firstStarted.sessionId : "";
      await fix.pool.query(
        `UPDATE control_plane.intake_sessions
         SET state = 'confirmed', updated_at = now() - interval '1 day'
         WHERE id = $1`,
        [firstSessionId],
      );

      // A second trip — a new interview is for a new trip, not a rerun of the
      // confirmed one.
      const secondTripId = testId("trip");
      await fix.pool.query(
        "INSERT INTO control_plane.trips(id, slug, lifecycle_state) VALUES ($1, $2, 'draft')",
        [secondTripId, secondTripId.replace(/_/g, "-")],
      );
      await fix.pool.query(
        "INSERT INTO control_plane.trip_memberships(id, trip_id, user_id, role, status) VALUES ($1, $2, $3, 'owner', 'active')",
        [testId("memb"), secondTripId, fix.userId],
      );

      const secondIssued = await issueEnrollment(fix.pool, fix.userId, secondTripId, { enrollmentTtlSeconds: 3600 });
      assert.ok(secondIssued.ok);
      const secondStarted = await startFromDeepLink(fix.pool, chatId, secondIssued.token);
      assert.equal(secondStarted.kind, "started", "a confirmed session does not block a new one");

      const result = await submitAnswerForChat(fix.pool, chatId, "trip_type", "couple");
      assert.ok(result.ok);
      assert.equal(
        result.ok && result.view.sessionId,
        secondStarted.kind === "started" ? secondStarted.sessionId : "",
        "the LIVE session, not the old confirmed one",
      );
      assert.equal(result.ok && result.view.tripId, secondTripId);
    });
  });
});

describe("the companion arriving in a group", { skip: SKIP }, () => {
  const joinUpdate = (chatId: string, status = "member", botId = "8463178587") => ({
    update_id: 90,
    my_chat_member: {
      chat: { id: chatId, type: "supergroup" },
      from: { id: 77, is_bot: false, first_name: "Dror" },
      old_chat_member: { user: { id: Number(botId), is_bot: true }, status: "left" },
      new_chat_member: { user: { id: Number(botId), is_bot: true }, status },
    },
  }) as never;

  test("introduces itself in a group that is bound to a trip", async () => {
    await withFixture(async (fix) => {
      const chatId = "-1002000777";
      await fix.pool.query(
        `INSERT INTO control_plane.telegram_chat_bindings(id, chat_id, trip_id, hermes_profile)
         VALUES ('tcb_' || md5(random()::text), $1, $2, 'companion-japan')`,
        [chatId, fix.tripId],
      );
      await fix.pool.query(
        `UPDATE control_plane.trips SET companion_intro = $2::jsonb WHERE id = $1`,
        [fix.tripId, JSON.stringify({
          assistant_name: "Rio",
          trip_title: "Japan 2026",
          private_url: "https://japan-2026.example",
          language: "en",
          login_password: "seed-pw",
          proactive: { morning_briefing: "07:30" },
        })],
      );

      const decision = await dispatchUpdate(
        fix.pool, joinUpdate(chatId), undefined, undefined, { id: "8463178587", username: "Kinerary_bot" },
      );
      assert.equal(decision.kind, "group_intro");
      if (decision.kind !== "group_intro") return;
      assert.equal(decision.chatId, chatId);
      assert.match(decision.text, /Rio/);
      assert.match(decision.text, /https:\/\/japan-2026\.example/);
      assert.match(decision.text, /seed-pw/);
      assert.match(decision.text, /07:30/);
      // It is already in the group; offering an add-to-group link would be absurd.
      assert.doesNotMatch(decision.text, /startgroup/);
      // Reported live, 2026-09-14: this call site read companion_intro but never
      // passed botUsername or login_usernames through to groupIntroText, so the
      // real message silently lost the @mention trigger and fell back to the
      // "log in with your name" line even though per-person usernames existed.
      assert.match(decision.text, /@Kinerary_bot/);
    });
  });

  test("the group message names botUsername and every traveller's login, not just the password", async () => {
    // Same gap as above, the OTHER call site: a `/group <token>` command
    // posted in a not-yet-bound group, which is the path a real organizer
    // actually uses (they add the bot, then paste the token). No test at all
    // exercised this rendering before; companionIntroFacts's data was correct,
    // dispatch.ts's group_bound branch just never read botUsername/
    // login_usernames off it.
    await withFixture(async (fix) => {
      const chatId = "-1002000999";
      await fix.pool.query(
        `UPDATE control_plane.trips SET companion_intro = $2::jsonb WHERE id = $1`,
        [fix.tripId, JSON.stringify({
          assistant_name: "Rio",
          trip_title: "Japan 2026",
          private_url: "https://japan-2026.example",
          language: "en",
          login_password: "seed-pw",
          login_usernames: [{ name: "Dana", username: "dana" }, { name: "Omri", username: "omri" }],
        })],
      );
      const issued = await issueGroupBindingToken(fix.pool, fix.tripId, "77", { ttlSeconds: 3600 });
      assert.equal(issued.ok, true);
      if (!issued.ok) return;
      const tokenMessage = {
        update_id: 92,
        message: {
          message_id: 8,
          chat: { id: chatId, type: "supergroup" },
          from: { id: 77, is_bot: false, first_name: "Dror" },
          text: `/group ${issued.token}`,
        },
      } as never;

      const decision = await dispatchUpdate(
        fix.pool, tokenMessage, undefined, undefined, { id: "8463178587", username: "Kinerary_bot" },
      );
      assert.equal(decision.kind, "group_intro");
      if (decision.kind !== "group_intro") return;
      assert.match(decision.text, /@Kinerary_bot/);
      assert.match(decision.text, /Dana .+ dana/);
      assert.match(decision.text, /Omri .+ omri/);
    });
  });

  test("a group code pasted in the organizer's own chat says where it goes", { skip: SKIP }, async () => {
    // Dror, 2026-09-18. Pasted as bare text it was not a command, so it fell
    // through to routing and reached the COMPANION, which answered it as
    // conversation — "I gave it invalid token and got a greeting, it should
    // have said unknown". With `/group` in front it hit the issuance branch,
    // whose argument is ignored, and minted a NEW token: a wrong code produced
    // a working one, and a right code was silently replaced.
    await withFixture(async (fix) => {
      const dm = "700000901";
      await bindCompanion(fix, dm, "companion-japan");
      const issued = await issueGroupBindingToken(fix.pool, fix.tripId, "777", { ttlSeconds: 3600 });
      assert.equal(issued.ok, true);
      if (!issued.ok) return;

      // Their own live code, both ways it gets typed. Neither mints anything.
      for (const text of [issued.token, `/group ${issued.token}`]) {
        const decision = await dispatchUpdate(fix.pool, msg(dm, text));
        assert.equal(
          decision.kind === "reply" && decision.reply.text,
          DEFAULT_STRINGS.groupTokenBelongsInGroup,
          `${text} must be told where it belongs`,
        );
      }

      // A code we never issued is refused, not greeted and not answered by the
      // assistant — the same flat sentence a group would give.
      for (const text of ["KIN-ZZZZZZZZ", "/group KIN-ZZZZZZZZ"]) {
        const decision = await dispatchUpdate(fix.pool, msg(dm, text));
        assert.equal(
          decision.kind === "reply" && decision.reply.text,
          DEFAULT_STRINGS.groupTokenRefused,
          `${text} must be refused`,
        );
      }

      // And a bare /group still issues one — that is what it is for.
      await makeOrganizer(fix);
      const bare = await dispatchUpdate(fix.pool, msg(dm, "/group"));
      assert.equal(bare.kind, "group_intro", "a bare /group still hands over a code");
    });
  });

  describe("the one-tap add link: /start@bot <token> posted in the group by Telegram", () => {
    // Telegram, on `?startgroup=<payload>`, adds the bot and then posts
    // `/start@<bot> <payload>` in that group, from the person who added it.
    const BOT = { id: "8463178587", username: "Kinerary_bot" };
    const startInGroup = (chatId: string, payload: string, fromId = 777, chatType = "supergroup") => ({
      update_id: 95,
      message: {
        message_id: 9,
        chat: { id: chatId, type: chatType },
        from: { id: fromId, is_bot: false, first_name: "Dror" },
        text: payload === "" ? "/start@Kinerary_bot" : `/start@Kinerary_bot ${payload}`,
      },
    }) as never;

    async function withIntro(fix: Fixture): Promise<void> {
      await fix.pool.query(
        `UPDATE control_plane.trips SET companion_intro = $2::jsonb WHERE id = $1`,
        [fix.tripId, JSON.stringify({
          assistant_name: "Rio", trip_title: "Japan 2026", private_url: "https://japan-2026.example",
          language: "en", login_password: "seed-pw",
        })],
      );
    }
    const bindingsFor = async (fix: Fixture, chatId: string) => (await fix.pool.query(
      "SELECT trip_id FROM control_plane.telegram_chat_bindings WHERE chat_id = $1 AND closed_at IS NULL",
      [chatId],
    )).rows;

    test("binds the group and greets it, exactly like /group <token> from the same sender", async () => {
      await withFixture(async (fix) => {
        await withIntro(fix);
        const issued = await issueGroupBindingToken(fix.pool, fix.tripId, "777", { ttlSeconds: 3600 });
        assert.equal(issued.ok, true);
        if (!issued.ok) return;

        const viaStart = await dispatchUpdate(
          fix.pool, startInGroup("-1002000501", issued.token), undefined, undefined, BOT,
        );
        assert.equal(viaStart.kind, "group_intro");
        if (viaStart.kind !== "group_intro") return;
        assert.equal(viaStart.chatId, "-1002000501");
        assert.match(viaStart.text, /Rio/);
        assert.deepEqual((await bindingsFor(fix, "-1002000501")).map((r) => r.trip_id), [fix.tripId]);

        // The decision is the one the /group path makes for the same token.
        const viaGroup = await dispatchUpdate(
          fix.pool,
          { update_id: 96, message: { message_id: 10, chat: { id: "-1002000502", type: "supergroup" },
            from: { id: 777, is_bot: false, first_name: "Dror" }, text: `/group ${issued.token}` } } as never,
          undefined, undefined, BOT,
        );
        assert.equal(viaGroup.kind, "group_intro");
        if (viaGroup.kind !== "group_intro") return;
        assert.equal(viaStart.text, viaGroup.text);
        assert.equal(viaStart.pin, viaGroup.pin);
      });
    });

    test("a lowercase payload (phone keyboards) binds too", async () => {
      await withFixture(async (fix) => {
        await withIntro(fix);
        const issued = await issueGroupBindingToken(fix.pool, fix.tripId, "777", { ttlSeconds: 3600 });
        if (!issued.ok) throw new Error("issue failed");
        const d = await dispatchUpdate(
          fix.pool, startInGroup("-1002000503", issued.token.toLowerCase()), undefined, undefined, BOT,
        );
        assert.equal(d.kind, "group_intro");
        assert.equal((await bindingsFor(fix, "-1002000503")).length, 1);
      });
    });

    test("a different person's tap (someone the token was not issued to) binds nothing and gets the flat refusal", async () => {
      await withFixture(async (fix) => {
        await withIntro(fix);
        const issued = await issueGroupBindingToken(fix.pool, fix.tripId, "777", { ttlSeconds: 3600 });
        if (!issued.ok) throw new Error("issue failed");
        const d = await dispatchUpdate(
          fix.pool, startInGroup("-1002000504", issued.token, 4242), undefined, undefined, BOT,
        );
        assert.equal(d.kind === "reply" && d.reply.text, DEFAULT_STRINGS.groupTokenRefused);
        assert.equal((await bindingsFor(fix, "-1002000504")).length, 0);
      });
    });

    test("an expired token, an unknown token and a retired trip's token are all refused with the same sentence", async () => {
      await withFixture(async (fix) => {
        await withIntro(fix);
        const issued = await issueGroupBindingToken(fix.pool, fix.tripId, "777", { ttlSeconds: 3600 });
        if (!issued.ok) throw new Error("issue failed");
        await fix.pool.query(
          `UPDATE control_plane.telegram_group_binding_tokens
              SET created_at = now() - interval '2 hours', expires_at = now() - interval '1 hour'
            WHERE trip_id = $1`,
          [fix.tripId],
        );
        const expired = await dispatchUpdate(
          fix.pool, startInGroup("-1002000505", issued.token), undefined, undefined, BOT,
        );
        const unknown = await dispatchUpdate(
          fix.pool, startInGroup("-1002000506", "KIN-ZZZZZZZZ"), undefined, undefined, BOT,
        );
        // A live token whose trip has since been retired by teardown.
        const fresh = await issueGroupBindingToken(fix.pool, fix.tripId, "777", { ttlSeconds: 3600 });
        if (!fresh.ok) throw new Error("issue failed");
        await fix.pool.query(
          "UPDATE control_plane.trips SET slug = 'retired-' || slug || '-20261016' WHERE id = $1", [fix.tripId],
        );
        const retired = await dispatchUpdate(
          fix.pool, startInGroup("-1002000510", fresh.token), undefined, undefined, BOT,
        );
        for (const d of [expired, unknown, retired]) {
          assert.equal(d.kind === "reply" && d.reply.text, DEFAULT_STRINGS.groupTokenRefused);
        }
        for (const id of ["-1002000505", "-1002000506", "-1002000510"]) {
          assert.equal((await bindingsFor(fix, id)).length, 0);
        }
      });
    });

    test("a group already bound to a DIFFERENT trip is refused: a link is not authority over someone else's binding", async () => {
      await withFixture(async (fix) => {
        await withIntro(fix);
        const otherTrip = testId("trip");
        await fix.pool.query(
          "INSERT INTO control_plane.trips(id, slug, lifecycle_state) VALUES ($1, $2, 'draft')",
          [otherTrip, otherTrip.replace(/_/g, "-")],
        );
        await fix.pool.query(
          "INSERT INTO control_plane.telegram_chat_bindings(id, chat_id, trip_id, hermes_profile) VALUES ('tcb_' || md5(random()::text), '-1002000507', $1, 'other')",
          [otherTrip],
        );
        const issued = await issueGroupBindingToken(fix.pool, fix.tripId, "777", { ttlSeconds: 3600 });
        if (!issued.ok) throw new Error("issue failed");
        const d = await dispatchUpdate(
          fix.pool, startInGroup("-1002000507", issued.token), undefined, undefined, BOT,
        );
        // Since the group-move rule: a valid code from a non-organizer gets the uniform "belongs to another trip" answer.
        assert.equal(d.kind === "reply" && d.reply.text, uiString("groupMoveNotOrganizer", "en"));
        assert.deepEqual((await bindingsFor(fix, "-1002000507")).map((r) => r.trip_id), [otherTrip]);
      });
    });

    test("the same link tapped again is the supported re-bind: it greets again, nothing is duplicated", async () => {
      await withFixture(async (fix) => {
        await withIntro(fix);
        const issued = await issueGroupBindingToken(fix.pool, fix.tripId, "777", { ttlSeconds: 3600 });
        if (!issued.ok) throw new Error("issue failed");
        for (let i = 0; i < 2; i += 1) {
          const d = await dispatchUpdate(
            fix.pool, startInGroup("-1002000508", issued.token), undefined, undefined, BOT,
          );
          assert.equal(d.kind, "group_intro");
        }
        assert.equal((await bindingsFor(fix, "-1002000508")).length, 1);
      });
    });

    test("a /start payload in a group that is NOT a binding token is unchanged: the old answer, nothing bound", async () => {
      // `?startgroup=<slug>` was the payload before; nothing consumed it. In a
      // group it was answered with "do this in a private chat" — and still is.
      await withFixture(async (fix) => {
        for (const payload of ["japan-2026", "KIN-ZZZZZZZ", "KIN-ZZZZZZZZZ", "x".repeat(43), ""]) {
          const d = await dispatchUpdate(
            fix.pool, startInGroup("-1002000509", payload), undefined, undefined, BOT,
          );
          assert.equal(d.kind, "reply", payload);
          assert.notEqual(d.kind === "reply" && d.reply.text, DEFAULT_STRINGS.groupTokenRefused);
        }
        assert.equal((await bindingsFor(fix, "-1002000509")).length, 0);
      });
    });

    test("PRIVATE chat /start <token> is still onboarding, never a group binding", async () => {
      await withFixture(async (fix) => {
        await withIntro(fix);
        const issued = await issueGroupBindingToken(fix.pool, fix.tripId, "777", { ttlSeconds: 3600 });
        if (!issued.ok) throw new Error("issue failed");
        const dm = "700000777";
        const d = await dispatchUpdate(
          fix.pool,
          { update_id: 97, message: { message_id: 11, chat: { id: dm, type: "private" },
            from: { id: 777, is_bot: false, first_name: "Dror" }, text: `/start ${issued.token}` } } as never,
          undefined, undefined, BOT,
        );
        // The enrollment path owns it: an unrecognised payload there is a bad
        // link. It is not redeemed, and the DM is not bound.
        assert.equal(d.kind, "reply");
        assert.equal(d.kind === "reply" && d.reply.text, DEFAULT_STRINGS.badLink);
        assert.equal((await bindingsFor(fix, dm)).length, 0);
        const live = await fix.pool.query(
          "SELECT use_count FROM control_plane.telegram_group_binding_tokens WHERE trip_id = $1", [fix.tripId],
        );
        assert.equal(live.rows[0].use_count, 0, "not redeemed");
      });
    });
  });

  test("the password can be withheld from the group by one option", async () => {
    await withFixture(async (fix) => {
      const chatId = "-1002000888";
      await fix.pool.query(
        `INSERT INTO control_plane.telegram_chat_bindings(id, chat_id, trip_id, hermes_profile)
         VALUES ('tcb_' || md5(random()::text), $1, $2, 'companion-japan')`,
        [chatId, fix.tripId],
      );
      await fix.pool.query(
        `UPDATE control_plane.trips SET companion_intro = $2::jsonb WHERE id = $1`,
        [fix.tripId, JSON.stringify({
          assistant_name: "Rio", private_url: "https://japan-2026.example",
          language: "en", login_password: "seed-pw", organizer: "Dror",
        })],
      );

      const decision = await dispatchUpdate(
        fix.pool, joinUpdate(chatId), undefined, undefined, { id: "8463178587" },
        { groupIntroIncludesPassword: false },
      );
      assert.equal(decision.kind, "group_intro");
      if (decision.kind !== "group_intro") return;
      assert.doesNotMatch(decision.text, /seed-pw/);
      assert.match(decision.text, /Dror/);
    });
  });

  test("an unbound group is told so, not left in silence", async () => {
    // People just invited it into a room. Saying nothing reads as broken.
    await withFixture(async (fix) => {
      const decision = await dispatchUpdate(
        fix.pool, joinUpdate("-1002000999"), undefined, undefined, { id: "8463178587" },
      );
      assert.equal(decision.kind, "reply");
    });
  });

  test("joining a group that is not bound yet asks for the trip joining key, in the adder's language (owner's wording, 2026-10-16)", async () => {
    // The one-tap link adds the bot, THEN Telegram posts `/start@bot <token>`.
    // The join arrives first, so what it says must not contradict the binding
    // that follows ("open the link from your signup" would).
    await withFixture(async (fix) => {
      const en = await dispatchUpdate(
        fix.pool, joinUpdate("-1002000998"), undefined, undefined, { id: "8463178587" },
      );
      assert.equal(
        en.kind === "reply" && en.reply.text,
        "Happy to join your group, but I need the trip joining key to be helpful.",
      );
      const he = await dispatchUpdate(
        fix.pool,
        { ...(joinUpdate("-1002000997") as object), my_chat_member: {
          ...(joinUpdate("-1002000997") as { my_chat_member: object }).my_chat_member,
          from: { id: 77, is_bot: false, first_name: "דרור", language_code: "he" },
        } } as never,
        undefined, undefined, { id: "8463178587" },
      );
      assert.equal(
        he.kind === "reply" && he.reply.text,
        "שמח להצטרף לקבוצה, אבל אני צריך את מפתח ההצטרפות לטיול כדי לעזור.",
      );
      // And the key that follows binds and greets, as before.
      await fix.pool.query(
        `UPDATE control_plane.trips SET companion_intro = $2::jsonb WHERE id = $1`,
        [fix.tripId, JSON.stringify({ assistant_name: "Rio", language: "en", private_url: "https://x.example" })],
      );
      const issued = await issueGroupBindingToken(fix.pool, fix.tripId, "77", { ttlSeconds: 3600 });
      if (!issued.ok) throw new Error("issue failed");
      const bound = await dispatchUpdate(
        fix.pool,
        { update_id: 98, message: { message_id: 12, chat: { id: "-1002000998", type: "supergroup" },
          from: { id: 77, is_bot: false, first_name: "Dror" }, text: `/start@Kinerary_bot ${issued.token}` } } as never,
        undefined, undefined, { id: "8463178587", username: "Kinerary_bot" },
      );
      assert.equal(bound.kind, "group_intro");
    });
  });

  test("ordinary messages in an unbound chat keep the old 'no trip for this chat' text; only the join changed", async () => {
    await withFixture(async (fix) => {
      const decision = await dispatchUpdate(fix.pool, msg("-1002000996", "/name Rio", "supergroup"));
      assert.equal(decision.kind === "reply" && decision.reply.text, DEFAULT_STRINGS.unbound);
    });
  });

  test("the ops chat option silences only the ops chat: another unbound group is still told so (#649)", async () => {
    await withFixture(async (fix) => {
      const ops = "-1002000555";
      const silent = await dispatchUpdate(fix.pool, joinUpdate(ops), undefined, undefined, { id: "8463178587" }, { opsChatId: ops });
      assert.equal(silent.kind, "ignore");
      const other = await dispatchUpdate(fix.pool, joinUpdate("-1002000556"), undefined, undefined, { id: "8463178587" }, { opsChatId: ops });
      assert.equal(other.kind, "reply");
      // Without the option the same join is answered, which is the behaviour the option exists to switch off.
      const unset = await dispatchUpdate(fix.pool, joinUpdate(ops), undefined, undefined, { id: "8463178587" });
      assert.equal(unset.kind, "reply");
    });
  });

  test("a promotion to admin is not a second arrival", async () => {
    // Re-introducing on every permissions change would be noise in a live
    // family group.
    await withFixture(async (fix) => {
      const chatId = "-1002000111";
      await fix.pool.query(
        `INSERT INTO control_plane.telegram_chat_bindings(id, chat_id, trip_id, hermes_profile)
         VALUES ('tcb_' || md5(random()::text), $1, $2, 'companion-japan')`,
        [chatId, fix.tripId],
      );
      const promoted = {
        update_id: 91,
        my_chat_member: {
          chat: { id: chatId, type: "supergroup" },
          old_chat_member: { user: { id: 8463178587, is_bot: true }, status: "member" },
          new_chat_member: { user: { id: 8463178587, is_bot: true }, status: "administrator" },
        },
      } as never;
      const decision = await dispatchUpdate(
        fix.pool, promoted, undefined, undefined, { id: "8463178587" },
      );
      assert.notEqual(decision.kind, "group_intro");
    });
  });

  test("a trip with no stored intro facts stays quiet rather than inventing a name", async () => {
    await withFixture(async (fix) => {
      const chatId = "-1002000222";
      await fix.pool.query(
        `INSERT INTO control_plane.telegram_chat_bindings(id, chat_id, trip_id, hermes_profile)
         VALUES ('tcb_' || md5(random()::text), $1, $2, 'companion-japan')`,
        [chatId, fix.tripId],
      );
      const decision = await dispatchUpdate(
        fix.pool, joinUpdate(chatId), undefined, undefined, { id: "8463178587" },
      );
      assert.equal(decision.kind, "ignore");
    });
  });
});

describe("companion reply-capture through dispatchUpdate (migration 0053)", { skip: SKIP }, () => {
  test("an open window lets the very next unaddressed group message through, once", async () => {
    await withFixture(async (fix) => {
      const chatId = "-1002001000";
      await bindCompanion(fix, chatId, "companion-japan");
      await setCompanionExpectsReply(fix.pool, chatId, true);

      const first = await dispatchUpdate(fix.pool, msg(chatId, "Friday works for us", "group"));
      assert.equal(first.kind, "to_gateway", "the window captures the very next message, whoever sends it");

      // A DIFFERENT member: the captured sender is now the assistant's
      // conversation partner (2026-10-16) and their own next messages are
      // heard without a name - covered by the conversation-window suite.
      // The one-shot "?" window itself is spent, and nobody else gets a pass.
      const second = await dispatchUpdate(fix.pool, {
        update_id: 2,
        message: { message_id: 8, from: { id: 888, first_name: "Noa" }, chat: { id: chatId, type: "group" }, text: "anyway, who's driving?" },
      });
      assert.deepEqual(
        second,
        { kind: "ignore", reason: "NOT_ADDRESSED" },
        "one-shot: the window was already spent by the first message",
      );
    });
  });

  test("an unaddressed group message with no open window is ignored, as today", async () => {
    await withFixture(async (fix) => {
      const chatId = "-1002001001";
      await bindCompanion(fix, chatId, "companion-japan");
      const decision = await dispatchUpdate(fix.pool, msg(chatId, "just chatting amongst ourselves", "group"));
      assert.deepEqual(decision, { kind: "ignore", reason: "NOT_ADDRESSED" });
    });
  });

  test("a window past its floor lapses instead of capturing", async () => {
    await withFixture(async (fix) => {
      const chatId = "-1002001002";
      await bindCompanion(fix, chatId, "companion-japan");
      await fix.pool.query(
        `UPDATE control_plane.telegram_chat_bindings
            SET awaiting_reply_since = now() - interval '1 hour', awaiting_reply_floor_seconds = 150
          WHERE chat_id = $1`,
        [chatId],
      );
      const decision = await dispatchUpdate(fix.pool, msg(chatId, "Friday works", "group"));
      assert.deepEqual(decision, { kind: "ignore", reason: "NOT_ADDRESSED" });
    });
  });

  test("a per-trip opt-out defeats capture even with a fresh window", async () => {
    await withFixture(async (fix) => {
      const chatId = "-1002001003";
      await bindCompanion(fix, chatId, "companion-japan");
      await fix.pool.query(
        "UPDATE control_plane.trips SET companion_reply_capture_enabled = false WHERE id = $1",
        [fix.tripId],
      );
      await setCompanionExpectsReply(fix.pool, chatId, true);
      const decision = await dispatchUpdate(fix.pool, msg(chatId, "Friday works", "group"));
      assert.deepEqual(decision, { kind: "ignore", reason: "NOT_ADDRESSED" });
    });
  });

  test("an @mention still addresses the assistant normally, independent of any window", async () => {
    // Guards against the new `capturedAsReply ||` short-circuit having broken
    // the ordinary gate it sits beside.
    await withFixture(async (fix) => {
      const chatId = "-1002001004";
      await bindCompanion(fix, chatId, "companion-japan");
      const decision = await dispatchUpdate(
        fix.pool,
        msg(chatId, "@kinerary_bot what time is our flight?", "group"),
        DEFAULT_STRINGS,
        () => {},
        { id: "8463178587", username: "kinerary_bot" },
      );
      assert.equal(decision.kind, "to_gateway");
    });
  });
});

// The per-person conversation window (owner's decision, 2026-10-16): once the
// companion is talking with one member of a group, that member's own next
// messages reach it without its name, for five minutes after its last send.
describe("companion conversation window through dispatchUpdate", { skip: SKIP }, () => {
  const NAMES = ["Liv"];
  const DROR = 777;
  const NOA = 555;

  function from(chatId: string, text: string, fromId: number, extra: Record<string, unknown> = {}): TelegramUpdate {
    return {
      update_id: 3,
      message: {
        message_id: 9,
        from: { id: fromId, first_name: fromId === DROR ? "Dror" : "Noa", ...extra },
        chat: { id: chatId, type: "supergroup" },
        text,
      },
    } as TelegramUpdate;
  }

  async function bindNamed(fix: Fixture, chatId: string): Promise<void> {
    await bindCompanion(fix, chatId, "companion-colmar");
    await fix.pool.query("UPDATE control_plane.trips SET assistant_names = $2 WHERE id = $1", [fix.tripId, NAMES]);
  }

  async function dispatch(fix: Fixture, update: TelegramUpdate, lines: string[] = [], options: Record<string, unknown> = {}) {
    return dispatchUpdate(fix.pool, update, undefined, (l) => lines.push(l), {}, options);
  }

  test("after being addressed by name, the same member's untagged follow-ups are forwarded", async () => {
    await withFixture(async (fix) => {
      const chat = "-1003000001";
      await bindNamed(fix, chat);
      const lines: string[] = [];
      assert.equal((await dispatch(fix, from(chat, "Liv, what is the plan for Friday?", DROR), lines)).kind, "to_gateway");
      assert.equal(
        (await dispatch(fix, from(chat, "and what about Saturday", DROR), lines)).kind,
        "to_gateway",
        "no name, no mention, no reply, no question mark before it: the window carries it",
      );
      assert.equal((await dispatch(fix, from(chat, "thanks", DROR), lines)).kind, "to_gateway", "each forward renews it");
      assert.ok(lines.some((l) => l.includes("trip_bot.conversation_window_hit")), "the hit is logged");
    });
  });

  test("another member's untagged message is still NOT_ADDRESSED, and does not disturb the partner", async () => {
    await withFixture(async (fix) => {
      const chat = "-1003000002";
      await bindNamed(fix, chat);
      await dispatch(fix, from(chat, "Liv, hello", DROR));
      assert.deepEqual(await dispatch(fix, from(chat, "we should leave at nine", NOA)), { kind: "ignore", reason: "NOT_ADDRESSED" });
      assert.equal((await dispatch(fix, from(chat, "and eat first", DROR))).kind, "to_gateway", "Dror still holds the conversation");
    });
  });

  test("the member's message after the window lapsed is NOT_ADDRESSED", async () => {
    await withFixture(async (fix) => {
      const chat = "-1003000003";
      await bindNamed(fix, chat);
      await dispatch(fix, from(chat, "Liv, hello", DROR));
      await fix.pool.query(
        "UPDATE control_plane.telegram_chat_bindings SET conversation_until = now() - interval '1 second' WHERE chat_id = $1",
        [chat],
      );
      assert.deepEqual(await dispatch(fix, from(chat, "and one more thing", DROR)), { kind: "ignore", reason: "NOT_ADDRESSED" });
    });
  });

  test("a message sent while the companion is still working (no send yet) is forwarded", async () => {
    await withFixture(async (fix) => {
      const chat = "-1003000004";
      await bindNamed(fix, chat);
      // The organizer sends a file, then follows up before any reply exists:
      // nothing here calls renewCompanionConversation, as no send has happened.
      await dispatch(fix, from(chat, "Liv, I am sending the booking PDF", DROR));
      assert.equal((await dispatch(fix, from(chat, "it is the second hotel", DROR))).kind, "to_gateway");
      assert.equal((await dispatch(fix, from(chat, "check the dates", DROR))).kind, "to_gateway");
    });
  });

  test("a member who was never addressed to it gets no window", async () => {
    await withFixture(async (fix) => {
      const chat = "-1003000005";
      await bindNamed(fix, chat);
      assert.deepEqual(await dispatch(fix, from(chat, "anyone hungry?", DROR)), { kind: "ignore", reason: "NOT_ADDRESSED" });
    });
  });

  test("the one-shot question window still admits another member, and the conversation moves to them", async () => {
    await withFixture(async (fix) => {
      const chat = "-1003000006";
      await bindNamed(fix, chat);
      await dispatch(fix, from(chat, "Liv, plan something", DROR));
      await setCompanionExpectsReply(fix.pool, chat, true);
      const lines: string[] = [];
      assert.equal((await dispatch(fix, from(chat, "Friday works for us", NOA), lines)).kind, "to_gateway", "anyone's next message after a '?'");
      assert.ok(lines.some((l) => l.includes("trip_bot.reply_window_hit")), "the one-shot window now logs its hit");
      assert.ok(!lines.some((l) => l.includes("trip_bot.conversation_window_hit")), "and that was not the conversation window");
      assert.equal((await dispatch(fix, from(chat, "oh and also", DROR))).kind, "to_gateway", "Dror is still in the conversation: Noa joined, nobody was displaced");
      assert.equal((await dispatch(fix, from(chat, "is it far?", NOA))).kind, "to_gateway", "and Noa is in");
    });
  });

  test("another member addressing the companion by name joins the conversation; the first is still in", async () => {
    await withFixture(async (fix) => {
      const chat = "-1003000007";
      await bindNamed(fix, chat);
      await dispatch(fix, from(chat, "Liv, hello", DROR));
      await dispatch(fix, from(chat, "Liv, what about me?", NOA));
      assert.equal((await dispatch(fix, from(chat, "still there?", DROR))).kind, "to_gateway", "Dror was not displaced");
      assert.equal((await dispatch(fix, from(chat, "thanks", NOA))).kind, "to_gateway");
      assert.deepEqual(
        await dispatch(fix, from(chat, "what are we doing", 999)),
        { kind: "ignore", reason: "NOT_ADDRESSED" },
        "a third member who never addressed it is not in",
      );
    });
  });

  test("the per-trip opt-out switches the conversation window off too", async () => {
    await withFixture(async (fix) => {
      const chat = "-1003000008";
      await bindNamed(fix, chat);
      await fix.pool.query("UPDATE control_plane.trips SET companion_reply_capture_enabled = false WHERE id = $1", [fix.tripId]);
      assert.equal((await dispatch(fix, from(chat, "Liv, hello", DROR))).kind, "to_gateway", "naming it still works");
      assert.deepEqual(await dispatch(fix, from(chat, "and another", DROR)), { kind: "ignore", reason: "NOT_ADDRESSED" });
    });
  });

  test("a command inside the window is the router's, not the companion's", async () => {
    await withFixture(async (fix) => {
      const chat = "-1003000009";
      await bindNamed(fix, chat);
      await dispatch(fix, from(chat, "Liv, hello", DROR));
      const decision = await dispatch(fix, from(chat, "/help", DROR));
      assert.notEqual(decision.kind, "to_gateway");
    });
  });

  test("a bot's message never opens or holds a window", async () => {
    await withFixture(async (fix) => {
      const chat = "-1003000010";
      await bindNamed(fix, chat);
      await dispatch(fix, from(chat, "Liv, hello", DROR));
      const bot = await dispatch(fix, from(chat, "beep", DROR, { is_bot: true }));
      assert.notEqual(bot.kind, "to_gateway");
    });
  });

  test("a DM is unaffected and writes no window", async () => {
    await withFixture(async (fix) => {
      const chat = "700000222";
      await bindCompanion(fix, chat, "companion-colmar");
      assert.equal((await dispatchUpdate(fix.pool, msg(chat, "hello there", "private"))).kind, "to_gateway");
      const r = await fix.pool.query(
        "SELECT conversation_user_ids FROM control_plane.telegram_chat_bindings WHERE chat_id = $1", [chat],
      );
      assert.equal(r.rows[0].conversation_user_ids, null);
    });
  });

  test("an untagged document from the partner INSIDE the window is forwarded, not held", async () => {
    await withFixture(async (fix) => {
      const chat = "-1003000012";
      await bindNamed(fix, chat);
      await dispatch(fix, from(chat, "Liv, I am about to send the booking", DROR));
      const lines: string[] = [];
      const file = {
        update_id: 4,
        message: {
          message_id: 10,
          from: { id: DROR, first_name: "Dror" },
          chat: { id: chat, type: "supergroup" },
          document: { file_id: "BQAC-x", file_name: "booking.pdf", mime_type: "application/pdf" },
        },
      } as TelegramUpdate;
      const decision = await dispatch(fix, file, lines, { pendingAttachments: new PendingAttachments() });
      assert.equal(decision.kind, "to_gateway", "in conversation, the file goes straight to the companion");
      assert.ok(!lines.some((l) => l.includes("trip_bot.attachment_held")), "and is not held for a later message");
    });
  });

  test("a failing window lookup degrades to NOT_ADDRESSED - held and overheard as before - not a failed update", async () => {
    await withFixture(async (fix) => {
      const chat = "-1003000013";
      await bindNamed(fix, chat);
      await dispatch(fix, from(chat, "Liv, hello", DROR));
      // The relay running before the migration: the columns are not there. The
      // lookup (and the write) throw; the router must carry on as it did before.
      await fix.pool.query(
        "ALTER TABLE control_plane.telegram_chat_bindings RENAME COLUMN conversation_until TO conversation_until_gone",
      );
      try {
        const lines: string[] = [];
        const ctx = new GroupContext();
        const pending = new PendingAttachments();
        const text = await dispatch(fix, from(chat, "what about the museum", DROR), lines, { groupContext: ctx });
        assert.deepEqual(text, { kind: "ignore", reason: "NOT_ADDRESSED" });
        assert.ok(lines.some((l) => l.includes("trip_bot.conversation_window_read_failed")), "the failure is loud");
        assert.equal(ctx.take(chat).length, 1, "overheard context is kept, as before");

        const file = {
          update_id: 5,
          message: {
            message_id: 11,
            from: { id: DROR, first_name: "Dror" },
            chat: { id: chat, type: "supergroup" },
            document: { file_id: "BQAC-y", file_name: "booking.pdf", mime_type: "application/pdf" },
          },
        } as TelegramUpdate;
        const held = await dispatch(fix, file, lines, { pendingAttachments: pending });
        assert.deepEqual(held, { kind: "ignore", reason: "NOT_ADDRESSED" });
        assert.ok(lines.some((l) => l.includes("trip_bot.attachment_held")), "the document is held, as before");
      } finally {
        await fix.pool.query(
          "ALTER TABLE control_plane.telegram_chat_bindings RENAME COLUMN conversation_until_gone TO conversation_until",
        );
      }
    });
  });

  test("only a window-only forward carries the conversation mark; named ones carry the addressed mark, '?' ones the window-answer mark", async () => {
    await withFixture(async (fix) => {
      const chat = "-1003000014";
      await bindNamed(fix, chat);
      const text = (d: { kind: string }) => (d as { event?: { text?: string } }).event?.text ?? "";
      const named = await dispatch(fix, from(chat, "Liv, hello", DROR));
      assert.equal(text(named), `${addressedMark()}\n\n${senderNotLinkedLine()}\nLiv, hello`, "a named message carries the addressed mark, not the window mark");
      assert.ok(!text(named).includes("[not addressed to you by name"));
      const windowOnly = await dispatch(fix, from(chat, "and what about Saturday", DROR));
      assert.equal(windowOnly.kind, "to_gateway");
      assert.ok(text(windowOnly).startsWith(conversationMark()), "the window-only forward is marked");
      assert.ok(text(windowOnly).endsWith("and what about Saturday"), "and the message itself is intact");
      assert.ok(text(windowOnly).includes(SILENCE_SENTINEL), "and the mark names the way to stay silent");
      // Answering a '?' is addressed by the router's own rule, but it may be the family talking: marked, not explicit.
      await setCompanionExpectsReply(fix.pool, chat, true);
      const answer = await dispatch(fix, from(chat, "Friday works", NOA));
      assert.equal(text(answer), `${windowAnswerMark()}\n\n${senderNotLinkedLine()}\nFriday works`, "a '?' window answer carries the window-answer mark, not the addressed one");
      assert.ok(!text(answer).includes("[addressed to you directly"), "and it is not an explicit address");
      // The overheard block still leads; the mark sits beside the message.
      const ctx = new GroupContext();
      ctx.hold(chat, "Someone", "we should leave early");
      const withCtx = text(await dispatch(fix, from(chat, "ok thanks", DROR), [], { groupContext: ctx }));
      assert.ok(withCtx.startsWith("[overheard in the group"), "overheard first");
      assert.ok(withCtx.indexOf(conversationMark()) > withCtx.indexOf("[end of overheard]"), "then the mark");
    });
  });

  test("a message admitted only by the window is recorded as trigger conversation_window", async () => {
    await withFixture(async (fix) => {
      const chat = "-1003000011";
      await bindNamed(fix, chat);
      const named = await dispatch(fix, from(chat, "Liv, hello", DROR), [], { assistantEvents: true });
      const followUp = await dispatch(fix, from(chat, "and also", DROR), [], { assistantEvents: true });
      assert.equal((named as { analytics?: { triggerType: string } }).analytics?.triggerType, "name");
      assert.equal((followUp as { analytics?: { triggerType: string } }).analytics?.triggerType, "conversation_window");
    });
  });
});

describe("the agent answering in the wrong language", () => {
  test("Hebrew interview, Hebrew agent text — kept", () => {
    assert.equal(agentTextIsInLanguage("רשמתי, ממשיכים", "he"), true);
  });

  test("Hebrew interview, all-English agent text — rejected", () => {
    // Run 15: "some of the messages from the bot came in English", in an
    // interview held entirely in Hebrew, after a rate-limit swapped the model
    // mid-conversation. The router's own copy is fully localised, so falling
    // back to it beats passing through a sentence the organizer cannot read.
    assert.equal(agentTextIsInLanguage("Got it — what pace suits you?", "he"), false);
  });

  test("a Hebrew sentence carrying English words is still Hebrew", () => {
    // Place names, confirmation numbers and the odd English word are normal.
    // The test is whether ANY Hebrew is present, not whether all of it is.
    assert.equal(agentTextIsInLanguage("רשמתי את OMO3 Asakusa ל-19/9", "he"), true);
  });

  test("an English interview is never second-guessed", () => {
    // The reverse direction is not checked: Hebrew inside an English interview
    // is far more likely to be a traveller's name than a language slip.
    assert.equal(agentTextIsInLanguage("משפחת מרגולין is confirmed", "en"), true);
    assert.equal(agentTextIsInLanguage("plain english", "en"), true);
  });

  test("empty text is not a language failure", () => {
    assert.equal(agentTextIsInLanguage("", "he"), true);
    assert.equal(agentTextIsInLanguage("   ", "he"), true);
  });
});

/**
 * Overheard group context (R11) — and what it must NOT touch.
 *
 * The rule, stated by Dror on 2026-09-20 and asserted here so it cannot drift:
 *
 *   - explicitly addressed            -> respond, exactly as today
 *   - not addressed                   -> DO NOT respond; retain as context
 *   - later explicitly addressed      -> respond, with the retained context
 *   - the reply-capture window (#122) -> the ONE separate exception where an
 *                                        unaddressed message is still routed
 *
 * The danger this block exists to catch is a subtle one: that holding a
 * message for context quietly becomes a reason to answer it. Every test here
 * pairs "what was retained" with "what the gate decided", because the second
 * is the part that must not move.
 */
describe("overheard group context (R11)", { skip: SKIP }, () => {
  const NAMED = ["פאם", "Pam"];

  async function bindNamedCompanion(fix: Fixture, chatId: string): Promise<void> {
    await bindCompanion(fix, chatId, "companion-japan");
    await fix.pool.query(
      "UPDATE control_plane.trips SET assistant_names = $2 WHERE id = $1",
      [fix.tripId, NAMED],
    );
  }

  test("an unaddressed group message is still NOT answered — it is only remembered", async () => {
    await withFixture(async (fix) => {
      const chatId = "-1002100000";
      await bindNamedCompanion(fix, chatId);
      const ctx = new GroupContext();

      const decision = await dispatchUpdate(
        fix.pool, msg(chatId, "אני חושבת שעדיף יומיים בהוי אן", "group"),
        undefined, undefined, {}, { groupContext: ctx },
      );

      assert.deepEqual(decision, { kind: "ignore", reason: "NOT_ADDRESSED" },
        "retaining context must never become a reason to answer");
      assert.equal(ctx.take(chatId).length, 1, "and it was retained");
    });
  });

  test("being named still routes, and carries what was overheard since", async () => {
    await withFixture(async (fix) => {
      const chatId = "-1002100001";
      await bindNamedCompanion(fix, chatId);
      const ctx = new GroupContext();

      await dispatchUpdate(fix.pool, msg(chatId, "אני רוצה יום חופש בים", "group"),
        undefined, undefined, {}, { groupContext: ctx });
      const decision = await dispatchUpdate(fix.pool, msg(chatId, "פאם, מה דעתך?", "group"),
        undefined, undefined, {}, { groupContext: ctx });

      assert.equal(decision.kind, "to_gateway", "naming it routes, exactly as before");
      const text = JSON.stringify(decision);
      assert.ok(text.includes("יום חופש בים"), "the overheard turn rode along");
      assert.ok(text.includes("מה דעתך"), "and so did what was actually said to it");
    });
  });

  test("a @mention routes with the same context, by the same rule", async () => {
    await withFixture(async (fix) => {
      const chatId = "-1002100002";
      await bindNamedCompanion(fix, chatId);
      const ctx = new GroupContext();

      await dispatchUpdate(fix.pool, msg(chatId, "מישהו בדק מחירים?", "group"),
        undefined, undefined, {}, { groupContext: ctx });
      const decision = await dispatchUpdate(
        fix.pool, msg(chatId, "@Kinerary_bot what do you think?", "group"),
        undefined, undefined, { username: "Kinerary_bot" }, { groupContext: ctx },
      );

      assert.equal(decision.kind, "to_gateway");
      assert.ok(JSON.stringify(decision).includes("מחירים"), "the overheard turn rode along");
    });
  });

  test("the context is spent once, not attached to every later question", async () => {
    await withFixture(async (fix) => {
      const chatId = "-1002100003";
      await bindNamedCompanion(fix, chatId);
      const ctx = new GroupContext();

      await dispatchUpdate(fix.pool, msg(chatId, "נועם רוצה מסעדה צמחונית", "group"),
        undefined, undefined, {}, { groupContext: ctx });
      const first = await dispatchUpdate(fix.pool, msg(chatId, "פאם, יש רעיון?", "group"),
        undefined, undefined, {}, { groupContext: ctx });
      const second = await dispatchUpdate(fix.pool, msg(chatId, "פאם, ומה עם מחר?", "group"),
        undefined, undefined, {}, { groupContext: ctx });

      assert.ok(JSON.stringify(first).includes("צמחונית"));
      assert.ok(!JSON.stringify(second).includes("צמחונית"),
        "the same small talk must not follow every question for the rest of the trip");
    });
  });

  test("a DM is untouched: nothing is retained and nothing is prefixed", async () => {
    await withFixture(async (fix) => {
      const chatId = "998877";
      await bindNamedCompanion(fix, chatId);
      const ctx = new GroupContext();

      const decision = await dispatchUpdate(fix.pool, msg(chatId, "מה התוכנית למחר?"),
        undefined, undefined, {}, { groupContext: ctx });

      assert.equal(decision.kind, "to_gateway", "a DM is addressed by construction");
      assert.ok(!JSON.stringify(decision).includes("overheard"),
        "a DM has no unaddressed traffic, so it must gain no banner");
      assert.equal(ctx.take(chatId).length, 0);
    });
  });

  test("with no context to carry, an addressed message is byte-for-byte what it was", async () => {
    // The regression that would be easiest to ship unnoticed: a banner, or an
    // empty fence, on every message in a quiet group.
    await withFixture(async (fix) => {
      const chatId = "-1002100004";
      await bindNamedCompanion(fix, chatId);

      const withCtx = await dispatchUpdate(fix.pool, msg(chatId, "פאם, מה השעה?", "group"),
        undefined, undefined, {}, { groupContext: new GroupContext() });
      const without = await dispatchUpdate(fix.pool, msg(chatId, "פאם, מה השעה?", "group"));

      assert.equal(withCtx.kind, "to_gateway");
      assert.deepEqual(
        (withCtx as { event?: { text?: string } }).event?.text,
        (without as { event?: { text?: string } }).event?.text,
        "no context means no change at all",
      );
    });
  });

  test("the reply-capture window stays the ONE exception, and does not become two", async () => {
    // #122's window is the only path by which an unaddressed message is
    // answered. R11 must not create a second one, and must not disable this.
    await withFixture(async (fix) => {
      const chatId = "-1002100005";
      await bindNamedCompanion(fix, chatId);
      await setCompanionExpectsReply(fix.pool, chatId, true);
      const ctx = new GroupContext();

      const captured = await dispatchUpdate(fix.pool, msg(chatId, "יום שישי מתאים לנו", "group"),
        undefined, undefined, {}, { groupContext: ctx });
      assert.equal(captured.kind, "to_gateway", "the open window still captures, as before");

      // Another member: the sender of the captured message is the assistant's
      // conversation partner from here on (2026-10-16), which is its own window.
      const next = await dispatchUpdate(fix.pool, {
        update_id: 2,
        message: { message_id: 8, from: { id: 888, first_name: "Noa" }, chat: { id: chatId, type: "group" }, text: "ומי נוהג?" },
      }, undefined, undefined, {}, { groupContext: ctx });
      assert.deepEqual(next, { kind: "ignore", reason: "NOT_ADDRESSED" },
        "one-shot still means one-shot — context does not extend it");
      assert.equal(ctx.take(chatId).length, 1, "the ignored one was retained instead");
    });
  });
});

// #179 (core): an EXISTING companion that is unreachable (gateway stopped or
// restarting) is an outage, not a first install. The family group is not told
// about it unless it addresses the assistant, and then only once in a while.
describe("dispatchUpdate — a companion that is down", () => {
  const BOT = { username: "KineraryTestBot", id: "7000000001" };
  const GROUP = "-1008880001";
  const down = { canReachProfile: () => false };

  function groupMsg(text: string, extra: Record<string, unknown> = {}): TelegramUpdate {
    return {
      update_id: 2,
      message: {
        message_id: 11,
        from: { id: 555, first_name: "Noa" },
        chat: { id: GROUP, type: "supergroup" },
        text,
        ...extra,
      },
    } as TelegramUpdate;
  }

  /** A companion the organizer was told is up (its `companion_ready` message was delivered). */
  async function announceCompanion(fix: Fixture): Promise<void> {
    await fix.pool.query(
      `INSERT INTO control_plane.notification_outbox
         (id, trip_id, kind, recipient, payload, signup_request_id, notification_type, adapter, state, sent_at)
       VALUES ('nob_' || md5(random()::text), $1, 'companion_ready', '700000000', '{}'::jsonb, NULL, 'companion_ready', 'provisioner', 'sent', now())`,
      [fix.tripId],
    );
  }

  async function bindDown(fix: Fixture, chatId: string, language = "en"): Promise<void> {
    await announceCompanion(fix);
    await bindCompanion(fix, chatId, "companion-down");
    await fix.pool.query(
      "UPDATE control_plane.trips SET assistant_names = $2, companion_intro = $3 WHERE id = $1",
      [fix.tripId, ["Rio"], JSON.stringify({ assistant_name: "Rio", language })],
    );
  }

  const answered = (d: { kind: string }) => d.kind === "reply";

  test("an unaddressed group message gets no reply at all", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      await bindDown(fix, GROUP);
      const limiter = new OutageNoticeLimiter();
      const d = await dispatchUpdate(fix.pool, groupMsg("what time is dinner?"), undefined, () => {}, BOT, { ...down, outageNotices: limiter });
      assert.equal(d.kind, "ignore");
      assert.equal(d.kind === "ignore" && d.reason, "NOT_ADDRESSED");
    });
  });

  test("addressed by name, by @mention or by replying: one generic line, then nothing inside the window", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      await bindDown(fix, GROUP);
      const limiter = new OutageNoticeLimiter();
      const opts = { ...down, outageNotices: limiter };
      const first = await dispatchUpdate(fix.pool, groupMsg("Rio, what time is dinner?"), undefined, () => {}, BOT, opts);
      assert.equal(first.kind === "reply" && first.reply.text, uiString("companionUnavailable", "en"));
      assert.doesNotMatch(first.kind === "reply" ? first.reply.text : "", /finishing/i);
      const second = await dispatchUpdate(fix.pool, groupMsg("@KineraryTestBot hello?"), undefined, () => {}, BOT, opts);
      assert.equal(answered(second), false, "a second addressed message inside the window is not answered");
      assert.equal(second.kind === "ignore" && second.reason, "COMPANION_UNAVAILABLE_NOTICE_LIMITED");
      const third = await dispatchUpdate(
        fix.pool,
        groupMsg("and now?", { reply_to_message: { message_id: 3, from: { id: 7000000001, is_bot: true } } }),
        undefined, () => {}, BOT, opts,
      );
      assert.equal(answered(third), false);
      // Another chat has its own window, and a later time re-opens this one.
      let clock = 0;
      const timed = new OutageNoticeLimiter({ now: () => clock });
      assert.equal(timed.allow(GROUP), true);
      assert.equal(timed.allow(GROUP), false);
      clock += 10 * 60 * 1000 + 1;
      assert.equal(timed.allow(GROUP), true);
      assert.equal(timed.allow("other-chat"), true);
    });
  });

  test("addressed by @mention or by reply alone gets the line too", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      await bindDown(fix, GROUP);
      const mention = await dispatchUpdate(fix.pool, groupMsg("@KineraryTestBot hello?"), undefined, () => {}, BOT, { ...down, outageNotices: new OutageNoticeLimiter() });
      assert.equal(answered(mention), true);
      const replied = await dispatchUpdate(
        fix.pool,
        groupMsg("and now?", { reply_to_message: { message_id: 3, from: { id: 7000000001, is_bot: true } } }),
        undefined, () => {}, BOT, { ...down, outageNotices: new OutageNoticeLimiter() },
      );
      assert.equal(answered(replied), true);
    });
  });

  test("a DM is still answered, with the generic wording, every time", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      await bindDown(fix, "700000888");
      const opts = { ...down, outageNotices: new OutageNoticeLimiter() };
      for (let i = 0; i < 2; i += 1) {
        const d = await dispatchUpdate(fix.pool, msg("700000888", "מתי הטיסה?"), undefined, () => {}, BOT, opts);
        assert.equal(d.kind === "reply" && d.reply.text, uiString("companionUnavailable", "en"));
      }
    });
  });

  test("the generic line has a Hebrew form, chosen by the trip's language", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      await bindDown(fix, "700000889", "he");
      const d = await dispatchUpdate(fix.pool, msg("700000889", "שלום"), undefined, () => {}, BOT, { ...down, outageNotices: new OutageNoticeLimiter() });
      assert.equal(d.kind === "reply" && d.reply.text, uiString("companionUnavailable", "he"));
      assert.notEqual(uiString("companionUnavailable", "he"), uiString("companionUnavailable", "en"));
    });
  });

  test("first install keeps its honest wording, in a DM and in a group, addressed or not", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      await bindCompanion(fix, GROUP, null);
      const opts = { ...down, outageNotices: new OutageNoticeLimiter() };
      const g = await dispatchUpdate(fix.pool, groupMsg("what time is dinner?"), undefined, () => {}, BOT, opts);
      assert.equal(g.kind === "reply" && g.reply.text, DEFAULT_STRINGS.companionPending);
      await bindCompanion(fix, "700000890", null);
      const dm = await dispatchUpdate(fix.pool, msg("700000890", "hi"), undefined, () => {}, BOT, opts);
      assert.equal(dm.kind === "reply" && dm.reply.text, DEFAULT_STRINGS.companionPending);
    });
  });

  test("a profile stamped but never announced up keeps the honest wording: DM, group addressed, group unaddressed", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      await bindCompanion(fix, GROUP, "companion-new");
      await bindCompanion(fix, "700000891", "companion-new");
      await fix.pool.query("UPDATE control_plane.trips SET assistant_names = $2 WHERE id = $1", [fix.tripId, ["Rio"]]);
      const opts = { ...down, outageNotices: new OutageNoticeLimiter() };
      const cases: [string, TelegramUpdate][] = [
        ["DM", msg("700000891", "hi")],
        ["group, addressed", groupMsg("Rio, dinner?")],
        ["group, unaddressed", groupMsg("what time is dinner?")],
      ];
      for (const [label, update] of cases) {
        const d = await dispatchUpdate(fix.pool, update, undefined, () => {}, BOT, opts);
        assert.equal(d.kind === "reply" && d.reply.text, DEFAULT_STRINGS.companionPending, label);
      }
    });
  });

  test("an unaddressed group message during an outage is still counted as chatter; an addressed one as a lost turn", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      await bindDown(fix, GROUP);
      const opts = { ...down, outageNotices: new OutageNoticeLimiter(), assistantEvents: true };
      const quiet = await dispatchUpdate(fix.pool, groupMsg("what time is dinner?"), undefined, () => {}, BOT, opts);
      assert.equal(quiet.kind, "ignore");
      assert.equal(quiet.kind === "ignore" && quiet.analytics?.triggerType, "not_addressed");
      const lost = await dispatchUpdate(fix.pool, groupMsg("Rio, dinner?"), undefined, () => {}, BOT, opts);
      assert.equal(lost.kind === "reply" && lost.analytics !== undefined, true);
    });
  });
});

describe("explicit addressing and reactions through dispatchUpdate (staging run 2026-10-17)", { skip: SKIP }, () => {
  const BOT = { username: "Tripinterviewer_bot", id: "7000000001" };
  const DROR = 777;
  const NOA = 555;
  const text = (d: { kind: string }) => (d as { event?: { text?: string } }).event?.text ?? "";
  const explicitOf = (d: { kind: string }) => (d as { explicit?: boolean }).explicit === true;

  function from(chatId: string, body: string, fromId: number, extra: Record<string, unknown> = {}): TelegramUpdate {
    return {
      update_id: 3,
      message: {
        message_id: 9,
        from: { id: fromId, first_name: fromId === DROR ? "Dror" : "Noa" },
        chat: { id: chatId, type: "supergroup" },
        text: body,
        ...extra,
      },
    } as TelegramUpdate;
  }
  const replyTo = (body: string) => ({ reply_to_message: { message_id: 3, text: body, from: { id: 7000000001, is_bot: true } } });

  async function bind(fix: Fixture, chatId: string): Promise<void> {
    await bindCompanion(fix, chatId, "companion-colmar");
    await fix.pool.query("UPDATE control_plane.trips SET assistant_names = $2 WHERE id = $1", [fix.tripId, ["Liv"]]);
  }
  const dispatch = (fix: Fixture, update: TelegramUpdate, lines: string[] = [], options: Record<string, unknown> = {}) =>
    dispatchUpdate(fix.pool, update, undefined, (l) => lines.push(l), BOT, options);

  test("an @mention of the bot, the assistant's name, and a reply to it are explicit: marked, with the handle, and flagged for the connector", async () => {
    await withFixture(async (fix) => {
      const chat = "-1004000001";
      await bind(fix, chat);
      const mention = await dispatch(fix, from(chat, "@Tripinterviewer_bot איפה המלון ביחס למרכז העיר?", DROR));
      assert.equal(mention.kind, "to_gateway");
      assert.ok(text(mention).startsWith(addressedMark(BOT.username)), "marked");
      assert.ok(text(mention).includes("@Tripinterviewer_bot"), "the mark teaches the companion its handle");
      assert.ok(text(mention).endsWith("איפה המלון ביחס למרכז העיר?"), "the words are untouched");
      assert.ok(explicitOf(mention));

      const named = await dispatch(fix, from(chat, "Liv what time is checkout", NOA));
      assert.ok(text(named).startsWith(addressedMark(BOT.username)));
      assert.ok(explicitOf(named));

      const reply = await dispatch(fix, from(chat, "and the other one", DROR, replyTo("The pool closes at ten.")));
      assert.ok(text(reply).startsWith(addressedMark(BOT.username)));
      assert.ok(explicitOf(reply));
    });
  });

  test("the addressed mark forbids the sentinel, carries the handle, and invents none when the bot's is unknown", () => {
    assert.ok(addressedMark("Some_bot").startsWith("[addressed to you directly"));
    assert.ok(addressedMark("Some_bot").includes(`Never reply with ${SILENCE_SENTINEL}`));
    assert.ok(addressedMark("Some_bot").includes("@Some_bot"));
    assert.ok(!addressedMark().includes("@"), "no handle, none invented");
    assert.equal(addressedMark("a] b [c\nd"), addressedMark("abcd"), "only handle characters survive into the prompt");
  });

  test("the window, the judge and the '?' window never mark a message explicit", async () => {
    await withFixture(async (fix) => {
      const chat = "-1004000002";
      await bind(fix, chat);
      await dispatch(fix, from(chat, "Liv hello", DROR));
      const windowOnly = await dispatch(fix, from(chat, "and what about Saturday", DROR));
      assert.ok(text(windowOnly).startsWith(conversationMark()));
      assert.ok(!text(windowOnly).includes("[addressed to you directly"));
      assert.equal(explicitOf(windowOnly), false);

      await setCompanionExpectsReply(fix.pool, chat, true);
      const answer = await dispatch(fix, from(chat, "Friday works", NOA));
      assert.equal(text(answer), `${windowAnswerMark()}\n\n${senderNotLinkedLine()}\nFriday works`, "the '?' window answer is marked, but not as an explicit address");
      assert.equal(explicitOf(answer), false);
    });
  });

  test("a DM is never marked", async () => {
    await withFixture(async (fix) => {
      const chat = "5550001";
      await bindCompanion(fix, chat, "companion-colmar");
      const dm = await dispatch(fix, { update_id: 4, message: { message_id: 1, from: { id: DROR, first_name: "Dror" }, chat: { id: chat, type: "private" }, text: "hi" } } as TelegramUpdate);
      assert.equal(text(dm), `${senderNotLinkedLine()}\nhi`, "no mark: only the relay's line for a sender nobody placed");
      assert.equal(explicitOf(dm), false);
    });
  });

  test("an overheard block leads, then the addressed mark, then the message", async () => {
    await withFixture(async (fix) => {
      const chat = "-1004000003";
      await bind(fix, chat);
      const ctx = new GroupContext();
      ctx.hold(chat, "Someone", "we should leave early");
      const out = text(await dispatch(fix, from(chat, "Liv, thoughts?", DROR), [], { groupContext: ctx }));
      assert.ok(out.startsWith("[overheard in the group"));
      assert.ok(out.indexOf(addressedMark(BOT.username)) > out.indexOf("[end of overheard]"));
      assert.ok(out.endsWith("Liv, thoughts?"));
    });
  });

  test("emoji-only with no question pending: the conversation window does not forward it", async () => {
    await withFixture(async (fix) => {
      const chat = "-1004000004";
      await bind(fix, chat);
      await dispatch(fix, from(chat, "Liv hello", DROR));
      const lines: string[] = [];
      const ctx = new GroupContext();
      for (const reaction of ["😂", "👍", "!!!", "?", "🙏🙏"]) {
        assert.deepEqual(await dispatch(fix, from(chat, reaction, DROR), lines, { groupContext: ctx }), { kind: "ignore", reason: "NOT_ADDRESSED" }, reaction);
      }
      assert.equal(ctx.take(chat).length, 0, "and reactions are not kept as overheard background either");
      assert.ok(lines.some((l) => l.includes("trip_bot.reaction_not_forwarded")));
      assert.ok(!lines.some((l) => l.includes("trip_bot.conversation_window_hit")));
      assert.equal((await dispatch(fix, from(chat, "and Saturday", DROR))).kind, "to_gateway", "words still ride the window");
      assert.equal((await dispatch(fix, from(chat, "👍 sounds good", DROR))).kind, "to_gateway", "an emoji WITH words is a message");
    });
  });

  test("emoji-only after a question the assistant asked (the '?' window is open) is the answer: forwarded, window consumed, told what it answers", async () => {
    await withFixture(async (fix) => {
      const chat = "-1004000005";
      await bind(fix, chat);
      await setCompanionExpectsReply(fix.pool, chat, true); // "לעדכן את האתר?"
      const lines: string[] = [];
      const yes = await dispatch(fix, from(chat, "👍", DROR), lines);
      assert.equal(yes.kind, "to_gateway");
      assert.ok(lines.some((l) => l.includes("trip_bot.reply_window_hit")));
      assert.ok(text(yes).startsWith(reactionAnswerMark()));
      assert.ok(text(yes).endsWith("👍"));
      assert.equal(explicitOf(yes), false, "not a by-name address: silence stays allowed");
      // One shot: the next bare emoji finds no question pending.
      assert.deepEqual(await dispatch(fix, from(chat, "👍", NOA)), { kind: "ignore", reason: "NOT_ADDRESSED" });
    });
  });

  test("emoji-only inside the conversation window while a question is pending is forwarded (the question window answers it)", async () => {
    await withFixture(async (fix) => {
      const chat = "-1004000010";
      await bind(fix, chat);
      await dispatch(fix, from(chat, "Liv, can you update the site", DROR)); // Dror is in the conversation
      await setCompanionExpectsReply(fix.pool, chat, true); // "Should I update the website?"
      assert.equal((await dispatch(fix, from(chat, "👍", DROR))).kind, "to_gateway");
    });
  });

  test("emoji-only after a STATEMENT is ignored", async () => {
    await withFixture(async (fix) => {
      const chat = "-1004000006";
      await bind(fix, chat);
      await setCompanionExpectsReply(fix.pool, chat, true);
      await setCompanionExpectsReply(fix.pool, chat, false); // the assistant's next send was a statement
      assert.deepEqual(await dispatch(fix, from(chat, "👍", DROR)), { kind: "ignore", reason: "NOT_ADDRESSED" });
    });
  });

  test("an emoji-only Telegram reply to an assistant message that ended in a question is explicit; to a statement it is ignored", async () => {
    await withFixture(async (fix) => {
      const chat = "-1004000007";
      await bind(fix, chat);
      const yes = await dispatch(fix, from(chat, "👍", DROR, replyTo("לעדכן את האתר?")));
      assert.equal(yes.kind, "to_gateway");
      assert.ok(text(yes).startsWith(addressedMark(BOT.username)));
      assert.ok(explicitOf(yes));
      const ack = await dispatch(fix, from(chat, "👍", DROR, replyTo("עדכנתי את האתר.")));
      assert.deepEqual(ack, { kind: "ignore", reason: "NOT_ADDRESSED" }, "a thumbs-up to a statement is a reaction");
    });
  });

  test("a photo with no caption replying to the assistant is not a reaction", async () => {
    await withFixture(async (fix) => {
      const chat = "-1004000008";
      await bind(fix, chat);
      const photo = {
        update_id: 5,
        message: {
          message_id: 12, from: { id: DROR, first_name: "Dror" }, chat: { id: chat, type: "supergroup" },
          photo: [{ file_id: "p1", width: 10, height: 10 }], ...replyTo("Send me the voucher"),
        },
      } as TelegramUpdate;
      assert.equal((await dispatch(fix, photo)).kind, "to_gateway");
    });
  });

  test("a trip opted out of reply capture: an emoji after a '?' is not an answer, explicit address still works", async () => {
    await withFixture(async (fix) => {
      const chat = "-1004000009";
      await bind(fix, chat);
      await fix.pool.query("UPDATE control_plane.trips SET companion_reply_capture_enabled = false WHERE id = $1", [fix.tripId]);
      await setCompanionExpectsReply(fix.pool, chat, true);
      assert.deepEqual(await dispatch(fix, from(chat, "👍", DROR)), { kind: "ignore", reason: "NOT_ADDRESSED" });
      assert.equal((await dispatch(fix, from(chat, "Liv hi", DROR))).kind, "to_gateway");
    });
  });
});

describe("/group hands over the full add-to-group link, the same one the greeting sends", () => {
  const BOT = { id: "8463178587", username: "Kinerary_bot" };
  const tokenIn = (followUp: string | undefined): string => {
    const m = /^\/group (\S+)$/.exec(followUp ?? "");
    assert.ok(m, "the follow-up is still the copyable /group line");
    return m![1];
  };

  test("an organizer's /group reply carries the link built by groupAddUrl with the issued token, and keeps its text", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      const dm = "700000901";
      await bindCompanion(fix, dm, "companion-japan");
      await makeOrganizer(fix);
      const decision = await dispatchUpdate(fix.pool, msg(dm, "/group"), undefined, () => {}, BOT);
      assert.equal(decision.kind, "group_intro");
      if (decision.kind !== "group_intro") return;
      const token = tokenIn(decision.followUp);
      const url = groupAddUrl(BOT.username, token);
      assert.equal(url, `https://t.me/Kinerary_bot?startgroup=${token}&admin=change_info+pin_messages+invite_users`);
      assert.ok(url && decision.text.includes(url), "the reply contains the full link");
      // The existing instructions are untouched, and the link is added after them.
      assert.ok(decision.text.startsWith(DEFAULT_STRINGS.groupTokenIssued(token)));
      assert.equal(decision.pin, false);
      // The greeting builds the SAME link for the same token and handle: one builder, not a copy.
      const greeting = organizerIntroText({
        assistantName: "Rio", tripTitle: null, siteUrl: "https://x.example", language: "en",
        botUsername: BOT.username, groupBindingToken: token,
      });
      assert.ok(url && greeting.includes(url));
    });
  });

  test("a Hebrew trip gets the link line in Hebrew, with the same URL", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      const dm = "700000902";
      await bindCompanion(fix, dm, "companion-japan");
      await makeOrganizer(fix);
      await fix.pool.query(
        "UPDATE control_plane.trips SET companion_intro = $2::jsonb WHERE id = $1",
        [fix.tripId, JSON.stringify({ assistant_name: "יפו", language: "he" })],
      );
      const decision = await dispatchUpdate(fix.pool, msg(dm, "/group"), undefined, () => {}, BOT);
      assert.equal(decision.kind, "group_intro");
      if (decision.kind !== "group_intro") return;
      const token = tokenIn(decision.followUp);
      const url = groupAddUrl(BOT.username, token)!;
      assert.ok(decision.text.includes(groupAddLinkLine("he", url)));
      assert.ok(decision.text.startsWith(DEFAULT_STRINGS.groupTokenIssued(token)));
    });
  });

  test("with no bot handle the reply is the old one and the gap is logged, not silent", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      const dm = "700000903";
      await bindCompanion(fix, dm, "companion-japan");
      await makeOrganizer(fix);
      const lines: string[] = [];
      const decision = await dispatchUpdate(fix.pool, msg(dm, "/group"), undefined, (l) => lines.push(l), {});
      assert.equal(decision.kind, "group_intro");
      if (decision.kind !== "group_intro") return;
      const token = tokenIn(decision.followUp);
      assert.equal(decision.text, DEFAULT_STRINGS.groupTokenIssued(token));
      assert.ok(lines.some((l) => l.includes("trip_bot.group_link_unavailable")));
    });
  });

  test("the refusals are unchanged: a group chat and an unbound chat get the same sentence and no link", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      await bindCompanion(fix, "-1002000901", "companion-japan");
      const inGroup = await dispatchUpdate(fix.pool, msg("-1002000901", "/group", "supergroup"), undefined, () => {}, BOT);
      assert.deepEqual(inGroup, { kind: "reply", reply: { chatId: "-1002000901", text: DEFAULT_STRINGS.groupTokenUnavailable } });
      const unbound = await dispatchUpdate(fix.pool, msg("700000999", "/group"), undefined, () => {}, BOT);
      assert.deepEqual(unbound, { kind: "reply", reply: { chatId: "700000999", text: DEFAULT_STRINGS.groupTokenUnavailable } });
      // Nobody got a token out of either.
      const rows = await fix.pool.query("SELECT 1 FROM control_plane.telegram_group_binding_tokens WHERE trip_id = $1", [fix.tripId]);
      assert.equal(rows.rowCount, 0);
    });
  });

  test("only the trip's organizer gets a code: a member's DM on a companion route is refused, with no token and no link", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      const dm = "700000904";
      await bindCompanion(fix, dm, "companion-japan");
      // 777 is on the trip as a participant, not an organizer.
      await fix.pool.query(
        `INSERT INTO control_plane.trip_person_links
           (id, trip_id, telegram_user_id, participant_username, display_name, role, verified_via)
         VALUES ('tpl_' || md5(random()::text), $1, '777', 'member1', 'Dror', 'participant', 'interview_chat')`,
        [fix.tripId],
      );
      for (const text of ["/group", "/bind"]) {
        const decision = await dispatchUpdate(fix.pool, msg(dm, text), undefined, () => {}, BOT);
        assert.deepEqual(decision, { kind: "reply", reply: { chatId: dm, text: DEFAULT_STRINGS.groupTokenUnavailable } });
      }
      const rows = await fix.pool.query("SELECT 1 FROM control_plane.telegram_group_binding_tokens WHERE trip_id = $1", [fix.tripId]);
      assert.equal(rows.rowCount, 0);
    });
  });

  test("a sender the trip does not know at all is refused the same way", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      const dm = "700000905";
      await bindCompanion(fix, dm, "companion-japan");
      const decision = await dispatchUpdate(fix.pool, msg(dm, "/group"), undefined, () => {}, BOT);
      assert.deepEqual(decision, { kind: "reply", reply: { chatId: dm, text: DEFAULT_STRINGS.groupTokenUnavailable } });
      const rows = await fix.pool.query("SELECT 1 FROM control_plane.telegram_group_binding_tokens WHERE trip_id = $1", [fix.tripId]);
      assert.equal(rows.rowCount, 0);
    });
  });

  test("an organizer whose Telegram link was unlinked (demoted) is refused, and a relink restores /group", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      const dm = "700000906";
      await bindCompanion(fix, dm, "companion-japan");
      await makeOrganizer(fix);
      const digest = digestTelegramId("777");
      await fix.pool.query(
        `INSERT INTO control_plane.telegram_organizer_trip_links
           (id, user_id, trip_id, telegram_subject_digest, verified_via, revoked_at, revoked_reason)
         VALUES ('otl_revoked12345678', $1, $2, $3, 'enrollment_redemption', now(), 'owner_unlinked')`,
        [fix.userId, fix.tripId, digest],
      );
      const demoted = await dispatchUpdate(fix.pool, msg(dm, "/group"), undefined, () => {}, BOT);
      assert.deepEqual(demoted, { kind: "reply", reply: { chatId: dm, text: DEFAULT_STRINGS.groupTokenUnavailable } });
      const none = await fix.pool.query("SELECT 1 FROM control_plane.telegram_group_binding_tokens WHERE trip_id = $1", [fix.tripId]);
      assert.equal(none.rowCount, 0);

      // A live link (a relink from the dashboard) lifts the override.
      await fix.pool.query(
        `INSERT INTO control_plane.telegram_organizer_trip_links
           (id, user_id, trip_id, telegram_subject_digest, verified_via)
         VALUES ('otl_relinked12345678', $1, $2, $3, 'dashboard_link_token')`,
        [fix.userId, fix.tripId, digest],
      );
      const back = await dispatchUpdate(fix.pool, msg(dm, "/group"), undefined, () => {}, BOT);
      assert.equal(back.kind, "group_intro");
    });
  });
});
