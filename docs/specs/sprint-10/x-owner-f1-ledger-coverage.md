# Owner dashboard F1: the cost ledger says what it covers

Status: in build (PR #925). Dror, 2026-12-20: "merge 916 and start F1" (slice F1 of `x-owner-dashboard-full.md`). Two scoping choices below are the lead's and are marked · Issue: (to file) · Track: T-owner · Size: M · Tier: High
Security path: yes (owner routes; a companion profile name must not leave the control plane) · Migration: yes (compatible) · Live-trip behaviour: no

## Problem

The Cost page's totals are right for what the ledger holds, and silent about what it does not hold.

- **A companion that is not read is invisible.** The worker's sweep learns, every few minutes, which profiles it could not
  read and why (absent, refused, unsupported, unreadable) and writes that to its log only
  (`companion_usage.py`, `_note_statuses`). On the page such a trip simply has fewer calls.
- **Hermes one-shot calls carry no tokens and no model.** The extraction fallback and the web searches are recorded
  through `recordHermesCall` with a service, a latency and an outcome. The Hermes CLI can say more: its `stream-json`
  output ends with a result record holding the token counts, and starts with the model.
- **The page does not say why a call has no cost.** It counts unpriced calls and lists unpriced models. It does not
  separate "no price entered yet" from "the companion will book it with its next reading" or "this call reported no
  tokens, so no price could apply".

What is deliberately not a problem: interview calls are reported by the sidecar on a route an organizer's own session
token can call, so that route takes no cost figure (an organizer could falsify one). They are priced from the price
table like any other call. This stays (lead's choice; the full spec had listed it as a gap).

## Behaviour

1. The Cost page gains a **Coverage** section for the chosen range:
   - companions not read: one line per trip, with the reason in plain words and when it was last checked; a profile that
     belongs to no single live trip is counted, not named;
   - when the companions were last checked at all, and a warning when that is more than 30 minutes ago;
   - calls with no cost, split by why: no price entered for the model, waiting for the companion's next reading, no
     token counts reported;
   - which sources are recorded and how (a fixed list).
2. With `HERMES_ONESHOT_USAGE=1`, a Hermes one-shot is run with `--format stream-json`; its ledger row carries the model
   and the token counts, and is priced like any other row. The answer the caller gets is the same text as before. A
   Hermes that does not know the format is detected on the first call; that process then stays on the text format and
   says so once. Off by default (lead's choice: this changes how live extraction and search calls are started, so it
   ships switched off and is switched on per process).

## Acceptance criteria

- AC-1 After a sweep, every profile the control plane knows has one row saying whether it was read, with the reason when
  not, and when. A profile that is no longer known has none.
- AC-2 `GET /v1/owner/usage/coverage` (read scope, same host gate and guard as every owner route) returns the trips whose
  companion was not read with a closed reason word, the count of unread profiles that belong to no single trip, the time
  of the last check, and the no-cost calls of the range split into `no_price`, `deferred` and `no_tokens`; the three add
  up to the usage report's `unpricedCalls` for the same range.
- AC-3 No response of the owner API contains a Hermes profile name.
- AC-4 With the switch off, a Hermes one-shot is started with exactly today's arguments and recorded exactly as today.
- AC-5 With the switch on, the caller receives the same answer text, and the ledger row has the model and the input,
  output and total token counts from the result record. A result record that is missing, malformed or reports an error
  leaves the row as today (no tokens) and never changes the call's outcome.
- AC-6 A Hermes that rejects the format falls back to the text format for that call and for the rest of the process,
  with one log line; the call still succeeds or fails on its own merits.
- AC-8 The coverage is over the page's own filters: inside one trip or one user its split equals that view's count of
  calls with no cost. Whether the companions are being checked at all is never narrowed by a filter, and a trip with no
  companion is said to have none.
- AC-7 The page shows the Coverage section from that route, and says "all companions were read" when none is listed.

From the boundary review (2026-12-20), now part of the contract for the switch-on path: a call that fails in the JSON
format carries in its error what the text format would have carried (stderr and the model's own text) and nothing from a
tool record, because that error goes to the interviewer agent and the log; a refusal of the format is read from stderr
alone and only when nothing was printed, so words on a web page cannot switch recording off; a count above the report
route's bound (2,000,000) records the call with no counts; records with no answer are an empty answer, never the raw
records. A failure carries the provider's own error from the result record (this format prints it nowhere else), so a
rate limit is still read as one; a run cut short carries none of the text it had streamed, and a finished run with an
empty answer is an empty answer. The bound on counts holds for their total. The model recorded is the one the profile is set to: a call answered by a fallback inside Hermes is booked under
the first model's name (Hermes prints the model before it chooses), and the page says so. Token counts follow the
ledger's convention, as the companion sweep's rows do: input includes the cached prompt.

Of the full spec's four F1 items: the unread-companion listing and the no-cost statement are built; one-shot tokens and
model are built behind the switch; a cost figure for interview calls is declined (above); and cost-source labels on real
traffic were looked at once on a live deployment (they are arriving on relay and companion rows) but not turned into a
check.

## Contracts

- Migration `20261220100000_companion_usage_reads.sql`, `-- rollback: compatible`:
  `companion_usage_reads (profile PK, trip_id NULL, status, checked_at, changed_at)`, `status` one of `ok`, `absent`,
  `refused`, `unsupported`, `unreadable`. Written by the worker's sweep in one statement after it has the host's answer.
- `GET /v1/owner/usage/coverage?from&to[&trip]`, same date rules as `/v1/owner/usage`. Audit action `owner.read.usage`.
- `HERMES_ONESHOT_USAGE` in the environment of the processes that run one-shots (relay, API).
- Files: `control-plane/worker/control_plane_worker/companion_usage.py` and its test, `control-plane/api/src/`
  (`owner-usage-queries.ts`, `owner-routes.ts`, `usage-ledger.ts`, the Hermes one-shot call sites), `web/src/owner/`
  (Cost page), compose and example env (the variable, passed through).

## Non-goals

Reading the Hermes profiles of the one-shots through the companion sweep. A cost figure from the interview sidecar.
Fixing why a given profile is refused (the managed-marker rule stays; the page says what the reason is). Alerts (F6).

## Test plan

Worker: unit tests on the sweep with a fake host (statuses written, changed, removed; a host that cannot be reached
writes nothing). API: database tests in an own `cptest_<name>` database (the split adds up to `unpricedCalls`; no profile
name in any body; refusals as for `/v1/owner/usage`). One-shots: fake `hermes` binaries (text, stream-json, one that
rejects the flag, one with a malformed result). Web: the section with a stubbed `fetch`.
