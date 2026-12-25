# Open-ended trips: no return date yet, the end of the trip, a quiet month, and bringing a trip back

Status: OE1 approved for build 2026-12-25 (Dror: "Make the return date optional"); OE2 to OE5 draft, open questions below · Issue: none yet · Track: interview, trip site, companion lifetime · Size: L (five slices; OE1 is M) · Tier: High
Security path: yes (OE2: `shared/config-visibility.js` allow-list entry; OE3 and OE5: owner-only routes) · Migration: yes (OE3, OE4) · Live-trip behaviour: yes (OE1 for trips built from now on; OE2 to OE5 for trips in use)

Product spec: `$KINERARY_NOTES_DIR/specs/2026-12-19-backpacker-open-ended-trips.md`, section 5 ("A trip with no end date") row by row, and section 10 slice 2 ("Open end"). The interview half of slice 1 is `docs/specs/sprint-10/x-interview-solo-and-backpacking.md` (built, #921). Dashboard date editing is `docs/specs/sprint-9/x-dashboard-user-pages.md` S4 ("dashboard S4" below; this spec's own slices are OE1 to OE5). This spec only adds what an open trip needs there.

## Owner decisions this spec implements

- 2026-12-19, product spec decision 3 and section 5:
  - three separate properties: who travels, travel style, and how it ends;
  - nothing ever invents a return date;
  - "roughly until" is kept as an expectation and shown to the organizer only. That last part is **proposed** in the vault and not yet confirmed (Q3).
- 2026-12-25, Dror: *"Make the return date optional, allow to update it from the dashboard (both departure and return date)"*.
- 2026-12-25, Dror, on the product spec's decision 4: *"Yes the recommendation is fine, but also if there was no activity for one month on a trip consider it as over, but allow the user to bring it back to life"*. Read as two rules on one clock:
  - an open trip's companion runs until the trip is ended, sleeps after 30 days with no message, and wakes on the next one;
  - the same 30 quiet days also mark the trip **over** (the after-the-trip state), and an organizer can bring it back. "Over" is defined in OE4.
- The "+90 days replaces the departure" build path is a fault for every trip. It is fixed regardless of the switch.

## Problem

Measured on main `39987cae`:

- **The interview cannot finish without a return day.**
  - `return_date` (`control-plane/api/src/interview.ts`, `INTAKE_QUESTIONS`) is `required: true`, `isDate: true`.
  - `validateAnswer` refuses any text `readFullDate` cannot read, with `INCOMPLETE_ANSWER`. "No end date", "פתוח" and "don't know yet" are all refused, so the interview can never be confirmed.
  - A real traveller's trip is mid-interview right now, stopped on this question.
- **The switch on that trip may be off.**
  - `backpacker_trips` is stamped into the session's `ui_state` when the session starts (`startSessionInTx` → `backpackerSwitchOn`, about line 3619). It is resolved again only when a successor session starts.
  - A session started before the switch was turned on for new trips carries no `backpacker_trips`.
  - A trip created before that "future trips" default does not resolve it on either.
- **The build invents an end** (`control-plane/worker/control_plane_worker/transformer.py`, `_resolve_dates`). It always returns a return date:
  - with no usable return it takes the **last dated stop** as the end (`arrival = explicit_return or stops_last`);
  - with no usable pair at all it **replaces the given departure** with `today + 90 days`, and the length with the default duration.
  - The slug (`derive_trip_slug`, line 819), the title year, the "N days" hero stat and `_open_day_phases` all follow from that tuple.
- **The card keeps a stale end.**
  - `syncCardFromIntake` writes the card's dates only when both are usable, so a trip made on the dashboard with an end date keeps it.
  - The gateway reads `plan_snapshot.meta.returnDate`, else `trips.end_date` (`gateway_reconcile.py`, `load_facts`).
  - That trip would therefore be stopped 14 days after a date its organizer withdrew.
- **The gateway runs a trip only between two dates.** `decide()` says UNDERWAY only when `start_date <= today <= end_date`. An open trip is kept up only while it is someone's CURRENT_TRIP, and is otherwise NOT_CURRENT.
- **The site ends the trip at its last dated thing.** `buildTodayContext` (`server/living-journey.js:1343`) sets `phase = 'post_trip'` when today is after the last dated stop, plan item or departure. An open trip with only a departure is "after the trip" from its second day, on the site and in the companion's `get_today`.
- **Elsewhere:**
  - the header says "Trip day N of M" (`trip-web/src/App.tsx:630`);
  - a stop needs both dates (`server/trip-structure.js`, `phaseDates`);
  - `update_stop` says "the trip is never extended" (`mcp/mcp.js:1309`);
  - year-less document dates are placed within 182 days of the dates held (`document-dates.ts`, `NEAR_TRIP_DAYS`);
  - nothing can end an open trip, and nothing marks a trip that has gone quiet.

## Slices

| Slice | What | Behind `backpacker_trips` | Fix for everyone | Migration | Relay restart |
|---|---|---|---|---|---|
| **OE1 Unblock** | interview accepts "no end date yet"; build keeps the departure and invents no end; card and gateway keep an open trip alive | the interview accepting "open" (switch read live, not from the session snapshot) | departure never replaced; no end taken from stops or +90 when the return is open; a stored "open" is honoured by build, card and gateway whatever the switch says now | no | yes |
| **OE2 Site** | wording ("Day N", "since …"), "today" never turns to after-the-trip, open days, a stop with only a start, document dates, stop editing | nothing (inert unless `meta.openEnded`) | nothing | no | no (site rollout; one control-plane release for `document-dates.ts`) |
| **OE3 End the trip** | "I'm flying home on the 14th" becomes a confirmed return date; open becomes dated | nothing (only open trips have it) | nothing | yes (`trips.open_ended`) | yes |
| **OE4 Quiet month** | 30 days with no activity: companion sleeps and the trip is over; an organizer brings it back | nothing (open trips only) | nothing | yes (activity and over columns) | yes |
| **OE5 Dashboard** | return date not required, can be cleared ("No end date yet"), set later, End the trip, Bring the trip back, "roughly until" | the open-end controls | nothing | only if Q3 is approved (`trips.expected_end_note`, its own migration) | no |

OE1 ships first, alone, and fast. OE2 should follow within days, because of the known OE1 limit. OE3 depends on dashboard S4's build steps 3 and 4 (apply dates to a trip that is not running, then to a running one) through the site-owned `trip_details` overlay; it does not build its own date path. OE5 depends on OE3 and OE4.

---

## OE1 — Unblock: the interview takes "no end date yet", the build invents nothing, the companion stays up

### Behaviour

- The return question is asked as today, byte for byte, with one more button: **No end date yet**.
  - Typed words say the same thing, in Hebrew and English, and work with the reading model down.
  - The recap shows "Ends: No end date yet".
- This applies when `backpacker_trips` is on for the trip at the moment of asking. It is read live, not taken from the session's snapshot, so a session started before the release gets it.
  - The switch is on by default for trips created from now on, so new interviews get it, family trips included. That is accepted: the button is one more choice under an unchanged question. Words that only say "not sure yet" do not record open (AC-4); they are re-asked with the button in view.
- A build from an open intake:
  - keeps the departure exactly;
  - writes no return date, no length and no "N days";
  - writes `meta.openEnded: true`;
  - gives the companion one rule: there is no end date, so never assume one.
- The card keeps the start and drops its end. The gateway runs an open trip's companion from its start day on, with no upper bound until OE4.
- For every trip: a departure the organizer gave is never replaced.

### Stored form

- `return_date` holds `{ kind: "choice", option_id: "open", schema_version, other_text: null }`.
- Why this form, on the API side: every reader that takes the return as text (`textAnswer`, `readFullDate`, `typed-changes.ts`, `syncCardFromIntake`) sees **no return date**, which is the true meaning, and `dateSettled` already treats a non-text answer as settled.
- **The worker does not get this for free.** `transformer.py` `_text_value` returns `option_id` for a `choice` answer, so today's build would read the return as the unreadable text "open". `_open_ended(data)` must therefore be checked before `_text_value` is ever applied to `return_date` (in `_resolve_dates` and in the `_open_day_phases` guard). AC-12 tests the build through `transform_intake`, not through the helper alone.
- One helper per side reads it:
  - `isOpenEnd(answers)` in `interview.ts`;
  - `_open_ended(data)` in `transformer.py`.
- No `INTAKE_SCHEMA_VERSION` bump: the answer is additive, and an intake without it reads as today.

### Acceptance criteria

The interview (`control-plane/api/test/interview-open-end.test.ts` unless named):

- **AC-1** Switch on: `renderQuestion` for `return_date` draws one extra row, `[No end date yet]`, whose callback records `option_id: "open"`.
  - It is drawn on the first ask, on a re-ask (`reaskLead`) and on the unsettled-date ask.
  - Switch off: the question and its keyboard are byte-identical to today's.
  - Tests: `chat-router.test.ts` and this file.
- **AC-2** `validateAnswer("return_date", "open", …, { openEndAllowed: true })` returns the stored form above. Without `openEndAllowed` it returns `INCOMPLETE_ANSWER` as today. Any other non-date text is refused as today.
- **AC-3** `return_date.satisfiedBy` is true for an open answer. `confirmIntake` accepts an intake whose return is open. `datesInOrder` is true for it.
  - A stored open answer stays satisfied if the switch is turned off later: an answer the organizer gave is not taken back.
- **AC-4** `readsAsOpenEnd(text)` is a deterministic matcher, not the model.
  - It is applied only while `return_date` is the question being asked, and only when open is allowed.
  - It resolves an un-negated phrase from this closed list (case and final punctuation ignored):
    - en: "no end date", "no end date yet", "no return date", "no return", "open", "open-ended", "open ended", "one way", "one-way", "until the money runs out";
    - he: "אין תאריך חזרה", "אין עדיין תאריך חזרה", "אין תאריך סיום", "בלי תאריך חזרה", "פתוח", "כרטיס לכיוון אחד", "עד שייגמר הכסף".
  - "Don't know yet", "not sure yet", "עוד לא יודע", "עוד לא יודעת" and the like are deliberately **not** on the list. A family that has not booked its flight home is not on an open-ended trip. Those words take today's path (refused and re-asked), and the re-ask carries the button, so the choice is the person's.
  - A phrase that also carries a readable day ("one way, back on 3 May") is not matched: the day wins, as today.
  - A negated phrase ("not open-ended") is not matched.
  - Test: `choice-aliases.test.ts` (the negation rules are shared).
- **AC-5** With the reader failing (any reason) or no runner configured, a typed matching phrase on the return question records open, and the interview moves to its next question. This is a relay test with a fake reader: `control-plane/api/test/interview-open-end-db.test.ts`.
- **AC-6** Switch on, the reader's rules gain two lines:
  - "a person saying the trip has no fixed end proposes `return_date` as open";
  - "a rough end ('until May', 'about five months', 'when the money runs out') is not a return day: propose no day for it".
  - Switch off, the reader prompt is byte-identical to today's. Test: `interpret.test.ts`.
- **AC-7** A return date already held (seeded from the card, or answered) is replaced by open on a tap or a matching phrase. A day typed afterwards replaces open. Test: `interview-open-end-db.test.ts`.
- **AC-8** A document proposing a `return_date` day while open is held is never written over it. The document gate treats it as a held answer it disagrees with (today's path for any held answer), so the organizer decides. Test: `interview-open-end-db.test.ts`, through the document gate.
- **AC-9** The recap line for `return_date` reads "No end date yet" / "אין עדיין תאריך חזרה". A correction typed at the recap can set open, or replace it with a day. Test: `interview-open-end-db.test.ts`.
- **AC-10** Switch read live:
  - Given a session whose `ui_state` has no `backpacker_trips` (started before the release), when the switch is on for its trip, then AC-1 to AC-9 hold for it.
  - The travel-style and daily-budget questions are not added to that session: the snapshot still governs them.
  - A failed switch read is off, inside the savepoint pattern of `backpackerSwitchOn`.
  - Test: `interview-backpacker-switch-db.test.ts`.
- **AC-11** Card sync (`syncCardFromIntake`) on confirming an open intake:
  - writes a usable `start_date` and sets `end_date` to NULL, unless the owner edited the dates (`details_edited_fields` has `dates`);
  - audits it like any card change, field names only.
  - Test: `dashboard-seeds-interview.test.ts`.

The build (`control-plane/worker/tests/test_transformer.py`):

- **AC-12** An open intake with departure D builds:
  - `meta.departure` = D, `meta.openEnded: true`;
  - no `meta.returnDate` key and no `meta.totalDays` key;
  - no "days" hero stat and no `_open_day_phases`.
  - The title year and the slug come from D.
  - No date is taken from the stops as an end, even when every stop is dated.
- **AC-13** An open intake with no usable departure raises `ValueError` ("open-ended trip without a usable departure") instead of inventing one. The interview requires a departure, so this is a guard, not a path.
- **AC-14** Fix for every trip that is not open: the `today + 90` fallback never replaces a usable departure D.
  - Today's rules are otherwise kept. Two usable dates in order are used as given. With no usable return, the dated stops still give the end, as today.
  - Only when neither a usable return nor a stop end after D exists does the trip end at D plus the default duration (`_resolve_duration_days`), with the existing warning. Before this fix, that case returned `today + 90`.
  - The contradiction branch (a return on or before the departure) keeps today's stops-window behaviour. It is the one case where a given departure may be replaced, and only by the organizer's own dated stops, never by an invented day.
  - `today + 90` remains only for an intake with no usable departure and no dated stop.
- **AC-15** An open intake adds one organizer-visible standing instruction, en:
  - "This trip has no end date yet. Never assume one or say the trip is over. A day with nothing planned, or a `post_trip` phase from get_today, does not mean the trip has ended. When the traveller says when they head home, repeat the day back and say the trip's end date is not changed from chat yet."
  - The developer writes the Hebrew (singular, gender-neutral) and lists it in the handover.
- **AC-16** `_open_ended` reads the stored answer whatever the switch says now: an intake that was allowed to say open is built as open.
- **AC-16a** An open config provisions end to end.
  - The provisioner's verification gate passes (it compares the deployment nonce, not the dates).
  - The trip site boots and serves `/api/config`, `/api/today` and the companion's briefing without error. There is no `meta.returnDate` and no `meta.totalDays`; the classic site's `tripPhaseNow` and `tripDayNumber` already treat a missing return as "during, no total".
  - Product news reads a built trip with no end date as `active`, as `announcements.ts` `phaseOf` already does.
  - Tests: `control-plane/worker/tests/test_provisioner.py` (an open config through verification) and `tests/living-journey.test.js` (today and briefing on an open config).

The gateway (`control-plane/worker/tests/test_gateway_reconcile.py`):

- **AC-17** `GatewayFacts` gains `open_ended: bool`, loaded from `plan_snapshot #>> '{meta,openEnded}' = 'true'`. When it is true, `end_date` is None, whatever `trips.end_date` holds.
- **AC-18** `decide()`: an open trip with `start_date <= today` is `("running", "UNDERWAY")` with no upper bound. Before its start it is decided as today. Every pin, `retired` and `teardown` rule still comes first.
- **AC-19** A trip with no `meta.openEnded` and no end date is decided exactly as today. A missing end is not "open".

### Copy (Hebrew to the owner for review)

| Key | en | he |
|---|---|---|
| `noEndDateYet` (button) | No end date yet | אין עדיין תאריך חזרה |
| `return_date` recap value when open | No end date yet | אין עדיין תאריך חזרה |
| the standing instruction (AC-15) | as above | developer writes; listed in the handover |

The ask itself is unchanged ("When do you head home?" / "מתי החזרה הביתה?" for one person; today's group copy otherwise).

### Known limit until OE2

A trip built in OE1 has only a departure on the site. From its second day, the site's "today" and the companion's `get_today` say `post_trip`. AC-15 tells the companion not to believe it. The site's wording is OE2.

The first stop keeps no date if it has only an arrival day: `_derive_phases` drops one-sided dates, as today. It gets its start back through OE2's build change, or a stop edit.

### Contracts and files

- `control-plane/api/src/interview.ts`:
  - `return_date` satisfiedBy;
  - `isOpenEnd`;
  - `validateAnswer` context `openEndAllowed`;
  - recap label;
  - `syncCardFromIntake`;
  - a live switch read beside `backpackerSwitchOn`.
- `intake-copy.ts`: the two strings.
- `chat-router.ts`: the row.
- `relay/poller.ts`: the tap, and the matcher before the reader.
- `choice-aliases.ts`, or a sibling `open-end-words.ts`: the matcher.
- `interpret.ts`: the two switched rules.
- `document-gate.ts`, only if AC-8 needs it.
- Worker: `transformer.py`, `gateway_reconcile.py`.
- `.agents/skills/trip-intake-interviewer/.../references/QUESTIONS.md`: one line for the return question, if it lists it (Hermes sync, preflight).
- `CHANGELOG.md`.
- No new switch, no migration, no new event.

### Rollout (risk-class: everything under `control-plane/`, plus a Hermes skill reference)

1. **Before the deploy.** A regression plan over this release goes in `$KINERARY_NOTES_DIR/regression-plans/`. Then run on the staging trip: a fresh test interview to the return question; the tap and the words; confirm; build; read the config and the gateway decision.
2. **The deploy.** It is a control-plane release to the VM through `kinerary-cp-release`, dry run first. That is on the "ask the owner first" list: say what the dry run reported. It restarts the API, the relay and the worker.
3. **The relay restart and the live interview.**
   - The restart guard (`control-plane/deployment/vm-relay-restart.sh`) refuses only when a session is mid-turn (`awaiting = 'machine'` within the last five minutes).
   - An interview waiting for the traveller's next answer is not mid-turn: its state is in the database and survives the restart. Check the guard's query just before, and wait out a mid-turn session; never `--force-live` it.
   - Nothing is sent to her by the deploy. How her interview picks the change up depends on whether her session is still open or has been paused (an interview pauses an hour after the organizer's last message; `docs/specs/sprint-8/513-expired-interview-resumes.md`). Read which as a probe (`intake_sessions.expired_at`, state only) before telling the owner anything.
     - **Still open:** her next message is read by the new code. A matching phrase records open at once, even against the old message, which has no button. An answer the reader cannot place on the question gets the question re-asked by the existing re-ask path, now with the button. A message the reader treats as off-topic may get no reply, which is today's behaviour; the owner may tell her to write "no end date yet".
     - **Paused:** a message gets today's "this conversation has closed" notice pointing to the dashboard. She gets a new interview link there. The resumed session keeps every answer, and the interview resumes at the open question, the return date, asked fresh with the button. A resumed session is a successor: it resolves `backpacker_trips` again at its start, so if the switch is on, the travel-style and budget questions become part of it too.
   - Telling her that "no end date yet" now works is the owner's call, not the system's.
4. **The trip's switch.** Turn `backpacker_trips` on for her trip if it does not already resolve on: a one-trip switch on a trip not yet in use, so routine. AC-10 makes her running session see it without a restart of her interview.
5. **After she confirms.** Read, as a probe and without her content:
   - the build's `meta` (`openEnded`, no `returnDate`);
   - the card's `end_date` NULL;
   - the gateway decision `UNDERWAY`.
6. **Undo.** Roll back the release with `kinerary-cp-release rollback` (dry run first; this release has no migration). The old code does **not** re-ask a stored open answer: `dateSettled` treats any non-text answer as settled, so an open intake can still be confirmed. The old transformer then reads the return as the unreadable text "open" and falls into the `today + 90` path.
   - Before a rollback, read (ids and states only) whether any unconfirmed session holds an open `return_date`, and whether a confirmed open intake is waiting for a build.
   - If one is, either hold that build until the code is forward again, or keep the worker on the new version and roll back only the API and relay.
   - A trip already built as open keeps its config. The old gateway decides it as a trip with no dates: it runs only while it is an organizer's current trip.

---

## OE2 — The site and the companion's "today" for an open trip

### Behaviour

- An open trip is never "after the trip" until it is ended (OE3) or over (OE4).
- A day with nothing planned inside it is an open day, shown as such. The header says "Day N" and "since 3 March", never "of M" or "N days".
- A stop may have only a start ("since 3 January"), and the last dated stop of an open trip may have no end.
- Stop edits have no upper limit on an open trip.
- Year-less document dates are measured against today as well as the start.

### Acceptance criteria

- **AC-20** `shared/config-visibility.js` allow-lists `meta.openEnded` (scalar, boolean only; any other value is withheld).
  - The request/response evidence (boundary review) shows `/api/config` serving `openEnded: true` and no `returnDate` for an open trip, and today's fields for a dated one.
  - "Roughly until" (OE5) is never in the served config.
  - Test: `tests/config-allow-list.test.js`.
- **AC-21** `buildTodayContext`, `meta.openEnded: true` and not ended: `phase` is never `post_trip`.
  - Today after the start is `active_day` (or `flight_day`).
  - `last_date` is null and `countdown_days` is as today.
  - A dated trip is unchanged.
  - Test: `tests/living-journey.test.js`.
- **AC-22** The trip page header, open trip: "Day N · since {date}" / "יום N · מאז {date}"; no "of M", no "N days". Dated trip byte-identical. Test: `trip-web/src/App.test.tsx`, with `site/modern` rebuilt in the same PR.
- **AC-23** A day of an open trip after its start, with no stop and no plan item, renders as "Open day" / "יום פתוח". Test: `trip-web/src/Journey.test.tsx`.
- **AC-24** Build: a stop with only a start keeps `dates.start`. `trip-structure.js` `phaseDates` accepts a start-only stop on an open trip as running from its start to today, and `update_stop` and the stop routes accept a range past every other date on an open trip (`range.end` null).
  - A dated trip refuses as today.
  - The `update_stop` description drops "the trip is never extended" for open trips (both texts tested).
  - Tests: `test_transformer.py`, `tests/trip-structure.test.js`, `tests/mcp-trip-stops.test.js`.
- **AC-25** `tripWindow` for a document read on an open trip ends at the later of its own end and today, so a year-less date months after the start is placed, not dropped. Dated trips unchanged. Test: new `control-plane/api/test/document-dates-open-end.test.ts`.

### Copy (Hebrew for review)

- "Day {n} · since {date}" / "יום {n} · מאז {date}"
- "Open day" / "יום פתוח"
- "Since {date}" (a stop) / "מאז {date}"

### Rollout

- Risk-class: `server/`, `shared/` (security path, boundary review), `mcp/`, `control-plane/` (`document-dates.ts`).
- The site goes out by the per-trip rollout: staging trip first, then the open trip, then the rest. It is inert on a trip without `meta.openEnded`.
- `document-dates.ts` rides the next control-plane release. That needs a relay restart, but no interview is waiting on it.

---

## OE3 — Ending an open trip

### Behaviour

- "I'm flying home on the 14th" in chat makes the companion propose the end. An organizer confirms it with a tap.
- The trip then has that return date and is an ordinary dated trip from then on:
  - the site's after-the-trip state follows the date;
  - the companion runs to the date, then its 14-day grace;
  - plan days past it become "Not on a day yet" (dashboard S4 rule);
  - reservations outside it are flagged, never moved.
- A day in the past is allowed ("I got home on Sunday"), never before the start.
- The same route serves OE5's "End the trip".

### Acceptance criteria

- **AC-26** Migration `YYYYMMDDHHMMSS_trips_open_ended.sql`:
  - first line `-- rollback: compatible — additive column, old code ignores it`;
  - adds `trips.open_ended boolean NOT NULL DEFAULT false`;
  - backfills it true where `plan_snapshot #>> '{meta,openEnded}' = 'true'`.
  - The worker sets it at build. The gateway reads the row first, with the snapshot as fallback.
  - Tests: `control-plane/api/test/migrations.test.ts` and `migration-rollback.test.ts`, `test_gateway_reconcile.py`.
- **AC-27** A companion tool `propose_trip_end(date)`:
  - stores one pending proposal (single use, 15 minutes, bound to its digest, as the dashboard S4 decisions say for date changes);
  - refuses a date before the start or a trip that is not open.
  - The relay draws [End the trip on {date}] [Cancel] to an organizer only; a participant is told an organizer confirms it. A tap by an organizer applies it.
  - A typed word does not confirm (dashboard S4 decision, 2026-12-03; see Q5).
  - Tests: `tests/trip-end-http.test.js`, `control-plane/api/test/trip-end-db.test.ts`.
- **AC-27a** Precedence, everywhere an open trip is read (gateway, site, card, companion briefing): **a return date wins**.
  - The built `trip.config.json` keeps `meta.openEnded: true` after an end is applied; nothing rewrites it.
  - The site-owned `trip_details` overlay carries the end and `openEnded: false`, and the served config is the merge. The gateway reads `trips.open_ended` and `trips.end_date` first.
  - A re-provision does not undo an end, because the overlay is not in the file. This is dashboard S4's own reason for the overlay.
  - Tests: `trip-end-db.test.ts`, `tests/living-journey.test.js`, `test_gateway_reconcile.py`.
- **AC-28** Applying an end:
  - sets the site's `trip_details` dates (dashboard S4 overlay) to start and the new end;
  - sets `trips.end_date` to the new end and `open_ended` to false;
  - moves no plan day and rewrites no booking;
  - is audited (ids and field names only).
  - Afterwards `buildTodayContext`, `decide()` and the header behave exactly as for a dated trip with that end.
  - Tests: `trip-end-db.test.ts`, `tests/living-journey.test.js`, `test_gateway_reconcile.py`.
- **AC-29** Owner-only, through the dashboard S4 route shape: any other caller gets 404, as today's owner-only routes answer. Test: `control-plane/api/test/portal-open-end-db.test.ts`.

### Copy (Hebrew for review)

- "End the trip on {date}? From then on it is the trip's last day." / "לסיים את הטיול ב-{date}? מאז זה יהיה היום האחרון של הטיול."
- "Only an organizer can end the trip." / "רק מארגן הטיול יכול לסיים אותו."

### Rollout

- Risk-class: a migration, `server/`, `mcp/`, `control-plane/`.
- Needs a control-plane release (relay restart: no interview depends on it) and a site rollout. The trip is in use, so it is a deploy with `--live`.

---

## OE4 — A quiet month: the companion sleeps and the trip is over; an organizer brings it back

### Definitions

- **Activity** is something a person did for this trip:
  - a person's message that reaches the relay for the trip on any channel: the private chat, a trip group (addressed to the companion or not), WhatsApp, the web chat; a message to a sleeping companion (a lost turn) counts;
  - a person's tap on any of the trip's buttons;
  - an organizer's change to the trip on the dashboard.
- **Not activity:**
  - anything the companion or the system sends (scheduled messages, reminders, briefings, notices);
  - sweeps, rollouts and operator actions;
  - page views.
  - Site-side writes by members are not counted in this version (Q2).
- Activity is recorded in a dedicated column, not read from `assistant_events`. Those exist only when `ASSISTANT_EVENTS_ENABLED=1`, and with them off every open trip would look quiet.
- **Over** applies to an open trip only (Q1). It starts when:
  - the trip has started;
  - it has no return date;
  - 30 days have passed since the latest of: its last activity, its start day, and the moment this slice was deployed.
- **Who can bring it back:** an organizer of the trip (an active owner or organizer membership). Two ways:
  - in chat (Telegram private chat or a trip group, and WhatsApp when the organizer writes there first);
  - on the dashboard (the owner, OE5).
- A participant's message wakes the companion but does not bring the trip back.

### What "over" changes

| Surface | Over |
|---|---|
| Site | after-the-trip state (memory mode): `post_trip`, the album and the memories; header "Started {date} · over" |
| Companion | gateway stops it (reason `OPEN_IDLE`, two-sweep confirmation like any date-decided stop). This includes an organizer's current trip, as an archived trip is. No scheduled message runs while it is stopped. |
| Waking | a message to it is a lost turn, which revives the gateway for `REVIVE_DAYS` (today's rule). The trip stays over. |
| Product news | the trip reads as `past` (`announcements.ts` `phaseOf`) |
| Data | nothing is deleted or rewritten; no return date is written |
| Organizer notice | one line to the owner's Telegram private chat; nothing to WhatsApp, nothing to a group (Q4) |

**Bringing it back** clears "over" and records activity now. The site leaves memory mode, the gateway is UNDERWAY again and scheduled messages resume. The 30-day clock starts again. Nothing else changes, because nothing was changed when it went over.

**A trip with a return date** is not touched by this rule. It ends on its date and archives 14 days later, as today.
- Ending an open trip (OE3) makes it dated, and the rule stops applying.
- Giving an over trip a return date (OE5) clears "over": the date decides from then on.
- Clearing a dated trip's return date (OE5, "No end date yet") makes it open again, and this rule applies to it.

### Acceptance criteria

- **AC-30** Migration `YYYYMMDDHHMMSS_trips_open_end_activity.sql`:
  - first line `-- rollback: compatible — additive columns, old code ignores them`;
  - adds `trips.last_person_activity_at timestamptz NULL` and `trips.open_end_over_at timestamptz NULL`;
  - backfills `last_person_activity_at = now()` for every open trip, so none goes over at deploy.
  - Test: `migrations.test.ts`.
- **AC-31** The relay updates `last_person_activity_at` for every activity in the definition, at most once an hour per trip, on every channel. It does not update it for any of the "not activity" sends. The portal updates it on an owner's trip change.
  - Tests: `control-plane/api/test/open-end-activity-db.test.ts`, one case per channel plus a scheduled send that does not count.
- **AC-32** A worker sweep, at most hourly, sets `open_end_over_at = now()` on each open trip that meets the "over" definition, and logs `trip.open_end_over` (trip id only). The same trip is never marked twice. Test: `control-plane/worker/tests/test_open_end_sweep.py`, with a fake clock at 29 and 31 days, a dated trip, and a trip not yet started.
- **AC-33** `decide()` for an over trip:
  - `("stopped", "OPEN_IDLE", needs_confirmation=True)` even when it is CURRENT_TRIP or WARM;
  - REVIVED still runs it for `REVIVE_DAYS` after a lost turn;
  - QUIET_WINDOW still holds a running one.
  - `OPEN_IDLE` is added to `REASONS` and `_STOP_RANK`.
  - Test: `test_gateway_reconcile.py`.
- **AC-34** The site learns "over" through the `trip_details` overlay, from an internal route reached only through the runtime gateway with the exchange key. `buildTodayContext` returns `post_trip` for an over trip, and the active-day behaviour again after revival. Tests: `tests/living-journey.test.js`, new `tests/trip-details-http.test.js`.
- **AC-35** When an organizer's message reaches an over trip, the relay sends its own offer once per waking, before the companion's reply: "The trip was marked as over after a quiet month. Is it still going?" with [Still travelling] [The trip is over].
  - A tap on [Still travelling] by an organizer brings the trip back. So do these words in that organizer's next message while the offer is open: en "still travelling", "still traveling", "still going", "yes"; he "הטיול נמשך", "ממשיכים", "כן".
  - [The trip is over] closes the offer and changes nothing.
  - A participant gets no offer.
  - Test: `control-plane/api/test/open-end-revival-db.test.ts`.
- **AC-36** `POST /v1/trips/:id/open-end/revive` (owner, full session; 404 to anyone else) brings the trip back. The chat path and the route share one function, which is audited. Test: `portal-open-end-db.test.ts`.
- **AC-37** The notice of AC-32 goes once, to the owner's Telegram private chat only. It is not sent when the owner has no Telegram binding (WhatsApp stays quiet: owner rule 2026-12-09). Test: `test_open_end_sweep.py`, with a fake sender.

### Copy (Hebrew for review)

- Notice: "The trip has been quiet for a month, so it is now marked as over. Write any time to bring it back." / "בטיול לא היה שום דבר כבר חודש, ולכן הוא סומן כטיול שהסתיים. אפשר לכתוב בכל עת כדי להחזיר אותו לפעילות."
- Offer: "The trip was marked as over after a quiet month. Is it still going?" / "הטיול סומן כטיול שהסתיים אחרי חודש שקט. הטיול עדיין נמשך?"
- Buttons: "Still travelling" / "הטיול נמשך"; "The trip is over" / "הטיול הסתיים".
- After revival: "The trip is back on." / "הטיול חזר לפעילות."

### Rollout

- Risk-class: two columns via migration, `control-plane/` (relay, worker, portal), `server/`.
- Needs a control-plane release (relay restart; no interview depends on it) and a site rollout with `--live`.
- The backfill means no open trip changes state at deploy. The first possible "over" is 30 days later.

---

## OE5 — The dashboard's open-end controls

Built on dashboard S4 (`x-dashboard-user-pages.md`), where the dates become editable (build steps 3 and 4). That spec owns the date move (D2), the "are you sure?" and the reservation flags. This slice adds only:

- **AC-38** The edit panel's return date is not required.
  - Switch on: a [No end date yet] control clears it. Saving makes the trip open (`open_ended` true, the overlay's return cleared, `trips.end_date` NULL) and moves no plan day.
  - Switch off: the panel is as dashboard S4 builds it.
  - Test: `web/src/pages/v2/EditTripPanel.test.tsx`, `portal-open-end-db.test.ts`.
- **AC-39** On an open trip, setting a return date is dashboard S4's date change: the same preview, the same flags, and the days past it become "Not on a day yet". Afterwards the trip is dated (AC-28's state). Test: `portal-open-end-db.test.ts`.
- **AC-40** On an open trip, [End the trip] offers today, or a chosen day on or after the start. It calls OE3's apply function. Test: `EditTripPanel.test.tsx`.
- **AC-41** On an over trip, the page says it is over and offers [Bring the trip back] (AC-36). Test: `EditTripPanel.test.tsx`.
- **AC-42** Optional "Roughly until" text (max 80):
  - shown and stored for organizers only (`trips.expected_end_note`, in its own migration `YYYYMMDDHHMMSS_trips_expected_end_note.sql`, `-- rollback: compatible`, if Q3 is approved);
  - never a date, never in the served config, never read by the gateway or by "over".
  - Asked in the interview as an optional follow-up after an open answer, when Q3 is approved.
  - Tests: `portal-open-end-db.test.ts`; boundary evidence that `/api/config` does not carry it.
- **AC-43** The departure stays required and editable (dashboard S4). A departure after a set return date is refused, as dashboard S4 refuses it. Test: `web/src/pages/v2/EditTripPanel.test.tsx`.

### Copy (Hebrew for review)

- "No end date yet" / "אין עדיין תאריך חזרה"
- "End the trip" / "סיום הטיול"
- "Bring the trip back" / "החזרת הטיול לפעילות"
- "Roughly until (only organizers see this)" / "בערך עד מתי (מוצג רק למארגנים)"

### Rollout

- Dashboard and portal: `control-plane/` is risk-class. No relay restart is needed.
- The controls sit behind `backpacker_trips`, alongside dashboard S4's own `dashboard_v2`.

---

## Non-goals

- A changing route (product spec section 6, slice 3): move on; drop, replace and reorder stops; travel partners. OE2 lets the current stop stay open; it adds no route actions.
- Approximate dates for a trip not yet booked (the flexible-dates spec).
- Plan-change and flight-change lines to a private chat (its own change).
- Applying the 30-day rule to dated trips (Q1).

## Security and boundary notes

- `sanitizeConfig()` is an allow-list. OE2 adds exactly one boolean (`meta.openEnded`) and proves it with request/response evidence. "Roughly until" and every activity and over timestamp stay off the served config.
- OE3, OE4 and OE5 routes are owner-only on a full session and answer 404 otherwise. A chat tap is identity-bound to the organizer by the existing callback checks. A typed word never applies an end.
- A switch enables code paths only. It changes no allow-list and no auth middleware. A stored "open" is honoured whatever the switch says now.
- No log line carries what a traveller wrote: question ids, trip ids, reasons only.

## Test plan

Tests are written first, from the ACs above:

- OE1: unit tests for the matcher, the validator, the keyboard and the recap; relay tests with a fake reader for the tap, the words with the reader failing, a held date replaced and a session started before the release; card sync; transformer; gateway.
- OE2: site and trip-web tests, plus boundary evidence.
- OE3 to OE5: database-backed tests for each route and sweep with a fake clock and fake senders.

`verifier` reports AC by AC. Each release gets one regression plan before its deploy.

## Open questions for the owner (each with a recommendation)

1. **Does "a month with no activity is over" apply to trips that have a return date?** Recommend: **open trips only**.
   - A dated trip already ends on its date.
   - A trip planned months ahead is quiet for weeks without being over.
   - Applying it to dated trips would change every live family's companion at once.
2. **Does activity on the trip site (a photo uploaded, a moment, a plan edit) count, alongside chat and the dashboard?** Recommend: **not in this version**.
   - Those writes are in the trip's own database, and the control plane does not see them today.
   - A backpacker's activity is in chat.
   - Add it once the site reports writes to the control plane.
3. **"Roughly until": organizer-only, kept on the dashboard and asked as an optional follow-up after "No end date yet"?** Recommend: **yes, organizer-only**. Never shown on the site, never a date, and not given to the companion in this version.
4. **When a trip goes over, tell the owner?** Recommend: **yes, one line to their Telegram private chat, nothing to WhatsApp or to a group.**
5. **Ending the trip from chat: a tap only, or also a typed "yes"?**
   - Recommend: **a tap**, as the dashboard S4 decision of 2026-12-03 says for date changes ("a typed word in the chat can never confirm").
   - This departs from "buttons are shortcuts". The chat still takes the words that propose the end; only the confirmation is a tap.
6. **Offer "No end date yet" to every trip, not only where `backpacker_trips` is on?**
   - Background: the switch is already on for trips created from now on. In practice OE1 reaches every new interview, family trips included. The switch keeps it off only for older trips.
   - Recommend: **keep the switch check** (read live), so an operator can still turn it off for one trip or for future trips. Rely on AC-4's narrow word list, so that only a tap or a plain "no end date" makes a trip open.
   - Until OE2 ships, an open trip reads as "after the trip" on the site from its second day. OE2 should therefore follow within days.
   - Dropping the check entirely is a one-line change in OE1. The build, card and gateway already treat a stored "open" the same for every trip.
7. **What brings an over trip back: an explicit "Still travelling", or any organizer message?**
   - Recommend: **explicit**, as in AC-35. Any organizer message wakes the companion, so they can talk to it. Only a tap, the words of AC-35 or the dashboard button brings the trip itself back.
   - Otherwise a "thanks for everything" after the trip would put the site back into the middle of a trip.
   - The alternative is simpler: any organizer message revives. Say if you prefer it.
