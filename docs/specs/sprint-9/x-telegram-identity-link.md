# A Telegram group member says who they are on the trip, with one tap

Status: approved (Dror, 2026-12-06; Q1-Q8 take the recommendations; Q8 narrowed: one shared link, no new sign-in method, Telegram Login stays ruled out) · Issue: none yet (`x-`) · Track: T5 (identity) · Size: L · Tier: High
Security path: yes (identity linking: a self-made claim writes who a Telegram account IS on a trip, in the control plane and on the trip site) ·
Migration: yes · Live-trip behaviour: yes, behind a per-trip switch, off by default

Decided by Dror, 2026-12-06 (recorded under "Decisions"). Builds on `x-dashboard-people-and-status.md` (merged #811: the People
tile whose Telegram column this makes real), `625-whatsapp-via-relay.md` (the WhatsApp claim, "similar to WhatsApp") and
`x-member-sign-in.md` (decision D2 for people who are not on the roster).

## Problem

A trip's Telegram group is full of people the system cannot name.

- **Photos are credited to "a guest".** The relay sends the photo's Telegram id to the trip site, and the site credits it only when
  that id is on a roster row (`users.telegram_id`, `server/server.js`, the internal photos route). In a real group almost nobody
  has one: the interview records only the organizer's id (migration `0051_trip_person_links.sql`: "`participants[].telegram_id` on
  the site stayed NULL on every trip ever provisioned"), and the one other way to set it, `PATCH /api/agent/participants/:u/telegram`,
  is an organizer's or the agent key's by hand.
- **The companion hears "someone".** It names a speaker only when `resolveTripPerson` finds a `trip_person_links` row for the
  sender; everyone else is an unnamed Telegram display name, which the sender chose and is "not identity at all" (the same migration).
- **The People tile cannot say.** `people.ts` answers "In the group" / "Not in the group" only for a roster person whose id it
  holds; for everyone else the Telegram column reads "Not linked" or "Couldn't check".

The organizer cannot be asked to type 15 Telegram ids. The person at the keyboard knows who they are.

## What exists today (read before building; findings of 2026-12-06, origin/main 5295a05e)

1. **WhatsApp does NOT guess today, and its group claim is specified but not built.**
   - What is built: the owner connects their own chat with a code (`chat-binding-codes.ts`, `trip_person_links` with
     `platform = 'whatsapp'`, `verified_via = 'dashboard_code'`); adding the number to a group binds it
     (`relay/whatsapp/add-to-bind.ts`, adder must be the active owner); the owner is told of each new connection
     (`notifyOwnersOfNewBinding`); Remove closes the binding and deletes the link
     (`DELETE /v1/trips/:id/whatsapp-connections/:bindingId`).
   - What is specified and not built: "the bot asks which traveller they are, from the names nobody has claimed" with
     `verified_via = 'group_membership'` (`625-whatsapp-via-relay.md` AC-29/30). Migration `20261122090000` allows the value
     and `listWhatsAppConnections` reads it, but nothing writes it, and no code lists "unclaimed travellers".
   - The nearest thing to a guess is a site suggestion for WhatsApp **photo senders** (`x-whatsapp-photo-senders.md`): the sender's
     display name equal to exactly one member's name after trimming and case folding; **an organizer** confirms every match.
   - So "similar to WhatsApp" means the picked-from-unclaimed list (AC-29, unbuilt) plus that suggestion rule. This spec builds the
     Telegram side and defines the shared pieces so the WhatsApp side can reuse them (see Decision D8).
2. **`x-member-sign-in.md` S1 is approved but NOT built, and not on `main`.**
   - The switch `member_group_sign_in`, the table `trip_participant_claims`, the value `mini_app_group_membership` and
     `claimTravellerInTx` appear nowhere in the tree. PR #627 (S1 to S3) was closed unmerged at Dror's request, 2026-11-29 ("the
     member sign-in work is tracked separately").
   - What did land from it: `GET /internal/t/:trip/participants` on the gateway, the site's matching internal route, and
     `fetchTripRoster` (`people.ts`), in #811 as the People tile's source. The route's closed field list is
     `{ username, name, role, family, telegramLinked, lastLoginAt }`.
   - So there is no claim path to "reuse" yet. This spec does not build a second identity path beside it: it defines the one
     **traveller claim** (Decision D8) that S1's Mini App claim, when it is rebuilt, writes through, adding a session on top.
3. **Telegram photos today.** The gate holds a group photo by reference (`relay/trip-moments.ts`, `HeldPhotos`), the saver
   (`relay/photo-saver.ts`) downloads it and posts it through the gateway (`relay/trip-photo-gateway.ts`) with `sender` = the
   sender's Telegram id (digits). `senderOf` only changes that for WhatsApp. The site resolves `sender` through
   `users.telegram_id`; no match files the photo under the guest user (and an automatic save with autosave off is refused:
   `guest_requires_autosave`). **What is stored is `photos.username` (and `sender_ref`, WhatsApp only).** A Telegram guest photo
   keeps no trace of who sent it, so it cannot be re-credited later from the database. The relay remembers saved photo ids for the
   media's hour (`relay/saved-photo-ids.ts`).
4. **There are two stores of "this Telegram id is this traveller", and they disagree today.**
   - Control plane `trip_person_links` (`platform = 'telegram'`): read per inbound message by `resolveTripPerson` (companion
     addressing and role) and by `people.ts` (to ask `getChatMember`). Written only at provisioning for the interview's organizer.
   - Site `users.telegram_id` (also `trip.config.json` participants, **re-synced from config on every boot**, `server/server.js`
     lines 713-722): read by photo attribution, by the relay's own "who is a participant" checks (the `participants` list of
     `GET .../photo-settings`), and by the roster's `telegramLinked` flag.
   - A claim that writes only one is half a link: photos stay guest, or the tile still says "Not linked". Both must be written
     (see Contracts, and AC-6), and the site write must also reach the config or the next boot erases it.
5. **A site `telegram_id` is also a login key.** `POST /api/auth/telegram-login` finds the user by `users.telegram_id` after a
   Telegram signature and a live group-membership check, and mints a 30-day token. The widget is ruled out (Dror, 2026-08-28) and
   not configured on a trip, but the route exists: **a self-made claim must never put an organizer's name on someone else's id**
   (Decision D7) and a boundary review must show the route still needs everything it needs today.
6. **A bot cannot start a private chat.** Telegram refuses `sendMessage` to a person who never opened a chat with the bot. "Ask
   them privately" therefore needs either a person who has already talked to the bot, or a deep link they tap
   (`https://t.me/<bot>?start=<payload>`). The relay already handles `/start <payload>` deep links (`dispatch.ts`, the dashboard's
   "Link Telegram", `chat-router.ts`) and inline-button callbacks bound to the tapper (`from.id`, e.g. the moment Save tap, `mom:s:`).
7. **What already ends a link.** Mini App links: Unlink (`unlinkTelegramLink`, `telegram-mini-app.ts`), which also demotes the bot's
   organizer fact. WhatsApp: Remove (above). Membership end: a trigger revokes organizer links and demotes the person link
   (`20261022120000`). **There is no Release for a Telegram person link**, and no list of them for an organizer. This spec adds both
   beside the two that exist.

## Decisions (Dror, 2026-12-06)

- **D1: the bot asks, privately, "Who are you on this trip?"** when a Telegram group member sends a photo, or otherwise first
  interacts, and their Telegram id is not linked to a traveller on the trip. One button per traveller who has no Telegram id yet (and,
  since G10, the one traveller the site already holds the asker's own id for).
- **D2: one tap links them** (`trip_person_links`, `platform = 'telegram'`). Their photos and messages are then attributed to that
  named person.
- **D3: where the bot can guess, it suggests; it never links silently.** The guess comes from the Telegram first and last name or the
  @handle matched to the roster name. The suggested traveller is pre-selected for the person to confirm or change.
- **D4: never link on a photo alone.** The link exists only after the person's own tap (or typed answer, D10).
- **D5: someone not on the roster is told to ask the organizer, and nothing is created** (decision D2 of `x-member-sign-in.md`).
- **D6: the claim must be reversible by the organizer, and the organizer is told.** Release is the control; there is no per-claim
  approval (the same stance as D4 of `x-member-sign-in.md`).

Decisions taken in this draft, to be confirmed at approval (each reasoned in the section it appears in):

- **D7: only a person who is in the trip's group right now, and only for a traveller of role `member`.** An organizer, an owner or a
  secondary organizer is never offered; an organizer links their own Telegram the way they do today.
- **D8: one claim function.** `claimTraveller` is the only code that writes a Telegram person link for a self-claim. The Mini App
  claim of `x-member-sign-in.md` S1, when it is rebuilt, calls it and adds its session; it does not get a table of its own
  (`trip_participant_claims` is replaced by this link). WhatsApp AC-29 reuses the unclaimed-traveller list and the suggestion rule.
- **D9: a person link grants no sign-in.** It is attribution and addressing only; it opens no Mini App session and no trip-site
  session (migration `0051`: "not a credential"). Nothing in this spec changes who may sign in.

## Behaviour

### The trigger

A message (text, photo, document, voice) in a Telegram group **bound to a trip**, from a human sender, with the switch
`telegram_identity_link` on for that trip, where:

- the sender's Telegram id has no `trip_person_links` row for the trip (a site id alone is **not** a reason to stay quiet since 2026-12-07: G10);
- the sender is not a bot, not the anonymous-admin placeholder, not a channel post, and not an edited or forwarded copy;
- the site answers the roster route (an old site makes the feature do nothing, silently: AC-14);
- the sender is not blocked on this trip (a Release or a "none of these" answer, below) and has not been asked 3 times in 24 hours.

A photo is still saved as today (to the guest user, when autosave is on). It is never held back for the answer, and the prompt does not
wait for a photo: any first message qualifies.

### The question, privately

1. **The bot already has a private chat with this person** (they once started it): it sends the question there. This is the case
   for the organizer and for anyone who used the Mini App or a link.
2. **It has none** (the usual case): Telegram would refuse. The bot posts **one** line in the group, as a reply to the person's own
   message, with a single URL button: "Tell me who you are on this trip" (Hebrew: the same in the trip's language). The button opens
   the private chat with `/start ident_<token>`. The line names no traveller and no one else; it is not repeated for the same person
   inside 24 hours, and the group gets at most one such line in 15 minutes (a burst of newcomers shares one invitation reply to the
   first, the others get theirs when they next write).
3. In the private chat the question reads, in the trip's language: "Hi <Telegram first name>. Who are you on <trip title>?" with:
   - **a suggestion first, when there is exactly one** (D3): the first button is "That's me: <traveller>" and the text asks "Are you
     <traveller>?";
   - then one button per **unclaimed** traveller (names only, as the site shows them; at most 24, sorted by name; beyond that the
     person types a name);
   - then "Someone else, or none of these".
   One tap on a traveller is the whole claim.

### Who may be offered

The roster from the site (`fetchTripRoster`), minus: every traveller with a Telegram id on the site or a Telegram person link in the
control plane (except, G10, the traveller the site holds the asker's own id for, when she has no link here); every organizer, owner and
secondary organizer (D7); a removed traveller. An empty list sends nobody anything (the
person is told to ask the organizer, D5).

### The guess

Inputs: the update's `from.first_name`, `from.last_name`, `from.username`; the roster's `name` and `nameEn` (the English name; see
Contracts). Rule, deliberately the same family as the WhatsApp photo-sender suggestion and no looser:

- compare after NFKC, trimming, collapsing spaces and case folding;
- **full name:** "first last" equal to a traveller's `name` or `nameEn`;
- **first name only:** equal to exactly one unclaimed traveller's first token;
- **@handle:** equal, with separators removed, to one traveller's `nameEn` with separators removed (a weak signal, used only when the
  two rules above found nothing);
- a suggestion exists **only when exactly one traveller matches**; two matches or none give no suggestion;
- a suggestion changes the order and the wording, never the outcome: nothing is written until the tap.

### The tap

`callback_data` is `idl:<token>:<n>` (64 bytes max): an opaque prompt token and an index into the options **the bot offered**, never a
name or a username. On the tap, in this order, and any failed step ends with one fixed line and nothing written:

1. The prompt exists, is open, is not expired (15 minutes), and **the tapper (`callback.from.id`) is the prompt's subject.** A tap by
   anyone else is answered "This question is for someone else" and changes nothing.
2. A **live** `getChatMember` on the trip's bound Telegram group says the tapper is an active member (the rule of
   `isActiveMemberReply`: `creator`, `administrator`, `member`, or `restricted` with `is_member`). Telegram unreachable counts as
   "not now": "Can't check right now, try again in a minute".
3. The roster is re-read: the chosen traveller still exists, is role `member`, and still has no Telegram id (G10: or holds exactly the
   tapper's own id on the site, with no link here).
4. **The site claims first**, atomically: the new internal route sets the traveller's `telegram_id` **only where it is empty**
   (and writes the config too, so a reboot keeps it). `409` means someone else got there; the person is shown the updated list.
   (G10: when the site already holds the tapper's own id for the chosen traveller this step is "unchanged" and is never undone; when it
   holds it for a different traveller the tap is refused here.)
5. The control plane writes the `trip_person_links` row (`participant`, `verified_via = 'group_chat_claim'`, `display_name` = the
   roster name) and marks the prompt used, in one transaction. A conflict here (the unique indexes) undoes the site write
   (cleared only if it still holds this id) and answers as step 4's 409.
6. One notice goes to the organizers (below). The person is told "Done, you're <name>. Your photos and messages on this trip will
   carry your name." and nothing is posted in the group.
7. The relay's roster cache for the trip is dropped, and the photos this person sent before the tap (as many as the relay still
   remembers, `saved-photo-ids.ts`, inside the media's hour) are credited to them through a new site route that may only move
   photos **currently owned by the guest user**.

### Typing works too

A person who types a traveller's name in the private chat (instead of tapping) is matched by the same rule as the buttons and goes
through the same steps (the standing rule that a button is a shortcut, not syntax). A name that matches none is answered with the
list again; three misses end the exchange.

### "Someone else, or none of these"

The bot answers: "I can only link people on this trip's list. Ask the organizer to add you, then write here again." Nothing is
created and no organizer is notified of a stranger. The sender is quiet for 7 days on this trip (blocked from further prompts).

### The organizer

- **Told:** each claim enqueues one notice to the trip's organizers' own private chats, in the trip language, through the same
  outbox path `notifyOwnersOfNewBinding` uses: "<Telegram first name> (@handle if any) linked themselves as <traveller> from the trip's
  group. Not them? Release it on the trip page." No Telegram id, no chat id.
- **Release:** the People panel's row for that traveller gains "Linked by themselves · Release". `GET /v1/trips/:id/telegram-identity-links`
  lists the self-made links (traveller, Telegram first name, @handle, date; never an id or digest);
  `DELETE /v1/trips/:id/telegram-identity-links/:linkId` ends one: the person link is deleted, the site's `telegram_id` is cleared
  **only if it still equals the id the link held**, the traveller is claimable again, and **that Telegram account is blocked from
  prompts on this trip** (otherwise the same person is asked again on their next message). Nothing is sent to the released person.
  Who may: the same viewers as the People panel (owner, organizer with dashboard access), policy "account". Links made at
  provisioning (`interview_chat`) are not listed here and not released here.
- **The tile:** the Telegram column of the People tile reads the same rows, so a linked person is "In the group" or "Not in the group"
  (confirmed live) instead of "Couldn't check". The count and the field list of `x-dashboard-people-and-status.md` do not change.

### What stops one person claiming another's name

| Risk | Control |
|---|---|
| A group member picks a traveller who is not them | The person link carries no sign-in (D9) and no role beyond `participant`; the organizer is told at once and Release undoes it (D6); the claimed name leaves everyone else's list, so a wrong claim is visible to the real person, who says so to the organizer. Accepted residual: until released, photos and messages are credited to the wrong name. |
| Someone claims an organizer, to gain organizer powers | Never offered (D7) and re-checked server-side on the tap (step 3); the link's stored role is `participant`; `isTripOrganizer` still reads the organizer facts it reads today, not this row. |
| A person taps someone else's prompt | The tapper must be the prompt's subject (step 1); the token is opaque and 64 bits. |
| A member of another group, or someone who left, claims | A live `getChatMember` on **this trip's** bound group on every tap (step 2); a start link opened by a non-member is refused with the same line as "none of these". |
| A name already taken | Site-side atomic set-if-empty and the unique indexes (step 4, 5); a loser sees the refreshed list. A late arrival whose name was taken picks "none of these"; the organizer sees the taken name in the links list and Releases the impostor. |
| Prompt spam, or the prompt as a phishing surface | The group line names no one and carries only a URL button to the bot; 3 prompts per sender per 24 hours; one group line per 15 minutes; all fixed text. |
| A claim writes the site login key | The id lands only on a role-`member` traveller, never an organizer; `telegram-login` is unchanged and still needs the signature and the live membership check; a boundary test shows it (AC-13). |

## Acceptance criteria

- AC-1 Given the switch `telegram_identity_link` is OFF, unknown or unreadable for a trip, when an unlinked person writes in the
  trip's group, then the relay behaves exactly as today: no prompt, no group line, no Telegram call, no gateway call.
- AC-2 Given the switch is ON and the site answers the roster route, when a human with no link (and, until G10, no site id) sends a photo in the
  bound group, then the photo is saved as today (guest) and the person gets exactly one prompt: a private message with the question,
  one button per unclaimed traveller and "none of these" when they have a private chat with the bot; otherwise one reply in the group
  with a URL button and no traveller name. Sending a second message inside 24 hours sends nothing more.
- AC-3 Given a Telegram bot, the anonymous-admin placeholder, a channel post, a forwarded or edited message, or a person already
  linked in the control plane, then no prompt is made. (Until G10 "linked on either store" included a site id with no link here; it no
  longer does: such a person is asked, AC-21.)
- AC-21 (G10) Given a person whose Telegram id the site holds for a member and who has no `trip_person_links` row, when she writes in the
  group, then she is asked and the traveller the site names for her is the first button; her tap on that traveller writes the link and
  leaves the site's id as it was (and never clears it, even when the link insert fails); a tap on any other traveller is refused with
  "That choice isn't available." and writes nothing; a person with a link is not asked, and the early return leaves one counted line with no
  id.
- AC-4 Given the roster has one traveller whose English name equals the person's Telegram "first last", then that traveller's button is
  first and the text asks "Are you <name>?". Given two travellers match, or none, then no suggestion is made and the order is by name.
  Given a handle that equals no name, no suggestion. Nothing is written by a suggestion alone, however strong (D3, D4).
- AC-5 Given a photo and no tap, then no `trip_person_links` row and no `users.telegram_id` change exists, an hour later and always.
- AC-6 Given the prompt's subject taps traveller T while in the group, T is a member with no Telegram id, then exactly: the site's
  `telegram_id` for T is set and the config holds it; one `trip_person_links` row exists
  (`platform = 'telegram'`, `role = 'participant'`, `verified_via = 'group_chat_claim'`, `display_name` = T's name); the prompt is
  used; one notice is queued per organizer chat; the person's reply names T; nothing is posted in the group.
- AC-7 Given a tap by anyone but the subject, an expired or used prompt, or a button index outside the offered list, then nothing is
  written and the tap is answered with one fixed line.
- AC-8 Given the subject has left the group, or Telegram errors or times out on the live check, then nothing is written; "left" is the
  same line as "none of these", "error" is a retryable line that names no trip.
- AC-9 Given two people tap the same traveller concurrently, then exactly one claim exists, the other gets the refreshed list, and
  the site and the control plane agree (a failure of the second store undoes the first, tested by failing each).
- AC-10 Given the roster lists an organizer, an owner, a secondary organizer or a removed traveller, then none is offered, and a forged
  tap naming one by index or token writes nothing (the index refers only to what was offered, re-checked on the tap).
- AC-11 Given the person types a traveller's name instead of tapping, then the outcome is exactly the tap's; a name matching none
  re-sends the list; the third miss ends the exchange.
- AC-12 Given "none of these", then nothing is created, nobody is notified, the fixed "ask the organizer" line is sent, and the
  sender gets no prompt for 7 days on this trip.
- AC-13 Given a self-claim has set a traveller's `telegram_id`, then `POST /api/auth/telegram-login` for that id still requires a valid
  Telegram signature and an active membership of the trip's group, and no route returns that id to anyone (the closed field lists of
  the roster route and the People response are unchanged except `nameEn`, below; a test greps for the id).
- AC-14 Given a site that does not have the new routes (404), then no prompt is made and nothing is logged above info; given a
  new site and an old gateway or the reverse, the same.
- AC-15 Given a claim, then photos the person sent earlier, still in the relay's saved-photo memory and still owned by the guest user,
  are credited to them; a photo owned by anyone else is untouched; older ones stay as they were.
- AC-16 Given the organizer's links list, then it shows traveller, Telegram first name, @handle and date for self-made links only,
  and contains no Telegram id, digest, chat id or group title (grep). Visible to the People panel's viewers; 404 for a member, a
  secondary organizer, another trip's owner, a Telegram-scoped session, the switch off; 401 with no session.
- AC-17 Given Release, then the person link is deleted, the site's `telegram_id` is cleared only if it still equals the released id,
  the traveller reappears on the unclaimed list, the released account is blocked from prompts on this trip, and nothing is sent to
  that person. Releasing again, or another trip's link id, is a 404 that changes nothing.
- AC-18 Given a self-claimed link and a person in the bound group, then the People response reads "In the group" (live), and for a
  person who has left "Not in the group"; no state is invented (AC-P10 of `x-dashboard-people-and-status.md` unchanged).
- AC-19 Given the membership of the claimed traveller ends or the traveller is removed from the site, then the person link is
  deleted with it (the existing trigger and the site's removal clear `telegram_id`; a test proves the link does not outlive either).
- AC-20 Nothing logs a Telegram id, a digest, a chat id, a prompt token or an initData string in plaintext; the group line and the
  prompt hold no id.

## Contracts

**Migration**, `control-plane/db/migrations/<YYYYMMDDHHMMSS>_telegram_identity_link.sql`, first line
`-- rollback: compatible — a widened CHECK, one partial unique index and one new table; the previous release reads person links without branching on verified_via for a Telegram row, and never reads the table` (verify against `chat-router.ts` and `people.ts` at build; if a reader does branch, say `breaking` or use the move pattern of `docs/migrations.md`):

- widen `trip_person_links_verified_via_check` so that `platform = 'telegram'` also allows `'group_chat_claim'`;
- `CREATE UNIQUE INDEX ... ON trip_person_links (trip_id, participant_username) WHERE platform = 'telegram' AND participant_username IS NOT NULL`
  (one Telegram id per traveller per trip). **Before it, the migration reports any existing duplicate and refuses to create the
  index rather than silently choosing**; the pre-flight query is part of the PR.
- `control_plane.telegram_identity_prompts`: `id`, `trip_id` (FK, cascade), `telegram_user_id` (the person; same raw form and shape
  CHECK as `trip_person_links`, for the same reason), `state` (`open | used | declined | blocked | expired`),
  `offered` (the usernames offered, in order, as a JSON array), `suggested` (a username or null), `private_chat` (bool),
  `created_at`, `expires_at`, `decided_at`, `blocked_until`, `attempts`. Unique on the open prompt per `(trip_id, telegram_user_id)`.
  The token is held as a digest; the raw token exists only in the button and the start link.

**Control plane (`control-plane/api/src/`)**

- new `relay/telegram-identity.ts`: the trigger, the prompt, the guess, the tap, the typed path, the blocks. The one writer
  `claimTraveller(db, deps, input)` (D8) is exported for S1 and WhatsApp.
- `relay/dispatch.ts`: a callback shape `idl:` claimed before the interview block (as `mom:s:` is), and `/start ident_<token>` beside the other deep links.
- `relay/companion-gate.ts` / `relay/trip-moments.ts`: call the trigger for an unlinked sender; never delay the existing save or turn.
- `relay/telegram-api.ts`: `getChatMember` for a trip's group (the adapter in `adapters/telegram.ts` already has it for the portal; the relay's own bot token is the bot that is in the group).
- `people.ts`: no change to the field list; the Telegram column now finds rows.
- `portal.ts` + `portal-scope.ts`: `GET /v1/trips/:id/telegram-identity-links` and `DELETE .../:linkId`, policy "account".
- `shared/feature-switches.js`: `telegram_identity_link`, surfaces `['relay', 'control_plane', 'site']`, `memberVisible: false`. The registry
  header says "a switch never widens visibility or permission"; this switch gates a new way to write an identity fact, so it joins
  `whatsapp` and the `member_group_sign_in` exception as a recorded exception in the same PR.
- `trip-photo-gateway.ts`: `creditPhotos(tripId, username, photoIds)`; the roster cache is dropped on a claim.

**Runtime gateway (`control-plane/runtime-gateway/server.js`)**, beside the hero and participants routes, shaped like them (exchange
key in, the trip's own key out, no redirect, body cap, own response built, unreachable through `/t/<trip>/...` and host mode):

- `PUT /internal/t/:trip/participants/:username/telegram` body `{ telegramId }` → site; `200 { ok }`, `409` taken or already linked.
- `DELETE /internal/t/:trip/participants/:username/telegram` body `{ telegramId }` → clears only when equal.
- `POST /internal/t/:trip/photos/credit` body `{ username, photoIds }` (at most 50).
- the existing `GET .../participants` gains one field, **`nameEn`** (the English display name, not private; a seventh entry in
  the closed list and in its test). An old site simply omits it and the guess falls back to `name`.

**Trip site (`server/control-plane-auth.js`, `server/server.js`)**, additive, behind the internal exchange key like the hero routes:

- `PUT|DELETE /api/internal/control-plane/participants/:username/telegram`: set only `WHERE telegram_id IS NULL AND removed_at IS NULL`,
  refuse an organizer, a secondary organizer and an id already on another user (`telegram_id_taken`); update the config participant
  and `persistConfigChange()` like `PATCH /api/agent/participants/:username/telegram` does (the boot sync overwrites the database from
  config); clear compares the stored id.
- `POST /api/internal/control-plane/photos/credit`: `UPDATE photos SET username = ? WHERE id IN (...) AND username = GUEST AND source = 'chat'`;
  the target must be an active, non-secondary participant; at most 50; idempotent.
- no change to `telegram-login`, `sanitizeConfig`, `shared/config-visibility.js`, or the agent PATCH.

**Web (`web/src/pages/v2/`)**: People panel row "Linked by themselves · Release"; the confirm text; the 375 px spec extended.

## Non-goals

- Linking WhatsApp people (AC-29 of the WhatsApp spec is separate; it reuses the pieces above, D8).
- Signing anyone in. The Mini App group claim and a session are `x-member-sign-in.md` S1; a person link opens nothing (D9).
- Adding a traveller to the trip, or a guest role. "Not on the list" ends with the organizer (D5); adding a traveller from the
  dashboard is S6 of `x-dashboard-user-pages.md`.
- Retro-linking people from an organizer's hand-set site ids, or reading Telegram's member list (the Bot API has none).
- Re-crediting photos older than the relay's saved-photo memory (Open question Q4).
- Children without Telegram, or one Telegram account for two travellers (one id, one traveller).
- Showing any Telegram id, digest or chat id to anyone.

## Security and boundary notes

- **Security path: yes.** This changes who the system believes a Telegram account is, in two stores, from a self-service tap. Boundary
  review (`boundary-reviewer`) with live request/response evidence before merge, for AC-5 (photo alone links nothing), AC-7 (someone
  else's tap), AC-8 (left the group), AC-9 (double claim), AC-10 (organizer never offered, forged index), AC-13 (`telegram-login` and the
  absence of the id in every body), AC-16/17 (release scoping), and the three new site routes' 401/403/404 matrix as in AC-P5 of the
  People spec.
- **The `from.id` of an update and of a callback is the only identity** the claim trusts, as in every relay path. A first or last
  name, a handle and a start payload only choose what to show.
- **Fail safe:** an unknown switch, role, platform, or a step that cannot be checked resolves to "no link" and one fixed line.
- **No second identity path:** D8. When `x-member-sign-in.md` S1 is rebuilt it must read `trip_person_links` for "claimed", not a table
  of its own, and its AC-4 exclusions are this spec's "Who may be offered".
- **CLAUDE.md "authRequired is not an organizer check":** the Release routes are portal routes with the "account" policy, not the
  site's `authRequired`; the site routes are the internal exchange-key kind. Neither is reachable with a member bearer or the agent key.
- **Rule 6:** no host, chat id, bot name or key appears here; the bot's own username is read at runtime, the trip's group is the bound row.

## Test plan

Write the tests first, from the ACs.

- **Database:** your own `cptest_<name>` database; never remove a shared container (CLAUDE.md hard rule 7).
- **New suites:** `control-plane/api/test/telegram-identity-link.test.ts` (AC-1 to AC-12, AC-15, AC-18 to AC-20, with
  `fake-telegram.ts` gaining `getChatMember` statuses, an error and a timeout, and a stand-in site that enforces the real routes'
  patterns); `control-plane/api/test/telegram-identity-links-routes.test.ts` (AC-16, AC-17); `control-plane/runtime-gateway/test/` for the three routes
  (key, trip id, redirect refused, body cap, own response, not reachable through `/t/`); `tests/` for the site routes against a
  booted site (set-if-empty, organizer refused, config persisted across a restart, credit only guest photos, `telegram-login`
  unchanged: AC-13); `web` component test and the 375 px spec for the Release row.
- **Run** `scripts/preflight-deploy.sh` (default mode) before handing back, and read `gh pr checks` and the base branch's last runs.
- **Manual check on staging (Dror):** a second Telegram account joins the staging group, sends a photo, taps the link, picks a
  name (once with a matching Telegram name, once without), is credited; a second account tries the same name; the organizer
  Releases; a person with no private chat; a person not on the list; the People tile.

## Rollout and regression

- **A regression plan is required:** migration, an auth and boundary path, and relay behaviour (`regression-planner`).
- **The switch ships OFF everywhere.** It is turned on for one staging trip first, then one real trip, then `future trips` last.
  Never `--all`.
- **Needs a trip-site release** (three additive routes, the `nameEn` field) and a **VM release** (API, relay, gateway). Until a trip
  has the new site, the feature does nothing there (AC-14).
- **Alsace is live.** Its family is in the group now and its site would receive the first change to what it writes. So: no site
  rollout to it, and no switch on it, in the middle of travel without Dror's explicit say-so (the rule P2 of the People spec set,
  and hard rule 2); a switch on a trip at `ready_private` or later is a deploy, never `--all`. After it, the
  first prompts go to real family members and are visible in their group; Dror decides whether that is wanted before the trip ends or
  for the next one. Nothing else about it changes: photos keep saving as guest photos; nothing already stored is rewritten.
- **Undo:** the switch off stops every prompt at once; Release (or the link list's delete) undoes a claim; nothing needs a database
  rollback (the migration is compatible).
  **A SITE rollback is the exception:** Release every claim first (or switch off and Release), because the previous site would show the
  claimant their own id in its login responses (G9).
- **People spec dependency:** its AC-P10 holds as written once rows exist.

## Implementation resolutions (2026-12-06)

Gaps found when the spec met the tree at `81fe3edd`, each resolved with the coordinator's agreement the same day. The text above is
unchanged; where it says otherwise, this section is what was built.

- **G1: where the organizer's list reads a person's Telegram first name and @handle from.** The spec's `trip_person_links` row holds only
  `display_name` (the roster name) and its `telegram_identity_prompts` column list had neither. Built: two nullable columns on the prompts
  table, `telegram_first_name` and `telegram_username`, with the checks migration `20261023130000` gave the same fields on
  `telegram_organizer_trip_links` (first name 1 to 40 characters and no `@`; handle `^[A-Za-z0-9_]{1,32}$`), written from the update
  (`telegramDisplayName`) when the prompt is made. The list route joins a link to its **used** prompt for them; the notice carries the same
  two fields. Also on the prompts table, because the flow needs them: `claimed_username`, `group_line_at`, `asked_at`. No id is ever served.
- **G2: AC-19, "the link does not outlive its traveller or its membership".** The existing trigger only demotes an organizer's row, and the
  site's removal clears the site id without telling the control plane, so neither deletes a self-made link. Built, two parts:
  (a) `removeMember` (`member-removal.ts`) deletes the `group_chat_claim` link of the traveller the removed account redeemed (its site invite
  or trip password), in the same transaction as the WhatsApp link it already deletes; (b) `reconcileSelfLinks`: whenever the relay (the
  trigger, the start link, a tap) or the dashboard's list route reads the site's roster and it answers non-empty, a `group_chat_claim` link
  whose traveller is no longer on it is deleted. An empty or unreadable roster deletes nothing. **Residual:** `removeMember` has no call to
  the site, so the site's own `telegram_id` stays until an operator clears it on the site (no organizer route clears an id; the agent key's
  `PATCH .../telegram` only replaces one); the link is gone, so it has no Release row. The same applies to the crash residual of
  `claimTraveller` (a site id with no link).
- **G3: AC-14's capability signal.** The roster GET exists since #811, so "the site answers it" proves nothing about the new routes. Built:
  the site's roster rows always carry `nameEn` (a string, or null), the gateway and `checkedRosterPerson` keep the key **only when the site
  sent it**, and the relay prompts only when **every** row has the key. An older site (no key) or an older gateway (strips it) does nothing,
  silently (one info line). `nameEn` is never copied into the People response.
- **G4: timing.** The group line's start link is an **invitation** valid 24 hours from the prompt; opening it asks the question afresh with a
  new 15 minutes (the question's own life). AC-2 wins over "3 prompts per 24 hours": at most **one prompt per person per 24 hours**, so the
  cap of 3 is never reached; `attempts` counts typed misses only (AC-11). A prompt open past its 24 hours is closed (`expired`) before a new
  one is made, so the one-open-prompt index cannot block it.
- **G5: smaller forks.**
  - *Who is already known on the site:* the roster's `telegramLinked` (a traveller who has an id) takes that traveller off the list, and,
    when it answers, `photo-settings.participants` names which traveller holds the sender's id. It is empty when both photo switches are
    off, so it can only ever NAME a traveller, never rule one out. (Superseded for the skip by G10: the first build skipped a sender the list
    named, which left a person with a site id and no link unasked for ever.)
  - *Whether the bot can message a person privately:* nothing records it, so it tries and falls back to the group line on a refusal.
  - *Who gets the organizer notice:* the private chat of each owner or organizer with a Telegram link, and of each live secondary organizer,
    through the outbox (`telegram_identity_claim_notice`, worded in the dispatcher).
  - *Re-credit and place privacy:* as for a WhatsApp sender an organizer identifies, a member who keeps photo places private owns no place
    from the moment a photo moves to them (`lat`, `lng`, `place`, `place_source` cleared).
  - *Where the hooks sit:* `TelegramIdentityLink.handle` is asked by the poller **before** `dispatchUpdate`, not inside `dispatch.ts` (dispatch
    is documented as free of Telegram I/O, a typed name has no dispatch branch, and the trigger must see every message of a bound group, not
    only the ones the gate reaches). It consumes only its own `idl:` taps, `/start ident_<token>` and typed names; a group message only starts
    the trigger on its own promise.
  - *Typed names:* matched only in a private chat with no trip route (a DM already bound to a companion is never intercepted), from the
    chat's own person, with an open question.
  - *Relay client:* `getChatMemberState` (`in` / `out` / `unknown`), every bound group asked; only `in` lets a claim through, only `out` (every
    group says so) ends it as "none of these", and anything else is the retry line.
  - *Guest photos:* `SavedPhotoIds` also remembers, in memory and for the media's hour, the guest photos of each Telegram sender, per trip.
  - *Migration:* `compatible`, with the provisioner's `link_organizer_person` caveat in its header; the duplicate pre-flight is a `DO` block that
    raises a WARNING and skips the index (it does not choose a row), and `claimTraveller` checks the rule itself under a per-trip lock.
  - *Not "taken" unless it was:* only a site answer of `already_linked` / `telegram_id_taken` shows the list again. A trip site that has not
    got the switch yet (it reads its `features` block at boot, so between the relay's switch-on and that trip's rollout every tap meets
    `409 feature_off`) gets "This isn't available right now" and the question stays open; any other refusal gets "That choice isn't
    available".
    **The true rollout order for a trip:** (1) the trip-site release, so the three routes and `nameEn` exist; (2) the switch row on for the
    trip (`telegram_identity_link`, one trip, never `--all`): from this moment the relay and the portal read it; (3) **immediately**
    `trip-rollout --steps switches` for that trip, which writes the `features` block into the site's config and restarts the site so it
    reads it. **Between (2) and (3) the window is open:** a person already asked who taps a name meets the site's `409 feature_off` and is
    told "This isn't available right now" (the question stays open, nothing is written, nothing is reported as taken). Keep that window to
    minutes, and do (3) in the same sitting as (2). The reverse order (the relay before the site release) does nothing: no roster row has
    `nameEn`, so no one is asked.
  - *The poll loop is never held:* a tap, a start link and a typed name are recognised on cheap database reads and consumed at once; what
    they then ask of Telegram and the trip site runs on its own promise, as the group trigger does.
  - *A lapsed question:* a question not answered in its 15 minutes cannot be asked again for 24 hours (AC-2 wins); a start link from a group
    invitation can be opened again inside those 24 hours, a privately asked one cannot. The fixed line says so honestly ("in a while").
  - *The site routes* answer `409 feature_off` (PUT and credit) while the trip's `telegram_identity_link` is not exactly `true`; DELETE never does.
- **G7: D9, "a person link grants no sign-in" (regression-planner finding on #831).** The first build wrote a claim into the site's
  `users.telegram_id`, which `POST /api/auth/telegram-login` finds a user by, so a claimed id plus a valid signature plus group membership
  minted a 30-day token. Built: the claim lives in its own column, **`users.telegram_claim_id`** (kept in the trip config as
  `participants[].telegram_claim_id`, withheld by `shared/config-visibility.js`, so a restart does not undo it). `telegram-login` never
  reads it. It is read for exactly three things: a photo's attribution (after `telegram_id`), the roster's `telegramLinked`, and the
  relay's `photo-settings.participants`. It is stripped from every login and own-record response. A traveller who already has a login id
  (an organizer's binding, a hand-bound member) is "already linked" and cannot be claimed; an id held by anyone else, as a login id or a
  claim, is "taken". Release (`DELETE`) clears **only the claim**, so it can never undo an organizer's own binding. Tests: a claimed id with a
  valid signature and a live membership is refused (`telegram_account_not_linked`); the organizer's own id and a hand-bound id still log in.
- **G8: the way back, and what a private text costs (same finding).**
  - The portal's list and Release no longer require the switch: a trip whose switch was turned off after people linked themselves can still
    list and Release them (the way back). With the switch off a trip **with** self-made links answers (and does not ask the trip site); a
    trip with none, a stranger and a member get the one 404.
  - A private text is checked against open prompts with the switch resolved in the same read, on a partial index
    (`telegram_identity_prompts_open_user_idx`, `WHERE state = 'open'`) that is empty while the feature is off, so nothing else runs.
  - The lazy clean-up also purges `expired` and `declined` prompts older than 30 days once their quiet period is over; `used` rows (the
    organizer's list reads a person's name from them) and `blocked` rows (a Release) are kept.
- **G9: residuals found by the boundary review of #831, and what they mean for operations.**
  - *Promoted after claiming (fixed).* The site's `DELETE …/telegram` clears `telegram_claim_id` for **any** traveller, an organizer included,
    only if it still equals the id sent, and never writes `telegram_id`; `PUT` still refuses an organizer. Release reports "released" only
    when the site answers cleared or "not held" (or has no such route); a refusal, an outage or anything else is a 502 `SITE_UNREACHABLE`
    that changes nothing.
  - *Rolling the SITE back (known).* An older site release does not know `telegram_claim_id`: its login and `/api/auth/me` answers spread the
    whole `users` row, so while any claim exists they would show the claimant their own numeric Telegram id. No sign-in follows (the old site
    reads only `telegram_id` too). **Release every claim, or switch the feature off and Release them, before rolling a site back.**
  - *A trip re-provision (known, consistency only).* Regenerating `trip.config.json` drops `participants[].telegram_claim_id` while the
    control-plane link stays, so the two stores disagree: photos go back to "a guest" for that person until the claim is released and made
    again. Nothing is exposed.
  - *"Someone the trip knows" (by design).* A self-claim makes the claimant a participant for the relay's own checks in
    `relay/trip-moments.ts` (`person()`): saving group photos on request, a Save tap, whose words may be quoted. That lasts until Release.
    It is the point of the feature (D2, "their photos and messages are attributed to that named person"); the organizer is told of every
    claim and Release is the control (D6).
- **G10: boundary review of the merged branch: two fixed, two to know.**
  - *Fixed, the site's Release persists like the claim does.* `DELETE …/telegram` now puts the database row and the in-memory field back and
    answers 500 `persist_failed` if the config cannot be written, so a failed Release leaves the stores agreeing and nothing is stranded
    after a restart.
  - *Fixed, the agent key's PATCH and POST see a held claim as a held id.* `PATCH`/`POST /api/agent/participants` answer 409
    `telegram_id_taken` for an id that is another traveller's claim, so one id cannot be one traveller's claim and another's login id. A
    traveller confirming their own claimed id is no conflict.
  - *Rollout rule: no claim traffic during a switches rollout.* `trip-rollout.py --steps switches` reads the trip config before it stops the
    container, so a claim or a Release made in that window is lost or undone, and the site's boot sync then overwrites the database from the
    config. On a trip where the feature is already on, make no claim or Release during a switches rollout; the **first** switch-on is safe
    because the site refuses claims until it has read the switch. Do the switch row on and `--steps switches` back to back, and after any
    LATER switches rollout list the claims (the portal's list, the People panel) and compare them with the site's roster.
  - *A site 404 on Release means "never held".* The relay reads it that way and the link is deleted. On a site rolled back below this feature
    the claim column is exposed in its login answers (G9), so **release every claim before a site rollback, and never roll a site back under
    existing claims.**
- **G6: AC-16's "404 for a Telegram-scoped session".** Built as the portal already does for every `account` route: the scoped session is
  refused **403** `ACCOUNT_SIGN_IN_REQUIRED` before the handler (default deny, `portal-scope.ts`); every other refusal is the one 404.
- **G10: a site id with no control-plane link is asked, not skipped (owner's decision, 2026-12-07, fixing #831).** The first build returned
  quietly, with a 10-minute quiet period and no log, when `photo-settings.participants` held the sender's id. A traveller whose site id was
  set by the interview or the agent key and who has no `trip_person_links` row was therefore never asked, and the People tile said "Couldn't
  check" for her for ever. Now the question runs unless the control plane already holds a link for her on this trip (`resolveTripPerson`,
  `isTripOrganizer`: the early return, which now leaves one `relay.identity_link.skipped` line with a fixed `reason` and a running `count`,
  never an id). What changed around it, and what did not:
  - *Offered:* the traveller the site holds her id for is offered although the site has an id on it (`eligibleTravellers(..., siteHolder)`),
    and is the suggestion, ahead of any guess from her Telegram name. Still members only, still no one who has a link here, still the roster
    cap. A holder who is an organizer or secondary organizer is not offered and the sender is skipped (`reason: site_id_not_claimable`).
  - *The tap, same traveller:* `claimTraveller` reads who the site holds the id for. The site's PUT answers `already_linked` for an id that is
    a traveller's LOGIN id (G7), so when the holder is this very traveller that answer is read as "unchanged": the control-plane link is
    written, the site is not touched and is **never undone**, even if the link insert then fails. A site that cannot say who holds ids
    (empty with both photo switches off, or unreachable) falls back to the site's own rule, so such a traveller still cannot pick herself:
    named residual.
  - *The tap, a different traveller:* when the site holds the id for someone else the writer refuses without a site write
    (`site_holds_other`); the person gets the existing "That choice isn't available." line (a typed name gets it as a private message, since
    it has no tap to answer), the question stays open for the right name, and one `relay.identity_link.claim_refused` line is counted. No new
    string.
  - *Boundary review of #851 (2026-12-07), three fixes.* (F1) The tap step passes the holder it read into `claimTraveller` (`siteHolder`),
    so an id the site held for the chosen traveller before the call began is never cleared even if the writer's own read fails; and with no
    read at all (null) an unreachable write is not undone either: a possibly-landed id with no link is a person who is asked again, a wrong
    clear is a lost claim. (F2) The site's `taken` means both "already linked" and "taken by another traveller"; it is read as her own only when a
    fresh read still names the same traveller, and otherwise no link is written (`site_holds_other`, or `taken` when the read cannot be made).
    (F3) the typed-name refusal is answered, as above.
  - *Unchanged:* organizers never offered, one prompt per person per 24 hours, the claim bound to `callback.from.id` with the live
    `getChatMember` check, suggest-and-confirm, undo of a site write this call made, and no copy of a site id into the control plane
    without the person's tap.

## Open questions

Each with a recommendation; none blocks drafting.

- **Q1. A person who has never opened the bot cannot be messaged.** Is the single group line with a "Tell me who you are" button
  acceptable, or should the bot only ever prompt people who already have a private chat? Recommended: the single line (D1 asks the bot
  to reach everyone; the line names no one and appears at most once per 24 hours per person).
- **Q2. A name taken by the wrong person.** Add a self-service "That's my name and it's taken" button that pings the organizer,
  or leave it to the organizer seeing the link in the list? Recommended: leave it for v1; the notice already tells the organizer who
  took what, and a button is one more thing to abuse.
- **Q3. After Release, does the account stay blocked?** Recommended: yes for that trip (otherwise the next message re-prompts them),
  and the organizer links them by hand if it was a mistake. Alternative: a 24-hour block.
- **Q4. Earlier photos (guest, no trace of the sender).** Recommended: credit only what the relay still remembers (the media's
  hour), as written. Alternative: store a keyed opaque sender ref on guest photos so any earlier photo can be credited later, like
  WhatsApp's `sender_ref`: more durable, needs a key and a site column, and keeps an identifier of someone not yet identified.
- **Q5. Hand-set site ids with no control-plane row.** An organizer-bound id on the site is attributed already but leaves the People
  tile saying "Couldn't check" (the control plane has no row). Recommended: a separate, organizer-confirmed backfill list, not a silent copy
  (the agent key can set a site id, and the agent key is not an organizer). **Decided 2026-12-07 (owner): the person's own one-tap flow, not a
  copy: G10.** An organizer-bound id (a login id on an organizer) is still skipped, never offered.
- **Q6. The handle as a signal.** Keep it as the weakest rule (as drafted) or drop it? Recommended: keep it; it only reorders the
  buttons and the person still taps.
- **Q7. The WhatsApp side.** Build AC-29 on `claimTraveller` and this spec's list and suggestion in the same sprint, or leave it?
  Recommended: same list and rule, its own PR, after this one, so one implementation answers both.
- **Q8. The `x-member-sign-in.md` S1 rebuild.** Confirm D8: S1 reads and writes this link and adds only its session, instead of a
  `trip_participant_claims` table. Recommended: yes; the spec text and its AC-4/AC-5 need a spec PR first.
