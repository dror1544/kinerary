# The interview says the truth when its reader is down, and has a backup

Status: draft (2026-12-19); the owner asked for the build to start on 2026-12-19 ("start slice 0 and slice 1 from the spec"), approval of this text is recorded at the PR · Issue: none yet · Track: interview · Size: M · Tier: High
Security path: no · Migration: no · Live-trip behaviour: no (interview only; operator notice)

Product spec: `$KINERARY_NOTES_DIR/specs/2026-12-19-backpacker-open-ended-trips.md`, section 1 (slice 0).

## Problem

On 2026-12-19 a production interview failed to read six typed answers in a row
(`interview.interpret_failed`, reason `FAILED`, one attempt each). The reader's model
command was answering "Credit balance is too low". Each time the organizer was told the
interview had not understood and was asked the same question again.

- `control-plane/api/src/relay/poller.ts`: on a failed read the relay logs
  `interview.interpret_failed` and calls `ask()`, which restates the question
  (`trip_bot.expectation_restated`, `NOT_UNDERSTOOD`). A model fault and "your answer was not
  clear" look the same to the person.
- `control-plane/api/src/model-runner.ts`, `modelRunnerFromEnv`: the quota fallback is read
  only for `DOCUMENT_READ_TASKS` and `group_judge`. `interpret` "cannot be wired this way by
  any spelling of the environment".
- `isRateLimitText` does not recognise an out-of-credit answer from a CLI, so it is
  classified `FAILED`, which by the owner's rule ("fallback only due to quota limit, not on
  failure") never hops.
- Nobody is told. The operator learned of it from the organizer.

## Behaviour

- The `interpret` task can have one backup model, named in configuration, used only when the
  primary reports a quota or credit limit. Same single hop and same rule as the document
  tasks. A `/model interpret` override still has no backup (unchanged).
- An out-of-credit answer from a runner is a quota limit.
- When a read fails because the model could not answer, the person is told it is on our
  side, in their language, and is not asked to rephrase. Buttons of the question on screen
  stay usable.
- What they typed is not lost: it is kept and read together with their next message once
  reading works.
- After two failed reads in a row in one session the relay stops restating the question and
  says once that it kept what was written.
- The operator gets one notice per task and reason per hour, with no message content.

## Acceptance criteria

- AC-1 Given `INTERPRET_FALLBACK_RUNNER` and `INTERPRET_FALLBACK_MODEL` are set (optional
  `INTERPRET_FALLBACK_TIMEOUT_MS`), when the primary `interpret` runner returns
  `RATE_LIMITED`, then the fallback runner is called once and its result is returned with
  `usedFallback` set. Any other primary failure is returned unchanged and the fallback is
  not called. Unset variables mean no fallback, exactly as today.
- AC-2 `describeFallback("interpret")` reports the fallback binding, so `/models` shows it
  the way it shows the document tasks' fallback.
- AC-3 Given a `/model interpret <runner>:<model>` override is in force, then no fallback is
  used for `interpret` (unchanged behaviour, now covered by a test).
- AC-4 Given a CLI runner (claude or codex) exits with output containing "Credit balance is
  too low", "insufficient credit", "insufficient_quota" or "billing hard limit" (case
  ignored), then the result reason is `RATE_LIMITED`. Existing rate-limit texts still
  classify as before. A plain failure with none of these stays `FAILED`.
- AC-5 `compose.vm.yml` passes the three `INTERPRET_FALLBACK_*` variables to every service
  that receives `INTERPRET_RUNNER`, and `vm.env.example` documents them. No default names a
  model or a provider.
- AC-6 Given a read fails with any runner failure reason (`RATE_LIMITED`, `FAILED`,
  `TIMED_OUT`, `UPSTREAM_ERROR`, `UNAUTHORIZED`, `NOT_CONFIGURED`, `BAD_OUTPUT`), when the
  relay replies, then it sends the `readerDown` copy in the session's language and does NOT
  send the "not understood" restatement. If the question on screen has buttons they are sent
  again with it. The log event is `trip_bot.reader_unavailable_told` with session id and
  reason, and `trip_bot.expectation_restated` is not logged for that turn.
- AC-7 Given a read failed, then the text of that burst is kept on the session (bounded: at
  most 5 bursts and 4000 characters in total, oldest dropped first), and the next read that
  runs for that session receives the kept text before the new message, in order. After a
  successful read the kept text is cleared. Kept text is never logged.
- AC-8 Given two reads in a row have failed in one session, when a third message arrives and
  its read fails too, then the relay sends `readerStillDown` once and nothing more for
  further failures until a read succeeds (kept text still accumulates under AC-7). A
  successful read resets the count.
- AC-9 Given a read fails, then at most one operator notice per (task, failure reason) per
  hour is queued through the existing operator-notice path (`operator-chats.ts`). It names
  the task, the runner kind and the reason code, and says "out of credit" when AC-4's texts
  matched. It carries no organizer text, no session answers and no trip title. It is never
  sent to WhatsApp. If no operator chat is configured nothing is sent and nothing fails.
- AC-10 The `otherPending` branch is not changed here (slice 1 owns it).

## Copy (both languages; Hebrew is singular and gender-neutral, owner rule 2026-12-07)

- `readerDown` en: "I can't read typed answers right now. It's a problem on our side, not your answer. Tap an option if there is one, or try again in a few minutes."
- `readerDown` he: "כרגע אין לי אפשרות לקרוא תשובות מוקלדות. התקלה אצלנו, לא בתשובה. אפשר ללחוץ על אחת האפשרויות אם יש, או לנסות שוב בעוד כמה דקות."
- `readerStillDown` en: "I still can't read typed answers. I kept what you wrote and will pick it up when this is fixed. No need to type it again."
- `readerStillDown` he: "עדיין אין לי אפשרות לקרוא תשובות מוקלדות. שמרתי את מה שנכתב ואמשיך מזה כשהתקלה תתוקן. אין צורך לכתוב שוב."

## Contracts

- Env: `INTERPRET_FALLBACK_RUNNER`, `INTERPRET_FALLBACK_MODEL`, `INTERPRET_FALLBACK_TIMEOUT_MS`.
- Events: `trip_bot.reader_unavailable_told`, `interview.reader_fault_notice_queued`.
- Session state: kept text and the failure count live in `intake_sessions.ui_state` (no
  migration). Name the keys in the handover.
- Files expected to change: `control-plane/api/src/model-runner.ts`,
  `control-plane/api/src/relay/poller.ts`, `control-plane/api/src/intake-copy.ts`,
  `control-plane/api/src/interview.ts` (ui_state helpers only),
  `control-plane/deployment/compose.vm.yml`, `control-plane/deployment/vm.env.example`,
  their tests, `docs/control-plane-vm-deployment.md` (the fallback variables), `CHANGELOG.md`.

## Non-goals

- Moving on to another question while the reader is down.
- A second hop, or a hop on a failure that is not a quota or credit limit.
- Any change to the document tasks' or the judge's fallback.

## Test plan

Unit tests on the runner wiring (AC-1 to AC-4) with fake runners; relay tests with a fake
model runner that fails (AC-6 to AC-9), database-backed where the existing interview relay
tests are; a compose/env test or grep-level assertion for AC-5 in the style already used for
the other runner variables.
