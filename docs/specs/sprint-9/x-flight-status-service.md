# Flight status service — one provider key for every trip (video Release 2, follow-up)

Status: built 2026-12-08, awaiting boundary review and a staging check with a real key. Extends
`x-flight-status-watch.md`; read that first. Decided by the owner 2026-12-08: "the flight status service should be a tool for all
trips to use, to a specific trip or account", because the provider key does not belong to a trip and FlightAware would not open an
account. A trip site keeps its own FlightAware key path (`FLIGHTAWARE_API_KEY` on the site) for a standalone deployment.

## What changes

The control plane holds the one provider key (AeroDataBox) and looks flights up for every trip whose switch
`flight_status_watch` is on. A trip site holds no key and calls nothing. Change detection, the organizer's switches, the Flights
tab and the group line are unchanged: they still run on the site from what the site stored.

**Direction: the control plane pulls and pushes; no site calls the control plane.** Every road between them already runs
control plane → gateway → site, so there is no new inbound credential in any trip's environment and no new surface on the control
plane. (The first idea, a site calling a control-plane endpoint, was dropped for that reason.)

```
every minute, per live trip with the switch on:
  CP  --GET  gateway /internal/t/<trip>/flight-watch/wanted-->  site   → [{identifier, date_from, route}]  (window + cadence decided by the site)
  CP  looks each up: shared cache (10 min) → monthly budget → provider (AeroDataBox) → closed instance shape
  CP  --POST gateway /internal/t/<trip>/flight-watch/observations {identifier, date_from, flights[] | error}-->  site
  site: picks the instance on the booked day and route, normalizes, diffs, records (the existing code path)
```

## Acceptance criteria

- **S-1** `GET /api/internal/control-plane/flight-watch/wanted` and `POST .../observations` are behind `internal()`: no key, a wrong
  key, the agent key, a member session are 401; another trip's id is 403.
- **S-2** `wanted` lists only flights inside their window whose cadence has elapsed, with identifier, day and the two airport codes
  from the name, never a confirmation, passenger or note. At most 6 flights are handed out per ask (nearest first), so one trip cannot spend the shared monthly budget by booking many flights. It is empty when the feature switch is off, when the organizer turned the
  check off, and when the site has a key of its own.
- **S-3** `observations` records only for a flight `wanted` handed out in the last 15 minutes (404 otherwise); a body that does not fit is 400; the
  candidate instances go through the same `pick` and `normalize` as an own-key fetch (closed keys, every value checked). An `error`
  code is recorded as `last_error` and moves `checked_at`, so the site waits its cadence instead of asking every minute.
- **S-4** The gateway routes check the exchange key, read the trip with ITS OWN key, build the POST body from the path's trip id and a
  closed set of fields, and refuse a redirect, an oversized or a non-JSON answer (502).
- **S-5** The provider key lives only in the control plane's environment (`AERODATABOX_API_KEY`; optional
  `AERODATABOX_API_BASE_URL`, `AERODATABOX_AUTH_HEADER` default `X-Api-Key`, `FLIGHT_PROVIDER_MONTHLY_CALLS` default 180). It is never
  sent to a trip, logged or stored. Without it the feed does not start and a site with no key says "no provider" to its organizer.
- **S-6** Two trips on one flight and day cost one provider call; an answer, success or failure, is kept 10 minutes in process.
- **S-7** Every real call is counted first in `control_plane.flight_provider_usage` (per UTC month and per trip), atomically; the trip that
  asked is charged. A trip may use `FLIGHT_PROVIDER_TRIP_CALLS` (default 45) of the month's `FLIGHT_PROVIDER_MONTHLY_CALLS` (default 180); a
  spent month or share posts `BUDGET_SPENT` and makes no call, and says so once per month in the log (`flight_provider.budget_spent`). The
  count survives a restart. A provider answer of 401/403 is not charged, pauses the provider for 30 minutes and logs
  `flight_provider.key_refused`, so a wrong key or header cannot spend the month. The API logs `flight_feed.started` or
  `flight_feed.disabled` (no key) at start. A booking the provider never matched is asked about every 3 hours, not every look.
  **Budget arithmetic:** a short leg costs about 50 calls over its 24-hour window at the service cadence, a long-haul about 82, so 180 calls
  cover only a few legs a month for the whole fleet. That is the free plan's limit; a real rollout needs a paid plan or a coarser cadence.
  A staging stack must use its own key (or a small `FLIGHT_PROVIDER_MONTHLY_CALLS`): sharing production's spends quota production cannot see.
- **S-8** The organizer's "no provider" notice reads `control_plane` once the control plane has asked the site in the last 6 hours.

- **S-9** (boundary review, 2026-12-08) A time more than 4 days from the booked day is dropped; `fa_flight_id` is kept only if it is plain id characters; markup characters are stripped from `status`; the provider's `CanceledUncertain` is passed on as `Unknown`; the provider module refuses a flight number or day of the wrong shape itself.

- **S-10** (owner dashboard, 2026-12-09) `GET /v1/owner/flight-service` (read scope, audited `owner.read.flight_service`, owner host only, like the other owner reads) and an owner page "Flights" show counts and states only: whether the feed runs (and why not, a closed word), whether the provider accepts the key (from `control_plane.flight_provider_status`: last success, last refused key, last failure code), this month's calls against the cap, each trip's calls against its share (by slug), and a notice when the month is nearly or fully spent or the key is refused. No key, flight number, passenger or provider text is in the answer. For RapidAPI the provider client also sends `x-rapidapi-host` when the base URL is a `rapidapi.com` host.

- **S-11** (two providers, 2026-12-09) The service supports AeroDataBox and Aviationstack. One key variable per provider (`AERODATABOX_API_KEY`, `AVIATIONSTACK_API_KEY`), `FLIGHT_PROVIDER_ORDER` names the order (default `aerodatabox,aviationstack`; the first is primary, the rest are fallbacks). A later provider is tried only when the one before could not answer (budget spent, key refused, unreachable, an HTTP error, a body that is not a flight list); an answer, even an empty one, is final. Each provider has its own monthly budget and trip share (AeroDataBox 180 / 45 on a 400-unit plan at 2 units a call; Aviationstack 90 / 22 on a 100-request plan), its own pause after a refused key, and its own last-answer row (`flight_provider_calls`, `flight_provider_state`, migration `20261210100000`, which copies the earlier single-provider rows in as AeroDataBox's). The owner page shows each provider's setup, key state, calls and per-trip share. **No URL is ever logged, stored, returned or put in an error**: Aviationstack sends its key in the query string, so a failed request is reduced to a closed code before anything leaves the provider module, and a base URL that is not https (a loopback test stand-in aside) is refused for every provider, so a key never travels in clear text. A provider with a key but no adapter in this build is listed as such and not started.
  - **Aviationstack (built 2026-12-09, from a real answer).** Through APILayer's gateway: `GET https://api.apilayer.net/aviationstack/v1/flights?access_key=<key>&flight_iata=<number>&limit=10` (default base `https://api.apilayer.net/aviationstack/v1`, override `AVIATIONSTACK_API_BASE_URL`, https only). Its free plan is real-time only (the day parameter is paid), 100 requests a month and non-commercial, so the adapter serves a lookup for today (UTC) and a day either side and is skipped, uncharged, for any other day (`NOT_SERVED`); AeroDataBox stays the primary. A codeshare is listed under its own number, so only the listing whose `flight.iata` is the number asked for is kept. **Quirk of the real answer:** the times carry `+00:00` but are the airport's local clock (LY1 TLV departs `00:45+00:00` = 00:45 in Asia/Jerusalem, cross-checked against AeroDataBox's real answer for the same flight), so the offset is ignored and the time is read in the airport's own `timezone`; a time with no valid zone is dropped. The real answer is `control-plane/api/test/fixtures/aviationstack-LY1-real-response.json`, held by `test/flight-provider-contract.test.ts`. Defence in depth, because the key is in the address: an answer that carries the key, any 6-character run of it (compared after folding case, percent-encoding, spacing and punctuation), or the words `access_key` / `api key` is dropped (a hostile echo cut to a length could leave a fragment). A time is read only if it is a real calendar time that existed in the airport's zone (a spring-forward gap is null; a repeated autumn hour is always the earlier instant). Still unverified: a real gate or baggage value, a cancellation or a diversion, and what the gateway answers when the monthly allowance is spent.

## Decisions, and what is not decided

- **Per trip, not per account.** There is no account-level switch; the per-trip switch plus the monthly budget cap use. A per-account
  quota is a new decision for the owner (it needs an owner-to-trip join the feed does not have today).
- **Cadence is coarser on the service** (60 / 30 / 15 minutes, against 30 / 10 / 5 for a site's own key) because the free plan is
  400 units and a flight-status call costs 2: about 200 calls a month, kept to 180. Raising it is an environment value and a paid plan
  (Pro, about 7.50 USD a month for 5,000 units, allows commercial use; the free plan does not).
- **Page opens no longer fetch.** With the service, opening Today serves what is stored; only the feed refreshes it.
- **The watch's `source` string stays `"flightaware"`** on stored observations (the web reads it as "a live observation"); renaming it
  is a web change and a rebuilt bundle, left for a later cleanup.

## Verified against a real answer (2026-12-09)

AeroDataBox through RapidAPI (`https://aerodatabox.p.rapidapi.com`, header `X-RapidAPI-Key`) answered 200 for `GET /flights/Number/LY1/<day>`; it also answers without `x-rapidapi-host`. The redacted answer is `control-plane/api/test/fixtures/aerodatabox-LY1-real-response.json` and `test/flight-provider-contract.test.ts` holds the mapper (and the trip site's `normalize`) to it: times are `YYYY-MM-DD HH:mmZ`, status `Arrived`, a terminal but no gate for that flight, `departure.revisedTime` the estimate. Still unverified: a gate or baggage value, a cancellation or a diversion in a real answer, and Aviationstack altogether (its adapter waits for one real response).

## Not verified, and owed

Deployment (the keys in the control plane's environment on the VM) is `kinerary-deploy`'s, not this repository's. A marketplace plan other than RapidAPI (api.market) names its own auth header and base URL: set `AERODATABOX_AUTH_HEADER` and `AERODATABOX_API_BASE_URL` for it.
