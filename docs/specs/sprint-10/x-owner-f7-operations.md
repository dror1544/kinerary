# Owner dashboard F7: operations in the owner surface

Status: in build (2026-12-26) · Parent: `x-owner-dashboard-full.md` section F7 · Size: L · Tier: High
Security path: yes (owner auth surface; actions that change a trip) · Migration: yes, compatible · Live-trip behaviour:
only what the owner starts from the page, one trip at a time

## 1. What the owner gets

Today these sit behind the shared admin key (`/v1/admin/*`, the `/admin` page), a command line, or Telegram. F7 gives
them the owner's own login, second factor and audit trail:

- **One new page, "Operations"**, in the Monitor group, with three tabs: **Sign-ups** (pending approvals, the funnel),
  **Failures** (failed jobs, redacted, each with what can be done), **Releases** (the control plane's commit, the
  releases and their status).
- **On a trip's owner page**: its release and companion state; Retry, Suspend and Resume; its feature switches, each
  switchable for that trip.
- **On the Live page**: two more health facts (document store, refused system sends) and one more kind of change
  (a feature switch changed).

Nothing here replaces the admin routes yet: they stay until N8 is answered (F8).

## 2. Decisions

| # | Decision | Taken as | Why |
|---|---|---|---|
| N7 | Live view by person | Stays by role (recommended). | Dror has not answered; the account page is where one person is shown. |
| F7-1 | Actions are wrappers | Every action calls the function the admin route or the command line calls: `retryTripViaAdmin`, `suspendTrip`, `resumeTrip`, `setFeatureSwitch`, and the sign-up decision's own state change. No second implementation. | AC-27: same guards, same refusals. |
| F7-2 | Who may act | Reading: read key, act key, session. Acting: act key or session. | AC-28. |
| F7-3 | One trip at a time | The owner switch route takes a trip and nothing else. It never accepts the every-trip or new-trips scope; those stay a command. | AC-29, and the "ask the owner first" list. |
| F7-4 | A trip in use | Switching on a trip at `ready_private` or later is refused unless the request says `live: true`; the page asks first, naming the trip and the switch. | The existing `LIVE_REQUIRED` rule, kept. |
| F7-5 | "Test trip" | Not a thing in the code. The page does not invent it. | The spec's phrase had no counterpart; a draft trip already switches without `live`. |
| F7-6 | Sign-up decisions | Approve and Reject from the page make the same state change the Telegram buttons make, recorded under the owner, with an audit row (the Telegram path writes none today; this adds one for the page only). A request already decided answers 409. Approving creates the draft trip and the membership; it does not provision. | One decision, two doors. |
| F7-7 | Health facts not in the database | Document store state and refused system sends get recorded by the relay (below). The last verify result and the fleet monitor's last run are not recorded anywhere the API can read: not shown, said under "Not built". | No number is shown that nothing measures. |
| F7-8 | Changes not recorded | Bookings live in each trip's own site; member changes are updated in place with no history. Neither is added to the live view here. | Same rule. |
| F7-9 | Releases | Read-only. No upgrade, rollback, promote or rollout from the page. | Non-goal of the parent spec. |

## 3. Switch

`OWNER_OPERATIONS_ENABLED=1` on the API. Unset: every route in section 5 answers 404 like an unknown owner path, the
page says operations are off, and the trip page shows no actions. The relay's two recordings (section 6) are written
whenever the relay runs the migration's tables; they are counters and need no switch.

## 4. Behaviour rules

1. **Same refusals.** An owner action returns the wrapped function's own refusal code and the HTTP status the admin
   route gives it. A refusal is audited where the wrapped function audits it.
2. **Audit under the owner.** Every action writes an owner audit row (who, session or key, target trip or request, the
   outcome code). Actions: `owner.ops.retry`, `owner.ops.suspend`, `owner.ops.resume`, `owner.ops.switch`,
   `owner.ops.signup_decide`. Reads reuse `owner.read.ops`.
3. **Suspend needs a reason**, validated by the existing rule; the page has one text field for it.
4. **Failures are redacted** by the existing function; the page never shows a job's result.
5. **A switch the registry does not know is refused**; the page lists only registered switches, with the registry's
   own description, the value in force for this trip and where it comes from (this trip, every trip, new trips, default).
6. **No free text from a person is shown** except the suspend reason the owner typed, and the sign-up request's own
   fields that the Telegram approval message already shows.
7. **Counts only** for refused system sends: day, channel, count. No recipient, no text.

## 5. Contract

All under the owner host gate; refusals as every owner route.

| Route | Need | Answers |
|---|---|---|
| `GET /v1/owner/ops/signups` | read | `{ pending: [{ id, requestedAt, ...the fields the approval message shows }], funnel: <getFunnelSummary>, decided: [last 20: id, state, decidedAt, by] }` |
| `POST /v1/owner/ops/signups/:id/decide` | act | body `{ decision: "approve" \| "reject" }` → `{ id, state }`; 404 unknown; 409 `ALREADY_DECIDED`; 400 bad decision |
| `GET /v1/owner/ops/failures?since=` | read | `{ failures: <listRedactedFailures>, jobs: <jobs by type and state> }` |
| `GET /v1/owner/ops/releases` | read | `{ controlPlane: { commit }, releases: <listReleasesForAdmin>, trips: [{ tripId, slug, releaseId, previousReleaseId, lastRollout }] }` |
| `GET /v1/owner/ops/trips/:id` | read | `{ tripId, state, suspended, suspension: {reason, at}\|null, release, companion, can: { retry, suspend, resume }, switches: <describeFeatureSwitches> }`; 404 unknown |
| `POST /v1/owner/ops/trips/:id/retry` | act | the wrapped result; same codes as the admin route |
| `POST /v1/owner/ops/trips/:id/suspend` | act | body `{ reason }`; same codes |
| `POST /v1/owner/ops/trips/:id/resume` | act | same codes; includes `reapprovalNeeded` |
| `POST /v1/owner/ops/trips/:id/switches` | act | body `{ switch, on, live? }`; scope is always this trip; same codes (`UNKNOWN_SWITCH` 422, `TRIP_IN_USE`/`LIVE_REQUIRED` 409) |

`can.*` is advice for the page (which buttons to show); the server decides again when the action arrives.
The Live page's existing answer gains `health.documentStore` (`{ state, reason, at } | null`) and
`health.systemSendRefusals` (`{ today, last7Days, byChannel } | null`), and a change kind `switch_changed`.

## 6. Storage (one compatible migration)

- `relay_health` gains nullable `document_store_state`, `document_store_reason`, `document_store_checked_at`, written by
  the relay where it already runs its document store check.
- `system_send_refusals`: day (UTC), channel, count; primary key (day, channel). The relay adds one where it counts in
  memory today, and where the WhatsApp poller refuses without counting. A failed write is logged and never blocks or
  changes the refusal itself.

Rolling back leaves the columns and the table unread.

## 7. Page

- **Operations › Sign-ups**: pending requests first, one card each with Approve and Reject; a confirm step for each
  ("Approve this request? A draft trip is created for them."). Then the funnel as one compact row of steps with counts.
  Empty: "Nobody is waiting."
- **Operations › Failures**: a table (when, trip, job, code); a trip links to its owner page, where the actions are.
  Empty: "Nothing failed in this period."
- **Operations › Releases**: the control plane's commit; releases grouped by status, available first; a closed
  disclosure "Trips by release".
- **Trip page, "Operations" section**: state line; only the buttons that apply (`can.*`); Suspend opens one reason
  field; each result or refusal is one plain sentence. Below, "Feature switches" in a closed disclosure: one row per
  switch with its description, a toggle, and the source. A trip in use shows the confirm step before any switch.
- A read key sees everything and no buttons. Every refusal code has a sentence; an unknown code shows "That did not
  work (CODE)."
- Nothing new on the navigation except "Operations".

## 8. Acceptance

- **AC-27** For retry, suspend, resume and switch, the owner route and the admin route given the same trip and state
  return the same refusal code and status, and one owner audit row is written per action.
- **AC-28** A read key reads all five GET routes and is refused on all five POST routes; nothing changes when refused.
- **AC-29** No request to an owner route changes a switch for more than one trip: `scope`, `all` or `new_trips` in the
  body is ignored or refused, and a trip in use without `live: true` is refused.
- **AC-F7-1** With the switch unset every route answers as an unknown owner path.
- **AC-F7-2** A sign-up decided from the page is in the same state as one decided from Telegram, and a second decision
  from either door is refused.
- **AC-F7-3** A refused system send adds one to that day's and channel's count, and a failed count never changes what
  the sender is told.

## 9. Not built here

The last verify result and the fleet monitor's last run (recorded nowhere the API reads; the monitor's own health is
issue #468). Bookings and member changes in the live view. Per-person live activity (N7). Any every-trip switch,
upgrade, rollback or rollout from the page. Retiring the admin routes (F8, N8).
