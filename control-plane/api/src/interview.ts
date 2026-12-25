import { createHash, randomBytes } from "node:crypto";
import { namedTravellerCount, normalizeIdentity, resolveOrganizer, rosterChoices, rosterChoicesFor, soleTravellerName, type OrganizerMatch, type RosterChoice } from "./organizer-identity.js";
import { featureEnabled } from "./feature-switches.js";
import { LIVE_INTAKE_SESSION_PREDICATE } from "./organizer-trips.js";
import type pg from "pg";
import { assertCanonicalRecordSafe, UnsafeCanonicalRecordError } from "./canonical.js";
// The country_reference key. Shared, not local, because destination-info-store's
// fan-out UPDATE has to address the very rows saveConsularContacts writes here —
// see country-key.ts for what divergence costs.
import { normaliseCountryKey as normaliseCountry } from "./country-key.js";
import { consumeEnrollmentInTx, pausedInterviewSessionId } from "./enrollment.js";
import { digestTelegramId, isPrivateChatId, type TelegramName } from "./identity.js";
import { linkTelegramOrganizerInTx, organizerBindingVerdict, tripHasInterviewSession } from "./organizer-trips.js";
import {
  coerceLanguage,
  DEFAULT_LANGUAGE,
  knownStopConfirmText,
  optionLabel,
  readableDate,
  recapLabel,
  uiString,
  type Language,
} from "./intake-copy.js";
import { structuredLog } from "./redaction.js";
import { nativeDestinationFor, parseNativeNames, type NativeNames } from "./native-names.js";
import { listTripDocuments } from "./document-registry.js";
import { canonical, entryIdentity, stripVisitMarkers } from "./answer-merge.js";
import { looksLikeDate, placeYearlessDay, readDayMonth, readFullDate } from "./date-words.js";
import { applyOps, draftDigest, warningLines, type Line, type Op } from "./typed-changes.js";
import { listAnswerSources, type SourceDisposition } from "./answer-provenance.js";

/**
 * Which documents support which confirmed answers, pinned to the version being
 * confirmed.
 *
 * Provenance rows name an entry by its identity (answer-merge.ts
 * `entryIdentity`). That is right while an answer is still changing, and wrong
 * for anything downstream: the provisioning worker is Python, and re-deriving
 * "the same entry" there would be a second copy of the identity rules, free to
 * drift from this one. So identity is resolved ONCE, here, against the answers
 * this version freezes, into a plain index into that answer's list. The version
 * is immutable, so the index is too.
 *
 * A source whose entry no longer resolves to exactly one entry — renamed,
 * removed, or now indistinguishable from another — is left out rather than
 * guessed. A missing link reads as "no source shown"; a guessed one would put
 * one hotel's voucher on another hotel's card.
 */
async function confirmedSources(
  db: Pick<pg.PoolClient, "query">,
  tripId: string,
  answers: AnswerStore,
): Promise<{ questionId: string; index: number | null; documentId: string; disposition: SourceDisposition; paths: string[] }[]> {
  const strength: Partial<Record<SourceDisposition, number>> = { accepted: 3, filled: 2, unchanged: 1 };
  const chosen = new Map<string, { questionId: string; index: number | null; documentId: string; disposition: SourceDisposition; paths: string[] }>();
  for (const row of await listAnswerSources(db, tripId)) {
    if (!strength[row.disposition]) continue;
    const answer = answers[row.questionId] as { data?: unknown } | undefined;
    if (!answer) continue;
    let index: number | null = null;
    if (row.entryKey !== "") {
      const data = Array.isArray(answer.data) ? answer.data : [];
      const matches = data.flatMap((entry, i) => (entryIdentity(entry) === row.entryKey ? [i] : []));
      if (matches.length !== 1) continue;
      index = matches[0]!;
    }
    const key = `${row.questionId}|${index ?? ""}|${row.documentId}`;
    const held = chosen.get(key);
    // Which fields a document supplied is kept across its rows: a voucher that
    // FILLED an accommodation is the right source for a hotel card, where the
    // plan that merely named the stay is not.
    const paths = [...new Set([...(held?.paths ?? []), ...row.paths])];
    const disposition = !held || strength[row.disposition]! > strength[held.disposition]! ? row.disposition : held.disposition;
    chosen.set(key, { questionId: row.questionId, index, documentId: row.documentId, disposition, paths });
  }
  return [...chosen.values()];
}

function generateId(prefix: string): string {
  return `${prefix}_${randomBytes(16).toString("hex")}`;
}

function sha256hex(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

export function sessionTokenDigest(token: string): string {
  return `sha256:${sha256hex(token)}`;
}

// ── Question schema (versioned) ──────────────────────────────────────────────

// Bumped to 2 when the persona/dietary/pace questions and the 'multi_choice'
// type landed. Nothing branches on this at read time — a stored answer's
// schema_version records which question set produced it, and an answer of
// kind 'multi_choice' could not have come from v1. Releases advertise the
// range they accept via releases.data_schema_min/max, so a bump here needs a
// matching widening there or generatePlan finds no eligible release.
//
// Bumped to 3 when `group_size` and `trip_duration` were REMOVED, headcount
// being counted off the traveler roster and duration being the difference
// between the two date questions (capture ledger, Step 3 #3 and #4).
//
// This bump is doing more work than 1 -> 2 did. That one was additive —
// migration 0018 could widen a single release to serve both because every new
// question was optional and transform_intake reproduced its v1 output exactly
// when they were absent. Removing REQUIRED questions is not additive: a
// release sealed before this change carries a transformer that lists both in
// REQUIRED_QUESTIONS and raises on a v3 intake. The version is what makes that
// release visibly ineligible in generatePlan instead of failing at transform
// time, with a confirmed intake and nowhere to go. See migration 0032.
export const INTAKE_SCHEMA_VERSION = 3;

/**
 * Question ids that USED to be asked and can still appear in a stored intake.
 *
 * An intake version is immutable, so every intake confirmed before v3 still
 * carries `group_size` and `trip_duration` — and a correction to one of those
 * trips submits the whole answer set back. Without this, the correction path's
 * unknown-key check would reject it outright: an organizer fixing a
 * destination on an older trip would be refused because of two fields they
 * never touched, and the transformer's legacy readers would lose the values
 * they still fall back to.
 *
 * Retired ids are carried through corrections unchanged rather than validated
 * (there is no question definition left to validate against) and rather than
 * dropped (that would quietly edit a confirmed record while claiming to
 * correct one field).
 */
export const RETIRED_QUESTION_IDS: ReadonlySet<string> = new Set([
  "group_size",
  "trip_duration",
  // Retired 2026-09-09. Both are facts ABOUT THE ORGANIZER rather than about
  // the trip, and an interview turn is the most expensive place to learn
  // something the signup already implies. `home_country` is derivable from the
  // account and the phone; `budget_detail` belongs on the landing page where
  // someone is already filling in a form, not in a conversation.
  //
  // Consequence, stated rather than discovered later: until signup supplies
  // them, a new intake has neither. The site degrades rather than breaks —
  // consular contacts fall back to generic emergency numbers, and the budget
  // section is simply absent.
  "home_country",
  "budget_detail",
]);

export interface ChoiceOption {
  id: string;
  label: string;
}

export interface IntakeQuestion {
  id: string;
  type: "choice" | "multi_choice" | "text" | "structured";
  prompt: string;
  options?: ChoiceOption[];  // present for 'choice' and 'multi_choice' questions
  allowsOther?: boolean;     // choice only: enables the 'other' follow-up
  otherPrompt?: string;      // follow-up prompt shown when 'other' is chosen
  maxLength?: number;        // max chars for text/other answers
  // structured only: the interviewer submits a JSON payload rather than a
  // string; this only checks the JSON's top-level shape (list vs. object),
  // not a full schema — the interviewer is a capable LLM assembling this
  // from conversation, not a form validating untrusted input.
  dataShape?: "array" | "object";
  /**
   * The FIELD NAMES a structured answer must use, as a compact example.
   *
   * `dataShape` only says array-or-object, which is all `validateAnswer` can
   * check — and that is not enough for anything writing this answer without a
   * person in the loop. The worker's transformer reads specific keys
   * (`transformer.py`'s module docstring is the contract), and an extraction
   * that invents its own passes every check here and produces a broken site:
   * live on 2026-09-08 a booking PDF yielded `phases: [{place, start, end}]`
   * where the transformer wants `name`, so every phase would have arrived
   * nameless.
   *
   * A person answering in conversation never had this problem, because the
   * agent shaped their words. Nothing shapes a document.
   *
   * Kept here rather than in the prompt so the prompt and the transformer read
   * from one place. If this drifts from `transformer.py`, that is a bug in
   * this line, not in the model.
   */
  dataExample?: string;
  required: boolean;
  /**
   * Works this question's answer out from what is already recorded, or returns
   * null when it cannot.
   *
   * A question with a derivation is never PUT to anyone: the moment its inputs
   * exist the answer is written, so it leaves the outstanding set without ever
   * being asked. Run 3 is why — the router asked someone who had just said
   * "Japan" what timezone to show times in, and the prompt itself admits the
   * answer can be inferred. Asking for something you can work out is not
   * diligence, it is a question the organizer has to wonder about.
   *
   * Derivations must be conservative. Returning null is always safe: the
   * question simply stays askable.
   */
  derive?: (answers: AnswerStore) => string | null;
  /**
   * Whether this question applies at all, given what is already recorded.
   *
   * A FOLLOW-UP is not the same thing as an optional question. `required:
   * false` means "you may skip this"; a follow-up means "this only exists in
   * some conversations at all". `dietary_scope` asks whose the dietary needs
   * are — and an organizer who ticked "none of these" has said there are none,
   * so asking whose they are is a question with no possible answer.
   *
   * Live on 2026-09-12: אין was ticked, and the interview asked "זה נוגע
   * לכולם או לאנשים מסוימים?" — the organizer's own note: "if none is selected
   * this question should be avoided".
   *
   * Absent means always applicable, which is every other question today.
   * Scoped to the optional walk and to what the interviewer may nominate: a
   * REQUIRED question that does not apply would be a contradiction, since
   * confirmation is gated on the required set being answered.
   */
  applies?: (answers: AnswerStore, ui?: InterviewUiState) => boolean;
  /**
   * A second, distinct question from "is this the right shape" (`dataShape`,
   * checked before this ever runs): "does this actually establish what the
   * question exists to establish." A structured answer can be a well-formed
   * array or object and still be substantively empty — a real live example,
   * 2026-09-05: `travelers` recorded as `{count: 5, age_group: "adults"}`,
   * which satisfies `dataShape: "array"` [as one object in it] without a
   * single name anywhere in it, even though the prompt above asks for names.
   *
   * Returns null when the answer is substantively complete. Returns an
   * explanatory string when it is not — this becomes the agent-facing
   * `detail` on the rejection (see the `INCOMPLETE_ANSWER` reason), so the
   * agent knows exactly what is still missing and can ask for it directly,
   * the same way it already reads and acts on `ALREADY_ANSWERED`'s detail.
   *
   * A rejection here does not fail the interview: nothing is written to
   * `answers`, so the question simply stays outstanding — exactly like a
   * shape failure — and the router's own "what's still outstanding" logic
   * keeps offering it.
   *
   * Deliberately per-question and opt-in, not a generic content-validation
   * framework: most questions need only a shape check, and inferring a
   * completeness rule from a question's type or shape would be exactly the
   * guess this exists to avoid making. Add one here, on the question it
   * actually concerns, when a similar silent-shortcut risk shows up elsewhere
   * — the mechanism already generalizes; only the check itself is per-question.
   */
  checkComplete?: (data: unknown) => string | null;
  /**
   * A deterministic correction applied to a STRUCTURED answer before it is
   * stored, whatever produced it.
   *
   * For rules that are decidable in code. A model may propose the value — it
   * is good at spotting that "VN572" is in the sentence — but where the rule
   * for what that value MEANS is written down, code decides, rather than the
   * test suite sampling model variance more often.
   */
  sanitize?: (data: unknown) => unknown;
  /**
   * Marks this question safe for the router to ask entirely on its own —
   * no agent nomination, no agent judgment, asked the moment it is next and
   * nothing else is pending. The architectural rule: the agent owns
   * judgment, the router owns deterministic progression.
   *
   * Explicitly opt-in, and meant to stay a short, deliberate list. A choice
   * question being fixed-option is necessary but not sufficient — `dietary`
   * is fixed-choice too, but which follow-up it needs and how it reconciles
   * against a document is exactly the conversational judgment that stays
   * with the agent. Router-owned is reserved for questions where the answer
   * requires no context, no prioritization, and no interpretation: naming
   * every one by hand, rather than inferring from type or required-ness, is
   * what stops this from drifting the interview back into the form Track 4
   * was built to get away from.
   *
   * Two effects, both from the same designation:
   *   - `nominateQuestionForChat` refuses to let the agent nominate it
   *     (`ROUTER_OWNED`) — there is exactly one path that ever asks it.
   *   - the router asks it proactively (Track 8) the moment it is next,
   *     including while an agent turn is open and doing something else
   *     entirely (document extraction, an optional-question decision) —
   *     productive progress instead of dead air, without waiting on or
   *     interrupting whatever the agent is doing.
   */
  routerOwned?: boolean;
  /**
   * Whether an answer ON RECORD actually settles this question, given the rest
   * of the record. Absent means any valid answer does, which is every question
   * but one.
   *
   * `organizer_identity` is that one. A name is a valid string whoever it names,
   * and on 2026-09-15 a Hebrew name against a roster spelled only in English
   * letters was recorded, confirmed and provisioned — a trip with no companion,
   * because nobody on the roster was the organizer. An unsettled answer stays
   * outstanding everywhere "answered" is decided (`isAnswered`), so the router
   * asks again and `confirmIntake` refuses; the typed text is kept so the
   * re-ask can quote it.
   */
  satisfiedBy?: (answers: AnswerStore) => boolean;
  /**
   * The answer this question should hold instead, given the rest of the record,
   * or null to leave it as it is. Applied after every write, so a typed "ניר"
   * becomes the roster's own "Nir" the moment the roster can say so — including
   * when the roster arrives after the name.
   */
  canonicalize?: (answers: AnswerStore) => IntakeAnswer | null;
  /**
   * A TEXT question whose answer is a calendar day and is stored as `YYYY-MM-DD`, always. `validateAnswer` reads
   * what was said with `readFullDate` and stores the ISO day; a value it cannot read - words with no year, a day
   * that does not exist - is refused, and the question is asked again. The worker reads nothing but ISO, and a
   * date stored as the organizer's words was built into a trip in the wrong year with no error (2026-11-08).
   */
  isDate?: boolean;
  /** Buttons for a TEXT or STRUCTURED question, drawn from what is already recorded. */
  choicesFrom?: (answers: AnswerStore) => RosterChoice[];
  /**
   * Which WAY an unsettled answer on record fails to settle this question, for
   * `unsettledText` to pick the right copy — `organizer_identity` reads
   * differently when nobody on the roster matched ("doesn't match any of the
   * names") than when two did ("which one are you?"). Absent for every
   * question with only one way to be unsettled.
   */
  unsettledMatchKind?: (answers: AnswerStore) => string | undefined;
  /**
   * What this question is about RIGHT NOW, when one question is put once per
   * thing: "gluten-free — who does that apply to?". Names an option of another
   * question, which the router renders in the organizer's language.
   */
  subjectFrom?: (answers: AnswerStore) => { fromQuestion: string; optionId: string } | null;
  /**
   * Never pass this question over in silence.
   *
   * An optional question the organizer's reply did not settle is skipped and
   * not asked again — good pacing for "what do you like doing", wrong for a
   * question about an allergy. 2026-09-16, live: "who is this for?" was
   * answered with a relation rather than a name, read at low confidence,
   * refused, and then passed over — and an empty scope means EVERYONE, so one
   * person's allergy was recorded against the whole family.
   */
  neverPassedOver?: boolean;
  /**
   * The per-trip feature switch this question lives behind (`shared/feature-switches.js`). With the switch off the
   * question does not exist for the session: never asked, never outstanding, never nominated, never proposed by the
   * reader. See `questionOffered`; a name `questionOffered` does not know is OFF, so a typo fails closed.
   */
  switch?: string;
  /**
   * A question that only makes sense for a group. With exactly one traveller on the roster it is neither asked nor
   * outstanding (`questionOffered`); with two or more, or no roster yet, nothing changes.
   */
  groupOnly?: boolean;
  /**
   * An OPTIONAL question asked in the essentials walk right after the named question is answered, instead of
   * waiting for the optional walk (`nextUnansweredQuestion`). It never blocks confirmation (`required` stays false)
   * and the person may skip it like any optional question.
   */
  askAfter?: string;
  /**
   * Set ONLY on the copy of a question the session view hands the router when the trip is for one person
   * (`soloWording`): `askText` and `unsettledText` read it and use the one-person copy. The question list itself
   * never carries it, so every other trip's questions are the same objects they always were.
   */
  solo?: boolean;
}

/** The asks that have one-person copy (`intake-copy.ts` `askSolo`). */
const SOLO_WORDED_QUESTIONS: ReadonlySet<string> = new Set(["travelers", "return_date", "bot_name", "constraints"]);

/** The question as the router draws it for this trip: worded for one person where there is copy for it. */
function worded(question: IntakeQuestion | null, solo: boolean): IntakeQuestion | null {
  return question !== null && solo && SOLO_WORDED_QUESTIONS.has(question.id) ? { ...question, solo: true } : question;
}

/** The switch that gates the travel-style and daily-budget questions. */
export const BACKPACKER_SWITCH = "backpacker_trips";

/**
 * Whether a question is part of THIS interview at all, given what is recorded and what the session was started with.
 *
 * ONE function for "does it exist for them", read by the next-question walk, the optional walk, a nomination, and the
 * outstanding set the reader is given (`partitionQuestions`). A switch the session was not started with reads as off,
 * and so does an unknown switch name (CLAUDE.md "Faster delivery": a switch nobody recognises is OFF).
 */
export function questionOffered(question: IntakeQuestion, answers: AnswerStore, ui: InterviewUiState = {}): boolean {
  if (question.switch !== undefined && !(question.switch === BACKPACKER_SWITCH && ui.backpackerTrips === true)) return false;
  if (question.groupOnly && singleTraveller(answers)) return false;
  // A switched question that does not apply (a daily budget for a trip that is not Backpacking) does not exist either:
  // the reader is not offered it before the style is known. Unswitched questions keep `applies` as the asking rule only.
  if (question.switch !== undefined && question.applies && !question.applies(answers, ui)) return false;
  return true;
}

function rosterOf(answers: AnswerStore): unknown {
  const travelers = answers.travelers;
  return travelers?.kind === "structured" ? travelers.data : undefined;
}

/** The roster names exactly one person. */
export function singleTraveller(answers: AnswerStore): boolean {
  return namedTravellerCount(rosterOf(answers)) === 1;
}

/**
 * The wording is for one person: the roster names exactly one traveller or, while the roster is not known yet, the trip
 * type is Solo. Once the roster says who is travelling it decides, so a "solo" trip that turns out to have two people
 * is asked as a group.
 */
export function soloWording(answers: AnswerStore): boolean {
  const named = namedTravellerCount(rosterOf(answers));
  if (named > 0) return named === 1;
  const tripType = answers.trip_type;
  return tripType?.kind === "choice" && tripType.option_id === "solo";
}

/** The travel style on record is Backpacking. */
function isBackpacking(answers: AnswerStore): boolean {
  const style = answers.trip_style;
  return style?.kind === "choice" && style.option_id === "backpacking";
}

/** "Everyone on the trip", as a dietary scope answers it. */
export const SCOPE_EVERYONE = "everyone";

/** The dietary needs ticked, in question order, without "none of these". */
export function tickedDietaryNeeds(answers: AnswerStore): string[] {
  const dietary = answers.dietary;
  if (dietary?.kind !== "multi_choice") return [];
  return dietary.option_ids.filter((id) => id !== EXCLUSIVE_OPTION_ID);
}

function scopeObject(answers: AnswerStore): Record<string, unknown> {
  const scope = answers.dietary_scope;
  const data = scope?.kind === "structured" ? scope.data : null;
  return data && typeof data === "object" && !Array.isArray(data) ? { ...(data as Record<string, unknown>) } : {};
}

/** The ticked need the scope question is asking about now: the first with nobody attached. */
export function needAwaitingScope(answers: AnswerStore): string | null {
  const scope = scopeObject(answers);
  return tickedDietaryNeeds(answers).find((need) => {
    const who = scope[need];
    return !(who === SCOPE_EVERYONE || (Array.isArray(who) && who.length > 0));
  }) ?? null;
}

/**
 * A tapped name — or Everyone — folded into the scope answer, for the need
 * being asked about. One tap settles one need; a need shared by several people
 * is still typed, and is now re-asked rather than dropped.
 */
export function scopeWithChoice(answers: AnswerStore, value: string): Record<string, unknown> {
  const need = needAwaitingScope(answers);
  const scope = scopeObject(answers);
  if (!need) return scope;
  return { ...scope, [need]: value === SCOPE_EVERYONE ? SCOPE_EVERYONE : [value] };
}

/**
 * Whether the trip ends on or after the day it starts. Only judged once both are
 * real calendar dates: until then there is nothing to compare, and refusing would
 * block an interview on a question it has not reached.
 */
export function datesInOrder(answers: AnswerStore): boolean {
  const start = readFullDate(answers.departure_date?.kind === "text" ? answers.departure_date.text : "");
  const end = readFullDate(answers.return_date?.kind === "text" ? answers.return_date.text : "");
  if (start === null || end === null) return true;
  return end >= start;
}

/**
 * Whether a stored date answer is a day we can use. A placeholder with no digit and no month word (an old
 * fixture's "x") is left alone, as it always was; an answer that reads as an attempt at a date but is not one
 * `readFullDate` can read ("22 בנובמבר" with no year) is NOT settled, so the question is asked again and the
 * interview cannot be confirmed with it. `validateAnswer` stops new ones; this catches a stored one.
 */
function dateSettled(answer: IntakeAnswer | undefined): boolean {
  if (answer?.kind !== "text") return true;
  const text = answer.text.trim();
  return readFullDate(text) !== null || !looksLikeDate(text);
}

/** The ISO form of a stored date written in words, or null when it is already ISO or cannot be read. */
function isoDateAnswer(questionId: "departure_date" | "return_date") {
  return (answers: AnswerStore): IntakeAnswer | null => {
    const current = answers[questionId];
    if (current?.kind !== "text") return null;
    const day = readFullDate(current.text);
    return day === null || day === current.text ? null : { ...current, text: day };
  };
}

/**
 * What the dashboard's new-trip form wrote on the trip row (`POST /v1/trips`): the values an organizer already
 * chose before the interview. Any of them may be absent, and the trip types are the DASHBOARD's vocabulary
 * (`family | couple | group | other`), not the interview's.
 */
export interface TripCard {
  destination: string | null;
  /** `YYYY-MM-DD` as the `date` column prints it. */
  startDate: string | null;
  endDate: string | null;
  tripType: string | null;
}

/** The dashboard's trip types the interview has an equivalent for. `group` and `other` are asked (owner decision, 2026-10-30). */
const CARD_TRIP_TYPES: Readonly<Record<string, string>> = { family: "family", couple: "couple" };

/**
 * The answers a trip's card already holds, as the interview would have recorded them (#438).
 *
 * Each value goes through the SAME `validateAnswer` a typed answer does, so the interview never holds something it
 * would have refused to be told; one that fails is left out and its question is asked as today. Dates must also be
 * real days and in order (`datesInOrder`): when they are not, neither is seeded, because there is no telling which
 * of the two is the mistake. Pure: it reads nothing and writes nothing, so the session start can call it inside
 * the transaction that already holds the trip row.
 */
export function seedAnswersFromCard(card: TripCard): AnswerStore {
  const seed: AnswerStore = {};
  const accept = (questionId: string, optionId: string | null, text: string | null) => {
    const checked = validateAnswer(questionId, optionId, text);
    if (checked.ok) seed[questionId] = checked.answer;
  };
  if (card.destination !== null) accept("destination", null, card.destination);
  const day = (value: string | null) => (value !== null && /^\d{4}-\d{2}-\d{2}$/.test(value.trim()) && readableDate(value, "en") !== null ? value.trim() : null);
  const start = day(card.startDate);
  const end = day(card.endDate);
  const ordered = start === null || end === null || end >= start;
  if (ordered && start !== null) accept("departure_date", null, start);
  if (ordered && end !== null) accept("return_date", null, end);
  // Own keys only: a card holding "constructor" must not resolve against Object.prototype.
  const interviewType = card.tripType !== null && Object.hasOwn(CARD_TRIP_TYPES, card.tripType) ? CARD_TRIP_TYPES[card.tripType] : undefined;
  if (interviewType !== undefined) accept("trip_type", interviewType, null);
  return seed;
}

function textAnswer(answers: AnswerStore, questionId: string): string | null {
  const answer = answers[questionId];
  return answer?.kind === "text" ? answer.text : null;
}

/** The organizer's answer against the roster, as the interview and the build both read it. */
export function organizerMatch(answers: AnswerStore): OrganizerMatch {
  const answer = answers.organizer_identity;
  const travelers = answers.travelers;
  const text = answer?.kind === "text" ? answer.text : "";
  return resolveOrganizer(text, travelers?.kind === "structured" ? travelers.data : undefined);
}

/**
 * Whether a question is settled — the ONE definition of "answered" that
 * choosing the next question, the interpreter's outstanding set, phase
 * advancement and confirmation all use. See `satisfiedBy`.
 */
export function isAnswered(question: IntakeQuestion, answers: AnswerStore): boolean {
  return answers[question.id] !== undefined && (!question.satisfiedBy || question.satisfiedBy(answers));
}

/** Every question's `canonicalize`, applied to a record about to be stored. */
function canonicalized(answers: AnswerStore, questions: readonly IntakeQuestion[] = INTAKE_QUESTIONS): AnswerStore {
  let out = answers;
  for (const q of questions) {
    if (!q.canonicalize || out[q.id] === undefined) continue;
    const next = q.canonicalize(out);
    if (next) out = { ...out, [q.id]: next };
  }
  return out;
}

/**
 * At least one entry in a `travelers`-shaped array actually names someone —
 * `\p{L}` rather than a Latin-only pattern because a name is as likely to be
 * written in Hebrew as English here. Loose on purpose: this only needs to
 * catch the shortcut of a bare headcount, not validate that a string is a
 * "real" name, which is not something to adjudicate from a control-plane
 * module.
 */
/**
 * A date the site can use, or a reason it cannot. `YYYY-MM-DD` and a real day.
 *
 * Checked because the transformer reads nothing else: a stop saved with
 * `start: "2 May"` was accepted here, stored in the canonical intake, and
 * provisioned with no dates at all — no error anywhere (a document's "Rome 2-6
 * May" was extracted exactly like that on 2026-09-13).
 */
function isoDateProblem(value: unknown, where: string): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const parsed = new Date(`${value}T00:00:00Z`);
    if (!Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value) return null;
  }
  return `${where} must be a date written YYYY-MM-DD (got ${JSON.stringify(value).slice(0, 40)}). ` +
    "Convert it using the trip's year, or leave the field out — never store the date as it was written.";
}

/** Every date field of a stop list: each stop's start and end, and each day's date. */
function phaseDatesProblem(data: unknown): string | null {
  if (!Array.isArray(data)) return null;
  for (const [i, stop] of data.entries()) {
    if (!stop || typeof stop !== "object") continue;
    const s = stop as Record<string, unknown>;
    const problem = isoDateProblem(s.start, `phases[${i}].start`) ?? isoDateProblem(s.end, `phases[${i}].end`);
    if (problem) return problem;
    for (const [j, day] of (Array.isArray(s.days) ? s.days : []).entries()) {
      const dayProblem = day && typeof day === "object" ? isoDateProblem((day as Record<string, unknown>).date, `phases[${i}].days[${j}].date`) : null;
      if (dayProblem) return dayProblem;
    }
  }
  return null;
}

/**
 * The stops whose place is written only in a non-Latin script and carry no
 * `name_en` — by the name the organizer wrote them.
 *
 * Every stop of a non-English interview is supposed to carry the place's common
 * English name: the site's English side, the trip's slug and title and the
 * enrichment lookups all read it, and a Hebrew-only stop gives them nothing.
 * The star e2e (2026-10-15) lost it in 2 of 3 Hebrew runs, the model leaving
 * `name_en` out of a stop where the third run wrote the English name.
 *
 * Reported, never rejected: refusing the answer would drop every stop and re-ask
 * the organizer for something they already said, to repair a field that is the
 * reader's job and not theirs. See the log at confirmation, and the transformer,
 * which names the trip from the stop's own words when this field is missing.
 *
 * A name in Latin script needs no second one; `name_en` only matters where the
 * first name is not English-readable. Anything that is not a stop list reports
 * nothing.
 */
export function stopsMissingEnglishName(data: unknown): string[] {
  if (!Array.isArray(data)) return [];
  const missing: string[] = [];
  for (const stop of data) {
    if (!stop || typeof stop !== "object") continue;
    const s = stop as Record<string, unknown>;
    if (typeof s.name !== "string") continue;
    const name = s.name.trim();
    if (!/\p{L}/u.test(name) || /\p{Script=Latin}/u.test(name)) continue;
    if (typeof s.name_en === "string" && s.name_en.trim() !== "") continue;
    missing.push(name);
  }
  return missing;
}

/**
 * How many travellers lack a name in the interview's language, and how many lack
 * the Latin form — counted, never named.
 *
 * Every traveller carries `name` in the interview's own language and script and
 * `name_en` in Latin letters (the owner's manual test, 2026-10-15: four
 * travellers confirmed in two scripts, two of them with no `name_en`). The site's
 * roster, the intro's login list and the login names read these fields, and a
 * Hebrew-only traveller gave the login nothing Latin to be made from.
 *
 * Reported, never rejected, for the reason `stopsMissingEnglishName` gives: a
 * rejection would drop the whole roster and re-ask the organizer for names they
 * already said, to repair a field that is the interviewer's job. An English
 * interview has no second name to owe — a Latin `name` is its own Latin form.
 * A language whose script is not known here is only checked for the Latin form.
 * Anything that is not a roster counts nothing.
 */
export function travelersMissingNames(
  data: unknown,
  language: string,
): { missingInterviewLanguageName: number; missingEnglishName: number } {
  const gap = { missingInterviewLanguageName: 0, missingEnglishName: 0 };
  if (!Array.isArray(data) || language === "en") return gap;
  const script = INTERVIEW_NAME_SCRIPT[language];
  for (const person of data) {
    if (!person || typeof person !== "object") continue;
    const p = person as Record<string, unknown>;
    if (typeof p.name !== "string" || !/\p{L}/u.test(p.name)) continue;
    if (script && !script.test(p.name)) gap.missingInterviewLanguageName += 1;
    const latin = typeof p.name_en === "string" && /\p{Script=Latin}/u.test(p.name_en);
    if (!latin) gap.missingEnglishName += 1;
  }
  return gap;
}

/** The letters a name must contain to be written in an interview's language. */
const INTERVIEW_NAME_SCRIPT: Record<string, RegExp> = { he: /\p{Script=Hebrew}/u };

function anchorDatesProblem(data: unknown): string | null {
  if (!Array.isArray(data)) return null;
  for (const [i, anchor] of data.entries()) {
    if (!anchor || typeof anchor !== "object") continue;
    const problem = isoDateProblem((anchor as Record<string, unknown>).date, `travel_anchors[${i}].date`);
    if (problem) return problem;
  }
  return null;
}

function hasNamedTraveler(data: unknown): boolean {
  if (!Array.isArray(data)) return false;
  return data.some((entry) => {
    if (typeof entry !== "object" || entry === null) return false;
    const name = (entry as Record<string, unknown>).name;
    return typeof name === "string" && name.trim().length >= 2 && /\p{L}/u.test(name);
  });
}

/**
 * An IANA timezone for a destination the organizer described in their own words.
 *
 * The `timezone` question derives from `destination` rather than asking someone
 * who just said where they are going. Until 2026-09-07 that derivation copied
 * the destination TEXT — so a trip to "Japan — Tokyo, Hakone, Kyoto, Osaka"
 * stored that whole phrase as its timezone, which is not a timezone, and every
 * consumer downstream got a string it could not use. Run 15 reported it simply
 * as "it did not resolve the time zone".
 *
 * Deliberately a lookup rather than a guess. Returning null when nothing matches
 * leaves the question outstanding for the interviewer to ask, which is the
 * recoverable outcome; inventing a plausible zone would silently show every time
 * on the trip in the wrong one.
 *
 * Matched on the destination text in either script, longest key first so
 * "New York" wins over "York" and a city beats its country.
 */
const DESTINATION_ZONES: ReadonlyArray<readonly [string, string]> = [
  // Japan
  ["tokyo", "Asia/Tokyo"], ["kyoto", "Asia/Tokyo"], ["osaka", "Asia/Tokyo"],
  ["hakone", "Asia/Tokyo"], ["japan", "Asia/Tokyo"], ["יפן", "Asia/Tokyo"],
  ["טוקיו", "Asia/Tokyo"],
  // United States — by zone, because the country spans several
  ["new york", "America/New_York"], ["boston", "America/New_York"],
  ["washington", "America/New_York"], ["orlando", "America/New_York"],
  ["miami", "America/New_York"], ["ניו יורק", "America/New_York"],
  ["chicago", "America/Chicago"], ["dallas", "America/Chicago"],
  ["houston", "America/Chicago"], ["austin", "America/Chicago"],
  ["denver", "America/Denver"], ["phoenix", "America/Phoenix"],
  ["las vegas", "America/Los_Angeles"], ["los angeles", "America/Los_Angeles"],
  ["san francisco", "America/Los_Angeles"], ["seattle", "America/Los_Angeles"],
  ["לאס וגאס", "America/Los_Angeles"], ["לוס אנג'לס", "America/Los_Angeles"],
  ["hawaii", "Pacific/Honolulu"], ["honolulu", "Pacific/Honolulu"],
  // Europe
  ["london", "Europe/London"], ["paris", "Europe/Paris"], ["rome", "Europe/Rome"],
  ["milan", "Europe/Rome"], ["barcelona", "Europe/Madrid"], ["madrid", "Europe/Madrid"],
  ["amsterdam", "Europe/Amsterdam"], ["berlin", "Europe/Berlin"],
  ["athens", "Europe/Athens"], ["greece", "Europe/Athens"], ["יוון", "Europe/Athens"],
  ["לונדון", "Europe/London"], ["פריז", "Europe/Paris"], ["רומא", "Europe/Rome"],
  // Home
  ["israel", "Asia/Jerusalem"], ["ישראל", "Asia/Jerusalem"],
  ["tel aviv", "Asia/Jerusalem"], ["תל אביב", "Asia/Jerusalem"],
  // Elsewhere this product has seen
  ["thailand", "Asia/Bangkok"], ["bangkok", "Asia/Bangkok"],
  ["dubai", "Asia/Dubai"], ["cyprus", "Asia/Nicosia"],
  ["georgia", "Asia/Tbilisi"], ["tbilisi", "Asia/Tbilisi"],
];

export function ianaZoneFor(destination: string | null | undefined): string | null {
  const haystack = (destination ?? "").toLowerCase();
  if (!haystack.trim()) return null;
  let best: { key: string; zone: string } | null = null;
  for (const [key, zone] of DESTINATION_ZONES) {
    if (!haystack.includes(key)) continue;
    // Longest match wins: a city is more specific than its country, and
    // "new york" must not lose to a shorter accidental substring.
    if (!best || key.length > best.key.length) best = { key, zone };
  }
  return best?.zone ?? null;
}

export const INTAKE_QUESTIONS: readonly IntakeQuestion[] = [
  {
    id: "trip_type",
    type: "choice",
    prompt: "What type of trip is this?",
    options: [
      { id: "family", label: "Family" },
      { id: "group_of_families", label: "Group of families" },
      { id: "couple", label: "Couple" },
      { id: "friends", label: "Friends" },
      { id: "solo", label: "Solo" },
    ],
    allowsOther: true,
    otherPrompt: "Describe the trip type briefly (max 120 chars):",
    maxLength: 120,
    required: true,
    // Fixed five options (plus a free-text escape hatch that is itself just
    // recorded verbatim, no interpretation) — asking which applies needs no
    // context from the rest of the conversation. See `routerOwned` above.
    routerOwned: true,
  },
  {
    // Behind the per-trip switch `backpacker_trips` (docs/specs/sprint-10/x-interview-solo-and-backpacking.md). Optional and
    // router-owned, but asked right after the trip type (`askAfter`) because what it says shapes the rest: a Backpacking
    // trip is not asked its pace, and gets a daily budget question. When the person has already said it in any message the
    // reader records it and the question is never put.
    id: "trip_style",
    type: "choice",
    prompt: "What kind of travel is it?",
    options: [
      { id: "planned", label: "Planned — dates and bookings mostly set" },
      { id: "backpacking", label: "Backpacking — open route, decide on the way" },
    ],
    required: false,
    routerOwned: true,
    switch: BACKPACKER_SWITCH,
    askAfter: "trip_type",
  },
  {
    id: "destination",
    type: "text",
    prompt: "Where is the trip? (city/region/country)",
    maxLength: 200,
    required: true,
  },
  {
    id: "trip_interests",
    type: "text",
    prompt: "Any specific interests or must-sees?",
    maxLength: 500,
    required: false,
  },
  // No date format in either prompt, deliberately. The interviewer resolves
  // whatever the organizer says into YYYY-MM-DD before submitting, and
  // confirms its reading back in words ("so departure September 6th?") —
  // that is what catches DD/MM vs MM/DD ambiguity. Naming a format here just
  // leaks an implementation detail at a non-technical organizer.
  {
    id: "departure_date",
    type: "text",
    prompt: "What day does the trip start?",
    maxLength: 40,
    required: true,
    isDate: true,
    satisfiedBy: (answers) => dateSettled(answers.departure_date),
    canonicalize: isoDateAnswer("departure_date"),
  },
  {
    id: "return_date",
    type: "text",
    prompt: "What day does everyone head home?",
    maxLength: 40,
    required: true,
    // A return before the departure is not an answer. 2026-09-16, the chaos
    // run: the organizer gave a return date while no departure was recorded yet
    // (their first one was an impossible date), so there was nothing to compare
    // it with; the real departure arrived later, and nothing ever looked at the
    // two together. The recap read "12 July → 1 July" and the interview
    // confirmed. Settled here, so whichever of the two arrives second re-opens
    // the return question, quoting it.
    isDate: true,
    satisfiedBy: (answers) => dateSettled(answers.return_date) && datesInOrder(answers),
    canonicalize: isoDateAnswer("return_date"),
  },
  {
    id: "timezone",
    type: "text",
    prompt: "What timezone should times be shown in? Asia/Tokyo, or just the destination city — we can work it out if you're not sure.",
    maxLength: 100,
    required: false,
    // The prompt says it out loud: "or just the destination city — we can work
    // it out if you're not sure." So work it out. Run 3 put this question to
    // someone who had said "Japan" one message earlier, which is what made the
    // interview read as a form marching through a schema.
    derive: (answers) => {
      const destination = answers.destination;
      if (!destination || destination.kind !== "text") return null;
      return ianaZoneFor(destination.text);
    },
  },
  {
    id: "travelers",
    type: "structured",
    // The Latin spelling is the INTERVIEWER's job, not the organizer's. An
    // earlier version asked the organizer to supply it, and run 13 is why
    // that was wrong: having listed five people in Hebrew, they were then
    // asked to write all five names again in English — the same information,
    // typed twice, for a field they never asked for. Transliterating Hebrew
    // is exactly the low-stakes judgment the agent is good at, and a proposed
    // spelling the organizer can glance at and correct costs them one word
    // ("Sagi, not Sagie") instead of a whole list. Answers overwrite, so a
    // correction arriving later is a plain re-submit of this question.
    //
    // BOTH NAMES, ALWAYS (owner's manual test, 2026-10-15). `name` is in the
    // language and script of the interview, `name_en` is the Latin form: a
    // ticket's exact spelling when a document printed one, a transliteration
    // otherwise. A Hebrew interview confirmed two travellers in English letters
    // (off the tickets) and two in Hebrew with no name_en — a roster in two
    // scripts and two site logins with no Latin form to be derived from.
    prompt: "Who's coming? List each person's name, age, and family/household group. Every person gets two names: \"name\" in the language of this interview, in its own script (a name given in Latin letters is rewritten in that script — a transliteration, never a translation), and \"name_en\" in Latin letters — copied exactly as printed when a document spelled it (a ticket's spelling is the passport's), otherwise transliterated YOURSELF. Show the organizer the spellings you chose so they can correct any you got wrong, and never ask them to write the names out a second time. One person with only a name is a complete answer: age and family are optional, never asked for a lone traveller.",
    dataShape: "array",
    dataExample: "[{\"name\": \"נועה ברק\", \"name_en\": \"Noa Barak\", \"age\": 12, \"family\": \"Barak\"}]",
    required: true,
    checkComplete: (data) =>
      hasNamedTraveler(data)
        ? null
        : "travelers must include at least one traveler's actual name — a headcount or age summary alone " +
          "(e.g. \"5 adults\") does not establish who is on this trip. Ask for the names directly.",
  },
  {
    id: "phases",
    type: "structured",
    // NO `days` HERE, deliberately.
    //
    // This question is answered by the survey pass — one call that reads a
    // document for twenty answers at once. Asking it to transcribe a
    // day-by-day as well doubled what that call had to produce, and on
    // 2026-09-12 a four-page itinerary that had been extracted in about three
    // minutes stopped finishing at all: two 240-second attempts, 481 seconds,
    // nothing captured, and the organizer asked for everything by hand.
    //
    // `extract_itinerary` is the pass built for the itinerary, and it runs
    // straight after this one (`foldItineraryFromDocument`) with its own prompt
    // and its own schema. `_derive_phases` still reads `days` off this answer —
    // that is how the folded result gets in — it is simply not this call's job
    // to produce them.
    prompt: "Where are you going, and when? List each stop: a short place name (city or region — e.g. \"Dallas\", not \"Dallas (boys; Mavericks game September 6)\") as the organizer wrote it, its common English name as name_en (every stop has one, whatever language the interview is in — when the name is not in Latin script, write the English name yourself), date range, and accommodation (with confirmation number) if already booked. Keep any extra context — who's on this leg, an event, a plan detail — out of the name; it's fine to just not record it structurally.",
    dataShape: "array",
    // `planned` holds places the trip means to visit on this leg but has NOT
    // booked. The distinction from `travel_anchors` is EVIDENCE OF BOOKING —
    // a confirmation number, a ticket reference — not the kind of place: a
    // museum with an e-ticket is an anchor, the same museum named in an
    // itinerary is planned, and it becomes an anchor the day a booking for it
    // arrives. Recorded per phase because that is where a planned place
    // belongs; `_derive_phases` folds it into that phase's `venues[]`
    // (`_planned_as_venues`, transformer.py) so enrichment geocodes it the
    // same as a venue `extract_itinerary` found, just without a url.
    //
    // The VALUES match no trip and no test fixture, on purpose. Until
    // 2026-09-13 this example was Tokyo 19–23 Sep, OMO3 Asakusa, Skytree and
    // TeamLab — the e2e japan fixture itself — so that fixture could never
    // show a document had actually been read. Two stops, one with no
    // confirmation, because a stay named without a code is the common case.
    dataExample: "[{\"name\": \"Reykjavik\", \"name_en\": \"Reykjavik\", \"start\": \"2027-03-04\", \"end\": \"2027-03-07\", \"accommodation\": {\"name\": \"Hotel Borg\", \"confirmation\": \"HB-2217\"}, \"planned\": [\"Hallgrimskirkja\"]}, {\"name\": \"Vik\", \"name_en\": \"Vik\", \"start\": \"2027-03-07\", \"end\": \"2027-03-09\", \"accommodation\": {\"name\": \"Hotel Kria\"}}]",
    required: true,
    checkComplete: phaseDatesProblem,
  },
  {
    id: "travel_anchors",
    type: "structured",
    // These kinds are named because the transformer provisions them
    // (activity, tour, ticket, reservation, and since #109 event, shuttle and
    // parking, all map to `attraction`). Asked only about "flights, hotels, or
    // cars", a model left a booked e-ticket, a shuttle voucher and an event
    // parking pass out of travel_anchors on 2026-09-13 — "no flight, hotel, or
    // car booking confirmation number" — and their references with them (#62).
    //
    // TRAINS ARE NOT ASKED FOR, and that is a decision rather than an omission.
    // Every word in this list has to survive `_ANCHOR_TYPE_MAP` (transformer.py),
    // whose canonical set is exactly {flight, hotel, car, attraction, other};
    // there is no rail member and `.get(type, "other")` catches what is missing.
    // So asking for trains would collect them and then file every one as
    // "other" — a taxonomy short a member, which is the shape of #115. Add the
    // canonical type first, then this word; adding the word alone reads as a
    // feature and behaves as a silent downgrade.
    prompt: "Which reservations are already booked? Include flights, hotels, cars, and ticketed attractions, tours, activities, events, shuttles, or parking. List each with its confirmation, order, or booking code.",
    dataShape: "array",
    // One real `type`, not "flight|hotel|car": a list of alternatives shown as
    // a value is a value a model can copy. The transformer reads any type
    // (`_read_anchor`); hotel, car and proposal stay out of the day plan, and
    // an optional HH:MM `time` puts a booked visit at its hour.
    //
    // A flight carries its ROUTE in `name`, and a car its pick-up place (star
    // e2e, 2026-10-14: "LY8801" alone left the gateway city off the site). The
    // route is in the name, not in new fields, because the transformer already
    // shows a name and no validator or site shape has to learn a key.
    dataExample: "[{\"type\": \"attraction\", \"name\": \"Sky Lagoon\", \"date\": \"2027-03-05\", \"time\": \"15:00\", \"confirmation\": \"SL-58213\"}, {\"type\": \"flight\", \"name\": \"FI305 Oslo → Reykjavik\", \"date\": \"2027-03-04\", \"time\": \"09:30\"}, {\"type\": \"car\", \"name\": \"Rental car pick-up Keflavik airport\", \"date\": \"2027-03-04\"}]",
    required: false,
    // A flight number is not a confirmation, and that is a rule, not a
    // judgement — see withoutFlightNumbersAsConfirmations (#131). A car's pick-up
    // place is said once, also by code — see withoutRepeatedPlaceInCarName (#648).
    sanitize: (data: unknown) => withoutRepeatedPlaceInCarName(withoutFlightNumbersAsConfirmations(data)),
    checkComplete: anchorDatesProblem,
  },
  {
    id: "constraints",
    type: "structured",
    prompt: "Anything the group needs to know about — mobility needs, budget expectations, or family dynamics?",
    dataShape: "object",
    dataExample: "{\"mobility\": \"...\", \"budget\": \"...\", \"family\": \"...\"}",
    required: false,
  },

  // ── Everything below is optional and tap-answerable ───────────────────────
  // These restore what the older human-driven interview
  // (.agents/skills/create-trip/INTERVIEW.md §9) collected and this one had
  // dropped. None of them block confirmation; they surface to the interviewer
  // through SessionView.optionalRemaining, not nextQuestion.
  //
  // None of the choice questions below set allowsOther. Their answers become
  // bilingual {he,en} strings in trip.config.json (participants[].needs[].text,
  // agent.standing_instructions[].text), and a free-text 'other' would only
  // ever be in the one language the organizer typed. Anything off-menu belongs
  // in bot_limits, which is structured and bilingual by construction.
  {
    // A Backpacking trip's daily budget, in the person's own words and currency ("about 40 dollars a day, hostels included").
    // Optional, behind the same switch, and only for Backpacking: the companion quotes it back (transformer.py).
    id: "daily_budget",
    type: "text",
    prompt: "About how much per day, and in which currency? (optional) Keep the person's own words.",
    maxLength: 120,
    required: false,
    switch: BACKPACKER_SWITCH,
    applies: (answers) => isBackpacking(answers),
  },
  {
    id: "trip_pace",
    type: "choice",
    prompt: "What pace suits this group?",
    options: [
      { id: "easygoing", label: "Easygoing — late starts, few things a day" },
      { id: "balanced", label: "Balanced — a main plan a day, room to drift" },
      { id: "intense", label: "Intense — early starts, pack it in" },
    ],
    required: false,
    // A Backpacking trip is loose on purpose: no pace question, and the build adds no pace instruction. Read only with the
    // switch on: a stored Backpacking answer under a switch that is off must not take the pace question away.
    applies: (answers, ui) => !(ui?.backpackerTrips === true && isBackpacking(answers)),
  },
  {
    id: "dietary",
    type: "multi_choice",
    prompt: "Does any of this apply to anyone travelling? (tap all that apply)",
    options: [
      { id: "none", label: "None of these" },
      { id: "kosher", label: "Kosher" },
      { id: "kosher_style", label: "Kosher-style — no pork or shellfish, regular beef and chicken is fine" },
      { id: "vegetarian", label: "Vegetarian" },
      { id: "vegan", label: "Vegan" },
      { id: "lactose_free", label: "Lactose intolerant" },
      { id: "gluten_free", label: "Gluten-free / celiac" },
      { id: "nut_allergy", label: "Nut allergy" },
    ],
    required: false,
  },
  {
    id: "dietary_scope",
    type: "structured",
    prompt: "For each thing ticked above: everyone, or specific people? Keys are the option ids, values are \"everyone\" or a list of traveler names.",
    dataShape: "object",
    dataExample: "{\"kosher_style\": \"everyone\", \"lactose_free\": [\"Dana\"]}",
    required: false,
    // Asked once per ticked need, answered by tapping a traveller or Everyone —
    // so "who is this for?" never has to be matched against a word like "my
    // wife", and two needs are never given one scope between them.
    satisfiedBy: (answers) => needAwaitingScope(answers) === null,
    subjectFrom: (answers) => {
      const need = needAwaitingScope(answers);
      return need ? { fromQuestion: "dietary", optionId: need } : null;
    },
    choicesFrom: (answers) => {
      if (needAwaitingScope(answers) === null) return [];
      const roster = answers.travelers?.kind === "structured" ? answers.travelers.data : undefined;
      // An empty label is the router's cue to write "Everyone" in the
      // organizer's own language; a traveller's name is a name in any language.
      return [{ id: "all", label: "", value: SCOPE_EVERYONE }, ...rosterChoices(roster)];
    },
    neverPassedOver: true,
    // Whose need it is has one possible answer on a one-person trip.
    groupOnly: true,
    // "For each thing ticked above" — so there has to be something ticked, and
    // "none of these" is the one tick that means there is not.
    applies: (answers) => {
      const dietary = answers.dietary;
      if (!dietary || dietary.kind !== "multi_choice") return false;
      return dietary.option_ids.some((id) => id !== EXCLUSIVE_OPTION_ID);
    },
  },
  {
    // The organizer decides; unanswered means shared (see transformer.py _dietary_visibility).
    id: "dietary_visibility",
    type: "choice",
    prompt: "Should everyone on the trip know about these food needs and allergies, or only you? On a family trip sharing is the default — it keeps everyone safe.",
    options: [
      { id: "group", label: "Share with everyone on the trip" },
      { id: "organizer", label: "Only me (the organizer)" },
    ],
    required: false,
    // Sharing a food need "with everyone" means nothing on a one-person trip.
    groupOnly: true,
    applies: (answers) => {
      const dietary = answers.dietary;
      if (!dietary || dietary.kind !== "multi_choice") return false;
      return dietary.option_ids.some((id) => id !== EXCLUSIVE_OPTION_ID);
    },
  },
  {
    // REQUIRED as of 2026-09-11. Optional, it was the one skippable question
    // whose absence costs the whole assistant: `build_companion_handoff` will
    // not guess who gets the organizer's private channel, so an organizer who
    // tapped "finish" before reaching it got a site with no companion and a
    // build reported as a success — found by the first automated full cycle.
    //
    // Required does not mean always ASKED. The travelers answer, or a
    // document, often already says who is speaking ("me — Dror, 52, and Noa,
    // 45"; "Three of us: me (Dana), Omri, Yael"), and the interpreter records
    // it from there, so the router only asks when nobody has said.
    id: "organizer_identity",
    type: "text",
    prompt:
      "Which of the travelers is the person you are talking to? Record ONLY that traveler's own name, exactly as the travelers list has it — \"Dror\" or \"Dror Elul\", never \"Dror, the dad\" or \"I am Dror\". " +
      "Answer it WITHOUT asking whenever they have already said which traveler they are: \"me\", \"I\", \"myself\", \"אני\" next to a name in the travelers answer, or a document written in the first person (\"me (Dana)\"). " +
      "Never infer it from anything else — not from who signed up, not from who is listed first.",
    maxLength: 80,
    required: true,
    // Settled only by exactly ONE traveller on the roster. The interview offers
    // the roster as buttons, records the roster's own spelling, and asks again —
    // quoting what was written — when a typed name names nobody or two people.
    // organizer-identity.ts has the matching rules; the worker applies the same
    // ones at build time.
    satisfiedBy: (answers) => organizerMatch(answers).kind === "matched",
    // A roster of ONE person is not asked who the organizer is: there is nobody else it can be. Recorded in the roster's
    // own spelling the moment the roster exists (`derive`), and followed to the new name if the roster later changes to
    // another single name (`canonicalize`). With two or more travellers neither does anything.
    derive: (answers) => soleTravellerName(rosterOf(answers)),
    canonicalize: (answers) => {
      const current = answers.organizer_identity;
      const sole = soleTravellerName(rosterOf(answers));
      if (sole !== null) {
        return current?.kind === "text" && current.text === sole ? null : { kind: "text", schema_version: INTAKE_SCHEMA_VERSION, text: sole };
      }
      const match = organizerMatch(answers);
      if (match.kind !== "matched" || (current?.kind === "text" && current.text === match.name)) return null;
      return { kind: "text", schema_version: INTAKE_SCHEMA_VERSION, text: match.name };
    },
    // The whole roster, normally — the organizer's real answer may be the
    // first thing typed. Narrowed to just the two-or-more it could be once a
    // typed answer is ambiguous: offering the whole roster there just repeats
    // the mistake, since the roster's OWN "Dana" button records "Dana" and
    // resolves ambiguous again (#321).
    choicesFrom: (answers) => {
      const roster = answers.travelers?.kind === "structured" ? answers.travelers.data : undefined;
      const match = organizerMatch(answers);
      return match.kind === "ambiguous" ? rosterChoicesFor(roster, match.candidates) : rosterChoices(roster);
    },
    // Nobody matched, or more than one did — `unsettledText` reads different
    // copy for each, and `renderQuestion`'s buttons already differ above.
    unsettledMatchKind: (answers) => {
      const match = organizerMatch(answers);
      return match.kind === "matched" ? undefined : match.kind;
    },
  },
  {
    // The assistant's name, voice and tone are REQUIRED as of 2026-09-07, at the
    // organizer's request after run 15: "bot personality is important questions
    // and not optional". They are also load-bearing rather than decorative —
    // `build_companion_handoff` returns None without a name, so an unanswered
    // bot_name means no companion is built at all, and the trip arrives as a
    // site with nothing behind it. Asking for three short taps is cheaper than
    // that outcome.
    id: "bot_name",
    type: "text",
    // "the name the family would actually type" is literal: it becomes the
    // assistant's wake-word. A group that writes in two languages types it two
    // ways, so ask for both rather than letting the organizer cram them into
    // one field — japan-2026's organizer answered "בוטסאן / botsan" when asked
    // for one name, and both halves ended up in name AND name_en, matching
    // neither of the words anyone actually types.
    prompt:
      "What should the trip assistant be called? Give the name the family would actually type — if your group writes in two languages, give both (for example: בוטסאן / Botsan).",
    maxLength: 80,
    required: true,
  },
  {
    // Hebrew conjugates verbs by gender, so the assistant cannot form a
    // sentence without this. It is grammatical, not social — 'neutral' means
    // "prefer gender-avoidant phrasing", which reads slightly stiffer.
    id: "bot_gender",
    type: "choice",
    prompt: "How should the assistant refer to itself?",
    options: [
      { id: "male", label: "Male" },
      { id: "female", label: "Female" },
      { id: "neutral", label: "Neither — avoid gendered phrasing" },
    ],
    required: true,
    // A fixed three-way pick with no bearing on anything else already
    // answered — nothing here needs the agent's judgment. See `routerOwned`.
    routerOwned: true,
  },
  {
    id: "bot_tone",
    type: "choice",
    prompt: "What tone should it take?",
    options: [
      { id: "warm", label: "Warm" },
      { id: "playful", label: "Playful" },
      { id: "dry", label: "Dry" },
    ],
    required: true,
    routerOwned: true,
  },
  {
    id: "bot_proactive",
    type: "multi_choice",
    prompt: "What should it send on its own, without being asked? (tap all that apply)",
    options: [
      { id: "none", label: "Nothing — only answer when asked" },
      { id: "morning_briefing", label: "Morning briefing — today's plan" },
      { id: "tomorrow_preview", label: "Evening look-ahead at tomorrow" },
      { id: "photo_recap", label: "Photo recap when people upload" },
      { id: "flight_changes", label: "Flight changes" },
      { id: "packing_reminders", label: "Packing reminders the day before" },
    ],
    required: false,
    routerOwned: true,
  },
  {
    id: "bot_limits",
    type: "structured",
    prompt: "Anything it should keep in mind about these people, or stay away from? One entry per thing, each as {he, en}.",
    dataShape: "array",
    // {he, en} objects, as the prompt says and the transformer requires: it
    // drops any entry that is not both (transformer.py, bot_limits), so the
    // plain strings this example used to show were answers that vanished.
    dataExample: "[{\"he\": \"לא להזכיר את מסיבת ההפתעה\", \"en\": \"Never mention the surprise party\"}]",
    required: false,
  },
  // Additive-optional, like phases[].days — no INTAKE_SCHEMA_VERSION bump. A v2
  // intake answered before these existed simply has no entry, and the
  // transformer treats an absent answer as "not provided".
  {
    // Carried to the trip companion rather than acted on here. The interview
    // records STRUCTURE — who, where, when — and an organizer who says "we
    // haven't worked out what to do in Kyoto yet" is describing work the
    // companion does after the site exists, not a gap in the intake. Without
    // somewhere to put it, that ask is either lost or turns the interview into
    // a planning session it is not built to be.
    id: "planning_help",
    type: "text",
    prompt: "Is there anything you'd like help planning once the trip assistant is up — days you haven't worked out, places you're unsure about, bookings still to make? It won't hold up setup.",
    maxLength: 500,
    required: false,
  },
] as const;

// ── Answer store ─────────────────────────────────────────────────────────────

export interface ChoiceAnswer {
  kind: "choice";
  option_id: string;
  schema_version: number;
  other_text: null;
}

export interface OtherAnswer {
  kind: "choice_other";
  option_id: null;
  schema_version: number;
  other_text: string;
}

export interface TextAnswer {
  kind: "text";
  schema_version: number;
  text: string;
}

export interface StructuredAnswer {
  kind: "structured";
  schema_version: number;
  data: unknown;
}

/**
 * A multi-select answer. `option_ids` is deliberately a real array rather than
 * a delimited or JSON-encoded string stuffed into ChoiceAnswer.option_id:
 * encoding it would sail past the length/option validation below and reach the
 * transformer as an opaque blob it would have to re-parse.
 */
export interface MultiChoiceAnswer {
  kind: "multi_choice";
  option_ids: string[];
  schema_version: number;
  other_text: null;
}

export type IntakeAnswer = ChoiceAnswer | OtherAnswer | TextAnswer | StructuredAnswer | MultiChoiceAnswer;

export type AnswerStore = Record<string, IntakeAnswer>;

// ── Validation helpers ────────────────────────────────────────────────────────

export type AnswerValidationResult =
  | { ok: true; answer: IntakeAnswer }
  | {
      ok: false;
      reason: "UNKNOWN_QUESTION" | "UNKNOWN_OPTION" | "OTHER_TEXT_REQUIRED" | "OTHER_NOT_ALLOWED" | "TEXT_TOO_LONG" | "TEXT_REQUIRED" | "CHOICE_REQUIRED" | "SESSION_CONFIRMED" | "DATA_REQUIRED" | "DATA_WRONG_SHAPE" | "OPTIONS_REQUIRED" | "INCOMPLETE_ANSWER";
      // Set only for INCOMPLETE_ANSWER — the question-specific explanation
      // from `checkComplete`, carried through so the caller (ultimately the
      // agent) knows what is actually missing rather than just that
      // something was rejected.
      detail?: string;
    };

/**
 * Is this string a flight designator — `VN572`, `LY381`, `BA1A`, `U26301`?
 *
 * IATA form: a two-character airline code (at least one letter, so `U2` and
 * `9W` count), one to four digits, and an optional operational suffix letter.
 * ICAO form: three letters, one to four digits. Separators and case are noise.
 *
 * A designator names a SERVICE, not a reservation. Every passenger on that
 * aircraft carries the same one, and it is printed on a timetable long before
 * anyone buys a seat — so it is never, on its own, evidence of a booking.
 */
export function isFlightDesignator(value: string): boolean {
  const cleaned = value.replace(/[\s\-_.]/g, "").toUpperCase();
  if (!cleaned) return false;
  // The lookahead is what stops a bare number matching: an airline code may
  // carry a digit ("U2", "9W") but never two, so one of the first two
  // characters is always a letter. Without it `12345` read as a designator.
  return /^(?=.{0,1}[A-Z])[A-Z0-9]{2}\d{1,4}[A-Z]?$/.test(cleaned)
    || /^[A-Z]{3}\d{1,4}[A-Z]?$/.test(cleaned);
}

// ── A flight the organizer typed is never lost because the model did not file it ──
//
// Live, star e2e, 2026-10-15 (2 runs of 6): the organizer typed both flights
// inside the answer to the stops question. The reader sometimes proposed the
// stops only; `travel_anchors` is optional, so nothing ever asked for it, the
// organizer confirmed, and both flights were nowhere in the config. Whether a
// typed flight reaches `travel_anchors` was a model judgement, and this is the
// deterministic floor under it: a designator found in what the organizer TYPED
// that no `travel_anchors` entry carries is asked about, once, before the
// summary. The detector never files anything — the organizer's answer does.

/**
 * Does a confirmation word stand right before this position — "אישור GU-4471",
 * "מספר אישור: GU4471", "confirmation GU-4471", "conf. #GU-4471", "ref GU-4471",
 * "booking number GU-4471"? Then the code is that booking's reference, not a
 * flight (#646: a hotel's `GU-4471` was read as flight GU4471, GU being a real
 * airline code).
 *
 * ONLY the code immediately after the word, and only these words: a bare
 * "booking" is how people introduce a flight too ("our booking is LY5143"), and
 * a flight lost to this veto is the failure `flightDesignatorsIn` exists to
 * prevent. The word must stand alone ("pref", "href" are not "ref").
 */
// A full stop counts only after an abbreviation ("conf.", "ref.", "no."): after
// "confirmation." it ends a sentence, and what follows is not that booking's code.
// Hebrew takes one-letter prefixes ("האישור", "ואישור", "מספר האישור").
const STAY_ENGLISH = "(?:hotel|stay|apartment|airbnb|accommodation|hostel|room|villa|lodging)";
const STAY_HEBREW = "(?:מלון|לינה|דירה|וילה|צימר|אירוח|אכסניה|הוסטל|חדר)";
const STAY_WORD = `(?:[הלבו]{0,2}${STAY_HEBREW}|${STAY_ENGLISH})`;
// "the hotel's confirmation GU-4471", "אישור המלון GU-4471" (#667): the stay named between the word and the code.
const CONFIRMATION_BEFORE = new RegExp(
  "(?<![\\p{L}\\p{N}])(?:[והבלשכמ]{0,2}אישור|confirmation|conf\\.?|reference|ref\\.?"
  + "|booking\\s+(?:reference|ref\\.?|number|no\\.?|num\\.?|code|#))"
  + "(?:\\s*(?:number|num\\.?|no\\.?|מספר|code|#))?"
  + `(?:\\s+(?:(?:of|for|at|של|ל)\\s*)?(?:the\\s+)?${STAY_WORD}(?:\\s+(?:number|no\\.?|מספר))?)?[\\s:#\\-]*$`,
  "iu",
);
function followsConfirmationWord(text: string, at: number): boolean {
  return CONFIRMATION_BEFORE.test(text.slice(Math.max(0, at - 40), at));
}

// ── #667: the confirmation word AFTER the code ──
//
// "GU-4471 זה מספר האישור של המלון" — the organizer names the code first and says
// what it is afterwards. A code is NOT a flight when, within the same clause:
//  - it is followed by a hotel or stay word ("GU-4471 למלון", "GU-4471 for the
//    hotel"), or
//  - it is followed by "is / זה" and a confirmation word ("GU-4471 is the
//    confirmation", "GU-4471 זה האישור של המלון"), or by a confirmation word
//    that itself names a hotel or stay ("GU-4471 - אישור המלון").
// It IS still a flight when the confirmation word is about the flight or hands
// over another code: "LY5143 אישור הטיסה ABC123", "LY5143 confirmation ABC123".
// A flight lost to this veto is the failure `flightDesignatorsIn` exists to
// prevent, so anything not clearly one of the above stays a flight.
// A bare "הזמנה" or "reservation" is how people name a flight too ("זו ההזמנה שלנו"), and #646 kept a bare
// "booking" out for the same reason: those count only with a "number" (or after "אישור").
const CONFIRMATION_WORD = "(?:(?:מספר\\s+[הוש]{0,2}(?:אישור|הזמנה|אסמכתא)|[הוש]{0,2}(?:אישור|אסמכתא)(?:\\s+[הוש]?הזמנה)?)|confirmation|conf\\.?|booking\\s+(?:reference|ref\\.?|number|no\\.?|code)|reservation\\s+(?:number|no\\.?|code)|reference|ref\\.?|pnr)";
const COPULA = "(?:זה|זהו|זאת|זו|הוא|היא|הינו|is|was|=)";
const GAP = "[\\s,:\\-\\u2013\\u2014]*";
// A stay word BARE after a code ("טיסה LY5143, מלון Grand Hotel Union") is the next thing the organizer says, not
// what the code is. It must be what the code is FOR: a preposition, with nothing but a space between.
const CODE_AFTER_STAY = new RegExp(
  `^\\s+(?:(?:for|of|at|in|של)\\s+(?:(?:the|my)\\s+)?(?:${STAY_ENGLISH}|ה?${STAY_HEBREW})|[לב]ה?${STAY_HEBREW})(?![\\p{L}\\p{N}])`, "iu");
const CODE_IS_CONFIRMATION = new RegExp(
  `^${GAP}${COPULA}\\s+(?:(?:the|my|our|a|an)\\s+)?(?:(?:hotel|stay|booking)\\s+)?${CONFIRMATION_WORD}(?![\\p{L}\\p{N}])`, "iu");
const CODE_THEN_STAY_CONFIRMATION = new RegExp(
  `^${GAP}(?:(?:the|my|our)\\s+)?${CONFIRMATION_WORD}\\s+(?:(?:of|for|at|של|ל)\\s*)?(?:the\\s+)?${STAY_WORD}(?![\\p{L}\\p{N}])`, "iu");
/** What follows the confirmation word says it is the flight's own, or hands over another reference. */
const CONFIRMATION_OF_A_FLIGHT =
  /^\s*(?:(?:of|for|של|ל)\s*)?(?:the\s+)?(?:[הל]?טיסה|flight|ticket|trip)|(?<![A-Za-z0-9])(?=[A-Z0-9-]*\d)[A-Z0-9][A-Z0-9-]{3,}(?![A-Za-z0-9])/iu;

function confirmationFollowsCode(text: string, end: number): boolean {
  // The same clause only: a sentence break ends it (a full stop after an
  // abbreviation — "conf.", "ref.", "no." — does not).
  const tail = text.slice(end, end + 80).split(/(?<!(?:^|[^\p{L}])(?:conf|ref|no|num))\.|[!?;\n]/iu)[0] ?? "";
  if (CODE_AFTER_STAY.test(tail)) return true;
  for (const pattern of [CODE_IS_CONFIRMATION, CODE_THEN_STAY_CONFIRMATION]) {
    const hit = pattern.exec(tail);
    if (!hit) continue;
    if (CONFIRMATION_OF_A_FLIGHT.test(tail.slice(hit[0].length))) continue;
    return true;
  }
  return false;
}

/**
 * Flight designators in text the organizer typed, normalised ("LY8801"), in
 * order of first appearance.
 *
 * DELIBERATELY NARROWER than `isFlightDesignator`, which judges a field that is
 * already known to be a booking reference. Free text is full of things that
 * wear the same shape — "USD 1500", "DEC 15", "B737", "MP3", "NY 2027" — and a
 * wrong hit costs the organizer a question, so:
 *  - capital letters only, with the code and the number glued or joined by a
 *    hyphen ("LY8801", "LY-8801"); a space is not accepted, because it is what
 *    makes a currency and a month read as a flight;
 *  - at least two digits, and three when the airline code itself carries a
 *    digit ("U2", "9W") — "A320" and "B737" are aircraft, not services;
 *  - not part of a longer word or number.
 * What this misses is left to the reader, as it always was. A single-digit
 * flight number ("LY1") is one of those.
 */
export function flightDesignatorsIn(text: string): string[] {
  const found: string[] = [];
  const pattern = /(?<![A-Za-z0-9])([A-Z]{2,3}|[A-Z][0-9]|[0-9][A-Z])-?([0-9]{1,4})(?![A-Za-z0-9])/g;
  for (const match of text.matchAll(pattern)) {
    const code = match[1]!;
    const digits = match[2]!;
    if (followsConfirmationWord(text, match.index ?? 0)) continue;
    if (confirmationFollowsCode(text, (match.index ?? 0) + match[0].length)) continue;
    const needed = /[0-9]/.test(code) ? 3 : 2;
    if (digits.length < needed) continue;
    const designator = `${code}${digits}`;
    if (!isFlightDesignator(designator)) continue;
    if (!found.includes(designator)) found.push(designator);
  }
  return found;
}

/**
 * The references a stop's accommodation holds, normalised ("GU4471"). The reader
 * files a hotel's confirmation there, and nothing in `travel_anchors` need say it
 * again (#646).
 */
function stayConfirmations(answers: AnswerStore): Set<string> {
  const out = new Set<string>();
  const answer = answers.phases;
  if (!answer || answer.kind !== "structured" || !Array.isArray(answer.data)) return out;
  for (const stop of answer.data) {
    if (typeof stop !== "object" || stop === null) continue;
    const stay = (stop as { accommodation?: unknown }).accommodation;
    if (typeof stay !== "object" || stay === null) continue;
    const confirmation = (stay as { confirmation?: unknown }).confirmation;
    if (typeof confirmation === "string") out.add(confirmation.replace(/[\s\-_.]/g, "").toUpperCase());
  }
  return out;
}

/** Is this designator named anywhere in the organizer's bookings? Any spelling, any case. */
function designatorInAnchors(designator: string, answers: AnswerStore): boolean {
  const answer = answers.travel_anchors;
  if (!answer || answer.kind !== "structured") return false;
  const haystack = JSON.stringify(answer.data ?? null).toUpperCase();
  const spelled = designator.split("").join("[\\s\\-_.]?");
  return new RegExp(`(?<![A-Z0-9])${spelled}(?![0-9])`).test(haystack);
}

/**
 * The flights the organizer typed that the bookings do not carry and that have
 * not been asked about yet. Empty is the normal state. "Asked" is once and for
 * good: an organizer who answers that they are not booked is believed, and the
 * interview never goes round again.
 */
export function flightsOwed(answers: AnswerStore, ui: InterviewUiState): string[] {
  const asked = new Set(ui.flightsAsked ?? []);
  // A code the reader filed as a hotel's confirmation is not a flight, whatever
  // it looks like (#646). The reader's proposal arrives AFTER the typed flights
  // are noted, so this is where it can be known; equality, never a substring.
  const stays = stayConfirmations(answers);
  return (ui.typedFlights ?? []).filter((d) => !asked.has(d) && !stays.has(d) && !designatorInAnchors(d, answers));
}

/** Words for "you mentioned these flights — say them again as bookings", one or several. */
const FLIGHTS_OWED_PHRASES: Readonly<Record<Language, { one: string; many: string }>> = {
  en: {
    one: "You mentioned flight {flights}. So that I don't lose it, tell me about it again with its date and route (and a confirmation number, if you have one) — or tell me it isn't booked yet.",
    many: "You mentioned the flights {flights}. So that I don't lose them, tell me about each one again with its date and route (and a confirmation number, if you have one) — or tell me they aren't booked yet.",
  },
  he: {
    one: "הזכרתם את הטיסה {flights}. כדי שלא אפספס אותה, כתבו לי עליה שוב עם התאריך והמסלול (ומספר אישור, אם יש) — או כתבו שעוד לא הזמנתם.",
    many: "הזכרתם את הטיסות {flights}. כדי שלא אפספס אותן, כתבו לי על כל אחת מהן שוב עם התאריך והמסלול (ומספר אישור, אם יש) — או כתבו שעוד לא הזמנתם.",
  },
};

/** The line that leads the bookings question when typed flights are owed. */
export function flightsOwedLead(designators: readonly string[], language: Language): string {
  const phrases = FLIGHTS_OWED_PHRASES[language] ?? FLIGHTS_OWED_PHRASES[DEFAULT_LANGUAGE];
  return (designators.length === 1 ? phrases.one : phrases.many).replace("{flights}", designators.join(", "));
}

// ── A rental car is asked about, once, before the summary ──
//
// Dror, 2026-11-21, on the real Alsace trip: "the car reservation is not there,
// this information is also important for the travel planning." The bookings had
// been filled from two flight PDFs and a hotel document, and `travel_anchors` is
// optional, so nothing ever asked about the car the family had booked.
//
// The same shape as the typed flights above, and deliberately so: a rule in code
// (no LLM decides whether to ask), asked ONCE through the bookings question
// itself, so the same reader files the answer and the same merge appends it to
// what is already held. What differs is what it is a rule ABOUT: the flights rule
// reads what the organizer typed; this one reads what the bookings lack.
//
// It always asks, including for a trip that plainly needs no car (a cruise). A
// guess at that would be a judgement, and the cost of a wrong ask is one tap.

/** Is there a booking of type `car` among the organizer's bookings? The TYPE decides, never a word in a name. */
export function hasCarAnchor(answers: AnswerStore): boolean {
  const answer = answers.travel_anchors;
  if (!answer || answer.kind !== "structured" || !Array.isArray(answer.data)) return false;
  return answer.data.some((entry) =>
    typeof entry === "object" && entry !== null
    && typeof (entry as { type?: unknown }).type === "string"
    && (entry as { type: string }).type.trim().toLowerCase() === "car");
}

/**
 * Whether the rental-car question is owed: on the interpret path, no booking of
 * type `car`, and not asked yet. Off the interpret path it is never owed - the
 * agent path has no router turn that would ask it, and a hold with no asker is an
 * interview that can never reach its summary. "Asked" is once and for good: an
 * organizer who says there is no car, or not yet, is believed.
 */
export function carOwed(answers: AnswerStore, ui: InterviewUiState): boolean {
  return ui.interpretPath === true && ui.carAsked !== true && !hasCarAnchor(answers);
}

/**
 * Keeps a flight number out of a booking's `confirmation`.
 *
 * `travel_anchors` means "already booked", and the field that makes it mean
 * that is the confirmation — the fixtures say so: *"evidence of booking is a
 * confirmation number"*. On 2026-09-20 the interpreter filled it with the
 * flight number instead, from an organizer who had booked nothing and said so:
 *
 *     { "name": "VN572 תל אביב-האנוי", "confirmation": "VN572" }
 *
 * The site then told the family two bookings were confirmed. The count that
 * reported it was already correct (#124) and was being fed this; sampling more
 * e2e runs would only have measured how often a model gets it wrong. Dror,
 * 2026-09-20: *"flight number should not remain a model judgement … code
 * should be authoritative."*
 *
 * DELIBERATELY NARROW, because the cost of a false positive is deleting a real
 * booking reference. Applied only when all three hold:
 *
 *   1. the anchor is a flight,
 *   2. the confirmation reads as a flight designator, and
 *   3. that same designator is already in the anchor's `name`.
 *
 * (3) is what makes it safe. A confirmation that merely restates the name is
 * not independent evidence of anything, whereas a code the organizer supplied
 * separately might legitimately look designator-shaped — a hotel reference
 * like `HB-2217` matches the pattern exactly, which is why the pattern alone
 * must never decide.
 *
 * The number is moved to `flight_number` rather than discarded: the model was
 * right about what it read, only wrong about which field it answers.
 *
 * The residual case — a flight whose confirmation is designator-shaped and
 * NOT in the name — is left alone on purpose. It cannot be told from a real
 * reference without guessing, and guessing here loses data.
 */
export function withoutFlightNumbersAsConfirmations(data: unknown): unknown {
  if (!Array.isArray(data)) return data;
  return data.map((row) => {
    if (!row || typeof row !== "object" || Array.isArray(row)) return row;
    const anchor = row as Record<string, unknown>;
    const confirmation = String(anchor.confirmation ?? "").trim();
    if (!confirmation || String(anchor.type ?? "").toLowerCase() !== "flight") return row;
    if (!isFlightDesignator(confirmation)) return row;

    const name = String(anchor.name ?? "");
    const normalised = confirmation.replace(/[\s\-_.]/g, "").toUpperCase();
    const inName = name
      .toUpperCase()
      .split(/[^A-Z0-9]+/)
      .some((token) => token === normalised);
    if (!inName) return row;

    const { confirmation: _dropped, ...rest } = anchor;
    return { ...rest, ...(anchor.flight_number ? {} : { flight_number: confirmation }) };
  });
}

/**
 * Says a car's pick-up place once (#648).
 *
 * The reader composes a car's name from where it is picked up and where it is
 * returned ("the car as they called it, then the pick-up place and the return
 * place"), and when both are the same place it sometimes writes it twice - live,
 * PR #633 staging test, 2026-11-23: "רכב מ-Hertz שדה התעופה של לובליאנה שדה
 * התעופה של לובליאנה". A repair in code, at the gate every answer passes, rather
 * than one more sentence in a prompt (which a model follows only most of the time).
 *
 * DELIBERATELY NARROW, because a name is the organizer's and a wrong collapse
 * loses part of a real place:
 *  - only a `car`: the doubling comes from composing pick-up and return, which
 *    only a car has. A hotel called "New York New York" is a real hotel;
 *  - a run of at LEAST TWO words repeated immediately after itself. One word is
 *    left alone - "Bora Bora" and "Pago Pago" are real places;
 *  - words compare ignoring case and punctuation at their edges, the longest
 *    repeat first, and the second copy is the one removed;
 *  - a name with no repeat is returned as it was, spacing and all.
 * A different return place is information and is never touched.
 */
export function withoutRepeatedPlaceInCarName(data: unknown): unknown {
  if (!Array.isArray(data)) return data;
  return data.map((row) => {
    if (!row || typeof row !== "object" || Array.isArray(row)) return row;
    const anchor = row as Record<string, unknown>;
    if (typeof anchor.type !== "string" || anchor.type.trim().toLowerCase() !== "car") return row;
    if (typeof anchor.name !== "string") return row;
    const collapsed = withoutImmediateRepeat(anchor.name);
    return collapsed === null ? row : { ...anchor, name: collapsed };
  });
}

/** `name` with its longest immediately-repeated run of two or more words said once, or null when it has none. */
function withoutImmediateRepeat(name: string): string | null {
  const words = name.split(/\s+/).filter(Boolean);
  const fold = (w: string) => w.toLowerCase().replace(/^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu, "");
  let changed = false;
  for (let again = true; again;) {
    again = false;
    for (let len = Math.floor(words.length / 2); len >= 2 && !again; len -= 1) {
      for (let at = 0; at + 2 * len <= words.length; at += 1) {
        let same = true;
        for (let k = 0; k < len && same; k += 1) same = fold(words[at + k]!) === fold(words[at + len + k]!) && fold(words[at + k]!) !== "";
        if (!same) continue;
        words.splice(at + len, len);
        changed = true;
        again = true;
        break;
      }
    }
  }
  return changed ? words.join(" ").replace(/[\s,;:.־-]+$/u, "") : null;
}

/** A year-less day and month for one of the two trip dates, placed against the other date or today; null if it cannot be. */
function placedYearlessDay(
  questionId: string,
  said: string,
  context: { answers?: AnswerStore; today?: Date } | undefined,
): string | null {
  const dm = readDayMonth(said);
  if (dm === null) return null;
  const held = (id: "departure_date" | "return_date"): string | null => {
    const a = context?.answers?.[id];
    return a?.kind === "text" ? readFullDate(a.text) : null;
  };
  const today = (context?.today ?? new Date()).toISOString().slice(0, 10);
  if (questionId === "return_date") return placeYearlessDay(dm, held("departure_date") ?? today, "onOrAfter");
  const returning = held("return_date");
  return returning !== null ? placeYearlessDay(dm, returning, "onOrBefore") : placeYearlessDay(dm, today, "onOrAfter");
}

export function validateAnswer(
  questionId: string,
  optionId: string | "other" | null,
  otherText: string | null | undefined,
  questions: readonly IntakeQuestion[] = INTAKE_QUESTIONS,
  structuredData?: unknown,
  optionIds?: readonly string[],
  /** What a year-less date is placed against: the answers on record, and today (default: the clock). */
  context?: { answers?: AnswerStore; today?: Date },
): AnswerValidationResult {
  const question = questions.find((q) => q.id === questionId);
  if (!question) return { ok: false, reason: "UNKNOWN_QUESTION" };

  if (question.type === "multi_choice") {
    if (!optionIds) return { ok: false, reason: "OPTIONS_REQUIRED" };
    // Order and repeats come from however the chat UI serialised the taps;
    // neither is meaningful, and both would perturb the intake digest.
    const unique = [...new Set(optionIds)];
    for (const id of unique) {
      if (!question.options?.some((o) => o.id === id)) return { ok: false, reason: "UNKNOWN_OPTION" };
    }
    if (question.required && unique.length === 0) return { ok: false, reason: "CHOICE_REQUIRED" };
    return {
      ok: true,
      answer: { kind: "multi_choice", option_ids: unique.sort(), schema_version: INTAKE_SCHEMA_VERSION, other_text: null },
    };
  }

  if (question.type === "structured") {
    if (structuredData === undefined || structuredData === null) {
      if (question.required) return { ok: false, reason: "DATA_REQUIRED" };
      return { ok: true, answer: { kind: "structured", schema_version: INTAKE_SCHEMA_VERSION, data: question.dataShape === "array" ? [] : {} } };
    }
    const isArray = Array.isArray(structuredData);
    const isPlainObject = typeof structuredData === "object" && !isArray;
    if (question.dataShape === "array" && !isArray) return { ok: false, reason: "DATA_WRONG_SHAPE" };
    if (question.dataShape === "object" && !isPlainObject) return { ok: false, reason: "DATA_WRONG_SHAPE" };
    // Shape is necessary, not sufficient — see `checkComplete`'s doc comment.
    const incomplete = question.checkComplete?.(structuredData);
    if (incomplete) return { ok: false, reason: "INCOMPLETE_ANSWER", detail: incomplete };
    // The one gate every path goes through — the model, the agent, a document
    // and a typed answer all arrive here — so a rule enforced at this point
    // cannot be bypassed by the route that produced the data.
    // The interpreter's additional-visit marker steers a merge and is never
    // stored, whichever path proposed it.
    const cleaned = stripVisitMarkers(question.sanitize ? question.sanitize(structuredData) : structuredData);
    return { ok: true, answer: { kind: "structured", schema_version: INTAKE_SCHEMA_VERSION, data: cleaned } };
  }

  if (question.type === "choice") {
    if (optionId === "other") {
      if (!question.allowsOther) return { ok: false, reason: "OTHER_NOT_ALLOWED" };
      const text = otherText?.trim() ?? "";
      if (text.length === 0) return { ok: false, reason: "OTHER_TEXT_REQUIRED" };
      const max = question.maxLength ?? 500;
      if (text.length > max) return { ok: false, reason: "TEXT_TOO_LONG" };
      return {
        ok: true,
        answer: { kind: "choice_other", option_id: null, schema_version: INTAKE_SCHEMA_VERSION, other_text: text },
      };
    }
    if (!optionId) return { ok: false, reason: "CHOICE_REQUIRED" };
    const match = question.options?.find((o) => o.id === optionId);
    if (!match) return { ok: false, reason: "UNKNOWN_OPTION" };
    return {
      ok: true,
      answer: { kind: "choice", option_id: optionId, schema_version: INTAKE_SCHEMA_VERSION, other_text: null },
    };
  }

  // type === "text"
  const text = (optionId === null ? otherText : optionId) ?? "";
  const trimmed = text.trim();
  if (question.required && trimmed.length === 0) return { ok: false, reason: "TEXT_REQUIRED" };
  const max = question.maxLength ?? 500;
  if (trimmed.length > max) return { ok: false, reason: "TEXT_TOO_LONG" };
  if (question.isDate && trimmed.length > 0) {
    // ONE place, every writer: a model proposal, a typed correction, a document, the agent's tool and the card seed
    // all arrive here, so none can store a day as words.
    //
    // A day and month with no year is PLACED, not refused: organizers say dates however they like and the interview
    // confirms its reading back in words. The return is the first such day on or after the held departure, the
    // departure the last on or before the held return, else the first on or after today.
    const day = readFullDate(trimmed) ?? placedYearlessDay(question.id, trimmed, context);
    if (day === null) {
      return {
        ok: false,
        reason: "INCOMPLETE_ANSWER",
        detail: `${question.id} must be one real day, written YYYY-MM-DD (got ${JSON.stringify(trimmed.slice(0, 40))}). ` +
          "Work the day out from the dates already on record, or ask for the day and month - never store it as it was written.",
      };
    }
    return { ok: true, answer: { kind: "text", schema_version: INTAKE_SCHEMA_VERSION, text: day } };
  }
  return {
    ok: true,
    answer: { kind: "text", schema_version: INTAKE_SCHEMA_VERSION, text: trimmed },
  };
}

// ── Intake digest ─────────────────────────────────────────────────────────────

/** Canonical JSON serialisation of the intake for digest computation. */
function canonicalIntakePayload(tripId: string, answers: AnswerStore): string {
  const questionIds = INTAKE_QUESTIONS.map((q) => q.id);
  const orderedAnswers: Record<string, unknown> = {};
  for (const qid of questionIds) {
    if (answers[qid] !== undefined) orderedAnswers[qid] = answers[qid];
  }
  return JSON.stringify({
    schema_version: INTAKE_SCHEMA_VERSION,
    trip_id: tripId,
    answers: orderedAnswers,
  });
}

/**
 * Splits the question set into what is still missing and what is already known.
 *
 * `SessionView` cannot answer this: `nextQuestion` is only the NEXT required
 * question, so a view-derived "outstanding" would hide every other required one
 * from `interpret`. That would defeat the case the redesign is most confident
 * about — one message settling several questions at once ("just the four of us,
 * Japan, Sept 19th to Oct 3rd"). Retired ids are in neither list.
 */
/**
 * Whether a NEW session starts on the interpret path.
 *
 * Off unless `INTERPRET_PATH_DEFAULT` says otherwise, so nothing changes for
 * anyone who has not asked for it. It exists because flipping the flag by hand
 * after a session starts is a race the organizer wins: they tap the deep link,
 * the router asks its first question, and if they answer before the flip the
 * agent takes that turn — which is precisely the two-writers state the flag is
 * there to make impossible. The decision has to be made when the session is
 * created, or it is not really a decision.
 */
// ── Session expiry ────────────────────────────────────────────────────────────

/**
 * How long an interview may sit idle before it closes, and how long before that
 * the organizer is warned. Idle, not absolute — see migration 0049.
 */
export const SESSION_TTL_SECONDS = Number(process.env.INTERVIEW_SESSION_TTL_SECONDS || 60 * 60);
export const SESSION_WARN_BEFORE_SECONDS = Number(process.env.INTERVIEW_SESSION_WARN_SECONDS || 10 * 60);

/**
 * Pushes the idle deadline out. Called for every inbound message, before
 * anything slow — a conversation that is happening must never expire under the
 * person having it, including while a model call is in flight.
 *
 * Clears `expiry_warned_at` too: if they were warned and then wrote, the
 * warning did its job and the next idle stretch deserves its own.
 */
export async function touchSessionDeadline(
  db: pg.Pool,
  chatId: string,
  ttlSeconds: number = SESSION_TTL_SECONDS,
): Promise<void> {
  await db.query(
    `UPDATE control_plane.intake_sessions
        SET expires_at = now() + make_interval(secs => $2),
            expiry_warned_at = NULL
      WHERE telegram_chat_id = $1 AND state <> 'confirmed' AND expired_at IS NULL`,
    [chatId, ttlSeconds],
  );
}

/**
 * Is a document sitting in this chat's burst, waiting to be read?
 *
 * The router must not speak while one is. Clearing `router_prompt_due_at` was
 * not enough: `advanceRouterOwnedQuestions` scans for chats merely AWAITING
 * THE MACHINE, which an upload sets, so it asked the trip type in the two
 * seconds between the file landing and the burst settling — live on
 * 2026-09-09, in between the two acknowledgements.
 *
 * Checked at `sendNextStep`, which every router message goes through, so a
 * seventh caller cannot forget it. Once the burst is claimed `pending_inbound`
 * is empty again and the document path owns the turn synchronously.
 */
/** How long a read may hold the router before it is assumed dead. */
const DOCUMENT_READ_MAX_MS = 15 * 60 * 1000;

/** Mark a document read as started or finished. Best-effort by design. */
export async function markReadingDocument(db: pg.Pool, chatId: string, reading: boolean): Promise<void> {
  await updateUiStateForChat(db, chatId, (ui) => {
    if (reading) return { ...ui, readingDocumentSince: new Date().toISOString() };
    const { readingDocumentSince: _done, ...rest } = ui;
    return rest;
  }).catch(() => undefined);
}

/**
 * Is a document being read in this chat right now?
 *
 * The companion to `hasPendingInbound`, covering the part it does not: the read
 * itself. A stale mark — a process that died mid-read — expires rather than
 * silencing the router forever.
 */
export async function isReadingDocument(db: pg.Pool, chatId: string): Promise<boolean> {
  const rows = await db.query<{ since: string | null }>(
    `SELECT ui_state->>'reading_document_since' AS since
       FROM control_plane.intake_sessions
      WHERE telegram_chat_id = $1 AND state <> 'confirmed' AND expired_at IS NULL`,
    [chatId],
  );
  const since = rows.rows[0]?.since;
  if (!since) return false;
  const started = Date.parse(since);
  return Number.isFinite(started) && Date.now() - started < DOCUMENT_READ_MAX_MS;
}

export async function hasPendingInbound(db: pg.Pool, chatId: string): Promise<boolean> {
  // ANY pending message, not only a document.
  //
  // It started as a document check, because reading a file takes a minute and
  // the router was asking for things the file was about to answer. The same
  // race is there for TEXT, just narrower: interpreting a typed answer takes
  // seven to fourteen seconds and the burst settles in two, so the router
  // asked the next question in between. Live: "I answered, and immediately it
  // moved to the next question and after reacted."
  //
  // Whatever is waiting to be interpreted may answer what is about to be
  // asked. That is the rule, and the file was only its loudest case.
  const rows = await db.query<{ pending: boolean }>(
    `SELECT jsonb_array_length(pending_inbound) > 0 AS pending
       FROM control_plane.intake_sessions
      WHERE telegram_chat_id = $1 AND state <> 'confirmed' AND expired_at IS NULL`,
    [chatId],
  );
  return rows.rows[0]?.pending === true;
}

export interface ExpiringSession {
  sessionId: string;
  chatId: string;
  language: Language;
}

/**
 * Claims sessions inside the warning window, marking them warned in the same
 * statement so two poll ticks cannot both warn — the identical race
 * `claimSettledInboundBursts` and `claimDueRouterPrompts` already guard.
 */
export async function claimSessionsDueWarning(
  db: pg.Pool,
  limit = 10,
  warnBeforeSeconds: number = SESSION_WARN_BEFORE_SECONDS,
): Promise<ExpiringSession[]> {
  const rows = await db.query<{ id: string; telegram_chat_id: string; language: Language }>(
    `WITH claimed AS (
       SELECT id FROM control_plane.intake_sessions
        WHERE state <> 'confirmed'
          AND expired_at IS NULL
          AND expiry_warned_at IS NULL
          AND telegram_chat_id IS NOT NULL
          AND expires_at IS NOT NULL
          AND expires_at > now()
          AND expires_at <= now() + make_interval(secs => $2)
        ORDER BY expires_at
        FOR UPDATE SKIP LOCKED
        LIMIT $1
     )
     UPDATE control_plane.intake_sessions s
        SET expiry_warned_at = now()
       FROM claimed c
      WHERE s.id = c.id
      RETURNING s.id, s.telegram_chat_id, s.language`,
    [limit, warnBeforeSeconds],
  );
  return rows.rows.map((r) => ({ sessionId: r.id, chatId: r.telegram_chat_id, language: r.language }));
}

/** Claims sessions past their deadline, closing them in the same statement. */
export async function claimExpiredSessions(db: pg.Pool, limit = 10): Promise<ExpiringSession[]> {
  const rows = await db.query<{ id: string; telegram_chat_id: string; language: Language }>(
    `WITH claimed AS (
       SELECT id FROM control_plane.intake_sessions
        WHERE state <> 'confirmed'
          AND expired_at IS NULL
          AND telegram_chat_id IS NOT NULL
          AND expires_at IS NOT NULL
          AND expires_at <= now()
        ORDER BY expires_at
        FOR UPDATE SKIP LOCKED
        LIMIT $1
     )
     UPDATE control_plane.intake_sessions s
        SET expired_at = now()
       FROM claimed c
      WHERE s.id = c.id
      RETURNING s.id, s.telegram_chat_id, s.language`,
    [limit],
  );
  return rows.rows.map((r) => ({ sessionId: r.id, chatId: r.telegram_chat_id, language: r.language }));
}

/**
 * The language of an expired session on this chat, or null if there is none.
 *
 * Answers "someone wrote — is there a closed interview behind this chat?" The
 * language matters: telling someone their session closed, in English, when the
 * whole interview was in Hebrew, is its own small insult.
 */
export async function expiredSessionLanguage(db: pg.Pool, chatId: string): Promise<Language | null> {
  return (await expiredSessionNotice(db, chatId))?.language ?? null;
}

/**
 * `expiredSessionLanguage`, and whether the person this closed interview belongs to has a dashboard (#513, AC-7).
 *
 * The notice sent to someone who writes into a closed interview has to point at the one door that opens it. For an
 * organizer with a dashboard that is the trip's page there ("get a new interview link"); for a trip made by Telegram
 * signup or an operator's invitation there is no page, and the door is whoever set the trip up. `dashboard` is read
 * from the closed session's own trip and user -- the owner membership that carries `dashboard_access` -- never from
 * anything the chat says.
 */
export async function expiredSessionNotice(
  db: pg.Pool,
  chatId: string,
): Promise<{ language: Language; dashboard: boolean } | null> {
  // The NOT EXISTS is load-bearing, and getting it wrong locks people out: a
  // new deep link creates a NEW session and leaves the expired one where it
  // is, so a query that only asks "is there an expired session here" would
  // answer yes forever and refuse every message of the replacement interview.
  // An expired session only speaks for a chat that has nothing live on it.
  //
  // "Live" is not just `expired_at IS NULL`: a CONFIRMED session never expires
  // (`claimExpiredSessions` skips it), so it has `expired_at IS NULL` forever,
  // and counting it as live meant an organizer who had ever confirmed a trip in
  // this chat was never told that a later interview had closed (#513). A
  // confirmed session does not answer for the chat -- every reader of the live
  // session filters `state <> 'confirmed'` the same way.
  const rows = await db.query<{ language: Language; dashboard: boolean }>(
    `SELECT s.language,
            EXISTS (
              SELECT 1 FROM control_plane.trip_memberships m
                JOIN control_plane.users u ON u.id = m.user_id
               WHERE m.trip_id = s.trip_id AND m.user_id = s.user_id
                 AND m.role = 'owner' AND m.status = 'active' AND m.dashboard_access = true AND u.status = 'active'
            ) AS dashboard
       FROM control_plane.intake_sessions s
      WHERE s.telegram_chat_id = $1
        AND s.expired_at IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM control_plane.intake_sessions live
           WHERE live.telegram_chat_id = $1 AND live.expired_at IS NULL AND live.state <> 'confirmed'
        )
      ORDER BY s.expired_at DESC LIMIT 1`,
    [chatId],
  );
  const [row] = rows.rows;
  if (!row) return null;
  // `language` is nullable and NULL for any session started without a Telegram
  // language hint — which is most of them. Returning it raw would make null
  // mean two different things, "no expired session" and "expired, language
  // unknown", and the caller reads null as the first: the guard would never
  // fire for exactly the sessions most likely to hit it. Found by the test,
  // not by reading the code.
  return { language: row.language ?? DEFAULT_LANGUAGE, dashboard: row.dashboard === true };
}

export function interpretPathDefault(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.INTERPRET_PATH_DEFAULT || "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

export function partitionQuestions(
  answers: AnswerStore,
  questions: readonly IntakeQuestion[] = INTAKE_QUESTIONS,
  /**
   * What the session was started with. Without it every switched question is off, so a caller that does not know
   * (a correction of a confirmed intake) never offers the reader a question the interview does not have.
   */
  ui: InterviewUiState = {},
): { outstanding: string[]; answered: string[] } {
  const outstanding: string[] = [];
  const answered: string[] = [];
  for (const q of questions) {
    if (RETIRED_QUESTION_IDS.has(q.id)) continue;
    // A question that does not exist for this interview is neither outstanding nor answered: the reader is never told
    // about it, and a proposal for it is refused as not outstanding.
    if (!isAnswered(q, answers) && !questionOffered(q, answers, ui)) continue;
    if (!isAnswered(q, answers)) outstanding.push(q.id);
    else answered.push(q.id);
  }
  return { outstanding, answered };
}

/** `partitionQuestions` for a live chat. Null when there is no open session. */
export async function questionStateForChat(
  db: pg.Pool,
  chatId: string,
): Promise<{ outstanding: string[]; answered: string[] } | null> {
  const rows = await db.query<{ answers: AnswerStore; ui_state: unknown }>(
    `SELECT answers, ui_state FROM control_plane.intake_sessions
      WHERE telegram_chat_id = $1 AND state <> 'confirmed' AND expired_at IS NULL`,
    [chatId],
  );
  const answers = rows.rows[0]?.answers;
  if (!answers) return null;
  return partitionQuestions(answers, INTAKE_QUESTIONS, parseUiState(rows.rows[0]?.ui_state));
}

export function computeIntakeDigest(tripId: string, answers: AnswerStore): string {
  const payload = canonicalIntakePayload(tripId, answers);
  return `sha256:${sha256hex(payload)}`;
}

// ── Recap ─────────────────────────────────────────────────────────────────────

export interface RecapEntry {
  questionId: string;
  prompt: string;
  answerLabel: string;
}

/**
 * Returns a human-readable recap of the current answers. For 'other' answers
 * the literal organizer text is shown; it is never reclassified or summarized.
 */
/**
 * Renders a structured answer as something an organizer can actually check.
 *
 * It used to say "5 item(s) recorded". The two questions that most need
 * checking before an immutable version is written — who is coming, and where
 * you are going — were the two whose content the recap hid, so the confirm
 * step asked people to approve a number. Reported on the 2026-09-04 run.
 *
 * Deliberately shape-driven rather than a per-question formatter: `travelers`,
 * `phases`, `travel_anchors` and `budget` all arrive as LLM-assembled JSON
 * whose keys are conventional, not guaranteed, and a formatter that assumed
 * `phases[].name` would print nothing at all the first time one came back as
 * `title`. This reads whichever naming key is present and falls back to the
 * value itself.
 */
function describeStructured(data: unknown): string {
  const NAME_KEYS = ["name", "title", "label", "place", "city", "description"];
  const label = (item: unknown): string => {
    if (item === null || item === undefined) return "";
    if (typeof item !== "object") return String(item);
    // A NESTED ARRAY, summarised rather than stringified.
    //
    // Without this the object branch below fell through to `String(v)` and put
    // "[object Object],[object Object]" on the organizer's screen — live, in
    // the message whose whole job is showing what was taken from their
    // document so they can correct it. `budget_detail` is an object whose
    // `items` is an array, which is an ordinary shape and was the first one
    // tried.
    if (Array.isArray(item)) {
      const inner = item.map(label).filter((l) => l !== "");
      if (inner.length === 0) return item.length > 0 ? `${item.length}` : "";
      const shown = inner.slice(0, 3).join(", ");
      return inner.length > 3 ? `${shown} +${inner.length - 3}` : shown;
    }
    const record = item as Record<string, unknown>;
    const named = NAME_KEYS.map((k) => record[k]).find((v) => typeof v === "string" && v.trim() !== "");
    if (typeof named === "string") {
      // A stop shows where they sleep. The summary is what an immutable version
      // is approved from, and a hotel added there (2026-10-15) was invisible on
      // it: the organizer could not tell whether it had landed.
      const stay = record.accommodation;
      const hotel = stay && typeof stay === "object" && !Array.isArray(stay)
        ? (stay as Record<string, unknown>).name
        : undefined;
      return typeof hotel === "string" && hotel.trim() !== "" ? `${named.trim()} (${hotel.trim()})` : named.trim();
    }
    // No conventional name: show the first short scalar rather than nothing.
    const scalar = Object.values(record).find(
      (v) => (typeof v === "string" && v.trim() !== "" && v.length <= 60) || typeof v === "number",
    );
    return scalar === undefined ? "" : String(scalar);
  };

  if (Array.isArray(data)) {
    if (data.length === 0) return "(none)";
    const labels = data.map(label).filter((l) => l !== "");
    if (labels.length === 0) return `${data.length} recorded`;
    // Long rosters are trimmed rather than wrapped: the recap is one Telegram
    // message and every question is on it.
    const shown = labels.slice(0, 6).join(", ");
    return labels.length > 6 ? `${shown} +${labels.length - 6} more` : shown;
  }

  if (data && typeof data === "object") {
    const entries = Object.entries(data as Record<string, unknown>).filter(
      ([, v]) => v !== null && v !== undefined && v !== "",
    );
    if (entries.length === 0) return "(none)";
    // `String(v)` was the fallback here and it is the hazard: for any object it
    // produces "[object Object]", which is worse than showing nothing at all —
    // the organizer is being asked to check this for mistakes. An entry that
    // cannot be described is dropped instead.
    const described = entries
      .map(([k, v]) => [k, label(v)] as const)
      .filter(([, v]) => v !== "");
    if (described.length === 0) return "(none)";
    const shown = described.slice(0, 4).map(([k, v]) => `${k}: ${v}`).join(", ");
    return described.length > 4 ? `${shown} +${described.length - 4} more` : shown;
  }

  return "(none)";
}

export function buildRecap(
  answers: AnswerStore,
  questions: readonly IntakeQuestion[] = INTAKE_QUESTIONS,
  language: Language = DEFAULT_LANGUAGE,
): RecapEntry[] {
  return questions
    .filter((q) => answers[q.id] !== undefined)
    .map((q) => {
      const ans = answers[q.id]!;
      let answerLabel: string;
      if (ans.kind === "choice") {
        answerLabel = optionLabel(q, ans.option_id, language);
      } else if (ans.kind === "choice_other") {
        // Marked, not just quoted. Free text that reads like a preset ("family
        // reunion" against a "Family" option) must not look like one on the
        // screen where an immutable version gets approved.
        answerLabel = `${uiString("otherPrefix", language)}: ${ans.other_text}`;
      } else if (ans.kind === "multi_choice") {
        answerLabel = ans.option_ids.length === 0
          ? uiString("none", language)
          : ans.option_ids.map((id) => optionLabel(q, id, language)).join(", ");
      } else if (ans.kind === "structured") {
        answerLabel = describeStructured(ans.data);
      } else {
        // A date is stored as YYYY-MM-DD for the transformer and read back in
        // words: an organizer never sees a format (QUESTIONS.md, dates).
        answerLabel = (ans.text && readableDate(ans.text, language)) || ans.text || uiString("skipped", language);
      }
      // `prompt` is the AGENT's field spec — it carries examples and schema
      // instructions no organizer should read, and reading them back on the
      // confirmation screen is where they did the most damage. The recap gets
      // a short noun instead.
      return { questionId: q.id, prompt: recapLabel(q, language), answerLabel };
    });
}

// ── Session state ─────────────────────────────────────────────────────────────

export type SessionState = "interviewing" | "awaiting_confirmation" | "confirmed";

export interface SessionView {
  sessionId: string;
  tripId: string;
  state: SessionState;
  /**
   * The next unanswered REQUIRED question. Required questions are walked by the
   * router on their own: every one has to be asked, so there is no judgement
   * for the interviewer to apply.
   */
  nextQuestion: IntakeQuestion | null;
  /**
   * The optional question the interviewer has nominated for the router to ask
   * next, if any. Optional questions are asked only when nominated — see
   * `InterviewUiState.pendingAsk`.
   */
  pendingAsk: IntakeQuestion | null;
  /**
   * Unanswered *optional* questions, in question order.
   *
   * `nextQuestion` only ever walks required questions, so without this the
   * interviewer had no way to learn an optional question existed — it could
   * only ask the ones it happened to remember from its reference doc, which
   * meant timezone, interests, anchors, dietary and the whole assistant block
   * were silently never asked. This is advisory: it does not gate
   * confirmation, and the organizer can decline any of it.
   */
  optionalRemaining: IntakeQuestion[];
  /** Set when state is 'awaiting_confirmation': the recap for the organizer to review. */
  recap: RecapEntry[] | null;
  /**
   * The language the router should draw in — what the organizer is writing,
   * as reported by the interviewer. English until it says otherwise.
   */
  language: Language;
  /** True once the "essentials done" choice has been put to the organizer. */
  offeredMore: boolean;
  /**
   * Flights the organizer typed that the bookings do not carry and that have not
   * been asked about — see `flightsOwed`. The router asks the bookings question
   * about them before the interview can reach its summary. Absent or empty: none.
   */
  flightsOwed?: string[];
  /**
   * The rental-car question is due NOW: owed (`carOwed`), the interview is at the end of its optional questions (the
   * organizer asked to finish, or none are left) and nothing required is open. The router asks the bookings question
   * about the car before the summary; once it has, this is false for good. False off the interpret path.
   */
  carDue?: boolean;
  /**
   * Where the interview is, as a phase it entered rather than a value
   * recomputed from the answers. The source of truth; `state` is its
   * projection into the older three-value vocabulary.
   */
  phase: InterviewPhase;
  /**
   * A phase whose entry action has not been performed yet, or null.
   *
   * This is what makes "shown exactly once" a property of the transition. The
   * boundary message and the recap each used to need a flag of their own
   * (`offered_more`, and a recap that re-fired on every write), because a
   * derived state cannot tell the router whether it has already spoken.
   */
  pendingEntry: InterviewPhase | null;
  /**
   * Whose turn it is to speak. Nothing is sent while this is "person" — that
   * is not a failure state, it is a conversation waiting on a human.
   */
  awaiting: AwaitingParty;
  /** One message the interviewer wrote, for the router to deliver verbatim. */
  pendingSay: string | null;
  /** The interviewer's own wording for `pendingAsk`, if it supplied one. */
  pendingAskText: string | null;
  /** What the router last sent, so it does not send it twice running. */
  lastPrompt: string | null;
  /** The document recap the organizer has just read, if their next message is still about it (#413). */
  recapMarker?: string | null;
  /**
   * Option ids currently selected per multi-select question.
   *
   * The router redraws a multi-select keyboard on every tap, and it has to
   * show what is already ticked — otherwise the organizer cannot tell whether
   * their last tap selected or deselected.
   */
  selections: Record<string, string[]>;
  /** Document answers waiting on "is this right?", by question id. */
  suggestions: Record<string, SuggestedAnswer>;
  /**
   * The asks are worded for one person (`soloWording`): the router draws `travelers`, `return_date`, `bot_name` and
   * `constraints` with their solo copy. Absent on a confirmed session, where nothing is asked.
   */
  solo?: boolean;
  /** The Other text for the pending question was already refused once (`InterviewUiState.otherRefused`). */
  otherRefusedOnce?: boolean;
  /**
   * The destination and both dates are on record, so the stops question is asked for more detail on the trip - the
   * stops in order, the flights, where they stay - and never for the place and the dates again (#438, AC-12; and the
   * 2026-11-25 staging run, where a destination in Hebrew script could not be offered as "the only stop" and the plain
   * "where are you going, and when?" was asked over a card that already said). Whether the offer was declined does not
   * matter: the question is the same either way.
   */
  stopsAskedFromKnown?: boolean;
  /** Buttons for text questions drawn from the record (the roster, for the organizer), by question id. */
  choices?: Record<string, RosterChoice[]>;
  /** What a question is about right now ("gluten-free"), by question id. See `subjectFrom`. */
  subjects?: Record<string, { fromQuestion: string; optionId: string }>;
  /**
   * An answer on record that does not settle its question, by question id, as
   * written — so asking again can say what did not match rather than repeat
   * itself. See `IntakeQuestion.satisfiedBy`.
   *
   * `matchKind` is `IntakeQuestion.unsettledMatchKind`'s reading of WHY it is
   * unsettled, when a question has more than one way to be — organizer_identity
   * reads differently for "matched nobody" than for "matched two".
   */
  unsettled?: Record<string, { text: string; matchKind?: string }>;
  /** The choice whose Other button is awaiting literal organizer text. */
  otherPending: IntakeQuestion | null;
}

function recordChoices(answers: AnswerStore): Record<string, RosterChoice[]> {
  const out: Record<string, RosterChoice[]> = {};
  for (const q of INTAKE_QUESTIONS) {
    const choices = q.choicesFrom?.(answers) ?? [];
    if (choices.length > 0) out[q.id] = choices;
  }
  return out;
}

function recordSubjects(answers: AnswerStore): Record<string, { fromQuestion: string; optionId: string }> {
  const out: Record<string, { fromQuestion: string; optionId: string }> = {};
  for (const q of INTAKE_QUESTIONS) {
    const subject = q.subjectFrom?.(answers);
    if (subject) out[q.id] = subject;
  }
  return out;
}

function unsettledAnswers(answers: AnswerStore): Record<string, { text: string; matchKind?: string }> {
  const out: Record<string, { text: string; matchKind?: string }> = {};
  for (const q of INTAKE_QUESTIONS) {
    const answer = answers[q.id];
    if (!q.satisfiedBy || answer === undefined || q.satisfiedBy(answers)) continue;
    if (answer.kind === "text") out[q.id] = { text: answer.text, matchKind: q.unsettledMatchKind?.(answers) };
  }
  return out;
}

function currentSelections(answers: AnswerStore): Record<string, string[]> {
  const selections: Record<string, string[]> = {};
  for (const [questionId, answer] of Object.entries(answers)) {
    if (answer && (answer as { kind?: string }).kind === "multi_choice") {
      selections[questionId] = [...((answer as { option_ids?: string[] }).option_ids ?? [])];
    }
  }
  return selections;
}

/**
 * Router UI intent, persisted per session (migration 0034).
 *
 * Not part of the intake: nothing downstream of the interview reads it. It
 * exists so the router can tell "still collecting optional answers" apart from
 * "ready to confirm", which the three-value `state` column cannot express.
 */
export interface InterviewUiState {
  finishRequested?: boolean;
  /**
   * Flight designators found in what the organizer TYPED, normalised ("LY8801").
   * Written by the interpret path as a message arrives, before the reader has a
   * say, so a flight the reader did not file is still known — see `flightsOwed`.
   */
  typedFlights?: string[];
  /** The typed flights the organizer has been asked about. Once is enough. */
  flightsAsked?: string[];
  /**
   * The rental-car follow-up has been put to the organizer (or answered). Once is
   * enough: "no rental car" is believed, and the interview never asks again. See `carOwed`.
   */
  carAsked?: boolean;
  /**
   * Whether this session is on the interpret path (`intake_sessions.interpret_path`). NOT part of the stored
   * `ui_state`: it is read from its own column on every load and never written back (`serializeUiState` leaves
   * it out), so it cannot go stale. The car follow-up exists only on that path - see `carOwed`.
   */
  interpretPath?: boolean;
  skipped?: string[];
  /**
   * Required questions that were asked and not answered, stepped aside so the
   * interview can move on instead of repeating one after every message.
   *
   * Distinct from `skipped`, which is final and applies only to optional
   * questions. A deferred question is still owed: `deferredRequired` brings it
   * back at the boundary, and `confirmIntake` refuses without it either way.
   */
  deferred?: string[];
  /**
   * The multi-select question being ticked right now.
   *
   * A multi-select answer IS the whole set, so every tap has to be written down
   * — Telegram keeps no selection state of its own and the ticks are redrawn
   * from what we stored. But a written answer is also what makes a question
   * answered, so on 2026-09-12 the first tap on `dietary` ended the question:
   * the next one went out while `Done` was still sitting on the organizer's
   * screen, mid-selection.
   *
   * So the selection is recorded and the question stays current until `Done` or
   * `Skip` finalizes it. Every other writer — a typed answer through the
   * interpret path, the agent submitting the whole set — clears it, because
   * either of those IS the finalization.
   */
  multiPending?: string;
  /** A choice's Other button was tapped; the next typed message is its value. */
  otherPending?: string;
  /**
   * The Other text for this question was refused ONCE ("I didn't catch what kind of trip this is"). The second
   * time the person types words for it they are recorded as they are: a person is asked at most once. Cleared the moment
   * the question is answered, and never carried to a successor session.
   */
  otherRefused?: string;
  /**
   * The per-trip switch `backpacker_trips` was ON for this trip when the session started (`startSessionInTx`, through
   * `featureEnabled`: any doubt is off). Absent is off. Resolved ONCE, at the start, so the question list cannot change
   * under a person mid-interview; a resumed session resolves it again. Like `interpretPath` it decides which questions
   * exist, and unlike it is stored with the rest of the ui state.
   */
  backpackerTrips?: boolean;
  /**
   * A document is being READ right now — not queued, being read.
   *
   * `hasPendingInbound` covers the queue, and its own note assumed that was
   * enough: "once the burst is claimed the document path owns the turn
   * synchronously". It does own it, but `advanceRouterOwnedQuestions` scans for
   * sessions merely awaiting the machine, and a document turn's floor is 90
   * seconds while the read takes two to eight minutes. So the router filled the
   * silence with a router-owned question — the trip type — in the middle of
   * reading a document that answers it.
   *
   * That is not only noise: an answer given by hand during the wait makes the
   * document's own proposal for it ALREADY_ANSWERED, and the file loses to the
   * question it was about to answer. Spotted by the organizer, 2026-09-12:
   * "when I upload a file and immediately get asked about the trip type, this
   * could indicate a problem."
   *
   * Timestamped rather than boolean so a process that dies mid-read cannot
   * silence the router forever.
   */
  readingDocumentSince?: string;
  /**
   * "The document recap is what they have just read" (#413).
   *
   * `say()` sets no `lastPrompt`, so after a document burst the only thing on
   * record as on screen is the NEXT question the router put under the recap —
   * `bot_name`, say — and the organizer's reply to the recap was read as the
   * answer to that. This marks the recap: `recap:doc:<interpretation id>`, and
   * `recap:doc:<id>:asked` once the router has asked a clarifying question about
   * it. Alive for the next ONE inbound message (the router clears it the moment
   * it reads that message), or the next tap on an answer; never a state the
   * interview resumes from. Lives here, beside `lastPrompt`, not in a column.
   */
  recapMarker?: string;
  /**
   * What was typed in answers the reader (the model) could not read, oldest first - at most `READER_KEPT_MAX_BURSTS`
   * bursts and `READER_KEPT_MAX_CHARS` characters in all. The next read that runs for the session is given it before
   * the new message, and it is cleared the moment a read succeeds. It is the organizer's own words: never logged, never
   * carried to a resumed session (`carriedUiState`). docs/specs/sprint-10/x-interview-reader-faults.md, AC-7.
   */
  readerKept?: string[];
  /** Reads that have failed in a row for this session; a successful read resets it (AC-8). */
  readerFailures?: number;
  /** `readerStillDown` has been said since the reader last worked: it is said once, then nothing (AC-8). */
  readerStillDownTold?: boolean;
  /**
   * The optional question the interviewer has asked the router to put next.
   *
   * Optional questions are not walked automatically when an interviewer is
   * configured. WHICH one is worth asking, and whether to ask it at all, is
   * conversational judgement: `timezone` should never be put to someone who
   * has already said Japan. The router owns rendering because only it can draw
   * a keyboard; the agent owns pacing because only it is in the conversation.
   *
   * The 2026-09-04 run 3 is what settled this. Walking the list end to end
   * turned the interview into a form — "it completely drifted" — after run 2
   * had shown the opposite failure, never asking an optional question at all.
   */
  pendingAsk?: string;
  /**
   * What the router last sent, as a coarse key ("q:dietary", "recap").
   *
   * The router is prompted to speak by every agent write, and an agent that
   * writes five answers off one document produced five messages. Repeating
   * what it just said is never useful, so it does not.
   */
  lastPrompt?: string;
  /**
   * Whether the organizer has already been offered the "essentials done"
   * choice. It is sent once, at the boundary — after that the interviewer
   * carries the conversation and a repeat would be the router nagging.
   */
  offeredMore?: boolean;
  /**
   * One message the interviewer has written for the organizer, waiting to be
   * sent by the router.
   *
   * Track 4's central move: the agent is the only VOICE, the router the only
   * WRITER. The agent no longer sends anything itself — it writes here and the
   * router delivers, which is what makes "one message per turn" a property of
   * the schema rather than a rule in a prompt. A single slot, not a queue, on
   * purpose: runs 5 and 6 were both floods, and a slot cannot flood.
   */
  pendingSay?: string;
  /**
   * The interviewer's own wording for the question in `pendingAsk`.
   *
   * The router owns the KEYBOARD, not the sentence. Reciting `intake-copy.ts`
   * at people is what made run 3 read as a form — "it completely drifted" —
   * so the agent phrases the question in the organizer's own language and the
   * router attaches the buttons to it. Absent, the router falls back to its
   * own copy, which is robotic but never stuck.
   */
  pendingAskText?: string;
  /**
   * True once the organizer has done anything at all after the document offer.
   *
   * The opening phase ends on any signal — a document, a tap on "I don't have
   * one", or simply typing. Without a marker, an organizer who taps past the
   * offer and says nothing would sit in `opening` forever, since no answer has
   * been recorded to move them on.
   */
  openingDone?: boolean;
  /** A phase entered whose entry action the router has not performed yet. */
  pendingEntry?: InterviewPhase;
  /**
   * Answers a document gave that the gate would have accepted but for the
   * model's confidence, keyed by question — see `ProposalDecisions.suggested`.
   *
   * Nothing here is an answer. When the router reaches the question it asks it
   * WITH this, as "is this right?", and only a tap on Yes writes it, through the
   * same write path as any other answer. Answering or skipping the question any
   * other way drops it.
   */
  suggestions?: Record<string, SuggestedAnswer>;
  /**
   * The name the opening greeted the organizer by -- the account's own name, else the Telegram first name -- kept
   * ONLY on a session that was seeded from a dashboard trip (#438). It is display data, read once more when the
   * roster is known: if it names exactly one traveller, "which of them are you?" is asked as a one-tap confirm
   * (`organizerNameSuggestion`). Never an identity fact: the tap writes the roster's spelling, the name writes nothing.
   */
  organizerName?: string;
  /** The organizer said "no" to the confirm above: `organizer_identity` is asked plainly from here on. */
  organizerNameDeclined?: boolean;
  /**
   * The organizer said "no" to "is that the only stop?" (#438, AC-12), or declined a document's reading of the stops:
   * `phases` is asked as an open question from here on, and the confirm built from the destination and dates (derived,
   * never stored, like the organizer-name confirm) does not come back.
   */
  knownStopDeclined?: boolean;
  /**
   * The organizer's name and the destination in the interview's own language, made ONCE when the session started
   * (#438, AC-14; `native-names.ts`), each next to the English it came from. The stops confirm and the stop it records
   * read it and never ask a model again. Display data only: the destination ANSWER stays the English as entered.
   */
  nativeNames?: NativeNames;
  /**
   * This session started on a paused trip whose earlier answers were NOT handed to it (#513: a link opened from a chat
   * that was not the interview's). When it closes it must not become the session a later link resumes from; only the
   * chat it ran in may resume it. Never carried to a successor.
   */
  notResumable?: boolean;
}

/** A suggested answer, in the shape `submitAnswerForChat` takes. */
export interface SuggestedAnswer {
  optionId: string | null;
  otherText?: string;
  structuredData?: unknown;
  optionIds?: string[];
  /**
   * Where it came from, when not a document: `account_name` is the organizer's own name matched against the roster,
   * which the router words as "you're Dana on the list, right?" rather than "I read this from your document".
   * `known_place`: the destination and dates already on record as one stop (#438, AC-12), worded "you're going to
   * Gatecity, 14 November – 21 November. Is that the only stop?".
   */
  source?: "account_name" | "known_place";
}

function parseSuggestions(raw: unknown): Record<string, SuggestedAnswer> | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const out: Record<string, SuggestedAnswer> = {};
  for (const [questionId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^[A-Za-z0-9_]{1,64}$/.test(questionId) || typeof value !== "object" || value === null) continue;
    const v = value as Record<string, unknown>;
    if (v.optionId !== null && typeof v.optionId !== "string") continue;
    out[questionId] = {
      optionId: v.optionId as string | null,
      ...(typeof v.otherText === "string" ? { otherText: v.otherText } : {}),
      ...(v.structuredData !== undefined ? { structuredData: v.structuredData } : {}),
      ...(Array.isArray(v.optionIds) ? { optionIds: v.optionIds.filter((id): id is string => typeof id === "string") } : {}),
      ...(v.source === "account_name" || v.source === "known_place" ? { source: v.source } : {}),
    };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function withoutSuggestion(ui: InterviewUiState, questionId: string): InterviewUiState {
  // The organizer's-name confirm is derived from `organizerName` on every read, not stored, so a "no" has to be a
  // fact of its own or the offer would come straight back.
  // The same for the stops confirm built from the destination and dates (AC-12).
  const afterName: InterviewUiState = questionId === "organizer_identity" && ui.organizerName ? { ...ui, organizerNameDeclined: true } : ui;
  const declined: InterviewUiState = questionId === "phases" ? { ...afterName, knownStopDeclined: true } : afterName;
  if (!declined.suggestions?.[questionId]) return declined;
  const { [questionId]: _dropped, ...rest } = declined.suggestions;
  const { suggestions: _all, ...others } = declined;
  return Object.keys(rest).length > 0 ? { ...others, suggestions: rest } : others;
}

function parseUiState(raw: unknown, interpretPath?: boolean): InterviewUiState {
  if (typeof raw !== "object" || raw === null) return interpretPath === true ? { interpretPath: true } : {};
  const record = raw as Record<string, unknown>;
  const skipped = Array.isArray(record.skipped)
    ? record.skipped.filter((id): id is string => typeof id === "string")
    : undefined;
  // Both directions are an explicit allowlist, which is the right shape — but
  // it means a field added to the interface and to a writer, and NOT added
  // here, is written and then silently dropped on the next read. That is what
  // happened to `deferred` first time out: the defer call succeeded, the
  // question came straight back, and nothing anywhere said why.
  const deferred = Array.isArray(record.deferred)
    ? record.deferred.filter((id): id is string => typeof id === "string")
    : undefined;
  const designators = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((d): d is string => typeof d === "string" && /^[A-Z0-9]{4,8}$/.test(d)) : [];
  const typedFlights = designators(record.typed_flights);
  const flightsAsked = designators(record.flights_asked);
  return {
    ...(record.finish_requested === true ? { finishRequested: true } : {}),
    ...(typedFlights.length > 0 ? { typedFlights } : {}),
    ...(flightsAsked.length > 0 ? { flightsAsked } : {}),
    ...(record.car_asked === true ? { carAsked: true } : {}),
    ...(interpretPath === true ? { interpretPath: true } : {}),
    ...(skipped && skipped.length > 0 ? { skipped } : {}),
    ...(deferred && deferred.length > 0 ? { deferred } : {}),
    ...(typeof record.pending_ask === "string" ? { pendingAsk: record.pending_ask } : {}),
    ...(record.offered_more === true ? { offeredMore: true } : {}),
    ...(typeof record.last_prompt === "string" ? { lastPrompt: record.last_prompt } : {}),
    ...(typeof record.pending_say === "string" ? { pendingSay: record.pending_say } : {}),
    ...(typeof record.pending_ask_text === "string" ? { pendingAskText: record.pending_ask_text } : {}),
    ...(record.opening_done === true ? { openingDone: true } : {}),
    ...(isInterviewPhase(record.pending_entry) ? { pendingEntry: record.pending_entry } : {}),
    ...(typeof record.multi_pending === "string" ? { multiPending: record.multi_pending } : {}),
    ...(typeof record.other_pending === "string" ? { otherPending: record.other_pending } : {}),
    ...(typeof record.other_refused === "string" ? { otherRefused: record.other_refused } : {}),
    // The literal true only: anything else is off.
    ...(record.backpacker_trips === true ? { backpackerTrips: true } : {}),
    ...((suggestions) => (suggestions ? { suggestions } : {}))(parseSuggestions(record.suggestions)),
    ...(typeof record.reading_document_since === "string" ? { readingDocumentSince: record.reading_document_since } : {}),
    ...(typeof record.recap_marker === "string" && DOCUMENT_RECAP_MARKER.test(record.recap_marker) ? { recapMarker: record.recap_marker } : {}),
    ...((kept) => (kept.length > 0 ? { readerKept: kept } : {}))(
      Array.isArray(record.reader_kept) ? record.reader_kept.filter((t): t is string => typeof t === "string" && t.length > 0) : [],
    ),
    ...(typeof record.reader_failures === "number" && Number.isInteger(record.reader_failures) && record.reader_failures > 0
      ? { readerFailures: record.reader_failures } : {}),
    ...(record.reader_still_down_told === true ? { readerStillDownTold: true } : {}),
    ...(typeof record.organizer_name === "string" && record.organizer_name.length > 0 ? { organizerName: record.organizer_name } : {}),
    ...(record.organizer_name_declined === true ? { organizerNameDeclined: true } : {}),
    ...(record.known_stop_declined === true ? { knownStopDeclined: true } : {}),
    ...((native) => (native ? { nativeNames: native } : {}))(parseNativeNames(record.native_names)),
    ...(record.not_resumable === true ? { notResumable: true } : {}),
  };
}

function serializeUiState(ui: InterviewUiState): string {
  return JSON.stringify({
    ...(ui.finishRequested ? { finish_requested: true } : {}),
    ...(ui.typedFlights && ui.typedFlights.length > 0 ? { typed_flights: ui.typedFlights } : {}),
    ...(ui.flightsAsked && ui.flightsAsked.length > 0 ? { flights_asked: ui.flightsAsked } : {}),
    ...(ui.carAsked ? { car_asked: true } : {}),
    ...(ui.skipped && ui.skipped.length > 0 ? { skipped: ui.skipped } : {}),
    ...(ui.deferred && ui.deferred.length > 0 ? { deferred: ui.deferred } : {}),
    ...(ui.pendingAsk ? { pending_ask: ui.pendingAsk } : {}),
    ...(ui.offeredMore ? { offered_more: true } : {}),
    ...(ui.lastPrompt ? { last_prompt: ui.lastPrompt } : {}),
    ...(ui.pendingSay ? { pending_say: ui.pendingSay } : {}),
    ...(ui.pendingAskText ? { pending_ask_text: ui.pendingAskText } : {}),
    ...(ui.openingDone ? { opening_done: true } : {}),
    ...(ui.pendingEntry ? { pending_entry: ui.pendingEntry } : {}),
    ...(ui.multiPending ? { multi_pending: ui.multiPending } : {}),
    ...(ui.otherPending ? { other_pending: ui.otherPending } : {}),
    ...(ui.otherRefused ? { other_refused: ui.otherRefused } : {}),
    ...(ui.backpackerTrips === true ? { backpacker_trips: true } : {}),
    ...(ui.suggestions && Object.keys(ui.suggestions).length > 0 ? { suggestions: ui.suggestions } : {}),
    ...(ui.readingDocumentSince ? { reading_document_since: ui.readingDocumentSince } : {}),
    ...(ui.recapMarker ? { recap_marker: ui.recapMarker } : {}),
    ...(ui.readerKept && ui.readerKept.length > 0 ? { reader_kept: ui.readerKept } : {}),
    ...(ui.readerFailures ? { reader_failures: ui.readerFailures } : {}),
    ...(ui.readerStillDownTold ? { reader_still_down_told: true } : {}),
    ...(ui.organizerName ? { organizer_name: ui.organizerName } : {}),
    ...(ui.organizerNameDeclined ? { organizer_name_declined: true } : {}),
    ...(ui.knownStopDeclined ? { known_stop_declined: true } : {}),
    ...(ui.nativeNames ? { native_names: ui.nativeNames } : {}),
    ...(ui.notResumable ? { not_resumable: true } : {}),
  });
}

/**
 * What a resumed interview (#513) takes from the closed session's `ui_state`: the organizer's own decisions, and
 * nothing that was only on screen. The rule is "nothing already answered is asked again", so a fact belongs here when
 * dropping it would put a question the organizer had settled back in front of them.
 *
 * CARRIED -- each is the organizer's word, or a record that a question was put to them:
 *   organizerName          the name the opening greeted them by; read again when the roster is known
 *   organizerNameDeclined  they said "no" to "which of them are you?": asked plainly from here on, not re-offered
 *   knownStopDeclined      they said "no" to "is that the only stop?": `phases` stays an open question
 *   nativeNames            the name and destination in the interview's language, made once (display data, keyed by source)
 *   skipped                optional questions they declined (final)
 *   finishRequested        "that's everything": the summary, not the optional walk, is where they stopped
 *   offeredMore            "essentials done: more, or the summary?" was already put to them
 *   flightsAsked           typed flights already asked about ("once is enough")
 *   typedFlights           the flights they typed, which `flightsAsked` is a record about
 *   carAsked               the rental-car follow-up was put to them ("once is enough"; "no car" is believed)
 *   multiPending           a multi-select they were still ticking: its stored selection is NOT an answer until Done
 *
 * NOT CARRIED -- on screen, in flight, or derived per read; each would assert something that is no longer true:
 *   lastPrompt, pendingEntry, pendingAsk, pendingAskText, pendingSay   what was on screen / owed at the moment of
 *     closing; carrying `lastPrompt` would make the router believe the question is still on their screen and say nothing
 *   suggestions            built from documents and the roster per read; a stale confirm would be asked against old data
 *   recapMarker            "the recap is what they just read": alive for one message, never a state to resume from
 *   otherPending           an Other button tapped before the pause; its next message is long gone
 *   otherRefused           the same: the once-only refusal belongs to that Other button
 *   backpackerTrips        resolved again when the successor starts, never copied: a switch turned off since must be off
 *   readingDocumentSince   a read that was running when the session closed is not running now
 *   readerKept, readerFailures, readerStillDownTold   a reader fault belongs to the session it happened in: the
 *     organizer's words stay in the session they were typed in, and a resumed one starts with a reader that has not failed
 *   deferred               required questions stepped aside to stop repeating; after a pause they are simply asked
 *   openingDone            set by the caller: the opening is over by definition
 */
function carriedUiState(ui: InterviewUiState): InterviewUiState {
  return {
    ...(ui.organizerName ? { organizerName: ui.organizerName } : {}),
    ...(ui.organizerNameDeclined ? { organizerNameDeclined: true } : {}),
    ...(ui.knownStopDeclined ? { knownStopDeclined: true } : {}),
    ...(ui.nativeNames ? { nativeNames: ui.nativeNames } : {}),
    ...(ui.skipped && ui.skipped.length > 0 ? { skipped: ui.skipped } : {}),
    ...(ui.finishRequested ? { finishRequested: true } : {}),
    ...(ui.offeredMore ? { offeredMore: true } : {}),
    ...(ui.flightsAsked && ui.flightsAsked.length > 0 ? { flightsAsked: ui.flightsAsked } : {}),
    ...(ui.typedFlights && ui.typedFlights.length > 0 ? { typedFlights: ui.typedFlights } : {}),
    ...(ui.carAsked ? { carAsked: true } : {}),
    ...(ui.multiPending ? { multiPending: ui.multiPending } : {}),
  };
}

function isSkipped(ui: InterviewUiState, questionId: string): boolean {
  return (ui.skipped ?? []).includes(questionId);
}

/**
 * The question the router should ask next: required ones in order, then the
 * optional ones the organizer has neither answered nor skipped.
 *
 * Optional questions used to be invisible here — `nextQuestion` walked only
 * required ones — which left them to the agent, and the agent can only ask
 * them with `clarify`. Under relay routing `clarify` cannot draw a keyboard,
 * so every optional question degraded to a numbered list the organizer had to
 * type a number into, with Hermes's own "(Recommended)" label stuck on the
 * first choice. Walking them here is what gives them real buttons.
 */
/**
 * The next required question worth putting now.
 *
 * `deferred` holds required questions the organizer was asked and did not
 * answer. They step aside rather than being repeated: repeating one on every
 * message is nagging, and the first live run of the re-ask produced exactly
 * that — "עוד צריך את זה: מתי הטיול מתחיל?" after every message that was about
 * something else.
 *
 * Stepping aside is not dropping. When nothing un-deferred is left,
 * `deferredRequired` below brings them all back at the boundary, before the
 * summary, where "I still need these to finish" is information rather than
 * pestering. `confirmIntake` refuses without them regardless, so the interview
 * cannot end having quietly lost one.
 */
function nextUnansweredQuestion(
  answers: AnswerStore,
  questions: readonly IntakeQuestion[],
  ui: InterviewUiState = {},
): IntakeQuestion | null {
  const deferred = new Set(ui.deferred ?? []);
  const unanswered = questions.filter(
    (q) => (q.required || askedEarly(q, answers, ui)) && (!isAnswered(q, answers) || ui.multiPending === q.id),
  );
  return unanswered.find((q) => !deferred.has(q.id)) ?? null;
}

/**
 * An optional question that is asked in the essentials walk (`IntakeQuestion.askAfter`): its predecessor is answered,
 * it is offered to this session, and the person has not passed it over. Never required, so it never blocks the summary.
 */
function askedEarly(question: IntakeQuestion, answers: AnswerStore, ui: InterviewUiState): boolean {
  if (question.required || !question.askAfter) return false;
  const before = INTAKE_QUESTIONS.find((q) => q.id === question.askAfter);
  return Boolean(before && isAnswered(before, answers))
    && questionOffered(question, answers, ui)
    && !isSkipped(ui, question.id)
    && ui.finishRequested !== true;
}

/**
 * Required questions still unanswered, whether deferred or not — what the
 * interview cannot finish without. Empty means the summary is reachable.
 */
export function deferredRequired(
  answers: AnswerStore,
  questions: readonly IntakeQuestion[] = INTAKE_QUESTIONS,
): IntakeQuestion[] {
  return questions.filter((q) => q.required && !isAnswered(q, answers));
}

/**
 * Steps a required question aside for now. Never touches `answers`, so the
 * question is still outstanding everywhere that matters — only the ORDER of
 * asking changes.
 */
export async function deferQuestionForChat(
  db: pg.Pool,
  chatId: string,
  questionId: string,
): Promise<void> {
  const question = INTAKE_QUESTIONS.find((q) => q.id === questionId);
  if (!question?.required) return;
  await updateUiStateForChat(db, chatId, (ui) => ({
    ...ui,
    deferred: [...new Set([...(ui.deferred ?? []), questionId])],
  }));
}

/**
 * Brings every deferred question back. Called at the boundary, when there is
 * nothing else left to ask and the interview would otherwise try to finish.
 */
export async function undeferAllForChat(db: pg.Pool, chatId: string): Promise<void> {
  await updateUiStateForChat(db, chatId, (ui) => ({ ...ui, deferred: [] }));
}

// ── Asking a required question again: what is still missing ─────────────────
//
// Live, in Hebrew, 2026-10-10: the organizer answered the stops question with
// "we sleep in X and day-trip to the villages, no plan yet", the reader said
// `unclear`, and the router sent the IDENTICAL question back, twice more. They
// had followed the conversation and were told nothing about what was wrong.
//
// A re-ask leads with one of these lines, above the same question and its
// buttons: it acknowledges the reply and names the piece still missing. The
// table is CLOSED and the line is chosen by code — keyed by question id, with a
// sub-gap where a question has more than one way to be incomplete (the router's
// `reaskGap` picks it). The reader's own `why` is never shown: the model never
// addresses the organizer (interpret.ts header), so it may only select a key.
//
// Two phrasings per gap, alternated by attempt, so a second miss reads
// differently from the first and no two consecutive messages are the same.
// Hebrew addresses the organizer in the plural, like the rest of the copy.
// Accommodation is never named as missing: the stops question asks for it only
// "if already booked", and demanding it would contradict the question.
//
// Every required question has its own entry (pinned by
// interview-reask-gap.test.ts); `choice` covers a required choice question with
// none, and `*` is the last resort that the test keeps from ever being reached
// by a required question.

/** The re-ask lines: gap key → language → [first phrasing, second phrasing]. */
export const REASK_GAP_PHRASES: Readonly<Record<string, Readonly<Record<Language, readonly [string, string]>>>> = {
  "phases.dates": {
    en: [
      "Thanks, that helps. What I'm still missing is the dates — roughly from when to when you'll be in each place. An estimate is fine.",
      "Just the dates and this part is done — even rough ones, like \"the first week of August\", are enough.",
    ],
    he: [
      "תודה, זה עוזר. מה שעוד חסר לי זה התאריכים — בערך מתי עד מתי תהיו בכל מקום. מספיק תאריך משוער.",
      "רק התאריכים והחלק הזה מוכן — גם משהו משוער, כמו \"השבוע הראשון של אוגוסט\", מספיק.",
    ],
  },
  "phases.places": {
    en: [
      "Thanks, that helps. What I'm still missing is where you'll be staying along the way — the town or area you'll be based in for each part of the trip, in order.",
      "To lay the trip out I need the places you'll sleep — just the town or area for each part, in order. Day trips can wait.",
    ],
    he: [
      "תודה, זה עוזר. מה שעוד חסר לי זה איפה תהיו לאורך הדרך — העיר או האזור שבו תהיו בכל חלק של הטיול, לפי הסדר.",
      "כדי לסדר את מסלול הטיול אני צריך את המקומות שבהם תלונו — רק העיר או האזור לכל חלק, לפי הסדר. טיולי יום אפשר להשאיר לאחר כך.",
    ],
  },
  phases: {
    en: [
      "Thanks, that helps. To set up the stops I still need two things: the places, in order, and roughly when you'll be in each one.",
      "Nearly there with the stops — a place and rough dates for each part of the trip is all I need. You can add the hotel name later if you have not booked it yet.",
    ],
    he: [
      "תודה, זה עוזר. כדי לסדר את התחנות חסרים לי עוד שני דברים: המקומות לפי הסדר, ובערך מתי תהיו בכל אחד מהם.",
      "כמעט סיימנו עם התחנות — מקום ותאריכים משוערים לכל חלק של הטיול זה כל מה שצריך. את שם המלון אפשר להוסיף אחר כך, אם עוד לא הזמנתם.",
    ],
  },
  destination: {
    en: [
      "Thanks. What I still need is where the trip is — a country, a region or a city is enough.",
      "Just the destination for now — the country or the main city you're heading to.",
    ],
    he: [
      "תודה. מה שעוד חסר לי זה לאן הטיול — מספיק מדינה, אזור או עיר.",
      "רק היעד בינתיים — המדינה או העיר העיקרית שאליה אתם נוסעים.",
    ],
  },
  departure_date: {
    en: [
      "Thanks. What I still need is the day the trip starts — a day and a month is enough.",
      "Just the start date — for example \"12 August\".",
    ],
    he: [
      "תודה. מה שעוד חסר לי זה היום שבו הטיול מתחיל — מספיק יום וחודש.",
      "רק תאריך היציאה — למשל \"12 באוגוסט\".",
    ],
  },
  return_date: {
    en: [
      "Thanks. What I still need is the day you head home — a day and a month is enough.",
      "Just the return date — for example \"26 August\".",
    ],
    he: [
      "תודה. מה שעוד חסר לי זה היום שבו אתם חוזרים הביתה — מספיק יום וחודש.",
      "רק תאריך החזרה — למשל \"26 באוגוסט\".",
    ],
  },
  travelers: {
    en: [
      "Thanks. What I still need is who's coming — a name for each person (ages help too).",
      "Just the names of everyone travelling, and I'll take it from there.",
    ],
    he: [
      "תודה. מה שעוד חסר לי זה מי נוסע — שם לכל אחד (גם גילים עוזרים).",
      "רק השמות של כל מי שנוסע, ומשם אני ממשיך.",
    ],
  },
  organizer_identity: {
    en: [
      "Thanks. What I still need is which of the travellers is talking to me.",
      "Just tell me which name on the list is yours.",
    ],
    he: [
      "תודה. מה שעוד חסר לי זה מי מבין הנוסעים מדבר איתי.",
      "רק תגידו איזה שם ברשימה הוא שלכם.",
    ],
  },
  bot_name: {
    en: [
      "Thanks. What I still need is a name for the trip assistant — the name the travellers would actually type.",
      "Just a name for the assistant — anything short the travellers will use.",
    ],
    he: [
      "תודה. מה שעוד חסר לי זה שם לעוזר של הטיול — השם שהנוסעים באמת יקלידו.",
      "רק שם לעוזר — משהו קצר שהנוסעים ישתמשו בו.",
    ],
  },
  choice: {
    en: [
      "Thanks. I still need you to pick one of the options below — tap it, or say it in your own words.",
      "Just one of the options below and we'll move on — tapping it is quickest.",
    ],
    he: [
      "תודה. עוד חסר לי שתבחרו אחת מהאפשרויות למטה — אפשר להקיש עליה או לכתוב במילים שלכם.",
      "רק אחת מהאפשרויות למטה ונמשיך — הכי מהיר להקיש עליה.",
    ],
  },
  "*": {
    en: [
      "Thanks. This one is still open, and I need it before we can finish:",
      "One more go at this one — a short answer is fine:",
    ],
    he: [
      "תודה. השאלה הזאת עוד פתוחה, ואני צריך אותה לפני שנסיים:",
      "עוד ניסיון בשאלה הזאת — מספיקה תשובה קצרה:",
    ],
  },
};

/**
 * The line that leads a re-ask: `gap` is a key of `REASK_GAP_PHRASES`
 * ("phases.dates", "destination"), `attempt` counts from 1 and alternates the
 * two phrasings. An unknown sub-gap falls back to its question's own entry, a
 * choice question with no entry to `choice`, anything else to `*`.
 */
export function reaskLead(gap: string, attempt: number, language: Language): string {
  const questionId = gap.split(".")[0]!;
  const entry = REASK_GAP_PHRASES[gap]
    ?? REASK_GAP_PHRASES[questionId]
    ?? (INTAKE_QUESTIONS.find((q) => q.id === questionId)?.type === "choice" ? REASK_GAP_PHRASES.choice : undefined)
    ?? REASK_GAP_PHRASES["*"]!;
  const phrasings = entry[language] ?? entry[DEFAULT_LANGUAGE];
  return phrasings[(Math.max(1, Math.floor(attempt)) - 1) % phrasings.length]!;
}

/** The optional question the interviewer nominated, if it is still askable. */
function pendingAskQuestion(
  answers: AnswerStore,
  questions: readonly IntakeQuestion[],
  ui: InterviewUiState,
): IntakeQuestion | null {
  if (!ui.pendingAsk || ui.finishRequested) return null;
  const question = questions.find((q) => q.id === ui.pendingAsk);
  if (!question || isSkipped(ui, question.id)) return null;
  // A nomination cannot revive a question that does not apply: the agent reads
  // `optionalRemaining`, which already excludes it, but nothing stopped it
  // naming one anyway.
  if (question.applies && !question.applies(answers, ui)) return null;
  if (!questionOffered(question, answers, ui)) return null;
  return question;
}

function unansweredOptionalQuestions(
  answers: AnswerStore,
  questions: readonly IntakeQuestion[],
  ui: InterviewUiState = {},
): IntakeQuestion[] {
  // `!RETIRED` is load-bearing and was missing. The set was consulted by the
  // recap, by corrections and by the proposal gate — but not here, so retiring
  // an OPTIONAL question left the router still asking it. It only ever worked
  // because the two existing entries had been deleted from the list outright.
  return questions.filter(
    (q) =>
      !q.required &&
      !RETIRED_QUESTION_IDS.has(q.id) &&
      (!isAnswered(q, answers) || ui.multiPending === q.id) &&
      !isSkipped(ui, q.id) &&
      (q.applies?.(answers, ui) ?? true) &&
      questionOffered(q, answers, ui),
  );
}

// ── The floor ─────────────────────────────────────────────────────────────────

/**
 * Whose turn it is to speak. See `0038_interview_floor.sql` for why this is a
 * property of the SESSION rather than of a turn or a question.
 */
export type AwaitingParty = "person" | "machine";

/**
 * The organizer has spoken; the machine owes the next message.
 *
 * Called on every inbound message and tap. Restarting `awaiting_since` here is
 * the point: the deadline measures how long WE have taken, never how long a
 * person has been reading.
 *
 * `floorSeconds`, when passed, overrides the general `AGENT_FLOOR_SECONDS`
 * watchdog deadline for this session until the next call clears it (omitting
 * it resets to the default, not to whatever was there before) — see
 * `DOCUMENT_FLOOR_SECONDS`. A floor-reclaim call (the agent producing a
 * second, later word) omits it on purpose: by the time the agent has written
 * something once, the silent-stall risk the wider window exists for has
 * already passed.
 */
export async function markAwaitingMachine(
  db: pg.Pool,
  chatId: string,
  floorSeconds?: number,
): Promise<void> {
  await db.query(
    `UPDATE control_plane.intake_sessions
        SET awaiting = 'machine', awaiting_since = now(), awaiting_floor_seconds = $2
      WHERE telegram_chat_id = $1 AND state <> 'confirmed' AND expired_at IS NULL`,
    [chatId, floorSeconds ?? null],
  );
}

/**
 * We have spoken; it is the organizer's turn.
 *
 * Called after ANY message goes out, whoever wrote it. Claimed atomically: the
 * update only succeeds while the floor is still ours, so two would-be speakers
 * racing to answer one organizer message produce exactly one reply. That is
 * the whole mechanism — run 7 got most questions twice because nothing
 * arbitrated between the router and the interviewer.
 */
export async function claimFloor(
  db: pg.Pool,
  chatId: string,
  /**
   * Refuse while this question has been answered or skipped in the meantime.
   *
   * The caller that hands the floor back to the organizer does so because a question "is already on their screen" -
   * a fact it read from a view, some queries ago. An organizer who taps within those queries has answered it, and a
   * floor handed to them for a question they have just answered is a floor nobody will ever take back: that is the
   * nightly stall of 2026-11-24. The check is in the same statement as the claim, so no answer can land between them.
   */
  options: { unlessAnswered?: string } = {},
): Promise<boolean> {
  const guard = options.unlessAnswered !== undefined;
  const result = await db.query(
    `UPDATE control_plane.intake_sessions
        SET awaiting = 'person', awaiting_since = now()
      WHERE telegram_chat_id = $1 AND state <> 'confirmed' AND awaiting = 'machine' AND expired_at IS NULL
        ${guard ? "AND NOT (answers ? $2) AND NOT COALESCE(ui_state->'skipped' ? $2, false)" : ""}`,
    guard ? [chatId, options.unlessAnswered] : [chatId],
  );
  return (result.rowCount ?? 0) > 0;
}

/**
 * Interpret-path interviews whose organizer has ANSWERED the question on their screen, and then heard nothing for
 * `graceSeconds`: the floor is theirs, the last thing sent was `q:<id>`, and `<id>` is on record.
 *
 * A candidate list, not a verdict. The caller reads each session's view and leaves alone every state in which the
 * floor is legitimately the organizer's although the last question has an answer (a multi-select still being
 * ticked, a suggestion or a change waiting on a yes, an Other awaiting its text, the recap).
 *
 * Why this exists: the stall watchdog (`claimStalledAgentTurns`) needs an open agent turn, which the interpret path
 * never has, and the tick scan lists only `awaiting = 'machine'`. A floor handed to the organizer in error therefore
 * has no one left watching it.
 */
export async function listAnsweredButSilentChats(
  db: pg.Pool,
  graceSeconds: number,
  limit = 25,
): Promise<string[]> {
  const rows = await db.query<{ telegram_chat_id: string }>(
    `SELECT telegram_chat_id
       FROM control_plane.intake_sessions
      WHERE awaiting = 'person'
        AND state = 'interviewing'
        AND interpret_path = true
        AND telegram_chat_id IS NOT NULL
        AND expired_at IS NULL
        AND awaiting_since < now() - make_interval(secs => $1)
        AND ui_state->>'last_prompt' ~ '^q:[a-z_0-9]+$'
        AND answers ? substr(ui_state->>'last_prompt', 3)
      ORDER BY awaiting_since
      LIMIT $2`,
    [graceSeconds, limit],
  );
  return rows.rows.map((r) => r.telegram_chat_id);
}

// ── Phases ────────────────────────────────────────────────────────────────────

/**
 * Where the interview IS, as somewhere it arrived rather than something
 * recomputed from the answers on every read.
 *
 * See `0037_interview_phase.sql` for why. Briefly: a derived state has no
 * notion of ENTERING anything, so the recap re-fired over every later question
 * (run 2), and it can become unreachable, so run 6 answered every required
 * question and still had no path to confirmation.
 */
export const INTERVIEW_PHASES = ["opening", "essentials", "optional", "recap", "confirmed"] as const;
export type InterviewPhase = (typeof INTERVIEW_PHASES)[number];

export function isInterviewPhase(value: unknown): value is InterviewPhase {
  return typeof value === "string" && (INTERVIEW_PHASES as readonly string[]).includes(value);
}

/**
 * The phase this session should be in, given where it is now and what has been
 * recorded since.
 *
 * Only ever moves forward through the questions, with one deliberate exception:
 * `recap -> optional`, which is "Keep planning". Everything else is a one-way
 * door, so an answer arriving late cannot drag a confirmed interview backwards.
 *
 * Returns the SAME phase when nothing should move — callers compare and only
 * run entry actions on an actual change, which is what makes "shown exactly
 * once" a property of the transition rather than a flag someone remembered to
 * set.
 */
export function nextPhase(
  current: InterviewPhase,
  answers: AnswerStore,
  questions: readonly IntakeQuestion[],
  ui: InterviewUiState = {},
): InterviewPhase {
  if (current === "confirmed") return "confirmed";

  const requiredDone = questions.filter((q) => q.required).every((q) => isAnswered(q, answers));

  if (current === "opening") {
    // The opening exists to offer the document before anyone types a trip they
    // already have written down (run 5). It ends the moment the organizer does
    // anything at all — including sending that document.
    return Object.keys(answers).length > 0 || ui.openingDone ? (requiredDone ? "optional" : "essentials") : "opening";
  }

  if (current === "essentials") return requiredDone ? "optional" : "essentials";

  // TYPED FLIGHTS NOT YET ASKED ABOUT hold the interview open. Finishing, or
  // running out of optional questions, would otherwise reach a summary that
  // lacks a flight the organizer wrote — and a confirmed intake is immutable.
  // Asking is what releases it (`flightsAsked`), so this cannot hold forever.
  const flightsPending = flightsOwed(answers, ui).length > 0;
  // THE RENTAL CAR, once (`carOwed`). Held on the way TO the summary only: a
  // summary already on screen is never reopened for it, or every interview
  // sitting at its summary when this shipped would have been pulled back.
  const carPending = carOwed(answers, ui);

  if (current === "optional") {
    if (flightsPending || carPending) return "optional";
    if (ui.finishRequested) return "recap";
    // Running out is the other way in. Confirmation is gated on the REQUIRED
    // set alone, so arriving here early skips nothing that matters.
    return unansweredOptionalQuestions(answers, questions, ui).length === 0 ? "recap" : "optional";
  }

  // recap: the organizer either confirms (handled by confirmIntake, which sets
  // the phase directly) or reopens the questions with Keep planning. A flight
  // typed while the summary is up reopens them too, until it has been asked about.
  return ui.finishRequested && !flightsPending ? "recap" : "optional";
}

/**
 * `state` is the old three-value vocabulary, now derived FROM the phase.
 *
 * Kept because every existing reader, API response and confirmation guard
 * speaks it. The phase is the source of truth; this is the projection, so the
 * two can never disagree the way `state` and `ui_state` used to.
 */
export function stateForPhase(phase: InterviewPhase): SessionState {
  if (phase === "confirmed") return "confirmed";
  if (phase === "recap") return "awaiting_confirmation";
  return "interviewing";
}

/**
 * Two conditions, not one. Answering the last required question no longer ends
 * the interview: the organizer either has to run out of optional questions or
 * say they are finished.
 *
 * Confirmation is still gated on the REQUIRED set alone (`confirmIntake`), so
 * finishing early skips nothing that matters — this only decides whether the
 * router asks another question or shows the recap.
 */
function deriveSessionState(
  answers: AnswerStore,
  questions: readonly IntakeQuestion[],
  ui: InterviewUiState = {},
  phase?: InterviewPhase,
): SessionState {
  const allRequired = questions.filter((q) => q.required);
  const allAnswered = allRequired.every((q) => isAnswered(q, answers));
  if (!allAnswered) return "interviewing";
  // Same hold as `nextPhase`: the stored `state` must not run ahead of the phase.
  if (flightsOwed(answers, ui).length > 0) return "interviewing";
  // The car holds the way to the summary, not a summary already up (`nextPhase`).
  if (phase !== "recap" && carOwed(answers, ui)) return "interviewing";
  if (ui.finishRequested) return "awaiting_confirmation";
  return unansweredOptionalQuestions(answers, questions, ui).length === 0
    ? "awaiting_confirmation"
    : "interviewing";
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * What a seeded session starts from, for the opening to say (#438): the card's destination and dates that were
 * actually seeded (never a value the interview refused), and the name to greet the organizer by. `null` is
 * "not seeded", and the opening then leaves that part out.
 */
export interface SeededOpening {
  destination: string | null;
  /** `YYYY-MM-DD`; the opening renders it in words. */
  departureDate: string | null;
  returnDate: string | null;
  organizerName: string | null;
}

export type StartSessionResult =
  | {
      ok: true;
      sessionId: string;
      sessionToken: string;
      view: SessionView;
      /** Set only when the trip's card seeded the destination or the dates; absent for every other trip. */
      seeded?: SeededOpening;
      /**
       * Set when this session picks up a PAUSED one (#513): it holds the earlier session's answers, and its opening
       * is "welcome back" rather than the introduction. Never set together with `seeded`.
       */
      resumed?: { fromSessionId: string };
    }
  | { ok: false; reason: "INVALID_TOKEN" | "EXPIRED" | "ALREADY_CONSUMED" | "REVOKED" | "TRIP_NOT_DRAFT" }
  /**
   * The link is valid, but the Telegram account that opened it is not the one the organizer is bound to (#519). NOTHING
   * was consumed, created or linked: the transaction was rolled back, so the link is still the organizer's. The caller
   * (chat-router.ts `startFromDeepLink`) decides what to say, and to whom; the ids are for it and never for a message.
   * `started`: an interview already exists for the trip, so there is nothing for the organizer to approve.
   */
  | { ok: false; reason: "OTHER_TELEGRAM_ACCOUNT"; enrollmentId: string; tripId: string; userId: string; started: boolean }
  /** The approved replacement could not be applied: an interview has been started since, or the pair was Unlinked (AC-10). */
  | { ok: false; reason: "REPLACEMENT_NOT_APPLICABLE" };

export type GetSessionResult =
  | { ok: true; view: SessionView }
  | { ok: false; reason: "NOT_FOUND" | "ALREADY_ANSWERED" | "ROUTER_OWNED" };

export type SubmitAnswerResult =
  | { ok: true; view: SessionView }
  | {
      ok: false;
      reason: "NOT_FOUND" | "SESSION_CONFIRMED" | "UNKNOWN_QUESTION" | "UNKNOWN_OPTION" | "OTHER_TEXT_REQUIRED" | "OTHER_NOT_ALLOWED" | "TEXT_TOO_LONG" | "TEXT_REQUIRED" | "CHOICE_REQUIRED" | "DATA_REQUIRED" | "DATA_WRONG_SHAPE" | "OPTIONS_REQUIRED" | "INCOMPLETE_ANSWER"
        /** The answer changed since the caller read it — see `AnswerPrecondition`. */
        | "STALE_ANSWER";
      detail?: string;
    };

/**
 * The answer a write was computed FROM.
 *
 * A document read takes minutes, and what it writes is a merge of what it read
 * into the answer held when it started. Without this, a write that lands after
 * the organizer corrected that answer by hand — or after another document
 * landed first — replaces their work with a minutes-old view of it, silently,
 * under a lock that only guarantees the overwrite is tidy. With it, the write
 * is refused as STALE_ANSWER and the caller merges again against what is there
 * now.
 *
 * `held` is the stored answer exactly as read (the whole `{kind, …}` record), or
 * undefined when the question was unanswered.
 */
export interface AnswerPrecondition {
  held: unknown;
}

export type ConfirmIntakeResult =
  | {
      ok: true;
      sessionId: string;
      intakeVersionId: string;
      digest: string;
      versionNumber: number;
      /**
       * Set only on the repeat of a confirmation that already happened (a second tap, a redelivered callback). The
       * result is the same success, and a caller that SAYS something on confirming (the router's "that's everything"
       * message, the provisioning request) must not say or do it again - on 2026-11-12 it did, and the organizer got
       * the confirmation twice (#543).
       */
      alreadyConfirmed?: true;
    }
  | { ok: false; reason: "NOT_FOUND" | "NOT_ALL_REQUIRED_ANSWERED" | "UNSAFE_ANSWER_CONTENT" | "PENDING_CHANGE"; unsafePath?: string };

// A private Telegram chat id is always a positive integer in string form —
// reject anything else rather than storing whatever an LLM tool-call
// argument happened to contain (see migration 0022's header on why this
// value is a best-effort hint, never treated as verified identity).
const TELEGRAM_CHAT_ID_HINT_PATTERN = /^\d{1,20}$/;

// The router-verified binding (0028) accepts the same positive-integer shape,
// and that restriction is load-bearing rather than incidental: a Telegram
// GROUP chat id is negative (supergroups are -100…), so this pattern also
// enforces that only a private 1:1 DM can start an interview. An interview
// carries the organizer's own answers and its enrollment is scoped to one
// owner; conducting it in a group would put that behind whoever else is in
// the room. Group chats bind to a trip's COMPANION instead (0019), after the
// signed organizer action Sprint 5 requires.
// The predicate itself lives in identity.ts, beside digestTelegramId — three
// modules were carrying their own copy of it.


/**
 * Exchanges a valid enrollment token for a session, atomically:
 *   1. Verifies and consumes the enrollment (FOR UPDATE lock)
 *   2. Transitions the trip from 'draft' → 'intake_in_progress'
 *   3. Creates the intake_sessions row with a fresh session token
 *   4. Records telegramChatIdHint (if present and well-formed) as the
 *      trip's best-effort notification delivery hint — see migration 0022.
 *   5. Records verifiedTelegramChatId (if present and well-formed) on the
 *      session itself, binding this chat to this interview — see 0028.
 *
 * The two chat-id parameters are NOT interchangeable, and the difference is
 * the whole point of both migrations:
 *
 *   telegramChatIdHint      relayed by the interviewer LLM as a tool-call
 *                           argument. Unverified. Delivery hint only; must
 *                           never become an identity or routing fact.
 *   verifiedTelegramChatId  read by the Trip Bot router off the Telegram
 *                           update it received on its own authenticated
 *                           connection. No message content or agent can
 *                           influence it, so routing may rely on it.
 *
 * Returns the session ID and raw session token. The raw token is not stored —
 * only its SHA-256 digest is. Subsequent session API calls must present this
 * token to be authenticated.
 */
export async function startSession(
  db: pg.Pool,
  rawEnrollmentToken: string,
  log: (line: string) => void = () => {},
  telegramChatIdHint?: string,
  verifiedTelegramChatId?: string,
  languageHint?: string,
  /** First name and @username of the Telegram account, from the update's verified `from` (display data only). */
  telegramName?: TelegramName | null,
): Promise<StartSessionResult> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");

    const enrollment = await consumeEnrollmentInTx(client, rawEnrollmentToken);
    if (!enrollment) {
      await client.query("ROLLBACK");
      return { ok: false, reason: "INVALID_TOKEN" };
    }

    const started = await startSessionInTx(client, enrollment, {
      telegramChatIdHint, verifiedTelegramChatId, languageHint, telegramName,
    });
    // A refusal rolls the consumption back with it: the link is NOT spent by a start that did not happen, which is
    // what leaves a link opened by the wrong Telegram account (#519) usable by the right one.
    if (!started.result.ok) {
      await client.query("ROLLBACK");
      return started.result;
    }
    await client.query("COMMIT");
    for (const line of started.logs) log(line);
    return started.result;
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { /* ignore */ }
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Is `backpacker_trips` on for this trip, read the way every relay caller reads a switch (`featureEnabled`: the registry
 * first, then the one SQL resolver; a failed read is off).
 *
 * Read inside the caller's transaction, so a failing read must not leave it aborted: it runs inside a savepoint that is
 * always rolled back to (nothing was written in it), which also clears an error state the resolver swallowed.
 */
async function backpackerSwitchOn(client: pg.PoolClient, tripId: string): Promise<boolean> {
  await client.query("SAVEPOINT backpacker_switch");
  try {
    return await featureEnabled(client, tripId, BACKPACKER_SWITCH);
  } finally {
    await client.query("ROLLBACK TO SAVEPOINT backpacker_switch");
    await client.query("RELEASE SAVEPOINT backpacker_switch");
  }
}

/**
 * Everything `startSession` does once the enrollment is held, inside the CALLER's transaction: the caller consumed the
 * enrollment (by token, or -- for an approved replacement -- by id), and commits or rolls back on the result. Log lines
 * are returned, not written, so none is emitted for a start that is then rolled back.
 *
 * `approvedReplacement` is the one way past the question "is this the Telegram account the organizer is bound to?":
 * the bound account itself answered it (organizer-link-approval.ts), so it is not asked again, and instead the trip must
 * still have no interview, and the replacement's own link must not be one the owner Unlinked.
 */
export async function startSessionInTx(
  client: pg.PoolClient,
  enrollment: { enrollmentId: string; tripId: string; userId: string },
  input: {
    telegramChatIdHint?: string;
    verifiedTelegramChatId?: string;
    languageHint?: string;
    telegramName?: TelegramName | null;
    approvedReplacement?: boolean;
  },
): Promise<{ result: StartSessionResult; logs: string[] }> {
  const { telegramChatIdHint, verifiedTelegramChatId, languageHint, telegramName } = input;
  const logs: string[] = [];
  const log = (line: string) => { logs.push(line); };
  const refuse = (result: StartSessionResult) => ({ result, logs });
  {
    // Verify the trip is still in 'draft' (enrollment could be issued and
    // the trip could have moved if something went wrong on a prior attempt).
    // The card (what the dashboard's new-trip form wrote) is read in the same statement that locks the row, so the
    // seed below can never come from a different moment than the lifecycle check beside it. `::text` because the
    // driver would otherwise turn a `date` into a JS Date in the server's time zone.
    const tripRow = await client.query<{
      lifecycle_state: string;
      destination_label: string | null;
      start_date: string | null;
      end_date: string | null;
      trip_type: string | null;
    }>(
      `SELECT lifecycle_state, destination_label, start_date::text AS start_date, end_date::text AS end_date, trip_type
         FROM control_plane.trips WHERE id = $1 FOR UPDATE`,
      [enrollment.tripId],
    );
    const [trip] = tripRow.rows;
    // ONE ORGANIZER, ONE TELEGRAM (#519). Asked FIRST, under the trip lock just taken, and before the lifecycle question
    // below: a link forwarded to a stranger on a trip whose interview is already running is a valid link that must say
    // "this belongs to another organizer", not the "bad link" a non-draft trip answers. The only input about the person
    // is the router's verified private chat id -- no message, no token field. No chat id at all (the HTTP and MCP
    // routes, which never learn a Telegram identity and write no organizer link) leaves nothing to compare.
    const redeemingTelegram = verifiedTelegramChatId && isPrivateChatId(verifiedTelegramChatId) ? verifiedTelegramChatId : null;
    if (trip && redeemingTelegram && !input.approvedReplacement) {
      const verdict = await organizerBindingVerdict(client, { userId: enrollment.userId, tripId: enrollment.tripId, telegramUserId: redeemingTelegram });
      if (verdict.kind === "other_account") {
        return refuse({
          ok: false, reason: "OTHER_TELEGRAM_ACCOUNT",
          enrollmentId: enrollment.enrollmentId, tripId: enrollment.tripId, userId: enrollment.userId, started: verdict.started,
        });
      }
    }
    if (trip && input.approvedReplacement && (await tripHasInterviewSession(client, enrollment.tripId))) {
      return refuse({ ok: false, reason: "REPLACEMENT_NOT_APPLICABLE" });
    }
    // A draft starts an interview; so does a trip whose interview is PAUSED (#513) -- `intake_in_progress` with its
    // latest session closed for idleness and nothing live or confirmed beside it. The pause is read under the trip
    // lock just taken, so two links redeemed at once cannot both resume it: the second finds a live session.
    const pausedId = trip && (trip.lifecycle_state === "draft" || trip.lifecycle_state === "intake_in_progress")
      ? await pausedInterviewSessionId(client, enrollment.tripId)
      : null;
    if (!trip || !(trip.lifecycle_state === "draft" || (trip.lifecycle_state === "intake_in_progress" && pausedId !== null))) {
      return refuse({ ok: false, reason: "TRIP_NOT_DRAFT" });
    }
    // WHOSE ANSWERS THESE ARE. The paused interview is the owner's, and a link can be forwarded: whoever opens it
    // would otherwise be handed the travellers, the dietary needs and the flights, and a summary built from them.
    // The trip may be resumed by anyone the link reaches only in the sense that a session starts; the answers are
    // carried only to the person who gave them -- the session's own user, redeeming from the chat that interview ran
    // in, or from a Telegram account already linked to this trip for this user BEFORE this redemption (the link row
    // for this redemption is written further down, so it cannot vouch for itself). Otherwise the session starts
    // fresh, from the card, with the ordinary opening. The pause itself stays a per-trip fact (`pausedId`).
    let resumeDeclined: "NOT_THE_SESSION_USER" | "CHAT_NOT_THE_OWNERS" | null = null;
    //
    // WHICH session is carried is therefore this redeemer's, not simply the trip's latest: a start that was declined
    // (a forwarded link) is itself a closed session of the same user, newer than the owner's, and must not become the
    // thing the owner resumes from. Such a session is marked `notResumable`; only the chat it ran in may resume it.
    let prior: { id: string; answers: AnswerStore; ui_state: unknown; language: string | null; source_document: unknown } | null = null;
    if (pausedId) {
      const candidates = (await client.query<{
        id: string; answers: AnswerStore; ui_state: unknown; language: string | null; source_document: unknown; telegram_chat_id: string | null;
      }>(
        `SELECT id, answers, ui_state, language, source_document, telegram_chat_id FROM control_plane.intake_sessions
          WHERE trip_id = $1 AND user_id = $2 AND state <> 'confirmed' AND expired_at IS NOT NULL
          ORDER BY expired_at DESC, created_at DESC`,
        [enrollment.tripId, enrollment.userId],
      )).rows;
      const redeemingChat = verifiedTelegramChatId && isPrivateChatId(verifiedTelegramChatId) ? verifiedTelegramChatId : null;
      if (candidates.length === 0) {
        resumeDeclined = "NOT_THE_SESSION_USER";
      } else if (!redeemingChat) {
        // No verified chat (the HTTP/MCP path): nothing proves who is asking.
        resumeDeclined = "CHAT_NOT_THE_OWNERS";
      } else {
        const linked = (await client.query(
          `SELECT 1 FROM control_plane.telegram_organizer_trip_links
            WHERE telegram_subject_digest = $1 AND user_id = $2 AND trip_id = $3 AND revoked_at IS NULL LIMIT 1`,
          [digestTelegramId(redeemingChat), enrollment.userId, enrollment.tripId],
        )).rowCount;
        // A declined start is its own chat's, and only until that chat is itself vouched for as the trip's organizer:
        // from then on the redeemer is entitled to the owner's real session, which a declined one would otherwise shadow.
        prior = candidates.find((c) => parseUiState(c.ui_state).notResumable
          ? c.telegram_chat_id === redeemingChat && !linked
          : c.telegram_chat_id === redeemingChat || linked) ?? null;
        if (!prior) resumeDeclined = "CHAT_NOT_THE_OWNERS";
      }
    }
    const cardSeed = seedAnswersFromCard({
      destination: trip.destination_label, startDate: trip.start_date, endDate: trip.end_date, tripType: trip.trip_type,
    });
    // The card seeds only what is still unanswered: a carried answer is the organizer's own and is never overwritten
    // by the card (#438 AC-4 still holds, and so does #513 AC-5). Own keys, so "constructor" is not an answer.
    const carriedAnswers: AnswerStore = prior?.answers && typeof prior.answers === "object" ? prior.answers : {};
    const seed: AnswerStore = Object.fromEntries(Object.entries(cardSeed).filter(([questionId]) => !Object.hasOwn(carriedAnswers, questionId)));
    const seededIds = Object.keys(seed);

    // Transition trip to 'intake_in_progress'.
    await client.query(
      "UPDATE control_plane.trips SET lifecycle_state = 'intake_in_progress', updated_at = now() WHERE id = $1",
      [enrollment.tripId],
    );

    if (telegramChatIdHint && TELEGRAM_CHAT_ID_HINT_PATTERN.test(telegramChatIdHint)) {
      await client.query(
        "UPDATE control_plane.trips SET notification_chat_id_hint = $1 WHERE id = $2 AND notification_chat_id_hint IS DISTINCT FROM $1",
        [telegramChatIdHint, enrollment.tripId],
      );
    }

    // Create session with a fresh token.
    const rawSessionToken = randomBytes(32).toString("base64url");
    const digest = sessionTokenDigest(rawSessionToken);
    const sessionId = generateId("sess");

    // Bound in the SAME transaction as the session it identifies: a chat
    // bound to a session that then failed to commit would route later
    // messages at nothing, and the router treats "no live session" as
    // unbound (fail closed). Written NULL when the caller is not the
    // router — the HTTP/MCP path has no verified chat id to offer.
    const chatId =
      verifiedTelegramChatId && isPrivateChatId(verifiedTelegramChatId)
        ? verifiedTelegramChatId
        : null;

    // Telegram hands us the organizer's own client locale on the very first
    // message, so the router can draw its FIRST question in the right language
    // instead of waiting for the interviewer to report one. That wait is not
    // theoretical: on the 2026-09-04 run 4 the file acknowledgement — the one
    // message whose whole purpose is to arrive before the agent can answer —
    // went out in English because nothing had set a language yet.
    //
    // A hint, not a decision. It is the phone's setting rather than what the
    // organizer is actually writing, so `setLanguageForChat` overrides it the
    // moment the interviewer reports what they really typed.
    // A resumed interview speaks the language the closed one was held in: the phone's setting is a guess, and the
    // organizer has already shown what they actually write.
    const language = (prior ? coerceLanguage(prior.language) : null) ?? coerceLanguage(languageHint);

    // The name the opening greets the organizer by (#438): the name they gave the product (`users.given_name`), and
    // only when the account has none, the first name of the Telegram account that opened the link. NEVER
    // `users.display_name`: for a Telegram signup or an invitation that is the local part of an email address, and
    // `introductionReturning` already records why that is not a thing to greet someone with. Looked up only for a
    // seeded session -- a trip with no card opens exactly as it always has.
    let organizerName: string | null = null;
    if (seededIds.length > 0) {
      const named = await client.query<{ given_name: string | null }>(
        "SELECT given_name FROM control_plane.users WHERE id = $1",
        [enrollment.userId],
      );
      organizerName = named.rows[0]?.given_name?.trim() || telegramName?.firstName?.trim() || null;
    }
    const carriedUi = prior ? carriedUiState(parseUiState(prior.ui_state)) : {};
    const backpackerTrips = await backpackerSwitchOn(client, enrollment.tripId);
    const uiState: InterviewUiState = {
      ...carriedUi,
      ...(backpackerTrips ? { backpackerTrips: true } : {}),
      ...(interpretPathDefault() ? { interpretPath: true } : {}),
      ...(organizerName && !carriedUi.organizerName ? { organizerName } : {}),
      // The opening of a resumed interview is over before it begins: the document offer is not made twice.
      ...(prior ? { openingDone: true } : {}),
      // A start the owner's answers were withheld from: when it closes it is not where the owner resumes from.
      ...(resumeDeclined ? { notResumable: true } : {}),
      // A start the owner's answers were withheld from: when it closes it is not where the owner resumes from.
    };
    const answers: AnswerStore = { ...seed, ...carriedAnswers };
    // Where the interview stands, derived from what it now holds -- the same fixpoint `advancePhaseForChat` runs. A
    // fresh session is `opening`, as always; a resumed one lands on its first unanswered question (or the summary).
    let phase: InterviewPhase = "opening";
    if (prior) {
      for (let step = 0; step < INTERVIEW_PHASES.length; step += 1) {
        const next = nextPhase(phase, answers, INTAKE_QUESTIONS, uiState);
        if (next === phase) break;
        phase = next;
      }
    }
    const storedState = stateForPhase(phase);

    await client.query(
      `INSERT INTO control_plane.intake_sessions
         (id, trip_id, user_id, enrollment_id, session_token_digest, state, answers, telegram_chat_id, language, interpret_path, ui_state,
          phase, awaiting, source_document, router_prompt_due_at)
       VALUES ($1, $2, $3, $4, $5, $11, $9::jsonb, $6, $7, $8, $10::jsonb,
               $12, $13, $14::jsonb, CASE WHEN $15::boolean THEN now() ELSE NULL END)`,
      [
        sessionId, enrollment.tripId, enrollment.userId, enrollment.enrollmentId, digest, chatId, language, interpretPathDefault(),
        JSON.stringify(answers), serializeUiState(uiState),
        storedState, phase,
        // A resumed session owes its organizer the next question, so the floor is the machine's and the router's
        // prompt is due: what they are sent first is the one-line welcome back, and the question follows it.
        prior ? "machine" : "person",
        prior?.source_document ? JSON.stringify(prior.source_document) : null,
        Boolean(prior),
      ],
    );

    // The one moment both halves of "this Telegram person is this user" are
    // proven together: the enrollment names the user it was ISSUED to, and
    // `chatId` was read by the router off its own authenticated Telegram
    // connection. Written in the SAME transaction for the same reason the
    // binding above is — a link recorded for a session that then failed to
    // commit would claim an ownership nothing else agrees with.
    //
    // This is what lets /trips and /switch exist at all, and the Mini App sign
    // in for THIS trip; see organizer-trips.ts. The link is per trip, so
    // unlinking it later leaves the organizer's other trips alone. It grants no
    // web session by itself — the Mini App exchange does, from verified
    // initData (telegram-mini-app.ts); /v1/auth/telegram stays retired (410).
    if (chatId) {
      const written = await linkTelegramOrganizerInTx(client, chatId, enrollment.userId, enrollment.tripId, "enrollment_redemption", telegramName ?? null, input.approvedReplacement ? "trip" : "account");
      // AC-10: an Unlinked pair is never re-bound by a replacement, approved or not. A plain redemption by the bound
      // account keeps what it always did (the interview starts, the link stays revoked); a replacement exists FOR the
      // link, so without it there is nothing to apply and the whole transaction is the caller's to roll back.
      if (written === "revoked_pair" && input.approvedReplacement) return refuse({ ok: false, reason: "REPLACEMENT_NOT_APPLICABLE" });
    }

    log(structuredLog("info", "interview.session_started", { session_id: sessionId, trip_id: enrollment.tripId }));
    if (resumeDeclined) {
      // The reason only: no answer, name or chat id.
      log(structuredLog("info", "interview.resume_declined", { session_id: sessionId, trip_id: enrollment.tripId, reason: resumeDeclined }));
    }
    if (prior && pausedId) {
      // Question ids only, as with the seed: what was carried is the organizer's, and a log line is not.
      log(structuredLog("info", "interview.session_resumed", {
        session_id: sessionId, trip_id: enrollment.tripId, from_session_id: prior.id,
        carried: Object.keys(carriedAnswers), phase,
      }));
    }
    // Question ids only: the values are the organizer's trip and the name is theirs, and a log line is neither.
    if (seededIds.length > 0) {
      log(structuredLog("info", "interview.session_seeded", { session_id: sessionId, trip_id: enrollment.tripId, seeded: seededIds }));
    }
    // The other half of the same fact, so a card whose values were NOT taken is not invisible: a destination or a
    // date the card holds that the interview refused is asked as today, and this line says it was. (A `group` or
    // `other` trip type is a decision, not a refusal, and is not listed.) Question ids only.
    // Measured against the card's own seed, not the one left after a carried answer took its place: an answer the
    // organizer already gave is not a refusal.
    const refused = [
      trip.destination_label !== null && cardSeed.destination === undefined ? "destination" : null,
      trip.start_date !== null && cardSeed.departure_date === undefined ? "departure_date" : null,
      trip.end_date !== null && cardSeed.return_date === undefined ? "return_date" : null,
    ].filter((id): id is string => id !== null);
    if (refused.length > 0) {
      log(structuredLog("warn", "interview.session_seed_skipped", { session_id: sessionId, trip_id: enrollment.tripId, skipped: refused }));
    }

    // Built from the answers the session now holds, so "the first question" is the first one still OPEN. For a trip
    // with no card that is exactly the first required question, as before.
    const view: SessionView = prior
      ? buildSessionView(sessionId, enrollment.tripId, storedState, answers, uiState, language ?? DEFAULT_LANGUAGE, phase, "machine")
      : seededIds.length === 0
      ? {
          sessionId,
          tripId: enrollment.tripId,
          state: "interviewing",
          nextQuestion: INTAKE_QUESTIONS.find((q) => q.required) ?? null,
          pendingAsk: null,
          optionalRemaining: unansweredOptionalQuestions({}, INTAKE_QUESTIONS),
          recap: null,
          selections: {},
          language: language ?? DEFAULT_LANGUAGE,
          offeredMore: false,
          lastPrompt: null,
          phase: "opening",
          awaiting: "person",
          pendingEntry: null,
          pendingSay: null,
          pendingAskText: null,
          suggestions: {},
          otherPending: null,
        }
      : buildSessionView(sessionId, enrollment.tripId, "interviewing", seed, uiState, language ?? DEFAULT_LANGUAGE, "opening", "person");
    const opening =
      seed.destination !== undefined || seed.departure_date !== undefined || seed.return_date !== undefined
        ? {
            destination: textAnswer(seed, "destination"),
            departureDate: textAnswer(seed, "departure_date"),
            returnDate: textAnswer(seed, "return_date"),
            organizerName,
          }
        : undefined;
    if (prior && pausedId) return { result: { ok: true, sessionId, sessionToken: rawSessionToken, view, resumed: { fromSessionId: prior.id } }, logs };
    return { result: { ok: true, sessionId, sessionToken: rawSessionToken, view, ...(opening ? { seeded: opening } : {}) }, logs };
  }
}

/**
 * Looks up a session by its bearer token and returns the current view.
 * The session token is the sole credential — it was bound to one user and one
 * trip at issuance time, so no additional identity check is required.
 */
export async function getSession(
  db: pg.Pool,
  rawSessionToken: string,
): Promise<GetSessionResult> {
  const digest = sessionTokenDigest(rawSessionToken);
  const row = await db.query<{
    id: string;
    trip_id: string;
    user_id: string;
    state: SessionState;
    phase: string;
    awaiting: string;
    answers: AnswerStore;
    ui_state: unknown;
    interpret_path: boolean | null;
    language: string | null;
  }>(
    `SELECT id, trip_id, user_id, state, phase, awaiting, answers, ui_state, interpret_path, language
     FROM control_plane.intake_sessions
     WHERE session_token_digest = $1`,
    [digest],
  );
  const [session] = row.rows;
  if (!session) return { ok: false, reason: "NOT_FOUND" };

  return {
    ok: true,
    view: buildSessionView(
      session.id,
      session.trip_id,
      session.state,
      session.answers,
      parseUiState(session.ui_state, session.interpret_path === true),
      coerceLanguage(session.language) ?? DEFAULT_LANGUAGE,
      isInterviewPhase(session.phase) ? session.phase : "opening",
      session.awaiting === "machine" ? "machine" : "person",
    ),
  };
}

/**
 * A typed answer resolved against a question's OWN choices, with no model.
 *
 * The buttons on a roster-backed question are drawn from data the control
 * plane already holds, so "which of these is it" is a decidable lookup, not a
 * judgement — exactly the kind `docs/interview-without-an-agent.md` says must
 * not be handed to a model. It was anyway, and the model could not do it: on
 * 2026-09-20 an organizer answered `organizer_identity` with their own name,
 * exactly as the roster spells it and exactly as the question's prompt asks
 * for, and `interpret` returned zero proposals twice. The interview asked the
 * same question forever and no trip was ever built.
 *
 * The deterministic matcher was right there and never ran: `satisfiedBy` and
 * `canonicalize` act on an answer that has been STORED, and the interpreter is
 * what decides whether to store one.
 *
 * Returns the canonical value to record, or null when the text names nobody or
 * more than one — both of which must stay with the model and the re-ask, since
 * guessing between two travellers is the failure this cannot afford.
 */
export function typedChoiceAnswer(
  questionId: string,
  text: string,
  answers: AnswerStore,
): string | null {
  const written = text.trim();
  if (!written) return null;
  const question = INTAKE_QUESTIONS.find((q) => q.id === questionId);
  if (!question?.choicesFrom) return null;

  // organizer_identity has its own matcher, and it is the tested one: it
  // handles a first name alone, a household name, a self-reference and the
  // same name in the other alphabet. Nothing here should re-implement it.
  if (questionId === "organizer_identity") {
    const match = organizerMatch({ ...answers, organizer_identity: {
      kind: "text", schema_version: INTAKE_SCHEMA_VERSION, text: written,
    } });
    return match.kind === "matched" ? match.name : null;
  }

  // Any other roster-backed question: an exact match on what the button says
  // or what it would record. Deliberately strict — a looser rule here would be
  // guessing, and the model plus the re-ask are the right home for that.
  const normalized = normalizeIdentity(written);
  const hits = question.choicesFrom(answers).filter(
    (choice) => normalizeIdentity(choice.value) === normalized
      || normalizeIdentity(choice.label) === normalized,
  );
  return hits.length === 1 ? hits[0]!.value : null;
}

/**
 * The current view of whichever interview a Telegram chat is conducting.
 *
 * Read-only counterpart to submitAnswerForChat, and addressed the same way —
 * by the router-verified chat id, never a session token. The router needs this
 * to know what is actually pending before it answers a written message: a
 * choice question means "the buttons are right there", a text or structured
 * one means the organizer did as asked and the deterministic layer cannot
 * record it.
 *
 * Unlike the write paths this only considers a LIVE session. There is no
 * idempotency to preserve on a read, and a confirmed session is not something
 * the router should still be narrating.
 */
export async function getSessionForChat(db: pg.Pool, chatId: string): Promise<GetSessionResult> {
  const row = await db.query<{
    id: string;
    trip_id: string;
    state: SessionState;
    phase: string;
    awaiting: string;
    answers: AnswerStore;
    ui_state: unknown;
    interpret_path: boolean | null;
    language: string | null;
  }>(
    `SELECT id, trip_id, state, phase, awaiting, answers, ui_state, interpret_path, language
     FROM control_plane.intake_sessions
     WHERE ${LIVE_INTAKE_SESSION_PREDICATE}`,
    [chatId],
  );
  const [session] = row.rows;
  if (!session) return { ok: false, reason: "NOT_FOUND" };
  return {
    ok: true,
    view: buildSessionView(
      session.id,
      session.trip_id,
      session.state,
      session.answers,
      parseUiState(session.ui_state, session.interpret_path === true),
      coerceLanguage(session.language) ?? DEFAULT_LANGUAGE,
      isInterviewPhase(session.phase) ? session.phase : "opening",
      session.awaiting === "machine" ? "machine" : "person",
    ),
  };
}

/**
 * The current view of the interview whose turn the router has open for this
 * chat — the interviewer agent's read path.
 *
 * Addressed and gated exactly like submitAnswerForAgent: the chat named here
 * has to match a turn the router opened when it forwarded, and both halves of
 * "open" are required. Reads are gated as well as writes because the session
 * view carries the organizer's answers so far.
 *
 * FUTURE: replace the supplied chat id with gateway-injected trusted context
 * once the relay contract can carry it.
 */
export type ResolveOpenTurnResult =
  | { ok: true; chatId: string }
  | { ok: false; reason: "NOT_FOUND" | "AMBIGUOUS" };

/**
 * Finds the chat whose interview turn is open, without being told which.
 *
 * The interviewer agent cannot name its own chat. Verified on the live
 * install 2026-09-03: the gateway sets `_chat_id` on the agent object but
 * nothing renders it into the prompt, so the model has no per-turn access to
 * it — the only place a chat id ever appeared was a stored memory belonging
 * to a different profile. An agent asked for a chat id it cannot know either
 * refuses, or guesses; on the first live run it guessed nothing and invented
 * the rest of the interview instead.
 *
 * So the router's turn — already the sole authorization fact for these routes
 * — becomes the selector too. This is strictly SAFER than the chat-addressed
 * form it replaces: there, a wrong id from the model was refused only because
 * no turn matched it; here there is no id to get wrong. Migration 0022's rule
 * is unchanged and better honoured, because nothing the LLM says is read.
 *
 * Both open-ness filters are required, exactly as in the JOIN below: a
 * superseded turn is closed but may not have expired, an abandoned one has
 * expired but was never closed.
 *
 * AMBIGUOUS is deliberate rather than a "pick the newest" heuristic. Two
 * organizers mid-interview is the case where guessing wrong writes one
 * person's answer into the other's trip, which is the exact failure the
 * two-trip matrix exists to prevent. Refusing is recoverable; a silent
 * cross-write is not. LIMIT 2 is all that is needed to tell one from many.
 */
/**
 * Removes an unconfirmed session left occupying a chat by an earlier,
 * unrelated trip attempt — never a confirmed one, and never the caller's own.
 *
 * Why deleting is safe here and would not be anywhere else: `intake_versions`
 * is the durable, immutable record, created only on confirmation.
 * `intake_sessions` in any other state is draft scratch — abandoning it costs
 * nothing that was ever final. This is production's version of what
 * `fresh-interview.py --yes` already does by hand for test resets; the
 * production path needed the same guarantee, because a real organizer can
 * just as easily start a second signup on the same Telegram account after
 * abandoning a first one.
 *
 * Callers MUST have already confirmed the session belongs to a trip other
 * than the one about to start — this has no opinion on that, it only deletes
 * what it is given.
 */
export async function closeStaleSessionForChat(db: pg.Pool, sessionId: string): Promise<void> {
  await db.query("DELETE FROM control_plane.interview_agent_turns WHERE session_id = $1", [sessionId]);
  await db.query(
    "DELETE FROM control_plane.intake_sessions WHERE id = $1 AND state <> 'confirmed'",
    [sessionId],
  );
}

export async function resolveChatFromOpenTurn(db: pg.Pool): Promise<ResolveOpenTurnResult> {
  const rows = await db.query<{ chat_id: string }>(
    `SELECT t.chat_id
     FROM control_plane.interview_agent_turns t
     JOIN control_plane.intake_sessions s ON s.id = t.session_id
     WHERE t.closed_at IS NULL
       AND t.expires_at > now()
       AND s.state <> 'confirmed'
     LIMIT 2`,
  );
  if (rows.rows.length === 0) return { ok: false, reason: "NOT_FOUND" };
  if (rows.rows.length > 1) return { ok: false, reason: "AMBIGUOUS" };
  return { ok: true, chatId: rows.rows[0]!.chat_id };
}

/**
 * Claims the sessions that owe the organizer a router-rendered prompt.
 *
 * `UPDATE ... RETURNING` so the claim and the clear are one statement: two
 * poller iterations overlapping cannot both send the same prompt, and a crash
 * after the claim loses one prompt rather than repeating it forever. Losing
 * one is recoverable — the organizer's next message brings the interview back
 * through the normal path; repeating one means an organizer watching the same
 * question arrive every few seconds.
 */
/**
 * How long the router waits for the interviewer to stop writing before it
 * speaks.
 *
 * Every write schedules a prompt by setting `router_prompt_due_at = now()`, so
 * an agent recording a document's worth of answers schedules one per answer.
 * Deduplication does not help — each write genuinely produces a DIFFERENT next
 * question — and on 2026-09-04 run 6 the organizer got nine messages in a row
 * for it.
 *
 * Each write pushes the timestamp forward, so this is a debounce rather than a
 * delay: the router speaks once, after the burst, about wherever the interview
 * actually ended up. Short enough that a single answer still feels immediate.
 */
export const ROUTER_PROMPT_SETTLE_SECONDS = 3;

// ── Inbound settle: one turn per burst, not one per message ────────────────────
//
// The mirror image of the router-prompt settle window above, on the OTHER
// side of the pipe. Run 9, 2026-09-05: "it still seems that hermes and gw are
// competing." Five rapid Telegram messages (one line per family member)
// produced seven overlapping agent turns, because each message forwarded
// immediately and openAgentTurn tears down whatever turn is open before
// starting the next — while Hermes keeps its OWN, now-orphaned conversation
// loop for the torn-down turn running regardless. Two uncoordinated
// invocations independently deciding to ask the same question is what
// produced the duplicate asks; a checkbox refused because a different
// invocation had already answered that field is what read as "buttons do not
// move it".
//
// Every message in a burst still starts a real turn eventually — nothing here
// drops anything. It only decides WHEN: not on every message, but once the
// burst has genuinely stopped.

/** How long a burst of inbound messages must go quiet before it is forwarded, as one. */
export const INBOUND_SETTLE_SECONDS = 2;

/**
 * Interview.ts does not know the relay's wire format and deliberately does not
 * import it — layering runs relay -> interview, never the other way. This is
 * only what THIS module needs to touch: enough to store and hand back
 * whatever the caller put in, opaquely. The relay layer casts it back to its
 * own `WireMessageEvent` when combining a burst, since it is the only writer
 * and already trusts its own shape.
 */
/**
 * One message inside a settling burst, as it is stored in `pending_inbound`.
 *
 * This type used to say `{ text: string }`, which was not true: the relay
 * queues the whole `WireMessageEvent` and `flushSettledInboundBursts` cast it
 * straight back with `as WireMessageEvent[]`. The declaration being narrower
 * than the data hid `message_id` — already carried from Telegram by
 * `normalize.ts` — from everything downstream, and `interpret` needs it to key
 * an interpretation to the messages that caused it (docs/interview-without-an-agent.md §6).
 *
 * Structural rather than an import of `WireMessageEvent`: the interview does
 * not otherwise know the relay's wire protocol, and the fields below are the
 * ones it actually reads. Extra keys survive the round trip regardless — this
 * is jsonb.
 */
export interface QueuedInboundEvent {
  text: string;
  /** Telegram's message id, when it gave one. Absent for synthesised events. */
  message_id?: string;
  media_urls?: string[];
}

/**
 * Adds one inbound message to the chat's burst, pushing the settle deadline
 * forward — the same "keeps getting further away while writes keep coming"
 * debounce as `scheduleRouterPrompt`, applied to the other direction.
 *
 * Deliberately does NOT open a turn or push anything to the agent. That is
 * the relay layer's job, once, for the whole burst — which is the entire
 * point: a message queued here is one that used to tear down and replace
 * whatever turn was open.
 */
export async function queueInboundMessage(
  db: pg.Pool,
  chatId: string,
  event: QueuedInboundEvent,
): Promise<{ uploadAlreadyQueued: boolean }> {
  // A DOCUMENT SILENCES THE PENDING QUESTION.
  //
  // Reading a booking takes about two minutes, and the burst does not even
  // settle for two seconds — so a router prompt already owing fires in that
  // gap and asks for the destination while the answer is being read out of the
  // file. Live on 2026-09-08: the organizer uploaded a PDF and was immediately
  // asked the trip type and the destination, both of which were in it.
  //
  // Clearing the deadline rather than adding a "hold" flag, because the
  // document path calls `sendNextStep` when it is done and that schedules
  // whatever is genuinely still needed. Nothing is lost — the question is
  // asked later, if the document did not already answer it, which is the
  // entire point of accepting one.
  if ((event.media_urls?.length ?? 0) > 0) {
    await db.query(
      `UPDATE control_plane.intake_sessions
          SET router_prompt_due_at = NULL
        WHERE telegram_chat_id = $1 AND state <> 'confirmed' AND expired_at IS NULL`,
      [chatId],
    );
  }
  // Set to now(), not now()+settle — matching scheduleRouterPrompt exactly.
  // The settle window lives entirely in claimSettledInboundBursts's WHERE
  // clause ("has it been quiet for N seconds"), not in when this timestamp is
  // written. Writing it as now()+N here would make the two disagree about
  // what the timestamp MEANS, and every later message in the burst pushing it
  // forward again is exactly the debounce this needs.
  //
  // WHETHER A FILE WAS ALREADY WAITING is read in the same statement, off the row as it stood before this message
  // was added: an album arrives as one Telegram message per photo, and the caller acknowledges an upload once per
  // burst, not once per photo (#543). Decided here, under the row lock, so two photos handled at once cannot both
  // find the queue empty.
  const queued = await db.query<{ upload_already_queued: boolean }>(
    `WITH before AS (
       SELECT id, pending_inbound
         FROM control_plane.intake_sessions
        WHERE telegram_chat_id = $1 AND state <> 'confirmed' AND expired_at IS NULL
          FOR UPDATE
     )
     UPDATE control_plane.intake_sessions s
        SET pending_inbound = s.pending_inbound || to_jsonb($2::jsonb),
            inbound_settle_due_at = now()
       FROM before
      WHERE s.id = before.id
     RETURNING EXISTS (
       SELECT 1 FROM jsonb_array_elements(before.pending_inbound) AS queued
        WHERE jsonb_typeof(queued->'media_urls') = 'array' AND jsonb_array_length(queued->'media_urls') > 0
     ) AS upload_already_queued`,
    [chatId, JSON.stringify(event)],
  );
  return { uploadAlreadyQueued: queued.rows.some((row) => row.upload_already_queued) };
}

export interface SettledInboundBurst {
  sessionId: string;
  tripId: string;
  chatId: string;
  events: QueuedInboundEvent[];
}

/**
 * Claims every burst that has gone quiet for `settleSeconds`, clearing the
 * buffer atomically as part of the same claim — so two poll ticks can never
 * both flush the same burst, the identical race `claimDueRouterPrompts`
 * already has to guard against.
 */
export async function claimSettledInboundBursts(
  db: pg.Pool,
  limit = 10,
  settleSeconds: number = INBOUND_SETTLE_SECONDS,
): Promise<SettledInboundBurst[]> {
  // A CTE, not a plain UPDATE ... RETURNING: RETURNING reflects the row AFTER
  // the SET, so a naive `RETURNING pending_inbound` on the same statement that
  // clears it to '[]' returns the empty array it just wrote, not the burst
  // being claimed. `claimed` runs the SELECT (and takes the row lock) first,
  // and the outer UPDATE joins against ITS captured pending_inbound — the
  // clear and the read of what is being cleared happen in the same
  // transaction without one seeing the other's result.
  const rows = await db.query<{
    id: string;
    trip_id: string;
    telegram_chat_id: string;
    pending_inbound: QueuedInboundEvent[];
  }>(
    `WITH claimed AS (
       SELECT id, trip_id, telegram_chat_id, pending_inbound
         FROM control_plane.intake_sessions
        WHERE inbound_settle_due_at IS NOT NULL
          AND inbound_settle_due_at < now() - make_interval(secs => $2)
          AND jsonb_array_length(pending_inbound) > 0
          AND telegram_chat_id IS NOT NULL
        ORDER BY inbound_settle_due_at
        FOR UPDATE SKIP LOCKED
        LIMIT $1
     )
     UPDATE control_plane.intake_sessions s
        SET pending_inbound = '[]'::jsonb, inbound_settle_due_at = NULL
       FROM claimed c
      WHERE s.id = c.id
      RETURNING s.id, s.trip_id, s.telegram_chat_id, c.pending_inbound`,
    [limit, settleSeconds],
  );
  return rows.rows.map((r) => ({
    sessionId: r.id,
    tripId: r.trip_id,
    chatId: r.telegram_chat_id,
    events: r.pending_inbound,
  }));
}


export async function claimDueRouterPrompts(
  db: pg.Pool,
  limit = 10,
  settleSeconds: number = ROUTER_PROMPT_SETTLE_SECONDS,
): Promise<Array<{ sessionId: string; chatId: string }>> {
  const rows = await db.query<{ id: string; telegram_chat_id: string }>(
    `UPDATE control_plane.intake_sessions
        SET router_prompt_due_at = NULL
      WHERE id IN (
        SELECT id FROM control_plane.intake_sessions
         WHERE router_prompt_due_at IS NOT NULL
           AND router_prompt_due_at < now() - make_interval(secs => $2)
           AND telegram_chat_id IS NOT NULL
         ORDER BY router_prompt_due_at
         FOR UPDATE SKIP LOCKED
         LIMIT $1
      )
      RETURNING id, telegram_chat_id`,
    [limit, settleSeconds],
  );
  return rows.rows.map((r) => ({ sessionId: r.id, chatId: r.telegram_chat_id }));
}

/**
 * How long the interviewer gets to answer before the router takes the floor
 * back and speaks for it.
 *
 * Thirty seconds, chosen by Dror against the latency he actually sat through:
 * long enough that a model reading a shared PDF is not interrupted mid-thought,
 * short enough that nobody is left looking at a silent chat wondering whether
 * it broke.
 *
 * Built 2026-09-05: a document/photo turn now gets `DOCUMENT_FLOOR_SECONDS`
 * instead of this. Run 12 was the evidence — a real document turn ran past a
 * minute before its first write, so this 30s floor closed it out from under a
 * still-working agent and produced two live 404s ("the interview tools
 * returned a 404 NOT_FOUND twice, so the document details were not saved").
 * The interview still finished (the watchdog's own fallback question kept it
 * moving), but Dror's verdict was that the retry-and-recover pattern itself is
 * the UX cost: "later questions asked several times... the race between the
 * agent and router nearly resolved."
 */
export const AGENT_FLOOR_SECONDS = 30;

/**
 * The floor for a turn opened by a document or photo upload, set via
 * `markAwaitingMachine`'s `floorSeconds` override at the one call site that
 * knows a turn started with media (`interview_to_gateway` in the relay
 * poller). Ninety seconds, not thirty: Dror's own read of run 12's timing —
 * long enough that extracting five travelers, five phases and seven booking
 * anchors from a PDF is not interrupted mid-read, short enough that a
 * genuinely stuck agent is still caught inside two minutes.
 */
export const DOCUMENT_FLOOR_SECONDS = 90;

/**
 * Takes the floor back from an interviewer that has gone quiet.
 *
 * Track 4 made the agent the only voice, which removed a whole class of defect
 * and introduced exactly one: if the agent stalls or fumbles a tool call, the
 * organizer now gets SILENCE rather than a stray message. Runs 4 and 6 both had
 * that stall — in run 4 it announced it was "fixing" a fault it cannot fix, in
 * run 6 it simply stopped — so this is not a hypothetical failure being
 * pre-empted.
 *
 * Closing the turn is what hands the floor over: `sendNextStep` will then draw
 * the next question from `intake-copy.ts`. Robotic, and infinitely better than
 * nothing.
 *
 * Claimed with FOR UPDATE SKIP LOCKED and closed in the same statement, so two
 * poll ticks cannot both decide to speak for the same silent agent — which
 * would produce, of all things, the bombardment this design exists to prevent.
 */
export async function claimStalledAgentTurns(
  db: pg.Pool,
  limit = 10,
  floorSeconds: number = AGENT_FLOOR_SECONDS,
): Promise<Array<{ sessionId: string; chatId: string }>> {
  const rows = await db.query<{ session_id: string; chat_id: string }>(
    `UPDATE control_plane.interview_agent_turns
        SET closed_at = now()
      WHERE id IN (
        SELECT t.id
          FROM control_plane.interview_agent_turns t
          JOIN control_plane.intake_sessions s ON s.id = t.session_id
         WHERE t.closed_at IS NULL
           -- The deadline is the SESSION's, not the turn's. A turn opened
           -- while the organizer was still reading used to age against a
           -- person, which is what made the watchdog fire on conversations
           -- that were not stuck at all.
           AND s.awaiting = 'machine'
           -- A document/photo turn carries its own, wider deadline (set by
           -- markAwaitingMachine's floorSeconds override) — the session's own
           -- floor wins over the caller's default when present.
           AND s.awaiting_since < now() - make_interval(secs => COALESCE(s.awaiting_floor_seconds, $2))
           AND s.state <> 'confirmed'
           AND s.telegram_chat_id IS NOT NULL
           -- Nothing waiting to be delivered, and nothing the agent has
           -- written. Only a turn that produced NOTHING AT ALL is a stall.
           --
           -- router_prompt_due_at alone stopped being sufficient once phase
           -- transitions began scheduling prompts of their own: it no longer
           -- means the agent wrote something. The two ui_state slots do mean
           -- exactly that, so they are what the guard asks about.
           AND s.router_prompt_due_at IS NULL
           AND s.ui_state->>'pending_say' IS NULL
           AND s.ui_state->>'pending_ask' IS NULL
         ORDER BY t.opened_at
         FOR UPDATE OF t SKIP LOCKED
         LIMIT $1
      )
      RETURNING session_id, chat_id`,
    [limit, floorSeconds],
  );
  return rows.rows.map((r) => ({ sessionId: r.session_id, chatId: r.chat_id }));
}

/**
 * Chats currently mid-interview with the machine holding the floor — the
 * candidate set Track 8's router-owned-question advancement scans every poll
 * tick. A plain read, unlike `claimStalledAgentTurns`: nothing here claims,
 * locks, or closes anything, so it can run as often as the loop likes. Most
 * ticks find nothing to do — `sendNextStep`'s own dedupe against `lastPrompt`
 * is what makes calling it speculatively, every tick, for every candidate,
 * safe rather than wasteful.
 */
export async function listMachineAwaitingChats(
  db: pg.Pool,
  limit = 25,
): Promise<Array<{ chatId: string; isAsyncWork: boolean }>> {
  const rows = await db.query<{ telegram_chat_id: string; awaiting_floor_seconds: number | null }>(
    `SELECT telegram_chat_id, awaiting_floor_seconds
       FROM control_plane.intake_sessions
      WHERE awaiting = 'machine'
        AND state = 'interviewing'
        AND telegram_chat_id IS NOT NULL
      ORDER BY awaiting_since
      LIMIT $1`,
    [limit],
  );
  return rows.rows.map((r) => ({
    chatId: r.telegram_chat_id,
    // A non-default floor is only ever set for a turn carrying media — see
    // `applyDecision`. It is therefore the one durable signal for "the agent
    // is off doing async work" as opposed to "the agent is mid-conversation",
    // and Track 8 needs exactly that distinction to know whether speaking
    // would be filling dead air or talking over the interviewer.
    isAsyncWork: r.awaiting_floor_seconds !== null,
  }));
}

export async function getSessionForAgent(db: pg.Pool, chatId: string): Promise<GetSessionResult> {
  const row = await db.query<{
    id: string;
    trip_id: string;
    state: SessionState;
    phase: string;
    awaiting: string;
    answers: AnswerStore;
    ui_state: unknown;
    interpret_path: boolean | null;
    language: string | null;
  }>(
    `SELECT s.id, s.trip_id, s.state, s.phase, s.awaiting, s.answers, s.ui_state, s.interpret_path, s.language
     FROM control_plane.intake_sessions s
     JOIN control_plane.interview_agent_turns t
       ON t.session_id = s.id
     WHERE t.chat_id = $1
       AND t.closed_at IS NULL
       AND t.expires_at > now()
       AND s.state <> 'confirmed'`,
    [chatId],
  );
  const [session] = row.rows;
  if (!session) return { ok: false, reason: "NOT_FOUND" };
  return {
    ok: true,
    view: buildSessionView(
      session.id,
      session.trip_id,
      session.state,
      session.answers,
      parseUiState(session.ui_state, session.interpret_path === true),
      coerceLanguage(session.language) ?? DEFAULT_LANGUAGE,
      isInterviewPhase(session.phase) ? session.phase : "opening",
      session.awaiting === "machine" ? "machine" : "person",
    ),
  };
}

/**
 * "You're Dana on the list, right?" (#438, AC-9).
 *
 * A session seeded from a dashboard trip knows the name it greeted the organizer by. Once the travellers are on
 * record, that name names the organizer's row if it names EXACTLY ONE traveller by the same matcher the answer
 * itself is settled with (`resolveOrganizer`); the router then offers that row as a Yes/No instead of the open
 * question. Zero matches, several, a "no", an answer already on record, or a document's own suggestion for the
 * question (which was read from evidence, and wins) all leave the question as it always was.
 *
 * Derived on every read, never stored: nothing here can go stale when the roster is corrected, and a Yes goes
 * through the ordinary write path with the ROSTER's spelling, so the name itself never becomes an identity.
 */
function withOrganizerNameSuggestion(
  stored: Record<string, SuggestedAnswer>,
  answers: AnswerStore,
  ui: InterviewUiState,
): Record<string, SuggestedAnswer> {
  if (!ui.organizerName || ui.organizerNameDeclined || stored.organizer_identity || answers.organizer_identity !== undefined) return stored;
  const travelers = answers.travelers;
  const match = resolveOrganizer(ui.organizerName, travelers?.kind === "structured" ? travelers.data : undefined);
  if (match.kind !== "matched") return stored;
  return { ...stored, organizer_identity: { optionId: null, otherText: match.name, source: "account_name" } };
}

/**
 * The destination and both dates already on record, as the one stop they make (#438, AC-12) -- the suggestion the
 * stops question starts from when nothing else was said about the stops. Null when it cannot honestly be offered:
 * a piece is missing, a date is not a real day or the return is before the departure, or the answer path would not
 * take the stop (`suggestionAnswer`), or the place is written only in a non-Latin script, so copying it into
 * `name_en` would put a name the site's English side cannot read where the stop's English name goes.
 */
export function knownStopSuggestion(answers: AnswerStore, ui: InterviewUiState = {}, language: Language = DEFAULT_LANGUAGE): SuggestedAnswer | null {
  const place = textAnswer(answers, "destination")?.trim() ?? "";
  const start = textAnswer(answers, "departure_date")?.trim() ?? "";
  const end = textAnswer(answers, "return_date")?.trim() ?? "";
  if (place === "" || knownStopConfirmText(place, start, end, "en") === null || end < start) return null;
  // In an interview that is not in English, the stop is named in its language (made once at the start, and only while
  // it still names the destination on record); `name_en` keeps the English as entered.
  const data = [{ name: nativeDestinationFor(ui.nativeNames, language, place) ?? place, name_en: place, start, end }];
  if (stopsMissingEnglishName([{ name: place }]).length > 0) return null;
  const suggestion: SuggestedAnswer = { optionId: null, structuredData: data, source: "known_place" };
  return suggestionAnswer("phases", suggestion) ? suggestion : null;
}

/**
 * The destination and both dates are on record as a place and a real range of days. Unlike `knownStopSuggestion` it says
 * nothing of whether the stop could be OFFERED (a destination written only in a non-Latin script cannot be): what is
 * asked is whether the stops question may still ask "where, and when?", and it may not.
 */
export function tripPlaceAndDatesKnown(answers: AnswerStore): boolean {
  const place = textAnswer(answers, "destination")?.trim() ?? "";
  const start = textAnswer(answers, "departure_date")?.trim() ?? "";
  const end = textAnswer(answers, "return_date")?.trim() ?? "";
  return place !== "" && knownStopConfirmText(place, start, end, "en") !== null && end >= start;
}

/**
 * "Is that the only stop?" (#438, AC-12). Once the destination and both dates are on record -- seeded from the card or
 * typed -- the stops question starts from them instead of asking for the place and the dates a second time. A document's
 * own suggestion for the stops (read from evidence) wins; an answer already on record, or a no, leaves the question as
 * it was. Derived on every read, never stored, so it cannot go stale when the destination or a date is corrected.
 */
function withKnownStopSuggestion(
  stored: Record<string, SuggestedAnswer>,
  answers: AnswerStore,
  ui: InterviewUiState,
  language: Language,
): Record<string, SuggestedAnswer> {
  if (stored.phases || answers.phases !== undefined || ui.knownStopDeclined) return stored;
  const known = knownStopSuggestion(answers, ui, language);
  return known ? { ...stored, phases: known } : stored;
}

export function buildSessionView(
  sessionId: string,
  tripId: string,
  storedState: SessionState,
  answers: AnswerStore,
  ui: InterviewUiState = {},
  language: Language = DEFAULT_LANGUAGE,
  phase: InterviewPhase = "opening",
  awaiting: AwaitingParty = "person",
): SessionView {
  if (storedState === "confirmed") {
    return {
      sessionId, tripId, state: "confirmed", nextQuestion: null, pendingAsk: null,
      optionalRemaining: [], recap: null, selections: currentSelections(answers), language,
      offeredMore: ui.offeredMore === true,
      lastPrompt: ui.lastPrompt ?? null,
      phase: "confirmed",
      awaiting: "person",
      pendingEntry: null,
      pendingSay: null,
      pendingAskText: null,
      suggestions: {},
      otherPending: null,
    };
  }
  // The phase is the authority; `state` is its projection. Deriving it here the
  // old way as well would recreate the dual-authority problem A2 exists to
  // remove — a session whose `state` and `ui_state` disagreed is how run 2's
  // recap re-fired and run 6's confirmation became unreachable.
  const state = stateForPhase(phase);
  const solo = soloWording(answers);
  return {
    sessionId,
    tripId,
    state,
    nextQuestion: worded(state === "interviewing" ? nextUnansweredQuestion(answers, INTAKE_QUESTIONS, ui) : null, solo),
    pendingAsk: worded(state === "interviewing" ? pendingAskQuestion(answers, INTAKE_QUESTIONS, ui) : null, solo),
    // Listed in both states, unlike nextQuestion/recap: an optional question is
    // still worth offering once the required ones are done, and in practice
    // that's when the good answers arrive — the organizer is warmed up and the
    // roster is already on the table.
    optionalRemaining: unansweredOptionalQuestions(answers, INTAKE_QUESTIONS, ui).map((q) => worded(q, solo)!),
    recap: state === "awaiting_confirmation" ? buildRecap(answers, INTAKE_QUESTIONS, language) : null,
    selections: currentSelections(answers),
    language,
    offeredMore: ui.offeredMore === true,
    flightsOwed: flightsOwed(answers, ui),
    carDue: state === "interviewing" && phase === "optional" && carOwed(answers, ui)
      && !nextUnansweredQuestion(answers, INTAKE_QUESTIONS, ui)
      && (ui.finishRequested === true || unansweredOptionalQuestions(answers, INTAKE_QUESTIONS, ui).length === 0),
    recapMarker: ui.recapMarker ?? null,
    lastPrompt: ui.lastPrompt ?? null,
    phase,
    awaiting,
    pendingEntry: ui.pendingEntry ?? null,
    pendingSay: ui.pendingSay ?? null,
    pendingAskText: ui.pendingAskText ?? null,
    suggestions: withKnownStopSuggestion(withOrganizerNameSuggestion(ui.suggestions ?? {}, answers, ui), answers, ui, language),
    stopsAskedFromKnown: tripPlaceAndDatesKnown(answers),
    choices: recordChoices(answers),
    subjects: recordSubjects(answers),
    unsettled: unsettledAnswers(answers),
    solo,
    otherPending: ui.otherPending ? INTAKE_QUESTIONS.find((q) => q.id === ui.otherPending) ?? null : null,
    otherRefusedOnce: Boolean(ui.otherPending) && ui.otherRefused === ui.otherPending,
  };
}

// ── Locating a session ────────────────────────────────────────────────────────

/**
 * How a caller proves it is entitled to act on a session.
 *
 * Two credentials, deliberately not interchangeable:
 *
 *   token  the session bearer token, issued at startSession and held by the
 *          HTTP and MCP callers. Bound to one user and one trip at issuance.
 *   chat   a Telegram chat id the Trip Bot router read off its OWN
 *          authenticated connection to Telegram (migration 0028). No message
 *          body, tool argument, or agent can influence it.
 *
 * The router holds the second and not the first, and that is on purpose: it
 * never sees a session token, and storing one at rest just to satisfy a
 * function signature would create a durable credential where the binding
 * already IS the authorization fact. So the locator is what varies, and
 * everything below it — the confirmed-session guards, validation, versioning —
 * is shared rather than reimplemented per caller.
 */
type SessionLocator =
  | { by: "token"; token: string; expectedSessionId?: string }
  | { by: "chat"; chatId: string }
  | { by: "agent"; chatId: string };

interface LockedSession {
  id: string;
  trip_id: string;
  user_id: string;
  state: SessionState;
  answers: AnswerStore;
  ui_state: unknown;
  interpret_path: boolean | null;
  language: string | null;
  source_document: unknown;
  /**
   * Available, and deliberately not fed to `buildSessionView` here.
   *
   * Its `phase` and `awaiting` parameters both default — to "opening" and
   * "person" — and the two transactional writers below pass neither, so every
   * view they return claims the organizer holds the floor. That is what made a
   * tapped Skip silent on 2026-09-12: the skip was recorded, the keyboard
   * collapsed, and `sendNextStep` refused to speak on a view that said it was
   * the organizer's turn.
   *
   * Passing them through looks like the fix and is not: `state` is projected
   * from `phase`, and a truthful floor lets the router speak in the middle of
   * an AGENT turn — three Track 8 tests reject exactly that, and they are
   * right to. So the floor is corrected where a tap is being answered
   * (`applyInterviewCallback`), and the defaults here are left alone until
   * someone takes on the arbitration question properly.
   */
  phase: InterviewPhase;
  awaiting: AwaitingParty;
}

/**
 * Selects and row-locks the one session a locator designates.
 *
 * The chat branch does NOT filter out confirmed sessions, and that is what
 * makes a double-tap safe. Two concurrent taps both pass resolveChatRoute
 * while the session is still live; the first confirms and commits, and the
 * second then re-reads the row under the lock. Had the predicate excluded
 * `confirmed`, that second read would find nothing and report NOT_FOUND for
 * what was actually a successful confirmation. Instead it sees the confirmed
 * row and takes the idempotent path.
 *
 * A chat accumulates confirmed sessions over time — one per trip the organizer
 * has onboarded from that DM — so an ordering is needed for the answer to be
 * deterministic: the live session wins, and among confirmed ones the most
 * recently touched. Migration 0028's partial unique index guarantees at most
 * one live session per chat, so the first sort key can never tie.
 */
async function lockSession(
  client: pg.PoolClient,
  locator: SessionLocator,
): Promise<LockedSession | null> {
  const columns = "id, trip_id, user_id, state, answers, ui_state, interpret_path, language, source_document, phase, awaiting";
  if (locator.by === "token") {
    const row = await client.query<LockedSession>(
      `SELECT ${columns}
       FROM control_plane.intake_sessions
       WHERE session_token_digest = $1 AND ($2::text IS NULL OR id = $2)
       FOR UPDATE`,
      [sessionTokenDigest(locator.token), locator.expectedSessionId ?? null],
    );
    return row.rows[0] ?? null;
  }
  if (locator.by === "agent") {
    // Joined rather than looked up separately so the turn is verified in the
    // same transaction — and against the same row — that the write locks.
    // Checking it beforehand would leave a gap in which the turn is closed or
    // the session ends between the check and the write.
    //
    // Both halves of "open" are required here. A turn the router superseded is
    // closed but may not have expired; an abandoned one has expired but was
    // never closed. Either alone would admit a turn that is no longer current.
    const row = await client.query<LockedSession>(
      `SELECT ${columns.split(", ").map((c) => `s.${c}`).join(", ")}
       FROM control_plane.intake_sessions s
       JOIN control_plane.interview_agent_turns t
         ON t.session_id = s.id
       WHERE t.chat_id = $1
         AND t.closed_at IS NULL
         AND t.expires_at > now()
       FOR UPDATE OF s`,
      [locator.chatId],
    );
    return row.rows[0] ?? null;
  }
  const row = await client.query<LockedSession>(
    // EXPIRED IS NOT A CANDIDATE, and this is the row-lock every writer goes
    // through. Without that condition the ordering below picks the most
    // recently updated unconfirmed session — which, once answers start landing
    // on the wrong one, is the wrong one, harder, with every write.
    //
    // Live on 2026-09-12: a chat whose previous interview had been expired by a
    // new deep link had twelve answers written into the expired session while
    // the router read the live one, found all ten required questions missing,
    // and asked the trip type again. Every answer the organizer gave made the
    // split worse. Readers already filtered `expired_at`; the writers did not,
    // so the two halves disagreed about which session the chat was even having.
    `SELECT ${columns}
     FROM control_plane.intake_sessions
     WHERE telegram_chat_id = $1 AND expired_at IS NULL
     ORDER BY (state <> 'confirmed') DESC, updated_at DESC
     LIMIT 1
     FOR UPDATE`,
    [locator.chatId],
  );
  return row.rows[0] ?? null;
}

/**
 * Submits an answer to a question in an active session.
 *
 * For choice questions: pass the option id (e.g. "family") or "other" plus
 * the free-text follow-up in otherText.
 * For multi_choice questions: pass every selected option id in optionIds.
 * For text questions: pass the text in optionId (the same parameter slot,
 * since it's the primary answer value).
 *
 * The session must not be confirmed. A second submission for the same question
 * overwrites the previous answer (corrections are allowed before CONFIRM).
 */
export async function submitAnswer(
  db: pg.Pool,
  rawSessionToken: string,
  questionId: string,
  optionId: string | "other" | null,
  otherText?: string,
  expectedSessionId?: string,
  structuredData?: unknown,
  optionIds?: readonly string[],
): Promise<SubmitAnswerResult> {
  return submitAnswerVia(
    db,
    { by: "token", token: rawSessionToken, expectedSessionId },
    questionId, optionId, otherText, structuredData, optionIds,
  );
}

/**
 * How long a forwarded turn stays open.
 *
 * Long enough for an agent to read the session, resolve a written answer and
 * write it back; short enough that an abandoned turn stops being usable
 * without anything having to notice it was abandoned.
 */
export const AGENT_TURN_TTL_SECONDS = 300;

export interface AgentTurn {
  id: string;
  chatId: string;
  sessionId: string;
  expiresAt: Date;
}

/**
 * Opens a turn for a chat whose written message the router is forwarding to
 * the interviewer agent, and returns it.
 *
 * Called by the router at the moment it forwards, and only then. A second
 * forward for the same chat supersedes the first rather than opening a rival
 * row — 0031's partial unique index over the open rows would reject the
 * second insert otherwise, and "the newest forward is the live one" is the
 * behaviour that matches how a conversation actually moves.
 */
export async function openAgentTurn(
  db: pg.Pool,
  chatId: string,
  sessionId: string,
  ttlSeconds: number = AGENT_TURN_TTL_SECONDS,
): Promise<AgentTurn> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `UPDATE control_plane.interview_agent_turns
       SET closed_at = now()
       WHERE chat_id = $1 AND closed_at IS NULL`,
      [chatId],
    );
    const id = generateId("iat");
    const row = await client.query<{ expires_at: Date }>(
      `INSERT INTO control_plane.interview_agent_turns(id, chat_id, session_id, expires_at)
       VALUES ($1, $2, $3, now() + make_interval(secs => $4))
       RETURNING expires_at`,
      [id, chatId, sessionId, ttlSeconds],
    );
    await client.query("COMMIT");
    return { id, chatId, sessionId, expiresAt: row.rows[0]!.expires_at };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Does this chat already have a live turn with the interviewer?
 *
 * Asked before handing another one over. On 2026-09-04 run 5 the router handed
 * back to an agent that was already mid-turn, the agent's next write scheduled
 * another router prompt, that found nothing to ask and handed back again:
 * nine turns and twenty-eight messages into one short interview, which the
 * organizer described, accurately, as being bombarded.
 *
 * Filters on BOTH conditions, per 0031's header — a superseded turn is closed
 * but may not have expired, and an abandoned one is expired but never closed.
 */
export async function hasOpenAgentTurn(db: pg.Pool, chatId: string): Promise<boolean> {
  const row = await db.query<{ n: string }>(
    `SELECT count(*)::text AS n
       FROM control_plane.interview_agent_turns
      WHERE chat_id = $1 AND closed_at IS NULL AND expires_at > now()`,
    [chatId],
  );
  return (row.rows[0]?.n ?? "0") !== "0";
}

/** Closes a chat's open turn, if it has one. */
export async function closeAgentTurn(db: pg.Pool, chatId: string): Promise<void> {
  await db.query(
    `UPDATE control_plane.interview_agent_turns
     SET closed_at = now()
     WHERE chat_id = $1 AND closed_at IS NULL`,
    [chatId],
  );
}

/**
 * Records an answer on behalf of the interviewer agent, for the chat whose
 * turn the router currently has open.
 *
 * Same write path and same rules as every other caller; what differs is only
 * how the session is found. The chat named here is matched against the turn
 * the router opened when it forwarded, inside the write transaction — see
 * lockSession's "agent" branch. A chat with no open turn resolves to no
 * session, so the write is refused the same way an unknown session is.
 *
 * FUTURE: replace the supplied chat id with gateway-injected trusted context
 * once the relay contract can carry it, and this entry point collapses back
 * into submitAnswerForChat.
 */
/** Marks a session as owing its organizer a router-drawn message. */
async function scheduleRouterPrompt(db: pg.Pool, sessionId: string): Promise<void> {
  await db.query(
    "UPDATE control_plane.intake_sessions SET router_prompt_due_at = now() WHERE id = $1",
    [sessionId],
  );
}

export async function submitAnswerForAgent(
  db: pg.Pool,
  chatId: string,
  questionId: string,
  optionId: string | "other" | null,
  otherText?: string,
  structuredData?: unknown,
  optionIds?: readonly string[],
): Promise<SubmitAnswerResult> {
  const result = await submitAnswerVia(
    db,
    { by: "agent", chatId },
    questionId, optionId, otherText, structuredData, optionIds,
  );
  // Hand the turn back to the router. It owns the keyboard — the agent cannot
  // draw one, because `clarify` needs the relay `prompt` op this connector
  // does not advertise. Without this the interview silently loses its buttons
  // for good the first time an organizer types instead of tapping.
  //
  // The floor is reclaimed here too, and for the same reason as sayForChat: an
  // agent recording an extracted answer well after its own first reply already
  // released the floor is exactly what a document with several answers in it
  // does. Scheduling alone is not enough — `sendNextStep`'s floor guard would
  // otherwise swallow the very next-question prompt this comment says must
  // never be lost.
  if (result.ok) {
    await markAwaitingMachine(db, chatId);
    await scheduleRouterPrompt(db, result.view.sessionId);
  }
  return result;
}

/**
 * Records an answer for whichever interview the given Telegram chat is
 * conducting — the Trip Bot router's entry point.
 *
 * The chat id is the credential (see SessionLocator). The router obtained it
 * from Telegram itself, so this needs no further identity check, and crucially
 * no session token: a tapped button carries only WHICH OPTION was chosen, and
 * which session that lands in is decided here, from the chat, in the same
 * transaction that writes the answer.
 */
/**
 * Applies a change to the router's UI state for the interview a chat is
 * conducting: a skipped optional question, or the organizer saying they are
 * finished.
 *
 * Same authority as every other chat-scoped write — the session comes from the
 * chat id the router read off its own authenticated Telegram connection, never
 * from anything the message said.
 */
async function updateUiStateForChat(
  db: pg.Pool,
  chatId: string,
  mutate: (ui: InterviewUiState) => InterviewUiState,
): Promise<GetSessionResult> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const session = await lockSession(client, { by: "chat", chatId });
    if (!session) { await client.query("ROLLBACK"); return { ok: false, reason: "NOT_FOUND" }; }
    if (session.state === "confirmed") { await client.query("ROLLBACK"); return { ok: false, reason: "NOT_FOUND" }; }

    const ui = mutate(parseUiState(session.ui_state, session.interpret_path === true));
    const newState = deriveSessionState(session.answers, INTAKE_QUESTIONS, ui, session.phase);
    await client.query(
      "UPDATE control_plane.intake_sessions SET ui_state = $1, state = $2, updated_at = now() WHERE id = $3",
      [serializeUiState(ui), newState, session.id],
    );
    await client.query("COMMIT");
    return {
      ok: true,
      view: buildSessionView(
        session.id, session.trip_id, newState, session.answers, ui,
        coerceLanguage(session.language) ?? DEFAULT_LANGUAGE,
      ),
    };
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { /* ignore */ }
    throw error;
  } finally {
    client.release();
  }
}

/**
 * The interviewer asks the router to put one optional question next.
 *
 * This is the pacing half of the router/agent split. The agent decides that
 * food is worth asking about now; the router draws the keyboard, because
 * `clarify` cannot. Nominating a question the organizer already answered is
 * allowed — that is how a correction gets re-offered.
 */
/**
 * The interviewer's one message for this turn, for the router to deliver.
 *
 * This is Track 4's `say`. The agent used to send prose straight down the
 * relay, which is how chain-of-thought, third-person narration about "the
 * router", and its own correction notes all reached organizers — every one of
 * those a prompt rule that failed live at least once. Routing the words
 * through here makes the agent the only voice and the router the only writer,
 * so nothing reaches Telegram that was not deliberately addressed to a person.
 *
 * One slot. A second call in the same turn REPLACES the first rather than
 * queueing behind it: the agent's latest thought is the one worth sending, and
 * a queue is the shape both bombardments had.
 */
/**
 * Marks the agent as having spoken properly in its current turn (0047).
 *
 * Called from the real speaking tools, never from the prose conversion — the
 * whole point is to tell the two apart. Silent when there is no open turn: an
 * agent speaking outside one has bigger problems than this flag.
 */
async function markAgentSpoke(db: pg.Pool, chatId: string): Promise<void> {
  await db.query(
    `UPDATE control_plane.interview_agent_turns
        SET agent_spoke_at = COALESCE(agent_spoke_at, now())
      WHERE chat_id = $1 AND closed_at IS NULL`,
    [chatId],
  );
}

/**
 * Whether the agent has already spoken through a real tool in this turn.
 *
 * The conversion of raw prose into a say consults this. Prose INSTEAD of
 * speaking is a message worth rescuing — that is why the conversion exists.
 * Prose AFTER speaking is the agent thinking out loud, and delivering it is how
 * an organizer gets told the assistant is "waiting for your answer" to a
 * question the router never sent.
 */
export async function agentAlreadySpokeThisTurn(db: pg.Pool, chatId: string): Promise<boolean> {
  const { rows } = await db.query<{ spoke: boolean }>(
    `SELECT agent_spoke_at IS NOT NULL AS spoke
       FROM control_plane.interview_agent_turns
      WHERE chat_id = $1 AND closed_at IS NULL
      ORDER BY opened_at DESC
      LIMIT 1`,
    [chatId],
  );
  return rows[0]?.spoke ?? false;
}

export async function sayForChat(
  db: pg.Pool,
  chatId: string,
  text: string,
): Promise<GetSessionResult> {
  const trimmed = text.trim();
  if (trimmed.length === 0) return { ok: false, reason: "NOT_FOUND" };
  // The agent explicitly choosing to speak is itself the reason the floor is
  // ours, regardless of what it was a moment ago. Found live on 2026-09-05: a
  // document upload got an immediate "reading it now" reply — floor correctly
  // released to the organizer afterward — and then, ~100 seconds later, once
  // extraction had actually finished, the agent's own completion message sat
  // in ui_state UNDELIVERED for the rest of the session. `sendNextStep`'s very
  // first check is `awaiting === "person"` — return immediately, no send at
  // all — and nothing there was going to flip it back, because the only thing
  // that ever did was the ORGANIZER's next message. The floor was built to
  // stop the ROUTER inserting itself uninvited once someone has already
  // replied; it was never meant to silence the agent's own second, deliberate
  // word about the same turn it is still actively working through.
  await markAwaitingMachine(db, chatId);
  const result = await updateUiStateForChat(db, chatId, (ui) => ({ ...ui, pendingSay: trimmed }));
  if (result.ok) {
    await scheduleRouterPrompt(db, result.view.sessionId);
    await markAgentSpoke(db, chatId);
  }
  return result;
}

/**
 * Fills in every question whose answer can be worked out from what is already
 * recorded.
 *
 * Called after each write, before the phase is advanced, so a derived answer
 * counts toward "are the optional questions done" exactly like a typed one.
 * Silent by design: the organizer is not told that a question was skipped,
 * because from their side it was never a question.
 *
 * Conservative throughout — a derivation returning null leaves the question
 * askable, and an already-answered question is never overwritten. Something
 * the organizer actually said always outranks something we inferred.
 */
export async function applyDerivationsForChat(db: pg.Pool, chatId: string): Promise<string[]> {
  const current = await answersForChat(db, chatId);
  if (!current) return [];

  const derived: string[] = [];
  for (const question of INTAKE_QUESTIONS) {
    if (!question.derive) continue;
    if (current.answers[question.id] !== undefined) continue;
    if (isSkipped(current.ui, question.id)) continue;
    const value = question.derive(current.answers);
    if (value === null) continue;
    const result = await submitAnswerVia(db, { by: "chat", chatId }, question.id, null, value);
    if (result.ok) derived.push(question.id);
  }
  return derived;
}

/**
 * Moves the session to the phase its answers now put it in, and records the
 * entry action owed.
 *
 * Called after every write. Doing nothing when the phase has not changed is
 * the whole point: an entry action fires on the TRANSITION, so the boundary
 * message and the recap are each shown once without a flag per message. Run 2's
 * recap re-fired on every subsequent write precisely because there was no
 * transition to hang it on.
 */
export async function advancePhaseForChat(
  db: pg.Pool,
  chatId: string,
): Promise<{ from: InterviewPhase; to: InterviewPhase } | null> {
  const current = await getSessionForChat(db, chatId);
  if (!current.ok) return null;
  const from = current.view.phase;
  if (from === "confirmed") return null;

  // Anything derivable is filled in first, so it counts toward "the optional
  // questions are done" exactly like an answer the organizer gave.
  await applyDerivationsForChat(db, chatId);

  const answers = await answersForChat(db, chatId);
  if (!answers) return null;

  // Run to a fixpoint, not a single step. One event can legitimately cross two
  // boundaries: recording the last required answer AND asking to finish should
  // land on `recap`, not stop at `optional` because only one transition was
  // applied. Stopping short is what left "that's everything" reporting
  // `interviewing`, with no recap to show.
  //
  // Bounded by the number of phases, so a transition pair that disagreed with
  // each other could never spin here.
  let to: InterviewPhase = from;
  for (let step = 0; step < INTERVIEW_PHASES.length; step += 1) {
    const next = nextPhase(to, answers.answers, INTAKE_QUESTIONS, answers.ui);
    if (next === to) break;
    to = next;
  }
  if (to === from) return null;

  await db.query(
    `UPDATE control_plane.intake_sessions
        SET phase = $2, state = $3
      WHERE telegram_chat_id = $1 AND state <> 'confirmed' AND expired_at IS NULL`,
    [chatId, to, stateForPhase(to)],
  );
  await updateUiStateForChat(db, chatId, (ui) => ({ ...ui, pendingEntry: to }));
  await scheduleRouterPrompt(db, current.view.sessionId);
  return { from, to };
}

/** Reads just the answers and ui_state, for the phase machine. */
export async function answersForChat(
  db: pg.Pool,
  chatId: string,
): Promise<{ answers: AnswerStore; ui: InterviewUiState } | null> {
  const row = await db.query<{ answers: AnswerStore; ui_state: unknown; interpret_path: boolean | null }>(
    `SELECT answers, ui_state, interpret_path FROM control_plane.intake_sessions
      WHERE telegram_chat_id = $1 AND state <> 'confirmed' AND expired_at IS NULL`,
    [chatId],
  );
  const [session] = row.rows;
  if (!session) return null;
  return { answers: session.answers, ui: parseUiState(session.ui_state, session.interpret_path === true) };
}

/** Marks an entry action as performed, so the router does not repeat it. */
export async function clearPendingEntryForChat(db: pg.Pool, chatId: string): Promise<void> {
  await updateUiStateForChat(db, chatId, (ui) => {
    const next = { ...ui };
    delete next.pendingEntry;
    return next;
  });
}

/**
 * The organizer did something after the document offer, so the opening is over.
 *
 * Any signal counts — sending the document, declining it, or simply typing.
 * Without this an organizer who taps past the offer and says nothing would sit
 * in `opening` forever, since no answer has been recorded to move them on.
 */
export async function markOpeningDoneForChat(db: pg.Pool, chatId: string): Promise<void> {
  await updateUiStateForChat(db, chatId, (ui) => ({ ...ui, openingDone: true }));
  await advancePhaseForChat(db, chatId);
}

/** Clears the delivered message so the router does not send it twice. */
export async function clearPendingSayForChat(db: pg.Pool, chatId: string): Promise<void> {
  await updateUiStateForChat(db, chatId, (ui) => {
    const next = { ...ui };
    delete next.pendingSay;
    return next;
  });
}

export async function nominateQuestionForChat(
  db: pg.Pool,
  chatId: string,
  questionId: string,
  text?: string,
): Promise<GetSessionResult> {
  const question = INTAKE_QUESTIONS.find((q) => q.id === questionId);
  if (!question) return { ok: false, reason: "NOT_FOUND" };

  // The router already asks this on its own (Track 8) — there is exactly one
  // path that ever puts a router-owned question in front of the organizer,
  // and this is not it. Refusing here, rather than letting the nomination
  // through, is what keeps that a fact rather than a convention: two
  // independent decisions to ask the same fixed-choice question is exactly
  // the class of duplicate-ask bug this session kept finding.
  if (question.routerOwned) return { ok: false, reason: "ROUTER_OWNED" };

  // A question that does not exist for this interview (its switch is off, or it is a group question on a one-person
  // trip) is not nominated, however the agent came to name it.
  const held = await answersForChat(db, chatId);
  if (held && !questionOffered(question, held.answers, held.ui)) return { ok: false, reason: "NOT_FOUND" };

  // Never put a question the record already answers. Run 7: a tapped
  // `bot_gender` was asked again in prose, and a destination the document had
  // supplied was asked for outright. The interviewer's picture of the record is
  // a snapshot in its context; this is a read. Refusing here is kinder than
  // drawing it, because the organizer would have no way to know they were
  // answering something twice.
  const existing = await answersForChat(db, chatId);
  const nominated = INTAKE_QUESTIONS.find((q) => q.id === questionId);
  if (existing && (nominated ? isAnswered(nominated, existing.answers) : existing.answers[questionId] !== undefined)) {
    return { ok: false, reason: "ALREADY_ANSWERED" };
  }

  const explicitPhrasing = text?.trim();
  const result = await updateUiStateForChat(db, chatId, (ui) => {
    // Fold in a `say_for_chat` that has not been delivered yet, rather than
    // leaving it to go out as its own message. Raised live on 2026-09-05:
    // "the agent was ahead asked and then the router came in" — the agent
    // said something (queued, undelivered) and, moments later in the same
    // breath, nominated the question — and the two were sent as SEPARATE
    // messages, the agent's prose first, the router's buttoned render
    // second. If `pendingSay` had already been delivered by the time this
    // runs, it is already cleared and there is nothing to fold — a real
    // gap in time between the two is exactly when two separate messages is
    // the right call, which is what the floor-reclaim fix exists to allow.
    // This only catches the rapid, same-breath case.
    const lead = ui.pendingSay?.trim();
    const phrasing = lead && explicitPhrasing
      ? `${lead}\n\n${explicitPhrasing}`
      : lead ?? explicitPhrasing;
    return {
      ...ui,
      pendingAsk: questionId,
      pendingSay: undefined,
      // The agent's own wording, when it supplied one (or the lead-in that
      // would otherwise have gone out separately). Without either the router
      // falls back to intake-copy.ts — correct, localised, and robotic.
      ...(phrasing ? { pendingAskText: phrasing } : { pendingAskText: undefined }),
      // Nominating a question the organizer previously skipped un-skips it:
      // asking for it explicitly is a clearer signal than the earlier decline.
      ...(ui.skipped ? { skipped: ui.skipped.filter((id) => id !== questionId) } : {}),
      // And it is not a finished interview any more.
      finishRequested: false,
    };
  });
  // Nominating a question is the agent choosing, right now, to speak — the
  // same reclaim as sayForChat and submitAnswerForAgent, for the same reason.
  if (result.ok) {
    await markAwaitingMachine(db, chatId);
    await scheduleRouterPrompt(db, result.view.sessionId);
    await markAgentSpoke(db, chatId);
  }
  await advancePhaseForChat(db, chatId);
  return result;
}

/** `recap:doc:<interpretation id>` or `recap:doc:<id>:asked` — see `InterviewUiState.recapMarker`. */
const DOCUMENT_RECAP_MARKER = /^recap:doc:[A-Za-z0-9_-]{1,80}(:asked)?$/;

/** Marks the document recap just sent as what the organizer's next message may be about (#413). */
export async function markDocumentRecap(db: pg.Pool, chatId: string, marker: string): Promise<void> {
  if (!DOCUMENT_RECAP_MARKER.test(marker)) return;
  await updateUiStateForChat(db, chatId, (ui) => ({ ...ui, recapMarker: marker })).catch(() => undefined);
}

/** The next message was read, or the organizer tapped an answer: the recap is no longer what they are replying to. */
export async function clearDocumentRecap(db: pg.Pool, chatId: string): Promise<void> {
  // Most taps and messages carry no marker: look before writing.
  const marked = await db.query(
    `SELECT 1 FROM control_plane.intake_sessions
      WHERE telegram_chat_id = $1 AND state <> 'confirmed' AND expired_at IS NULL AND ui_state ? 'recap_marker'`,
    [chatId],
  ).catch(() => null);
  if (!marked || marked.rowCount === 0) return;
  await updateUiStateForChat(db, chatId, (ui) => {
    if (!ui.recapMarker) return ui;
    const { recapMarker: _done, ...rest } = ui;
    return rest;
  }).catch(() => undefined);
}

/** At most this many failed bursts are kept, and at most this many characters between them (AC-7). */
export const READER_KEPT_MAX_BURSTS = 5;
export const READER_KEPT_MAX_CHARS = 4000;

/**
 * `kept` with one more failed burst on the end, within the bounds: oldest dropped first, and a single burst longer
 * than the whole allowance cut to it (its start kept) rather than dropped, so the newest words are never lost
 * outright. Nothing typed is nothing to keep. Pure.
 */
export function appendKeptReaderText(kept: readonly string[], text: string): string[] {
  const added = text.trim();
  if (!added) return [...kept];
  const next = [...kept, added.slice(0, READER_KEPT_MAX_CHARS)];
  const total = () => next.reduce((sum, entry) => sum + entry.length, 0);
  while (next.length > READER_KEPT_MAX_BURSTS || (total() > READER_KEPT_MAX_CHARS && next.length > 1)) next.shift();
  return next;
}

/** What failed reads of this session left, oldest first; empty when none. Never log what it returns. */
export async function keptReaderTextForChat(db: pg.Pool, chatId: string): Promise<string[]> {
  const row = await db.query<{ ui_state: unknown }>(
    `SELECT ui_state FROM control_plane.intake_sessions
      WHERE telegram_chat_id = $1 AND state <> 'confirmed' AND expired_at IS NULL AND ui_state ? 'reader_kept'
      ORDER BY created_at DESC LIMIT 1`,
    [chatId],
  ).catch(() => null);
  const ui = row?.rows[0] ? parseUiState(row.rows[0].ui_state) : null;
  return ui?.readerKept ?? [];
}

/** What to say after a failed read: the first two failures say `readerDown`, the third `readerStillDown`, the rest nothing. */
export type ReaderFaultAction = "readerDown" | "readerStillDown" | "silent";

/**
 * A read failed: keep what was typed, count it, and say what to tell the person - all in one locked write, so two
 * failures racing cannot both be "the third". The count and the told-once flag live in `ui_state` beside the kept
 * text (no migration). Null when the session is gone.
 */
export async function recordReaderFaultForChat(
  db: pg.Pool,
  chatId: string,
  typed: string,
): Promise<{ action: ReaderFaultAction; failures: number } | null> {
  let outcome: { action: ReaderFaultAction; failures: number } | null = null;
  const written = await updateUiStateForChat(db, chatId, (ui) => {
    const failures = (ui.readerFailures ?? 0) + 1;
    const action: ReaderFaultAction = failures <= 2 ? "readerDown" : ui.readerStillDownTold ? "silent" : "readerStillDown";
    outcome = { action, failures };
    return {
      ...ui,
      readerKept: appendKeptReaderText(ui.readerKept ?? [], typed),
      readerFailures: failures,
      ...(action === "readerStillDown" || ui.readerStillDownTold ? { readerStillDownTold: true } : {}),
    };
  }).catch(() => null);
  return written && written.ok ? outcome : null;
}

/** A read succeeded: the kept text has been read, and the reader has not failed. Looks before it writes, as most reads have nothing to clear. */
export async function clearReaderFaultForChat(db: pg.Pool, chatId: string): Promise<void> {
  const marked = await db.query(
    `SELECT 1 FROM control_plane.intake_sessions
      WHERE telegram_chat_id = $1 AND state <> 'confirmed' AND expired_at IS NULL
        AND (ui_state ? 'reader_kept' OR ui_state ? 'reader_failures' OR ui_state ? 'reader_still_down_told')`,
    [chatId],
  ).catch(() => null);
  if (!marked || marked.rowCount === 0) return;
  await updateUiStateForChat(db, chatId, (ui) => {
    const { readerKept: _kept, readerFailures: _failures, readerStillDownTold: _told, ...rest } = ui;
    return rest;
  }).catch(() => undefined);
}

/** Records what the router just sent, so it will not send the same thing again. */
export async function recordLastPromptForChat(
  db: pg.Pool,
  chatId: string,
  key: string,
): Promise<void> {
  await updateUiStateForChat(db, chatId, (ui) => ({ ...ui, lastPrompt: key }));
}

/**
 * Notes the flight designators in a message the organizer typed, BEFORE the
 * reader's proposals are applied, so a flight the reader leaves out is still
 * known to the interview. Returns the designators this message carried.
 *
 * Records nothing about the trip — only that these were said. The phase is
 * re-evaluated because a flight typed while the summary is up reopens the
 * questions (`nextPhase`).
 */
export async function noteTypedFlightsForChat(
  db: pg.Pool,
  chatId: string,
  text: string,
): Promise<string[]> {
  // A code the held stays already carry as their confirmation is that booking's
  // reference, not a flight, however it is worded (#667). Equality only.
  const held = await answersForChat(db, chatId);
  const stays = held ? stayConfirmations(held.answers) : new Set<string>();
  const found = flightDesignatorsIn(text).filter((d) => !stays.has(d));
  if (found.length === 0) return [];
  await updateUiStateForChat(db, chatId, (ui) => ({
    ...ui,
    typedFlights: [...new Set([...(ui.typedFlights ?? []), ...found])].slice(-40),
  }));
  await advancePhaseForChat(db, chatId);
  return found;
}

/** Records that the organizer has been asked about these flights, so it is never asked twice. */
export async function markFlightsAskedForChat(
  db: pg.Pool,
  chatId: string,
  designators: readonly string[],
): Promise<void> {
  await updateUiStateForChat(db, chatId, (ui) => ({
    ...ui,
    flightsAsked: [...new Set([...(ui.flightsAsked ?? []), ...designators])].slice(-40),
  }));
}

/** Records that the rental-car question has been put to the organizer, so it is never asked twice. */
export async function markCarAskedForChat(db: pg.Pool, chatId: string): Promise<void> {
  await updateUiStateForChat(db, chatId, (ui) => ({ ...ui, carAsked: true }));
}

/** Records that the "essentials done" choice has been shown, so it is shown once. */
export async function markOfferedMoreForChat(db: pg.Pool, chatId: string): Promise<void> {
  await updateUiStateForChat(db, chatId, (ui) => ({ ...ui, offeredMore: true }));
}

/**
 * The organizer asks for more questions themselves.
 *
 * Nominates the next optional question they have neither answered nor skipped
 * — the deterministic counterpart to the interviewer choosing one, and the
 * reason a fumbled nomination can no longer strand anybody.
 */
export async function askForMoreForChat(db: pg.Pool, chatId: string): Promise<GetSessionResult> {
  const current = await getSessionForChat(db, chatId);
  if (!current.ok) return current;
  const next = current.view.optionalRemaining[0];
  if (!next) return setFinishRequestedForChat(db, chatId, true);
  return nominateQuestionForChat(db, chatId, next.id);
}

/** Clears a nomination once the router has actually asked it. */
export async function clearPendingAskForChat(db: pg.Pool, chatId: string): Promise<void> {
  await updateUiStateForChat(db, chatId, (ui) => {
    const next = { ...ui };
    delete next.pendingAsk;
    // The agent's wording belongs to the nomination it was written for. Leaving
    // it behind would put a sentence about dietary requirements above a
    // timezone question the next time the router fell back to its own copy.
    delete next.pendingAskText;
    return next;
  });
}

/**
 * Records the language the interview is being conducted in.
 *
 * Reported by the interviewer, because it is the only side that can read what
 * the organizer wrote. Everything the ROUTER draws — buttons, questions, the
 * recap, the file acknowledgement — is rendered from this; before it existed
 * a Hebrew interview got English buttons and an English confirmation screen.
 *
 * An unrecognised value is refused rather than stored: a language the router
 * cannot draw would silently fall back to English at render time anyway, and
 * storing it would make that look like a translation bug rather than a missing
 * translation.
 */
export async function setLanguageForChat(
  db: pg.Pool,
  chatId: string,
  rawLanguage: string,
): Promise<GetSessionResult> {
  const language = coerceLanguage(rawLanguage);
  if (!language) return { ok: false, reason: "NOT_FOUND" };

  const updated = await db.query<{ id: string }>(
    `UPDATE control_plane.intake_sessions
        SET language = $1, updated_at = now()
      WHERE telegram_chat_id = $2 AND state <> 'confirmed' AND expired_at IS NULL
      RETURNING id`,
    [language, chatId],
  );
  if (updated.rows.length === 0) return { ok: false, reason: "NOT_FOUND" };
  return getSessionForChat(db, chatId);
}

/** Records that the organizer declined an optional question, so it is not asked again. */
export async function skipQuestionForChat(
  db: pg.Pool,
  chatId: string,
  questionId: string,
): Promise<GetSessionResult> {
  const question = INTAKE_QUESTIONS.find((q) => q.id === questionId);
  // Refusing to skip a required question here rather than trusting the caller:
  // a skipped required question would derive to awaiting_confirmation and then
  // fail at confirm with NOT_ALL_REQUIRED_ANSWERED, which reads to the
  // organizer as the interview breaking at the last step.
  if (!question || question.required) return { ok: false, reason: "NOT_FOUND" };
  const result = await updateUiStateForChat(db, chatId, (ui) => {
    const { multiPending, ...rest } = ui;
    return withoutSuggestion({
      ...(multiPending === questionId ? rest : ui),
      skipped: [...new Set([...(ui.skipped ?? []), questionId])],
    }, questionId);
  });
  return result;
}

/** Keeps a document's unsure answers for the router to ask about. Merges. */
export async function saveSuggestionsForChat(
  db: pg.Pool,
  chatId: string,
  suggestions: Record<string, SuggestedAnswer>,
): Promise<GetSessionResult> {
  return updateUiStateForChat(db, chatId, (ui) => ({ ...ui, suggestions: { ...(ui.suggestions ?? {}), ...suggestions } }));
}

/** "No": the question is asked plainly from here on. */
export async function dismissSuggestionForChat(db: pg.Pool, chatId: string, questionId: string): Promise<GetSessionResult> {
  return updateUiStateForChat(db, chatId, (ui) => withoutSuggestion(ui, questionId));
}

/**
 * A suggestion as the answer it would record, or null if it no longer
 * validates — a question whose options changed since it was stored is asked
 * plainly rather than offered something it would refuse.
 */
export function suggestionAnswer(questionId: string, suggestion: SuggestedAnswer): IntakeAnswer | null {
  const validated = validateAnswer(
    questionId, suggestion.optionId, suggestion.otherText, INTAKE_QUESTIONS,
    suggestion.structuredData, suggestion.optionIds,
  );
  return validated.ok ? validated.answer : null;
}

/** How a suggestion reads to the organizer: the recap's own rendering of it. */
export function suggestionLabel(questionId: string, suggestion: SuggestedAnswer, language: Language = DEFAULT_LANGUAGE): string | null {
  const answer = suggestionAnswer(questionId, suggestion);
  if (!answer) return null;
  return buildRecap({ [questionId]: answer }, INTAKE_QUESTIONS, language)[0]?.answerLabel ?? null;
}

/**
 * The organizer says they are done answering, or wants to carry on after all.
 *
 * `false` is what makes "Keep planning" mean something: before this it printed
 * a sentence and left the session exactly where it was, so the recap came
 * straight back on the next answer.
 */
export async function setFinishRequestedForChat(
  db: pg.Pool,
  chatId: string,
  finishRequested: boolean,
  { schedulePrompt = false }: { schedulePrompt?: boolean } = {},
): Promise<GetSessionResult> {
  const result = await updateUiStateForChat(db, chatId, (ui) => {
    const next: InterviewUiState = { ...ui };
    if (finishRequested) {
      next.finishRequested = true;
      // A nomination the organizer never got to is not worth re-raising once
      // they have said they are done.
      delete next.pendingAsk;
    } else {
      delete next.finishRequested;
    }
    return next;
  });
  // The router already sends its own next step when a BUTTON caused this — and
  // by the time it runs, applyDecision's own top-of-turn call has already put
  // the floor back with the machine, so nothing extra is needed there. An
  // agent asking for the summary (show_summary_for_chat) has no such
  // follow-up: it is calling this directly from its own HTTP route, outside
  // the dispatch pipeline entirely, so it has to reclaim the floor itself —
  // exactly the sayForChat / submitAnswerForAgent pattern.
  if (result.ok && schedulePrompt) {
    await markAwaitingMachine(db, chatId);
    await scheduleRouterPrompt(db, result.view.sessionId);
  }
  // `optional -> recap` on finish, `recap -> optional` on Keep planning. Both
  // directions of the one two-way door in the machine, and the reason run 6's
  // organizer could type approval at a session with no path to it: nothing
  // moved when they asked to finish.
  const moved = await advancePhaseForChat(db, chatId);
  if (moved) return await getSessionForChat(db, chatId);
  return result;
}

/**
 * Toggles one option of a multi-select question, and returns the whole
 * resulting set.
 *
 * A multi_choice tap carries one option but the answer is the set, so each tap
 * rewrites the full selection. `none` is exclusive on purpose: "None of these"
 * alongside "Vegan" is not a preference anyone holds, and letting both stand
 * would hand the trip assistant a contradiction to reason about.
 */
export async function toggleMultiChoiceForChat(
  db: pg.Pool,
  chatId: string,
  questionId: string,
  optionId: string,
): Promise<SubmitAnswerResult> {
  const question = INTAKE_QUESTIONS.find((q) => q.id === questionId);
  if (!question || question.type !== "multi_choice") return { ok: false, reason: "UNKNOWN_QUESTION" };
  if (!question.options?.some((o) => o.id === optionId)) return { ok: false, reason: "UNKNOWN_OPTION" };

  const current = await getSessionForChat(db, chatId);
  if (!current.ok) return { ok: false, reason: "NOT_FOUND" };
  const existing = selectedOptionIds(current.view, questionId);

  let next: string[];
  if (existing.includes(optionId)) next = existing.filter((id) => id !== optionId);
  else if (optionId === EXCLUSIVE_OPTION_ID) next = [EXCLUSIVE_OPTION_ID];
  else next = [...existing.filter((id) => id !== EXCLUSIVE_OPTION_ID), optionId];

  // Deliberately NOT `submitAnswerForChat`: that advances the phase, and a tick
  // mid-selection is exactly the moment the interview must not move.
  return submitAnswerVia(db, { by: "chat", chatId }, questionId, null, undefined, undefined, next, true);
}

/**
 * Starts the free-text half of a choice's Other path.
 *
 * This is persisted rather than held in the poller: a Telegram update can be
 * delivered after a process restart, and the next message must still belong to
 * the tapped question rather than being sent to the interviewer as prose.
 */
export async function beginOtherAnswerForChat(
  db: pg.Pool,
  chatId: string,
  questionId: string,
): Promise<GetSessionResult> {
  const question = INTAKE_QUESTIONS.find((q) => q.id === questionId);
  if (!question?.allowsOther || question.type !== "choice") return { ok: false, reason: "NOT_FOUND" };
  // A new Other tap is a new try: the once-only refusal starts over.
  return updateUiStateForChat(db, chatId, (ui) => {
    const { otherRefused: _drop, ...rest } = ui;
    return { ...rest, otherPending: questionId };
  });
}

/**
 * The Other text for `questionId` was refused once. Remembered so the second try is recorded as typed
 * (`otherRefusedOnce`); written only while that question's Other is still pending.
 */
export async function markOtherRefusedForChat(db: pg.Pool, chatId: string, questionId: string): Promise<GetSessionResult> {
  return updateUiStateForChat(db, chatId, (ui) => (ui.otherPending === questionId ? { ...ui, otherRefused: questionId } : ui));
}

/** Records the literal text requested by an Other button, only for that button. */
export async function submitPendingOtherForChat(
  db: pg.Pool,
  chatId: string,
  text: string,
): Promise<SubmitAnswerResult> {
  const current = await getSessionForChat(db, chatId);
  const questionId = current.ok ? current.view.otherPending?.id : null;
  if (!questionId) return { ok: false, reason: "NOT_FOUND" };
  return submitAnswerForChat(db, chatId, questionId, "other", text);
}

/**
 * `Done` on a multi-select: the set on screen is the answer.
 *
 * Nothing new is recorded — every tick already wrote itself — so this only ends
 * the ticking, which is what makes the question answered and lets the interview
 * move on.
 */
export async function finalizeMultiChoiceForChat(
  db: pg.Pool,
  chatId: string,
  questionId: string,
): Promise<GetSessionResult> {
  const cleared = await updateUiStateForChat(db, chatId, (ui) =>
    ui.multiPending === questionId ? (({ multiPending: _drop, ...rest }) => rest)(ui) : ui,
  );
  if (!cleared.ok) return cleared;
  // The phase advance every other answer gets from `submitAnswerForChat`. The
  // last required answer ends `essentials`, and on a multi-select that answer
  // is finished HERE, not at the first tick.
  const moved = await advancePhaseForChat(db, chatId);
  return moved ? await getSessionForChat(db, chatId) : cleared;
}

/** The option ids currently recorded for a multi-select question. */
export function selectedOptionIds(view: SessionView, questionId: string): string[] {
  return [...(view.selections[questionId] ?? [])];
}

/** "None of these" — the one option that cannot coexist with the others. */
export const EXCLUSIVE_OPTION_ID = "none";

export async function submitAnswerForChat(
  db: pg.Pool,
  chatId: string,
  questionId: string,
  optionId: string | "other" | null,
  otherText?: string,
  structuredData?: unknown,
  optionIds?: readonly string[],
  precondition?: AnswerPrecondition,
): Promise<SubmitAnswerResult> {
  const result = await submitAnswerVia(
    db,
    { by: "chat", chatId },
    questionId, optionId, otherText, structuredData, optionIds,
    false, precondition,
  );
  // A recorded answer is the main thing that can move the interview on — the
  // last required one ends `essentials`, the last optional one ends `optional`.
  // Advancing here rather than in the caller means every writer gets it, which
  // is what run 6 needed: an answer arriving from the AGENT has to be able to
  // finish the interview, not just an answer arriving from a button.
  if (result.ok) {
    const moved = await advancePhaseForChat(db, chatId);
    if (moved) return await getSessionForChat(db, chatId) as SubmitAnswerResult;
  }
  return result;
}

async function submitAnswerVia(
  db: pg.Pool,
  locator: SessionLocator,
  questionId: string,
  optionId: string | "other" | null,
  otherText?: string,
  structuredData?: unknown,
  optionIds?: readonly string[],
  /** A tick on a multi-select keyboard, not a finished answer. */
  ticking = false,
  precondition?: AnswerPrecondition,
): Promise<SubmitAnswerResult> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");

    const session = await lockSession(client, locator);
    if (!session) { await client.query("ROLLBACK"); return { ok: false, reason: "NOT_FOUND" }; }
    if (session.state === "confirmed") { await client.query("ROLLBACK"); return { ok: false, reason: "SESSION_CONFIRMED" }; }
    // Checked under the row lock, so nothing can change the answer between this
    // comparison and the write below.
    if (precondition && canonical(session.answers[questionId]) !== canonical(precondition.held)) {
      await client.query("ROLLBACK");
      return { ok: false, reason: "STALE_ANSWER" };
    }

    const validation = validateAnswer(questionId, optionId, otherText, INTAKE_QUESTIONS, structuredData, optionIds, { answers: session.answers });
    if (!validation.ok) {
      await client.query("ROLLBACK");
      return { ok: false, reason: validation.reason, ...(validation.detail ? { detail: validation.detail } : {}) };
    }

    const updatedAnswers = canonicalized({ ...session.answers, [questionId]: validation.answer });
    const stored = parseUiState(session.ui_state, session.interpret_path === true);
    // Ticking keeps the question current; anything else is a finished answer,
    // and a finished answer on the question being ticked ends the ticking.
    // Any answer to a question, a tick included, is the organizer answering it
    // themselves — a suggestion for it has nothing left to ask.
    const withoutOther = stored.otherPending === questionId || stored.otherRefused === questionId
      ? (({ otherPending: _drop, otherRefused: _refused, ...rest }) => rest)(stored)
      : stored;
    const ui: InterviewUiState = withoutSuggestion(ticking
      ? { ...withoutOther, multiPending: questionId }
      : withoutOther.multiPending === undefined
        ? withoutOther
        : (({ multiPending: _drop, ...rest }) => rest)(withoutOther), questionId);
    const newState = deriveSessionState(updatedAnswers, INTAKE_QUESTIONS, ui, session.phase);

    await client.query(
      "UPDATE control_plane.intake_sessions SET answers = $1, state = $2, ui_state = $3::jsonb, updated_at = now() WHERE id = $4",
      [JSON.stringify(updatedAnswers), newState, serializeUiState(ui), session.id],
    );

    await client.query("COMMIT");

    return {
      ok: true,
      view: buildSessionView(
        session.id, session.trip_id, newState, updatedAnswers, ui,
        coerceLanguage(session.language) ?? DEFAULT_LANGUAGE,
      ),
    };
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { /* ignore */ }
    throw error;
  } finally {
    client.release();
  }
}

export type ApplyPendingChangeResult =
  | { ok: true; view: SessionView; questions: string[] }
  | {
      ok: false;
      reason:
        | "NOT_FOUND"
        | "SESSION_CONFIRMED"
        | "WRONG_SESSION"
        | "NOT_PENDING"
        | "ALREADY_APPLIED"
        | "BLOCKED"
        | "STALE"
        /** The draft is not the version the person confirmed: a follow-up merged into it since. */
        | "UPDATED"
        | "INVALID";
      detail?: string;
    };

/**
 * Applies a waiting typed change (#206) — ONE transaction, all or nothing.
 *
 * The draft carries `base` (the held answer of each question it touches, as it
 * was when the organizer was shown the change) and `result` (the validated
 * answer that was shown). Applying is a compare-and-swap from one to the other,
 * under the session's row lock and the draft's own:
 *
 *  - the draft must be `pending` and belong to THIS chat's live session — the
 *    draft id arrives in a button's callback data, which proves nothing about
 *    who tapped it;
 *  - every touched question must still hold exactly what was shown as `base`;
 *    otherwise nothing is written (`STALE`) and the caller rebuilds the change
 *    against what is held now and shows it again;
 *  - each `result` is validated once more, the writer's own gate;
 *  - a draft with an open reference or a conflict cannot be applied (`BLOCKED`).
 * A change touching two questions is applied together or not at all. A second
 * tap finds the draft applied and says so (`ALREADY_APPLIED`), writing nothing.
 *
 * The model is never called here: what is committed is the stored result, not a
 * fresh reading of the words that produced it.
 */
export async function applyPendingChangeForChat(
  db: pg.Pool,
  chatId: string,
  draftId: string,
  /**
   * The digest of the version the person was looking at (`draftDigest`). Compared
   * under the lock, so a follow-up merged in between can never be applied by an
   * older Yes. Omitted only by a caller that has just read the draft itself.
   */
  expectedDigest?: string,
): Promise<ApplyPendingChangeResult> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const session = await lockSession(client, { by: "chat", chatId });
    if (!session) { await client.query("ROLLBACK"); return { ok: false, reason: "NOT_FOUND" }; }
    if (session.state === "confirmed") { await client.query("ROLLBACK"); return { ok: false, reason: "SESSION_CONFIRMED" }; }

    const found = await client.query<{
      id: string;
      session_id: string;
      status: string;
      base: Record<string, unknown>;
      ops: Op[];
      result: Record<string, IntakeAnswer>;
      preview: Line[];
      unresolved: unknown[];
      blocked: unknown[];
    }>(
      `SELECT id, session_id, status, base, ops, result, preview, unresolved, blocked
         FROM control_plane.intake_pending_changes WHERE id = $1 FOR UPDATE`,
      [draftId],
    );
    const draft = found.rows[0];
    if (!draft) { await client.query("ROLLBACK"); return { ok: false, reason: "NOT_FOUND" }; }
    if (draft.session_id !== session.id) { await client.query("ROLLBACK"); return { ok: false, reason: "WRONG_SESSION" }; }
    if (draft.status === "applied") { await client.query("ROLLBACK"); return { ok: false, reason: "ALREADY_APPLIED" }; }
    if (draft.status !== "pending") { await client.query("ROLLBACK"); return { ok: false, reason: "NOT_PENDING" }; }

    if (expectedDigest !== undefined && expectedDigest !== draftDigest(draft)) {
      await client.query("ROLLBACK");
      return { ok: false, reason: "UPDATED" };
    }

    const questionIds = Object.keys(draft.result ?? {});
    if (questionIds.length === 0 || draft.unresolved.length > 0 || draft.blocked.length > 0) {
      await client.query("ROLLBACK");
      return { ok: false, reason: "BLOCKED" };
    }
    for (const questionId of questionIds) {
      if (canonical(session.answers[questionId] ?? null) !== canonical(draft.base?.[questionId] ?? null)) {
        await client.query("ROLLBACK");
        return { ok: false, reason: "STALE", detail: questionId };
      }
    }

    // The warnings on a preview (a confirmed booking a removal leaves behind, a
    // dietary scope that would name nobody, an organizer who would un-match) are
    // computed from answers this change does not touch, so `base` does not cover
    // them. They are recomputed HERE, from the answers as they are now: if they
    // differ from what the person was shown, nothing is applied and the caller
    // shows the current preview.
    const fresh = applyOps(session.answers, draft.ops);
    if (fresh.ok && canonical(warningLines(fresh.preview)) !== canonical(warningLines(draft.preview))) {
      await client.query("ROLLBACK");
      return { ok: false, reason: "UPDATED" };
    }

    const written: AnswerStore = {};
    for (const questionId of questionIds) {
      const shown = draft.result[questionId]!;
      if (shown.kind !== "structured") { await client.query("ROLLBACK"); return { ok: false, reason: "INVALID", detail: questionId }; }
      const checked = validateAnswer(questionId, null, null, INTAKE_QUESTIONS, shown.data);
      if (!checked.ok) {
        await client.query("ROLLBACK");
        return { ok: false, reason: "INVALID", detail: `${questionId}: ${checked.reason}` };
      }
      written[questionId] = checked.answer;
    }

    const updatedAnswers = canonicalized({ ...session.answers, ...written });
    const ui = questionIds.reduce((u, questionId) => withoutSuggestion(u, questionId), parseUiState(session.ui_state, session.interpret_path === true));
    const newState = deriveSessionState(updatedAnswers, INTAKE_QUESTIONS, ui, session.phase);
    await client.query(
      "UPDATE control_plane.intake_sessions SET answers = $1, state = $2, ui_state = $3::jsonb, updated_at = now() WHERE id = $4",
      [JSON.stringify(updatedAnswers), newState, serializeUiState(ui), session.id],
    );
    await client.query(
      `UPDATE control_plane.intake_pending_changes
          SET status = 'applied', resolved_at = now(), resolved_by = 'organizer', updated_at = now()
        WHERE id = $1`,
      [draft.id],
    );
    await client.query("COMMIT");

    // Advancing the phase is its own step, as it is for every other writer.
    await advancePhaseForChat(db, chatId);
    const view = await getSessionForChat(db, chatId);
    if (!view.ok) return { ok: false, reason: "NOT_FOUND" };
    return { ok: true, view: view.view, questions: questionIds };
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { /* ignore */ }
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Confirms the intake: creates an immutable intake_versions row and transitions
 * the trip to 'intake_confirmed'. Idempotent: a second CONFIRM returns the
 * existing version without creating a duplicate.
 *
 * The session token remains valid after confirmation so the caller can call
 * CONFIRM a second time and get the same result. Answer writes are blocked by
 * the SESSION_CONFIRMED guard in submitAnswer.
 */
export async function confirmIntake(
  db: pg.Pool,
  rawSessionToken: string,
  log: (line: string) => void = () => {},
  expectedSessionId?: string,
): Promise<ConfirmIntakeResult> {
  return confirmIntakeVia(db, { by: "token", token: rawSessionToken, expectedSessionId }, log);
}

/**
 * Confirms whichever interview the given Telegram chat is conducting — the
 * router's counterpart to submitAnswerForChat, and what makes the Confirm
 * button a real confirmation rather than a prompt to go type the word.
 *
 * Sprint 2's rule is that a literal CONFIRM creates the immutable intake
 * version. A labelled button satisfies "explicit and unambiguous" at least as
 * well as typed capitals — there is no typo or near-miss to interpret — so
 * this changes the mechanism, not the rule. Typed CONFIRM still works through
 * confirmIntake above.
 */
export async function confirmIntakeForChat(
  db: pg.Pool,
  chatId: string,
  log: (line: string) => void = () => {},
): Promise<ConfirmIntakeResult> {
  return confirmIntakeVia(db, { by: "chat", chatId }, log);
}

export type CardDatesResult =
  | { ok: true; seeded: number; interview: "none" | "seeded" | "paused" }
  | { ok: false; reason: "NOT_FOUND" | "NOT_A_DRAFT" | "INTERVIEW_HOLDS_DATES" };

/**
 * The owner changes a DRAFT trip's dates from the dashboard (x-dashboard-user-pages S4, the draft case). The card is what a new interview
 * is seeded from (`seedAnswersFromCard`), so changing the card is enough while no interview exists. An interview that already HOLDS a
 * date answer is not touched and nothing is written: a seeded answer cannot be told from one the person typed, and a paused one is
 * carried over the card when it resumes, so changing it would be rewriting what a person said (the caller answers 409 and asks).
 * A live interview that holds NO date answer is seeded with the new dates, the same way a new one would be (never over an answer).
 * One transaction, under the trip's row lock and the sessions' own: the interview cannot move between the check and the write.
 */
export async function setCardDatesForInterview(
  db: pg.Pool,
  tripId: string,
  dates: { startDate: string; endDate: string | null },
  options: { dryRun?: boolean } = {},
): Promise<CardDatesResult> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const trip = (await client.query<{ lifecycle_state: string }>("SELECT lifecycle_state FROM control_plane.trips WHERE id = $1 FOR UPDATE", [tripId])).rows[0];
    if (!trip) { await client.query("ROLLBACK"); return { ok: false, reason: "NOT_FOUND" }; }
    if (trip.lifecycle_state !== "draft" && trip.lifecycle_state !== "intake_in_progress") { await client.query("ROLLBACK"); return { ok: false, reason: "NOT_A_DRAFT" }; }
    const sessions = (await client.query<{ id: string; state: string; answers: AnswerStore; ui_state: unknown; interpret_path: boolean | null; phase: string; expired_at: string | null }>(
      `SELECT id, state, answers, ui_state, interpret_path, phase, expired_at FROM control_plane.intake_sessions
        WHERE trip_id = $1 AND state <> 'confirmed' ORDER BY created_at DESC FOR UPDATE`, [tripId])).rows;
    // Any session, live or paused: a paused one is where an interview resumes from, and its answers beat the card.
    if (sessions.some((row) => row.answers?.departure_date !== undefined || row.answers?.return_date !== undefined)) {
      await client.query("ROLLBACK");
      return { ok: false, reason: "INTERVIEW_HOLDS_DATES" };
    }
    const seed = seedAnswersFromCard({ destination: null, startDate: dates.startDate, endDate: dates.endDate, tripType: null });
    const live = sessions.filter((row) => row.expired_at === null);
    if (!options.dryRun) {
      for (const row of live) {
        const answers = canonicalized({ ...row.answers, ...seed });
        const ui = parseUiState(row.ui_state, row.interpret_path === true);
        const next = deriveSessionState(answers, INTAKE_QUESTIONS, ui, row.phase as InterviewPhase);
        await client.query("UPDATE control_plane.intake_sessions SET answers = $1, state = $2, updated_at = now() WHERE id = $3", [JSON.stringify(answers), next, row.id]);
      }
      await client.query(
        "UPDATE control_plane.trips SET start_date = $2::date, end_date = $3::date, updated_at = now() WHERE id = $1",
        [tripId, dates.startDate, dates.endDate],
      );
    }
    await client.query(options.dryRun ? "ROLLBACK" : "COMMIT");
    return { ok: true, seeded: live.length > 0 ? Object.keys(seed).length : 0, interview: live.length > 0 ? "seeded" : sessions.length > 0 ? "paused" : "none" };
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { /* ignore */ }
    throw error;
  } finally {
    client.release();
  }
}

/** The action name `syncCardFromIntake` records; the admin audit view withholds its evidence by default (admin-dashboard.ts). */
export const CARD_SYNC_AUDIT_ACTION = "trip.card_synced_from_intake";

/**
 * Writes the confirmed destination and dates back to the trip's dashboard card (#438, AC-10), so the dashboard and
 * the interview hold one answer.
 *
 * Only what differs is written, and only a value the card could hold: a destination of 1-160 characters, and dates
 * only when BOTH are real days in order (a half-readable pair would leave the card with a range nobody said). The
 * trip's `title` follows the destination only while it is still the automatic one the dashboard made (`<old> trip`);
 * a title the organizer wrote is theirs. The change is recorded in `audit_events` -- who (the session's user), when
 * (`occurred_at`), and which fields -- and, deliberately, none of the values: the card's old values came from a
 * form that is not held to the canonical-record rules the audit table enforces.
 *
 * Runs inside the confirm transaction, under a savepoint: a card that cannot take the new value (a constraint, a
 * bad row) must never cost the organizer their confirmation. Not every trip has a card -- one made by Telegram
 * signup has none, and gains one here, which is also what makes its dashboard row show a destination at all.
 */
async function syncCardFromIntake(
  client: pg.PoolClient,
  tripId: string,
  userId: string,
  answers: AnswerStore,
  log: (line: string) => void,
): Promise<void> {
  const card =(await client.query<{ title: string | null; destination_label: string | null; start_date: string | null; end_date: string | null; details_edited_fields: string[] }>(
    "SELECT title, destination_label, start_date::text AS start_date, end_date::text AS end_date, details_edited_fields FROM control_plane.trips WHERE id = $1",
    [tripId],
  )).rows[0];
  if (!card) return;
  // What the owner changed from the dashboard (x-dashboard-user-pages S4) is theirs, field by field: confirming an interview again does
  // not undo it, and does not stop the fields they did not touch from following the interview.
  const edited = new Set(card.details_edited_fields ?? []);

  const changed: string[] = [];
  const destination = textAnswer(answers, "destination")?.trim() ?? "";
  const destinationChanged = !edited.has("destination") && destination.length >= 1 && destination.length <= 160 && destination !== card.destination_label;
  if (destinationChanged) changed.push("destination");

  const day = (value: string | null) => (value !== null ? readFullDate(value) : null);
  const start = day(textAnswer(answers, "departure_date"));
  const end = day(textAnswer(answers, "return_date"));
  const datesUsable = !edited.has("dates") && start !== null && end !== null && end >= start;
  // The card keeps its old dates when the confirmed ones cannot be used - and it must not do that quietly: the
  // dashboard then shows dates the organizer changed (2026-11-08: a return stored as words left the card on 21 Nov).
  if (!datesUsable && (textAnswer(answers, "departure_date")?.trim() || textAnswer(answers, "return_date")?.trim())) {
    log(structuredLog("warn", "interview.card_sync_dates_skipped", {
      trip_id: tripId,
      departure_date_usable: start !== null,
      return_date_usable: end !== null,
    }));
  }
  if (datesUsable && start !== card.start_date) changed.push("start_date");
  if (datesUsable && end !== card.end_date) changed.push("end_date");
  if (changed.length === 0) return;

  const autoTitle = !edited.has("name") && card.destination_label !== null && card.title === `${card.destination_label} trip`;
  const title = destinationChanged && autoTitle ? `${destination} trip`.slice(0, 120) : card.title;

  await client.query("SAVEPOINT card_sync");
  try {
    await client.query(
      `UPDATE control_plane.trips
          SET destination_label = $2, start_date = $3::date, end_date = $4::date, title = $5, updated_at = now()
        WHERE id = $1`,
      [
        tripId,
        destinationChanged ? destination : card.destination_label,
        datesUsable ? start : card.start_date,
        datesUsable ? end : card.end_date,
        title,
      ],
    );
    await client.query(
      `INSERT INTO control_plane.audit_events (id, actor_ref, action, target_ref, correlation_id, evidence, occurred_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, now())`,
      [generateId("audit"), userId, CARD_SYNC_AUDIT_ACTION, tripId, `corr_${randomBytes(8).toString("hex")}`, JSON.stringify({ changed })],
    );
    await client.query("RELEASE SAVEPOINT card_sync");
  } catch {
    // The card keeps what it had; the confirmation stands. Said out loud by the missing audit row and this line.
    await client.query("ROLLBACK TO SAVEPOINT card_sync");
    await client.query("RELEASE SAVEPOINT card_sync");
    log(structuredLog("warn", "interview.card_sync_failed", { trip_id: tripId, safe_error_code: "CARD_UPDATE_REFUSED" }));
  }
}

async function confirmIntakeVia(
  db: pg.Pool,
  locator: SessionLocator,
  log: (line: string) => void = () => {},
): Promise<ConfirmIntakeResult> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");

    const session = await lockSession(client, locator);
    if (!session) { await client.query("ROLLBACK"); return { ok: false, reason: "NOT_FOUND" }; }

    // Idempotency: already confirmed — return the existing intake version.
    if (session.state === "confirmed") {
      const existing = await client.query<{ id: string; version: number; digest: string }>(
        "SELECT id, version, digest FROM control_plane.intake_versions WHERE trip_id = $1 ORDER BY version DESC LIMIT 1",
        [session.trip_id],
      );
      await client.query("ROLLBACK");
      const [ver] = existing.rows;
      if (!ver) return { ok: false, reason: "NOT_FOUND" };
      return { ok: true, sessionId: session.id, intakeVersionId: ver.id, digest: ver.digest, versionNumber: ver.version, alreadyConfirmed: true };
    }

    // A CHANGE THE ORGANIZER HAS NOT SETTLED. Confirming now would lock in the
    // answers the change is about to alter, or drop it unseen — never silently
    // applied, never silently dropped. Checked here, under the session lock and
    // before anything else, so BOTH callers are covered: the Confirm button
    // (`confirmIntakeForChat`) and the web route (`confirmIntake`, app.ts).
    const waiting = await client.query(
      "SELECT 1 FROM control_plane.intake_pending_changes WHERE session_id = $1 AND status = 'pending' LIMIT 1",
      [session.id],
    );
    if ((waiting.rowCount ?? 0) > 0) {
      await client.query("ROLLBACK");
      return { ok: false, reason: "PENDING_CHANGE" };
    }

    // All required questions must be answered.
    const allRequired = INTAKE_QUESTIONS.filter((q) => q.required);
    // `isAnswered`, not presence: an organizer answer that names nobody on the
    // roster is on record and still not an answer, and must not confirm.
    const allAnswered = allRequired.every((q) => isAnswered(q, session.answers));
    if (!allAnswered) {
      await client.query("ROLLBACK");
      return { ok: false, reason: "NOT_ALL_REQUIRED_ANSWERED" };
    }

    // Answers are organizer-controlled free-form content (free text, "other"
    // follow-ups, and structured travelers/phases/travel_anchors/constraints
    // payloads) about to become an immutable, durable record. Check it here
    // for a named field path in the error; the database CHECK constraint on
    // intake_versions.data (migration 0015) is the actual backstop, same
    // relationship validateBeforeProvider has to its own profile checks.
    try {
      assertCanonicalRecordSafe(session.answers);
    } catch (error) {
      await client.query("ROLLBACK");
      if (error instanceof UnsafeCanonicalRecordError) {
        return { ok: false, reason: "UNSAFE_ANSWER_CONTENT", unsafePath: error.path };
      }
      throw error;
    }

    // Compute the digest and determine the next version number.
    const intakeDigest = computeIntakeDigest(session.trip_id, session.answers);
    const versionRow = await client.query<{ max: number | null }>(
      "SELECT MAX(version) AS max FROM control_plane.intake_versions WHERE trip_id = $1",
      [session.trip_id],
    );
    const nextVersion = (versionRow.rows[0]?.max ?? 0) + 1;
    const versionId = generateId("intk");
    const artifactRef = `intake:sessions:${session.id}:v${nextVersion}`;

    // WHICH DOCUMENTS this version was built from, as a manifest of the trip's
    // registry rather than a copy of their text. The session's own
    // `source_document` held only the last document read — each upload
    // overwrote the one before — so a version built from four confirmations
    // recorded one. The text lives on the extraction rows; this names the
    // documents so the version can be traced back to them. The agent path
    // still stages `source_document` itself and has no registry rows, so it
    // keeps what it staged.
    const registered = await listTripDocuments(client, session.trip_id);
    const sourceDocument = registered.length > 0
      ? {
          documents: registered.map((doc) => ({
            documentId: doc.id,
            digest: doc.contentDigest,
            filename: doc.filename,
            byteSize: doc.byteSize,
            mime: doc.mime,
            stored: doc.ingestState === "stored",
          })),
          sources: await confirmedSources(client, session.trip_id, session.answers),
        }
      : session.source_document ?? null;

    await client.query(
      `INSERT INTO control_plane.intake_versions(id, trip_id, version, artifact_ref, digest, confirmed_at, schema_version, data, source_document, language)
       VALUES ($1, $2, $3, $4, $5, now(), $6, $7::jsonb, $8::jsonb, $9)`,
      [
        versionId, session.trip_id, nextVersion, artifactRef, intakeDigest,
        INTAKE_SCHEMA_VERSION, JSON.stringify(session.answers),
        sourceDocument ? JSON.stringify(sourceDocument) : null,
        // The language the interview was actually held in, copied onto the
        // version because the SESSION does not survive: it is deleted on reset
        // and superseded on correction, while the transformer reads the
        // version. Until migration 0046 the one place that knew this was not
        // the place that needed it, and a wholly Hebrew interview produced a
        // trip that greeted the family in English.
        //
        // NOT part of the digest: the digest covers the organizer's ANSWERS,
        // and two confirmations of identical answers must stay identical
        // whatever language they were typed in.
        session.language ?? null,
      ],
    );

    // Transition trip to 'intake_confirmed'.
    await client.query(
      "UPDATE control_plane.trips SET lifecycle_state = 'intake_confirmed', updated_at = now() WHERE id = $1",
      [session.trip_id],
    );

    // The dashboard's trip card follows the confirmed intake (#438, AC-10): the interview is where the destination
    // and dates are confirmed, so the card must not keep showing the ones typed before it. In THIS transaction, so
    // a confirmed intake and the card that shows it commit together or not at all.
    await syncCardFromIntake(client, session.trip_id, session.user_id, session.answers, log);

    // Mark session confirmed. Token remains valid for idempotent re-confirmation.
    await client.query(
      "UPDATE control_plane.intake_sessions SET state = 'confirmed', updated_at = now() WHERE id = $1",
      [session.id],
    );

    await client.query("COMMIT");

    log(structuredLog("info", "interview.confirmed", {
      session_id: session.id,
      trip_id: session.trip_id,
      intake_version_id: versionId,
      version: nextVersion,
    }));

    // LOUD, NOT BLOCKING. A stop in non-Latin script with no English name gives
    // the site no English side and the trip no English slug or title, and
    // nothing else would ever say so (star e2e, 2026-10-15). A count only: the
    // names are the organizer's, and the count is what tells an operator to look.
    const phasesAnswer = session.answers.phases;
    const unnamed = phasesAnswer?.kind === "structured" ? stopsMissingEnglishName(phasesAnswer.data) : [];
    if (unnamed.length > 0) {
      log(structuredLog("warn", "interview.stop_without_english_name", {
        session_id: session.id,
        trip_id: session.trip_id,
        intake_version_id: versionId,
        stops_missing_name_en: unnamed.length,
      }));
    }

    // The same, for travellers: `name` in the interview's language, `name_en` in
    // Latin letters (owner's manual test, 2026-10-15). Counts only — these are
    // people's names.
    const travelersAnswer = session.answers.travelers;
    const nameGap = travelersAnswer?.kind === "structured"
      ? travelersMissingNames(travelersAnswer.data, coerceLanguage(session.language) ?? DEFAULT_LANGUAGE)
      : { missingInterviewLanguageName: 0, missingEnglishName: 0 };
    if (nameGap.missingInterviewLanguageName > 0 || nameGap.missingEnglishName > 0) {
      log(structuredLog("warn", "interview.traveler_without_name_form", {
        session_id: session.id,
        trip_id: session.trip_id,
        intake_version_id: versionId,
        travelers_missing_interview_language_name: nameGap.missingInterviewLanguageName,
        travelers_missing_name_en: nameGap.missingEnglishName,
      }));
    }

    return { ok: true, sessionId: session.id, intakeVersionId: versionId, digest: intakeDigest, versionNumber: nextVersion };
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { /* ignore */ }
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Looks up a session by its ID (not token) for the confirmed-idempotency path
 * and status display. Does not expose answers or transcripts — returns only
 * lifecycle state and the intake version if confirmed.
 */
export async function getSessionStatus(
  db: pg.Pool,
  sessionId: string,
  userId: string,
): Promise<
  | { ok: true; state: SessionState; intakeVersionId?: string; digest?: string }
  | { ok: false; reason: "NOT_FOUND" | "WRONG_USER" }
> {
  const row = await db.query<{ user_id: string; trip_id: string; state: SessionState }>(
    "SELECT user_id, trip_id, state FROM control_plane.intake_sessions WHERE id = $1",
    [sessionId],
  );
  const [session] = row.rows;
  if (!session) return { ok: false, reason: "NOT_FOUND" };
  if (session.user_id !== userId) return { ok: false, reason: "WRONG_USER" };

  if (session.state === "confirmed") {
    const ver = await db.query<{ id: string; digest: string }>(
      "SELECT id, digest FROM control_plane.intake_versions WHERE trip_id = $1 ORDER BY version DESC LIMIT 1",
      [session.trip_id],
    );
    const [v] = ver.rows;
    return {
      ok: true,
      state: "confirmed",
      intakeVersionId: v?.id,
      digest: v?.digest,
    };
  }

  return { ok: true, state: session.state };
}

// ── source document: the raw plan an organizer shared, kept for re-extraction ─

const SOURCE_DOCUMENT_MAX_CHARS = 200_000;

/** Stage the plan document text on the session. It is copied onto the
 * immutable intake_versions row at confirm. Best-effort — a failure here never
 * blocks the interview (the interviewer already extracted from it live). */
export async function saveSourceDocument(
  db: pg.Pool,
  rawSessionToken: string,
  text: string,
  filename?: string,
): Promise<{ ok: true; chars: number } | { ok: false; reason: "NOT_FOUND" | "INVALID_REQUEST" }> {
  const body = String(text ?? "");
  if (!body.trim()) return { ok: false, reason: "INVALID_REQUEST" };
  const doc = {
    filename: String(filename ?? "").replace(/[<>]/g, "").slice(0, 200) || null,
    text: body.slice(0, SOURCE_DOCUMENT_MAX_CHARS),
    savedAt: new Date().toISOString(),
  };
  const res = await db.query(
    `UPDATE control_plane.intake_sessions
     SET source_document = $2::jsonb, updated_at = now()
     WHERE session_token_digest = $1 AND state <> 'confirmed'`,
    [sessionTokenDigest(rawSessionToken), JSON.stringify(doc)],
  );
  if (res.rowCount === 0) return { ok: false, reason: "NOT_FOUND" };
  return { ok: true, chars: doc.text.length };
}

/**
 * The same, for the router.
 *
 * `saveSourceDocument` is keyed by the session token, which the agent holds and
 * the router does not — it works from the chat a message arrived in. On the
 * interpret path nobody was calling either, so a confirmed intake built from a
 * four-page itinerary carried `source_document: null` and the document it came
 * from was gone: the relay's media store is in-memory with a TTL. Keeping it is
 * what makes a later re-extraction — or a human asking "where did this come
 * from" — possible at all.
 */
export async function saveSourceDocumentForChat(
  db: pg.Pool,
  chatId: string,
  text: string,
  filename?: string,
): Promise<{ ok: true; chars: number } | { ok: false; reason: "NOT_FOUND" | "INVALID_REQUEST" }> {
  const body = String(text ?? "");
  if (!body.trim()) return { ok: false, reason: "INVALID_REQUEST" };
  const doc = {
    filename: String(filename ?? "").replace(/[<>]/g, "").slice(0, 200) || null,
    text: body.slice(0, SOURCE_DOCUMENT_MAX_CHARS),
    savedAt: new Date().toISOString(),
  };
  const res = await db.query(
    `UPDATE control_plane.intake_sessions
     SET source_document = $2::jsonb, updated_at = now()
     WHERE telegram_chat_id = $1 AND state <> 'confirmed'`,
    [chatId, JSON.stringify(doc)],
  );
  if (res.rowCount === 0) return { ok: false, reason: "NOT_FOUND" };
  return { ok: true, chars: doc.text.length };
}

// ── country_reference: cross-trip consular contacts ──────────────────────────

export type ConsularContact = { name: { he: string; en: string }; phone: string };

const CONSULAR_MAX_AGE_DAYS = 180;

/** The site renders contact.name through `_biSpan` (raw HTML) and phone into a
 * `tel:` href — same XSS posture as the itinerary `days` text, so strip markup
 * here rather than trust the search model's output. */
function cleanConsularContacts(raw: unknown): ConsularContact[] {
  if (!Array.isArray(raw)) return [];
  const plain = (v: unknown) => String(v ?? "").replace(/[<>]/g, "").replace(/\s+/g, " ").trim().slice(0, 160);
  const out: ConsularContact[] = [];
  for (const entry of raw.slice(0, 8)) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as Record<string, unknown>;
    const nameObj = (e.name && typeof e.name === "object" ? e.name : {}) as Record<string, unknown>;
    const nameStr = typeof e.name === "string" ? e.name : "";
    const he = plain(nameObj.he ?? nameStr);
    const en = plain(nameObj.en ?? nameStr);
    const phone = plain(e.phone).replace(/[^\d+()\-\s]/g, "").trim().slice(0, 40);
    if ((!he && !en) || !phone) continue;
    out.push({ name: { he: he || en, en: en || he }, phone });
  }
  return out;
}

export async function sessionActive(db: pg.Pool, rawSessionToken: string): Promise<boolean> {
  const row = await db.query(
    "SELECT 1 FROM control_plane.intake_sessions WHERE session_token_digest = $1 AND state <> 'confirmed'",
    [sessionTokenDigest(rawSessionToken)],
  );
  return row.rows.length > 0;
}

/** Read a cached consular row. `found` is true only when a row exists and is
 * fresher than CONSULAR_MAX_AGE_DAYS — the interviewer's tool then skips the
 * web search entirely. */
export async function consularContactsFor(
  db: pg.Pool,
  rawSessionToken: string,
  destinationCountry: string,
  homeCountry: string,
): Promise<
  | { ok: true; found: boolean; contacts: ConsularContact[]; fetchedAt?: string }
  | { ok: false; reason: "NOT_FOUND" | "INVALID_REQUEST" }
> {
  const dest = normaliseCountry(destinationCountry);
  const home = normaliseCountry(homeCountry);
  if (!dest || !home) return { ok: false, reason: "INVALID_REQUEST" };
  if (!(await sessionActive(db, rawSessionToken))) return { ok: false, reason: "NOT_FOUND" };

  const row = await db.query<{ contacts: unknown; fetched_at: string; stale: boolean }>(
    `SELECT contacts, fetched_at,
            (fetched_at < now() - ($3 || ' days')::interval) AS stale
     FROM control_plane.country_reference
     WHERE destination_country = $1 AND home_country = $2`,
    [dest, home, String(CONSULAR_MAX_AGE_DAYS)],
  );
  const [hit] = row.rows;
  if (!hit) return { ok: true, found: false, contacts: [] };
  return {
    ok: true,
    found: !hit.stale,
    contacts: cleanConsularContacts(hit.contacts),
    fetchedAt: hit.fetched_at,
  };
}

/** Upsert a consular row the interviewer's web search produced, for every later
 * trip to the same (destination, home) pair to reuse. */
export async function saveConsularContacts(
  db: pg.Pool,
  rawSessionToken: string,
  destinationCountry: string,
  homeCountry: string,
  contacts: unknown,
  source?: string,
): Promise<
  | { ok: true; contacts: ConsularContact[] }
  | { ok: false; reason: "NOT_FOUND" | "INVALID_REQUEST" | "NO_USABLE_CONTACTS" }
> {
  const dest = normaliseCountry(destinationCountry);
  const home = normaliseCountry(homeCountry);
  if (!dest || !home) return { ok: false, reason: "INVALID_REQUEST" };
  if (!(await sessionActive(db, rawSessionToken))) return { ok: false, reason: "NOT_FOUND" };

  const clean = cleanConsularContacts(contacts);
  if (clean.length === 0) return { ok: false, reason: "NO_USABLE_CONTACTS" };

  await db.query(
    `INSERT INTO control_plane.country_reference (destination_country, home_country, contacts, source, fetched_at)
     VALUES ($1, $2, $3::jsonb, $4, now())
     ON CONFLICT (destination_country, home_country)
     DO UPDATE SET contacts = EXCLUDED.contacts, source = EXCLUDED.source, fetched_at = now()`,
    [dest, home, JSON.stringify(clean), (source ?? "").slice(0, 200) || null],
  );
  return { ok: true, contacts: clean };
}
