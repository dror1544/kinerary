# The trip page tells the organizer who is on the trip and whether the companion is working

Status: approved (Dror, 2026-12-04; Q1–Q4 open, recommendations stand) · Issue: none yet (`x-`) · Track: dashboard · Size: L · Tier: High
Security path: yes (a new portal read route that joins people and chat identities; a new trip-site route read through the runtime gateway) ·
Migration: no (P1–P3) · Live-trip behaviour: yes (P2 changes what the trip site records and serves)

Builds on `x-dashboard-user-pages.md` (S1 trip page, S5 Companion, S6 People). The design is the "Kinerary dashboard — clean
redesign" canvas, Trip board: the People tile and panel, and the Companion tile and panel with its status rows.

## Problem

Dror, 2026-12-01, after trying the new trip page on a real trip:

- **The people count is wrong.** The People tile says one person for a trip with a whole family. `TripPageV2.tsx` sets
  `peopleCount = trip.members.length`, and `members` are portal accounts (`trip_memberships`): people who made a login on the
  dashboard. A family that never made an account is not counted.
- **He wants to see who is on the trip**, and for each person whether they have used the trip website and whether they are in
  the chat groups.
- **He cannot tell whether the companion is working**: alive, connected to the chats, and able to read the trip, in words a
  non-technical person understands.

## What exists today (read before building; findings of the 2026-12-01 investigation, origin/main 1f876b26)

- **No portal route lists the trip's travellers.** The site's roster (`config.participants` with `users.removed_at IS NULL`, and the
  `families[]` grouping, `shared/config-visibility.js`) is reachable only through the trip site. The gateway has only
  `participants/:username` (existence) and `POST participants`. `x-member-sign-in.md` specifies a `listParticipants` and a gateway
  route `GET /internal/t/:tripId/participants`; neither is built.
- **A direct login on the trip site records nothing.** The `users` table has no last-login column; logins issue stateless JWTs.
  "Opened the site" is visible only for entries through the dashboard (`runtime_launch_grants.consumed_at`) or the Telegram Mini App
  (`last_signed_in_at`).
- **Chat apps cannot list a group.** The Telegram Bot API has no member list: only `getChatMember(chat, userId)` for an id you
  already hold, `getChatMemberCount` and the administrators. The portal API process holds the bot token and already calls
  `getChatMember` for the bot itself (`adapters/telegram.ts`). WhatsApp group membership is reachable only from the relay and the
  bridge (loopback on the host): the portal cannot see it, and `isParticipant` has no production caller. Nothing durable records who
  wrote in a group.
- **The companion's health is mostly in the database already**: `companion_gateways` (observed/desired/failures/events, written by
  the worker sweep every 5 minutes), `trips.reachability` (the trip connector probe, every 30 minutes), `runtime_routes.state`,
  `assistant_events` (replies delivered, turns lost), open `telegram_chat_bindings`. It is not known from the repository whether
  `ASSISTANT_EVENTS_ENABLED` and the gateway reconciler are on in production.
- **Not knowable without new relay code**: whether WhatsApp is connected right now, whether the companion holds its relay socket.
  The portal cannot reach the relay or the bridge (they run on the host network).

## Decisions (Dror, 2026-12-01)

- **D1: the headcount comes from the trip's own traveller list (the roster on the trip site), not from the chat groups.** Chat apps
  cannot enumerate people; the roster can.
- **D2: a trip-site route may list the travellers** (name, role, whether a Telegram account is linked) through the runtime gateway, and
  the trip site records each person's **last login**.
- **D3: "couldn't check" is an acceptable answer** wherever the system genuinely does not know; it is never shown as "no".
- **D4: changing the cover photo from the dashboard waits for the real upload (S4).** "Change photo" keeps opening the trip site.

## Behaviour

### P1: companion status (DB only; ships with a VM release, no trip rollout)

The Companion tile and the top of its panel show the companion's state in plain words. `GET /v1/trips/:id/companion` gains
`status: { state, line, asOf, rows }`:

| State | Sentence on the tile | When (all from the database) |
|---|---|---|
| `online` | "Online · answered 12 min ago" | gateway running with a recent sweep, the trip connector not unreachable, and no lost turn newer than the last reply. With no reply yet: "Online · hasn't been asked yet". |
| `resting` | "Resting · wakes when someone writes" | the gateway is stopped on purpose (dormant). Not an alert. |
| `starting` | "Starting up" | started in the last 15 minutes. |
| `chat` | "Waiting for the chat app" | no open chat binding, or the trip connector says the organizer's chat is not set up. A setup state, not live health. |
| `trip` | "Can't read the trip site" | the trip connector says the site is unreachable, or the trip's route is not ready. |
| `offline` | "Not answering · we're looking into it" | the gateway is broken or duplicated, or a turn was lost after the last reply with no start since. |
| `unknown` | "Status unavailable" | no recent ok sweep, the reconciler off, no gateway row, or events not recorded. |

- The panel shows three rows with a tick, a warning mark or a dash: **Awake**, **In your chats**, **Connected to the trip**, each with
  one short line, and, when something is wrong, one sentence on what to do.
- It shows **as of** a time, never claims real time, and never shows reason codes, profile or container names, failure counts or host
  details.
- "WhatsApp is connected right now" is NOT claimed: a dash ("Unknown") until a relay heartbeat exists (P4, optional).
- Visible to the same viewers as `GET /companion` (owner or organizer with dashboard access; a Telegram-scoped session may read).

### P2: the trip's travellers (new site route, new gateway route; needs a trip rollout)

- **Trip site:** `GET /api/internal/control-plane/participants`, behind the `internal` exchange-key middleware like the hero routes. Returns
  the active roster as `{ username, name, role, family, telegramLinked: boolean, lastLoginAt: ISO|null }`. Never `telegram_id`, `pin`,
  age, needs or any other field; the field list is closed and a test pins it.
- **Trip site:** a login records `users.last_login_at` (throttled to one write per user per hour; additive column, no migration of
  the control plane). Existing users read `null` until their next login.
- **Gateway:** `GET /internal/t/:trip/participants`, shaped like `photo-settings` (exchange key in, the trip's own key out, no redirect,
  body capped, own response built, nothing forwarded).
- Old site with new gateway, and the reverse, answer 404 and the page falls back to P3's account-based list with the count labelled
  "people with a login" (never presented as the headcount).

### P3: the People tile and panel (portal read route)

`GET /v1/trips/:id/people` (organizer-side with dashboard access, switch `dashboard_v2` on, policy "account"; 404 for everyone else):
the roster from P2 joined, in the database, to: `trip_memberships` (role, access), `site_invites` (invited / joined and when),
consumed launch grants and `last_signed_in_at` (last opened through the dashboard or the Mini App), and each person's
chat presence:

- **On the site:** "On the site today / on <date>" (the later of `lastLoginAt` and the portal-side signals), "Invited, not opened yet",
  or "Hasn't logged in yet". Honest only for people with a login; a person with no signal at all reads "Hasn't logged in yet", not
  "never".
- **In the chat**: **Telegram:** "In the group", "Not in the group" (both confirmed live by `getChatMember`, cached for 10 minutes and
  rate-limited), "Not linked" (no Telegram id on the roster) or "Couldn't check". **WhatsApp:** "Connected privately" (an open private
  binding linked to that person) or "Unknown"; never "No". The owner's own chat, made with a dashboard code, names the owner's account
  and no traveller; it counts for the roster's one row of role organizer (amendment 2026-12-09), and only then: the trip has one
  active owner, that owner's open private link names no traveller, no other account has claimed that row, and no second organizer row
  exists. Any other case stays "Unknown".
- **The tile:** "N people · X on the site · Y in the chats", the count being the roster size. Organizers who are not travellers
  (secondary organizers) are listed on a separate line and not counted.
- **Add a person / Invite to the site** from a row for someone seen in a chat but not on the site follows the S6 flow.
- The response carries names and statuses only: no Telegram id or digest, no phone digits, no chat title, no group id.

### P4 (optional, later): a relay heartbeat

A small table the relay writes (per companion: last turn handled, WhatsApp bridge state) so the dashboard can say "WhatsApp connected
now". Needs a migration and relay code; out of scope until asked.

## Acceptance criteria

- AC-P1 Given a trip whose gateway row is running with a sweep inside 15 minutes, a reachable trip connector and a delivered reply 12
  minutes ago, `GET /companion` returns `status.state "online"` and "answered 12 min ago". For each other state in the table, a
  fixture producing exactly its condition returns that state and sentence; a trip with no gateway row, or a stale sweep, returns
  `unknown`.
- AC-P2 `status` contains no profile name, container name, reason code, failure count, host or chat id (a test greps the body).
- AC-P3 A dormant companion is `resting`, never `offline`.
- AC-P4 The Companion tile shows the state's sentence and a pill whose colour is not the only signal; the three rows render; the 375 px
  Playwright spec fits.
- AC-P5 The site route answers 401 to no key, a wrong key, the agent key and a member bearer; 403 to another trip's id or none; 200 to
  the exchange key with the trip id, with exactly the closed field list. A planted `pin`, `telegram_id`, age or needs value never appears.
- AC-P6 A login on the site sets `last_login_at`; a second login inside an hour does not write; a failed login does not set it.
- AC-P7 The gateway route passes the key and trip id as the hero routes do, refuses redirects, caps the body, builds its own JSON, and
  is unreachable through `/t/<trip>/…` and host mode.
- AC-P8 `GET /v1/trips/:id/people`: owner and organizer-with-dashboard 200; secondary organizer, member, member-with-dashboard-access,
  another trip's owner, scoped session for another trip 404 with no site request made; no session 401; switch off 404. The body has
  no Telegram id, digest, phone digits, chat title or group id (grep).
- AC-P9 The count equals the roster size; accounts without a roster row are listed separately and not counted; a removed participant
  (`removed_at`) is not listed.
- AC-P10 A person with a Telegram id on the roster and in the bound group reads "In the group"; one confirmed absent "Not in the group";
  a person with no id "Not linked"; a Bot API error "Couldn't check". No state is ever invented from absence of data.
- AC-P11 An old site (route answers 404) makes the page show the account-based list labelled "people with a login", with no error text.

## Contracts

- **Site:** `server/` participants route and the login write (`server/control-plane-auth.js` area; `users.last_login_at`, additive).
  The route's field list is closed; `shared/config-visibility.js` and `sanitizeConfig` are not touched.
- **Gateway:** `control-plane/runtime-gateway/server.js`, one route beside the hero routes.
- **Portal API:** `control-plane/api/src/portal.ts`: `status` on the companion route (reads, no writes); `GET /v1/trips/:id/people`;
  rows in `portal-scope.ts` (`GET /companion` already "trip"; people is "account"); a `getChatMember` method on the Telegram adapter with a
  cache and rate limit.
- **Web:** `web/src/pages/v2/` Companion panel status rows and tile line; People tile and panel; extend the 375 px spec.
- **No migration** in P1–P3 (site column is additive in the trip's own SQLite).

## Rollout

- P1 rides any VM release. P2 needs a trip-site release and rollout per trip, and the VM release for the gateway and API. P3 needs both
  clocks; until then P3's account-based fallback shows.
- All behind the per-trip switch `dashboard_v2`.
- P2 changes what the trip site writes on every login (one throttled write): not to be rolled out to a trip in the middle of travel
  without the owner's explicit say-so.

## Non-goals

- Avatars; real-time "connected now" for WhatsApp (P4); listing quiet members of a chat group; age, needs or any private traveller data;
  changing the cover photo (D4).

## Open questions

- Q1. Is `ASSISTANT_EVENTS_ENABLED=1` on in production, and is the gateway reconciler `observe` or `enforce`? "Answered N min ago" and
  the whole gateway signal depend on them; otherwise P1 shows `unknown`. (The lead session can read this.)
- Q2. May a Telegram-scoped organizer session read the people list? Recommended no (policy "account", as the People tile is locked there
  today).
- Q3. Should secondary organizers appear in the People list? Recommended yes, on their own line, not counted.
- Q4. A relay heartbeat (P4) so the dashboard can say "WhatsApp connected now": wanted before Alsace ends, or later?

## Amendment 2026-12-06: "on the site" is when the person was last seen, not only when they last logged in

Dror, on the live Alsace trip, the day #811 shipped: every traveller read "Hasn't logged in yet" although all had logged in, and so did he
after opening the trip from the dashboard and using the site. Two causes, both in what the site records (P2), neither in the portal:

- **A login form is only one way in.** A password login mints a 30-day token, a dashboard launch a 12-hour one; a person whose session was
  already open the day the column arrived never calls login again, however often they use the site. Everyone's time stayed empty.
- **A dashboard entry stamps the user it maps to, and only that one.** An owner, and a member with a site invite, map to their roster row.
  An organizer who is not the owner and holds no site invite enters as a hidden `org-…` user (#523) and that row, which is on no roster, is
  the one stamped; the site is never told which roster person they are and does not guess. (Carry-forward, not changed here.)

What changes (P2 and P3 read as follows where they differ):

- **Last seen.** `users.last_login_at` is the time the person was last **seen** on the site: a login, **or any request that carries their
  verified session** (a member's or organizer's token, through the ordinary guard and through the organizer guard), or a web chat send. One
  write per person per hour, by the same conditional statement the login used; the agent key, a token that fails verification and a refused
  login stamp nothing. The column keeps its name; the participants route still serves it as `lastLoginAt`, and the closed list of six
  fields is unchanged. It is never in `/api/auth/me` or a login response.
- **Boot backfill.** When the site starts, a person whose time is empty gets the latest time of something they did on the site themselves:
  venue and photo comments, RSVPs, ticked tasks and web chat messages they wrote. Only where the time is empty, as an ISO instant, never in
  the future, never from a row that is not a readable time, idempotent. **Only rows the companion cannot write in a person's name count**
  (boundary review, 2026-12-06): photos (the companion's `uploaded_for` upload defaults its source to `site`, the same value a member's own
  upload carries), moments (the companion may name an author and a source) and trivia scores (a trivia the companion runs registers its admin
  as a player) are left out, as are ratings and reactions (no time). A person with no such row still reads "Hasn't logged in yet" until their
  next request: under-claiming is the rule, never over-claiming.
- **Known behaviour (F3).** A request the trip's own connector makes on a person's behalf (it carries that person's loopback token) is an
  authenticated request and stamps them as seen. It is kept: it is the person's own session being used, and separating it would need a
  marker on the token that does not exist.
- **Portal.** No change: the People tile already takes the later of the site's `lastLoginAt` and its own signals.
- **Wording kept.** "Hasn't logged in yet" stays "what we saw", never "never".

Acceptance (AC-P6 extended; `tests/last-seen-activity.test.js`, `tests/participants-internal-route.test.js`):

- AC-P6a A request with a valid member or organizer token sets the time when it is empty or older than an hour, and does nothing inside the
  hour; so does the organizer gate, for an admitted organizer only.
- AC-P6b No token, a garbage, foreign-signed or expired token, a failed login, a wrong exchange key and the agent key set no time for anybody.
- AC-P6c A web chat send sets its author's time.
- AC-P6d Boot sets the latest activity time for a person with none, in either of the site's timestamp formats, as an ISO instant the gateway
  accepts; never overwrites a time; ignores a future or unreadable time; does not count photos, moments or trivia scores, including an
  agent-uploaded photo, an agent-drafted moment and an agent-run trivia row that carry `source` `site` or a person's name; a second boot
  changes nothing.
- AC-P6e The owner's dashboard session stamps the roster row of the owner; an organizer who is not the owner enters as a hidden user and
  the roster row of that name is unchanged (pinned as today's behaviour, so a later change is a decision).

Rollout: trip site only (no migration, no gateway or API change); a site release and a restart of the trip's site (about 12 seconds). Until
a trip is rolled out nothing changes for it.
