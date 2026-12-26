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
   address gets `429 {"error":"RATE_LIMITED"}` for its wrong keys for the rest of the minute (amended in section 8: the right key is never refused). A right key never counts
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

## 7. Built as: server and docs (2026-12-26)

The server half (section 3's switch, rules 1 to 6, AC-31, AC-F8-1 to AC-F8-4) and the documents. The page parts (rule 7, the account
page's button, the Cost layout) are the web half's and are not described here. Code: `owner-password-reset.ts`, `key-attempt-limiter.ts`,
and small edits in `owner-routes.ts`, `owner-auth.ts`, `server.ts` and `app.ts` (`adminAuth`, `operatorAuth`, one hook). Tests:
`owner-password-reset-db.test.ts`, `key-attempt-limiter.test.ts`, `owner-runbook.test.ts`.

### 7.1 The route, as answered

`POST /v1/owner/accounts/:id/password-reset`, a signed-in owner session with its CSRF token and our origin; **any owner key, read or act, is
refused 403 `SESSION_REQUIRED` before anything else runs** (the guard's `session` need), so no mail is handed over (AC-F8-2). Empty body.

| Answer | When | Audit outcome |
|---|---|---|
| `202 {"started": true}` | the portal's own mailer accepted the message | `started` |
| `404 {"error":"ACCOUNT_NOT_FOUND"}` | not a user id, no such account, or a deleted one | `unknown_account` |
| `503 {"error":"unavailable"}` | no mailer, no `web.public_origin`, or no address reader (no `owner.announcements.address_key_secret_ref`); or the provider refused the message | `unavailable`, `send_failed` |
| `409 {"error":"NO_EMAIL_SIGN_IN"}` | no password credential, the account is not active, or no address can be read for it (below) | `no_email_sign_in` |
| `429 {"error":"too_soon"}` | an accepted reset for this account in the last 15 minutes; or one is being sent now; or the self-service send budget for that address (or everyone) is used up and nothing was sent | `too_soon` |
| `500 {"error":"unavailable"}` | anything unexpected; the log line carries the error code only | (none) |

The order is: guard, 404, 503, 409, 429. With the switch unset the route is **not registered**, so it answers exactly as any unknown owner
path does for every caller (tested against a made-up path for eight kinds of caller). The account answer (`GET /v1/owner/accounts/:id`)
gains one field, `passwordReset: { enabled, available }`, and nothing else; `available` is true exactly where the route would not answer
404, 503 or 409 (the same function decides both), and the list answer is unchanged.

### 7.2 Departures from the sections above, and why

1. **"With the address on the account" cannot be read from the account.** The control plane keeps an address as a digest
   (`password_credentials.email_digest`), which cannot be mailed. The one mailable address is the organizers' encrypted store
   (`organizer-addresses.ts`, read by `addressFor(userId)`), and only while the account organizes a trip and the key is configured. So
   "no address" in rule 2 is the common case for a member, and for an organizer who has not signed in since the key was set. The route
   sends only when the address read has the same digest as this account's own password credential (otherwise `startPasswordReset`, which
   finds the account by digest, could start someone else's reset). **This widens that store's stated use ("announcements only") to this
   one reset, read in-process, never served;** the file's header says "announcements only" and was not edited here.
2. **`202` means a message was accepted, not that the function ran.** `startPasswordReset` returns nothing, sends nothing in silence when
   an address is over its hourly budget, and swallows a provider failure into a log line. The route hands it a mailer that records whether
   `send` was reached and returned; only an accepted message is `started: true`. Reached and refused: 503. Not reached: 429 `too_soon`.
3. **A log-only mailer counts as no mailer.** `server.ts` gives the route the portal's mailer only when it delivers (the announcements'
   own rule): a `log` mailer would answer `202 {"started": true}` and deliver nothing, which is a silent failure. On a development stack
   the log mailer is kept, so a developer can read the link.
4. **The link's base** is `web.public_origin`, passed from `server.ts` as the portal passes it. Nothing from the owner's request (Host,
   Origin, any `X-Forwarded-*`, Accept-Language) reaches the mail; a test sends hostile ones and compares the mail with the self-service
   mail for the same address. **The language is fixed to English:** the control plane stores no language for a person, and the owner's
   own header is not theirs.
5. **The 15 minutes** are read from the newest `owner.accounts.password_reset` audit row of that account whose outcome is `started`,
   compared with the owner clock (`deps.now`) because audit rows cannot be changed, so a test moves the clock. It therefore survives an
   API restart and is the same for every process; a refused click is audited but does not extend the window. It is as durable as the audit
   write, which is best effort (a failed write is logged and the person can be mailed again, still inside the self-service per-address
   budget of five an hour). Two clicks at once are held by an in-process set, so they send one mail.
6. **`passwordReset` is computed in `owner-routes.ts` (through `owner-password-reset.ts`), not in `owner-queries.ts`,** because deciding
   `available` needs the address reader and the mailer, which that file does not have.
7. **The limiter's 429 is an `onRequest` hook, and that goes beyond the brief's "`adminAuth` and `operatorAuth` only".** The two
   functions return a boolean to fifteen call sites that answer 401, so they cannot answer 429 themselves without editing every call site.
   One hook on the two prefixes answers it before any route runs, matching the decoded path and the route's own pattern (a percent-encoded
   spelling is still caught; tested); `adminAuth` and `operatorAuth` refuse a blocked address as well, so the block holds even where the hook
   does not match. **One limiter per key, not one for both.** The admin key and the operator key have separate budgets in `buildApp`, so a wrong operator
   key never spends the admin key's. The limiter lives in the app, not in the module, so two apps never share a budget.

### 7.3 The key guards

`adminAuth` and `operatorAuth` compare with `timingSafeKeyMatch` (secure-compare.ts), so the length and the first differing byte of the key
are not readable from the response time. For a right key, a wrong key, a missing key and an unconfigured key the answers are what they were
(401, 401, 401, 503).

Rule 6 as built (`key-attempt-limiter.ts`): ten wrong keys from one client address in a minute, counted from the first of them, and that
address is then answered `429 {"error":"RATE_LIMITED"}` (with `Retry-After`) until the minute is out for its wrong keys (first built as "even with the right key"; changed, see section 8), and
**even with no key**. The 429 is issued by one `onRequest` hook on the two route prefixes (`/v1/admin/`, `/internal/operator/`), before any
route runs; `adminAuth` and `operatorAuth` also refuse a blocked address, so a route that someone adds outside the prefixes is still
denied, as 401. Decisions:

- **Only a wrong, non-empty key counts.** A right key never does (AC-F8-3). **A missing or empty key header is the existing 401 and is not
  counted:** it is not a guess, and counting it would let anyone who can reach the route lock out an address that guessed nothing.
- **The address is `request.ip`.** The app builds Fastify with `trustProxy` only when `public_api.trust_proxy` lists the proxies, so a
  header the caller sets never names its address. **With no `trust_proxy`, every caller behind the proxy is one address, and ten wrong keys
  from anyone lock the real key out for a minute** (the runbook says so; the owner block already requires `trust_proxy`).
- **In memory, bounded** (4096 addresses; a new address in a full map drops expired entries, then the oldest), a restart forgets, the
  clock is injectable, and no key or part of one is ever passed to it or logged. A flood of distinct addresses can therefore make the map
  forget an address that was close to its limit; it cannot grow the process or refuse a new address.
- **The unconfigured key stays 503** and spends nothing: the 503 is answered by the route before `adminAuth` runs, and a blocked state can
  only come from counted failures.

### 7.4 AC-31, and the other acceptance criteria

- **AC-31** `docs/control-plane-vm-deployment.md`, "Owner dashboard: every page, what turns it on, and what it shows while it is off":
  a switches table (name, process, what it does, what it needs) and a pages table (page, what turns it on, what it shows while off).
  `owner-runbook.test.ts` reads the switch names from the source (every `OWNER_*_ENABLED` under `control-plane/api/src`, and the named
  usage-ledger, assistant-event, credential-key, companion-delivery, strategy-profile and one-shot-usage switches, each checked to be read by
  real code) and fails when one is missing from the section, when a switch has no row, when a row names a process that cannot run code
  reading it, or when an owner page has no row. It does **not** prove a process is not missing from a row, nor that a "shows while off"
  sentence is true of the page.
- **AC-F8-1** the response, headers, every audit row and every log line of the owner and the email context are scanned for the address, its
  local part, the token, `reset-password` and `#token=`.
- **AC-F8-2** a read key and an act key are 403 on the route, and the mailer's outbox and the token table stay empty.
- **AC-F8-3** the eleventh wrong admin key is 429; the right key from the blocked address works (section 8); the right key from another address works;
  forty right keys never block.
- **AC-F8-4** the admin and operator tests were run unchanged (admin-dashboard, admin-mutations, feature-switches, organizer-invite,
  trip-clear, owner-ops-db, owner-dashboard-db). Their wrong-key requests per app are below the limit; a request with a missing or empty
  key, which the existing tests send on every route, is deliberately not counted.

### 7.5 Found, not changed

The VM's compose file forwards `USAGE_LEDGER_ENABLED`, `OWNER_LIVE_ENABLED`, `MODEL_CREDENTIAL_KEY_REF` and a few others to the api, but
**not** `OWNER_PROVIDER_CHECKS_ENABLED`, `OWNER_ALERTS_ENABLED`, `OWNER_OPERATIONS_ENABLED` or (with this slice) `OWNER_PASSWORD_RESET_ENABLED`,
so setting them in the VM's env file does not reach the api. The runbook tells a deployment to confirm the variable is in the process and to
add the line when it is not; the compose file itself is outside this slice. The same gap was fixed twice before (PR #805, PR #810).

## 8. After the boundary review (2026-12-26)

Fixed here:

- **The right admin or operator key is never refused** (this replaces rule 6's "right key or not"). Several clients can share one
  address behind a proxy, and a limit that also stopped the right key let anyone lock the administrator out with ten requests a
  minute. A blocked address's wrong keys are answered 429; the right key passes.
- **A reset whose mail the provider refused also starts the 15 minutes**, so repeated clicks during a provider failure cannot use up
  the person's own reset budget.

Left open, on purpose (all low): the 15-minute rule is per API process and leans on the audit row being written (the self-service
budget of the reset itself still bounds it); the owner surface and the person share the self-service send budget; the window
compares the API's clock with the audit row's time; `passwordReset.available` tells a read key whether an account has an email
sign-in. And the standing one: `/v1/admin/` is still reachable through any public host that passes all of `/v1/` until a
deployment takes it off (runbook) or N8 retires it.

Second round: both fixes hold. Because the right key is never refused, an address can keep guessing while blocked, so the key's
length is the protection: the API warns at start when the admin or operator key is shorter than 32 characters (a warning, not a
refusal, so a deployment with a short key still starts), and the runbook asks for long random keys.
