# Owner dashboard: full spec (what is built, and what finishes it)

Status: draft (2026-12-19), for Dror's approval · Issue: (to file, one per slice below) · Track: T-owner · Size: XL, in slices · Tier: High
Security path: yes (owner auth surface, provider credentials, model routing) · Migration: yes, per slice · Live-trip behaviour: per slice

This consolidates `x-owner-dashboard.md` (approved 2026-12-04) and `x-owner-model-settings.md` (draft, in build) with the
state of `main` on 2026-12-19 and the roadmap. The approved spec stays the record of what was decided; its acceptance
criteria keep their numbers here (AC-1 to AC-15). New criteria start at AC-16. Nothing in this file changes a decision
already made: where it proposes something new, it is listed under "Decisions for Dror".

## 1. Purpose

The owner runs every trip, every model and every bill. The dashboard is the one place to see the service and steer it,
without a shell: who is using it, what it costs, which model answers what, what broke, and what to tell users. It is a
separate surface with its own login and its own API; every page action is an API action.

## 2. What is built (main, 2026-12-19)

| Area | State | Switched on by | Evidence |
|---|---|---|---|
| Login, host gate, sessions, TOTP, recovery codes, owner API keys (read, act) | Built | the profile's `owner` block | `owner-routes.ts`, `owner-auth.ts`, `owner-totp.ts`, `owner-cli.ts`; `owner-dashboard-db.test.ts` |
| Accounts and trips lists, one account's page | Built, read-only | same | `owner-queries.ts`; `OwnerApp.tsx` |
| Usage ledger, prices, cost by trip, service, user, model and day, CSV | Built | `USAGE_LEDGER_ENABLED=1` on the API, relay and worker | `usage-ledger.ts`, `owner-usage-queries.ts`, `owner-usage-csv.ts`; worker `companion_usage.py` |
| Live view: active trips, messages per channel by role, trip changes, health | Built | `OWNER_LIVE_ENABLED=1` | `owner-live.ts`, `owner-live-health.ts`; `LivePage.tsx` |
| Announcements by email and Telegram, with opt-out | Built | `owner.announcements.*` in the profile | `announcement-routes.ts`, `announcement-worker.ts`, `relay/product-news.ts` |
| Flights: the shared flight status service's state | Built (not in the approved spec) | flight provider keys | `owner-flight-service.ts`; `FlightServicePage.tsx` |
| Models: provider keys, chain per relay functionality | In build (`x-owner-model-settings.md`) | `MODEL_CREDENTIAL_KEY_REF` for keys | `owner-models.ts`, `model-credentials.ts`; `ModelsPage.tsx` |

### Where the built parts fall short of the approved criteria

| Criterion | State | What is missing |
|---|---|---|
| AC-1 host gate | Built | Known gap: on another host a 414 or 415 differs from an unknown path, which reveals only that an owner block exists. |
| AC-3 every model call has a ledger row with tokens and a cost | Partly | Enrichment rows carry no tokens or model. Interview rows carry no provider-reported cost. A companion profile that is absent, or refused for lacking the managed marker, is not read at all, and nothing on the page says so. Whether rows carry a cost-source label on real traffic has not been confirmed. |
| AC-5 a model change reaches the relay with no restart and the companion through the companion step | Half, in build | Relay: in build. Companion: not built, and the companion step cannot deliver it today, because an existing profile's `model` block wins over the template at a re-render. |
| AC-6, AC-9 limits and strategy profiles | Not built | All of it. |
| AC-10 helpfulness | Not built | All of it. |
| Scope 1 "who is active through which channel" | Partly | The live view shows activity by role (organizer, member), never by person. Trip changes cover lifecycle, plan, release and admin actions, not bookings, members or switches. |
| Scope 3 one account's models, limit and usage | Not built | The account page shows trips only; a user's cost is reachable only as a filter on the Cost page. |
| Scope 4 cost over time | Partly | The day view is a table; there is no chart. |
| Documentation | Partly | `OWNER_LIVE_ENABLED` and the Flights page are in no runbook; the CHANGELOG has no owner dashboard entry. |

## 3. What the roadmap asks for beyond the approved spec

| Source | Asks for | Taken up in |
|---|---|---|
| Approved spec, "Suggested additions" | Budget alerts; provider status (key valid, credit left, last failure); one-click actions; model experiments | F6, F6, F7, later |
| Send-channels spec (sprint 9, C-8) and the 2026-12-09 release addendum | A count of refused system sends on the owner health panel | F7 |
| Issue #446 operator dashboard | Users, sign-up funnel, assistant quality, actionable failures | F7 (funnel, failures), F5 (quality) |
| Analytics design, "Dashboard D" | Error rates, backlog, health by release | F7 |
| Issues #126, #277, #436 | Reset a person's password; harden and retire the shared admin key; a clear wrong-key message | F8 |
| Business plan | "Decide pricing late, design the meter early"; freemium | F4 (strategy profiles are the meter) |
| Issues #567, #568, #190 | Feature switches and rollout per trip, release pinning | F7 shows and triggers what those build; it does not rebuild them |
| Issue #468 fleet self-monitoring; #291 fleet monitor to the VM | The monitor's own health | F7 shows it when #468 lands; not built here |

Out of scope everywhere: payments and billing (the MRD and stage 1 plan exclude them), and anything organizer-facing.

## 4. The slices that finish it

Each is shippable alone, ships switched off or inert, and gets its own implementation spec section, boundary review and
regression plan where marked. Order is the recommended build order.

| # | Slice | Closes | Size | Depends on | Blocked by a decision |
|---|---|---|---|---|---|
| F0 | Models, first cut: provider keys, chain per relay functionality, owner pages restyled | Half of AC-5; AC-16 to AC-18 | L | (in build, PR #922) | No: built on recommended defaults; D1 to D5 of its own spec can still change a module each |
| F1 | Ledger completeness | AC-3 | M | none | No |
| F2 | Companion delivery: a saved chain reaches Hermes profiles through the companion step | Rest of AC-5; AC-19, AC-20 | L | F0 | Yes: N1, N2 |
| F3 | Scoped bindings: a model chain per trip and per account; the account page | Scope 3; AC-21, AC-22 | L | F0, F1 | Yes: N3 |
| F4 | Strategy profiles and limits | AC-6, AC-9; AC-23 | L | F1, F3 | Yes: N4 |
| F5 | Helpfulness scorecard, optional sampled review | AC-10; AC-24 | L | none (reads events already recorded) | Yes: N5 |
| F6 | Provider status and budget alerts | AC-25, AC-26 | M | F0, F1 | Yes: N6 |
| F7 | Operations: trips, switches, releases, health, funnel, failures, in the owner surface | AC-27 to AC-29 | L | none | Yes: N7 |
| F8 | Admin consolidation and housekeeping: password reset, the admin key, docs, changelog, cost chart, `@latest` | AC-30, AC-31 | M | F7 for the admin key | Yes: N8 |

### F0. Models, first cut (in build)

Spec: `x-owner-model-settings.md`. Provider keys are write-only and sealed; a chain of up to four entries per relay
functionality, moving on a quota limit only; the relay picks both up within 30 seconds. Companions and other agents are
listed with where each is set, read-only. The default chain is Claude Sonnet, then Luna, then Claude Haiku over
OpenRouter (Dror, 2026-12-19).

- AC-16 No owner route, audit row or log line returns a provider credential or any part of one beyond a four-character hint.
- AC-17 A provider credential may be saved, removed or tested only from a signed-in owner session; every other caller is refused and nothing is stored.
- AC-18 A relay task serves from its saved chain: the next entry is asked only on a quota limit, in order; the result says a fallback was used.

### F1. Ledger completeness

Limits (F4), alerts (F6) and the account page (F3) all read the ledger. They are wrong where it is.

- Enrichment calls record provider, model and tokens.
- Interview calls record the provider's cost where the runner reports one.
- A companion profile that is not read is listed on the Cost page, by trip, with the reason (absent, refused), instead of being silently missing. The managed-marker refusal stays; the page says what to do about it.
- Verify cost-source labels on real traffic; where a row has none, the page says "unknown", as it does now, and the total says how many calls it leaves out.
- AC-3 as approved, plus: the Cost page states, for the chosen range, how many calls have no cost and which sources are not read.

### F2. Companion delivery

Problem: a companion's model lives in its own Hermes profile. A template change never reaches a running companion (the
existing profile wins at a re-render), a running companion's model can today only be set by hand in its profile, and the API has no shell on the
host.

- The owner saves the companion chain (and the delegation model) as desired state, global first.
- The rollout's companion step reads the desired state and writes exactly `model`, `fallback_providers` and
  `delegation` into the profile, keeps a backup, restarts that gateway alone, and reports back what each profile now runs.
- The page shows, per trip: the chain in force, the chain wanted, and "pending" where they differ. Nothing restarts from the page unless N1 says so.
- A new companion is rendered with the desired chain. (Corrected 2026-12-21: it already gets the template's chain, not the host's root profile's; F2 as built leaves it on the template's chain and shows it as pending. See `x-owner-f2-companion-delivery.md`.)
- Provider credentials for Hermes: see N2.
- AC-5 as approved. AC-19 After a companion step, the profile's model block equals the desired state and nothing else in the profile changed. AC-20 A trip whose companion has not been rolled is shown as pending, with the model it is actually running read from the profile, not assumed.

### F3. Scoped bindings and the account page

- A chain may be set for one trip or one account, over the global one. Resolution order: account, then trip, then global, then the environment. The relay resolves per call from the trip and person the call is attributed to; a call with neither uses the global chain.
- The account page gains: the chain per service with where each value comes from, and that account's usage (calls, tokens, cost) by service and by trip.
- Storage: the approved spec's `model_bindings` (scope, service, chain, who, when, history). F0 keeps global bindings in `model_task_settings`; F3 moves them into `model_bindings` with a compatible migration, and the `/model` command writes the global scope.
- AC-21 A chain saved for one trip serves that trip's calls and no other trip's; removing it returns the trip to the global chain. AC-22 The account page shows each service's chain with its source (account, trip, global, environment).

### F4. Strategy profiles and limits

As decided 2026-12-03: named profiles (for example Free and Paid) hold, per service, the chain, the limits (tokens or
cost, per day or month, per user and per trip) and what happens at a limit: switch to a named cheaper chain, or stop with
a clear message. A profile is applied to accounts one by one or as the default for new ones; an account's own override
wins; the page shows the source of every value.

- Enforcement reads the ledger. A call is checked before it starts; a call in flight finishes.
- A limit is never enforced on an unknown cost as if it were zero: a cost limit over calls with unknown cost counts tokens against a stated per-token ceiling, or is reported as unenforceable (N4).
- AC-6 and AC-9 as approved. AC-23 A person stopped by a limit is told so in their own language, in the channel they wrote in, once; the owner sees who was stopped and why.

### F5. Helpfulness

As decided 2026-12-03 (section D of the approved spec). Per trip and per day, from events already recorded: answered
against unanswered, fallback replies, corrections, repeat questions, actions completed. Optionally a sampled model review
that may read conversation text and outputs insights only, with examples described by role.

- AC-10 as approved. AC-24 The scorecard for a trip and a day is reproducible: the same events give the same numbers, and each number links to the counts behind it.

### F6. Provider status and budget alerts

- Per provider: credential valid (the F0 test, run daily and on demand), credit or quota left where the provider reports it, last failure and when, fallback rate over the last day.
- Alerts to the ops group: daily cost of a trip or an account over a threshold; fallback rate over a threshold; a provider credential refused. Each alert is sent once per day per subject.
- AC-25 A refused or exhausted provider shows on the page within one poll of the first failed call. AC-26 An alert is sent once, names the subject by id, and carries no credential and no message text.

### F7. Operations

Today these exist behind the shared admin key (`/v1/admin/*`, the `/admin` page), a CLI, or Telegram. The owner surface
gets them with the owner's own login and audit:

- Trips: state, release, companion state; retry, suspend and resume a build (the existing guarded routes).
- Feature switches per trip: read, and switch on one trip or a test trip. Never every trip from the page.
- Releases: the control plane's version, each trip's release, what is available. Read-only: an upgrade or a rollback stays a command with its dry run.
- Health additions: document store, last verify result, refused system sends (counted in a table, not in the relay's memory), the fleet monitor's last run.
- Sign-up funnel and actionable failures (the admin dashboard's report), and sign-up approvals as a list beside the Telegram keyboard.
- Live view: change kinds for bookings, members and switches (N7 for per-person activity).
- AC-27 Every operation offered is the same guarded action the admin route or CLI performs, with the same refusals, and is audited under the owner. AC-28 A read key can read every operations page and perform none of its actions. AC-29 No operation on the page reaches more than one trip in use at a time.

### F8. Admin consolidation and housekeeping

- Reset a person's password from the owner surface (#126), audited, with the person notified.
- The shared admin key: off the public passthrough, constant-time compared, rate-limited (#277), then retired once F7 covers what it opens (N8).
- Runbook entries for `OWNER_LIVE_ENABLED`, Flights and Models; CHANGELOG entries for the owner dashboard.
- Cost over time as a chart. `@latest` model families with a small catalogue the owner promotes once.
- AC-30 After the admin key is retired, no route accepts it. AC-31 The runbook lets a second deployment switch every owner page on without reading code.

## 5. Decisions for Dror

Already open in `x-owner-model-settings.md`: D1 where provider keys live, D2 how a change reaches a companion (F2 here),
D3 connecting Codex, D4 when a chain moves on, D5 who may write a key. New:

| # | Decision | Recommended | Why it matters |
|---|---|---|---|
| N1 | May the page start a companion rollout itself (F2)? | No. The page saves and shows "pending"; the rollout stays one command per trip, run by the lead. Revisit when rollouts are an API. | Restarting a gateway under a live conversation is a deploy; the API has no shell on the host. |
| N2 | How do provider keys reach Hermes (F2)? | The companion step writes them into Hermes' own credential store through standard input on the host, from the sealed store. Rotating logins (Codex) stay device logins. | Hermes cannot read the database, and a key must never be on a command line. |
| N3 | Scoped bindings: per trip, per account, or both (F3)? | Both, account over trip, as the approved spec says. Build per trip first if only one is wanted now. | Per account needs the person on every call; some calls have only a trip. |
| N4 | A cost limit when some calls have no known cost (F4) | Count those calls by tokens against a ceiling price the owner sets per profile; show how much of the total is estimated. | Otherwise a limit silently never triggers for unpriced models. |
| N5 | Helpfulness: scorecard only first, or with the sampled review (F5)? | Scorecard first; the sampled review behind its own switch after one week of scorecard data. | The review reads conversation text; the scorecard does not. |
| N6 | Alert thresholds and where they go (F6) | To the ops group; defaults: a trip over 5 dollars a day, an account over 10 dollars a day, fallback rate over 20 percent. | Defaults decide how noisy day one is. |
| N7 | Live view by person, not only by role (F7)? | Stay by role on the live view; the account page (F3) is where one person's activity is shown. | The live view was built role-only on purpose; per-person is more data about people on a page that streams. |
| N8 | Retire the shared admin key and the `/admin` page once F7 lands (F8)? | Yes, one release after F7, with the fleet monitor moved to its own read-only credential first. | One owner login with a second factor replaces a shared static key. |
| N9 | Build order | F0, F1, F2, F3, F4, then F6, F7, F5, F8. | F1 before anything that reads cost; F2 is the half of "model control" the owner asked for first; F5 is independent and can move up. |

## 6. Readiness

- **Ready to build now, no decision needed:** F1.
- **In build:** F0, PR #922, with tests, two boundary-review rounds and screenshots.
- **Ready once Dror answers:** F2 (N1, N2 and D2), F3 (N3), F6 (N6), F7 (N7).
- **Needs F1 first:** F3's usage view, F4, F6's budget alerts.
- **Each slice, before a developer is briefed:** its section here becomes an implementation spec file with contracts and a test plan; security-path slices (F0, F2, F3, F4, F7, F8) get the boundary review; a slice with a migration gets the `-- rollback:` header and a regression plan before its deploy.

## 7. Non-goals

Payments, invoices and plan purchase. Anything an organizer sees. Upgrading or rolling back the control plane from a
browser. Sending anything to WhatsApp that the system starts. Replacing the fleet monitor.

## 8. State after the slices (2026-12-27)

| Slice | State | Pull request | Switched on by |
|---|---|---|---|
| F0 Models, first cut | Merged | #922 | `MODEL_CREDENTIAL_KEY_REF` for keys |
| F1 Ledger completeness | Merged | #925 | `USAGE_LEDGER_ENABLED`, `HERMES_ONESHOT_USAGE` |
| F2 Companion delivery | Merged | #926 | `KINERARY_COMPANION_MODEL_DELIVERY` |
| F3 Scoped bindings, the account page | Merged | #928 | (reads follow the Models page) |
| F4 Strategy profiles and limits | Merged | #934 | `STRATEGY_PROFILES_ENABLED` |
| F5 Helpfulness scorecard | Merged | #950 | `ASSISTANT_EVENTS_ENABLED` on the relay |
| F6 Provider status and budget alerts | Merged | #963 | `OWNER_PROVIDER_CHECKS_ENABLED`, `OWNER_ALERTS_ENABLED` |
| F7 Operations | Merged | #965 | `OWNER_OPERATIONS_ENABLED` |
| F8 Admin consolidation and housekeeping | Merged | #967 | `OWNER_PASSWORD_RESET_ENABLED` |

Every page and every new route ships switched off, and none is deployed by its merge. The runbook's owner dashboard section
(`docs/control-plane-vm-deployment.md`) is the list of switches and what each page shows while off.

**What takes effect at the next deploy whatever the switches say** (for the regression plan):

- The relay counts each refused system send (one upsert into `system_send_refusals`) and, where `OWNER_LIVE_ENABLED=1`, writes the
  document store's state onto its heartbeat row. Both are fire-and-forget; a failed write changes nothing the relay does (F7).
- The Telegram sign-up approval now runs through `decideSignupRequest`, the function the owner page also calls. Its checks (sender,
  signature, expiry) and its result are unchanged (F7).
- The admin routes share their status maps with the owner routes; their answers are unchanged (F7).
- The admin and operator key guards compare in constant time and answer a blocked address's wrong keys with 429; the API warns at
  start when either key is shorter than 32 characters (F8).
- Migrations: three tables and one partial index on the usage ledger (F6), three nullable columns on `relay_health` and one table
  (F7). All compatible.
- The compose files forward four more `OWNER_*` variables to the API; unset is off (F8).
- The owner pages' layout and wording for anyone already using them: the phone menu, stacked tables, state words (F8).

Still open after F8:

- **AC-30, N8:** the shared admin key and the `/admin` page are hardened, not retired.
- **N5:** the sampled conversation review (F5 built the scorecard only).
- **`@latest` model families** (F8-5): not built; needs its own spec.
- **Health facts nothing records:** the last verify result and the fleet monitor's last run (F7-7). Bookings and member changes in
  the live view (F7-8). Per-person live activity (N7).
- **Decisions built on the recommended default and still Dror's to confirm:** N1, N2, N3, N4, N6, N7, and D1 to D5 of the model
  settings spec.
- Each slice's own "left open" list, in its spec file.
