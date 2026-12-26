# Owner dashboard F6: provider status and budget alerts

Status: in build (2026-12-26) · Parent: `x-owner-dashboard-full.md` section F6 · Size: M · Tier: High
Security path: yes (owner auth surface, provider credentials) · Migration: yes, compatible · Live-trip behaviour: none
(nothing is sent to a traveller; alerts go to the operator's chat only)

## 1. What the owner gets

- On the **Models** page, each provider says: is the key accepted, when that was last checked, when a call last failed
  and how, how often a backup model answered in the last 24 hours, and the credit left where the provider reports it.
- On the **Cost** page, an **Alerts** section: three thresholds the owner can change, and the alerts of the last 14 days.
- Alerts arrive in the operator notices chat (the ops group), once per subject per day.

No new page and no new navigation entry: both parts sit on pages the owner already opens for the same question.

## 2. Decisions

| # | Decision | Taken as | Why |
|---|---|---|---|
| N6 | Thresholds and destination | Recommended defaults, owner-editable: a trip over 5 dollars a day, an account over 10 dollars a day, a backup rate over 20 percent. To the operator notices chat. | Dror has not answered N6; a setting makes the answer a data change. |
| F6-1 | Where a failure comes from | The usage ledger's `outcome`, read at request time. Nothing new is recorded on the call path. | The ledger already has one row per call with `unauthorized`, `rate_limited` and the rest. AC-25 then needs no second writer. |
| F6-2 | The day | The UTC day, for the once-a-day rule and for every "today" in an alert. The alert text says "UTC". | One boundary for every subject; the ops chat has no single reader zone. |
| F6-3 | Who may do what | Reading status and alerts: a read key, an act key or a session. Changing thresholds: an act key or a session. "Check now": a signed-in session only. | "Check now" unseals a credential (AC-17). A threshold is a number. |
| F6-4 | Credit left | Asked only of a provider whose own documentation names a key-scoped endpoint for it. Every other provider shows nothing. | A guessed endpoint is a credential sent to a URL nobody verified. |
| F6-5 | Channel | Telegram, through the existing operator notice path. Nothing to WhatsApp, nothing to a traveller. | Standing decision 2026-12-09. |
| F6-6 | A backup-rate alert needs volume | It is raised only when the day has at least 20 calls. | Two calls, one on the backup, is not a 50 percent problem. |

## 3. Switches (both off unless set)

| Switch | Process | Off means |
|---|---|---|
| `OWNER_PROVIDER_CHECKS_ENABLED=1` | API | No daily check runs. The page still shows the ledger's facts and the last check made by hand. |
| `OWNER_ALERTS_ENABLED=1` | API | Nothing is evaluated and nothing is sent. The Alerts section says alerts are off; thresholds can still be saved. |

The daily check also needs the credential store (`MODEL_CREDENTIAL_KEY_REF`); without it there is nothing to check.

## 4. Behaviour rules

1. **A check reads a status code and nothing else.** It reuses `verifyCredential`. The provider's response body is never
   stored, logged or returned. What is stored per provider: the outcome (`accepted`, `rejected`, `unreachable`,
   `not_checkable`), when, and whether the daily job or the owner asked.
2. **The daily check** runs once per UTC day for every saved credential, from the API process. A restart does not repeat
   a check already made that day.
3. **Status is one read.** `GET /v1/owner/models/status` answers per provider from: the saved credential's metadata
   (never the value), the last check, and the ledger for the last 24 hours (calls, calls not `ok`, calls where a backup
   answered) and the latest call that was not `ok` (outcome, time, service).
4. **A ledger provider the catalogue does not know** is listed under its stored name, with ledger facts only.
5. **An alert is one row**, unique on kind, subject and UTC day. The row is written first; only the writer of a new row
   queues the notice. A second evaluation the same day changes nothing.
6. **Kinds and subjects:** `trip_cost` (subject: the trip id), `account_cost` (the user id), `backup_rate` (subject
   `fleet`), `credential_refused` (the provider id; raised by a check that was `rejected` or a ledger call that was
   `unauthorized` that day).
7. **Cost in an alert is the Cost page's cost** (same function, same prices). When some of the subject's calls that day
   have no known cost, the alert says how many: the figure is then a floor, and it says so.
8. **Alert text** names the subject by id only, the figure, the threshold and "UTC". No slug, no name, no email, no
   message text, no credential or part of one, no provider response.
9. **A threshold of zero or empty switches that alert off.** Bounds: dollars 0 to 10000, percent 0 to 100.
10. **Evaluation** runs every 5 minutes while the switch is on. A failure to evaluate is logged with a code and the
    next pass runs; the API never stops for it.
11. **No destination, no loss:** with no operator notices chat configured the notice follows the outbox row's own
    recipient (the super-admin chat), as every operator notice does today. With neither, the alert row is still
    written and the page shows it as "not sent".

## 5. Contract

All under the owner host gate. Refusals as every owner route: 401 or 404 with the standard bodies.

### 5.1 `GET /v1/owner/models/status` (read)

```json
{
  "checksEnabled": true,
  "generatedAt": "2026-12-26T10:00:00.000Z",
  "providers": [
    {
      "id": "anthropic", "label": "Anthropic", "known": true,
      "credential": { "configured": true, "source": "saved" },
      "check": { "outcome": "accepted", "checkedAt": "2026-12-26T03:00:00.000Z", "by": "daily" },
      "credit": { "remainingUsd": 12.4, "checkedAt": "2026-12-26T03:00:00.000Z" },
      "lastFailure": { "outcome": "rate_limited", "at": "2026-12-26T09:41:00.000Z", "service": "relay.interpret" },
      "lastDay": { "calls": 412, "failed": 3, "backupCalls": 9, "backupRate": 0.0218 }
    }
  ]
}
```

`check`, `credit` and `lastFailure` are `null` when there is none. `backupRate` is `null` when `calls` is 0.
`credential.source` is `saved`, `environment`, `none` or `unknown`. `check.by` is `daily` or `owner`.

### 5.2 `POST /v1/owner/models/status/check` (session, mutation)

Checks every saved credential now. Answers the same body as 5.1. `503 {"error":"unavailable"}` without the credential
store. Audited as `owner.models.check` (target: `providers`), with the count checked, never an outcome per key.
At most one run per 30 seconds: `429 {"error":"too_soon"}`.

### 5.3 `GET /v1/owner/alerts` (read)

```json
{
  "enabled": true,
  "destination": "notices_chat",
  "settings": { "tripDailyUsd": 5, "accountDailyUsd": 10, "backupRatePercent": 20, "changedAt": null, "changedBy": null },
  "alerts": [
    { "id": "alr_…", "kind": "trip_cost", "subject": "trip_…", "day": "2026-12-26", "value": 6.2, "threshold": 5,
      "unknownCostCalls": 3, "raisedAt": "2026-12-26T09:00:00.000Z", "sent": "sent" }
  ]
}
```

`destination` is `notices_chat`, `owner_chat` or `none`. `sent` is `sent`, `queued` or `not_sent`. Alerts: the last 14
UTC days, newest first, at most 200.

### 5.4 `PUT /v1/owner/alerts/settings` (act, mutation)

Body: `{ "tripDailyUsd": 5, "accountDailyUsd": 10, "backupRatePercent": 20 }`, each a number or `null`. Answers the
5.3 body. `400 {"error":"bad_threshold"}` outside the bounds. Audited as `owner.alerts.settings`.

## 6. Storage (one compatible migration)

- `model_provider_checks`: provider (primary key), outcome, checked_at, asked_by (`daily`, `owner`), credit_remaining_usd
  (nullable), credit_checked_at (nullable).
- `owner_alert_settings`: a single row; three nullable thresholds, changed_by, changed_at.
- `owner_alerts`: id, kind, subject, day, value, threshold, unknown_cost_calls, raised_at, outbox id (nullable);
  unique (kind, subject, day).

Rolling back leaves the three tables unread. No existing table changes.

## 7. Page

**Models, per provider card**, under the existing key line, at most three short lines, each shown only when it has
something to say:

- "Key accepted, checked 2 hours ago" · "Key refused, checked 2 hours ago" (danger colour) · "Could not reach the
  provider, checked 2 hours ago".
- "Last failed call: usage limit reached, today 09:41" (words, not the stored outcome).
- "A backup model answered 2% of 412 calls in the last 24 hours" and, where reported, "Credit left: $12.40".

One "Check keys now" button for the section, shown to a signed-in session only. The section refreshes every 30 seconds.

**Cost, an "Alerts" section** closed by default (a disclosure): three number fields with units, one Save button, and
below them the recent alerts as one line each ("26 Dec · Trip trip_… cost $6.20, over $5.00 · sent"), the subject
linking to its owner page. When alerts are off: one sentence saying so. When there are none: "No alerts in the last 14
days."

## 8. Acceptance

- **AC-25** A ledger row with outcome `unauthorized` or `rate_limited` shows as that provider's last failure on the next
  read of 5.1, with no other process involved.
- **AC-26** Two evaluations on the same UTC day raise one alert and queue one notice. The notice names the subject by
  id and carries no credential, hint, slug, name or message text.
- **AC-F6-1** No route, audit row, log line or notice here carries a credential or a provider's response body.
- **AC-F6-2** "Check now" is refused for a read key and an act key, and stores nothing when refused.
- **AC-F6-3** With both switches unset, no check runs, nothing is evaluated and nothing is queued.
- **AC-F6-4** A cost alert over calls with unknown cost says how many calls are left out.

## 9. Test plan

Pure: outcome wording, threshold validation, alert text, UTC-day rule, the 20-call floor. Database, over real HTTP: the
auth matrix for all four routes, AC-25, AC-26 (two passes, one row, one outbox row), the notice text, switches off,
unknown-cost count, the 30-second rule, the daily check not repeating after a restart, a seeded credential value absent
from every response, audit row and log line. Web: every state of the provider lines and the Alerts section, at 390 and
1280 pixels.

## 10. Built as (server half, 2026-12-26)

What was built differently from sections 1 to 9, and why. Files: `owner-provider-status.ts`, `owner-alerts.ts`, the migration
`20261226100000_owner_provider_status_alerts.sql`; wiring in `owner-routes.ts` and `server.ts`.

- **The ledger names runners, the page names credentials.** `model_usage_events.provider` holds the runner kind (`claude`, `codex`,
  `openrouter`, `hermes`), not the catalogue's `anthropic`, `claude_cli`, `codex_cli`, `openrouter`. One table
  (`LEDGER_PROVIDER_ALIAS`, `owner-provider-status.ts`) says `claude` is shown under `anthropic` and `codex` under `codex_cli`;
  `openrouter` matches as it is; anything else (`hermes`) is listed as `known: false` under its own name (rule 4). A call served by the
  Claude CLI token is also a `claude` call, so it is counted on the Anthropic card: the ledger cannot tell the two credentials apart.
  `credential_refused` uses the same names for its subject. Spec gap: section 5.1's example has `anthropic` rows in the ledger, which the
  ledger never writes.
- **Credit left (F6-4): OpenRouter only.** Its documentation names `GET https://openrouter.ai/api/v1/key` for a standard key
  (<https://openrouter.ai/docs/api-reference/limits>, read 2026-12-26). `credit.remainingUsd` is that answer's `data.limit_remaining`:
  what is left of the KEY's own spending limit in its reset window, not the account's balance (`/credits` needs a management key and is
  not used). A key with no limit, or any answer that is not a plain non-negative number, gives `credit: null`. The only field read is
  `limit_remaining`; the body is never kept or logged. Not verified against a live key: the tests use an injected fetch.
- **A check's credit is asked in a second request** to the same URL after the status check says `accepted`, because `verifyCredential` reads
  a status code and must keep doing so.
- **`value` and `threshold` per kind** (section 5.3 left them open): `trip_cost` and `account_cost`, dollars and the dollar limit;
  `backup_rate`, a percent to two places and the percent limit; `credential_refused`, the number of refusals seen that UTC day (refused
  calls, plus one for a refused check) and `threshold: null`. The notice for `backup_rate` also carries the day's call count (in the outbox
  payload, not in the alert row).
- **`lastFailure` looks back 30 days**, not forever (the ledger is indexed by time). `lastDay` is the 24 hours before the request, from the
  injected clock.
- **A check "today" is any check on the UTC day**, by the daily job or by hand: a hand-made check on the day spares that credential the daily one.
  A credential removed from the store shows no `check` (the stale row is left in the table, unread).
- **A zero threshold is stored as null.** `GET` answers `null` for an alert that is off; the defaults (5, 10, 20) apply only until the first save.
  All three keys are required in the `PUT` body; a missing key is `bad_threshold`.
- **Destination.** The alert row is written first; with a notices chat or the super-admin chat the notice is an `operator_owner_alert` outbox
  row addressed to `operatorNoticesChatId ?? operatorChatId` (the dispatcher's `chatForOutboxRow` still redirects it at send time). The
  dispatcher needed three changes (outside the brief's list, in `outbox-dispatcher.ts`): it now selects that type beside trip rows (it has
  no trip), words it with `ownerAlertText` before the generic `operator_` wording (which leads with a trip title), and nothing else.
  The audit union is in `owner-auth.ts`, not `owner-routes.ts`, and got the two new actions there.
- **The reads are not audited** (nor are the helpfulness reads); the two writes are. The check's audit row carries the count of keys checked.
- **Switches** are read as `=== "1"` in `server.ts` (`OWNER_PROVIDER_CHECKS_ENABLED`, `OWNER_ALERTS_ENABLED`) and by the loop starters; the
  routes answer either way. With checks on and no credential store the API logs `owner_provider_checks.no_credential_store` once and starts nothing.

## 11. After the boundary review and the real-route screenshots (2026-12-26)

Fixed in this slice:

- **A provider name reported by a sidecar is never trusted.** The interview sidecar's usage report takes `provider` from the request,
  within the ledger's pattern, so an organizer's own interview token could write any such string. Calls reported that way
  (`REPORTABLE_SERVICES`) are now left out of the provider cards (second round: even under a catalogue name they could fake a refused key on a card), of the backup-rate alert
  and of the refused-key alert, and a refused-key alert is raised and worded only for a catalogue provider, by its label. The alias
  lookup no longer reads inherited keys (`constructor` stopped every alert for the day).
- **At most ten unknown providers are listed**, the busiest first, and the latest-failure read has its own partial index.
- **"Check keys now" is audited whether or not the run finished** (`failed: true` when it did not).
- **A limit crossed just before midnight UTC** is raised by the passes of the next day's first 15 minutes, for the day it happened.
- **The refused-key notice carries no count** (the row is written at the first refusal of the day, so a count was a frozen number).
- **Page wording:** the alert list shows the trip's short name or the account's given name as the link (the chat notice stays
  id-only); "with unknown cost", the Cost page's own word; "waiting to send"; "All trips"; the closed summary says when alerts are
  sent nowhere; a provider's card says how often it "stepped in as the backup", which is what the ledger records.

Left open, on purpose:

- The sidecar route still accepts any provider string in the ledger's pattern. Closing it to a list of runner kinds is the source fix
  and belongs to that route's own change.
- No statement timeout on the status read. The 30-second rule for "Check keys now" is per process.
- A changed limit does not re-evaluate alerts already raised that day.
- The ledger cannot tell an Anthropic API key from a Claude CLI token: calls by either count on the Anthropic card.
- The OpenRouter key-limit read and a real notice in the operator chat have not run against the real services.
- Second review round, left open: the account name and the trip's short name in the alert list are text an organizer chose (as on
  the Accounts and Trips pages); the latest-failure read still sorts the look-back's failed rows; an outage of more than 15 minutes
  across midnight UTC still loses that day's last alert; a refused key seen only by the interview sidecar shows nowhere here.
