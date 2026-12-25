# Owner dashboard F4: strategy profiles and limits

Status: built, in review. Slice F4 of `x-owner-dashboard-full.md`. Builds on F1 (`x-owner-f1-ledger-coverage.md`, the ledger the
limits read) and F3 (`x-owner-f3-scoped-bindings.md`, the chain per trip and per account).

## 1. What it is

The owner defines named profiles (for example Free and Paid). A profile holds a model chain per functionality, usage
limits, and what happens at each limit. A profile is applied to accounts one by one, or is the default for every account
that has none. An account may carry its own limits over its profile's. The relay checks a limit before a call starts.
A person who is stopped is told once; the owner sees who was stopped and why.

It ships switched off (`STRATEGY_PROFILES_ENABLED`, relay only). Off, or on with no profile saved, every call is served
exactly as on `main`. The pages can be used while it is off and say that nothing is enforced.

## 2. Decisions

Built on the recommended default; each can still change.

| # | Decision | Built as | Why it matters |
|---|---|---|---|
| N4 | A cost limit when some calls have no known cost | Each profile may state a ceiling price (US dollars per million tokens). A call with tokens and no cost counts at that price. With no ceiling set, such calls are left out and the page says how many. | A limit must never treat unknown cost as zero without saying so. |
| F4-1 | What a limit counts | Usage by ledger service, not by functionality: `relay.interpret`, `relay.extract`, `relay.vision`, `relay.judge`, `companion`, or `all` (every service attributed to that person or trip). | The ledger records the service. Document extraction and itinerary extraction are one service and cannot be limited apart. |
| F4-2 | Whose profile governs | A per-person limit, and the chain: the profile of the person the call is attributed to. A per-trip limit, and the chain of a call with no person: the profile of the trip's owner account. | A trip has many people and one owner. The page names the account a trip limit comes from. |
| F4-3 | Where a profile's chain sits | The account's own chain, then the trip's own, then the profile's, then the global, then the environment's. | "A user override wins over the profile" (AC-9). A chain set for one trip is more specific than a profile. |
| F4-4 | Periods | A day and a month are UTC calendar periods. | One clock for the limit, the ledger and the Cost page. A limit resets at 00:00 UTC, which is 02:00 or 03:00 in Israel. |
| F4-5 | When usage cannot be read | The call is served and the limit is reported as not enforced, with the reason. Never a stop, never counted as zero. | A broken ledger must not silence every trip, and must not hide that the limit is not working. |
| F4-6 | "Switch to a cheaper chain" needs a ceiling | A switch limit may carry a second, higher amount at which calls stop. Without one the page says the cheaper chain has no ceiling. | The cheaper chain still spends. |
| F4-7 | Companion turns | A per-trip limit on `companion` or `all` can stop companion replies at the relay's gate. Switching chain is not offered for the companion. Per-person limits do not reach it. | Companion usage has no person and arrives every five minutes, so a trip can pass its limit by up to five minutes of use. A companion's chain changes only through a rollout (F2). |
| F4-8 | The group judge at a limit | Silent, and stop only. The message is treated as not addressed, as on any judge failure. A message that addresses the assistant directly is not judged and is unaffected. The judge is never switched to another chain: a switch limit on everything reaches it at its stop amount alone. | Telling a group "limit reached" on a message that was not for the assistant is the assistant speaking uninvited. |
| F4-9 | The message a person gets | Fixed text in Hebrew and English. No amount, no model name, no owner-written text. Sent only as the reply to the message that was stopped. | Travellers read it, children included. Nothing system-started goes to WhatsApp. |

## 3. Behaviour

1. **Profile.** A name; whether it is the default; an optional ceiling price; at most one chain per editable
   functionality; at most 40 limits. At most 20 profiles. At most one default.
2. **Limit.** A service (F4-1); who it counts (`user` or `trip`); a unit (`tokens` or `cost` in US dollars); a period
   (`day` or `month`); an amount; what happens (`stop` or `switch`); for `switch`, a chain, and optionally a stop amount
   above the amount. One limit per (service, who, unit, period).
3. **Assignment.** An account has the profile assigned to it, else the default profile, else none. Resolved when read:
   nothing is written when an account is created.
4. **Account limits.** An account may carry its own limit for a (service, who, unit, period). It replaces the profile's
   limit for that key, or switches it off. Its own chain is F3's account chain.
5. **Check.** Before a relay call starts, every limit that applies to the call's person and trip is compared with the
   ledger's total for the current period. A call in flight finishes. Totals are read at most every 30 seconds per person
   or trip, so a limit can be passed by what is used in that time plus the ledger's delay.
6. **Tokens** are input plus output, or the row's total where only a total is recorded. **Cost** is the Cost page's cost
   (reported, else computed from the price table), plus N4's ceiling for rows with none.
7. **Stop.** The call is not made. No ledger row is written, no provider is contacted, no fault is counted and the
   operator gets no reader-fault notice.
8. **Switch.** The call is served by the limit's chain. If that chain cannot be built, the call is served as usual and
   the limit is reported as not enforced (F4-5). At the stop amount, rule 7.
9. **Several limits.** A stop wins over a switch. Between two switches, the one on the narrower scope wins (person over
   trip, a named service over `all`).
10. **Telling the person.** The first stopped call of a limit in a period produces one message, as the reply to that
    message, in the conversation's language. Later stopped calls in that period are silent. Durable across restarts.
    "Once" is per limit and period, not per person: a person who meets three different limits in a day is told three
    times, and a trip-wide limit tells only the first person it stops.
11. **Telling the owner.** Each limit reached in a period is one record: who, which trip, which limit, the usage read,
    stop or switch, how many calls it refused, whether the total was partly estimated. Shown on the account page, the
    trip page and the Profiles page.
12. Deleting a profile is refused while accounts that are not deleted are assigned to it. A profile name that looks like a credential is refused. Deleting an account removes its assignment and
    limits.

## 4. What a limit reaches

| Call | Service | Per-person limit | Per-trip limit | At a stop the person sees |
|---|---|---|---|---|
| Interview answer, boundary reply, native names | `relay.interpret` | yes | yes | The limit message, once (answer only; the other two are silent as today) |
| Document and itinerary extraction | `relay.extract` | yes | yes | The limit message, once |
| Image reading | `relay.vision` | yes | yes | The limit message, once |
| Group judge | `relay.judge` | no | yes | Nothing (F4-8) |
| Companion reply | `companion` | no | yes, stop only (F4-7) | The limit message in the conversation, once |
| Interview sidecar, enrichment, plan review, Hermes one-shots | their own | counted under `all` where attributed | counted under `all` where attributed | Never stopped |

## 5. Contracts

### Database (`20261223200000_strategy_profiles.sql`, rollback compatible: new tables only)

- `strategy_profiles (id 'prof_<24 hex>' PK, name unique, is_default, unpriced_usd_per_million numeric NULL, changed_by, changed_at)`; a partial unique index allows one default.
- `strategy_profile_chains (profile_id FK cascade, task, runner, model, fallbacks jsonb, PK (profile_id, task))`.
- `strategy_limits (owner_kind 'profile'|'user', owner_id, service, subject 'user'|'trip', unit 'tokens'|'cost', period 'day'|'month', amount numeric NULL, at_limit 'stop'|'switch', switch_runner, switch_model, switch_fallbacks jsonb, stop_amount numeric NULL, changed_by, changed_at, PK (owner_kind, owner_id, service, subject, unit, period))`, with generated `profile_id` / `user_id` columns carrying `ON DELETE CASCADE` keys as `model_bindings` does. `amount NULL` is an account switching its profile's limit off and is allowed for `owner_kind = 'user'` only.
- `account_strategy (user_id PK FK cascade, profile_id FK restrict, changed_by, changed_at)`.
- `strategy_history`: append-only (trigger), one row per save: what, id, the document saved as jsonb, who, when.
- `limit_events (id, period_start date, subject, subject_id, service, unit, period, action, amount, used numeric, estimated boolean, user_id, trip_id, profile_id, calls_refused int, first_at, last_at, told_at NULL, UNIQUE (subject, subject_id, service, unit, period, period_start))`.
- `limit_enforcement_state (process PK, checked_at, enabled, ledger_on, last_error, last_error_at)`: the relay's own word on whether limits are enforced, upserted at each refresh.

### Store (`strategy-profiles.ts`)

- Types: `StrategyProfile`, `StrategyLimit`, `LimitKey`. Constants `MAX_PROFILES = 20`, `MAX_LIMITS = 40`, `LIMIT_SERVICES`.
- `listProfiles(db)`, `saveProfile(db, doc, changedBy)` (whole document, one transaction, history row), `deleteProfile`.
- `setAccountProfile(db, userId, profileId | null, changedBy)`, `setAccountLimits(db, userId, limits, changedBy)`.
- `loadStrategy(db)`: everything the relay needs in one read: profiles with chains and limits, assignments, account limits, the default, and each live trip's owner account. Retired trips and deleted accounts are left out.
- `resolveFor(strategy, who)`: the profile chain per functionality and the limits in force for a person and a trip, each with its source.
- `usageTotals(db, subject, id, now)`: per service, for the current day and month: tokens, known cost, unpriced tokens, calls with nothing to count. Built on the Cost page's priced rows so the two cannot disagree.
- `recordLimitEvent(db, …)`: upsert on the unique key, increments `calls_refused`; `claimLimitNotice(db, id)`: sets `told_at` where it is NULL and says whether this caller got it.

### Runner (`model-limits.ts`, `model-task-settings.ts`, `model-runner.ts`)

- `RunnerFailure` gains `LIMIT_REACHED`. A result with it carries `limit: { eventId }`. The ledger wrapper skips it, as it skips `NOT_CONFIGURED`.
- `switchableRunner` gains `applyStrategy(strategy)` and an optional `limits` gate (fourth argument, with `profileChains`, so this module never imports the store) asked at the top of `run`: `decide(task, who, now, canBuild) → allow | stop{eventId, period} | switch(binding)`. `effective` and `describeFor` gain the source `profile`. The order is account chain, trip chain, profile chain, global override, environment.
- `limitGate(db, options)` (`model-limits.ts`): holds the strategy and a 30-second cache of totals per person and trip (bounded at 500, a failed read remembered for 10 seconds, one read shared by concurrent calls); a read that fails or takes over 2 seconds answers `allow` and records the reason word (`usage_read_failed`, `usage_read_timeout`) for the relay's enforcement state. With the usage ledger off in the process it reads nothing and allows. `decideService("companion", { tripId })` answers for the companion (trip only, stop only). A limit is reached at `used >= amount`. Of several stops the month beats the day (the message must not say "tomorrow" when the month is spent), then the person beats the trip and a named service beats `all`.
- The refresh (`strategyTick`, on the existing 30-second tick) loads the strategy with the chains only when `STRATEGY_PROFILES_ENABLED=1` (relay only; anything but `1` is off), probes a codex entry of any chain before it can serve, and in every case writes the relay's enforcement state (`enabled`, `ledger_on`, the last reason).

### Relay

- Interview: a `LIMIT_REACHED` result is handled before the reader-fault path: `claimLimitNotice`, then the limit message once, else nothing. Copy keys `limitReachedDay`, `limitReachedMonth` in `intake-copy.ts`, English and Hebrew (singular, no gendered forms).
- Companion gate: before a turn is handed to the companion (after the relay's own answers, before the conversation window, the exchange memory, the overheard block and the held files), the gate asks `decideService("companion", { tripId })`. A stop answers with the limit message as a relay notice, once per period, then nothing. The trip site's chat room has no relay line to say it with: there a stopped turn is dropped without taking the notice.
- Group judge: a stopped judgement is the `rate_limited` fallback outcome (not addressed), does not count towards the judge's circuit breaker, and writes nothing.

### Owner API (all under `/v1/owner`, same caller matrix as the model-binding routes)

| Route | Need | Audit |
|---|---|---|
| `GET /strategy/profiles` | read | `owner.read.models` |
| `POST /strategy/profiles`, `PUT /strategy/profiles/:id` | act, mutation | `owner.strategy_profile.saved` |
| `DELETE /strategy/profiles/:id` | act, mutation | `owner.strategy_profile.deleted` |
| `GET /strategy/accounts/:id` | read | `owner.read.models` |
| `PUT /strategy/accounts/:id/profile` | act, mutation | `owner.account_strategy.set` |
| `PUT /strategy/accounts/:id/limits` | act, mutation | `owner.account_limits.set` |
| `GET /strategy/trips/:id` | read | `owner.read.models` |
| `GET /strategy/events` | read | `owner.read.usage` |

- Chains pass `validateChain` (so a key-shaped model is refused). Amounts are positive and bounded; a stop amount is above the amount; `switch` on `companion` or on `relay.judge` is refused (the judge shares one clock and one breaker across every trip, so a slower chain for one trip would degrade it for all).
- Saves share one budget of 6 a minute; a refused save spends none of it.
- Built as (`owner-strategy.ts`): a body is strictly parsed (an unknown key is a 400 `unknown_key`; a profile body carries all five keys; amounts are JSON numbers, not strings) and rebuilt from parsed fields before it is stored. A chain is an array of `{ runner, model }`, a profile's chains keyed by functionality. A switch chain is validated against every functionality its service serves (`relay.extract`: two; `all`: every one but the judge, which is never switched, so the image reader's runners hold). Every refusal comes before the budget is spent. A no-op spends none of the six and writes no audit row: assigning what is assigned, deleting a profile that is not there (204), saving the limits an account already has. `PUT .../profile` answers `{ changed }`, `PUT .../limits` answers `{ changed, limits }`, a profile save answers `{ profile }`.
- `GET /strategy/accounts/:id` returns the profile and its source (assigned, default, none), every chain and limit with its source (account, profile), this period's usage against each limit, and the limit events. No response carries a credential, a chat id or message text.
- Every read states `enforcement`: on, off, or not enforced with the reason, from `limit_enforcement_state` (stale after 2 minutes reads as off).

### Pages

- **Profiles** (`/owner/profiles`): the list, the editor (chains with the Models page's chain editor, limits as rows), which is the default, how many accounts use each, and the limits reached lately.
- **Account page**: "Profile and limits": the profile and where it comes from, a control to assign one, each limit with its source and a bar of this period's use, the account's own limits, and when this person was stopped.
- **Trip page**: the limits in force for the trip, the account they come from, and when the trip was stopped. Read-only.
- Every page says when limits are not enforced.

## 6. Acceptance

- AC-6 A person over a stop limit has the next call refused before any provider is contacted, and the account page shows the event.
- AC-9 A profile applied to an account sets its chains and limits; the account's own chain and its own limits win; the page shows the source of each value.
- AC-23 A person stopped by a limit is told once per limit and period, in their language, as the reply in the channel they wrote in; the owner sees who and why.
- AC-F4-1 Switched off, or on with no profile: the same calls reach the same runners as on `main`, and nothing is read from the ledger.
- AC-F4-2 A limit of one account or trip never stops, switches or counts another's calls.
- AC-F4-3 A ledger that is off or cannot be read stops nobody, and every read route says limits are not enforced and why.
- AC-F4-4 A cost limit over calls with no cost counts them at the profile's ceiling; with no ceiling it reports how many calls it left out.
- AC-F4-5 A stopped call writes no ledger row, counts no reader fault and sends no operator notice.
- AC-F4-6 Only a signed-in owner or an act key changes a profile, an assignment or a limit; a read key, an organizer session, the agent key and an anonymous caller are refused and nothing is stored.
- AC-F4-7 A switch limit serves the call from its own chain, and from its stop amount on, stops.

## 7. Tests

- Store, database-backed: save and read back; limits and caps; one default; delete refused while assigned; history is append-only; cascade on account delete; `resolveFor` sources; `usageTotals` against seeded ledger rows, including unpriced, deferred and total-only rows, day and month edges in UTC; one event per limit and period; `claimLimitNotice` gives exactly one caller the notice under concurrency.
- Gate and runner, unit: every row of section 4; rules 7 to 9; AC-F4-1 with a counting fake database; AC-F4-2; AC-F4-3 with a failing read; the 30-second cache.
- Relay, database-backed with a fake reader: an interview answer over the limit gets the message once and no fault; a companion turn over a trip limit gets the notice once; the judge is silent.
- Owner API, database-backed: the caller matrix on every route; validation refusals; refusals spend no save budget; audit and history rows; responses carry no credential.
- Pages: sources shown; not-enforced banner; an account's own limit over its profile's.

## 8. Deploy note

One compatible migration. Nothing changes for any trip until `STRATEGY_PROFILES_ENABLED=1` is set on the relay and a
profile is saved. `USAGE_LEDGER_ENABLED=1` is required for any limit to be enforced. To undo: unset the switch; the
relay stops reading profiles within one refresh.
