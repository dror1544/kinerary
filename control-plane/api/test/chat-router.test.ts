import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { applyMigrations } from "../src/migrations.js";
import { issueEnrollment } from "../src/enrollment.js";
import { confirmIntake, submitAnswer, INTAKE_QUESTIONS } from "../src/interview.js";
import { askText, uiString } from "../src/intake-copy.js";
import {
  answerCallbackData,
  callbackDataFits,
  CONFIRM_CALLBACK_DATA,
  consumeExpectsReplyWindow,
  CONVERSATION_MAX_MEMBERS,
  CONVERSATION_WINDOW_SECONDS,
  findQuestion,
  inCompanionConversation,
  KEEP_PLANNING_CALLBACK_DATA,
  openCompanionConversation,
  otherCallbackData,
  parseCallbackData,
  parseInbound,
  renderConfirmPrompt,
  renderDocumentOffer,
  renderQuestion,
  renderSuggestion,
  renderTripList,
  renewCompanionConversation,
  resolveChatRoute,
  suggestionNoCallbackData,
  suggestionYesCallbackData,
  setCompanionExpectsReply,
  startFromDeepLink,
} from "../src/chat-router.js";
import type { OrganizerTrip } from "../src/organizer-trips.js";
import { testDatabaseUrl, testPool } from "./support/test-database.js";

// ── Pure decision logic — no database required ───────────────────────────────

describe("parseInbound", () => {
  test("extracts a deep-link payload from /start", () => {
    assert.deepEqual(parseInbound("/start abc123_-XY"), { kind: "start", payload: "abc123_-XY" });
  });

  test("strips the @botusername Telegram appends in group chats", () => {
    assert.deepEqual(parseInbound("/start@kinerary_bot abc123"), { kind: "start", payload: "abc123" });
  });

  test("a bare /start is a start with no payload, not a rejection", () => {
    // The user tapped Telegram's own Start button. That is a real entry point
    // and needs its own reply, so it must stay distinguishable here.
    assert.deepEqual(parseInbound("/start"), { kind: "start", payload: null });
    assert.deepEqual(parseInbound("/start@kinerary_bot"), { kind: "start", payload: null });
  });

  test("a payload outside Telegram's deep-link alphabet is withheld, and said to be malformed", () => {
    // Withheld: nothing that cannot be a token reaches the token lookup.
    // Malformed: but it is NOT the same as arriving with no link at all. Both
    // used to report `payload: null` and nothing downstream could tell them
    // apart, so `/start <anything>` was answered "Welcome to Kinerary" — found
    // live 2026-09-18 by pasting an invalid token and being greeted, which
    // reads as though the code was accepted.
    for (const bad of ["/start not a token", "/start ../../etc/passwd", "/start tok;DROP TABLE trips"]) {
      assert.deepEqual(parseInbound(bad), { kind: "start", payload: null, malformed: true }, bad);
    }
  });

  test("a payload longer than Telegram's 64-char limit is malformed, not absent", () => {
    assert.deepEqual(parseInbound(`/start ${"a".repeat(65)}`), { kind: "start", payload: null, malformed: true });
    const atLimit = "a".repeat(64);
    assert.deepEqual(parseInbound(`/start ${atLimit}`), { kind: "start", payload: atLimit });
  });

  test("other commands are classified as commands, not text", () => {
    assert.deepEqual(parseInbound("/select"), { kind: "command", name: "select", argument: null });
    assert.deepEqual(parseInbound("/HELP"), { kind: "command", name: "help", argument: null });
  });

  test("ordinary conversation is text", () => {
    assert.deepEqual(parseInbound("  we want to go in July  "), { kind: "text", text: "we want to go in July" });
  });

  test("a message that merely mentions /start is text, not a command", () => {
    assert.deepEqual(parseInbound("what does /start do?"), { kind: "text", text: "what does /start do?" });
  });
});

describe("callback data", () => {
  test("round-trips a question/option pair", () => {
    const data = answerCallbackData("trip_type", "group_of_families");
    assert.deepEqual(parseCallbackData(data), {
      kind: "answer",
      questionId: "trip_type",
      optionId: "group_of_families",
    });
  });

  test("round-trips an Other tap without treating it as an answer", () => {
    assert.deepEqual(parseCallbackData(otherCallbackData("trip_type")), {
      kind: "other",
      questionId: "trip_type",
    });
  });

  test("recognises the confirm pair", () => {
    assert.deepEqual(parseCallbackData(CONFIRM_CALLBACK_DATA), { kind: "confirm" });
    assert.deepEqual(parseCallbackData(KEEP_PLANNING_CALLBACK_DATA), { kind: "keep_planning" });
  });

  test("rejects malformed or injected callback data", () => {
    for (const bad of ["", "a:", "a:only_one_part", "a:q:o:extra", "a:q:o'; DROP TABLE", "totally-unknown"]) {
      assert.deepEqual(parseCallbackData(bad), { kind: "unknown" }, JSON.stringify(bad));
    }
  });

  test("every real intake option fits Telegram's 64-byte callback_data limit", () => {
    // renderQuestion drops an option that would not fit, so a question whose
    // ids grew past the limit would silently lose a button. Catch it here.
    for (const question of INTAKE_QUESTIONS) {
      for (const option of question.options ?? []) {
        const data = answerCallbackData(question.id, option.id);
        assert.ok(callbackDataFits(data), `${data} exceeds 64 bytes`);
      }
    }
  });
});

describe("renderTripList — why a trip is unreachable", () => {
  const trip = (over: Partial<OrganizerTrip>): OrganizerTrip => ({
    tripId: "trip_1e35d697ca5dfd1b2a95d32181b8fc18",
    slug: "italy-2026",
    title: "Italy",
    lifecycleState: "ready_private",
    reachability: "unknown",
    unreachableReason: null,
    current: false,
    hasCompanion: true,
    ...over,
  });
  const line = (t: OrganizerTrip, language: "en" | "he"): string =>
    renderTripList([t], language).text.split("\n").find((l) => l.startsWith("•")) ?? "";

  // The owner-approved wording, pinned as literals so a reword is a deliberate
  // edit of this test and not a silent change of what families read.
  const BRIDGE_EN = "(assistant can't read the trip right now)";
  const BRIDGE_HE = "(לצערי אני לא יכול לקרוא את נתוני הטיול כרגע)";
  const SITE_EN = "(site not responding)";
  const SITE_HE = "(האתר לא מגיב)";

  test("a bridge failure says the assistant cannot read the trip, in English and Hebrew", () => {
    const t = trip({ reachability: "unreachable", unreachableReason: "TRIP_MCP_BRIDGE_FAILED" });
    assert.ok(line(t, "en").includes(BRIDGE_EN), line(t, "en"));
    assert.ok(!line(t, "en").includes(SITE_EN), "the site works; it must not be called down");
    assert.ok(line(t, "he").includes(BRIDGE_HE), line(t, "he"));
    assert.ok(!line(t, "he").includes(SITE_HE));
  });

  test("the reason literal is one the provisioner actually writes", () => {
    // The label keys off a string duplicated across Python and TypeScript. If
    // the worker renames it, this fails instead of the label silently going
    // back to "site not responding".
    const provisioner = readFileSync(
      fileURLToPath(new URL("../../worker/control_plane_worker/provisioner.py", import.meta.url)),
      "utf8",
    );
    assert.match(provisioner, /UNREACHABLE_REASONS[\s\S]*?"TRIP_MCP_BRIDGE_FAILED",\s*\}/);
  });

  test("every other unreachable reason keeps the old label", () => {
    for (const reason of ["COMPANION_INSTALL_FAILED", "NO_ORGANIZER_CHAT", "BINDING_REFUSED", "TRIP_RETIRED", "BINDING_FAILED", null]) {
      const t = trip({ reachability: "unreachable", unreachableReason: reason });
      assert.ok(line(t, "en").includes(SITE_EN), `${reason}: ${line(t, "en")}`);
      assert.ok(!line(t, "en").includes(BRIDGE_EN), `${reason}`);
      assert.ok(line(t, "he").includes(SITE_HE), `${reason}: ${line(t, "he")}`);
      assert.ok(!line(t, "he").includes(BRIDGE_HE), `${reason}`);
    }
  });

  test("a trip that is not unreachable shows no label, whatever a stale reason says", () => {
    for (const reachability of ["reachable", "unknown"]) {
      const t = trip({ reachability, unreachableReason: "TRIP_MCP_BRIDGE_FAILED" });
      for (const language of ["en", "he"] as const) {
        assert.ok(!line(t, language).includes(BRIDGE_EN) && !line(t, language).includes(BRIDGE_HE), `${reachability}/${language}`);
        assert.ok(!line(t, language).includes(SITE_EN) && !line(t, language).includes(SITE_HE), `${reachability}/${language}`);
      }
    }
  });
});

describe("renderQuestion", () => {
  const choiceQuestion = INTAKE_QUESTIONS.find((q) => q.type === "choice" && (q.options?.length ?? 0) > 0);

  test("a choice question renders one button per option", () => {
    assert.ok(choiceQuestion, "expected at least one choice question in the intake set");
    const rendered = renderQuestion(choiceQuestion);
    assert.ok(rendered.replyMarkup, "choice question should carry a keyboard");
    assert.equal(
      rendered.replyMarkup.inline_keyboard.length,
      (choiceQuestion.options?.length ?? 0) + (choiceQuestion.allowsOther ? 1 : 0),
    );
    for (const row of rendered.replyMarkup.inline_keyboard) {
      assert.equal(row.length, 1, "one option per row");
      assert.ok(callbackDataFits(row[0].callback_data));
    }
    if (choiceQuestion.allowsOther) {
      assert.ok(
        rendered.replyMarkup.inline_keyboard.flat().some((button) => button.callback_data === otherCallbackData(choiceQuestion.id)),
        "a choice that allows Other exposes a real Other button",
      );
    }
  });

  test("the options are not also echoed into the message text", () => {
    // Flagged twice in the live signup run: a list beside the buttons brings
    // back the "am I supposed to type this?" ambiguity the buttons remove.
    assert.ok(choiceQuestion);
    const rendered = renderQuestion(choiceQuestion);
    assert.equal(rendered.text, choiceQuestion.prompt);
    for (const option of choiceQuestion.options ?? []) {
      assert.ok(
        !rendered.text.includes(option.label),
        `option label "${option.label}" leaked into the message text`,
      );
    }
  });

  test("a multi-select renders toggles, ticks what is chosen, and offers Done", () => {
    // Before this the router refused multi_choice taps outright and left the
    // question to the agent, whose `clarify` cannot draw a keyboard here — so
    // dietary arrived as a numbered list with Hermes's "(Recommended)" stuck
    // on the first option (2026-09-04 run 2).
    const multi = INTAKE_QUESTIONS.find((q) => q.type === "multi_choice");
    assert.ok(multi, "expected a multi_choice question in the intake set");
    const chosen = multi.options![1]!.id;
    const rendered = renderQuestion(multi, [chosen]);
    assert.ok(rendered.replyMarkup);

    const buttons = rendered.replyMarkup.inline_keyboard.flat();
    const ticked = buttons.filter((b) => b.text.startsWith("✅"));
    assert.equal(ticked.length, 1, "exactly the chosen option is ticked");
    assert.ok(ticked[0]!.callback_data.startsWith(`t:${multi.id}:${chosen}`));
    // A toggle must never be recorded as a whole answer: `a:` would replace
    // the set with one option and silently drop every other selection.
    assert.ok(
      buttons.every((b) => !b.callback_data.startsWith(`a:${multi.id}:`)),
      "multi-select options are toggles, not answers",
    );
    assert.ok(buttons.some((b) => b.callback_data === `n:${multi.id}`), "and there is a Done");
  });

  test("optional questions carry Skip and 'That's everything'; required ones do not", () => {
    // A question with no visible way out reads as required. That is how every
    // optional question became mandatory-looking in run 2.
    // Not the one optional question asked in the essentials walk (`askAfter`): it carries Skip alone, see interview-solo-backpacking.test.ts.
    const optional = INTAKE_QUESTIONS.find((q) => !q.required && !q.askAfter && q.type === "choice");
    const required = INTAKE_QUESTIONS.find((q) => q.required && q.type === "choice");
    assert.ok(optional && required);

    const optionalButtons = renderQuestion(optional).replyMarkup!.inline_keyboard.flat();
    assert.ok(optionalButtons.some((b) => b.callback_data === `k:${optional.id}`), "Skip");
    assert.ok(optionalButtons.some((b) => b.callback_data === "c:done"), "That's everything");

    const requiredButtons = renderQuestion(required).replyMarkup!.inline_keyboard.flat();
    assert.ok(
      requiredButtons.every((b) => !b.callback_data.startsWith("k:") && b.callback_data !== "c:done"),
      "a required question offers no way past it",
    );
  });

  test("a required text question renders no keyboard, and shows organizer copy", () => {
    const textQuestion = INTAKE_QUESTIONS.find((q) => q.type === "text" && q.required);
    assert.ok(textQuestion, "expected a required text question in the intake set");
    const rendered = renderQuestion(textQuestion);
    assert.equal(rendered.replyMarkup, null, "nothing to tap on a free-text question");
    // `prompt` is the interviewer's field spec. What a person reads is `ask`.
    assert.equal(rendered.text, askText(textQuestion));
  });

  test("the interview opens by offering to read a document, in the right language", () => {
    // The router split took this away by accident: the router asks the
    // required questions itself now, so it got there first and the organizer's
    // very first message became "what date does the trip start?" — with no
    // hint that the PDF they already have would answer it (run 5).
    const he = renderDocumentOffer("he");
    assert.ok(he.text.includes("מסמך") || he.text.includes("תוכנית"), he.text);
    const buttons = he.replyMarkup!.inline_keyboard.flat();
    assert.equal(buttons.length, 1, "one way past it, and no way to answer a question yet");
    assert.equal(buttons[0]!.callback_data, "c:nodoc");
    assert.equal(buttons[0]!.text, "אין לי מסמך");

    const en = renderDocumentOffer();
    assert.notEqual(en.text, he.text, "and it is a real translation, not a fallback");
  });

  /**
   * The opening has to earn the data it is about to ask for.
   *
   * It asks for children's names, dietary needs, dates, and booking
   * confirmations with reference numbers on them. Someone handing that over is
   * owed three answers first — who is asking, what happens to what they send,
   * and what they get at the end — and for a long time the opening was one
   * line about documents, which answers none of them.
   *
   * Asserted as four claims rather than a string match, so the wording stays
   * free to improve and the promises cannot quietly go missing.
   */
  test("the opening introduces itself, says what happens to a document, and names the endgame", () => {
    for (const language of ["he", "en"] as const) {
      const { text } = renderDocumentOffer(language);

      // 1. Who is asking.
      assert.match(text, language === "he" ? /Kinerary/ : /Kinerary/, language);

      // 2. What it will ask about, and that it is a conversation, not a form.
      assert.match(text, language === "he" ? /בלי טפסים/ : /No forms/, language);

      // 3. What happens to what you send — used AND retrievable afterwards.
      //    "You can have it back" is the difference between handing something
      //    over and giving it away, and is the half most easily dropped
      //    (2026-09-13: a rewrite did drop it, on the first pass).
      assert.match(text, language === "he" ? /בחזרה בכל שלב/ : /back anytime/, language);
      assert.match(text, language === "he" ? /באתר הטיול/ : /on the trip site/, language);

      // 4. The endgame, concretely: a site AND an assistant that joins the
      //    family group. A promise of "something personalised" is not what
      //    makes someone willing to type their family into a chat window.
      assert.match(text, language === "he" ? /אתר טיול פרטי/ : /private trip website/, language);
      assert.match(text, language === "he" ? /לקבוצת המשפחה/ : /family group chat/, language);
    }
  });

  /**
   * A second trip is not a first trip, and the opening should not pretend it is.
   *
   * Someone who already has a Kinerary site and an assistant on their phone
   * does not need nine paragraphs explaining what those are. What they do need
   * is the one promise only a second trip raises — that the trip they already
   * have is not being replaced by this one — because their private chat is
   * about to start answering for the new trip, and nothing else in the
   * conversation would tell them the old one survived.
   */
  test("a returning organizer gets the shorter opening, and the promise that matters", () => {
    for (const language of ["he", "en"] as const) {
      const first = renderDocumentOffer(language, false).text;
      const again = renderDocumentOffer(language, true).text;

      assert.notEqual(again, first, `${language}: a returning organizer got the first-timer's opening`);
      assert.ok(again.length < first.length, `${language}: the returning opening is not shorter`);

      // The promise. Not a string match on a whole sentence: the wording stays
      // free to improve, the commitment does not.
      assert.match(again, language === "he" ? /הטיול הקודם שלכם/ : /previous trip/, language);
      assert.match(again, language === "he" ? /\/trips/ : /\/trips/, language);

      // Still an invitation to send what they already have — the reason the
      // opening exists at all does not change on a second trip.
      assert.match(again, language === "he" ? /שלחו לי/ : /Send me/, language);

      // The button is still the only way past it, in their language.
      const buttons = renderDocumentOffer(language, true).replyMarkup!.inline_keyboard.flat();
      assert.equal(buttons.length, 1);
      assert.equal(buttons[0]!.callback_data, "c:nodoc");
    }

    // And the two languages are real translations of each other, not a
    // fallback to English for the returning case only.
    assert.notEqual(renderDocumentOffer("he", true).text, renderDocumentOffer("en", true).text);
  });

  test("the opening does not make the same offer twice", () => {
    // The introduction already says what to send. Appending `documentOffer`
    // after it repeated the whole invitation one paragraph later, which is how
    // an opening starts reading as terms and conditions.
    const { text } = renderDocumentOffer("he");
    assert.equal(text.includes(uiString("documentOffer", "he")), false);
  });

  test("a question is drawn in the interview's language, buttons included", () => {
    // A Hebrew interview used to get Hebrew from the agent and English from
    // the router, alternating, inside the same conversation.
    const dietary = INTAKE_QUESTIONS.find((q) => q.id === "dietary")!;
    const he = renderQuestion(dietary, [], "he");
    assert.equal(he.text, askText(dietary, "he"));
    assert.notEqual(he.text, askText(dietary, "en"), "the Hebrew copy is actually different");
    const labels = he.replyMarkup!.inline_keyboard.flat().map((b) => b.text);
    assert.ok(labels.some((l) => l.includes("צמחוני")), labels.join(" | "));
    assert.ok(labels.some((l) => l.includes("סיימתי")), "Done is translated too");
    assert.ok(labels.some((l) => l.includes("דלג")), "and so is Skip");
  });

  test("an untranslated language falls back to English rather than blank", () => {
    // A missing translation must degrade to a sentence in the wrong language.
    // A blank message is not a smaller failure than an untranslated one.
    const dietary = INTAKE_QUESTIONS.find((q) => q.id === "dietary")!;
    const rendered = renderQuestion(dietary, [], "fr" as never);
    assert.equal(rendered.text, askText(dietary, "en"));
    assert.ok(rendered.replyMarkup!.inline_keyboard.flat().every((b) => b.text.trim() !== ""));
  });
});

describe("renderConfirmPrompt", () => {
  test("offers Confirm and Keep planning as buttons", () => {
    const rendered = renderConfirmPrompt("Here is your trip so far.");
    const [row] = rendered.replyMarkup!.inline_keyboard;
    assert.equal(row.length, 2);
    assert.deepEqual(
      row.map((b) => b.callback_data),
      [CONFIRM_CALLBACK_DATA, KEEP_PLANNING_CALLBACK_DATA],
    );
  });

  test("does not ask the organizer to type the word CONFIRM", () => {
    const rendered = renderConfirmPrompt("Here is your trip so far.");
    assert.ok(!rendered.text.includes("CONFIRM"));
  });
});

describe("findQuestion", () => {
  test("resolves a known id and refuses an unknown one", () => {
    assert.equal(findQuestion(INTAKE_QUESTIONS[0].id)?.id, INTAKE_QUESTIONS[0].id);
    assert.equal(findQuestion("no_such_question"), null);
  });
});

// ── Routing and the deep link — database required ───────────────────────────

const databaseUrl = testDatabaseUrl();
const SKIP = !databaseUrl;
const migrationsDir = fileURLToPath(new URL("../../db/migrations/", import.meta.url));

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
    await pool.query(
      "INSERT INTO control_plane.trips(id, slug, lifecycle_state) VALUES ($1, $2, 'draft')",
      [tripId, tripId.replace(/_/g, "-")],
    );
    await pool.query(
      "INSERT INTO control_plane.trip_memberships(id, trip_id, user_id, role, status) VALUES ($1, $2, $3, 'owner', 'active')",
      [testId("memb"), tripId, userId],
    );
    await fn({ pool, tripId, userId });
  } finally {
    await pool.end();
  }
}

async function issueToken(fix: Fixture): Promise<string> {
  const issued = await issueEnrollment(fix.pool, fix.userId, fix.tripId, { enrollmentTtlSeconds: 3600 });
  assert.ok(issued.ok, `enrollment issue failed: ${JSON.stringify(issued)}`);
  return issued.token;
}

describe("resolveChatRoute (DB)", () => {
  test("an unknown chat is unbound — fail closed", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      assert.deepEqual(await resolveChatRoute(fix.pool, "999000111"), { kind: "unbound" });
    });
  });

  test("a chat with a live interview routes to that interview", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      const token = await issueToken(fix);
      const started = await startFromDeepLink(fix.pool, "555000111", token);
      assert.equal(started.kind, "started");

      const route = await resolveChatRoute(fix.pool, "555000111");
      assert.equal(route.kind, "interview");
      assert.equal(route.kind === "interview" && route.tripId, fix.tripId);
    });
  });

  test("a chat bound with no companion yet resolves the trip, not 'unbound'", { skip: SKIP }, async () => {
    // A4 (migration 0043). Routing and the assistant behind it are separate
    // components. A binding with a NULL profile means "this chat belongs to
    // this trip, and its assistant is not installed" — which must NOT collapse
    // into `unbound`, because `unbound` makes the router answer "I don't have
    // a trip for this chat". That sentence was told to a real organizer on
    // 2026-09-06 about a trip that had provisioned perfectly.
    await withFixture(async (fix) => {
      await fix.pool.query(
        "INSERT INTO control_plane.telegram_chat_bindings(id, chat_id, trip_id, hermes_profile) VALUES ('tcb_' || md5(random()::text), $1, $2, NULL)",
        ["555000333", fix.tripId],
      );
      const route = await resolveChatRoute(fix.pool, "555000333");
      assert.equal(route.kind, "companion", "the trip is known — this is not an unbound chat");
      assert.equal(route.kind === "companion" && route.tripId, fix.tripId);
      assert.equal(
        route.kind === "companion" && route.hermesProfile, null,
        "and the missing assistant is represented, not papered over",
      );
    });
  });

  test("a bound chat with no live interview routes to the companion", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      await fix.pool.query(
        "INSERT INTO control_plane.telegram_chat_bindings(id, chat_id, trip_id, hermes_profile) VALUES ('tcb_' || md5(random()::text), $1, $2, $3)",
        ["555000222", fix.tripId, "trip-companion-abc"],
      );
      const route = await resolveChatRoute(fix.pool, "555000222");
      assert.equal(route.kind, "companion");
      assert.equal(route.kind === "companion" && route.hermesProfile, "trip-companion-abc");
    });
  });

  test("a live interview outranks a companion binding on the same chat", { skip: SKIP }, async () => {
    // The organizer's DM is already bound to trip one; they start trip two
    // from that same chat. Without this precedence the new interview could
    // never take a turn — every message would go to the companion.
    await withFixture(async (fix) => {
      await fix.pool.query(
        "INSERT INTO control_plane.telegram_chat_bindings(id, chat_id, trip_id, hermes_profile) VALUES ('tcb_' || md5(random()::text), $1, $2, $3)",
        ["555000333", fix.tripId, "trip-companion-first"],
      );
      const token = await issueToken(fix);
      const started = await startFromDeepLink(fix.pool, "555000333", token);
      assert.equal(started.kind, "started");

      const route = await resolveChatRoute(fix.pool, "555000333");
      assert.equal(route.kind, "interview");
    });
  });

  test("confirming the interview hands the chat back to the companion", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      await fix.pool.query(
        "INSERT INTO control_plane.telegram_chat_bindings(id, chat_id, trip_id, hermes_profile) VALUES ('tcb_' || md5(random()::text), $1, $2, $3)",
        ["555000444", fix.tripId, "trip-companion-first"],
      );
      const token = await issueToken(fix);
      const started = await startFromDeepLink(fix.pool, "555000444", token);
      assert.equal(started.kind, "started");
      const sessionToken = started.kind === "started" ? started : null;
      assert.ok(sessionToken);

      // Drive the session to confirmed directly: this test is about the
      // routing flip, not about the answer validation covered elsewhere.
      await fix.pool.query(
        "UPDATE control_plane.intake_sessions SET state = 'confirmed' WHERE telegram_chat_id = $1",
        ["555000444"],
      );

      const route = await resolveChatRoute(fix.pool, "555000444");
      assert.equal(route.kind, "companion", "a confirmed session must stop outranking the binding");
    });
  });

  test("one chat's interview is invisible to another chat", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      const token = await issueToken(fix);
      await startFromDeepLink(fix.pool, "555000555", token);
      assert.deepEqual(await resolveChatRoute(fix.pool, "555000556"), { kind: "unbound" });
    });
  });
});

describe("startFromDeepLink (DB)", () => {
  test("a valid token starts the interview and binds the chat", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      const token = await issueToken(fix);
      const outcome = await startFromDeepLink(fix.pool, "555000777", token);
      assert.equal(outcome.kind, "started");
      assert.equal(outcome.kind === "started" && outcome.tripId, fix.tripId);

      const row = await fix.pool.query(
        "SELECT telegram_chat_id FROM control_plane.intake_sessions WHERE trip_id = $1",
        [fix.tripId],
      );
      assert.equal(row.rows[0].telegram_chat_id, "555000777");
    });
  });

  test("the first question comes back with the session, so the reply needs no second call", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      const token = await issueToken(fix);
      const outcome = await startFromDeepLink(fix.pool, "555000778", token);
      assert.equal(outcome.kind, "started");
      assert.ok(outcome.kind === "started" && outcome.view.nextQuestion, "expected a first question");
    });
  });

  test("a replayed deep link is rejected — the enrollment is single use", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      const token = await issueToken(fix);
      const first = await startFromDeepLink(fix.pool, "555000888", token);
      assert.equal(first.kind, "started");

      // A DIFFERENT chat replaying the same link must not get in, and must be
      // left with no trip context at all.
      const replay = await startFromDeepLink(fix.pool, "555000889", token);
      assert.equal(replay.kind, "rejected");
      assert.deepEqual(await resolveChatRoute(fix.pool, "555000889"), { kind: "unbound" });

      // The reason is deliberately not pinned here. consumeEnrollmentInTx
      // returns null for every non-issued state, so startSession reports
      // INVALID_TOKEN for a consumed, revoked or unknown token alike. That is
      // correct as security behavior — all three are refusals — but it means
      // the router cannot yet tell an organizer "you already used that link"
      // apart from "that link is not valid". Widening the taxonomy would
      // change a reason code the HTTP and MCP paths also consume, so it is a
      // deliberate follow-up, not a silent change made from here.
    });
  });

  test("an unknown token is rejected without starting anything", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      const outcome = await startFromDeepLink(fix.pool, "555000999", "notarealtoken");
      assert.equal(outcome.kind, "rejected");
      assert.equal(outcome.kind === "rejected" && outcome.reason, "INVALID_TOKEN");
      assert.deepEqual(await resolveChatRoute(fix.pool, "555000999"), { kind: "unbound" });
    });
  });

  test("an expired token is rejected", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      const issued = await issueEnrollment(fix.pool, fix.userId, fix.tripId, { enrollmentTtlSeconds: 1 });
      assert.ok(issued.ok);
      await fix.pool.query(
        "UPDATE control_plane.interview_enrollments SET expires_at = now() - interval '1 minute' WHERE id = $1",
        [issued.enrollmentId],
      );
      const outcome = await startFromDeepLink(fix.pool, "555001000", issued.token);
      assert.equal(outcome.kind, "rejected");
    });
  });

  test("a bare /start with no payload is rejected, and consumes nothing", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      const outcome = await startFromDeepLink(fix.pool, "555001100", null);
      assert.equal(outcome.kind, "rejected");
      assert.equal(outcome.kind === "rejected" && outcome.reason, "NO_PAYLOAD");
    });
  });

  test("a second link in a chat already interviewing leaves that token unconsumed", { skip: SKIP }, async () => {
    // The organizer taps an old link mid-interview. The running session must
    // survive, and the untouched token must still work afterwards.
    await withFixture(async (fix) => {
      const first = await issueToken(fix);
      const started = await startFromDeepLink(fix.pool, "555001200", first);
      assert.equal(started.kind, "started");

      const secondTripId = testId("trip");
      await fix.pool.query(
        "INSERT INTO control_plane.trips(id, slug, lifecycle_state) VALUES ($1, $2, 'draft')",
        [secondTripId, secondTripId.replace(/_/g, "-")],
      );
      await fix.pool.query(
        "INSERT INTO control_plane.trip_memberships(id, trip_id, user_id, role, status) VALUES ($1, $2, $3, 'owner', 'active')",
        [testId("memb"), secondTripId, fix.userId],
      );
      const secondIssued = await issueEnrollment(fix.pool, fix.userId, secondTripId, {
        enrollmentTtlSeconds: 3600,
      });
      assert.ok(secondIssued.ok);

      const blocked = await startFromDeepLink(fix.pool, "555001200", secondIssued.token);
      assert.equal(blocked.kind, "already_in_interview");

      const state = await fix.pool.query(
        "SELECT state FROM control_plane.interview_enrollments WHERE id = $1",
        [secondIssued.enrollmentId],
      );
      assert.equal(state.rows[0].state, "issued", "the refused link must remain usable");
    });
  });

  test("a group chat cannot start an interview, and the link survives", { skip: SKIP }, async () => {
    // Telegram group ids are negative. An interview holds the organizer's own
    // answers and its enrollment is scoped to one owner, so it must stay in a
    // private DM; a group binds to a companion instead.
    //
    // The refusal has to come BEFORE the enrollment is consumed. interview.ts
    // records a binding only for the private-chat shape, so letting the start
    // through would burn a single-use link on a session no chat could reach.
    await withFixture(async (fix) => {
      const issued = await issueEnrollment(fix.pool, fix.userId, fix.tripId, {
        enrollmentTtlSeconds: 3600,
      });
      assert.ok(issued.ok);

      const outcome = await startFromDeepLink(fix.pool, "-1001234567890", issued.token);
      assert.equal(outcome.kind, "rejected");
      assert.equal(outcome.kind === "rejected" && outcome.reason, "NOT_PRIVATE_CHAT");

      const sessions = await fix.pool.query(
        "SELECT id FROM control_plane.intake_sessions WHERE trip_id = $1",
        [fix.tripId],
      );
      assert.equal(sessions.rowCount, 0, "no session may be created for a group chat");

      const state = await fix.pool.query(
        "SELECT state FROM control_plane.interview_enrollments WHERE id = $1",
        [issued.enrollmentId],
      );
      assert.equal(state.rows[0].state, "issued", "the link must still work in a DM");

      assert.deepEqual(await resolveChatRoute(fix.pool, "-1001234567890"), { kind: "unbound" });

      // And it really does still work, in the DM it was meant for.
      const inDm = await startFromDeepLink(fix.pool, "555001300", issued.token);
      assert.equal(inDm.kind, "started");
    });
  });
});

describe("resolveChatRoute — closed bindings", () => {
  test("a closed binding stops routing entirely", { skip: SKIP }, async () => {
    // Migration 0029 keeps closed bindings as history. An unfiltered read
    // would keep routing the chat to the trip it was deliberately detached
    // from — on a shared bot, that is another organizer's trip. This is the
    // assertion that the `closed_at IS NULL` filter is actually present.
    await withFixture(async (fix) => {
      await fix.pool.query(
        `INSERT INTO control_plane.telegram_chat_bindings
           (id, chat_id, trip_id, hermes_profile, closed_at, closed_reason)
         VALUES ($1, $2, $3, $4, now(), 'organizer_reassigned')`,
        [`tcb_${randomBytes(16).toString("hex")}`, "700003000", fix.tripId, "companion-old"],
      );

      const route = await resolveChatRoute(fix.pool, "700003000");
      assert.equal(route.kind, "unbound", "history must not route");
    });
  });

  test("the open binding wins while a closed one for the same chat exists", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      await fix.pool.query(
        `INSERT INTO control_plane.telegram_chat_bindings
           (id, chat_id, trip_id, hermes_profile, closed_at, closed_reason)
         VALUES ($1, $2, $3, $4, now(), 'organizer_reassigned')`,
        [`tcb_${randomBytes(16).toString("hex")}`, "700003001", fix.tripId, "companion-old"],
      );
      await fix.pool.query(
        `INSERT INTO control_plane.telegram_chat_bindings
           (id, chat_id, trip_id, hermes_profile)
         VALUES ($1, $2, $3, $4)`,
        [`tcb_${randomBytes(16).toString("hex")}`, "700003001", fix.tripId, "companion-new"],
      );

      const route = await resolveChatRoute(fix.pool, "700003001");
      assert.equal(route.kind, "companion");
      assert.equal(
        route.kind === "companion" ? route.hermesProfile : "",
        "companion-new",
        "the binding in force, not the one it replaced",
      );
    });
  });
});

describe("a document's unsure answer, asked as a question", () => {
  test("yes and no round-trip, and every question id fits", () => {
    for (const question of INTAKE_QUESTIONS) {
      assert.deepEqual(parseCallbackData(suggestionYesCallbackData(question.id)), { kind: "suggestion_yes", questionId: question.id });
      assert.deepEqual(parseCallbackData(suggestionNoCallbackData(question.id)), { kind: "suggestion_no", questionId: question.id });
      assert.ok(callbackDataFits(suggestionYesCallbackData(question.id)));
    }
  });

  test("the question, what the document said, and Yes / No", () => {
    const phases = findQuestion("phases")!;
    const rendered = renderSuggestion(phases, "Rome (1–4 May)", "he");
    assert.ok(rendered.text.startsWith(askText(phases, "he")));
    assert.ok(rendered.text.includes(uiString("suggestionIntro", "he")));
    assert.ok(rendered.text.endsWith("Rome (1–4 May)"));
    assert.deepEqual(rendered.replyMarkup?.inline_keyboard.flat().map((b) => b.callback_data), ["y:phases", "x:phases"]);
  });

  test("an optional question keeps its way out", () => {
    const optional = INTAKE_QUESTIONS.find((q) => !q.required)!;
    const data = renderSuggestion(optional, "x", "en").replyMarkup?.inline_keyboard.flat().map((b) => b.callback_data) ?? [];
    assert.ok(data.includes(`k:${optional.id}`));
  });

  test("a very long reading is cut, not sent past Telegram's limit", () => {
    const rendered = renderSuggestion(findQuestion("phases")!, "x".repeat(10_000), "en");
    assert.ok(rendered.text.length < 4096);
  });

  test("#225: the cut never leaves half an emoji (a lone surrogate Telegram refuses), and still fits", () => {
    // Every alignment of an astral character against the cut, and a label of nothing but emoji.
    for (const label of [
      `${"x".repeat(2999)}${"\u{1F3A2}".repeat(10)}`,
      `${"x".repeat(2998)}${"\u{1F3A2}".repeat(10)}`,
      `${"ש".repeat(2999)}\u{1F1EE}\u{1F1F1}${"y".repeat(50)}`,
      "\u{1F3A2}".repeat(4000),
    ]) {
      for (const language of ["en", "he"] as const) {
        const rendered = renderSuggestion(findQuestion("phases")!, label, language);
        assert.ok((rendered.text as string & { isWellFormed(): boolean }).isWellFormed(), `well-formed at the cut: …${JSON.stringify(rendered.text.slice(-6))}`);
        assert.ok(rendered.text.length < 4096, `${rendered.text.length} UTF-16 units`);
        assert.ok(rendered.text.endsWith("…"), "and it says it was cut");
      }
    }
  });
});

describe("companion reply-capture window (migration 0053)", () => {
  async function bindCompanion(fix: Fixture, chatId: string): Promise<void> {
    await fix.pool.query(
      "INSERT INTO control_plane.telegram_chat_bindings(id, chat_id, trip_id, hermes_profile) VALUES ($1, $2, $3, $4)",
      [`tcb_${randomBytes(16).toString("hex")}`, chatId, fix.tripId, "trip-companion"],
    );
  }

  test("opening a window makes it capturable exactly once", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      await bindCompanion(fix, "800004000");
      await setCompanionExpectsReply(fix.pool, "800004000", true);

      assert.equal(await consumeExpectsReplyWindow(fix.pool, "800004000"), true, "first message captures it");
      assert.equal(
        await consumeExpectsReplyWindow(fix.pool, "800004000"),
        false,
        "a second message finds nothing left to claim",
      );
    });
  });

  test("a chat with no open window is never captured", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      await bindCompanion(fix, "800004001");
      assert.equal(await consumeExpectsReplyWindow(fix.pool, "800004001"), false);
    });
  });

  test("a window past its floor lapses instead of capturing", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      await bindCompanion(fix, "800004002");
      // Written directly as already-expired, rather than waiting out a real
      // TTL: same lazy-expiry idiom as intake_sessions.awaiting_since — a
      // stale window is simply inert wherever it's read, never swept.
      await fix.pool.query(
        `UPDATE control_plane.telegram_chat_bindings
            SET awaiting_reply_since = now() - interval '1 hour', awaiting_reply_floor_seconds = $2
          WHERE chat_id = $1`,
        ["800004002", 150],
      );

      assert.equal(await consumeExpectsReplyWindow(fix.pool, "800004002"), false);
    });
  });

  test("a per-trip opt-out defeats capture even with a fresh window", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      await bindCompanion(fix, "800004003");
      await fix.pool.query(
        "UPDATE control_plane.trips SET companion_reply_capture_enabled = false WHERE id = $1",
        [fix.tripId],
      );
      await setCompanionExpectsReply(fix.pool, "800004003", true);

      assert.equal(await consumeExpectsReplyWindow(fix.pool, "800004003"), false);
    });
  });

  test("setting expects=false clears a previously open window", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      await bindCompanion(fix, "800004004");
      await setCompanionExpectsReply(fix.pool, "800004004", true);
      await setCompanionExpectsReply(fix.pool, "800004004", false);

      assert.equal(
        await consumeExpectsReplyWindow(fix.pool, "800004004"),
        false,
        "the agent's follow-up chit-chat cancelled the pending capture",
      );
    });
  });

  test("a chat with no open binding is a no-op, not an error", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      await assert.doesNotReject(setCompanionExpectsReply(fix.pool, "800004999", true));
      assert.equal(await consumeExpectsReplyWindow(fix.pool, "800004999"), false);
    });
  });
});

describe("companion conversation window (per-person, 2026-10-16)", () => {
  async function bindCompanion(fix: Fixture, chatId: string): Promise<void> {
    await fix.pool.query(
      "INSERT INTO control_plane.telegram_chat_bindings(id, chat_id, trip_id, hermes_profile) VALUES ($1, $2, $3, $4)",
      [`tcb_${randomBytes(16).toString("hex")}`, chatId, fix.tripId, "trip-companion"],
    );
  }
  async function untilOf(fix: Fixture, chatId: string): Promise<number | null> {
    const r = await fix.pool.query(
      "SELECT extract(epoch FROM conversation_until - now())::float AS secs FROM control_plane.telegram_chat_bindings WHERE chat_id = $1",
      [chatId],
    );
    return r.rows[0]?.secs ?? null;
  }

  test("the window is five minutes by default", () => {
    assert.equal(CONVERSATION_WINDOW_SECONDS, 300);
  });

  test("forwarding a member's message opens the window for that member only", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      await bindCompanion(fix, "800005000");
      assert.equal(await inCompanionConversation(fix.pool, "800005000", "111"), false, "nothing is open before a forward");

      await openCompanionConversation(fix.pool, "800005000", "111");
      assert.equal(await inCompanionConversation(fix.pool, "800005000", "111"), true);
      assert.equal(await inCompanionConversation(fix.pool, "800005000", "222"), false, "another member is not the partner");
      assert.equal(await inCompanionConversation(fix.pool, "800005001", "111"), false, "another chat is untouched");
    });
  });

  test("a hit does not consume the window (unlike the one-shot reply window)", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      await bindCompanion(fix, "800005002");
      await openCompanionConversation(fix.pool, "800005002", "111");
      assert.equal(await inCompanionConversation(fix.pool, "800005002", "111"), true);
      assert.equal(await inCompanionConversation(fix.pool, "800005002", "111"), true);
    });
  });

  test("the companion's successful send renews the deadline from now", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      await bindCompanion(fix, "800005003");
      await openCompanionConversation(fix.pool, "800005003", "111");
      await fix.pool.query(
        "UPDATE control_plane.telegram_chat_bindings SET conversation_until = now() + interval '10 seconds' WHERE chat_id = $1",
        ["800005003"],
      );
      await renewCompanionConversation(fix.pool, "800005003");
      const secs = await untilOf(fix, "800005003");
      assert.ok(secs !== null && secs > 290 && secs <= 300, `renewed to ~300s from now, got ${secs}`);
    });
  });

  test("a send never renews a conversation that already lapsed", { skip: SKIP }, async () => {
    // A proactive message hours later (a daily post, a reminder) must not
    // resurrect a stale partner: only a conversation still open at the send
    // is renewed.
    await withFixture(async (fix) => {
      await bindCompanion(fix, "800005004");
      await openCompanionConversation(fix.pool, "800005004", "111");
      await fix.pool.query(
        "UPDATE control_plane.telegram_chat_bindings SET conversation_until = now() - interval '1 second' WHERE chat_id = $1",
        ["800005004"],
      );
      await renewCompanionConversation(fix.pool, "800005004");
      assert.equal(await inCompanionConversation(fix.pool, "800005004", "111"), false);
    });
  });

  test("a send in a chat with no conversation is a no-op", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      await bindCompanion(fix, "800005005");
      await renewCompanionConversation(fix.pool, "800005005");
      assert.equal(await untilOf(fix, "800005005"), null);
      await assert.doesNotReject(renewCompanionConversation(fix.pool, "800005998"));
    });
  });

  test("a lapsed window stops matching", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      await bindCompanion(fix, "800005006");
      await openCompanionConversation(fix.pool, "800005006", "111");
      await fix.pool.query(
        "UPDATE control_plane.telegram_chat_bindings SET conversation_until = now() - interval '1 second' WHERE chat_id = $1",
        ["800005006"],
      );
      assert.equal(await inCompanionConversation(fix.pool, "800005006", "111"), false);
    });
  });

  test("another member joining does not displace the first: both are heard", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      await bindCompanion(fix, "800005007");
      await openCompanionConversation(fix.pool, "800005007", "111");
      await openCompanionConversation(fix.pool, "800005007", "222");
      assert.equal(await inCompanionConversation(fix.pool, "800005007", "222"), true, "B joined");
      assert.equal(await inCompanionConversation(fix.pool, "800005007", "111"), true, "A is still in");
      assert.equal(await inCompanionConversation(fix.pool, "800005007", "333"), false, "a third who never spoke to it is not");
    });
  });

  test("a member forwarded twice is in once, and moves to the back", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      await bindCompanion(fix, "800005012");
      await openCompanionConversation(fix.pool, "800005012", "111");
      await openCompanionConversation(fix.pool, "800005012", "222");
      await openCompanionConversation(fix.pool, "800005012", "111");
      const r = await fix.pool.query(
        "SELECT conversation_user_ids FROM control_plane.telegram_chat_bindings WHERE chat_id = $1", ["800005012"],
      );
      assert.deepEqual(r.rows[0].conversation_user_ids, ["222", "111"]);
    });
  });

  test("everyone shares one deadline: a member's forward extends it for all, a send renews it for all", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      await bindCompanion(fix, "800005013");
      await openCompanionConversation(fix.pool, "800005013", "111");
      await fix.pool.query(
        "UPDATE control_plane.telegram_chat_bindings SET conversation_until = now() + interval '10 seconds' WHERE chat_id = $1",
        ["800005013"],
      );
      await openCompanionConversation(fix.pool, "800005013", "222");
      const secs = await untilOf(fix, "800005013");
      assert.ok(secs !== null && secs > 290, `B's forward extended the shared deadline, got ${secs}`);
      await fix.pool.query(
        "UPDATE control_plane.telegram_chat_bindings SET conversation_until = now() + interval '10 seconds' WHERE chat_id = $1",
        ["800005013"],
      );
      await renewCompanionConversation(fix.pool, "800005013");
      assert.ok((await untilOf(fix, "800005013"))! > 290);
      assert.equal(await inCompanionConversation(fix.pool, "800005013", "111"), true);
      assert.equal(await inCompanionConversation(fix.pool, "800005013", "222"), true);
    });
  });

  test("expiry clears everyone: stale ids read as empty and the next forward starts a fresh set", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      await bindCompanion(fix, "800005014");
      await openCompanionConversation(fix.pool, "800005014", "111");
      await openCompanionConversation(fix.pool, "800005014", "222");
      await fix.pool.query(
        "UPDATE control_plane.telegram_chat_bindings SET conversation_until = now() - interval '1 second' WHERE chat_id = $1",
        ["800005014"],
      );
      assert.equal(await inCompanionConversation(fix.pool, "800005014", "111"), false);
      assert.equal(await inCompanionConversation(fix.pool, "800005014", "222"), false);
      await openCompanionConversation(fix.pool, "800005014", "333");
      assert.equal(await inCompanionConversation(fix.pool, "800005014", "333"), true);
      assert.equal(await inCompanionConversation(fix.pool, "800005014", "111"), false, "the old set did not come back");
      assert.equal(await inCompanionConversation(fix.pool, "800005014", "222"), false);
    });
  });

  test("the set is capped, oldest dropped", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      await bindCompanion(fix, "800005015");
      assert.equal(CONVERSATION_MAX_MEMBERS, 20);
      for (let i = 1; i <= CONVERSATION_MAX_MEMBERS + 2; i++) {
        await openCompanionConversation(fix.pool, "800005015", `u${i}`);
      }
      const r = await fix.pool.query(
        "SELECT cardinality(conversation_user_ids) AS n FROM control_plane.telegram_chat_bindings WHERE chat_id = $1", ["800005015"],
      );
      assert.equal(r.rows[0].n, CONVERSATION_MAX_MEMBERS);
      assert.equal(await inCompanionConversation(fix.pool, "800005015", "u1"), false, "oldest dropped");
      assert.equal(await inCompanionConversation(fix.pool, "800005015", "u2"), false);
      assert.equal(await inCompanionConversation(fix.pool, "800005015", "u3"), true);
      assert.equal(await inCompanionConversation(fix.pool, "800005015", `u${CONVERSATION_MAX_MEMBERS + 2}`), true);
    });
  });

  test("the same partner's next forward never shortens a deadline the companion's work already pushed out", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      await bindCompanion(fix, "800005008");
      await openCompanionConversation(fix.pool, "800005008", "111");
      await fix.pool.query(
        "UPDATE control_plane.telegram_chat_bindings SET conversation_until = now() + interval '1 hour' WHERE chat_id = $1",
        ["800005008"],
      );
      await openCompanionConversation(fix.pool, "800005008", "111");
      const secs = await untilOf(fix, "800005008");
      assert.ok(secs !== null && secs > 3000, `kept the later deadline, got ${secs}`);
    });
  });

  test("the per-trip opt-out defeats the window, on write and on read", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      await bindCompanion(fix, "800005009");
      await fix.pool.query(
        "UPDATE control_plane.trips SET companion_reply_capture_enabled = false WHERE id = $1",
        [fix.tripId],
      );
      await openCompanionConversation(fix.pool, "800005009", "111");
      assert.equal(await untilOf(fix, "800005009"), null, "an opted-out trip records nothing");
      assert.equal(await inCompanionConversation(fix.pool, "800005009", "111"), false);

      // Switched off AFTER a window was opened: the read still refuses.
      await fix.pool.query(
        "UPDATE control_plane.trips SET companion_reply_capture_enabled = true WHERE id = $1",
        [fix.tripId],
      );
      await openCompanionConversation(fix.pool, "800005009", "111");
      await fix.pool.query(
        "UPDATE control_plane.trips SET companion_reply_capture_enabled = false WHERE id = $1",
        [fix.tripId],
      );
      assert.equal(await inCompanionConversation(fix.pool, "800005009", "111"), false);
    });
  });

  test("a closed binding never opens or matches", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      await bindCompanion(fix, "800005010");
      await openCompanionConversation(fix.pool, "800005010", "111");
      await fix.pool.query(
        "UPDATE control_plane.telegram_chat_bindings SET closed_at = now(), closed_reason = 'test' WHERE chat_id = $1",
        ["800005010"],
      );
      assert.equal(await inCompanionConversation(fix.pool, "800005010", "111"), false);
    });
  });

  test("the one-shot reply window is independent: expects=false does not touch the conversation", { skip: SKIP }, async () => {
    await withFixture(async (fix) => {
      await bindCompanion(fix, "800005011");
      await openCompanionConversation(fix.pool, "800005011", "111");
      await setCompanionExpectsReply(fix.pool, "800005011", true);
      await setCompanionExpectsReply(fix.pool, "800005011", false);
      assert.equal(await inCompanionConversation(fix.pool, "800005011", "111"), true);
      // ...and consuming the one-shot window leaves the conversation alone.
      await setCompanionExpectsReply(fix.pool, "800005011", true);
      assert.equal(await consumeExpectsReplyWindow(fix.pool, "800005011"), true);
      assert.equal(await inCompanionConversation(fix.pool, "800005011", "111"), true);
    });
  });
});

// ── AC-1 of docs/specs/sprint-10/x-backpacker-open-end.md: "No end date yet" under the return question ───────────────────

describe("the return question's extra button (OE1, AC-1)", () => {
  const RETURN = INTAKE_QUESTIONS.find((q) => q.id === "return_date")!;

  test("one row under an unchanged question; its callback is an ordinary answer tap for the choice 'open'", () => {
    const plain = renderQuestion(RETURN, [], "en");
    assert.equal(plain.replyMarkup, null, "today the return question has no keyboard at all");
    const drawn = renderQuestion(RETURN, [], "en", null, { choices: [{ id: "open", label: uiString("noEndDateYet", "en"), value: "open" }] });
    assert.equal(drawn.text, plain.text);
    assert.deepEqual(drawn.replyMarkup, { inline_keyboard: [[{ text: "No end date yet", callback_data: answerCallbackData("return_date", "open") }]] });
    assert.deepEqual(parseCallbackData(answerCallbackData("return_date", "open")), { kind: "answer", questionId: "return_date", optionId: "open" });
    assert.ok(callbackDataFits(answerCallbackData("return_date", "open")));
  });
});
