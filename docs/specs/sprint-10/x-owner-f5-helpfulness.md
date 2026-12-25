# Owner dashboard F5: helpfulness scorecard

Status: in build. Slice F5 of `x-owner-dashboard-full.md` (section "F5. Helpfulness"; AC-10, AC-24). Reads what the relay
and the companions already record. No migration, no new event, no write.

## 1. What it is

Two owner pages that say, per trip and per day, how the assistant served the people who wrote to it: how many asked, how
many got a reply, how many did not, how fast, how often a backup model answered, and what the assistant's own tools
returned. Every number is a count of recorded events, and every rate shows the two counts it was divided from.

The sampled model review of conversations (the second half of F5) is **not** in this slice (decision N5).

## 2. Decisions

Built on the recommended default; each can still change.

| # | Decision | Built as | Why it matters |
|---|---|---|---|
| N5 | Scorecard only, or with the sampled review | Scorecard only. | The review reads conversation text; the scorecard cannot (the events table has no column that holds text). |
| F5-1 | Which day an event belongs to | The local day in a time zone the caller names (`tz`, an IANA name). The page sends the browser's zone; the API's default is `UTC`. | The existing daily report (`tools/assistant-report.ts`) already works this way, so the page and the report give the same numbers for the same zone. F4's limits reset in UTC; this page says which zone it shows. |
| F5-2 | One overall score (1 to 5) | None. | The evaluation guide's weighted score needs dimensions nothing records (data completeness, accuracy). A score from a third of its inputs would look like a verdict and not be one. |
| F5-3 | What "answered" means | "Reply delivered": the platform accepted at least one reply to the turn. Never "answered". | The relay sees delivery, not whether the reply helped (`analytics/store.ts`). |
| F5-4 | Corrections and repeat questions | Shown as the nearest recorded fact, labelled as that, with the rest marked "not measurable" and the reason. | Both need message content, which is deliberately never recorded. Section 4 says what stands in. |
| F5-5 | A switch for the page | None. The page reads; with no events recorded it says "not recorded". | Recording is already switched per deployment (`ASSISTANT_EVENTS_ENABLED`, `USAGE_LEDGER_ENABLED`, the companion's event plugin). |
| F5-6 | Who may read | Owner session, read key or act key (`guard(…, "read")`), like the usage page. | The output holds counts, closed-set words, tool names and model ids. No name, phone, chat id or text (AC-10). |

## 3. Behaviour

1. A day with no recorded event for a trip is **absent**, not a row of zeros. When the deployment has recorded no
   assistant event at all in the range, the page says so once ("Not recorded in this period") and shows no table.
2. A rate with a zero denominator is "no data" (`value: null`), never 0 %.
3. Range: at most 31 local days. Default: the last 7, ending today in the named zone. A longer range, a malformed date, or
   an unknown time zone is refused with 400 and a reason word; nothing is computed.
4. A turn counts on the day it was handed off, with whatever reply it got later (a question at 23:58 answered at 00:03
   is one replied turn of the earlier day). Inherited from `rollupAssistantEvents`.
5. The caveat the rollup already carries is shown on the page, not hidden: on a day the relay restarted, "no reply" is an
   upper bound.
6. Retired trips with events in the range are listed, marked retired. Events whose trip was deleted (`trip_id` null) are
   counted nowhere.
7. The same events give the same numbers (AC-24): nothing reads the clock except to pick the default range, and the
   one snapshot value in the rollup (`proactive.groups_by_level`) is not shown.

## 4. The scorecard, line by line

Source `R` is `DayRollup` (`analytics/store.ts`), `D` is `DayRates` (`analytics/rates.ts`), `L` is the usage ledger
(`model_usage_events`).

| Line on the page | Value | Counts behind it | Source |
|---|---|---|---|
| Asked the assistant | count | forwarded + handled by the relay + lost | R `requests_forwarded`, `requests_to_relay`, `turns.lost` |
| Reply delivered | rate | replied turns / forwarded | D `response_rate` |
| No reply | rate | unanswered / forwarded | D `unanswered_rate` |
| Lost (nothing could take it) | rate | lost / all asked | D `lost_turn_rate` |
| Reply time, median and 95th | ms | number of replied turns | D `reply_latency_p50_ms`, `_p95_ms` |
| Silent when named | count | replies | R `replies.silent_on_addressed` |
| Replies the platform refused | count | replies | R `replies.failed` |
| Group messages addressed to it | rate | addressed / all group messages | D `group_addressed_share` |
| Tool calls that returned data | rate | grounded / all tool outcomes | D `grounded_answer_rate` |
| Tool calls that found nothing | rate, and the top tools | missing / all tool outcomes | D `missing_data_rate`, R `assistant_tool_outcomes.missing_data_by_tool` |
| Tool calls that failed | count | all tool outcomes | R `assistant_tool_outcomes.failed_tool` |
| Backup model answered | rate | calls with `used_fallback` / calls, per service | L, the trip's rows on that local day |
| Judge had no answer | rate | fallback / decisions | D `judge.fallback_rate` |
| Asked again after being ignored | rate (a proxy) | missed / judge said no | D `judge.missed_proxy` |
| Corrections proposed from documents | count | the relay's document reads | R `documents.relay_read.correction_proposed` |
| Asked it to speak less / more | counts | level changes | R `proactive.lowered`, `raised` |

Not measurable, shown as such with the reason: a person correcting the assistant; the same question asked twice (beyond
the proxy above); whether the reply solved the problem; self-service and post-write trust (`D.not_measurable`).

"Backup model answered" comes from the ledger, so it is "not recorded" on a day the ledger has no row for the trip, and
it is independent of the events being recorded.

## 5. Contracts

### 5.1 Server: `control-plane/api/src/owner-helpfulness.ts`

Pure composition over `rollupAssistantEvents` and `deriveRates`; one ledger query for the backup-model line. Registered
from where the other owner read routes are registered, behind the same host gate.

```
GET /v1/owner/helpfulness?from=YYYY-MM-DD&until=YYYY-MM-DD&tz=<IANA>
GET /v1/owner/helpfulness/trips/:id?from=…&until=…&tz=…
```

`from` and `until` are local days, both inclusive. Both routes: `guard(request, reply, "read")`.

```ts
type Rate = { value: number | null; numerator: number; denominator: number };

type Scorecard = {
  asked: number; forwarded: number; toRelay: number; lost: number;
  replyDelivered: Rate; noReply: Rate; lostRate: Rate;
  replyP50Ms: Rate; replyP95Ms: Rate;
  silentWhenNamed: number; repliesRefused: number; repliesDelivered: number;
  groupAddressed: Rate;
  toolGrounded: Rate; toolMissing: Rate; toolFailed: number; toolOutcomes: number;
  missingByTool: { tool: string; count: number }[];        // most first, at most 5
  backupModel: { recorded: boolean; overall: Rate; byService: { service: string; rate: Rate }[] };
  judgeNoAnswer: Rate; askedAgain: Rate;
  correctionsProposed: number; documentReads: number;
  proactiveLowered: number; proactiveRaised: number;
};

// GET /v1/owner/helpfulness
{ timeZone, from, until, recorded: boolean,
  trips: { tripId, slug, state, retired: boolean, days: number, total: Scorecard }[],   // most asked first
  notMeasurable: { key: string; reason: string }[], caveats: string[] }

// GET /v1/owner/helpfulness/trips/:id      404 for an unknown trip
{ timeZone, from, until, recorded: boolean, trip: { tripId, slug, state, retired },
  total: Scorecard, days: { day: "YYYY-MM-DD"; card: Scorecard }[],                     // newest first, recorded days only
  notMeasurable, caveats }
```

A total over several days is computed from the summed counts (and, for the two reply times, from the pooled
latencies), never by averaging daily rates.

Refusals: `400 {error:"bad_range"|"range_too_long"|"bad_time_zone"}`. No Postgres text in any error body.

### 5.2 Pages: `web/src/owner/`

- `/owner/helpfulness`: range and zone at the top; one row per trip (asked, reply delivered, no reply, lost, median reply
  time, backup model); a row opens the trip.
- `/owner/helpfulness/trips/:id`: the total card, then one row per day; each rate shows its two counts next to it
  ("42 of 45"); "not measurable" and caveats at the bottom in plain words.
- Nav link "Helpfulness". The trip page (F3) links to the trip's scorecard.
- Empty and "not recorded" states are sentences, not empty tables. Works at 390 px like the F4 pages.

## 6. Acceptance

- AC-10 (scorecard part): a response from either route contains no name, phone number, chat id, platform user id or
  message text. Proved by seeding events and people, then searching the response bodies for each seeded identifier.
- AC-24: the same seeded events return byte-identical bodies on two reads; each rate's numerator and denominator equal
  a direct count over the seeded rows; a multi-day total equals the sum of its days' counts.
- AC-F5-1: no key, a wrong key, an organizer's session, the agent key and a wrong host are refused on both routes.
- AC-F5-2: a trip and day with no events is absent; a deployment with none says `recorded: false`.
- AC-F5-3: a range over 31 days, a malformed date and an unknown zone are refused, and no query runs.
- AC-F5-4: an event at 23:30 UTC lands on the next day for `tz=Asia/Jerusalem` and the same day for `tz=UTC`.

## 7. Tests

`test/owner-helpfulness-db.test.ts` (routes, auth matrix, AC-10, AC-24, zones, ranges, ledger line),
`test/owner-helpfulness.test.ts` (summing and pooling, pure), `web/src/owner/HelpfulnessPage.test.tsx` and
`helpfulness-api.test.ts`.

## 8. Deploy note

No migration and no setting. The pages show data only where `ASSISTANT_EVENTS_ENABLED=1` is set on the relay; the tool
lines need the companion's event plugin, the backup-model line needs `USAGE_LEDGER_ENABLED=1`.
