# Owner dashboard F8: admin consolidation and housekeeping

Status: in build (2026-12-26) · Parent: `x-owner-dashboard-full.md` section F8 · Size: M · Tier: High
Security path: yes (the shared admin key's guard; a password reset for another person) · Migration: none ·
Live-trip behaviour: none

## 1. What the owner gets

- **Send a password reset to a person** from their account page. The person gets the same reset email they would get by
  asking for one themselves. The owner never sees, sets or receives a password or a link.
- **The shared admin key is harder to guess and to hammer**: compared in constant time, and failed attempts are limited.
- **Cost over time as a chart** on the Cost page's Day view, above the table that stays.
- **The Cost page reads better**: the chosen grouping looks chosen, and on a phone the table no longer pushes the page
  sideways.
- **A runbook** that lets a second deployment switch every owner page on without reading code, and CHANGELOG entries
  for the owner dashboard.

## 2. Decisions

| # | Decision | Taken as | Why |
|---|---|---|---|
| N8 | Retire the shared admin key and the `/admin` page | **Not in this slice.** Hardened only. | Dror has not answered N8, and its own recommendation is one release after F7 with the fleet monitor's credential checked first. AC-30 stays open. |
| F8-1 | What "reset a password" means | The owner starts the existing self-service reset for that person. Nothing else. | One reset path, one email, no password ever passes through the owner surface. |
| F8-2 | Who may start it | A signed-in owner session only. Not an API key. | It reaches a real person's inbox. |
| F8-3 | Rate | One per account per 15 minutes from the owner surface, and whatever limit the self-service path already has. | A button must not become a mail cannon. |
| F8-4 | The admin key off the public passthrough | Not here: which paths a public host passes is deployment configuration. Said in the runbook as a step. | Rule 6; and `/admin` still needs the routes until N8. |
| F8-5 | `@latest` model families | **Not built.** | It changes which model answers travellers when a catalogue entry is promoted. It needs its own spec and Dror's say on which families exist. |
| F8-6 | The chart | Drawn in the page as plain SVG. No chart library is added. | One chart does not justify a dependency. |

## 3. Switch

`OWNER_PASSWORD_RESET_ENABLED=1` on the API. Unset: the route answers as an unknown owner path and the account page
shows no button. The admin key hardening has no switch: it is the guard.

## 4. Behaviour rules

1. **The reset route** `POST /v1/owner/accounts/:id/password-reset` (session, mutation) calls the function the
   self-service route calls (`startPasswordReset`), with the address on the account. It answers
   `202 {"started": true}` when a mail was handed to the mailer and never returns the address, the token or the link.
2. **An account with no email sign-in** (no password credential or no address) answers `409 {"error":"NO_EMAIL_SIGN_IN"}`.
   An unknown account: 404. A second request inside 15 minutes: `429 {"error":"too_soon"}`. No mailer configured:
   `503 {"error":"unavailable"}`.
3. **Audit**: `owner.accounts.password_reset` with the account id and the outcome code. Never the address or the token.
4. **The person is told by the mail itself**, which is the existing reset mail, unchanged.
5. **The admin guard** (`adminAuth`) and the operator guard (`operatorAuth`) compare with `timingSafeKeyMatch`.
   Behaviour for a right key, a wrong key, a missing key and an unconfigured key is otherwise byte-for-byte what it is
   today.
6. **Failed admin or operator key attempts are limited**: after 10 wrong keys from one client address in a minute, that
   address gets `429 {"error":"RATE_LIMITED"}` for the rest of the minute, right key or not. A right key never counts
   as an attempt. The limiter is in memory, bounded in size, and never logs a key or any part of one.
7. **The chart** shows cost per day for the chosen range: one bar per day, a labelled value axis, the day under every
   few bars, each bar's exact figure reachable by hover and by keyboard, and a text alternative (the table below it is
   the same data). Days with unknown-cost calls are marked, with the count in the bar's label. An empty range shows the
   existing empty sentence and no chart.

## 5. Acceptance

- **AC-30** stays open (N8).
- **AC-31** The runbook's owner dashboard section names every owner page, the switch or profile block that turns it
  on, the process it is set on, and what the page shows while it is off. A test or a check compares the switch names
  in the runbook with the names the code reads.
- **AC-F8-1** No response, audit row or log line of the reset route carries an address, a token or a link.
- **AC-F8-2** A read key and an act key are refused on the reset route and no mail is handed over.
- **AC-F8-3** The eleventh wrong admin key in a minute from one address is answered 429; a right key from another
  address still works; a right key alone never trips the limit.
- **AC-F8-4** The admin and operator routes' existing tests pass unchanged.

## 6. Not built here

Retiring the admin key and the `/admin` page (N8, AC-30). Taking `/v1/admin/` off a public host (deployment
configuration; a runbook step). `@latest` model families. A statement timeout for owner reads.
