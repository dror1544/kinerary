# Owner dashboard: live monitoring, model control, accounts, cost

Status: approved by Dror (2026-12-04) · Issue: (to file) · Track: T-owner · Size: L · Tier: High (auth, a new external surface, model routing)

## Why

The owner (super admin) runs every trip, every model and every bill, and today sees them only through SSH, logs and
one-off queries. This page and its API make the running service legible and steerable from one place, without SSH.

## Scope

1. **Live monitoring.** Active trips; per trip, who is active and through which channel (Telegram, WhatsApp, web chat);
   the trip's changes (plan, bookings, members, switches) as a timeline; the companion's helpfulness score.
2. **Model control.** One settings page that says which model serves which part: companion (per trip, with fallbacks),
   relay tasks (interpret, extract, vision, judge, each with a fallback), interview, enrichment, and anything added
   later. It replaces editing `vm.env` and Hermes profiles by hand. Modelled on the owner's other product's settings pages:
   `apps/web/src/components/settings/AiProvidersSettings.tsx` (per task, an ordered list of provider slots, each with
   a model, a "+ fallback" button, and a provider table with capability badges Tools, JSON, Stream, Web, Files and the
   tasks each provider serves) and `UsageSettings.tsx` (group-by tabs, a period picker, totals for calls, tokens in
   and out and dollars, one row per group).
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
- **Strategy profiles (decided 2026-12-03).** The owner defines named profiles, for example "Free" and "Paid". A
  profile holds, per service, the model chain, the limits (tokens or cost, per day or month, per user and per trip) and
  what happens at a limit: switch to a named cheaper chain, or stop with a clear message to the person. A profile is
  applied to users, either one by one or as the default for new accounts. A user may also carry their own overrides on
  top of their profile, and the page shows which value comes from where.

### C. Live view

Server-sent events from the control plane: message in and out per trip and channel (counts and ids, no text), trip
changes from the existing audit and plan-change tables, and gateway and relay health. The page subscribes; the API
offers the same stream.

### D. Helpfulness

The scorecard from `.agents/skills/trip-assistant-experience-evaluation/` (`references/control-plan-metrics.md`):
computed per trip and per day from events already recorded (answered vs unanswered, fallback replies, corrections,
repeat questions, actions completed), plus a sampled LLM review of conversations (decided 2026-12-03): the review may
read conversation text, but it outputs insights only. No text leaves the review. Any example of an issue is described
by role only (organizer, participant, the companion), never by name, phone or chat id.

### E. Surface and auth

- **URL (decided 2026-12-03):** `owner.ara-united.store` for this deployment. The host is configuration, never named
  in code (hard rule 6). It's served by the portal app as its own route tree and isn't linked from the organizer
  dashboard.
- **Login (decided 2026-12-03):** a separate `owner_accounts` credential: user and password plus a required TOTP code
  from an authenticator app, with enrolment by QR code and one-time recovery codes. It's never an organizer account.
  Sessions are short, failures trigger a lockout, and every action goes in the audit log.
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
| S6 | Announcements: email and bot messages to active users about new features (proposed 2026-12-04) | S1 |

## S6. Announcements to active users (asked and approved by Dror 2026-12-04)

Dror: *"Allow also interacting with active users, so we can email them, send them messages through the bots on new
coming features."*

**What it is.** An owner page (and `/v1/owner/announcements`, act-scoped key) to write one announcement and send it to a
chosen audience by email, by a bot direct message, or both. It is for product news ("photo captions can now be
edited"), not for trip content.

**What exists already.** Email goes out through `mailer.ts` (Resend), which today sends sign-up and password-reset
mail. The relay can message a person in a direct chat with the bot when that person has started one. Nothing sends to
many people at once, and nothing records who agreed to hear from us.

**How (proposed).**
- **Audience picker:** organizers (account holders), members of trips in a chosen state (active, upcoming, past), or
  one trip. A count of recipients per channel shows before sending.
- **Draft, preview, test, send.** The owner writes the text (Hebrew and English, as the site does), sends a test to
  themself on each channel, then sends. A sent announcement cannot be edited, only followed by another.
- **Delivery:** a queue, rate-limited per channel, sent in each recipient's daytime (the trip's local 09:00-20:00 rule,
  as for scheduled messages). Every send is one audit row: announcement id, recipient user id, channel, result. No
  address, chat id or text is copied into the log.
- **Opt-out:** every email carries an unsubscribe link (one click, no login). Every bot message ends with "reply STOP
  to stop product news"; the relay treats STOP in a DM as the opt-out. An opted-out person is never sent product news
  again on that channel, and the page shows them as excluded.

**Decisions (Dror, 2026-12-04):**
1. Organizers by default with the opt-out; members only after they say yes; children never.
2. Email and Telegram DM, plus an optional per-announcement tick to post into an organizer's **Telegram** trip group.
   Never WhatsApp (ban risk on the unofficial client), DM or group.
3. Members of a running trip get nothing until it ends, and its group gets no post; organizers still get theirs.
4. Built right after S2, before S3.
5. Email: organizers' addresses stored encrypted, captured at sign-up and next sign-in; members' never (Dror, 2026-12-05).
   *How it was built:* AES-256-GCM under a key from a profile secret reference (`owner.announcements.address_key_secret_ref`); an
   address is stored only for an account that organizes a trip, at a successful email or Google sign-in (an address is not in hand at
   the sign-up request's verification step, so a new account is captured at its first sign-in after it has a trip); no key, nothing is
   stored; the address is removed with the account and is never in a log, an audit row, a delivery row or an owner-API response.

**As proposed (kept for the record):**
1. **Who may receive by default.** Recommended: organizers yes, with the opt-out. Trip members only after they say yes
   (a prompt in the bot DM or on the site). Children are never addressed. *Alternative:* everyone with an account.
2. **Channels.** Recommended: email and Telegram DM. **Not WhatsApp**: the bridge is an unofficial client, and bulk
   sending is the pattern that gets a number banned, which would take the trips' WhatsApp groups down with it.
   **Not into trip groups**: a product note in a family's group mid-trip is noise. *Alternative:* allow the group
   with a per-announcement tick, organizer's trips only.
3. **Mid-trip.** Recommended: members of a trip that is running now get nothing until it ends; organizers still do.
4. **Order.** Recommended: after S2 (cost), before S3. It needs S1 only.

**Acceptance (draft).**
- AC-11 An announcement reaches only the chosen audience; the recipient count shown before sending equals the rows sent.
- AC-12 An opted-out person (unsubscribe link or STOP) gets nothing on that channel, and the opt-out needs no login.
- AC-13 No send goes to WhatsApp, none goes to a member who has not agreed, and a trip group gets a post only when the
  announcement ticks it, the group is Telegram, and its trip is not running.
- AC-14 The audit log holds ids and results only, never an address, chat id or the text.
- AC-15 A test send reaches only the owner.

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
- AC-9 A strategy profile applied to a user sets their model chains and limits; a user override wins over the profile,
  and the page shows the source of each value.
- AC-10 The helpfulness review's output contains no name, phone number, chat id or quoted message. Examples name a
  role only.

## Decisions (Dror, 2026-12-03)

1. Host: `owner.ara-united.store`.
2. Login needs a TOTP code from an authenticator app.
3. Limits come from owner-defined strategy profiles (for example Free and Paid) that are applied to users. Each profile
   says what happens at a limit.
4. The helpfulness review may read text but shares insights only, with examples described by role, never by person.
5. The settings and usage pages follow the owner's other product's AI providers and usage settings pages. Cost is what the provider reports, with a dated price table only as the fallback (decided 2026-12-06).
