# Owner dashboard: live monitoring, model control, accounts, cost

Status: draft (2026-12-03) · Issue: (to file) · Track: T-owner · Size: L · Tier: High (auth, a new external surface, model routing)

## Why

The owner (super admin) runs every trip, every model and every bill, and today sees them only through SSH, logs and
one-off queries. This page and its API make the running service legible and steerable from one place, without SSH.

## Scope

1. **Live monitoring.** Active trips; per trip, who is active and through which channel (Telegram, WhatsApp, web chat);
   the trip's changes (plan, bookings, members, switches) as a timeline; the companion's helpfulness score.
2. **Model control.** One settings page that says which model serves which part: companion (per trip, with fallbacks),
   relay tasks (interpret, extract, vision, judge, each with a fallback), interview, enrichment, and anything added
   later. It replaces editing `vm.env` and Hermes profiles by hand. Modelled on the BHMF-crm settings page (owner to
   share a screenshot or link; it is outside this repository).
3. **Accounts.** Every account with its trips, active trips and last activity. Open one account: change its model per
   service, set a limit (tokens or cost per day or month, or off), and see what it used.
4. **Cost.** Tokens and cost sliced by trip, by service, by user, and by model, as totals and over time, with the same
   slices inside one user and one trip.
5. **Separate surface.** Its own URL, its own owner login (user and password, plus a second factor), and an owner API
   that reads everything the page shows and performs every action it offers.

## How (proposed)

### A. One usage ledger (the base for 3 and 4)

A table `model_usage_events`: time, trip, user (when known), service (companion | relay.interpret | relay.extract |
relay.vision | relay.judge | interview | enrichment | …), runner, provider, model, input and output tokens, cached
tokens, latency, outcome (ok, fallback used, error code). Cost is computed from a `model_prices` table (per provider and
model, per million tokens, dated) so a price change does not rewrite history.

- **Relay tasks:** `model-runner.ts` already returns `ModelUsage` per call. Write it to the ledger in the one place every
  task result passes.
- **Companions (Hermes):** Hermes records each session's tokens. A worker job reads them every few minutes per profile,
  deduplicated by session and turn id, and maps profile to trip.
- **Interview and enrichment:** the same ledger write at their model calls.
- Privacy: the ledger holds counts and ids only, never message text.

### B. Model settings in the database, not in env files

A `model_bindings` table: scope (global | trip | user), service, primary (runner, model, effort, timeout), ordered
fallbacks, and who changed it and when, with the history kept. Env values stay as the defaults the table falls back to.

- **Relay** reads bindings at each call (cached briefly), which removes the restart for a model change.
- **Companions:** a change writes the Hermes profile through the existing companion step (`trip-rollout --steps
  companion`), never by hand edit, and shows which trips still need a restart.
- **"Latest model" rule:** a binding may name a family (`claude-sonnet@latest`). A small `model_catalog` resolves it,
  and the owner promotes a new version once.
- **Limits:** per user and per trip budgets; when a limit is reached the binding moves to a cheaper fallback or stops
  with a clear message to the person (owner chooses which).

### C. Live view

Server-sent events from the control plane: message in and out per trip and channel (counts and ids, no text), trip
changes from the existing audit and plan-change tables, and gateway and relay health. The page subscribes; the API
offers the same stream.

### D. Helpfulness

The scorecard from `.agents/skills/trip-assistant-experience-evaluation/` (`references/control-plan-metrics.md`):
computed per trip and per day from events already recorded (answered vs unanswered, fallback replies, corrections,
repeat questions, actions completed), plus an optional sampled LLM review. Sampled review reads conversation text, so it
follows the alpha-tester data policy and is off unless the owner switches it on per trip.

### E. Surface and auth

- **URL:** a separate host, e.g. `owner.<domain>`, served by the portal app as its own route tree; not linked from the
  organizer dashboard.
- **Login:** a separate `owner_accounts` credential (user and password, TOTP second factor), never an organizer
  account, short sessions, lockout after failures, every action in the audit log.
- **API:** `/v1/owner/*` with owner API keys (named, scoped read | act, revocable, never shown twice). The page uses
  the same API, so every page action is an API action.
- Boundary review is required (new auth surface, CLAUDE.md "Security-sensitive paths").

## Slices (each shippable, each behind a switch)

| Slice | What | Depends on |
|---|---|---|
| S1 | Owner login, URL, API keys; accounts and trips list with activity counts (read-only) | — |
| S2 | Usage ledger + prices; cost by trip, service, user, model | S1 |
| S3 | Model bindings in the DB; settings page; per-user and per-trip model and limits | S2 |
| S4 | Live view (SSE): active trips, per-user channel activity, trip-change timeline | S1 |
| S5 | Helpfulness scorecard per trip and per day; optional sampled review | S4 |

## Suggested additions (owner to accept or drop)

- Budget alerts to the ops group (daily cost per trip or user over a threshold; a fallback rate above X%).
- A health panel: relay, gateways, WhatsApp bridge, document store, last verify result, current release per trip.
- One-click actions already behind routes: retry or suspend a trip's build, switch a feature on one trip, restart one
  companion, roll back the last release (with the existing guards).
- Provider status: key valid, credit left (where the provider reports it), last failure. The 2026-12-03 credit outage
  would have shown here first.
- Export (CSV) of every cost slice.
- Model experiments: give one trip a different model and compare helpfulness and cost.

## Acceptance criteria (draft)

- AC-1 The owner surface answers only on its own host; an organizer session gets 401 there.
- AC-2 Login needs user, password and TOTP; five failures lock for 15 minutes; every owner action is in the audit log.
- AC-3 Every relay, companion, interview and enrichment model call produces one ledger row with tokens and a cost.
- AC-4 Cost totals by trip, service, user and model add up to the same grand total for any date range.
- AC-5 A model change for one service and one trip reaches the relay without a restart, and reaches the companion
  through the companion step, with the change recorded.
- AC-6 A user over their limit gets the configured behaviour, and the owner sees it on the user's page.
- AC-7 The live view shows a message on Telegram, WhatsApp and web chat within 5 seconds, without its text.
- AC-8 Every page action is available through `/v1/owner/*` with an act-scoped key, and refused with a read key.

## Open decisions

1. Host name for the owner surface.
2. Second factor: TOTP (recommended) or none for now.
3. Limit behaviour: switch to a cheaper fallback, or stop with a message.
4. Helpfulness sampled review: allowed at all, and on which trips.
5. The BHMF-crm settings page: a screenshot or link to model the settings page on.
