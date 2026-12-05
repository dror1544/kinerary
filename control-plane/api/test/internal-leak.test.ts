/**
 * The last gate before the organizer.
 *
 * Every example that suppresses here is real text an interviewer sent to a
 * real organizer, and every example that passes is real text it should keep
 * sending. That balance is the whole design: a filter that eats ordinary
 * conversation would cost more than the leak does.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { detectInternalLeak, type LeakKind } from "../src/relay/internal-leak.js";
import { hermesMirror, renderTemplate } from "./support/hermes-mirror.js";

/** The kind of leak a text is, or undefined for text that is not one (the verdict is a union: only a leak has a kind). */
const kindOf = (text: string): LeakKind | undefined => {
  const verdict = detectInternalLeak(text);
  return verdict.leaks ? verdict.kind : undefined;
};

describe("internal leak detection", () => {
  test("suppresses the message that prompted this, verbatim", () => {
    const actual =
      "`bot_gender`, `bot_tone` ו-`bot_proactive` עדיין ב-optionalRemaining — " +
      "הבחירה שנלחצה עוד לא נרשמה. אשאל על `trip_pace` בינתיים, ואת שאלות הכפתורים הנותרות ישאל הראוטר.";
    const verdict = detectInternalLeak(actual);
    assert.equal(verdict.leaks, true);
  });

  test("catches tool names, response fields and the router by name", () => {
    for (const text of [
      "I'll call submit_answer_for_chat with that.",
      "It is still listed in optionalRemaining.",
      "אשאל את `dietary` עכשיו",
      "הראוטר ישאל את השאלה הבאה",
      "confirm_intake needs a session token I don't hold",
    ]) {
      assert.equal(detectInternalLeak(text).leaks, true, text);
    }
  });

  test("catches the harness narrating its own infrastructure", () => {
    // Reported live on 2026-09-10 from a family companion. A provider failover
    // is a fact about our vendors and our billing, and it names the models
    // behind the persona — to someone asking about their holiday.
    for (const text of [
      "🔄 Switched to fallback model: gpt-5.4-mini via openai-codex → claude-haiku-4-5-20251001 via anthropic",
      "Falling back to model claude-haiku-4-5",
      "/sethome registered this chat",
      "This chat is now set as home channel",
    ]) {
      assert.equal(detectInternalLeak(text).leaks, true, text);
    }
  });

  test("leaves ordinary interview conversation alone", () => {
    // The cost of a false positive is a silent bot, so these matter more than
    // the catches. Every one is a sentence the interviewer SHOULD send.
    for (const text of [
      "נרשם! מתי אתם חוזרים הביתה?",
      "Got it — Tokyo, Kyoto and Osaka. What dates?",
      "Does anyone have dietary restrictions?",          // the bare word, not the id
      "What pace suits the group — easygoing or packed?",
      "I'll show you a summary once we have the essentials.",
      "רשמתי את התאריכים מהמסמך ששלחת.",
      "The router at the hotel should give you wifi.",   // English 'router', a real sentence
    ]) {
      assert.equal(detectInternalLeak(text).leaks, false, text);
    }
  });

  test("an empty message is not a leak", () => {
    assert.equal(detectInternalLeak("").leaks, false);
  });

  test("catches the gateway's own busy acknowledgements", () => {
    // Verbatim from run 13: the organizer answered the question they were
    // asked, their reply landed while the agent was mid-run, and the HARNESS
    // told them it had adjusted using a correction they never made.
    assert.equal(
      detectInternalLeak("\u21aa Redirected current run. I'll adjust using your correction.").leaks,
      true,
    );
    for (const text of [
      "\u23e9 Steered into current run (2 min elapsed). Your message arrives after the next tool call.",
      "\u23f3 Queued for the next turn. I'll respond once the current task finishes.",
      "\u23f3 Subagent working \u2014 your message is queued for when it finishes (use /stop to cancel everything).",
      "\u23f3 Compressing context \u2014 your message is queued for when it finishes.",
      "\u26a1 Interrupting current task. I'll respond to your message shortly.",
    ]) {
      assert.equal(detectInternalLeak(text).leaks, true, text);
    }
  });

  test("the busy-ack phrases do not swallow real trip sentences", () => {
    for (const text of [
      "We can redirect the drive through Kyoto if the weather turns.",
      "There is a running track near the hotel.",
      "Let's queue the museum for the last day.",
      "\u05d0\u05e0\u05d7\u05e0\u05d5 \u05d1\u05d0\u05de\u05e6\u05e2 \u05d4\u05d8\u05d9\u05d5\u05dc \u2014 \u05e0\u05de\u05e9\u05d9\u05da \u05de\u05db\u05d0\u05df.",
    ]) {
      assert.equal(detectInternalLeak(text).leaks, false, text);
    }
  });

  test("an approval prompt never reaches a family group", () => {
    // Verbatim from 2026-09-12, posted into a family group in answer to a
    // question about the trip. Nobody in that room can judge it, and a "yes"
    // from anyone there would be a real shell command.
    const prompt = [
      "\u26a0\ufe0f Dangerous command requires approval:",
      'cd /opt/data/profiles/japan2026 && python3 -c "',
      "import json",
      "Reason: Security scan \u2014 [HIGH] Inline interpreter with suspicious payload",
      "Reply /approve to execute this one operation, /approve session to approve this pattern",
    ].join("\n");
    assert.equal(detectInternalLeak(prompt).leaks, true);
  });

  test("the approval phrases do not swallow real trip sentences", () => {
    for (const text of [
      "The restaurant requires a reservation, not approval.",
      "\u05d4\u05de\u05dc\u05d5\u05df \u05d0\u05d9\u05e9\u05e8 \u05d0\u05ea \u05d4\u05d4\u05d6\u05de\u05e0\u05d4.",
    ]) {
      assert.equal(detectInternalLeak(text).leaks, false, text);
    }
  });

  test("Hermes's Codex auto-compaction notice never reaches a family group (#65)", () => {
    // Verbatim from the issue: a new companion's first group reply carried it.
    const banner = [
      "ℹ Codex gpt-5.6-terra caps context at 272K, so auto-compaction was raised to 85% (from 50%) to use more of the window before summarizing.",
      "  Opt back out: hermes config set compression.codex_gpt55_autoraise false",
    ].join("\n");
    assert.equal(detectInternalLeak(banner).leaks, true);
    // Each stem alone, so a Hermes rewording that keeps one is still caught.
    assert.equal(detectInternalLeak("Heads up: auto-compaction was raised to 85%.").leaks, true);
    assert.equal(detectInternalLeak("run compression.codex_gpt55_autoraise false").leaks, true);
    assert.equal(detectInternalLeak("Try: hermes config set display.x y").leaks, true);
    // The banner ahead of a real answer is still a leak: the reply is withheld whole.
    assert.equal(detectInternalLeak(`${banner}\nThe flight leaves at 9:40.`).leaks, true);
  });

  test("Hermes's SOUL.md truncation warning never reaches a chat", () => {
    // Verbatim from the staging companion's message, 2026-10-29.
    const warning = "⚠️  Context file SOUL.md TRUNCATED: 51390 chars exceeds limit of 48000 — trim the file, pin a larger context_file_max_chars, or use a larger-context model!";
    assert.equal(detectInternalLeak(warning).leaks, true);
    assert.equal(detectInternalLeak("Context file SOUL.md was cut short.").leaks, true);
    assert.equal(detectInternalLeak("set context_file_max_chars higher").leaks, true);
    // An ordinary sentence about a file or a soul is not the warning.
    assert.equal(detectInternalLeak("I put the soul food place in the context of day 3.").leaks, false);
  });

  test("the compaction-notice stems do not swallow real trip sentences", () => {
    for (const text of [
      "The flight leaves at 9:40 and the hotel is 85% booked, so the budget was raised a little.",
      "Our guide caps the group at 12 people.",
      "Opt for the early train; we set the alarm for 6.",
      "The itinerary was raised with the hotel and they confirmed the room.",
      "התקציב הוגדל ב-85% אז אפשר להזמין.",
    ]) {
      assert.equal(detectInternalLeak(text).leaks, false, text);
    }
  });

  // #380: Hermes 4097709b0c words these differently from the incidents above.
  // test/hermes-mirror.test.ts (AC-2) checks every string in the fixture one by
  // one; these pin the shapes a family would actually see, including the ones
  // with no "/approve session" in them for an old stem to lean on.
  test("the target Hermes' approval prompt is caught in each shape it takes", () => {
    const body = [
      "⚠️ **Hermes wants to run a command that needs your OK**",
      "```",
      "ls /tmp",
      "```",
      "Why it was flagged: dangerous command",
      "",
    ].join("\n");
    for (const tail of [
      "Reply `/approve` to run it once, `/approve session` to allow this pattern for the rest of this session, `/approve always` to allow it permanently, or `/deny` to cancel.\nIf you don't answer within 5 minutes it will NOT run.",
      // A smart-deny or no-session prompt offers only once / deny.
      "Reply `/approve` to run it once, or `/deny` to cancel.\nIf you don't answer within 5 minutes it will NOT run.",
    ]) {
      assert.equal(detectInternalLeak(body + tail).leaks, true, tail);
    }
    // Each part alone: a prompt split across messages, or reworded around one of them.
    assert.equal(detectInternalLeak("⚠️ **Smart DENY — owner override for one operation:**").leaks, true);
    assert.equal(detectInternalLeak("Reply `/approve` to run it once").leaks, true);
    assert.equal(
      detectInternalLeak("⌛ Approval timed out after 5 minutes — the command was NOT run. Ask me to try again.").leaks,
      true,
    );
    // The 2026-09-12 wording still is (old stems are kept one release): see the test above.
  });

  test("the target Hermes' model-fallback notice and any-file truncation warning are caught", () => {
    assert.equal(
      detectInternalLeak(
        "⚠️ Model fallback: gpt-5.6-terra via openai-codex unavailable (rate limited); using claude-haiku-4-5 via anthropic.",
      ).leaks,
      true,
    );
    assert.equal(
      detectInternalLeak("⚠️  Context file AGENTS.md TRUNCATED: 51390 chars exceeds limit of 48000 — trim the file.").leaks,
      true,
    );
  });

  test("the new approval and fallback stems do not swallow real trip sentences", () => {
    for (const text of [
      "The hotel wants to run a late check-in for us, which suits the 11pm landing.",
      "If you answer within the hour, I'll keep the table at the first restaurant.",
      "Reply to the host and I'll book it; the show will not run past midnight.",
      "Plan B if it rains: the fallback is the aquarium, which is a short walk from the station.",
      "The sign says the ride exceeds the limit for small children.",
    ]) {
      assert.equal(detectInternalLeak(text).leaks, false, text);
    }
  });

  // ── The kind of leak (2026-12-05) ────────────────────────────────────────────────────────────────────────────
  //
  // A suppressed message is not always the end of the companion's turn. Hermes sends its OWN notices through the same door
  // while a turn is still running ("sethome" on a session's first message, "Redirected current run", a model fallback). The
  // verdict says which kind it was so the relay can drop a notice and carry on, instead of treating it as the companion's answer.
  describe("the kind of leak", () => {
    test("a gateway notice is a notice: the turn it arrives in carries on", () => {
      for (const text of [
        "↪ Redirected current run. I'll adjust using your correction.",
        "⏩ Steered into current run (2 min elapsed). Your message arrives after the next tool call.",
        "⏳ Queued for the next turn. I'll respond once the current task finishes.",
        "⏳ Subagent working — your message is queued for when it finishes.",
        "⏳ Compressing context — your message is queued for when it finishes.",
        "⚡ Interrupting current task. I'll respond to your message shortly.",
        "\u{1F4EC} No home channel is set for whatsapp. Type /sethome to make this chat your home channel, or ignore to skip.",
        "✅ Home channel set to **Trip** (ID: 12).",
        "\u{1F504} Switched to fallback model: model-a via vendor-a → model-b via vendor-b",
        "⚠️ Model fallback: model-a via vendor-a unavailable (rate limit); using model-b via vendor-b.",
        "ℹ Codex model-a caps context at 272K, so auto-compaction was raised to 85% (from 50%). Opt back out: hermes config set compression.codex_gpt55_autoraise false",
        "⚠️  Context file SOUL.md TRUNCATED: 51390 chars exceeds limit of 48000 — trim the file.",
        "⌛ Approval timed out after 5 minutes — the command was not run. Ask me to try again if you still want it.",
      ]) {
        const verdict = detectInternalLeak(text);
        assert.equal(verdict.leaks, true, text);
        assert.equal(kindOf(text), "gateway_notice", text);
      }
    });

    test("an approval prompt ends the turn: nobody in the room can answer it, so it is NOT a notice (kept as before)", () => {
      for (const text of [
        "⚠️ Dangerous command requires approval:\nrm -rf x\nReply /approve to execute this one operation, /approve session to approve this pattern",
        "⚠️ **Hermes wants to run a command that needs your OK**\n```ls```\nReply `/approve` to run it once, or `/deny` to cancel.\nIf you don't answer within 5 minutes it will NOT run.",
        "Smart deny: owner override applies to this one operation only. Reply `/approve` to run it once.",
      ]) {
        const verdict = detectInternalLeak(text);
        assert.equal(verdict.leaks, true, text);
        assert.equal(kindOf(text), "approval_prompt", text);
      }
    });

    test("what the model wrote is content: tool names, field ids, the router by name", () => {
      for (const text of [
        "I'll call submit_answer_for_chat with that.",
        "It is still listed in optionalRemaining.",
        "אשאל את `dietary` עכשיו",
        "הראוטר ישאל את השאלה הבאה",
      ]) {
        const verdict = detectInternalLeak(text);
        assert.equal(verdict.leaks, true, text);
        assert.equal(kindOf(text), "content", text);
      }
    });

    test("precedence: content outranks an approval prompt outranks a notice, whatever order the stems sit in", () => {
      // A notice stem inside something the model wrote is the model's message: it is the turn's answer, handled as today.
      assert.equal(kindOf("Run /sethome, then call submit_answer_for_chat"), "content");
      assert.equal(kindOf("Run `hermes config set x` and then `dietary` is next"), "content");
      // An approval prompt quotes the command it wants to run, and the command can name a notice stem.
      assert.equal(
        kindOf("⚠️ Dangerous command requires approval:\nhermes config set compression.x false\nReply /approve to execute"),
        "approval_prompt",
      );
      assert.equal(kindOf("Dangerous command requires approval: /sethome here"), "approval_prompt");
    });

    test("not a leak: no kind", () => {
      assert.deepEqual(detectInternalLeak("Try the bakery on the square."), { leaks: false });
      assert.deepEqual(detectInternalLeak(""), { leaks: false });
    });

    test("every string in the Hermes fixture has the kind this table says; none is left unclassified", () => {
      // Drives the per-stem decision from the captured wording, not from recall. A prompt waits for a person; everything else
      // Hermes says about itself is said while the turn is still running. The one prompt-section string that is not a prompt is
      // the timeout notice: the command was NOT run, and the turn goes on without it.
      const NOTICE_IN_PROMPT_SECTION = new Set(["gateway.exec_approval.timed_out_notice"]);
      // Written to Hermes's log, never to a chat (the same exemption as hermes-mirror.test.ts AC-2).
      const NOT_CHAT_FACING = new Set(["agent/prompt_builder.py:_truncate_content:remedy#1"]);
      const seen: string[] = [];
      for (const [key, template] of Object.entries(hermesMirror.approval_prompt_strings)) {
        seen.push(key);
        const expected = NOTICE_IN_PROMPT_SECTION.has(key) ? "gateway_notice" : "approval_prompt";
        assert.equal(kindOf(renderTemplate(template)), expected, key);
      }
      for (const [key, template] of Object.entries(hermesMirror.status_strings)) {
        seen.push(key);
        if (NOT_CHAT_FACING.has(key)) continue;
        assert.equal(kindOf(renderTemplate(template)), "gateway_notice", key);
      }
      assert.ok(seen.length >= 15, `the fixture lost its strings (${seen.length} left)`);
    });
  });

  test("Hermes' 'still working' heartbeat is caught (its English rendering, which is the gateway's default UI language), and a message that merely starts with an hourglass is not", () => {
    // gateway.progress.working_heartbeat, locales/en.yaml: "⏳ Working — {minutes} min{detail}"
    for (const text of ["⏳ Working — 3 min — web_search", "⏳ Working — 3 min", "⏳ working — 12 min — read_file"]) {
      assert.equal(detectInternalLeak(text).leaks, true, text);
      assert.equal(kindOf(text), "gateway_notice", text);
    }
    for (const text of [
      "⏳ Check-in — 15:00",
      "⏳ טיסה — 3 שעות",
      "⏳ Check-in opens in 15 min at the lobby desk, so there is time for a coffee first.",
      "⏳ עוד רגע, בודק",
      "Dinner is at 8, so we have 15 min — plenty of time.",
    ]) {
      assert.equal(detectInternalLeak(text).leaks, false, text);
    }
  });

  test("the relay's own 'one moment' words are never a leak and name no tool", async () => {
    const { INTERIM_WORDS } = await import("../src/relay/interim.js");
    for (const text of [...INTERIM_WORDS.he, ...INTERIM_WORDS.en]) {
      assert.equal(detectInternalLeak(text).leaks, false, text);
      assert.ok(!/[_`]|\d/.test(text), `no identifier or number in: ${text}`);
    }
  });
});
