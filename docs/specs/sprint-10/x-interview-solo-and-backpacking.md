# Interview: Solo and Friends, a lenient "Other", one-person trips, and the backpacking style

Status: draft (2026-12-19); the owner asked for the build to start on 2026-12-19 ("start slice 0 and slice 1 from the spec") and decided: three separate properties, fixes on for everyone, new parts behind a switch that starts off. Approval of this text is recorded at the PR · Issue: none yet · Track: interview · Size: L · Tier: High
Security path: yes (`shared/feature-switches.js` registry entry only) · Migration: no · Live-trip behaviour: no (interview and build of new trips)

Product spec: `$KINERARY_NOTES_DIR/specs/2026-12-19-backpacker-open-ended-trips.md`, sections 2, 3, 4, 7, 8 (slice 1).

## Problem

- The trip type offers Family, Group of families, Couple and "Other"
  (`control-plane/api/src/interview.ts`, `INTAKE_QUESTIONS`). Friends and solo trips have no
  button, and `choice-aliases.ts` deliberately leaves "friends", "solo", "לבד" as own words.
- After "Other" is tapped, the typed text is stored only if the reader returns kind
  `choice_other` with text EXACTLY equal to what was typed (`relay/poller.ts`, the
  `otherPending` branch). A paraphrase, a matched option or a reader fault all refuse the
  answer, with "That doesn't look like a trip type." and no way out.
- A one-person trip is asked which family each traveller belongs to, which traveller the
  organizer is, whether a food need is for everyone, whether to share it with everyone, and
  when "everyone" heads home.
- Nothing tells the companion that a trip is a low-budget, loosely planned backpacking trip.
  The interview's budget answer never reaches the companion (`transformer.py`).

## Behaviour

Always on (fixes):
- Trip type buttons: Family, Group of families, Couple, Friends, Solo, Other.
- "Other" stores the person's own words. It is refused at most once, and only when the
  reader answered and found nothing that describes a trip. A reader fault never refuses it.
- A trip with one traveller is not asked the questions that only make sense for a group, and
  the wording does not say "family" or "everyone".
- A one-person trip gets a short "solo" rule block for the companion.

Behind the per-trip switch `backpacker_trips` (off unless set):
- A travel style question: Planned or Backpacking. Recorded without asking when the person
  already said it.
- For Backpacking: an optional daily budget question, no pace question, and a block of
  backpacking rules plus the daily budget for the companion.

## Acceptance criteria

Always on:
- AC-1 The `trip_type` question offers options `family`, `group_of_families`, `couple`,
  `friends`, `solo`, in that order, plus Other. Labels en: Friends, Solo; he: "חברים", "לבד".
  The transformer's trip-type labels know both ("Friends", "Solo").
- AC-2 `resolveTypedOption("trip_type", …)` resolves an un-negated friends word ("friends",
  "חברים", "חברות", "חבר'ה", "חברה") to `friends` and a solo word ("solo", "סולו", "לבד",
  "alone", "by myself", "on my own") to `solo`, under the same one-option-only and negation
  rules as today. These words are no longer in `OTHER_KIND`. "חברים עם המשפחה" (two options
  named) still resolves to nothing.
- AC-3 Given Other was tapped and the person typed text with at least two letters, when the
  reader answers `ok`, then: if the alias table resolves the text to exactly one option, that
  option is recorded; otherwise, if the reader proposed anything for `trip_type` (any kind,
  any wording) the person's own trimmed text is recorded as `choice_other`; the reader's
  wording is never stored.
- AC-4 Given Other was tapped and the reader answered `ok` with no proposal for `trip_type`,
  then the first time the relay sends `otherDoesntFit` with the question's buttons, and the
  second time (same session, same question) the typed text is recorded as `choice_other`.
- AC-5 Given Other was tapped and the reader failed (any failure reason) or no runner is
  configured, then the typed text is recorded as `choice_other` and the interview moves on.
  `otherNeedsReview` is no longer sent for `trip_type`.
- AC-6 Text over the question's `maxLength`, or with fewer than two letters, is refused as
  today (not counted as the one re-ask of AC-4).
- AC-7 Given the travellers answer names exactly one person, then `organizer_identity` is
  settled to that traveller's name without being asked (and is re-derived if the roster
  later changes to another single name; with two or more travellers today's behaviour is
  unchanged, including an already-stored answer). The worker applies the same rule at build
  time when the answer is absent and the roster has exactly one named traveller.
- AC-8 Given exactly one traveller, `dietary_scope` and `dietary_visibility` do not apply
  (not asked, not outstanding). The transformer treats every ticked need as that traveller's
  and uses today's default visibility.
- AC-9 A travellers answer of one entry with only a name (no age, no family) is accepted and
  recorded; the reader's travellers rules say that one person with only a name is a complete
  answer and that age and family are optional. Covered by a prompt test and a validator test.
- AC-10 Wording, when `trip_type` is `solo` (before the roster is known) or the roster has
  exactly one traveller: the `travelers`, `return_date`, `bot_name` asks use the solo copy
  below, and the `constraints` prompt does not mention family dynamics. All other trips keep
  today's copy byte for byte.
- AC-11 Given exactly one traveller, the transformer adds the solo rule block (below) to
  `agent.standing_instructions`, organizer-visible like the others.

Behind `backpacker_trips` (registered in `shared/feature-switches.js`; resolved for the
session's trip with `featureEnabled`; any doubt reads as off):
- AC-12 Switch off: `trip_style` and `daily_budget` are never asked, never outstanding, never
  proposed by the reader, and a stored answer to either is ignored by the transformer.
  The interview's question order and recap are identical to today's for every trip type.
- AC-13 Switch on: `trip_style` is an optional router-owned choice (`planned`,
  `backpacking`), asked right after `trip_type`. When the reader finds the style stated in
  any message ("backpacking", "תרמילאים", "תרמילאות", "טיול תרמילאים", "מוצ'ילרים") it
  records it and the question is not asked.
- AC-14 Switch on and `trip_style` = `backpacking`: `daily_budget` (optional text, max 120)
  is asked; `trip_pace` does not apply.
- AC-15 Switch on and `trip_style` = `backpacking`: the transformer adds the backpacking rule
  block, and when `daily_budget` is answered an instruction that quotes it. No pace
  instruction is added.
- AC-16 Every new string exists in English and Hebrew; Hebrew is singular and
  gender-neutral. The handover lists every new Hebrew string for the owner's review.

## Copy

Solo asks:
- `travelers` en: "Who is travelling? If it's just you, your name is enough." he: "מי בטיול? אם הטיול לבד, מספיק שם."
- `return_date` en: "When do you head home?" he: "מתי החזרה הביתה?"
- `bot_name` en: "What should the trip assistant be called? Give the name you'd actually type." he: "איך לקרוא לעוזר הטיול? השם שנוח להקליד."
- `otherDoesntFit` en: "I didn't catch what kind of trip this is. Pick one, or describe it in a few words." he: "לא הצלחתי להבין איזה סוג טיול זה. אפשר לבחור מהאפשרויות או לתאר בכמה מילים."

Switched:
- `trip_style` ask en: "What kind of travel is it?" he: "איזה סגנון טיול זה?"
  options en: "Planned — dates and bookings mostly set", "Backpacking — open route, decide on the way"
  he: "מתוכנן — תאריכים והזמנות סגורים ברובם", "תרמילאות — מסלול פתוח, מחליטים בדרך"; recap "Travel style" / "סגנון הטיול".
- `daily_budget` ask en: "About how much per day, and in which currency? (optional)" he: "בערך כמה ליום, ובאיזה מטבע? (לא חובה)"; recap "Daily budget" / "תקציב יומי".

Companion rule blocks (each bullet is one standing instruction; the developer writes the
Hebrew of each, singular and gender-neutral, and lists it in the handover):

Solo:
1. This is a one-person trip. Speak to one person. Do not say "everyone" or "the group" and do not propose votes.
2. When suggesting a room, a tour or a transfer, say whether the price is per person or per room.
3. When asked for ideas, include places where solo travellers easily meet others.

Backpacking:
1. This is a backpacking trip on a tight budget, meant to last as long as the money does. Lead with the cheapest good option: hostels and guesthouses, public buses, markets and set lunches, free walking tours. Give prices in local currency with a rough conversion, and say when something is a splurge and whether it is worth it.
2. The plan is loose on purpose. An empty day is not a problem to fill. Offer ideas at most once, when asked or when something has a deadline.
3. Think in weeks, not days: rest days, laundry, a slow week after a hard trek. Suggest staying longer where it is cheap and good.
4. Most backpackers follow a known order of places for the region, by season and starting point. Say what usually comes next, what the season does to it, and where people usually group up. Check current facts with a search; never state a border rule, a price or an opening time from memory.
5. Remind early about the deadlines that do exist: visa days per country, proof of onward travel at borders, treks and permits that sell out, vaccinations and altitude.
6. Transport is buses and hostels, not a car. Skip parking, fuel and driving directions unless asked. For a night bus, say when it saves a night's cost and when it is a bad idea.
7. Safety in one line when it matters: arriving after dark, known theft and scam spots, ATM fees, a copy of documents. No lectures.
8. Stay quiet by default: no daily briefing unless asked for. A weekly look-ahead and reminders for real deadlines are enough.
Daily budget instruction: 'The traveller aims for about "<their words>" a day, lodging included. Keep suggestions inside it and say so when one is not.'

## Contracts

- New question ids: `trip_style` (choice), `daily_budget` (text). Additive-optional: no
  `INTAKE_SCHEMA_VERSION` bump; an intake answered before them simply has no entry.
- New switch name: `backpacker_trips`, one line in the registry.
- No migration. The trips row keeps its four `trip_type` values; `friends` and `solo` are
  written to the card as `other` wherever the interview copies the type back.
- Files expected to change: `control-plane/api/src/interview.ts`, `intake-copy.ts`,
  `choice-aliases.ts`, `interpret.ts`, `relay/poller.ts` (the `otherPending` branch only),
  `relay/chat-router.ts` if question rendering needs it, `organizer-identity.ts`,
  `control-plane/worker/control_plane_worker/transformer.py`, `companion_profile.py` only if
  the single-traveller organizer rule lives there, `shared/feature-switches.js`,
  `.agents/skills/trip-intake-interviewer/skills/kinerary/trip-creation-interview/references/QUESTIONS.md`
  (the question list), their tests, `FRAMEWORK.md` if it lists the questions, `CHANGELOG.md`.

## Non-goals

- A trip with no end date (slice 2), a changing route (slice 3), spending by day (slice 4).
- Plan-change and flight-change lines to a private chat (its own change).
- Aligning the dashboard's trip types with the interview (slice 4, a migration).
- Any change to companion templates or skills; existing trips are not touched.

## Test plan

Unit: aliases (AC-2), question applicability and derivation (AC-7, AC-8, AC-12 to AC-14),
copy selection (AC-10), prompt content (AC-9, AC-13). Relay, database-backed, fake reader:
the Other path (AC-3 to AC-6). Worker: transformer tests for labels, the single-traveller
organizer and dietary rules, and the three rule blocks (AC-1, AC-7, AC-8, AC-11, AC-15).
Switch: one test with the switch off proving the question list and recap are unchanged.
