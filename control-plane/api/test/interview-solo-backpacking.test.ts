/**
 * Interview: Solo and Friends, a lenient "Other", one-person trips, and the backpacking style.
 * Contract: docs/specs/sprint-10/x-interview-solo-and-backpacking.md. Each describe/test names the acceptance criterion
 * it proves. No database: the question machinery is pure; the relay half (AC-3 to AC-6) is relay-other-text-db.test.ts and
 * the session start is interview-backpacker-switch-db.test.ts.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { resolveTypedOption } from "../src/choice-aliases.js";
import { askText, INTAKE_COPY, optionLabel, recapLabel, uiString, unsettledText } from "../src/intake-copy.js";
import {
  buildInterpretPrompt,
  buildExtractIntakePrompt,
  applyProposals,
  type ProposedAnswer,
} from "../src/interpret.js";
import {
  buildRecap,
  buildSessionView,
  INTAKE_QUESTIONS,
  INTAKE_SCHEMA_VERSION,
  isAnswered,
  nextPhase,
  partitionQuestions,
  questionOffered,
  soloWording,
  validateAnswer,
  type AnswerStore,
  type InterviewUiState,
  type IntakeQuestion,
} from "../src/interview.js";

const V = INTAKE_SCHEMA_VERSION;
const q = (id: string): IntakeQuestion => INTAKE_QUESTIONS.find((x) => x.id === id)!;
const choice = (option_id: string) => ({ kind: "choice" as const, option_id, schema_version: V, other_text: null });
const text = (t: string) => ({ kind: "text" as const, text: t, schema_version: V });
const roster = (...names: string[]) => ({
  kind: "structured" as const, schema_version: V,
  data: names.map((name) => ({ name, name_en: name })),
});
const ON: InterviewUiState = { backpackerTrips: true };

/** The questions as the interview offers them, in order, for a record and a session start. */
const offered = (answers: AnswerStore, ui: InterviewUiState = {}) =>
  INTAKE_QUESTIONS.filter((x) => questionOffered(x, answers, ui)).map((x) => x.id);

// ── Always on ────────────────────────────────────────────────────────────────

describe("AC-1: the trip type offers Friends and Solo", () => {
  test("options in order, plus Other", () => {
    assert.deepEqual(q("trip_type").options!.map((o) => o.id), ["family", "group_of_families", "couple", "friends", "solo"]);
    assert.equal(q("trip_type").allowsOther, true);
  });
  test("labels in both languages", () => {
    assert.equal(optionLabel(q("trip_type"), "friends", "en"), "Friends");
    assert.equal(optionLabel(q("trip_type"), "solo", "en"), "Solo");
    assert.equal(optionLabel(q("trip_type"), "friends", "he"), "חברים");
    assert.equal(optionLabel(q("trip_type"), "solo", "he"), "לבד");
  });
  test("a friends and a solo answer validate", () => {
    assert.equal(validateAnswer("trip_type", "friends", null).ok, true);
    assert.equal(validateAnswer("trip_type", "solo", null).ok, true);
  });
});

describe("AC-2: typed friends and solo words resolve to the new options", () => {
  const ids = q("trip_type").options!.map((o) => o.id);
  const resolve = (t: string) => resolveTypedOption("trip_type", t, ids);
  test("friends words", () => {
    for (const word of ["friends", "חברים", "חברות", "חבר'ה", "חברה", "a friends trip", "טיול חברים", "לחברים"]) {
      assert.equal(resolve(word), "friends", word);
    }
  });
  test("solo words", () => {
    for (const word of ["solo", "סולו", "לבד", "alone", "by myself", "on my own", "a solo trip", "אני נוסע לבד"]) {
      assert.equal(resolve(word), "solo", word);
    }
  });
  test("the same negation and one-option-only rules as before", () => {
    assert.equal(resolve("not friends, a family trip"), "family");
    assert.equal(resolve("לא לבד, עם החברים"), "friends");
    assert.equal(resolve("חברים עם המשפחה"), null, "two options named");
    assert.equal(resolve("friends and family"), null);
    assert.equal(resolve("solo with kids"), null, "a word for another kind of trip still blocks");
    assert.equal(resolve("business trip"), null);
  });
  test("the words are no longer 'another kind of trip' that blocks everything", () => {
    assert.equal(resolve("family trip, no friends"), "family");
    assert.equal(resolve("משפחה בלי חברים"), "family");
  });
});

describe("AC-7: one named traveller settles organizer_identity", () => {
  const organizer = q("organizer_identity");
  test("derive: one traveller is the organizer; two or none is not derived", () => {
    assert.equal(organizer.derive!({ travelers: roster("Dana Levi") }), "Dana Levi");
    assert.equal(organizer.derive!({ travelers: roster("Dana", "Omri") }), null);
    assert.equal(organizer.derive!({}), null);
  });
  test("canonicalize: follows the roster to another single name", () => {
    const stale: AnswerStore = { travelers: roster("Omri"), organizer_identity: text("Dana") };
    assert.deepEqual(organizer.canonicalize!(stale), text("Omri"));
    const fresh: AnswerStore = { travelers: roster("Omri"), organizer_identity: text("Omri") };
    assert.equal(organizer.canonicalize!(fresh), null, "already the one name");
    assert.equal(isAnswered(organizer, fresh), true);
  });
  test("two or more travellers: today's behaviour, including an already stored answer", () => {
    const two: AnswerStore = { travelers: roster("Dana", "Omri"), organizer_identity: text("Dana") };
    assert.equal(organizer.canonicalize!(two), null);
    const typed: AnswerStore = { travelers: roster("Dana Levi", "Omri"), organizer_identity: text("Yossi") };
    assert.equal(organizer.canonicalize!(typed), null, "an unmatched answer is left to be asked again");
    assert.equal(isAnswered(organizer, typed), false);
  });
});

describe("AC-8: dietary scope and visibility do not apply to one traveller", () => {
  const ticked: AnswerStore = {
    dietary: { kind: "multi_choice", option_ids: ["vegan"], schema_version: V, other_text: null },
  };
  test("not asked, not outstanding with exactly one traveller", () => {
    const solo: AnswerStore = { ...ticked, travelers: roster("Dana") };
    for (const id of ["dietary_scope", "dietary_visibility"]) {
      assert.equal(questionOffered(q(id), solo, {}), false, id);
      assert.ok(!partitionQuestions(solo).outstanding.includes(id), `${id} is not outstanding`);
    }
    const view = buildSessionView("s", "t", "interviewing", solo, {}, "en", "optional");
    assert.ok(!view.optionalRemaining.some((x) => x.id.startsWith("dietary_")), "dietary itself is still asked");
    assert.ok(view.optionalRemaining.some((x) => x.id === "dietary") || isAnswered(q("dietary"), solo));
  });
  test("two travellers, or no roster yet: still asked as before", () => {
    for (const travelers of [roster("Dana", "Omri"), undefined]) {
      const answers: AnswerStore = travelers ? { ...ticked, travelers } : { ...ticked };
      assert.equal(questionOffered(q("dietary_scope"), answers, {}), true);
      assert.ok(partitionQuestions(answers).outstanding.includes("dietary_scope"));
      const view = buildSessionView("s", "t", "interviewing", answers, {}, "en", "optional");
      assert.ok(view.optionalRemaining.some((x) => x.id === "dietary_scope"));
      assert.ok(view.optionalRemaining.some((x) => x.id === "dietary_visibility"));
    }
  });
});

describe("AC-9: one person with only a name is a complete answer", () => {
  test("the validator accepts and records it", () => {
    const checked = validateAnswer("travelers", null, null, INTAKE_QUESTIONS, [{ name: "Dana" }]);
    assert.equal(checked.ok, true);
    assert.deepEqual((checked as { answer: { data: unknown } }).answer.data, [{ name: "Dana" }]);
  });
  test("a bare headcount is still refused", () => {
    assert.equal(validateAnswer("travelers", null, null, INTAKE_QUESTIONS, [{ count: 1 }]).ok, false);
  });
  test("the reader's rules say age and family are optional (typed message and document prompts)", () => {
    const typed = buildInterpretPrompt({ sourceText: "x", outstanding: ["travelers"], language: "en" });
    const document = buildExtractIntakePrompt({ documentText: "x", outstanding: ["travelers"], language: "en" });
    for (const prompt of [typed, document]) {
      assert.match(prompt, /One person with only a name is a complete answer/);
      assert.match(prompt, /Age and family are optional/);
    }
    assert.match(q("travelers").prompt, /One person with only a name is a complete answer/);
  });
});

describe("AC-10: solo wording", () => {
  const SOLO = {
    travelers: { en: "Who is travelling? If it's just you, your name is enough.", he: "מי בטיול? אם הטיול לבד, מספיק שם." },
    return_date: { en: "When do you head home?", he: "מתי החזרה הביתה?" },
    bot_name: {
      en: "What should the trip assistant be called? Give the name you'd actually type.",
      he: "איך לקרוא לעוזר הטיול? השם שנוח להקליד.",
    },
  } as const;

  test("trip_type solo, roster not known yet: the asks use the solo copy", () => {
    const answers: AnswerStore = { trip_type: choice("solo") };
    assert.equal(soloWording(answers), true);
    const view = buildSessionView("s", "t", "interviewing", answers, {}, "en", "essentials");
    const asked = [view.nextQuestion, ...view.optionalRemaining].filter(Boolean) as IntakeQuestion[];
    for (const id of ["travelers", "return_date", "bot_name"] as const) {
      for (const language of ["en", "he"] as const) {
        const question = (id === "bot_name" ? view.optionalRemaining.concat(INTAKE_QUESTIONS.filter((x) => x.id === id)) : asked)
          .map((x) => ({ ...x, solo: true }))
          .find((x) => x.id === id) ?? { ...q(id), solo: true };
        assert.equal(askText(question, language), SOLO[id][language], `${id} ${language}`);
      }
    }
  });

  test("the session view hands the router the solo copy for the question it asks next", () => {
    const answers: AnswerStore = {
      trip_type: choice("solo"), destination: text("Peru"), departure_date: text("2027-03-01"),
    };
    const view = buildSessionView("s", "t", "interviewing", answers, {}, "en", "essentials");
    assert.equal(view.nextQuestion?.id, "return_date");
    assert.equal(askText(view.nextQuestion!, "en"), "When do you head home?");
    assert.equal(askText(view.nextQuestion!, "he"), "מתי החזרה הביתה?");
  });

  test("exactly one traveller on the roster: solo whatever the trip type says", () => {
    assert.equal(soloWording({ trip_type: choice("family"), travelers: roster("Dana") }), true);
    assert.equal(soloWording({ trip_type: choice("solo"), travelers: roster("Dana", "Omri") }), false, "the roster decides once known");
  });

  test("the constraints ask does not mention family dynamics", () => {
    const solo = { ...q("constraints"), solo: true };
    for (const language of ["en", "he"] as const) {
      const ask = askText(solo, language);
      assert.doesNotMatch(ask, /famil|משפחת/i, ask);
    }
  });

  test("every other trip keeps today's copy byte for byte", () => {
    const ASKS = {
      travelers: ["Who's coming? Names and ages, and which family each person belongs to.", "מי מגיע לטיול? שם וגיל של כל אחד, ולאיזו משפחה הוא שייך."],
      return_date: ["What day does everyone head home?", "מתי חוזרים הביתה?"],
      bot_name: [
        "What should the trip assistant be called? Give the name people would actually type — both, if your group writes in two languages.",
        "איך לקרוא לעוזר של הטיול? תנו את השם שבאמת יקלידו — ואם בקבוצה כותבים בשתי שפות, תנו את שניהם.",
      ],
      constraints: [
        "Anything the group needs accommodated — mobility, budget expectations, family dynamics?",
        "יש משהו שצריך להתחשב בו — ניידות, ציפיות תקציב, דינמיקה משפחתית?",
      ],
    } as const;
    const group: AnswerStore = { trip_type: choice("family"), travelers: roster("Dana", "Omri") };
    assert.equal(soloWording(group), false);
    const view = buildSessionView("s", "t", "interviewing", group, {}, "en", "optional");
    for (const [id, [en, he]] of Object.entries(ASKS)) {
      assert.equal(askText(q(id), "en"), en, id);
      assert.equal(askText(q(id), "he"), he, id);
      const shown = [view.nextQuestion, ...view.optionalRemaining].find((x) => x?.id === id);
      if (shown) assert.equal(shown, q(id), `${id}: the very same question object, not a copy`);
    }
  });

  test("the re-ask of an unsettled return date does not say everyone to one person", () => {
    const solo = { ...q("return_date"), solo: true };
    assert.doesNotMatch(unsettledText(solo, "2027-01-01", "en"), /everyone/);
    assert.match(unsettledText(q("return_date"), "2027-01-01", "en"), /everyone/);
  });
});

// ── Behind the switch ────────────────────────────────────────────────────────

/** Literal baseline captured from the tree BEFORE this change (see the handover): the questions every trip type is asked. */
const BASELINE_ORDER = [
  "trip_type", "destination", "trip_interests", "departure_date", "return_date", "timezone", "travelers", "phases",
  "travel_anchors", "constraints", "trip_pace", "dietary", "dietary_scope", "dietary_visibility", "organizer_identity",
  "bot_name", "bot_gender", "bot_tone", "bot_proactive", "bot_limits", "planning_help",
];
const BASELINE_RECAP_EN = [
  "Trip type", "Destination", "Interests", "Starts", "Ends", "Timezone", "Travellers", "Stops", "Booked already",
  "To accommodate", "Pace", "Food", "Who that applies to", "Food needs shared with", "Organizer", "Assistant name",
  "Assistant voice", "Assistant tone", "Sends on its own", "Assistant limits", "Noted for later",
];
const BASELINE_RECAP_HE = [
  "סוג הטיול", "יעד", "תחומי עניין", "תאריך יציאה", "תאריך חזרה", "אזור זמן", "נוסעים", "תחנות", "הזמנות קיימות",
  "התחשבויות", "קצב", "מגבלות אכילה", "למי זה נוגע", "מגבלות האכילה משותפות עם", "המארגן", "שם העוזר", "לשון פנייה",
  "סגנון", "יוזמה", "גבולות לעוזר", "לסמן להמשך",
];

/** A record with every baseline question answered, for any trip type. */
function fullRecord(tripType: string): AnswerStore {
  const answers: AnswerStore = {};
  for (const id of BASELINE_ORDER) {
    const question = q(id);
    if (question.type === "choice") answers[id] = choice(id === "trip_type" ? tripType : question.options![0]!.id);
    else if (question.type === "multi_choice") answers[id] = { kind: "multi_choice", option_ids: [question.options![1]!.id], schema_version: V, other_text: null };
    else if (question.type === "text") answers[id] = text(id === "organizer_identity" ? "Dana" : "x");
    else answers[id] = { kind: "structured", schema_version: V, data: question.dataShape === "array" ? [{ name: "Dana" }, { name: "Omri" }] : { a: "b" } };
  }
  return answers;
}

describe("AC-12: with the switch off nothing changes for any existing trip type", () => {
  for (const tripType of ["family", "group_of_families", "couple"]) {
    test(`${tripType}: the question list, order and recap are the baseline`, () => {
      const answers = fullRecord(tripType);
      // Switch off is the absent flag, and also an explicit false or anything but the literal true.
      for (const ui of [{}, { backpackerTrips: false }, { backpackerTrips: "true" as unknown as boolean }]) {
        assert.deepEqual(offered(answers, ui), BASELINE_ORDER, "offered questions, in order");
        assert.deepEqual(buildRecap(answers, INTAKE_QUESTIONS, "en").map((r) => r.prompt), BASELINE_RECAP_EN);
        assert.deepEqual(buildRecap(answers, INTAKE_QUESTIONS, "he").map((r) => r.prompt), BASELINE_RECAP_HE);
      }
      assert.deepEqual(INTAKE_QUESTIONS.filter((x) => !x.switch).map((x) => x.id), BASELINE_ORDER, "the always-on list");
    });
  }

  test("the walk: the next question after trip_type is destination, and pace is still asked", () => {
    const afterType: AnswerStore = { trip_type: choice("family") };
    const view = buildSessionView("s", "t", "interviewing", afterType, {}, "en", "essentials");
    assert.equal(view.nextQuestion?.id, "destination");
    assert.ok(!view.optionalRemaining.some((x) => x.id === "trip_style" || x.id === "daily_budget"));
    const paced = buildSessionView("s", "t", "interviewing", { ...fullRecord("family"), trip_pace: undefined as never }, {}, "en", "optional");
    assert.ok(paced.optionalRemaining.some((x) => x.id === "trip_pace"));
  });

  test("trip_style and daily_budget are never outstanding, so the reader is never offered them", () => {
    const outstanding = partitionQuestions({ trip_type: choice("family") }, INTAKE_QUESTIONS, {}).outstanding;
    assert.ok(!outstanding.includes("trip_style") && !outstanding.includes("daily_budget"));
    const prompt = buildInterpretPrompt({ sourceText: "x", outstanding, language: "en" });
    assert.doesNotMatch(prompt, /trip_style|daily_budget|backpack|ABOUT THE TRAVEL STYLE/i);
  });

  test("a stored answer under a switch that is off does not take the pace question away", () => {
    const answers: AnswerStore = { ...fullRecord("family"), trip_style: choice("backpacking") };
    delete (answers as Record<string, unknown>).trip_pace;
    const view = buildSessionView("s", "t", "interviewing", answers, {}, "en", "optional");
    assert.ok(view.optionalRemaining.some((x) => x.id === "trip_pace"));
    assert.ok(!view.optionalRemaining.some((x) => x.id === "daily_budget"));
  });

  test("a proposal for either is refused as not outstanding", () => {
    const proposal = (questionId: string, value: ProposedAnswer["value"]): ProposedAnswer =>
      ({ questionId, value, confidence: 0.95, evidence: "backpacking", sourceMessageId: "m1" });
    const outstanding = partitionQuestions({ trip_type: choice("family") }).outstanding;
    const decided = applyProposals(
      [proposal("trip_style", { kind: "choice", optionId: "backpacking" }), proposal("daily_budget", { kind: "text", text: "backpacking" })],
      { sourceText: "backpacking", outstanding, answered: [], pendingQuestionId: null },
    );
    assert.equal(decided.accepted.length, 0);
  });
});

describe("AC-13: switch on, the travel style is asked right after the trip type", () => {
  test("a router-owned optional choice that never blocks confirmation", () => {
    const style = q("trip_style");
    assert.equal(style.type, "choice");
    assert.deepEqual(style.options!.map((o) => o.id), ["planned", "backpacking"]);
    assert.equal(style.required, false);
    assert.equal(style.routerOwned, true);
    assert.equal(style.switch, "backpacker_trips");
    assert.equal(style.allowsOther, undefined);
  });
  test("it sits right after trip_type in the list and is next once the type is answered", () => {
    const ids = INTAKE_QUESTIONS.map((x) => x.id);
    assert.equal(ids[ids.indexOf("trip_type") + 1], "trip_style");
    const view = buildSessionView("s", "t", "interviewing", { trip_type: choice("friends") }, ON, "en", "essentials");
    assert.equal(view.nextQuestion?.id, "trip_style");
    assert.equal(view.nextQuestion?.required, false);
    const before = buildSessionView("s", "t", "interviewing", {}, ON, "en", "essentials");
    assert.equal(before.nextQuestion?.id, "trip_type", "the trip type still comes first");
  });
  test("answered or skipped, the walk goes on to the destination", () => {
    const answered = buildSessionView("s", "t", "interviewing", { trip_type: choice("friends"), trip_style: choice("planned") }, ON, "en", "essentials");
    assert.equal(answered.nextQuestion?.id, "destination");
    const skipped = buildSessionView("s", "t", "interviewing", { trip_type: choice("friends") }, { ...ON, skipped: ["trip_style"] }, "en", "essentials");
    assert.equal(skipped.nextQuestion?.id, "destination");
  });
  test("it never makes the essentials unfinished: required questions alone decide the phase", () => {
    const answers = fullRecord("friends");
    assert.equal(nextPhase("essentials", answers, INTAKE_QUESTIONS, ON), "optional");
  });
  test("the reader finds it in any message and the question is then not asked", () => {
    const outstanding = partitionQuestions({}, INTAKE_QUESTIONS, ON).outstanding;
    assert.ok(outstanding.includes("trip_style"));
    const prompt = buildInterpretPrompt({ sourceText: "x", outstanding, language: "en" });
    assert.match(prompt, /ABOUT THE TRAVEL STYLE/);
    for (const word of ["backpacking", "תרמילאים", "תרמילאות", "טיול תרמילאים", "מוצ'ילרים"]) assert.ok(prompt.includes(word), word);
    const decided = applyProposals(
      [{ questionId: "trip_style", value: { kind: "choice", optionId: "backpacking" }, confidence: 0.95, evidence: "טיול תרמילאים", sourceMessageId: "m1" }],
      { sourceText: "אנחנו יוצאים לטיול תרמילאים בפרו", outstanding, answered: [], pendingQuestionId: null },
    );
    assert.equal(decided.accepted.length, 1);
    assert.deepEqual(decided.accepted[0]!.answer, choice("backpacking"));
    const after = buildSessionView("s", "t", "interviewing", { trip_type: choice("friends"), trip_style: choice("backpacking") }, ON, "en", "essentials");
    assert.notEqual(after.nextQuestion?.id, "trip_style");
  });
  test("the trip-type rule of the reader knows Friends and Solo", () => {
    const prompt = buildInterpretPrompt({ sourceText: "x", outstanding: ["trip_type"], language: "en" });
    assert.match(prompt, /Friends/);
    assert.match(prompt, /Solo/);
  });
  test("the skip and finished buttons: an essentials-walk question carries Skip alone", async () => {
    const { renderQuestion } = await import("../src/chat-router.js");
    const rows = renderQuestion(q("trip_style"), [], "en").replyMarkup!.inline_keyboard.flat().map((b) => b.callback_data);
    assert.ok(rows.some((d) => d.startsWith("a:trip_style:")));
    assert.ok(rows.includes("k:trip_style"), "Skip");
    assert.ok(!rows.includes("c:done"), "no That's everything while the essentials are still being asked");
    const pace = renderQuestion(q("trip_pace"), [], "en").replyMarkup!.inline_keyboard.flat().length;
    const style = renderQuestion(q("trip_style"), [], "en").replyMarkup!.inline_keyboard.flat().length;
    assert.equal(style, 2 /* options */ + 1 /* skip */);
    assert.equal(pace, 3 /* options */ + 2 /* skip + finished */);
  });
});

describe("AC-14: Backpacking asks the daily budget and not the pace", () => {
  const backpacking: AnswerStore = { ...fullRecord("friends"), trip_style: choice("backpacking") };
  const drop = (answers: AnswerStore, ...ids: string[]) => {
    const copy = { ...answers } as Record<string, unknown>;
    for (const id of ids) delete copy[id];
    return copy as AnswerStore;
  };
  test("daily_budget is optional text, max 120", () => {
    const budget = q("daily_budget");
    assert.equal(budget.type, "text");
    assert.equal(budget.required, false);
    assert.equal(budget.maxLength, 120);
    assert.equal(validateAnswer("daily_budget", null, "x".repeat(120)).ok, true);
    assert.deepEqual(validateAnswer("daily_budget", null, "x".repeat(121)), { ok: false, reason: "TEXT_TOO_LONG" });
  });
  test("Backpacking: asked; pace does not apply", () => {
    const view = buildSessionView("s", "t", "interviewing", drop(backpacking, "trip_pace", "daily_budget"), ON, "en", "optional");
    assert.ok(view.optionalRemaining.some((x) => x.id === "daily_budget"));
    assert.ok(!view.optionalRemaining.some((x) => x.id === "trip_pace"));
  });
  test("Planned: pace is asked and the budget is not", () => {
    const planned = { ...backpacking, trip_style: choice("planned") };
    const view = buildSessionView("s", "t", "interviewing", drop(planned, "trip_pace", "daily_budget"), ON, "en", "optional");
    assert.ok(view.optionalRemaining.some((x) => x.id === "trip_pace"));
    assert.ok(!view.optionalRemaining.some((x) => x.id === "daily_budget"));
  });
  test("no style answer yet: the budget waits for it", () => {
    const view = buildSessionView("s", "t", "interviewing", drop(fullRecord("friends"), "trip_pace", "daily_budget"), ON, "en", "optional");
    assert.ok(!view.optionalRemaining.some((x) => x.id === "daily_budget"));
  });
  test("switch off: a stored Backpacking answer is not asked for a budget", () => {
    const view = buildSessionView("s", "t", "interviewing", drop(backpacking, "trip_pace", "daily_budget"), {}, "en", "optional");
    assert.ok(!view.optionalRemaining.some((x) => x.id === "daily_budget"));
  });
});

describe("AC-16: every new string exists in English and Hebrew", () => {
  test("question copy", () => {
    for (const id of ["trip_style", "daily_budget"]) {
      const copy = INTAKE_COPY[id]!;
      for (const language of ["en", "he"] as const) {
        assert.ok(copy.ask[language].length > 5, `${id} ask ${language}`);
        assert.ok(copy.recap[language].length > 2, `${id} recap ${language}`);
      }
    }
    for (const option of ["planned", "backpacking"]) {
      for (const language of ["en", "he"] as const) assert.ok(optionLabel(q("trip_style"), option, language).length > 5);
    }
    for (const id of ["travelers", "return_date", "bot_name", "constraints"]) {
      for (const language of ["en", "he"] as const) assert.ok(INTAKE_COPY[id]!.askSolo![language].length > 5, `${id} ${language}`);
    }
    for (const language of ["en", "he"] as const) {
      assert.ok(recapLabel(q("trip_style"), language).length > 2);
      assert.ok(uiString("otherDoesntFit", language).length > 10);
    }
  });
  test("the Hebrew of the new strings is singular and has no slash forms", () => {
    const hebrew: string[] = [];
    for (const id of ["trip_style", "daily_budget"]) hebrew.push(INTAKE_COPY[id]!.ask.he, INTAKE_COPY[id]!.recap.he);
    for (const option of Object.values(INTAKE_COPY.trip_style!.options!)) hebrew.push(option.he);
    for (const id of ["travelers", "return_date", "bot_name", "constraints"]) hebrew.push(INTAKE_COPY[id]!.askSolo!.he);
    hebrew.push(INTAKE_COPY.return_date!.unsettledSolo!.he, uiString("otherDoesntFit", "he"));
    hebrew.push(INTAKE_COPY.trip_type!.options!.friends!.he, INTAKE_COPY.trip_type!.options!.solo!.he);
    for (const line of hebrew) {
      assert.doesNotMatch(line, /[א-ת]\/[א-ת]/, `slash form in ${line}`);
      // Plural-you verb endings the owner's rule forbids for one reader (תנו, ספרו, אתם, שלכם ...)
      assert.doesNotMatch(line, /\b(תנו|ספרו|בחרו|כתבו|אתם|שלכם|לכם)\b/, `plural address in ${line}`);
    }
  });
});
