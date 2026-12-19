import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { applyMigrations } from "../src/migrations.js";
import { issueEnrollment } from "../src/enrollment.js";
import { startFromDeepLink } from "../src/chat-router.js";
import { uiString } from "../src/intake-copy.js";
import { dispatchUpdate, DEFAULT_STRINGS, type DispatchDecision } from "../src/relay/dispatch.js";
import { GroupContext } from "../src/relay/group-context.js";
import { addressedMark, senderNotLinkedLine } from "../src/relay/stay-silent.js";
import type { TelegramUpdate } from "../src/relay/normalize.js";
import { testDatabaseUrl, testPool } from "./support/test-database.js";

// `/new` on a chat bound to a trip is the one command the relay hands to the companion's gateway (start-fresh.ts). The wire
// text is asserted EXACTLY: Hermes reads a command only at the very start of the text, so a prefix would turn the reset into
// a sentence the model answers while the conversation goes on. These tests prove what the relay sends; that Hermes then
// resets the session is Hermes's own handler, exercised on the staging companion, not here.

const SKIP = !testDatabaseUrl();
const migrationsDir = fileURLToPath(new URL("../../db/migrations/", import.meta.url));
const BOT = { id: "8463178587", username: "Kinerary_bot" };
const id = (prefix: string) => `${prefix}_${randomBytes(16).toString("hex")}`;

interface Fixture { pool: pg.Pool; tripId: string; userId: string }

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
    const userId = id("user");
    const tripId = id("trip");
    await pool.query("INSERT INTO control_plane.users(id, status, display_name) VALUES ($1, 'active', 'Owner')", [userId]);
    await pool.query("INSERT INTO control_plane.trips(id, slug, lifecycle_state) VALUES ($1, $2, 'ready_private')", [tripId, tripId.replace(/_/g, "-")]);
    await pool.query(
      "INSERT INTO control_plane.trip_memberships(id, trip_id, user_id, role, status) VALUES ($1, $2, $3, 'owner', 'active')",
      [id("memb"), tripId, userId],
    );
    await pool.query(
      "UPDATE control_plane.trips SET companion_intro = $2::jsonb, assistant_names = $3 WHERE id = $1",
      [tripId, JSON.stringify({ assistant_name: "Rio", trip_title: "Japan 2026", private_url: "https://japan-2026.example", language: "en" }), ["Rio", "ריו"]],
    );
    await fn({ pool, tripId, userId });
  } finally {
    await pool.end();
  }
}

async function bind(pool: pg.Pool, chatId: string, tripId: string, profile: string | null = "companion-japan"): Promise<void> {
  await pool.query(
    "INSERT INTO control_plane.telegram_chat_bindings(id, chat_id, trip_id, hermes_profile) VALUES ($1, $2, $3, $4)",
    [id("tcb"), chatId, tripId, profile],
  );
}

function say(chatId: string, text: string, opts: { type?: string; fromId?: number; replyToBot?: boolean; photo?: boolean } = {}): TelegramUpdate {
  const isDm = (opts.type ?? "supergroup") === "private";
  return {
    update_id: 5,
    message: {
      message_id: 12,
      from: { id: opts.fromId ?? 778, first_name: "Dana" },
      chat: { id: chatId, type: opts.type ?? (isDm ? "private" : "supergroup") },
      ...(opts.photo ? { caption: text, photo: [{ file_id: "f1", file_unique_id: "u1", width: 10, height: 10 }] } : { text }),
      ...(opts.replyToBot ? { reply_to_message: { message_id: 3, from: { id: Number(BOT.id), is_bot: true }, text: "hi" } } : {}),
    },
  } as TelegramUpdate;
}

const dispatch = (pool: pg.Pool, update: TelegramUpdate, options = {}, log: (line: string) => void = () => {}) =>
  dispatchUpdate(pool, update, DEFAULT_STRINGS, log, BOT, options);

function wireText(decision: DispatchDecision): string | null {
  return decision.kind === "to_gateway" ? decision.event.text : null;
}

describe("/new on a chat bound to a trip is forwarded to the companion, bare", { skip: SKIP }, () => {
  test("a private chat: /new, /reset and the argument forms all reach the gateway as exactly /new, on the trip's profile", async () => {
    await withFixture(async (fix) => {
      await bind(fix.pool, "700000901", fix.tripId);
      for (const command of ["/new", "/NEW", "/reset", "/new my fresh start", "/new@Kinerary_bot", "  /new  "]) {
        const decision = await dispatch(fix.pool, say("700000901", command, { type: "private" }));
        assert.equal(decision.kind, "to_gateway", `${command} must reach the gateway`);
        if (decision.kind !== "to_gateway") return;
        assert.equal(decision.event.text, "/new", `${command} goes out as exactly /new`);
        assert.equal(decision.event.source.profile, "companion-japan");
        assert.equal(decision.event.source.chat_type, "dm");
        assert.equal(decision.event.source.user_id, "778", "the sender is on the wire: Hermes keys a session by it");
      }
    });
  });

  test("a group: /new reaches the gateway bare, with the sender on the wire and NO mark, overheard block or addressing text", async () => {
    await withFixture(async (fix) => {
      await bind(fix.pool, "-1002000901", fix.tripId);
      const groupContext = new GroupContext();
      groupContext.hold("-1002000901", "Noa", "should we book the 9am train?");
      for (const command of ["/new", "/new@Kinerary_bot", "/reset@Kinerary_bot", "Rio /new", "@Kinerary_bot /new"]) {
        const decision = await dispatch(fix.pool, say("-1002000901", command), { groupContext });
        assert.equal(decision.kind, "to_gateway", `${command} must reach the gateway`);
        if (decision.kind !== "to_gateway") return;
        assert.equal(decision.event.text, "/new", `${command} goes out as exactly /new`);
        assert.equal(decision.event.source.chat_type, "group");
        assert.equal(decision.event.source.user_id, "778", "a group session is per sender: the sender must be named");
        assert.equal(decision.explicit, undefined, "no addressed mark");
      }
      // The reset did not spend the group's overheard context: the next real question still carries it.
      const next = await dispatch(fix.pool, say("-1002000901", "Rio, what time is the train?"), { groupContext });
      assert.equal(next.kind, "to_gateway");
      if (next.kind !== "to_gateway") return;
      assert.match(next.event.text, /should we book the 9am train/);
      // And an ordinary addressed turn DOES carry the gate's mark - so the bare /new above is the reset's doing, not a gate that marks nothing.
      assert.ok(next.event.text.startsWith(addressedMark("Kinerary_bot")) || next.event.text.includes(addressedMark("Kinerary_bot")));
    });
  });

  test("a command addressed to ANOTHER bot is not ours: nothing is forwarded", async () => {
    await withFixture(async (fix) => {
      await bind(fix.pool, "-1002000902", fix.tripId);
      for (const command of ["/new@SomeOtherBot", "/reset@SomeOtherBot please"]) {
        const decision = await dispatch(fix.pool, say("-1002000902", command));
        assert.notEqual(decision.kind, "to_gateway", `${command} is another bot's`);
      }
    });
  });

  test("other Hermes commands are still refused, /new beside them or not", async () => {
    await withFixture(async (fix) => {
      await bind(fix.pool, "700000903", fix.tripId);
      for (const command of ["/help", "/model gpt-5", "/sethome", "/newish", "/clear", "/retry"]) {
        const decision = await dispatch(fix.pool, say("700000903", command, { type: "private" }));
        assert.equal(decision.kind, "reply", `${command} must not reach a gateway`);
      }
    });
  });

  test("a /new with a file attached is a photo with a caption, not a command", async () => {
    await withFixture(async (fix) => {
      await bind(fix.pool, "700000904", fix.tripId);
      const decision = await dispatch(fix.pool, say("700000904", "/new", { type: "private", photo: true }));
      assert.notEqual(wireText(decision), "/new");
    });
  });
});

describe("the plain words for it - a closed list, addressed to the assistant", { skip: SKIP }, () => {
  test("a DM needs no name: English and Hebrew phrases go out as exactly /new", async () => {
    await withFixture(async (fix) => {
      await bind(fix.pool, "700000911", fix.tripId);
      for (const words of ["start fresh", "Forget this conversation", "please start over", "שיחה חדשה", "תתחיל שיחה חדשה בבקשה", "תשכח את השיחה"]) {
        const decision = await dispatch(fix.pool, say("700000911", words, { type: "private" }));
        assert.equal(wireText(decision), "/new", words);
      }
    });
  });

  test("in a group the message must address the assistant: by name, by @mention, or by replying to it", async () => {
    await withFixture(async (fix) => {
      await bind(fix.pool, "-1002000911", fix.tripId);
      const unaddressed = await dispatch(fix.pool, say("-1002000911", "start fresh"));
      assert.notEqual(wireText(unaddressed), "/new", "family chatter is not a reset");
      for (const [text, replyToBot] of [["Rio, start fresh", false], ["@Kinerary_bot new conversation", false], ["start over", true], ["ריו, שיחה חדשה", false]] as const) {
        const decision = await dispatch(fix.pool, say("-1002000911", text, { replyToBot }));
        assert.equal(wireText(decision), "/new", text);
        if (decision.kind === "to_gateway") assert.equal(decision.explicit, undefined);
      }
    });
  });

  test("near misses are ordinary text and go to the companion unchanged", async () => {
    await withFixture(async (fix) => {
      await bind(fix.pool, "700000912", fix.tripId);
      for (const words of ["מההתחלה", "go through the plan from the beginning", "I want to start a new conversation with the hotel", "forget it"]) {
        const decision = await dispatch(fix.pool, say("700000912", words, { type: "private" }));
        assert.equal(wireText(decision), `${senderNotLinkedLine()}\n${words}`, words);
      }
    });
  });
});

describe("/new is not for the interviewer, an unbound chat, or a companion that is not installed", { skip: SKIP }, () => {
  test("mid-interview it is the router's own answer, and nothing is forwarded to the interviewer", async () => {
    await withFixture(async (fix) => {
      await fix.pool.query("UPDATE control_plane.trips SET lifecycle_state = 'draft' WHERE id = $1", [fix.tripId]);
      const issued = await issueEnrollment(fix.pool, fix.userId, fix.tripId, { enrollmentTtlSeconds: 3600 });
      if (!issued.ok) throw new Error("issue failed");
      const started = await startFromDeepLink(fix.pool, "700000921", issued.token);
      assert.equal(started.kind, "started");
      for (const text of ["/new", "/reset", "/new@Kinerary_bot"]) {
        const decision = await dispatch(fix.pool, say("700000921", text, { type: "private" }), { interviewerProfile: "trip-intake" });
        assert.notEqual(decision.kind, "to_gateway", text);
        assert.notEqual(decision.kind, "interview_to_gateway", `${text} must not reach the interviewer`);
      }
      // The plain words belong to the companion. In an interview they are an ordinary answer, as they always were: never turned into /new.
      for (const text of ["start fresh", "שיחה חדשה"]) {
        const decision = await dispatch(fix.pool, say("700000921", text, { type: "private" }), { interviewerProfile: "trip-intake" });
        assert.equal(decision.kind, "interview_to_gateway", text);
        if (decision.kind === "interview_to_gateway") assert.equal(decision.event.text, text, "forwarded unchanged, as before");
      }
      const command = await dispatch(fix.pool, say("700000921", "/new", { type: "private" }), { interviewerProfile: "trip-intake" });
      assert.equal(command.kind === "reply" && command.reply.text, uiString("notMyCommand", "en"));
    });
  });

  test("an unbound chat gets today's answer, not a forward", async () => {
    await withFixture(async (fix) => {
      for (const text of ["/new", "start fresh"]) {
        const decision = await dispatch(fix.pool, say("700000922", text, { type: "private" }));
        assert.notEqual(decision.kind, "to_gateway", text);
      }
    });
  });

  test("a trip whose companion is not installed yet is not sent a reset it cannot receive", async () => {
    await withFixture(async (fix) => {
      await bind(fix.pool, "700000923", fix.tripId, null);
      const decision = await dispatch(fix.pool, say("700000923", "/new", { type: "private" }));
      assert.notEqual(decision.kind, "to_gateway");
    });
  });
});
