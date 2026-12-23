# Live group chat in the trip site

Status: approved (2026-11-29, by Dror: "approved, go ahead"); D11 and S12 (Bot behavior) added 2026-12-06 on Dror's decision; AC-54 (a forwarded switch-off message is delivered, answered or unanswered like a turn) added 2026-12-10 · Issue: none yet · Track: companion · Size: L (twelve slices) · Tier: High
Security path: yes (`server/server.js` auth, the internal routes behind `server/control-plane-auth.js`, organizer-only rows, the relay's outbound scope) · Migration: yes · Live-trip behaviour: no, until the `web_chat` switch is turned on for a trip

## Problem

A trip's travellers reach the companion through Telegram or WhatsApp. The site's own
"Trip conversation" is not a conversation:

- `trip-web/src/CompanionPanel.tsx` and `server/companion-conversation.js` are a message
  board. The companion reads it from a recurring job every five minutes and gives one
  reply per question, with no follow-up turn. It does not go through the relay.
  `docs/sprint6-tracks.md:258-294` parked "a synchronous in-site conversation".
- A chat app can only show text and links. It cannot show the plan as the site draws it,
  jump to a place in the site, or offer the site's own actions.
- The site has no address for a day, a plan item or a booking. `App.tsx` focuses them in
  memory only (`openMapItinerary`, `openBooking`); the hash router stops at tab and module.

## Decisions (Dror, 2026-11-29)

- **D1 Look.** "A with the glass cards of B": a sheet over the page on a phone, a docked
  side panel on desktop; the landing page's landscape in the chat header; messages as soft
  glass cards on a quiet surface.
- **D2 Room.** The web chat is its own room, one per trip. It is not a mirror of the
  trip's Telegram or WhatsApp group.
- **D3 Addressing.** The composer has an "Ask {name}" toggle that starts **on**. Off
  means the message is for the family only.
- **D4 Organizer layer.** Pending plan changes with Approve, draft bookings from files with
  Approve, questions with no answer and the companion's status. No private notes from the
  companion: "he can see it on the Telegram if needed".
- **D5 The old board.** The chat replaces "Trip conversation".
- **D6 The button.** "Make sure it will not hide data behind it."
- **D7 Attachments.** "Same as in regular chat services, the same policy." Read here as: a
  file stays for as long as its message does, with no expiry of its own, and goes when the
  message or the trip is deleted. (The reading is the lead's; the words are Dror's.)
  Before a message holds it, an upload waits for its message for a day (2026-12-05, after a phone
  that was locked mid-send left seven uploaded photos with no message: the claim window went from
  30 minutes to 24 hours, the orphan sweep from 1 hour to 25), and each photo is its own message
  (AC-27d, AC-27e).
- **D8 Reminders in the room.** Yes, in a later version: "when this will become an iOS app
  and notification will be supported it makes a lot of sense". Not in this version.

- **D9 The phone's location** (Dror, 2026-11-29: "Add ability to get location from the mobile
  phone so when asked a location based question try to the current location to answer
  accurately"). The defaults below were proposed by the lead and approved by Dror on
  2026-11-29 ("location defaults approved"):
  - **Opt-in, per member, per device.** A switch in the chat, "Let the companion use my
    location", off until the member turns it on; the browser asks for permission then.
  - **Sent with the member's own addressed messages only**, taken when the message is sent
    (a fix at most 2 minutes old), rounded to about 100 m (3 decimals). Never sent in the
    background, never with a "family only" message.
  - **For the companion only.** No other member sees the coordinates: no member route serves
    them, and the companion is told not to write coordinates or a place name that pinpoints a
    person into the room ("a pharmacy 300 m from you" is fine).
  - **One person's location is never told to another.** "Where is Dad?" is answered with the
    plan, not with Dad's position.
  - **Kept 24 hours**, then removed from the message.

- **D10 Location history is kept** (Dror, 2026-11-30: "It is fine to keep location history so in the future when
  creating a memory album or video to share. This is aligned with the product roadmap strategy."). This narrows D9's
  "kept 24 hours" to the trip site's own `chat_locations` table, which still sweeps at 24 hours. A location that reached
  the companion's shared session, and the GPS data inside uploaded photos, are kept with the trip; photos are stored
  byte-for-byte as uploaded. What does not change: one member's coordinates are never posted into the room for the other
  members, and one member's location is never told to another (D9).

- **D11 Bot behavior** (Dror, 2026-12-06): the room's "Ask {name}" rule becomes a per-trip, three-way setting, because a room that
  answers whenever the switch is on and never reads anything else does not fit every family. The setting is one value for the whole room.
  An organizer changes it from the chat's Preferences (the gear in the panel header); every member sees the current value, read only.
  - **`default`** (what the room has always done, and what every trip has until an organizer chooses otherwise): the switch starts ON.
    On is a turn; off is overheard context and never anything else (AC-22).
  - **`judge`** (the group's level 3, as Telegram and WhatsApp have it): the switch starts OFF. A message sent with it off is not only
    context: it goes through the existing group judge (`relay/group-judge.ts`, with its fail-closed rules and the stay-silent sentinel), and
    a YES forwards it with the conversation mark. The switch on is an explicit turn as before.
  - **`quiet`** (level 1): the switch starts OFF. No judge, no "?" window, no conversation window. The companion answers a message sent
    with it off only when the assistant is named or @mentioned (the gate's own explicit-address rule), or when the switch is on.
  - **Unrecognised and missing** (CLAUDE.md: unknown resolves to the most restrictive): a value that is **missing** (a trip nobody has set, a
    site from before the setting) is `default`, so existing trips do not change; a value that is **present and not one of the three** is
    `quiet`, never `default` and never `judge`.
  - **Where it lives:** on the site, on the room's single state row (`chat_room_state.bot_behavior`, chat schema v5: the site's own
    SQLite, not a control-plane migration). The relay learns it from every page of the poll it already makes, so it needs no secret and no
    column of its own. The portal's per-trip group level (`telegram_chat_bindings.proactive_level`) was **not** used: it is written by
    `/proactive` and the dashboard for Telegram and WhatsApp groups only (the portal's `companionGroups` names "never ... a web room"),
    it has three levels and no way to say "default" apart from "judge", and the site has no write path to the control plane.
  - **Voice** is the next section of the same Preferences list. Until it exists the panel shows a disabled "Voice" row, "coming soon"; with
    the `web_chat_dictation` switch on, that place holds the dictation settings.
- **D12 The bot's name and grammatical gender in the chat's words** (Dror, 2026-12-09): the chat speaks of the bot by its name, and Hebrew is
  inflected by the gender the organizer gave it, so the copy reads as it would from a person who knows who the bot is.
  - **The name** is the one the page already shows as the bot's author name: the trip's `agent.name` (Hebrew) or `agent.name_en` (English),
    then the status name. The switch is "Ask {name}" / "שאל את {name}" (the imperative, as Dror wrote it), and every other sentence that
    spoke of "the companion" / "העוזר" uses the name where it can carry one. With **no** name the old generic words stay: "Ask the
    companion", "שאל את הבוט", "הבוט" in Hebrew (never "העוזר": in the chat the bot is "הבוט"). The copy is derived in render from the
    config, so a name that changes in the config changes every label on the next render; nothing holds a copy of it.
  - **The gender** is `agent.gender` of the public config, which the site already serves (`shared/agent-schema.js` `projectAgent`: always
    present, `male` | `female` | `neutral`). Hebrew verbs and adjectives about the bot take the feminine form for `female` only. `neutral`,
    an unknown value, a value of another type and a missing one all take the masculine ("use masculine if defined, if not use male": Hebrew
    has no neuter). A bot with no name is "הבוט", a masculine noun, so it is masculine whatever the gender says. An unknown value never
    breaks the config's parsing.
  - **Where the page's own voice is the subject** it is not inflected by the bot's gender: "בודקים את {name}…" (the app is checking), "ממתין
    ל{name}…" (the message is waiting), and "שאל" (addressed to the member). The switch, not the bot, is "כבוי"/"פעיל" in the hints.
  - **Judge**: "{Name} also sees messages sent with the switch off, and joins in when one is meant for them" (not "reads").
  - **Hebrew wording fixed with it:** the section is "התנהגות הבוט" (it was "התנהגות העוזר") and a member's note reads "רק מארגנים יכולים
    לשנות זאת." Hebrew here, the gender forms included, is flagged for a native review.
  - **The old async pages speak the same way** (Dror, 2026-12-10: "make same as others"): the Companion page (`CompanionPanel`), the organizer
    page's "Companion and Telegram" section (`CompanionOrganizerTools`) and the scheduled-updates gear (`CompanionTasks`) take the same `bot`
    that `App.tsx` builds for the chat (`botWho(...)`), and draw every sentence about the bot from it in render (`trip-web/src/companion-copy.ts`):
    the name where the sentence can carry one, otherwise "הבוט" / "the companion" (never "העוזר"), and the Hebrew verbs about the bot by gender
    (the inbox sentence: אינו בודק / אינה בודקת, יחזור / תחזור; the `/group` sentence: יחזיר / תחזיר). With no name the English words stay exactly
    as they were. A sentence where the page is the subject is an infinitive or impersonal form, not a plural imperative (Dror, 2026-12-07:
    one reader, singular, no slash forms): "ממתין ל…", "אפשר לבקש מ…", "יש לפתוח … ולשלוח". "חיבור עוזר AI" (the assistant-connect page's
    product term) and the chat's photo copy are not part of this.
- **D13 Members keep the Telegram group link** (Dror, "Go on B", month recorded by the lead as 2026-12; the code that does it landed 2026-11-30,
  commit `78e44c18`, which cites an owner decision of that date): with `web_chat` on, every signed-in member, not only an organizer, finds the
  trip's Telegram group in the app menu ("Also on Telegram" / "גם בטלגרם"), as the old Trip conversation page showed it. It is read from
  `GET /api/companion/group-link` (`authRequired`; answers `{ group_url }` and nothing else, a stored value that is not a `https://t.me` link
  reads `null`). The binding command, the private chat with the bot and the scheduled tasks stay with organizers (`/api/companion/connection`
  and `/tasks` refuse a member). The option list "B" was chosen from is not in this spec.
- **D14 The bot has a seat in the people row; a switch-off message carries no line** (Dror, 2026-12-12, after trying judge mode on a live
  trip: the line under the message "is not needed and need to be removed ... on the list of users displayed on the chat I would add the bot and
  color it differently"; "remove the lines on all three modes"). A message sent with "Ask {name}" off shows nothing under it in any Bot
  behavior (the three lines "Family only · ...", "Not asked of {name} · may still join in" are gone). What they said stays as the switch's
  tooltip (`offHint`) and in Preferences. The header's people row starts with the bot's seat: a circle in its own colour (`--go-chip-bg`) with
  the sparkle, a ring that breathes while the companion works on any message (the same rows and the same cap as the dots, `chat-working.ts`;
  still for `prefers-reduced-motion`). Each Bot behavior has its own look (Dror, 2026-12-15: the seat was "not changing on different
  options"): `default` solid teal, `judge` white with a teal ring and a teal sparkle, `quiet` grey with the sparkle faded. On a narrow phone (400 px and less) the people go and the seat stays.
  The row is decoration (`aria-hidden`): the "writing" line and the typing bubble stay the accessible state. More on the drawn people is
  planned by the owner and is not in this decision. The page does not know whether the bot is available, so the seat does not show that.

## Behaviour

- A signed-in member sees one chat button on every page of the site. It shows the count of
  unread messages. A new message shows for a few seconds as a small card above the button.
- The button never covers content the member cannot move clear of it (D6): the page reserves
  room below its last content for the button, the button shrinks and fades while the page
  scrolls and returns when scrolling stops, and the new-message card goes away on scroll.
- Opening the button shows the room: every member's messages, the companion's answers, in
  order, live. On a phone it is a sheet over the page; on desktop a panel docked at the
  trailing side, and the site stays usable beside it.
- A member writes a message and may attach files. With "Ask {name}" on, the companion
  reads the message and its files and answers in the room. With it off, only the family
  sees it. The group rules that hold in a Telegram group also hold here: the assistant's
  name, a reply to it, and the conversation windows count as addressing. (That is the `default`
  Bot behavior, D11; the other two change what "off" means and where the switch starts, and an
  organizer chooses.)
- Voice dictation in the message line (a microphone, and in the Preferences panel the dictation language, silence time and log) is
  behind its own per-trip switch, `web_chat_dictation`, **off everywhere** by default (owner, 2026-12-05): the browser's speech
  recognition was unreliable on phones (Chrome opened a silent second session; the iPhone's installed app cannot do it), and the
  keyboard's own dictation is used instead. With the switch off the message line is attach, the box and send; no microphone,
  language tag, dictation setting, log or hint is drawn, no recognition object is built and no microphone permission can be asked.
  (The Preferences gear itself is always in the header since D11: it holds Bot behavior, and a disabled "Voice" row where the
  dictation settings are when the switch is on.) The location switch stays in the header. The switch is member-visible (the browser reads `features.web_chat_dictation` as it reads
  `features.web_chat`), only the literal `true` turns it on, and it changes no route, role or visibility.
- A message shows its state: sending, the companion is writing (an addressed message, or a switch-off one the relay forwarded, AC-54), no answer yet (with "Send
  again"), the companion is offline. A message sent with the switch off shows no state line (D14).
- The companion's answer may name a day, a plan item or a booking. The site shows it as its
  own card (the same rows as the Plan page) and a tap opens that place in the site. On a
  phone the chat folds to a small bar so the place is visible; a tap on the bar returns to
  the same message. On desktop the panel stays open.
- An answer may offer actions: navigate, ride, call, open the booking, open the
  confirmation, show the day.
- An organizer also sees organizer rows in the room (D4). A member's browser never
  receives them.
- The chat mirrors for Hebrew; each message keeps its own direction.
- The login page, the enrol page and `classic.html` have no chat button.

## Slices

Each is behind the `web_chat` switch and useful or inert alone.

| Slice | What | Risk class |
|---|---|---|
| S0 | Spike: one shared Hermes session for the room (AC-0) | none (findings recorded here) |
| S1 | The `web_chat` switch | no |
| S2 | Deep-link addresses for day, item, booking | no |
| S3 | The room for people only: tables, member routes, the dock, live updates | auth |
| S4 | Control-plane migration and the third platform in routing | migration |
| S5 | Internal chat routes through the runtime gateway | boundary |
| S6 | The relay's web loop and web transport | relay |
| S7 | Attachments | boundary |
| S8 | Blocks, cards and actions; token rewrite for other platforms | relay (rewrite part) |
| S9 | Organizer rows | auth |
| S10 | Retire the board | no |
| S11 | The phone's location for location questions (D9) | auth (who may read it) |
| S12 | Bot behavior: default, judge, quiet (D11) | auth (an organizer-only write) and relay (the gate's input) |

## Acceptance criteria

S0 (spike, before S6 is briefed)

- AC-0 On the staging stack and on the production Hermes build, a recorded test shows two
  different senders in the room reaching **one** Hermes session, names the lever used
  (a constant wire `thread_id` with `chat_type: "group"`; failing that, one constant wire
  `user_id` with the real name in `user_name`), shows how each sender's name reaches the
  model, and says what a second sender's message does to a turn that is still running. The
  findings are written into this spec's "Spike findings" before S6 starts. If neither lever
  works, S6 is not briefed and the spec returns to Dror.

S1

- AC-1 `web_chat` is in `shared/feature-switches.js` with `memberVisible: true`, mirrored in
  `control-plane/worker/control_plane_worker/feature_block.py`; resolved for a trip that
  has no setting, it is off.

S2

- AC-2 `#/plan/<date>`, `#/plan/item/<uid>`, `#/bookings/<id>`, `#/chat` and
  `#/chat/m/<id>` each open the named place; an item is scrolled into view and marked.
- AC-3 `#journey`, `#bookings`, `#companion` and `#enroll=<token>` behave as before.
- AC-4 A deep link opened while signed out opens its place after sign-in.
- AC-5 A malformed or unknown address opens the default tab and throws nothing.

S3

- AC-6 With the switch off, every `/api/chat/*` route answers 409 and the button is absent.
- AC-7 A member's message is stored with the author taken from the session, never from the
  body; a request authenticated by the agent key is refused on member routes.
- AC-8 A second open browser shows a new message within two seconds, without a reload.
- AC-9 The same `client_nonce` from the same author stores one message.
- AC-10 The site boots with the chat tables' triggers registered in `trip-events.js`; the
  tables exist before `createTripEvents` runs.
- AC-11 History pages backwards 50 at a time; unread count is per member and clears on read.
- AC-12 The button and its new-message card never cover content that cannot be scrolled
  clear of them, at 360, 390 and 1280 px widths, in both directions (D6).
- AC-13 In Hebrew the panel docks on the other side and bubbles, avatars and buttons mirror.

S4

- AC-14 The migration extends the platform CHECK on `telegram_chat_bindings` to `web` and
  constrains a web chat id to `web_<32 hex>@r`; it carries `-- rollback: compatible`; code
  from before the migration treats a web row as unbound.
- AC-15 A web room is never in the `trip_group` audience of `trip-audience.ts`.

S5

- AC-16 Every `/internal/t/<trip>/chat/*` route requires the exchange key and a matching
  trip id; a request without either is refused with no body.
- AC-17 The long-poll, send, edit, typing, ack and media routes each have their own timeout
  and size cap; the long-poll outlives the default upstream timeout.

S6

- AC-18 An addressed message reaches the gateway of the trip's profile through
  `companionGate` and `pushInbound`; the profile comes from the binding row.
- AC-19 The site row is acknowledged only after `pushInbound` returns true. With no gateway
  socket the row stays pending and the member sees "offline".
- AC-20 After a relay restart, pending rows are delivered once; nothing is lost or doubled.
- AC-21 A row pending for more than ten minutes expires and is never delivered.
- AC-22 In the `default` Bot behavior (D11, AC-44), which is every room that nobody has set:
  a message with "Ask {name}" off follows the same path as an unaddressed group
  message: not forwarded, held as overheard context. It never reaches the gate, so not even the
  assistant's name or the judge can admit it.
- AC-23 The companion's `send`, `edit` and `typing` for the room's chat id reach the site;
  for a chat id whose binding belongs to another profile they are refused by
  `outboundChatAllowed`; the silence sentinel and the leak filter apply as on Telegram.
- AC-24 With the switch off for a trip, the loop does not poll that trip and outbound to its
  room is refused.
- AC-24a Every forwarded event carries `chat_type: "group"` and `thread_id: "room"` (spike
  lever 1). At most one turn per room is in flight: the next addressed message is forwarded
  after the companion's `send` for the room or after 120 s, in the order they were written.

S7

- AC-25 A member can attach files up to 25 MB each; larger is refused with a reason.
- AC-26 The relay fetches a file's bytes only for a message that is forwarded.
- AC-27 After delivery the attachment shows "read by the companion".
- AC-27a An attachment is still served for as long as its message exists; no job removes it
  by age (D7).
- AC-27b An upload no message holds yet (an "unclaimed" upload) can be claimed by its uploader for
  24 hours (`ATTACHMENT_CLAIM_WINDOW_MS`) and is removed by the sweep after 25 hours
  (`ATTACHMENT_ORPHAN_AGE_MS`): the sweep never takes an upload that can still be claimed. Until a
  message holds it, the upload is its uploader's alone: not another member, not an organizer, not
  the agent key, not the relay. A message that holds it is answered again with the stored row on a
  retry (AC-9), whatever the file's age.
- AC-27c What one member can leave unclaimed is bounded: 20 uploads (`UPLOAD_UNCLAIMED_MAX`),
  counted whatever their age until the sweep takes them (an upload past 25 hours still counts
  while it is on the disk, so what one member holds on the disk is at most 20 files of up to
  25 MB at every moment); two uploads in flight per member and eight per site, and 20 uploads a minute,
  are unchanged. The uploader lets go of one with `DELETE /api/chat/attachments/:id` (204; the same
  404 for a file a message holds, another member's, a missing id or anything that is not an id),
  which frees its place at once.
- AC-27d **Each photo stands on its own.** A send of N files is N messages, not one that waits for
  all N. Each is posted as soon as ITS upload is done, in the order the member picked them and
  behind the message before it (one still going up holds the ones after it; one that failed does
  not). The words go with the first photo that is posted (if the first fails, with the first that
  is; a photo taken off passes them on; words with no photo behind them are an ordinary message).
  Every message of a send has the same addressed setting, and the phone's location (D9) is taken
  once per send, for the first message that is posted, and only for an addressed send. A photo
  that fails shows "try again / remove" on its own row and holds nobody back. A "too many
  messages" answer (30 a minute) is waited out for a photo message, not shown as a failure.
- AC-27e **Photos that wait to be sent survive a reload or a killed app, and only what is needed:**
  a photo not yet uploaded, or mid-upload, is kept on the device as its bytes (IndexedDB) until its
  upload succeeds, and the bytes are dropped in the same write that records the upload; a photo
  that is up and not yet posted is kept as its attachment id and what its message needs (the words
  if not yet posted, addressed, order, nonce, time written), never its bytes. A record goes when
  the server answers the POST, the photo is taken off, or the member signs out. When the chat
  opens again (page load, dock mount, `visibilitychange` to visible, `pageshow`) the uploaded ids
  are posted with their original nonces (a stored message is returned, never stored twice) and the
  stored bytes are uploaded again from the first byte (the server has no chunked upload); the rows
  reappear as "Resuming n photos…" / "ממשיך n תמונות…". Records are keyed by the site's address and
  the signed-in member: another member on the same browser neither sees nor posts them (their
  records are deleted when the chat opens). The menu's Sign out and a session that ends (any 401 from the
  trip's API, whether or not the chat is on the page) delete the trip's records and seal them, so
  nothing is written for the trip until the next sign-in; the Classic
  site's sign-out does not, so another member's records are cleared the next time the chat opens
  (a session that ends costs the photos still waiting: they are attached again). An id older than
  23.5 hours with no bytes left, an id the server no longer holds, and a record nobody came back
  for in 7 days are dropped with a visible note ("n photos could not be sent, please attach them
  again"). Where storage is missing, refused or full, the chat works as it did before: in memory,
  with no error shown, and one console line (`chat outbox: browser storage …`) saying that photos
  waiting to be sent will not survive a reload.
- AC-27f A page that comes back to the screen starts again what the system froze: an upload with no
  progress for 15 seconds is stopped and started again, a request that died with the network is
  tried again (a few times, then shown), a POST with no answer is asked again with the same nonce.

S8

- AC-28 A token of a known type with a well-formed id becomes a block stored with the
  message; any other token stays in the text as written.
- AC-29 No phone number or HTML from a message's text reaches an `href` or the DOM as
  markup; every action URL is built by the site from its own data. One exception (owner,
  2026-12-04: "when asked for a site or url it should be clickable and copiable"): an
  `http(s)` address written in the text is drawn as a link whose visible text IS the address
  (no label, no other scheme, no user name in it), opening in a new tab, with a copy button
  beside it (`trip-web/src/chat-text.tsx`). The reader always sees where it goes, as on
  Telegram and WhatsApp.
- AC-30 A block whose id the viewer cannot read renders nothing.
- AC-31 `ride` shows only for an item with a usable address; `call` only for a stored phone.
- AC-32 For Telegram and WhatsApp the relay rewrites each token to a deep link to the site.

S9

- AC-33 A member's `GET /api/chat/changes` and history responses contain no row whose
  audience is not `all`; shown as a live request and response.
- AC-34 A row whose audience value is unknown is served to organizers only.
- AC-35 Approve on a pending plan change or a draft booking calls the existing organizer
  route and the row updates for every organizer.

S10

- AC-36 With the switch on, `#companion` opens the chat; scheduled tasks, the group link and
  the binding command are reachable from the organizer menu. Every signed-in member, not only an organizer, also has the group link in the
  app menu ("Also on Telegram", D13); the binding command and the tasks stay organizer-only
  (`trip-web/src/group-link.test.tsx`, `chat-board-retired.test.tsx`).
- AC-37 The board's question and reply routes, its two MCP tools and its SOUL paragraphs are
  removed only after the switch is on for every trip.

S11 (after S6 and S8)

- AC-38 The location switch is off by default on every device; with it off, no message carries
  a location and the browser never asks for permission.
- AC-39 With it on, an addressed message carries `{lat, lng, accuracy_m, taken_at}` rounded to
  3 decimals, from a fix at most 2 minutes old by the position's own timestamp (the server
  accepts 2 min 30 s on arrival); a "family only" message carries none; nothing is read when
  the chat opens. A stale, slow or unavailable first look is retried once for a position taken
  now (`maximumAge: 0`, 12 s). A REFUSED permission (or a browser that cannot share a location)
  sends the message without a location and turns the switch off with a short reason. A failure
  that may pass (still stale after the retry, too slow, unavailable) sends that message without
  a location, keeps the switch ON and shows a short soft note that clears itself (2026-12-05:
  a phone's cached position, older than 2 minutes, had turned the switch off for good).
- AC-40 No member route, history page, change feed or SSE event carries a location; shown as a
  live request and response for a second member and for an organizer.
- AC-41 The relay adds the sender's location to the companion's turn as one context line, and
  only for that sender's own addressed message.
- AC-42 A location is removed from its message 24 hours after it was taken (the site's table; see D10 for what is kept).
- AC-43 The companion's prompt says: use the location for "near me" questions; never write
  coordinates into the room; never tell one member where another is.

S12 (D11: Bot behavior)

- AC-44 The setting is `default`, `judge` or `quiet`. A room nobody has set reads `default`; a stored value the code does not know reads
  `quiet`. The site (`resolveBotBehavior`), the relay (`relay/web/behavior.ts`) and the browser (`chat-api.ts`) apply the same rule, each
  pinned by its own test, and only the resolved value is ever served.
- AC-45 `GET /api/chat/settings` answers every signed-in member with `{bot_behavior}` and nothing else. `PUT /api/chat/settings` takes
  exactly `{bot_behavior}` with one of the three values and is an organizer's alone (a main or a secondary organizer): a member is 403
  `organizer_only`, the agent key 403 `agent_not_allowed`, no session 401, anything else in the body 400 `invalid_settings`; a refused
  write stores nothing and moves no revision. Shown as a live request and response.
- AC-46 The relay's poll page (`GET /internal/t/<trip>/chat/pending`) carries `bot_behavior` on every page, an empty one too, resolved;
  the relay applies it to the rows of the page it came with. The runtime gateway passes the page through unchanged, and there is no new
  secret and no new column on the control plane.
- AC-47 `judge`: a message with "Ask {name}" off, written after the room's loop began, is put to the group judge (`group-judge.ts`: the
  same model, confidence threshold, rate limit and fail-closed outcomes, and the trip's reply-capture opt-out). A YES is forwarded with the
  conversation mark; a NO or any fallback is held as overheard context and nothing else happens: that row stays `local` at the site,
  untouched. A YES row is moved `local -> delivered` once the gateway has taken it (AC-54), and the companion's reply to it frees the room's
  one turn slot (AC-24a). With no judge model bound
  the relay says so once (`relay.web_chat_judge_unavailable`) and nothing is judged: the name, the "?" window and the conversation window
  still apply, as in a group at level 3 whose judge is off. A trip that opted out of reply capture is never judged, as in a group.
- AC-48 `quiet`: a message with the switch off reaches the companion only when `isAddressedToAssistant` says it names or @mentions the
  assistant; the judge and both windows are never reached. Every other such message is overheard context.
- AC-49 A message with the switch off written before the room's loop began is context only in every mode (a restart re-reads the room, and
  a row still `local` is the only kind the relay ever judges, and a row an earlier process forwarded is `delivered` or later, which is what
  keeps it from being forwarded again); one that has waited two minutes in the queue is held as context and
  not judged. A message that is not forwarded is logged by its reason code only, never by its text or its author.
- AC-50 The composer starts with "Ask {name}" ON in `default` and OFF in `judge` and `quiet`; a member's own choice stays until the room's
  setting changes, which an open dock sees with the room's revision. The family-only line and the switch's hint say what off means in the
  current mode. A site that does not answer the route reads as `default`.
- AC-51 The chat panel header has a Preferences gear (always, dictation or not). Its panel is a list of sections: "Bot behavior" (three
  options for an organizer, the current one as text for a member) and "Voice" (the dictation settings when `web_chat_dictation` is on,
  otherwise a disabled "Voice · coming soon" row). English and Hebrew; logical CSS properties only.
- AC-52 (D12) The switch reads "Ask {name}" / "שאל את {name}" with the bot's configured name, and "Ask the companion" / "שאל את הבוט" with none;
  a name or gender that changes in the config changes the labels with no reload of the dock. Hebrew about the bot is feminine for
  `agent.gender` `female` only: `male`, `neutral`, an unknown value, a non-string and a missing one are masculine, and a config with such a
  value still loads. The Bot behavior section is "התנהגות הבוט", the judge line says the bot "sees" (רואה) messages, and a member's note
  reads "רק מארגנים יכולים לשנות זאת." (`trip-web/src/chat-bot-copy.test.tsx`.)
- AC-53 (D12, 2026-12-10) The Companion page, the organizer page's Telegram section and the scheduled-updates gear name the bot like the chat:
  "Send to {name}" / "שליחה ל{name}", "{name} and Telegram" / "{name} וטלגרם", "Private chat with {name}", "{name} settings" / "הגדרות {name}";
  with no name, "Send to companion", "Companion and Telegram", "Private companion chat", "Companion settings" in English and "הבוט" in
  Hebrew, never "העוזר". The inbox and `/group` sentences are feminine for a named `female` bot only. The name is the app's own bot (config name,
  then the status name), passed down as a prop, so a name that changes changes every label on the next render, notices included
  (`trip-web/src/companion-pages-bot-copy.test.tsx`).
- AC-54 (D11, 2026-12-10) A message with "Ask {name}" off that the relay FORWARDS to the companion (a `judge` YES, or a `quiet` message that
  names or @mentions it) is a turn in every respect but how it started: once the gateway has taken it, the relay moves the row
  `local -> delivered` through `POST /internal/t/<trip>/chat/state` (never `/ack`), and it then ends `answered` (the companion's reply names
  it, or the relay settles it after the reply) or `unanswered` (a silence, the sentinel or the 120 s hold), exactly as an explicit turn does.
  So (a) the room shows "{name} is writing…" on it, for the asker and, as the dots, for everyone else; (b) the organizer strip lists it as
  unanswered when it ends so (`addressed = 0 AND relay_state = 'unanswered'`; a `local` or `delivered` or `answered` one is never listed);
  (c) the companion's reply is linked to the row. A message the judge says NO to, one held as context, one that was too old, and one the
  gateway refused stay `local`, untouched: the relay asks the site for nothing. The site's change is the narrowest there is: the state route
  accepts `local -> delivered` for a member row of audience `all` that is NOT addressed (`addressed = 0`), and for nothing else; every other move
  is as before (the same-state no-op, 409 for any other move, 404 for an organizers-only row or a companion row); the route is the exchange
  key's alone (a member session is 401, the agent key 401). A restart never forwards a row again: the relay judges only a row that is still
  `local` and was written after its loop began; one an earlier process delivered is let go as `unanswered` after the hold, as an explicit one is.
  A site from before this change answers 409 to the promotion: the row stays `local` as it did, the relay asks for no later move on it, and
  says so once per trip (`relay.web_chat_local_not_promoted`). Unknown or odd values stay fail-safe: an unknown state is no status line. The
  trip-web line for a switch-off row that is `delivered` is the turn's "writing" line; for `unanswered` and `answered` it shows no line (D14; until 2026-12-12 the off line), and
  no "Send again" (the member never asked). Shown as a live request and response, through the runtime gateway too.

## Contracts

**Transport.** The site never calls out (`plan-change-poller.ts`: "The site never calls out
and holds no key for this"). The relay pulls, as it does from the WhatsApp bridge.

```
browser  POST /api/chat/messages            -> chat_messages row, relay_state 'pending'
relay    GET  /internal/t/<trip>/chat/pending?after=<seq>&wait=25   (through runtime-gateway)
relay    companionGate(turn) -> connector.pushInbound(event)
relay    POST /internal/t/<trip>/chat/ack {seq}                      (only after delivery)
gateway  outbound send|edit|typing -> performAction web branch
relay    POST|PATCH /internal/t/<trip>/chat/messages[/<id>], POST …/chat/typing
site     trip-events revision 'chat' -> GET /api/events -> GET /api/chat/changes?after=<change_seq>
```

**Site tables** (`server/trip-chat.js`, `createSchema(db)` called before `createTripEvents`):
`chat_messages` (`seq`, `author_kind` member|companion|system, `author`, `text`, `blocks`
JSON, `addressed`, `audience` all|organizers, `client_nonce`, `relay_state`
pending|delivered|answered|unanswered|expired|local, `change_seq`, `created_at`),
`chat_attachments`, `chat_read_state`, `chat_room_state`. `chat_messages` and
`chat_room_state` map to the resource `chat` in `trip-events.js`; `chat_read_state` does not.

**Member routes** (`authRequired`, agent refused): `GET /api/chat/changes`,
`GET /api/chat/messages?before&limit`, `POST /api/chat/messages` (`{text, addressed?, client_nonce?, attachments?, location?, reply_to_seq?}`; `reply_to_seq` is the
S0 reply of `docs/specs/sprint-10/x-web-chat-private-conversations.md`, behind the `web_chat_reply` switch, and a row of a reply
carries `reply_to`),
`POST /api/chat/attachments`, `GET /api/chat/attachments/:id`, `DELETE /api/chat/attachments/:id`
(an unclaimed upload, by its uploader only), `POST /api/chat/read`, `GET /api/chat/settings` and
`PUT /api/chat/settings` (`{bot_behavior}`; the write is an organizer's, D11).

**Relay poll page.** `{messages, cursor, has_more, bot_behavior}`; `bot_behavior` is the resolved room setting on every page (D11).

**Relay state route.** `POST /internal/t/<trip>/chat/state {seq, relay_state}` makes only these moves: `delivered -> answered|unanswered`,
`unanswered -> answered`, `pending -> expired`, and (AC-54) `local -> delivered` for an unaddressed member row of audience `all`; the same
state again is a 200 no-op, any other move is 409 `transition_not_allowed`. `pending -> delivered` is `/ack`'s alone. The runtime gateway
passes `relay_state` through (it allow-lists the body's fields, not their values).

**Wire event.** `platform` carries the primary platform stamp, as WhatsApp's does
(`relay/whatsapp/poller.ts`, spec 625 AC-0); `chat_id` is the room's own binding;
`chat_type` is `group`, never `dm` (the SOUL grants organizer-only actions in a private
chat); the sender's role is not put on the wire.

**Blocks** (`shared/chat-blocks.js`, a closed registry): `[[day:<date>]]`,
`[[item:<uid>]]`, `[[booking:<id>]]`,
`[[action:<navigate|ride|call|open_booking|open_confirmation|show_day> <item|booking|day>:<id>]]`.
Ids only. The companion learns the tokens from a per-turn web mark beside `whatsappMark`
and a SOUL section. A tool call was rejected: it carries no chat correlation and would
bypass the outbound checks.

**Deep links** (`trip-web/src/deep-link.ts`): `parseDeepLink(hash)`, `hrefFor(link)`.

**Migration.** `control-plane/db/migrations/<timestamp>_chat_binding_web.sql`,
`-- rollback: compatible — widens a CHECK; old code reads a web row as unbound`.

**Files expected to change.** New: `server/trip-chat.js`, `shared/chat-blocks.js`,
`trip-web/src/ChatDock.tsx`, `trip-web/src/chat-blocks.tsx`, `trip-web/src/chat-actions.ts`,
`trip-web/src/deep-link.ts`, `control-plane/api/src/relay/web/poller.ts`, the migration.
Changed: `server/server.js`, `server/trip-events.js`, `trip-web/src/App.tsx`,
`live-updates.ts`, `styles.css`, `nav-links.ts`, `shared/feature-switches.js`,
`feature_block.py`, `control-plane/runtime-gateway/server.js`, `relay/connector.ts`,
`relay/companion-gate.ts`, `relay/outbound-scope.ts`, `relay/server.ts`, `identity.ts`,
`chat-router.ts`, `trip-audience.ts`, `provisioning/trip-site-nginx.conf`, the companion's
`SOUL.md.tpl`, `mcp/mcp.js`, `CompanionPanel.tsx`, `FRAMEWORK.md`, and `site/modern/`
(rebuilt by each trip-web slice).

## Non-goals

- Mirroring a Telegram or WhatsApp group into the room, or the room into them (D2).
- Private notes from the companion to organizers, and a private chat between one member
  and the companion (D4).
- Scheduled messages, plan-change lines and other outbox messages in the room.
- HTML or URLs authored by the companion. WebSockets. A chat on `classic.html`.

## Security and boundary notes

- **Auth scoping.** Member routes use `authRequired` and refuse the agent; relay routes use
  `controlPlaneAuth.internal` only. Organizer rows are filtered in SQL per viewer with the
  logic `organizerSession` uses, not with `authRequired` alone.
- **Fail safe.** An unknown `audience` reads as organizers-only; an unknown block type
  stays text; an unknown platform resolves as unbound; an unknown switch is off; an unknown Bot
  behavior is `quiet` (a missing one is `default`, so no trip changes without an organizer's say).
- **Bot behavior (D11).** The write route checks the organizer BEFORE it reads the body, so a member learns nothing of what would be
  accepted. The setting carries no member data and no text; the relay's input stays what the site served, resolved.
- **No raw config.** The chat serves nothing from `trip.config.json`; cards render from the
  routes that already serve the viewer.
- **Trust.** The room's trip and profile come from the binding row and the route's trip id,
  never from a message. The live SSE stream carries revision numbers only.
- **Shared session.** Every member's messages are in one model context, so nothing private
  is ever written into the room by the companion (D4).
- S3, S5, S7 and S9 get a boundary review with live request and response evidence.

## Test plan

Tests are written first from the criteria above. Suites: `tests/` (site routes, events,
blocks), `trip-web` unit tests (deep links, dock, blocks, actions), `control-plane/api`
(relay web loop, connector, scope, migrations list) against an own `cptest_<name>`
database, `control-plane/runtime-gateway` tests, `tests/test_feature_block.py`.
Manual: the room on a staging trip with two browsers and one phone, in English and Hebrew.

## Rollout and regression

No trip feels this until `web_chat` is on for it. S4, S6 and the rewrite in S8 change relay
behaviour or the schema; S3, S5, S7 and S9 are auth or boundary paths: each of those needs a
regression plan before it merges. S1, S2 and S10: "assessment: not needed (site-only or
registry-only, behind a switch that is off)". Order: a staging trip, then one trip, then the
rest. Retiring the board's five-minute job is a per-trip rollout step, because each
companion registered it in its own profile.

## Spike findings

Done 2026-11-29 by the lead session. AC-0: **passed, lever 1.**

Method: Hermes's own wire decoder (`gateway/relay/ws_transport.py` `_event_from_wire`) and
session-key builder (`gateway/session.py` `build_session_key`) were run on two wire events
from different senders in one room, under the default `GatewayConfig`
(`group_sessions_per_user=True`, `thread_sessions_per_user=False`; the companion template
sets neither). Local checkout `4097709b`. The production build was read in its `hermes`
container: the same three code paths are present at the same lines (`session.py:710`,
`ws_transport.py:194`, `session.py:425`, `run.py:3386`).

| Wire source | Maya's key | Dana's key | One session |
|---|---|---|---|
| no lever | `agent:tripx:telegram:group:web_…@r:u-maya` | `…:u-dana` | no |
| `thread_id: "room"` | `agent:tripx:telegram:group:web_…@r:room` | same | **yes** |
| constant `user_id` | `…@r:web-room` | same | yes |
| the trip's Telegram group, for comparison | `agent:tripx:telegram:group:-1001:42` | — | unchanged |

- **Lever chosen: a constant wire `thread_id` with `chat_type: "group"`.** It makes the
  session a shared multi-user session (`is_shared_multi_user_session`), so Hermes tells the
  model "Multi-user thread — messages are prefixed with [sender name]" and prefixes every
  message with its sender (`session.py:422-428`). Lever 2 (constant `user_id`) also gives one
  key but is **not** marked shared: the prompt would name one user as "the User". Rejected.
- **The sender's name** reaches the model through `user_name` and that prefix; `user_id`
  stays each member's own.
- **Outbound is unaffected.** The relay's `parseOutboundAction` (`relay/protocol.ts`) ignores
  `metadata.thread_id`, and the descriptor keeps `supports_threads: false`.
- **A second sender during a running turn interrupts it.** The gateway's default
  `busy_input_mode` is `interrupt` (`run.py:3386`) and the session is now shared. So S6 adds
  a rule: **one turn in flight per room**. The relay forwards the next addressed message only
  after the companion's `send` for the room, or after 120 s. Changing `busy_input_mode` on the
  profile was rejected: it would change the trip's Telegram groups too.
- **The Telegram group's session does not change**, because its chat id differs.

## Open questions

**D12/D13, for Dror:** (1) The decision list for the old pages' wording (D12, last bullet) is the lead's reading of "make same as others": if the
second decision meant to be recorded was a different one, say which. (2) "Go on B" is recorded without its option list (D13), and its date is
the lead's ("2026-12"); the code carrying it cites 2026-11-30. (3) The "Private chat with {name}" link opens the shared organizer bot (the
site hard-codes its username), which may not be the trip bot the name belongs to; the label follows the brief, the target is unchanged.
(4) The new Hebrew forms of the old pages (שליחה ל{name}, ממתין ל{name}, {name} אינה בודקת, אפשר לבקש מ{name}, יש לפתוח … ולשלוח,
{name} וטלגרם, הגדרות {name}, שיחה פרטית עם {name}) are drafted, not reviewed by a native speaker.

**D11 (Bot behavior), for Dror:** (1) the Hebrew copy (the gear "העדפות", "התנהגות הבוט", the three option names and lines, "קול / בקרוב", the
two family-only lines, and the name and gender forms of D12: "שאל את {name}", מצטרף/מצטרפת, מחובר/מחוברת, לא ענה/לא ענתה, "כשקוראים לו/לה")
is drafted, not reviewed by a native speaker; (2) RESOLVED 2026-12-10 (AC-54): a message the judge forwards is now moved to `delivered` and ends `answered`/`unanswered`, so the room shows
"the companion is writing" on it and the organizer strip counts it. Left for Dror: a judged message the companion deliberately answers with
the stay-silent sentinel ends `unanswered` and so also lands on the organizer strip, as a silent explicit turn already does; judge mode will
produce more of these than an explicit turn does; (3) the judge's YES turn carries the conversation mark but
not the web room's own wording (`addressedMark(…, "web")` goes only on explicit turns), so the companion may answer it in Markdown;
(4) the setting is one value per room, not per member.

Otherwise none. Attachment retention is D7. Reminders in the room are D8: a later version, with
notifications; spec 625 left companion-initiated sends to relayed chats unsettled, and that
is settled then, not here.
