# The organizer's pages: a calm dashboard, account settings and trip settings

Status: approved (2026-11-29, by Dror) · Issue: none yet (`x-`) · Track: dashboard · Size: L · Tier: High
Security path: yes (S3 changes sign-in credentials; S6 issues a link that grants the organizer role) ·
Migration: yes (S3, S5, S6, S7) · Live-trip behaviour: yes (S4 and S5 change what a live trip and its companion do)

Design: the "Kinerary dashboard — clean redesign" canvas (owner's artifact, 2026-11-29). Its boards are the
look; this spec is the behaviour. Where the two disagree, this spec wins and the canvas is corrected.

## Problem

The organizer's dashboard (`web/`) explains instead of showing, and is missing settings an organizer expects.

- **Too much text.** Every connection panel opens with a sentence about how it works, and the Telegram-scoped
  session repeats "sign in with your password" in six places (`TripTelegram.tsx`, `TripWhatsApp.tsx`,
  `PhotoLibrary.tsx`, `MembersPanel.tsx`, `SecondaryOrganizersPanel.tsx`, `ProductApp.tsx` `InvitePanel`).
- **One subject, three panels.** "Site invitations", "People on this trip" and "Other organizers" are separate
  cards about the same people.
- **The trip page does not look like the trip.** No cover photo, no trip address, and four setup steps stay
  on screen after the trip is live.
- **Missing settings.** The portal has `POST /v1/account/name` and forgot/reset password, and nothing else
  for the account. Concretely:
  - no change of password while signed in;
  - no change of email;
  - no phone number;
  - after provisioning, no change of trip name, dates or type;
  - no companion settings on the dashboard (rename, tone, group behaviour), though `/name` and `/proactive`
    exist as chat commands;
  - no defaults for new trips.
- **Inviting someone is broken in practice.** That fix is a separate change with its own prompt; this spec
  only replaces the flow (S6) once that fix has landed.

## Decisions already made (Dror, 2026-11-29)

- **D1: the look.** The canvas's look is approved:
  - one tile per service: icon, name, one short line, one status;
  - details in a side panel;
  - explanations behind an ⓘ;
  - consequences kept in confirm steps.
- **D2: dates move the plan.** When trip dates change, the day plan moves with them. Any anchored reservation
  (a stay, a flight, a train, a timed ticket) that no longer fits the new dates is **flagged, never moved or
  dropped**.
- **D3: group replies are a setting.** The default is the companion answering when it judges a message is
  meant for it. The organizer can limit it to mentions only. This **is** the existing group proactive level
  (`telegram_chat_bindings.proactive_level`, 1–3, default 3; `docs` of 2026-10-16), surfaced on the dashboard,
  not a second setting.
- **D4: tone and preferences are approved.**
  - The tone choices are Warm / Brief / Playful.
  - The trip-preference fields are those on the canvas.
  - A change reaches the **live** companion from its next message.
- **D5: organizer links.** "Add a person" can make an organizer. That person gets a link which signs them in
  to the trip as organizer, without Telegram.
- **D6: the trip address.** The trip page shows the trip site's address, with Copy.
- **D7: avatars.** Avatars, for people and the companion, are a placeholder now and a feature later.

## Behaviour

| Slice | What the organizer gets | Server | Size |
|---|---|---|---|
| S1 | New look for My trips and the trip page, over today's data and routes | switch reads only (D9) | M |
| S2 | Trip page shows the cover photo and the trip address | read routes | S |
| S3 | Account: profile, change email, phone, change password | yes, security | M |
| S4 | Edit trip: name, destination, dates, type, cover photo; plan follows the dates | yes, live trip | L |
| S5 | Companion settings: name, tone, languages, morning note, group level | yes, live trip | M |
| S6 | People: one list; Add a person makes the traveller and the link; organizer links | yes, security | M |
| S7 | Trip preferences: defaults for new trips | yes | S |

Each slice is its own PR, mergeable alone, behind its switch (Rollout). S1 first; the rest in any order, except
S6 after the invite fix. S4's plan move and S5's live tone are the risk-class parts.

### S1: the look

- **My trips**:
  - Each trip is one row: initials tile, title, place and dates, one status pill (Live / Interview · step n
    of 4 / Ended), the chat icons with a status dot, and one action.
  - A "Your services" card lists the services that apply to every trip (Telegram, photo library).
- **Trip page**:
  - A header with the trip's title, place and dates, and the status.
  - Then tiles: Companion, Telegram, WhatsApp, People, Photos.
  - A tile opens a side panel holding what today's panel holds, with the explanation behind ⓘ.
  - Setup folds into one line ("Setup complete") once the trip is past `ready_private`.
- **One lock treatment.** A Telegram-scoped session sees one banner with Sign in, and the locked tiles say
  "Locked". The six sentences go.
- **Consequences stay.** Unlink, disconnect, remove and "organizer link" warnings stay as confirm steps or
  visible lines. None moves behind ⓘ.

### S2: cover photo and address

- The trip header shows the trip site's current hero photo; without one, the initials tile and a plain band.
- "Change photo" opens the trip site's own hero setting through the dashboard's launch, the way Open trip
  does today. S4 brings it into the edit panel.
- The trip's public address is shown with Copy. This is the address a member opens, never an internal
  upstream.

**S2b: the site's own photo** (owner decision, 2026-11-30: "take the cover photo from the trip website"). A trip
provisioned from an open source has no UPLOADED hero; its site shows a photo named in the trip config by an https
address (`meta.homePhoto`, `phases[].hero.photo`, `meta.mapPhoto`). With no uploaded hero (S2, unchanged, always
first), the header falls back to the first of those, in the order `meta.homePhoto`, `phases[0].hero.photo`,
`meta.mapPhoto`, then the other phases' `hero.photo`, that is a plain public https address; none is the plain band.
- **Only the address travels.** The trip site (`GET /api/internal/control-plane/hero-source`), the runtime gateway
  (`GET /internal/t/:trip/hero-source`) and the portal (`GET /v1/trips/:id/cover-source`, the cover route's exact gate)
  pass `{ url }`. The control plane and the gateway never fetch the photo: the organizer's browser loads it as an
  `<img>` with `referrerpolicy="no-referrer"` and `decoding="async"`, at the default focal point (0.5 / 0.45); an
  image that does not load is the plain band, with no error text. The page asks for the address only after the cover
  answered 404.
- **The address rule**, enforced at all four hops (site, gateway, portal, web) on the raw string before it is parsed:
  `https:` only, no credentials, no port, a host that is a public name (the portal's `isPublicHost`: an alphabetic
  last label, no IP literal, no `.lan`, `.local`, `.internal` and the like), at most 2048 characters, no control
  character, space or backslash. A site-relative path is not a candidate in this slice: it is skipped.

### S3: account

- **Name:** inline edit, through the existing `POST /v1/account/name`.
- **Email change:**
  - The new address gets a confirmation link; the old address stays until that link is opened.
  - The old address gets a notice that the email was changed.
- **Phone:**
  - The number is added and then confirmed with a one-time code.
  - It is shown to the account only, and to nobody on the trip.
- **Change password while signed in:**
  - It asks for the current password, the new one twice, and has a "sign out my other devices" option.
  - "Forgot your current password?" goes to the existing forgot flow.
  - A Google-only account sees "Set a password" instead.
- **Sign-in methods:** password, Google and Telegram are each shown with their state; "Sign out everywhere"
  is offered.

### S4: edit trip

- **What can change:** name, destination label, start and end dates, trip type
  (family/couple/group/other), cover photo.
- **What saving does:** it updates the control-plane trip row and the trip site's configuration. The
  companion uses the new values from its next message.
- **Date change:** the day plan's days move by the same offset (D2). Before saving, the panel lists every
  anchored reservation whose own dates fall outside the new range. After saving, each one is flagged on the
  trip site and in the companion's briefing until the organizer changes or confirms it. A booking's own dates
  are never rewritten.
- **Length change:** a shorter trip keeps the removed days' items as "unscheduled", never deleted; a longer
  trip adds empty days.
- **Who can edit:** the owner, on a full session. A secondary organizer cannot edit the trip from the
  dashboard; they have none today.

#### S4 decisions (Dror, 2026-12-03) and the design that follows from them

- **A running trip's dates may change** (a trip can be postponed or change length), after an explicit "are you sure?" that
  says how many days move, what "today" becomes and which reservations no longer fit. Never enabled for Alsace before it ends
  (6 December 2026).
- **The offset is the start date's change.** The plan's days move by it; days that fall past the new end become "Not on a day
  yet" and are never deleted; a longer trip adds empty days. On a running trip the days before today stay as they are.
- **Anchored reservations:** flights and hotels, and any reservation linked from a plan item with a fixed time or a ticket link;
  a car or train only when it is named as one. One is flagged when its own dates fall outside the new range, or when its
  linked plan item moved to another date than its own. A booking's own dates are never rewritten.
- **The group hears one sentence** ("the trip moved by N days"); the per-item "updated" lines are suppressed for that change.
- **The embedded chat may propose, never apply.** The companion has one read-only tool that previews a change (what moves, what
  is flagged) and stores one pending proposal. The change is applied only by an organizer's own signed-in session pressing
  Confirm on a card in the chat's organizer strip (any organizer who sees the strip: main or secondary; the dashboard edit stays
  owner-only). A typed word in the chat can never confirm; a proposal expires in 15 minutes, is single use and is bound to its
  exact digest.
- **Where a change lives:** a site-owned overlay (`trip_details`, one row), merged into the served config and never written to
  `trip.config.json`, so a re-provision cannot undo it and no live site is stopped to write a file. The control plane mirrors
  the values to the trip row after the site accepts them, and a "details edited" marker stops `syncCardFromIntake` from
  overwriting an edited destination, type or date.
- **Build order,** each its own PR behind `dashboard_v2` or its own switch: (1) name, destination and type; (2) a read-only
  date-change preview; (3) apply dates for a trip that is not running; (4) running trips; (5) the flags on reservations that no
  longer fit; (6) the companion's preview and the chat's Confirm card.

### S5: companion settings

- **Name:** writes `trips.assistant_names` through `assistant-names.ts`, the same single home `/name` and
  `set_assistant_names` use. A rename replaces the list (that file's rule).
- **Tone:** Warm / Brief / Playful.
- **Languages:** the languages the companion answers in.
- **Morning note:** on/off; the time stays 09:00 at the destination (#719).
- **In groups:** the level, 1 Waits to be called / 2 Follows the chat / 3 Joins in. It is set for every open
  group binding of this trip, and is the default for groups added later. A group's own `/proactive N` still
  sets that group alone, and the Telegram panel shows each group's level.
- **Live:** every setting takes effect from the companion's next message, with no restart.
- **Avatar:** a placeholder only (D7).

### S6: people

- **One list:** owner, organizers, travellers and unused invites. Each person has their role and a state
  (Joined / Link not opened · n days left / Expired).
- **Add a person:**
  - The organizer gives a name, a role (Traveller / Organizer) and an age (Adult / Child).
  - The traveller is created on the trip site and the link is made in one step: no usernames.
  - The share card then offers Copy, WhatsApp, Telegram and Email, and says "Works once · 7 days · a new
    link replaces this one".
- **Organizer link (D5):**
  - Opening it signs the person in (Google or a password) as an organizer of this trip.
  - The card shows its warning in full.
  - What a secondary organizer may do is unchanged (#523).
- **New link:** replaces the old link, which stops working. A link cannot be re-sent, because only its digest
  is stored.

### S7: trip preferences

Defaults for trips created from then on, each changeable per trip:

- language;
- who you usually travel with;
- home airport;
- currency;
- navigation app;
- companion tone;
- morning note.

Changing a default never changes an existing trip.

## Acceptance criteria

### S1
- AC-1 Given an organizer with trips in each state, when My trips loads, then each trip is one row with
  exactly one status pill and one action, and the services card lists the account-level services with
  their state.
- AC-2 Given a live trip, when its page loads, then setup shows as one "Setup complete" line, and every
  connection is a tile whose panel opens on click and closes on Escape and on the close button.
- AC-3 Given a Telegram-scoped session, then the page shows one sign-in banner, locked tiles say "Locked",
  and none of the six per-panel sentences render (test greps the rendered text).
- AC-4 Every unlink, disconnect and remove still asks first, with the same consequence sentence as today
  (existing tests keep passing, retargeted to the new markup).
- AC-5 At 375 px wide, nothing overflows horizontally and every control is reachable (Playwright).

### S2
- AC-6 Given a trip whose site has a hero photo, then the trip header shows it. Given none, then the header
  shows the initials band and no broken image.
- AC-6b Given no uploaded hero but the trip config names a hero photo at a public https address, then the header
  shows that photo, loaded by the organizer's browser; the control plane never fetches it.
- AC-7 The address shown is the trip's public address. A test proves an internal upstream URL is never
  rendered.

### S3
- AC-8 Given a signed-in account with a password, when it changes the password with the right current one,
  then the new one works, the old one does not, and with "sign out other devices" every other session of the
  account is revoked. With a wrong current password it answers 403 and changes nothing. Rate limited per
  account.
- AC-9 A Telegram-scoped session gets `ACCOUNT_SIGN_IN_REQUIRED` on every S3 write.
- AC-10 An email change does not change the address until the link sent to the new address is opened. The
  old address is notified. A new address already held by another account is refused, without saying whose
  it is.
- AC-11 A phone is stored only after its code is confirmed, and never appears in any trip, member or companion
  payload (boundary test).

### S4
- AC-12 Given the owner changes the name, destination or type of a live trip, then the trip row, the trip
  site's served config and the companion's briefing all show the new value within one minute, and
  `sanitizeConfig()` still serves only allow-listed fields.
- AC-13 Given dates moved by N days, then every plan day moves by N, and no booking's own date or time
  changes.
- AC-14 Given an anchored reservation outside the new range, then the panel lists it before Save, and after
  Save it is flagged on the site and in the briefing until changed or confirmed.
- AC-15 Given a shorter trip, then items of removed days are kept as unscheduled. Given a longer trip, then the
  new days are empty.
- AC-16 Only the owner on a full session can edit. Every other caller gets 404, as today's owner-only routes
  answer.

### S5
- AC-17 A rename from the dashboard and a rename by `/name` write the same row, and the next group message
  using the new name is addressed.
- AC-18 Given the level set to 1 on the dashboard, then every open group binding of the trip has level 1, a
  new group starts at 1, and a later `/proactive 2` in one group changes that group only.
- AC-19 Given a tone, language or morning-note change, then the companion's next turn carries it, with no
  restart (a seam test reads what the companion was given).

### S6
- AC-20 Add a person with a new name creates the traveller on the trip site and an invite in one request. The
  link works once; a second redemption is refused with a sentence, not a code.
- AC-21 An organizer link redeemed by a new person makes them an `organizer` of that trip only, with the
  secondary-organizer limits (#523). A traveller link never grants more than `member`.
- AC-22 New link revokes the previous unused invite for that person.

### S7
- AC-23 A trip created after a default changes starts with that default; existing trips are unchanged.

## Contracts

- **Web:** `web/src/pages/ProductApp.tsx` (split: `TripsPage`, `TripPage`), the three people panels merged
  into one, `TripTelegram.tsx`, `TripWhatsApp.tsx` and `PhotoLibrary.tsx` moved onto a shared `ServiceTile` and
  `SidePanel`, and a new `AccountPage.tsx`. Styles in `web/src/styles.css`, brand tokens from
  `shared/brand-tokens.css`.
- **Portal API** (`control-plane/api/src/portal.ts`). New routes, each owner- or account-scoped and refusing
  a Telegram-scoped session:
  - `POST /v1/account/password` (S3)
  - `POST /v1/account/email` and `POST /v1/account/email/confirm` (S3, through `email_action_tokens`)
  - `POST /v1/account/phone` and `POST /v1/account/phone/confirm` (S3)
  - `PATCH /v1/trips/:id` (S4)
  - `GET` and `PUT /v1/trips/:id/companion` (S5)
  - `POST /v1/trips/:id/people` (S6)
  - `GET` and `PUT /v1/account/trip-preferences` (S7)
- **Trip site:** a route to change the trip fields and shift the plan (S4), and a route to create a traveller
  (S6). Both are internal, reached only through the runtime gateway (`/internal/t/:trip/...`) with the
  exchange key, as the participant routes are.
- **Migrations**, each with its `-- rollback:` header:
  - phone and its confirmation on `users` (S3);
  - companion tone, languages and morning note on `trips` (S5);
  - an invite role on `site_invites` (S6);
  - account trip preferences (S7).
- **Companion:** S5's settings reach the companion's turn. Where they enter (the briefing, or the relay's
  prompt preamble) is Q3.

## Non-goals

- Avatars (D7): placeholder only.
- Google Photos (#699 S3).
- Changing a booking's own dates.
- The invite-link bug fix: a separate change, which this spec builds on.
- A dashboard for secondary organizers.

## Decisions on the open questions (Dror, 2026-11-29: "go with your recommendations")

- **D8 (Q1): phone confirmation.** The code is sent through the account's linked Telegram or WhatsApp chat. No
  SMS provider is added. An account with neither cannot add a phone yet, and is told why in one line.
- **D9 (Q2): rollout.**
  - The trip-page parts (S1 trip page, S2, S4, S5, S6) sit behind the trip switch `dashboard_v2`: surface
    `control_plane`, `memberVisible: false`.
  - The account-level pages (S1 My trips, S3, S7) sit behind the control-plane config key
    `web.dashboard_v2` (boolean, default false).
  - Both are read on the server, and the web app is told through the payloads in Contracts → Rollout. The
    old pages stay until both are on everywhere; then a cleanup PR removes them and the switch.
- **D10 (Q3): tone, languages and morning note** reach the companion through the trip briefing it already
  reads, re-read when the setting's version changes. No profile file is rewritten.
- **D11 (Q4): the WhatsApp reply level.** S5 sets WhatsApp groups too once their binding has the level
  column. Until then it sets Telegram only, and says so on the WhatsApp tile.
- **D12 (Q5): organizer links** follow the same limit as the Telegram organizer link.
- **D13 (Q6): Hebrew copy** goes to Dror for review before either switch is turned on for a live trip.

## Contracts → Rollout (D9)

- `GET /v1/trips/:id` gains `ui: { dashboardV2: boolean }`, from `featureEnabled(db, tripId, "dashboard_v2")`,
  only for an organizer-side viewer with dashboard access (the switch is not member-visible). A member's
  payload carries no `ui` field. It is `false` on any error (fail closed to the old page).
- `GET /v1/me` gains `ui: { dashboardV2: boolean }` from `web.dashboard_v2`.
- `shared/feature-switches.js` gains the `dashboard_v2` entry. It enables a layout only: no route, role or
  visibility changes with it.
- S1 rollout ACs:
  - AC-R1: with the switch off, a trip page renders exactly today's page (existing tests unchanged).
  - AC-R2: with the switch on, the trip page renders the new layout.
  - AC-R3: with `web.dashboard_v2` false, My trips renders exactly today's page.
  - AC-R4: an unknown or errored switch read renders the old page.
