/**
 * Open-ended trips, OE1 "Unblock": the interview takes "no end date yet"
 * (docs/specs/sprint-10/x-backpacker-open-end.md: AC-1 to AC-3, AC-9 and the switch-off byte identity of AC-1 and AC-6).
 *
 * The pure half: the stored form, the validator, what is satisfied and in order, the keyboard row, the recap. What
 * needs a database (the switch read live, the relay, the card) is `interview-open-end-db.test.ts`.
 *
 * `fixtures/open-end-switch-off-goldens.json` was captured from the tree BEFORE this change (6f748fdd): the question as
 * the router draws it, and the reader's prompt, with nothing about the return said. "Switch off is byte-identical" is
 * asserted against that file, not against the code under test.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { renderQuestion } from "../src/chat-router.js";
import { INTAKE_COPY, optionLabel, uiString } from "../src/intake-copy.js";
import { buildInterpretPrompt } from "../src/interpret.js";
import {
  INTAKE_QUESTIONS,
  INTAKE_SCHEMA_VERSION,
  buildRecap,
  datesInOrder,
  isOpenEnd,
  validateAnswer,
  type AnswerStore,
} from "../src/interview.js";

const RETURN = INTAKE_QUESTIONS.find((q) => q.id === "return_date")!;
const OPEN = { kind: "choice", option_id: "open", schema_version: INTAKE_SCHEMA_VERSION, other_text: null } as const;
const text = (value: string) => ({ kind: "text", schema_version: INTAKE_SCHEMA_VERSION, text: value }) as const;

describe("AC-2: validateAnswer stores 'no end date yet' as a choice, only when it is allowed", () => {
  test("allowed: the stored form, exactly", () => {
    const checked = validateAnswer("return_date", "open", null, INTAKE_QUESTIONS, undefined, undefined, { openEndAllowed: true });
    assert.deepEqual(checked, { ok: true, answer: OPEN });
  });

  test("not allowed, or not said: INCOMPLETE_ANSWER, as today", () => {
    for (const context of [undefined, {}, { openEndAllowed: false }, { answers: {} }]) {
      const checked = validateAnswer("return_date", "open", null, INTAKE_QUESTIONS, undefined, undefined, context);
      assert.equal(checked.ok, false, JSON.stringify(context));
      assert.equal(!checked.ok && checked.reason, "INCOMPLETE_ANSWER");
    }
  });

  test("any other non-date text is refused as today, allowed or not", () => {
    for (const word of ["open-ended", "no end date", "don't know yet", "soon", "x"]) {
      for (const openEndAllowed of [true, false]) {
        const typed = validateAnswer("return_date", null, word, INTAKE_QUESTIONS, undefined, undefined, { openEndAllowed });
        assert.equal(!typed.ok && typed.reason, "INCOMPLETE_ANSWER", `${word} typed (${openEndAllowed})`);
        const asOption = validateAnswer("return_date", word, null, INTAKE_QUESTIONS, undefined, undefined, { openEndAllowed });
        assert.equal(!asOption.ok && asOption.reason, "INCOMPLETE_ANSWER", `${word} as an option (${openEndAllowed})`);
      }
    }
  });

  test("a day is still a day, allowed or not; and 'open' is only ever the RETURN's answer", () => {
    for (const openEndAllowed of [true, false]) {
      const day = validateAnswer("return_date", null, "2027-05-03", INTAKE_QUESTIONS, undefined, undefined, { openEndAllowed });
      assert.deepEqual(day, { ok: true, answer: text("2027-05-03") });
    }
    const departure = validateAnswer("departure_date", "open", null, INTAKE_QUESTIONS, undefined, undefined, { openEndAllowed: true });
    assert.equal(departure.ok, false, "the departure cannot be open");
    const destination = validateAnswer("destination", "open", null, INTAKE_QUESTIONS, undefined, undefined, { openEndAllowed: true });
    assert.deepEqual(destination, { ok: true, answer: text("open") }, "an ordinary text question takes the word as it always did");
  });
});

describe("AC-3: an open return is settled, satisfies its question and is in order", () => {
  const answers = (extra: AnswerStore): AnswerStore => ({ departure_date: text("2027-03-05"), ...extra });

  test("return_date.satisfiedBy is true for an open answer, with or without a departure", () => {
    assert.equal(RETURN.satisfiedBy!(answers({ return_date: OPEN })), true);
    assert.equal(RETURN.satisfiedBy!({ return_date: OPEN }), true);
  });

  test("datesInOrder is true for it, even against a departure in the future or the past", () => {
    assert.equal(datesInOrder(answers({ return_date: OPEN })), true);
    assert.equal(datesInOrder({ departure_date: text("2020-01-01"), return_date: OPEN }), true);
  });

  test("a day before the departure is still out of order, as ever", () => {
    assert.equal(datesInOrder(answers({ return_date: text("2027-03-01") })), false);
    assert.equal(RETURN.satisfiedBy!(answers({ return_date: text("2027-03-01") })), false);
  });

  test("isOpenEnd reads only the stored choice 'open'", () => {
    assert.equal(isOpenEnd({ return_date: OPEN }), true);
    assert.equal(isOpenEnd({}), false);
    assert.equal(isOpenEnd({ return_date: text("open") }), false, "the WORD is not the answer");
    assert.equal(isOpenEnd({ return_date: { ...OPEN, option_id: "maybe" } }), false);
    assert.equal(isOpenEnd({ return_date: text("2027-05-03") }), false);
  });
});

describe("AC-9: the recap says 'No end date yet' (and never 'open')", () => {
  test("English and Hebrew", () => {
    const recap = (language: "en" | "he") => buildRecap({ return_date: OPEN }, INTAKE_QUESTIONS, language).find((e) => e.questionId === "return_date")!;
    assert.deepEqual([recap("en").prompt, recap("en").answerLabel], ["Ends", "No end date yet"]);
    assert.deepEqual([recap("he").prompt, recap("he").answerLabel], ["תאריך חזרה", "אין עדיין תאריך חזרה"]);
  });

  test("a dated return still reads as a date in words, never as the format", () => {
    const entry = buildRecap({ return_date: text("2027-05-03") }, INTAKE_QUESTIONS, "en").find((e) => e.questionId === "return_date")!;
    assert.equal(entry.answerLabel, "May 3, 2027");
  });

  test("the button and the recap say the same thing, from one string", () => {
    for (const language of ["en", "he"] as const) {
      assert.equal(uiString("noEndDateYet", language), optionLabel(RETURN, "open", language));
      assert.equal(INTAKE_COPY.return_date!.options!.open![language], uiString("noEndDateYet", language));
    }
    assert.equal(uiString("noEndDateYet", "en"), "No end date yet");
    assert.equal(uiString("noEndDateYet", "he"), "אין עדיין תאריך חזרה");
  });
});

describe("AC-1: the keyboard, as the router draws it", () => {
  const button = (language: "en" | "he") => ({ id: "open", label: uiString("noEndDateYet", language), value: "open" });

  test("one extra row, whose callback records option_id 'open'", () => {
    const rendered = renderQuestion(RETURN, [], "en", null, { choices: [button("en")] });
    assert.deepEqual(rendered.replyMarkup, { inline_keyboard: [[{ text: "No end date yet", callback_data: "a:return_date:open" }]] });
    assert.equal(rendered.text, "What day does everyone head home?", "the question itself is unchanged, byte for byte");
  });

  test("on the first ask, a re-ask's body and the unsettled ask, in both languages and for one person", () => {
    for (const language of ["en", "he"] as const) {
      for (const solo of [false, true]) {
        const question = solo ? { ...RETURN, solo: true } : RETURN;
        for (const fromRecord of [{}, { unsettled: "2026-01-02" }]) {
          const without = renderQuestion(question, [], language, null, fromRecord);
          const withButton = renderQuestion(question, [], language, null, { ...fromRecord, choices: [button(language)] });
          const label = `${language} ${solo ? "solo" : "group"} ${JSON.stringify(fromRecord)}`;
          assert.equal(withButton.text, without.text, `${label}: the words are the same`);
          assert.deepEqual(withButton.replyMarkup?.inline_keyboard, [[{ text: uiString("noEndDateYet", language), callback_data: "a:return_date:open" }]], label);
        }
      }
    }
  });

  test("the callback fits Telegram's 64 bytes", () => {
    const rendered = renderQuestion(RETURN, [], "he", null, { choices: [button("he")] });
    assert.ok(Buffer.byteLength(rendered.replyMarkup!.inline_keyboard[0]![0]!.callback_data!) <= 64);
  });
});

describe("AC-1 and AC-6: with the switch off, nothing is different (against what 6f748fdd produced)", () => {
  const goldens = JSON.parse(readFileSync(new URL("./fixtures/open-end-switch-off-goldens.json", import.meta.url), "utf8")) as Record<string, unknown>;

  test("the return question and its keyboard, every way it is asked", () => {
    for (const lang of ["en", "he"] as const) {
      for (const solo of [false, true]) {
        const question = solo ? { ...RETURN, solo: true } : RETURN;
        const tag = `${lang}.${solo ? "solo" : "group"}`;
        assert.deepEqual(renderQuestion(question, [], lang, null, {}), goldens[`plain.${tag}`], `plain.${tag}`);
        assert.deepEqual(renderQuestion(question, [], lang, null, { unsettled: "2026-01-02" }), goldens[`unsettled.${tag}`], `unsettled.${tag}`);
        assert.deepEqual(renderQuestion(question, [], lang, "Phrased by the agent?", {}), goldens[`agent.${tag}`], `agent.${tag}`);
      }
    }
  });

  test("the reader's prompt, with the switch off or never said", () => {
    const base = {
      sourceText: "back on 3 May", outstanding: ["return_date", "destination"], language: "en", onScreen: "return_date", answered: ["trip_type"],
      correctable: [{ id: "trip_type", current: "Family" }, { id: "departure_date", current: "1 March 2027" }],
    };
    const asSummary = { ...base, summaryOnScreen: true, answered: ["return_date", "trip_type"], outstanding: ["destination"], correctable: [{ id: "return_date", current: "3 May 2027" }] };
    const cases: [string, Parameters<typeof buildInterpretPrompt>[0]][] = [
      ["prompt.outstanding", base],
      ["prompt.he", { ...base, language: "he" }],
      ["prompt.summary", asSummary],
      ["prompt.nonreturn", { ...base, outstanding: ["destination"], onScreen: "destination" }],
    ];
    for (const [key, args] of cases) {
      assert.equal(buildInterpretPrompt(args), goldens[key], `${key}: never said`);
      assert.equal(buildInterpretPrompt({ ...args, openEndAllowed: false }), goldens[key], `${key}: said off`);
    }
  });
});
