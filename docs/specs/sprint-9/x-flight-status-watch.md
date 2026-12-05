# Flight status watch: changes on the site, and one line to the group

Status: draft (2026-11-30), built on feat/flight-status-watch (2026-12-01), requested by Dror the same day in chat ("on flight day check for the relevant flight change … reflect on the flight tab and the Trip Anchors, and report to the connected chat group; the organizer can turn the check and the group report on and off from the organizer board"). Built in the same PR; the approval is at the PR. · Issue: none yet · Track: video Release 2 ("Speaks up when it matters", the approved video-to-product plan in the notes vault) · Size: L · Tier: High
Security path: yes (a new `internal()` route on the site, a settings write, the switch registry in `shared/`, a gateway route) · Migration: yes (one new control-plane table) · Live-trip behaviour: no, until the switch `flight_status_watch` is on for a trip

## Problem

The site already asks FlightAware for a flight's status (`server/living-journey.js`, `flightStatus`), but only when a member opens Today, only inside a window around the booking's date, and only when `FLIGHTAWARE_API_KEY` is set, which no deployment sets. What it stores is the current observation and nothing before it, so the Flights tab can say "delayed" (an estimate far from the schedule) but not "the gate changed" (`trip-web/src/today-cards.tsx`, `flightChange`: "the site stores only the current gate, with no earlier one to differ from"). Nothing watches a flight while nobody is looking, nothing tells the group, and the organizer has no say.

Two things in that code would send the family wrong news once it watches on its own:

- `flightIdentifier` reads the flight number out of the booking's name, confirmation and notes together. A confirmation such as `ABC123` fits the pattern and would be sent to the provider as a flight, and then watched.
- the provider's answer for a flight number is a list of that number's recent and coming instances, and the code takes the first (`raw.flights[0]`), which is not necessarily the booked day's.

## Behaviour

- Per trip, behind the switch `flight_status_watch` (off everywhere until an operator turns it on).
- **On the site.** From 24 hours before a flight's scheduled departure until two hours after it lands, the site checks the flight's status on its own: every 30 minutes far from departure, every 10 minutes in the last six hours, every 5 minutes from an hour before departure until an hour after arrival. What it checks is ONE flight instance: the booking's flight number on the booking's day (matched by the departure day in the origin airport's own time zone, and by the route when the booking name carries airport codes), pinned by the provider's instance id once found. Two bookings on one flight (#549) are one watch and one set of changes.
- **What is a change.** Compared with the last observation of the same flight: the origin or destination gate, terminal or baggage claim (a value appearing for the first time counts: "Gate B12" is news; a value disappearing does not), the effective departure or arrival time moving by 15 minutes or more (effective = the estimate, else the schedule), and the flight becoming cancelled or diverted. The first observation is a baseline, not a change, except where it already differs from the booking's expectation: an estimate 15 minutes or more off the schedule, or cancelled / diverted.
- **Where it shows.** The Flights tab of the Today card shows, per flight, the current gate, terminal, baggage claim and times, and what changed; a change puts the dot on the tab as today. The Trip anchors card marks the flight's row with the latest change. Open pages follow without a reload (the event stream). The Bookings page is unchanged (the row is still one tap away from Today).
- **The group, by default, hears only the news that changes plans (owner, 2026-12-01):** a time change, a cancellation, a diversion. Gate, terminal and baggage-claim changes update the site at once and reach the group only when the organizer also turns on a third switch (off by default), or when someone asks the companion. A message is sent to every open Telegram group of the trip, one copy each. WhatsApp groups are not reached: the audience code excludes them by design (spec 625) and no send path exists for these notices.
- **The group.** The control plane polls each switched-on trip's site once a minute through the runtime gateway, as the plan-change line does, and sends ONE message per flight per batch of new changes to the trip's Telegram group through the outbox. No night hold: a gate change at 05:00 before a 07:00 flight is exactly what the family needs (a deliberate departure from the 22:00–08:00 rule of the plan-change line; Dror decides at the PR). A change older than two hours when the poller sees it, or about a flight that landed more than an hour ago, is not sent.
- **The organizer board** (Organizer settings on the site, section "Flights", shown while the switch is on) has three switches; the first two are on by default, the third off:
  - *Check flight status on flight days* (`flight_status_check`). Off: the site checks nothing, on its own or when a page opens, and the group hears nothing.
  - *Tell the group about flight changes* (`flight_group_report`). Off: the site still checks and shows changes; the group hears nothing. Turning it back on starts from then (no backlog).
  - *Also tell the group about gate changes* (`flight_gate_report`, off by default). On: gate, terminal and baggage-claim changes go to the group as well. Disabled while the other two are off.
  When no provider key is configured for the trip, the section says so and the switches change nothing.
- **Switch off** = as if the code were absent: the on-demand fetch behaves as before (one observation, cached ten minutes, inside the window), no watcher runs, no changes are served, no organizer section.

## Acceptance criteria

Site (`server/`, `tests/`)

- AC-1 Given a flight booking named `LY 8801 TLV (TLV) → Athens (ATH)` with confirmation `ABC123`, when the identifier is derived, then it is `LY8801`, read from the start of the NAME only; a booking whose name does not start with a flight number has no identifier and is never sent to the provider, whatever its confirmation or notes hold.
- AC-2 Given the provider answers a flight number with three instances (yesterday's, the booked day's, tomorrow's) in any order, when the site observes, then it pins the instance whose scheduled departure falls on the booking's `date_from` in the origin airport's time zone, and later checks ask for that instance by its id; given none falls on that day, then no observation is recorded and the row says `NO_MATCH`.
- AC-3 Given a booking name carrying airport codes, when an instance on the right day flies the reverse route, then it is not matched.
- AC-4 Given two approved flight bookings with the same identifier and day, when the watcher runs, then the provider is asked once and one set of change rows is written, and `GET /api/operations/flights` serves both bookings with the same observation and changes.
- AC-5 Given a first observation with the gate `B12`, an estimate 5 minutes after the schedule and status scheduled, when it is recorded, then no change row is written (a baseline). Given a first observation whose estimate is 40 minutes after the schedule, then one `departure_time` change is written with the schedule as `previous`.
- AC-6 Given a later observation where the gate is `B42`, the terminal is unchanged and the estimate moved by 10 minutes, when it is recorded, then exactly one change row is written (`gate_origin`, `B12` → `B42`); a 15-minute move writes a `departure_time` change; cancelled writes a `status` change `scheduled` → `cancelled`.
- AC-7 Given the page's route and the watcher both observe, when a member opens Today between two watcher ticks, then the change is still recorded: both call the same observe-and-diff function, and a page open never swallows a change.
- AC-8 Given the switch on and `flight_status_check` off, when the watcher ticks or a member opens Today, then the provider is not called and the stored observation is served as it stands. Given the switch off, when the route is read, then it answers as before this change (one observation per booking, no `changes`).
- AC-9 Given the clock is more than 24 hours before the pinned instance's scheduled departure, or more than two hours after its arrival, when the watcher ticks, then the provider is not called; inside the window the cadence above holds (an observation younger than its cadence is not refreshed).
- AC-10 `GET /api/operations/flights` (any signed-in member) serves per booking: the booking facts as today, `source`, `stale`, `checked_at`, the observation (`status` text capped at 60 characters, `cancelled`, `diverted`, gates, terminals, baggage, scheduled / estimated / actual out and in, origin and destination code and time zone) and `changes` (the last 24 hours, newest first, at most 10) — and only those keys. Gate, terminal and baggage values that do not fit `^[A-Za-z0-9 /-]{1,12}$` are served as null.
- AC-11 `GET /api/internal/control-plane/flight-changes` is behind `internal()`: no key, a wrong key, the agent key and a member session are 401; another trip's id is 403; nothing is mounted when the site has no `internal` middleware. With `?since=<id>` it serves the changes with a greater id, oldest first, at most 50, with `changes_omitted`; without `since` it serves none and `last_change_id`, so a first reader starts from now. Each entry carries only the closed keys of the contract below; the flight's name is cleaned (one line, no control or direction characters, at most 80 characters) and never a confirmation, passenger or note.
- AC-12 `PATCH /api/settings` accepts `flight_status_check` and `flight_group_report` as booleans from an organizer, each on its own; a non-boolean is 400 and changes nothing; the agent key is refused (403) for either; `GET /api/settings` serves both, true by default, and `flight_status_provider` (`"flightaware"` or null). A row that cannot be read serves off, and says so once in the log, like the other settings.
- AC-13 Given a change row is written, when an open page listens to `/api/events`, then the `flights` resource's revision moves and the page refetches the flights query.

Control plane (`control-plane/api`, `control-plane/db/migrations`, `control-plane/runtime-gateway`)

- AC-14 The migration `20261201120000_flight_change_cursors.sql` is `-- rollback: compatible` and adds `control_plane.flight_change_cursors` only; `migrations.test.ts` lists it.
- AC-15 Given a trip with the switch on and an open Telegram group, when the poller sees it for the first time, then it stores the site's `last_change_id` and sends nothing, however many changes the site holds.
- AC-16 Given new changes since the cursor, when `flight_group_report` is true, then ONE outbox row per flight (target `trip_group`, type `trip_flight_changed`, dedupe key `flight-change:<trip id>:<flight key>:<newest change id>`) is written in the same transaction as the cursor move; a second poll of the same changes writes nothing.
- AC-17 Given `flight_group_report` false, or `flight_status_check` false, when there are new changes, then the cursor moves and nothing is written (turning it on later starts from then).
- AC-18 Given a change observed more than two hours before the poll, or a flight whose effective arrival is more than an hour before the poll, then it is not sent, but the cursor still moves past it.
- AC-19 Given the switch is off, or the trip has no open Telegram group, then the trip is not polled and its cursor is deleted (only when every switch read of the tick succeeded, as the plan-change poller does).
- AC-20 The poller reaches the site only through the runtime gateway with the control-plane exchange key, `redirect: "manual"`, a 5-second timeout and a 512 KiB cap; it never holds or sends a trip's key.
- AC-21 The gateway serves `GET /internal/t/<trip id>/flight-changes[?since=<digits>]` exactly as it serves `plan-changes`: the exchange key checked, the trip read with its own key, only `since` forwarded and only as digits, a redirect / an oversized body / a non-JSON 2xx refused as 502.
- AC-22 The outbox dispatcher words a `trip_flight_changed` row from its structured payload with fixed English and Hebrew templates: a heading with the flight's cleaned name and its day ("Wednesday, Dec 2" / "יום רביעי, 2 בדצמבר", never ISO), then one line per change — gate, terminal, baggage claim ("Gate B42 (was B12)", "Gate B12"), departure / arrival ("Departure now 06:40 (was 06:00)", in the airport's own time zone, with the date when the day differs from the flight's), cancelled, diverted. A payload with nothing it can word is skipped, not sent empty. The text is plain (no parse mode).
- AC-23 The real site route's answer (a fixture written by the site's test) parses under the poller's strict schema (a contract test on both sides).

Web (`trip-web/src`)

- AC-24 Given the flights route serves an observation with a gate and a `gate_origin` change, when Today renders, then the Flights tab carries the dot, the flight's row shows "Gate B42" and "Gate B42 (was B12)", and tapping the row still opens the booking. A row with an observation and no change says "On schedule"; a stale observation says it is the last known.
- AC-25 Given the same data, when the Trip anchors card renders, then the flight's row shows the change in its own words and is marked; other rows are unchanged, and the card's loading, error and empty states are unchanged.
- AC-26 Given the switch on and an organizer, when Organizer settings opens, then a "Flights" section shows the two switches with the stored values; toggling one PATCHes only that key; the group switch is disabled while the check switch is off; a member, or the switch off, sees no section. Hebrew labels in Hebrew.
- AC-26b Given `flight_gate_report` off (the default), when a flight has a gate change and a time change, then the group message carries the time change only and the gate stays on the site; a batch of gate changes alone writes nothing and the cursor still moves; with it on, the gate goes too. The route serves `flight_gate_report` and the poller reads it, treating an absent value as off.
- AC-27 A `flights` event invalidates the flights query.

## Contracts

**Switch** (`shared/feature-switches.js`, mirrored in `control-plane/worker/control_plane_worker/feature_block.py`): `flight_status_watch`, surfaces `site`, `control_plane`, member-visible (the site's organizer section reads it).

**Site tables** (created in `server/living-journey.js` `schema()`, additive, idempotent):

```
flight_watch   (flight_key TEXT PRIMARY KEY, identifier TEXT NOT NULL, date_from TEXT NOT NULL, flight_name TEXT,
                fa_flight_id TEXT, observation TEXT, observed_at TEXT, checked_at TEXT, last_error TEXT)
flight_changes (id INTEGER PRIMARY KEY AUTOINCREMENT, flight_key TEXT NOT NULL, identifier TEXT NOT NULL,
                date_from TEXT NOT NULL, observed_at TEXT NOT NULL, kind TEXT NOT NULL, previous TEXT, current TEXT)
trip_settings  + flight_status_check INTEGER NOT NULL DEFAULT 1, + flight_group_report INTEGER NOT NULL DEFAULT 1
```

`flight_key` is `<date_from>|<IDENTIFIER>`. `kind` is one of `gate_origin`, `gate_destination`, `terminal_origin`, `terminal_destination`, `baggage_claim`, `departure_time`, `arrival_time`, `status`. For the time kinds `previous` and `current` are ISO instants; for `status` they are `scheduled`, `cancelled` or `diverted`.

**Provider** (`server/flight-watch.js`): FlightAware AeroAPI v4, `GET /flights/{ident}?ident_type=designator&start=<date_from>&end=<date_from + 2 days>` to find the instance, then `GET /flights/{fa_flight_id}?ident_type=fa_flight_id`. Base URL `FLIGHTAWARE_API_BASE_URL` (tests point it at a stand-in), key `FLIGHTAWARE_API_KEY`, 8-second timeout. How the key reaches a trip's `.env` is the deployment's (`kinerary-deploy`); the site only reads it.
**Second provider: AeroDataBox** (2026-12-05, FlightAware would not open an account). The provider is chosen by which key the trip's environment holds: `AERODATABOX_API_KEY` first, else `FLIGHTAWARE_API_KEY`, else none (nothing is fetched). AeroDataBox: `GET {AERODATABOX_API_BASE_URL, default https://api.aerodatabox.com}/flights/Number/<ident>/<local date>` (a departure or arrival day; `pick` keeps the departure day and route), key in the header named by `AERODATABOX_AUTH_HEADER` (default `X-Api-Key`, which is the direct API's; a marketplace plan names its own), 204 is no flight. `fromAeroDataBox` maps `FlightContract` to the FlightAware-style instance, so `normalize` and `diff` are shared: `departure|arrival.scheduledTime.utc`, `revisedTime` (else `predictedTime`) as the estimate, `terminal`, `gate`, `baggageBelt`, `airport.iata` and `airport.timeZone`; status `Canceled` (one L) and `Diverted` are the cancelled and diverted states, `CanceledUncertain` is not. There is no instance id to pin, so each look asks by number and day. A flight-status call costs 2 units and the free plan is 400 units a month and non-commercial, so the cadence is 60 minutes far away, 30 in the last 6 hours and 15 from an hour before departure (FlightAware keeps 30/10/5). The shapes come from the provider's OpenAPI document, not from a live call: one staging check with a real key is still owed.

**Test hook.** `FLIGHT_WATCH_CADENCE_MS` (a number of milliseconds, 0 allowed) replaces the cadence above when set. It exists only so a test can look twice without waiting ten minutes; no deployment sets it.

**Internal route** `GET /api/internal/control-plane/flight-changes[?since=<1..12 digits>]` →

```
{ last_change_id: int, flight_status_check: bool, flight_group_report: bool,
  time_zone: str≤64, language: "he"|"en", today: YYYY-MM-DD, now_local: HH:MM,
  changes: [ { id: int, flight_key: str≤40, flight_name: str≤80, identifier: str≤8, date_from: YYYY-MM-DD,
               kind: <the eight kinds>, previous: str≤40|null, current: str≤40|null, observed_at: ISO,
               origin_code: str≤4|null, destination_code: str≤4|null, origin_tz: str≤64|null, destination_tz: str≤64|null,
               effective_departure: ISO|null, effective_arrival: ISO|null } ],
  changes_omitted: int }
```

**Control plane** (`control-plane/api/src/`): `flight-change-poller.ts` (`startFlightChangePoller`, `pollFlightChangesOnce`, `flightChangesSchema`), `flight-change-line.ts` (`renderFlightChangeLine`), `outbox-dispatcher.ts` (`TRIP_FLIGHT_CHANGED_TYPE`), `server.ts` (started beside the plan-change poller). Payload of an outbox row: `{ language, time_zone, as_of, flight: { name, identifier, date_from, origin_code, destination_code, origin_tz, destination_tz }, changes: [ { kind, previous, current, observed_at } ] }`.

**Migration** `control-plane/db/migrations/20261201120000_flight_change_cursors.sql`:

```
control_plane.flight_change_cursors (trip_id text PRIMARY KEY REFERENCES control_plane.trips(id),
  last_change_id integer NOT NULL CHECK (last_change_id >= 0), last_polled_at timestamptz, last_sent_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now())
```

**Gateway** (`control-plane/runtime-gateway/server.js`): `GET /internal/t/<trip>/flight-changes`, the same handler shape as `plan-changes` with the upstream path `/api/internal/control-plane/flight-changes` and `since` as digits.

**Web**: `trip-web/src/api.ts` (types), `today-cards.tsx`, `trip-anchors.tsx`, `flight-settings.tsx` (new), `App.tsx` (the section), `live-updates.ts`, `styles.css`; the built bundle in `site/modern/` is committed with it, as every web change is.

## Decisions for Dror (recorded, not resolved here)

1. DECIDED (2026-12-01): time change, cancellation and diversion go to the group; gate, terminal and baggage go to the site, and to the group only with the third switch.
2. DECIDED (2026-12-01): night sends go out when the change occurs (the plan-change line waits for 08:00; this one does not).
3. The time threshold is 15 minutes, the same as the Flights tab's "delayed".
4. The Hebrew wording of the group line and of the organizer section is for his review (shown to him 2026-12-01).
5. The provider key: FlightAware AeroAPI, supplied per deployment; which plan, and who pays, is his.

## Non-goals

- WhatsApp groups (the poller's candidates are Telegram groups, as the plan-change line's are).
- The companion: it already answers flight questions through its own skill; no tool is added or changed.
- Walking time to a gate, assistance requests (Release 2's private note): not here.
- Writing the key into a trip's `.env` (the host script and the worker): deployment work in `kinerary-deploy`, named in the PR as the prerequisite.
- The organizer dashboard: the two switches live on the trip site only.

## Test plan

- `tests/flight-watch.test.js` (in-process server, a FlightAware stand-in on a free port, an injected clock): AC-1 to AC-10, AC-13.
- `tests/flight-changes-route.test.js` (the real server, exchange key, member and agent): AC-11; it writes the contract fixture.
- `tests/settings-flight-watch.test.js`: AC-12.
- `control-plane/api/test/flight-change-line.test.ts`, `flight-change-poller-db.test.ts`, `flight-changes-contract.test.ts`, `migrations.test.ts`: AC-14 to AC-20, AC-22, AC-23.
- `control-plane/runtime-gateway/test/flight-changes.test.js`: AC-21.
- `trip-web/src/today-cards.test.tsx`, `trip-anchors.test.tsx`, `flight-settings.test.tsx`: AC-24 to AC-27.
