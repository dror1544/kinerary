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

## 10. Built as: routes (server half A, 2026-12-26)

What `control-plane/api/src/owner-ops.ts` answers, with every example taken from a real response of the route over a test database
(`control-plane/api/test/owner-ops-db.test.ts`). The web half is reconciled against this section, not against the table in section 5.
Switch: `OWNER_OPERATIONS_ENABLED` exactly `1` on the API; unset or anything else, none of the nine routes exists and each answers as an
unknown owner path (`404`, the router's own body). All routes: owner host gate, `Cache-Control: no-store`, `guard` (reads: a session or any key;
actions: a session with CSRF and our origin, or an `act` key). Failures: `500 {"error":"unavailable"}`; an unreadable credential lookup `503 {"error":"UNAVAILABLE"}` (as every owner route).

### 10.1 Where the build departs from section 5

1. **`pending` has no trip name.** The Telegram approval message shows the applicant's name, the trip name they asked for and the expiry. The
   trip name asked for is stored nowhere (it is in that message only), so it cannot be shown. `pending[]` is `{ id, requestedAt, displayName, expiresAt, expired }`.
   `expired` is true when the Telegram buttons' token has run out; the owner can still decide such a request from the page (Telegram cannot).
2. **`decided[].by` is `"owner"` or `null`.** Nothing records who decided a request except the page's own audit row, so `"owner"` means "decided from
   this page" and `null` means "decided some other way" (a Telegram tap, an automatic approval); a request that expired by itself is `{state:"expired"}` with `by: null`.
3. **Approve answers with the trip it made:** `{ id, state: "approved", tripId }` (section 5 says `{ id, state }`; a field was added, none removed). Reject answers `{ id, state: "rejected" }`.
4. **The switch body is `{ switch, on, live? }` and nothing else.** The wrapped function calls the value `enabled`; this route calls it `on`, as section 5 does.
   Any other key is `400 INVALID_REQUEST`; a key naming a scope, a trip or everything (`scope`, `all`, `allTrips`, `all_trips`, `new_trips`, `newTrips`,
   `trip`, `tripId`, `trip_id`, `trips`, `slug`, and the all-lower-case spellings `alltrips`, `newtrips`) is `400 SCOPE_NOT_ALLOWED`. The trip is the id in the URL; a slug in the URL is `404 TRIP_NOT_FOUND`.
5. **Embedded shapes are embedded as they are.** `failures` therefore holds `{ failures: [...], limit }` (so `failures.failures` is the list), and `releases` is the plain array
   `listReleasesForAdmin` returns (the admin route wraps it as `{ releases }`; here it is not wrapped twice). `jobs` has no function behind it: it is `{ byTypeAndState: [{ jobType, state, count }] }`,
   the grouping `getDailyReport` makes, over jobs last changed since `since` (all jobs without it).
6. **Added field in the trip answer:** `slug` (the page needs it).
7. **Refusals mirror the admin route's bodies:** `{ error: CODE }`, and for the switch also `message`, whose wording is written for the command line ("Re-run with --live ...").
   The page should show its own sentence for the code and ignore `message`.
8. **`can.retry`** is advice that also needs the planner configured on this API (without it a retry would be `503 PLANNER_NOT_CONFIGURED`); the server decides again.

Status of each refusal is the admin route's own (one shared map): retry `TRIP_NOT_FOUND` 404, `NO_COMPATIBLE_RELEASE` and `ORGANIZER_NOT_ON_ROSTER` 422, every other refusal 409
(`NOT_RETRYABLE_STATE`, `TRIP_RETIRED`, ...); suspend and resume `TRIP_NOT_FOUND` 404, `ALREADY_SUSPENDED` and `NOT_SUSPENDED` 409, a bad reason 400
(`REASON_REQUIRED`, `REASON_TOO_LONG`, `REASON_INVALID`); switch `UNKNOWN_SWITCH` 422, `INVALID_REQUEST` 400, `TRIP_NOT_FOUND` 404, `TRIP_IN_USE` and `LIVE_REQUIRED` 409.

### 10.2 `GET /v1/owner/ops/signups?since=&until=` (read)

`since` and `until` (ISO 8601, optional, both only for the funnel; a bad one is `400 {"error":"INVALID_REQUEST"}`). `pending` is every request waiting, oldest first (at most 100); `decided` the last 20.

```json
{
  "pending": [
    { "id": "sreq_4dba7d62fbc1499054784ae575cd8bee", "requestedAt": "2026-12-26T19:31:47.801Z", "displayName": "Dana Cohen",
      "expiresAt": "2026-12-26T20:31:47.826Z", "expired": false }
  ],
  "funnel": {
    "since": null, "until": null,
    "counts": { "landing_cta": 0, "google_auth": 0, "draft_created": 0, "interview_launched": 0, "interview_confirmed": 0,
                "provisioning_requested": 0, "provisioning_approved": 0, "provisioning_completed": 0, "runtime_launched": 0, "invitation_redeemed": 0 },
    "conversions": [ { "from": "landing_cta", "to": "google_auth", "fromCount": 0, "toCount": 0, "rate": null }, "... eight in all, in funnel order" ]
  },
  "decided": [
    { "id": "sreq_5f50c7777400d97ffe45aabc6094306e", "state": "rejected", "decidedAt": "2026-12-26T19:31:48.076Z", "by": "owner" }
  ]
}
```

`rate` is `null` when the step before it never happened. `state` in `decided` is `approved`, `rejected` or `expired`.

### 10.3 `POST /v1/owner/ops/signups/:id/decide` (act)

Body `{ "decision": "approve" | "reject" }` and nothing else.

| Answer | Body |
|---|---|
| 200 approved | `{ "id": "sreq_de3a41f0790f5cf74c98a29cbcdced51", "state": "approved", "tripId": "trip_b083d6e5c7617775114764c65f94b14d" }` |
| 200 rejected | `{ "id": "sreq_5f50c7777400d97ffe45aabc6094306e", "state": "rejected" }` |
| 409 | `{ "error": "ALREADY_DECIDED" }` |
| 404 | `{ "error": "REQUEST_NOT_FOUND" }` |
| 400 | `{ "error": "INVALID_DECISION" }` (decision missing or not one of the two words) or `{ "error": "INVALID_REQUEST" }` (another key in the body) |

Approving creates the draft trip and the applicant's owner membership and nothing else (no provisioning, no message to anyone): the same function the Telegram buttons call (`decideSignupRequest`, signup.ts).

### 10.4 `GET /v1/owner/ops/failures?since=` (read)

`since` is ISO 8601; a bad one is `400 INVALID_REQUEST`.

```json
{
  "failures": {
    "failures": [
      { "id": "job_26d4e249b4d4da2b97ae0b5426c1d1f2", "tripId": "trip_b3e9b786bd1435163c11", "tripSlug": "f7-example-trip", "jobType": "provision",
        "attempt": 0, "safeErrorCode": "PROVISION_FAILED", "createdAt": "2026-12-26T19:31:48.690Z", "updatedAt": "2026-12-26T19:31:48.859Z" }
    ],
    "limit": 50
  },
  "jobs": { "byTypeAndState": [ { "jobType": "provision", "state": "failed", "count": 1 } ] }
}
```

### 10.5 `GET /v1/owner/ops/releases` (read)

`controlPlane.commit` is the build revision when it is a plain hex revision, else `null`. `trips` lists trips that have a release or a rollout recorded (a torn-down trip is left out), by slug, at most 500; `lastRollout` carries neither the actor nor the steps.

```json
{
  "controlPlane": { "commit": "c65f493a9d77539972a8f4207291949f94ffdf49" },
  "releases": [
    { "id": "rls_b3e9b78670ea078c77e2", "sourceRevision": "fdc7c671bc90b6bf7ad021399002d4487ff6fe19",
      "artifactDigest": "sha256:efb4083a2f016f8e5c2db07ba15de1025d9f5f888588554b1930f61037f2d69b", "applicationSchema": 1, "dataSchemaMin": 1, "dataSchemaMax": 1,
      "status": "available", "sanitationPassed": null, "promotedToAvailableAt": "2026-12-26T19:31:47.232Z", "promotedBy": "test:fixture" }
  ],
  "trips": [
    { "tripId": "trip_b3e9b786bd1435163c11", "slug": "f7-example-trip", "releaseId": "release_localdev0001", "previousReleaseId": "rls_b3e9b7863e5f10a9d1f0",
      "lastRollout": { "id": "rollout_ddb1c89d8297adbd", "fromReleaseId": "rls_b3e9b7863e5f10a9d1f0", "toReleaseId": "rls_b3e9b7863e5f10a9d1f0",
                       "result": "ok", "failedStep": null, "startedAt": "2026-12-26T19:31:48.944Z", "finishedAt": "2026-12-26T19:31:48.944Z" } }
  ]
}
```

`status` is the registry's (`candidate`, `verified`, `available`, `deprecated`, `retired`). `lastRollout` is `null` for a trip with none; `result` is `running`, `ok` or `failed`; `failedStep` only when failed.

### 10.6 `GET /v1/owner/ops/trips/:id` (read)

`:id` is a trip id; anything else, or an id that is not a trip, is `404 {"error":"TRIP_NOT_FOUND"}`. `suspension` is `null` unless the trip is suspended now (a reason outlives a resume in the database and is never shown after it). `companion` is `readCompanionStatus`'s answer unchanged (companion-status.ts). `switches` is `describeFeatureSwitches` unchanged: one row per registered switch.

```json
{
  "tripId": "trip_b3e9b786bd1435163c11", "slug": "f7-example-trip", "state": "provisioning_approved",
  "suspended": true,
  "suspension": { "reason": "pausing to fix a transformer bug", "at": "2026-12-26T19:31:49.002Z" },
  "release": {
    "currentReleaseId": "release_localdev0001", "previousReleaseId": "rls_b3e9b7863e5f10a9d1f0",
    "lastRollout": { "id": "rollout_ddb1c89d8297adbd", "fromReleaseId": "rls_b3e9b7863e5f10a9d1f0", "toReleaseId": "rls_b3e9b7863e5f10a9d1f0",
                     "result": "ok", "failedStep": null, "startedAt": "2026-12-26T19:31:48.944Z", "finishedAt": "2026-12-26T19:31:48.944Z" }
  },
  "companion": {
    "state": "unknown", "line": "Status unavailable", "asOf": null,
    "rows": [
      { "key": "awake", "title": "Awake", "mark": "unknown", "line": "Can't check right now", "todo": null },
      { "key": "chats", "title": "In your chats", "mark": "warn", "line": "Not linked to a chat yet", "todo": "Open the companion's chat in Telegram and press Start, or add the companion to a group." },
      { "key": "trip", "title": "Connected to the trip", "mark": "unknown", "line": "Not checked yet", "todo": null }
    ]
  },
  "can": { "retry": true, "suspend": false, "resume": true },
  "switches": [
    { "name": "delivery_probe", "summary": "Renders nothing. Exists so the switch path can be proved end to end on staging.", "surfaces": ["site"],
      "memberVisible": true, "enabled": true, "source": "trip" },
    "... one row per registered switch"
  ]
}
```

`source` is `trip`, `all_trips`, `new_trips` or `default`. `release.currentReleaseId` and `previousReleaseId` are `null` and `lastRollout` is `null` for a trip never rolled out.
`can.retry` is true when the state is one of `intake_confirmed`, `planned`, `provisioning_approved`, `provisioning`, `ready_private`, the trip is not torn down and the API has a planner; `can.suspend` is "not suspended", `can.resume` is "suspended".

### 10.7 The four trip actions (act)

| Route | Body | Success | Refusals |
|---|---|---|---|
| `POST .../trips/:id/retry` | none or `{}` | `201 { "planId": "plan_36802b11865edefe74532e58a2efc76b", "planDigest": "sha256:ee0602cd3fb085603d8c9e0f6a62901d80842116cd0a125c247ccbe709cf2e7d", "releaseId": "rls_b3e9b78670ea078c77e2", "jobId": "job_26d4e249b4d4da2b97ae0b5426c1d1f2", "supersededPlanId": null }` | `404 {"error":"TRIP_NOT_FOUND"}`, `409 {"error":"NOT_RETRYABLE_STATE"}`, `409 {"error":"TRIP_RETIRED"}`, `422 {"error":"NO_COMPATIBLE_RELEASE"}`, `422 {"error":"ORGANIZER_NOT_ON_ROSTER"}`, `503 {"error":"PLANNER_NOT_CONFIGURED"}` |
| `POST .../trips/:id/suspend` | `{ "reason": "pausing to fix a transformer bug" }` | `200 { "tripId": "trip_b3e9b786bd1435163c11", "suspendedAt": "2026-12-26T19:31:49.002Z" }` | `400 {"error":"REASON_REQUIRED"}` (also `REASON_TOO_LONG`, `REASON_INVALID`), `404 TRIP_NOT_FOUND`, `409 {"error":"ALREADY_SUSPENDED"}` |
| `POST .../trips/:id/resume` | none or `{}` | `200 { "tripId": "trip_b3e9b786bd1435163c11", "reapprovalNeeded": false }` | `404 TRIP_NOT_FOUND`, `409 {"error":"NOT_SUSPENDED"}` |
| `POST .../trips/:id/switches` | `{ "switch": "delivery_probe", "on": true, "live": true }` | `200 { "switch": "delivery_probe", "scope": "trip", "tripId": "trip_b3e9b786bd1435163c11", "previous": true, "enabled": true, "effectiveFrom": "2026-12-26T19:31:49.258Z" }` | below |

`previous` is the value this trip's own setting had before (`null` when it had none). Switch refusals (real bodies):

```json
{ "error": "TRIP_IN_USE", "message": "f7-in-use is ready_private: a trip at ready_private or later (or in a state not known here) is in use, so this change is a live change. Re-run with --live, once you have approval to change a trip in use." }
{ "error": "UNKNOWN_SWITCH", "message": "\"nope\" is not a registered switch. Switches are declared in shared/feature-switches.js; nothing was changed." }
{ "error": "SCOPE_NOT_ALLOWED" }
```

`TRIP_IN_USE` is `409`: send the same request again with `live: true` after the owner has confirmed. `LIVE_REQUIRED` (409) cannot happen on this route (it is the every-trip scope's refusal) and is mapped only so the map is complete.

### 10.8 Audit

One audit row (`audit_events`, actor `owner:<id>`) per action that reached its function, whatever it answered: action `owner.ops.retry`, `owner.ops.suspend`, `owner.ops.resume`,
`owner.ops.switch` (target: the trip id) or `owner.ops.signup_decide` (target: the request id; `invalid_id` when the id in the URL is not shaped like one); evidence is closed words only (`via`, `keyRef` for a key, `outcome` = `ok`, `approved`, `rejected`, the refusal code
as the wrapped function gave it (the sign-up's own are `already_decided` and `request_not_found`), or `unavailable`; plus `decision` for a sign-up, `switch`, `enabled` and `live` for a switch). The suspend reason's text is never in it. A body refused before the function
(a bad reason, a body key not allowed) and a caller the guard refused write none. The wrapped functions write their own rows too, under their own actor, where they always did. Reads write `owner.read.ops` (target `signups`, `failures`, `releases` or `trip:<id>`).

## 11. Built as: recordings and live view

The relay's two recordings and the Live page's three additions (sections 5 and 6, rule 7, AC-F7-3). Migration
`20261226200000_owner_operations_health.sql` (compatible). Code: `relay/health-recordings.ts`, the reader in `owner-live.ts`.

- **A recording changes nothing the relay does.** Each write is fire-and-forget: never awaited on the message path, its
  error caught and logged as a code (the database's five-character code or the error's class name, never its text), and a
  sink that throws or rejects is swallowed where it is called. The refusal, its log line, what the sender is told and the
  in-memory `systemSendRefusals` counter are as they were (`test/health-recordings.test.ts`, `RelayConnector` with a sink that
  counts, throws and rejects: same reply and same log line).
- **Refused sends.** `system_send_refusals (day, channel, count)`; each refusal is added to its day and channel by an upsert
  (`count = count + n`), and refusals that arrive while a write is in flight are added in one write (a burst is one write,
  not a queue on the pool; no count is lost). The day is the database's (`now() AT TIME ZONE 'utc'`). The connector reports where it logs `relay.system_send_refused`; the WhatsApp loop reports
  where an owner notice is refused by the quiet-WhatsApp policy (it threw without counting before). A channel the code does not name is stored as `other`. The refusals the audience filter
  (`trip-audience.ts`) skips silently before any send is attempted are not counted: nothing was refused there.
- **Document store.** `state` is `ready` or `not_ready`; `reason` is the check's own code (`NOT_CONFIGURED`, `MISSING`,
  `NOT_A_DIRECTORY`, `NO_MARKER`, `NOT_WRITABLE`, `NOT_A_MOUNT`) and null when ready; never the check's detail or root, which
  name a path. Recorded at the start check, at each original the store guard accepts or refuses, and at each self-heal check;
  written to the relay's own `relay_health` row on the heartbeat, only when the result changed, at most once per beat. `at` is
  when this relay process first saw that state: it moves on a change and on a restart, not on every check.
  Departure from section 3: the row is only updated by the heartbeat, which runs only with `OWNER_LIVE_ENABLED=1`. A
  store that was ready at start and goes missing is seen at the next original sent, not by a probe of its own.
- **Older database.** A missing column or table (42703, 42P01) is said once per process and then not asked for five minutes.
  The reader answers `null` for both fields without raising inside the Live page's transaction.
- **`health.documentStore`**: `{ state, reason, at } | null`. **`health.systemSendRefusals`**:
  `{ today, last7Days, byChannel: [{ channel, today, last7Days }] } | null`; the last seven days include today; `byChannel`
  lists only channels with a count in that window, in the order telegram, whatsapp, web, other; zeros are an answer.
- **`switch_changed`**: `{ kind, at, trip, switch, on, scope }`, from `feature_switch_history`; `trip` is the trip id for the
  `trip` scope and `null` for `all_trips` and `new_trips`. `changed_by` is never read.

## 12. After the boundary review (2026-12-26)

No high or medium finding. Fixed here:

- **The page approves only what the Telegram buttons could still approve.** An expired request, or one from a person whose account is
  deleted or suspended, answers `409 REQUEST_EXPIRED` or `409 ACCOUNT_NOT_ACTIVE` on approve; it can still be rejected, which clears
  it. This replaces the earlier "the owner may decide an expired request": approving one raced the person's new request and could
  give one person two draft trips.
- **An id that named nothing is audited as `not_found`**, never as the string the caller sent (the audit trail cannot be edited).
- **A `since` outside the years 2000 to 2100 is a 400**, not a 500.

Left open, on purpose: the owner audit row is best effort (an action stands if the row cannot be written, with a log line); a
database that accepts a connection and never answers stalls the refusal counter until the relay restarts (the relay's replies are
unchanged); the wrapped admin functions still write their own audit rows as `admin:api-key`, beside the owner's row.

### Second review (2026-12-29, fixed in #971)

- **A sign-up again and an approval at the same moment no longer give one person two trips.** `startSignup` now locks the pending request
  before it reads it, so it waits for an approval that is committing and then finds it. The race was older than F7 and reachable from the
  Telegram button too.
- **The expiry and account checks run under the request's lock**, inside `decideSignupRequest` (`refuseStale`), and an account that is
  anything but `active` is refused. The Telegram button still does not ask about the account.
- **No refusal keeps an id the caller made up.** The audit trail names a trip only when the trip exists; otherwise it says `not_found`, or
  `unverified` when the database could not be asked.
