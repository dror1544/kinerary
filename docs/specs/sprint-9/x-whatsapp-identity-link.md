# A WhatsApp group member is recognised as a traveller, and shows as in the chat with when they were last seen

Status: approved (Dror, 2026-12-06; Q1-Q9 take the recommendations, with the tone and name-suggestion direction below) · Issue: none yet (`x-`) · Track: T5 (identity) · Size: L · Tier: High
Security path: yes (identity linking: it writes who a WhatsApp sender IS on a trip, in the control plane and on the trip site; a new
record of who spoke in a group) · Migration: yes · Live-trip behaviour: yes, behind two per-trip switches, both off by default

Builds on `x-telegram-identity-link.md` (approved: the one traveller claim, never link silently, Release, organizer notice),
`625-whatsapp-via-relay.md` (AC-29 and AC-30, the group claim: specified, **not built**), `x-whatsapp-photo-senders.md` (built: the
site's record of who sent a group photo, assigned by an organizer) and `x-dashboard-people-and-status.md` (the People tile whose
WhatsApp column this makes real).

## Direction from Dror (2026-12-06, on approval)

- **The prompt is friendly, a welcome, not a form.** Wording in the spirit of "we'd be happy to get to know you": warm, short, no
  bureaucratic phrasing. Every string, in Hebrew and English, goes to Dror for a copy review before it ships. The Telegram
  prompt (x-telegram-identity-link.md) gets the same warmth in its copy review.
- **Use the WhatsApp name on the message to suggest the match.** When the sender's push name matches a roster name (exact, then
  first name), the bot or the organizer's list shows it as the suggestion ("Are you <name>?"). It is a suggestion the person
  confirms or changes, never a silent link: the security rule of both identity specs stands.
- Q1-Q9 follow the recommendations written below.


## Problem

A family trip's WhatsApp group is full of people the system cannot name. On the first live trip that uses one, the family writes and
sends photos there and the dashboard's People tile reads **"WhatsApp: Unknown"** for every one of them. The cause is plain:

- **The tile only knows a link.** `people.ts` says "connected" only for a traveller with a `trip_person_links` row
  (`platform = 'whatsapp'`) whose **private** chat binding is open (the join is `b.chat_id = l.telegram_user_id || '@p'`). A person
  who only ever writes in the group has neither, and "WhatsApp cannot be asked from here" (the file's own header) leaves "Unknown".
  The live trip has exactly one WhatsApp link, made with a dashboard code (`verified_via = 'dashboard_code'`).
- **Nothing links a group sender to a traveller.** AC-29/30 of the WhatsApp spec ("which traveller are you", `group_membership`) were
  specified and never built: migration `20261122090000` allows the value and `listWhatsAppConnections` reads it, but nothing writes
  it; the poller's `unboundPrivateMessage` hook has no implementation behind it.
- **Nothing durable says who spoke.** See the next section: apart from photo senders on the site, a group message leaves no trace
  that survives the relay's memory.

Dror wants those people to **show as in the chat, ideally with last seen**, based on what they already sent, and without an
organizer typing anything per person.

## What exists today (findings of 2026-12-06, origin/main 81fe3edd; read before building)

1. **What the relay sees per group message.** The bridge is a linked device, so it receives **every** message of the group, not only
   the ones addressed to the companion. Per message it reports `senderId` (the person's linked-identity id `<digits>@lid`, the
   canonical form, resolved from the library's alternates; `null` when it cannot resolve one, "never guessed", `ids.js`),
   `senderName` (the WhatsApp **display name**, `msg.pushName`, cleaned: a name that is only digits or an id is dropped, 100 chars,
   `events.js cleanName`), `timestamp`, `messageId`, the text or media kind, mentions and the quoted message
   (`quotedMessageId`, `quotedParticipant`). It also reports `senderPhoneLast4` when a phone id is known, and the **full
   number only on a group image** (`senderPhone`, the photo-senders decision of 2026-12-02). Only `type === "notify"` messages are
   delivered: **no history before the number joined or the bridge connected is ever seen.**
   The relay hashes the id: `whatsappOpaqueId(senderKey, id)` = `wa_` + 32 hex of an HMAC, **the same id** that keys
   `trip_person_links.telegram_user_id` for a WhatsApp row and that the photo saver sends as `senderRef` (`trip-moments.ts`
   `senderOf`: `senderRef: job.sender`). That one identifier is the join key between every store below.
2. **Where the relay handles a group message** (`relay/whatsapp/poller.ts`, `message()`): own messages dropped; alias and bound route
   resolved; mentions rewritten; slash-commands dropped; codes handled; unbound dropped; **the `whatsapp` switch checked (step 7)**;
   media remembered in memory; then the gate decides to answer or stay silent. An unaddressed message is kept as text context in
   memory (`group-context.ts`) and cleared when used. **Nothing in this path writes a durable fact about the sender.**
3. **What is durable about a sender today.**
   - **Site, photo senders only** (`whatsapp_senders`, `server/server.js`): `sender_ref`, `name` (push name), `phone`, `first_seen`,
     `last_seen`, `username` (the member an organizer assigned), `ignored`. A row exists only for a sender who sent a **photo**
     that the site saved, and `name`/`phone` are **erased when an organizer assigns or ignores** it. `last_seen` is refreshed by
     photos only, and (the route's rule) not when a control-plane link credits the sender, because then the relay sends
     `senderUsername` and no `senderRef`. `photos.sender_ref` keeps the id on each photo, so the **last photo date per sender survives
     assignment** (`MAX(uploaded_at)`).
   - **An organizer confirms there already.** `GET /api/photo-senders` suggests a member when the display name equals exactly one
     member's `name` or `name_en` (NFKC, trimmed, case folded, "only when exactly one matches", and not a member who already has a
     number); `POST .../:ref/assign` re-credits every earlier photo of that sender and later ones follow; the route is
     `organizerSessionOnly` (never the agent key). One member holds at most one number.
   - **Control plane: nothing.** No table holds a group sender. The WhatsApp message ledger and the group context are in memory;
     analytics' `senderKey` is "IN MEMORY ONLY, never a field of any event" (`analytics/relay-facts.ts`); the usage ledger and the
     companion cursors (`20261205150000`) hold no sender. **A person who has only ever written text has left no durable trace
     anywhere, and nothing already stored can be mined to recover one.** (The companion's own session store is the companion's,
     and reading what travellers wrote is not a probe: the alpha-tester data policy applies. This spec reads none of it.)
   - So the **only** existing evidence of who is in the group is the site's photo senders. That is what the one-pass confirm list
     can be pre-filled from for past activity; everyone else is seen from the moment recording starts.
4. **Two stores of "this number is this traveller", again.** The control plane's `trip_person_links` (companion addressing, the
   People tile) and the site's `whatsapp_senders.username` (photo credit) are written by different people today: an organizer's site
   assignment never reaches the control plane. **A claim that writes only one is half a link**, exactly as in the Telegram spec.
5. **The link is keyed by the sender, not by a chat.** A WhatsApp link needs no private chat, but everything that lists or removes
   WhatsApp links today goes through a **binding**: `listWhatsAppConnections` (owner only), Remove (closes a binding, then deletes
   the link) and `people.ts`'s join. A link with no binding is invisible to all three, and `listWhatsAppConnections` labels any
   `verified_via` it does not know as `dashboard_code`. This feature therefore needs **its own list, its own Release and its own
   People state**. It cannot reuse the connections page.
6. **Why not a Telegram-style button.** The bridge's surface is `GET /health`, `/messages`, `/media`, `POST /send` (text, reply-to,
   mentions), `/edit`, `/typing`, `GET /chat/:id` and `/chat/:id/participant/:id` (membership of **one known id**; there is no
   member list). No button, poll or list message is offered, and the relay's closed list of what it says by itself (625, "What the
   relay says by itself") has no unsolicited line. A cold private message to someone who never wrote to the number is also not
   available by design (the relay sends only to an open binding's address) and is the pattern that gets an unofficial number
   banned. **"One tap" on WhatsApp is one reply with a number**, from the sender's own account: the sender's id on the reply is the
   proof.
7. **Not built, so nothing is reused yet.** `claimTraveller`, `group_chat_claim`, the Telegram prompt table and the roster's `nameEn`
   exist only in the Telegram spec, and AC-29/30 and `x-member-sign-in.md` S1 are unbuilt. `participant_left` is received and only
   logged (`left()`). `GET /internal/t/:trip/participants` and `fetchTripRoster` are built (#811) with the closed field list
   `{ username, name, role, family, telegramLinked, lastLoginAt }`. Decision D7 settles the sequencing.

## Decisions

Taken from Dror's brief and from the Telegram spec (2026-12-06). Marked **(proposed)** where this draft chose, for approval.

- **D1: never link silently.** A link exists only after the sender's **own reply** from their own account, or an **organizer's**
  confirmation. A name match, a photo or a message never writes one (the Telegram spec's D3 and D4).
- **D2: two ways in.** (a) An organizer's **"who is who" list**, pre-filled from what the system already knows, confirmed in one
  pass; (b) the **sender's own reply** to a short prompt in the group, for people the list did not cover.
- **D3: "in the chat" is a record of having been seen, not a live check.** The real WhatsApp id is not stored (only its keyed
  hash, spec 625 AC-27), so the bridge's membership check cannot be asked about a person. The tile says **"In the chat · last seen
  <date>"** from a record of messages and photos, and "Left the chat" only when the bridge reported that person leaving. It never
  says "not in the chat" (the People spec: "never No").
- **D4 (proposed): two switches, so the quiet part ships alone.** `whatsapp_identity_link` turns on **recording, the organizer's
  list, Release and the People state**. `whatsapp_identity_prompt` (requires the first) makes the **bot speak** in the group.
  The bot talking unprompted in a live family group is a separate decision from knowing who is there.
- **D5: only a traveller of role `member` may be claimed by a self-claim; an organizer's confirmation may link any traveller.**
  An organizer, owner or secondary organizer is never offered in the group. A link carries **no account**, so the role derived from
  it is always `participant` (`resolveWhatsAppPerson`): linking can never confer organizer powers (AC-9).
- **D6: a link grants no sign-in** (Telegram D9). It is attribution and addressing only.
- **D7 (proposed): one platform-neutral claim, built once.** Whichever of the two identity PRs lands first creates
  `relay/identity-claim.ts` with the parts that do not depend on a platform: the **claimable list** (roster minus claimed, minus
  organizers), the **suggestion rule**, the **organizer notice** and the **block rules**, and `claimTraveller(db, deps, input)` taking
  a small `PlatformStore { writeSite, undoSite, writeLink, deleteLink }`. The second PR adds its adapter. What is WhatsApp-specific
  (this spec): the store writes (`whatsapp_senders` on the site, a `wa_` link), the transport (a numbered reply), and `verified_via`.
  If the Telegram work has not landed when this is built, this PR defines the module and says so in its description.
- **D8 (proposed): `verified_via`.** A sender's own reply writes **`group_membership`** (the value spec 625 reserved, meaning "proven
  by being in the group"). An organizer's confirmation writes a **new value `organizer_confirmed`**. The CHECK is widened for the
  second (see Contracts; the Telegram migration widens the same constraint, so the second to land lists both values).
- **D9: metadata only.** The record holds a time, a kind and a display name for as long as it is needed to identify someone; never
  message text, a message id, a media id, a phone number or the real id (AC-27 of spec 625 is amended explicitly, below).

## Behaviour

### 1. Recording: who was seen in the chat (needs `whatsapp_identity_link`)

In `message()`, **after step 7** (the `whatsapp` switch passed) and **before the gate**, for a message that is **in a bound group**,
**not the number's own**, whose `senderId` resolved (non-null), the relay notes a sighting through a new
`whatsapp-presence.ts`:

- `kind = "photo"` when the message carries an image, else `"message"`. Addressed or not, a command or not: the note is made for
  the message the relay is handling, before the gate decides anything. (A slash-chatter message dropped at step 4 is not seen.
  Accepted: it is not a signal worth a second code path.)
- **Throttled in memory**: one database write per `(trip, sender, kind)` per 10 minutes; the first sighting of a sender in a trip,
  a photo, and the first message after a `left` are written at once. A write that fails is logged as a count and never delays or
  fails the message. Nothing here waits for the database before the turn proceeds.
- A sender with `senderId = null` (the bridge could not resolve a linked-identity id) is **not recorded**; one `info` counter
  `whatsapp.presence_unresolved` says how many.
- Nothing is recorded for a trip whose switch is off, unknown or unreadable (fail safe: off). **Recording starts at switch-on**:
  history is not available from the bridge (finding 1), so a person who has only written text appears when they next write.

**The record** (`control_plane.whatsapp_chat_presence`, one row per `(trip, sender)`): `sender_id` (the `wa_…` id), `first_seen_at`,
`last_seen_at`, `last_photo_at`, `display_name` (the push name, cleaned, at most 80 characters, **only while the sender is
unlinked and not ignored**: erased the moment they are linked or ignored, as the site erases photo senders), `state`
(`seen | left | ignored`), `left_at`, `prompt_count`, `last_prompt_at`, `blocked_until`. **No** text, message id, media id, chat id,
phone number or real id. The row is deleted with its trip (teardown and retirement), and an unlinked, unignored row not seen for
60 days is purged.

A `participant_left` event (already delivered, today only logged) for a sender who has a row sets `state = left`, `left_at`. The
next message from them sets it back to `seen`. Nothing is deleted on leaving: the link, if any, stays (see AC-14).

### 2. The People tile

`PersonView` gains one closed field, **`whatsappChat: { state: "seen" | "left" | "none"; at: string | null }`**, derived from the
traveller's link (any `platform = 'whatsapp'` row naming them) joined to its presence row. The existing `whatsapp: "connected" |
"unknown"` is unchanged and still means an open private binding. The tile reads, per person, whichever apply:

- "Connected privately" (as today) and/or **"In the chat · last seen 3 Dec"** (`seen`) or **"Left the chat"** (`left`);
- a traveller with no link, or a link and no sighting yet, reads "Unknown" as today. Never "No".
- `inChats` counts a person whose `whatsapp === "connected"` **or** `whatsappChat.state === "seen"`; the headcount does not change.
- `at` is a timestamp, rendered by the web as a date; it is the later of `last_seen_at` and `last_photo_at`.

### 3. The organizer's "who is who" list (one pass; needs `whatsapp_identity_link`)

A **WhatsApp people** section in the People panel lists every sender the system has seen and nobody has linked:

- **Rows** come from (a) `whatsapp_chat_presence`, and (b) **a backfill read of the site's photo senders** (below), merged by `wa_` id.
  Each row shows: the display name (shown as text, never acted on), first and last seen, last photo date, photo count when the
  site knows it, **at most one suggestion**, a picker of the trip's unlinked travellers, and "Not a member".
- **The suggestion, and its basis, are shown, and never applied**:
  1. `site_assignment`: **an organizer already assigned that sender on the site** (strongest: a decision a person made, only
     copied here);
  2. `exact_name`: the display name equals **exactly one** unlinked traveller's `name` or `name_en` (the photo-senders rule:
     NFKC, trim, collapse spaces, case fold; two matches or none give no suggestion);
  3. `first_name`: equals exactly one unlinked traveller's first name token (weak; it only pre-selects the picker, labelled
     "similar").
- **Confirm** per row writes the claim (below). **"Confirm all N"** is offered **only** for rows whose basis is `site_assignment`
  or `exact_name`; it opens a dialog that lists each "sender → traveller" pair, and the organizer's click is the confirmation of
  exactly those pairs (the request carries the pairs; the server re-derives each suggestion and **refuses a row whose suggestion
  has changed**; a `first_name` row is never in it). One pass therefore links everyone already identifiable by name or by the
  site's earlier assignment, and leaves the rest as rows to pick by hand.
- **"Not a member"** marks the sender `ignored` (a visitor, a driver): no prompt, no list row, name erased; reversible from a
  collapsed "Hidden" group on the same list.
- A traveller who is an organizer or owner **may** be linked here (an organizer confirming a family member who is also the
  organizer): the link carries no account, so no power follows (D5).

**Backfill from the site** (read-only, at list time, never silent): `GET /internal/t/:trip/whatsapp-senders` on the runtime
gateway returns, per site sender, `{ ref, name, firstSeen, lastSeen, lastPhotoAt, photoCount, username, ignored }` and **never the
phone number** (AC-27: the control plane keeps no number). Rows the site holds with `username` set are shown as `site_assignment`
suggestions, **not** written until an organizer confirms; rows with `ignored` become `ignored`. Creating a presence row from a site
row copies `first_seen`, the later of `last_seen` and `lastPhotoAt`, and the display name **only if the site still holds one**.
This is the only way "based on messages and photos they already sent" can be met, and it covers **photo senders only**.

### 4. The sender's own claim, in the group (needs `whatsapp_identity_prompt`)

**Trigger.** A sighting (above) from a sender with no link, state `seen` (not `ignored`, not blocked), whose trip has both switches
on, where the roster read succeeded and at least one traveller is unlinked and `member`, and the sender has been prompted fewer than
3 times in 24 hours, and **the group has had no prompt in the last 15 minutes** (a burst of newcomers shares one line; the others
are asked when they next write). Not for a message that is itself a code, a command, or a reply to a prompt.

**The prompt.** One group message, sent as a **reply to the person's own message** (the quote shows who it is for), in the trip's
language, **fixed text with no name from WhatsApp in it** (a display name is attacker-chosen and would be echoed to the whole group):
"I don't know which traveller you are yet. Reply to this message with your number:" then a numbered list of **unlinked `member`
travellers** by name (at most 20, sorted by name; first, a suggested one marked when the rule above gives exactly one), then
"0 · none of these". The relay remembers the offered list **in memory** against the sent message's id for 15 minutes (as the AC-29
exchange does; a restart forgets it and the person writes again). This line is **added to the relay's closed list** of
self-initiated sends.

**The reply.** A message in the same group counts only when **all** hold, in this order, and any failure ends with nothing written:
1. it **quotes the prompt's message id** (`quotedMessageId`) and the prompt is open and unexpired;
2. `senderId` (hashed) **equals the prompt's subject**: a reply from anyone else is ignored without an answer;
3. the text is a number from the offered list, or a traveller's name matched by the same rule as the suggestion
   (a number and a name are two spellings of one answer; a name matching none re-sends the list; the third miss ends it);
4. the traveller is **still unlinked, still `member`, still on the roster** (re-read), and the site and the control plane agree
   they hold no number;
5. **claim** (below). The reply "0" or "none" blocks further prompts for that sender on that trip for 7 days and writes nothing.

Membership needs no separate check: the reply arrived **from that sender inside the bound group**, which is the proof (stronger than
a lookup). On success the bot replies once in the group, to their reply: "Thanks, noted." (**no traveller's name**: the pick is
already visible to the group; the confirmation adds nothing).

**One claim for both ways in** (`claimTraveller`, D7): 1. **the site first**, atomically: `PUT .../whatsapp-senders/:ref` sets
`whatsapp_senders.username` for that sender **only where the traveller has no number** and the sender has no other traveller (the
photo-senders rule), re-credits every earlier photo of that `sender_ref` still owned by the guest user, **and keeps a traveller's
photo-location privacy choice** as `assign` does (it clears location on re-credited photos for a person who keeps places
private); creates the sender row when none exists; erases name and number from it; `409` if the traveller or the sender is taken.
2. **the control plane**, in one transaction: the `trip_person_links` row (`platform = 'whatsapp'`, `telegram_user_id` = the
   `wa_` id, `participant_username`, `account_user_id = NULL`, `role = 'participant'`, `verified_via`, `display_name` = the roster
   name), the presence row's `display_name` erased, `state = seen`. A failure here **undoes the site write** (cleared only if it
   still equals this sender) and answers as a conflict. 3. **the organizer notice** (below). 4. the relay's roster cache for the trip
   is dropped, and **later photos from this sender are credited by the link**; earlier ones were re-credited in step 1, and unlike
   Telegram this is **durable** (the site keeps `sender_ref` on each photo), so no photo is left behind inside a time window.

### 5. The organizer: told, and Release

- **Told.** A self-claim enqueues one notice to the trip's organizers' own chats, in the trip language, through the outbox path
  `notifyOwnersOfNewBinding` uses (a new notice type beside `whatsapp_connection_notice`): "<display name> (WhatsApp) linked
  themselves as <traveller> from the trip's group. Not them? Release it on the trip page." The display name appears **as text
  that a person chose**, with no number and no id. An organizer's own confirmation sends no notice.
- **Release.** `GET /v1/trips/:id/whatsapp-identity-links` lists links with `verified_via IN ('group_membership',
  'organizer_confirmed')` **that have no private binding** (traveller, how made, date, last seen; never an id, digest, number or
  chat); `DELETE /v1/trips/:id/whatsapp-identity-links/:linkId` deletes the link, **clears the site's assignment only if it still
  names this sender**, returns the traveller to the unlinked list, and **blocks that sender from prompts on this trip** (the sender
  stays visible in the list as a row). Nothing is sent to the person. A link that has a private binding is released by the existing
  Remove on the WhatsApp connections page, which already deletes the link. Who may list, confirm and Release: the **People panel's
  viewers** (the owner and an organizer with dashboard access), policy "account", **not** a secondary organizer, a member, another
  trip's owner or a chat-scoped session. (This is wider than the owner-only connections page; see Q5.)

### 6. A person who later connects privately

The existing `me` code (AC-8) and the AC-29 exchange write `trip_person_links` for the same sender key, and the key is unique per
trip. When a link already exists for that sender with `verified_via IN ('group_membership', 'organizer_confirmed')` and **no
account**, redeeming a `me` code **replaces it in the same transaction**, keeping `participant_username` when the account's traveller
is the same or the account has none; a link with a **different** traveller is refused as a conflict and the owner sees the line
the code path already uses. A link that is **suspended** (§7: the presence row is `ignored`) is refused the same way, whoever issued the code and
whichever traveller the account has: replacing it would make an account link, which is never suspended, out of a sender the site's organizer
ruled out (and, under an owner's code, give them the organizer role). The code stays unspent and works again once the site restores the sender
to the same traveller, or the organizer Releases the link. `listWhatsAppConnections` maps `organizer_confirmed` to its own `via` value instead of
`dashboard_code`. AC-29/30 are otherwise **not built by this spec** (Non-goals).

### 7. The site's "Not a member" wins, for a linked sender too (follow-ups to PR #841, 2026-12-07)

The organizer's Photo senders page is on the trip site; the control plane cannot be told, so it **reads and follows**: when an organizer
opens the list, when a prompt is answered, and in the relay's own sweep (every 5 minutes, for a trip whose `whatsapp_identity_link` switch is
on and that has an identity link or a row the site hid). A site read that fails changes nothing, in either direction.

- **Ignored on the site, and for a linked sender also Unassigned or moved to another traveller there,** makes the presence row `ignored`
  (`ignored_by = 'site'`): the site no longer says "this sender is this traveller". For a sender with a link this feature made (no account) that
  **suspends** the link: `resolveWhatsAppPerson` returns nobody for it, so the gate, the people list and the photo saver treat the sender as
  nobody. The link row is **kept** (nothing is deleted silently, the traveller stays taken, Release works on it) and the Release list shows it
  as paused. A link made by a redeemed code (an account) is a different mechanism and is never suspended by this.
- **Restored on the site** restores the row here with no second "unignore": an unlinked sender only if the site hid it (`ignored_by = 'site'`; a
  sender an organizer hid in this list, or a row from before the column, stays hidden whatever the site says); a **linked** sender only if the
  site now names the **same** traveller as the link (the site's restore is an assignment). A restore to a different traveller leaves the link
  suspended until the organizer Releases it and links again, because the two stores would otherwise disagree about who this is.
- **A block that was there before is kept.** Following the site never writes `blocked_until`: `state = 'ignored'` alone keeps a sender from every
  prompt, claim and purge, so Release's permanent block and a 7-day "none of these" are still there when the sender is restored. (A row the
  previous release already ignored carries the 'infinity' it wrote, and keeps it after a restore.)
- **A prompt open when the site ignores the sender** is closed in silence: no list, no "just taken" caption, nothing written.
- **Lag.** A suspension takes effect at the next of those three moments: at most about five minutes (plus the switch answer's 30-second cache)
  for a sender nobody opens the list for. A message in that window is still resolved as the traveller.
- **Retention** (the 60-day purge of AC-21) runs from the same sweep, shortly after boot and hourly, on every trip, whatever the switches say:
  it no longer waits for a presence row to be written, which a relay with every switch off never does. This amends AC-1's "no new database
  call" for an off trip by exactly that one metadata-only DELETE; the site is still never asked for a trip whose switch is off.

## Acceptance criteria

- AC-1 Given `whatsapp_identity_link` is off, unknown or unreadable for a trip, when anyone writes in its group, then nothing is
  recorded, no list or Release route answers (404), the People response is byte-identical to today's, and the relay makes no
  new database, bridge or site call.
- AC-2 Given the switch is on and a group message from a resolved sender in a bound group, then one `whatsapp_chat_presence` row
  exists for the trip and sender with `first_seen_at`, `last_seen_at` and (for an image) `last_photo_at`; a second message inside 10
  minutes causes no second write; a photo is written at once. The row holds no text, message id, media id, chat id, number or real id
  (a test greps every column and every log line, with a message full of numbers and a code).
- AC-3 Given a message from the number itself, from a chat that is not a bound group, from an unbound group, from a sender the
  bridge could not resolve (`senderId = null`), or while the `whatsapp` switch is off, then no row is written; the unresolved
  case increments one counter and nothing more.
- AC-4 Given a database failure or a slow write while recording, then the message is handled exactly as without the feature
  (same reply, same latency bound, no exception reaching the lane).
- AC-5 Given the site holds photo senders for a trip, when an organizer opens the list, then each appears as a row with the site's
  first and last seen, last photo date and photo count, **no phone number appears in the control plane's response, tables or logs**,
  a sender an organizer already assigned on the site shows basis `site_assignment` with that traveller preselected, and
  **nothing is written to `trip_person_links` or to the site by opening the list**.
- AC-6 Given a sender whose display name equals exactly one unlinked traveller's `name` or `name_en` (NFKC, trim, case fold), then
  that traveller is suggested with basis `exact_name`; given two travellers or none, no suggestion; given only a first-name match,
  basis `first_name` and that row is excluded from "Confirm all". A suggestion changes the picker, never the outcome (nothing is
  written until Confirm).
- AC-7 Given an organizer confirms a row, then exactly: the site's sender record holds the traveller and earlier guest photos of
  that `sender_ref` are re-credited; one `trip_person_links` row exists (`platform = 'whatsapp'`, `role = 'participant'`,
  `account_user_id` NULL, `verified_via = 'organizer_confirmed'`, `display_name` = roster name); the presence row's display name is
  erased; no notice is sent; the People response for that traveller reads `whatsappChat.state = "seen"` with the sender's `at`.
- AC-8 Given "Confirm all" with a set of pairs, then each is validated as a single confirm; a pair whose suggestion changed, whose
  traveller is now linked, or whose basis is `first_name` is refused **and the others still apply**; the response lists applied and
  refused rows; a forged pair names nothing the server did not itself suggest.
- AC-9 Given a self-claim or a confirm names a traveller who is an organizer, owner or secondary organizer, then a **self-claim**
  is never offered or accepted (forged index or name writes nothing), and an organizer's **confirm** links with no account so
  `resolveWhatsAppPerson` returns role `participant`; no path gives the sender an organizer role or any sign-in (AC-17).
- AC-10 Given only `whatsapp_identity_link` is on, then the bot sends **nothing** in any group; given both switches are on and the
  prompt's trigger holds, then exactly one prompt is sent as a reply to the sender's message, its text contains **no display name,
  no traveller outside the offered list and no number**, and no more than one per group per 15 minutes and 3 per sender per 24 hours.
- AC-11 Given a reply to the prompt from its subject that quotes it and names an offered traveller (by number or by name), then the
  claim of AC-7 happens with `verified_via = 'group_membership'`, one organizer notice is queued per organizer chat, and the bot
  answers once in the group without a traveller's name. Photos the sender sent earlier and the site holds are re-credited; the
  next photo is credited by the link.
- AC-12 Given a reply from someone other than the subject, one that does not quote the prompt, an expired or used prompt, a number
  outside the offered list, or a prompt lost to a relay restart, then nothing is written; a wrong sender gets no answer; a lost
  prompt makes the next message start a fresh one inside the limits.
- AC-13 Given two senders reply for the same traveller at once, then exactly one claim exists, the other is told the traveller is
  taken and is offered the refreshed list, and the site and the control plane agree; a failure of the second store undoes the
  first (tested by failing each).
- AC-14 Given "0 / none of these", then nothing is created, nobody is notified, and the sender gets no prompt for 7 days on this trip.
  Given a `participant_left` event for a sender with a row, then `state = left` and the tile reads "Left the chat" for a linked
  traveller; **the link is not deleted** (a person with a private binding follows AC-30 as written); their next message
  returns `seen`. No path writes "not in the chat".
- AC-15 Given Release of a link, then the link is deleted, the site assignment is cleared only if it still names that sender, the
  traveller is unlinked and offered again, the sender is blocked from prompts, nothing is sent to them, and releasing again or
  another trip's link id is a 404 that changes nothing.
- AC-16 Given the list, links and Release routes, then they answer the People panel's viewers and return 404 for a member, a
  secondary organizer, another trip's owner, a chat-scoped session or the switch off, and 401 without a session; bodies hold no
  `wa_` id, digest, number, chat id or group title (grep), only an opaque row id.
- AC-17 Given a link written by this feature, then no sign-in route accepts it, `sanitizeConfig`, `GET /api/config/warnings`, the
  People field list (except `whatsappChat`) and the roster route's field list are unchanged, and the site's `/api/photo-senders*`
  routes still require an organizer session and never the agent key (boundary evidence).
- AC-18 Given a link whose traveller is no longer on the roster, then at the next successful roster read the link is deleted and
  the site assignment lapses; given the roster read **fails**, nothing is deleted.
- AC-19 Given the same person on two devices (a device-suffixed id) or seen first as a phone id then a linked-identity id, then
  one row results (the bridge's canonical id; a test with both forms). Given the sender-id key is rotated, then every
  presence row and link is orphaned and the runbook line says so; no row is ever matched to a different person.
- AC-20 Given a person who has a link with `verified_via IN ('group_membership', 'organizer_confirmed')` and no account, when they
  redeem a `me` code, then the link is replaced in one transaction keeping the traveller (AC-8 of spec 625 still holds); a
  different traveller is refused; `listWhatsAppConnections` shows `organizer_confirmed` as its own `via`, not `dashboard_code`.
- AC-21 Given an unlinked unignored row not seen for 60 days, then it is purged; given a trip's teardown or retirement, then its
  rows are deleted; given a linked sender, the row keeps only the timestamps and state.
- AC-22 Given a site or gateway without the new routes (404), then the list shows presence rows without the site columns, no
  prompt is made, and nothing is logged above info; given a new site and an old gateway or the reverse, the same.
- AC-23 Given any log line, outbox payload, People response or error, then it holds no WhatsApp id (real or hashed), phone number,
  display name (outside the organizer list and notice), message text or prompt token.
- AC-24 Given a sender linked by this feature whom the site's organizer then marks "not a member", then after the next list, answer or sweep
  `resolveWhatsAppPerson` returns nobody for them, the link row and the traveller's taken state are unchanged, the Release list shows the link
  as paused, and Release works on it; given a restore on the site naming the same traveller, the link is live again without a step here, and
  naming another traveller it stays suspended. The same holds when the site's page Unassigns the sender or moves it to another traveller (the
  link is suspended, not deleted, and revives when the site names the link's traveller again). A `me` code redeemed over a suspended link is
  refused with the code unspent (§6). A block set before (Release, a decline) survives a site ignore and restore. A site that cannot be read
  changes nothing; a trip whose switch is off is not read.
- AC-25 Given a prompt open when the site marks its subject "not a member", then the answer posts nothing and writes nothing, and the row
  becomes `ignored`; given a sender an organizer hid in this list, then a site restore does not unhide them.

## Contracts

**Migration**, `control-plane/db/migrations/<YYYYMMDDHHMMSS>_whatsapp_identity_link.sql`, first line
`-- rollback: compatible — a widened CHECK and one new table; the previous release never reads the table, and reads a WhatsApp person link by sender id without branching on verified_via (verify against chat-binding-codes.ts and people.ts at build; if a reader does branch, say breaking or use the move pattern of docs/migrations.md)`:

- widen `trip_person_links_verified_via_check` so that `platform = 'whatsapp'` allows `'dashboard_code'`, `'group_membership'` and
  `'organizer_confirmed'`. The Telegram migration widens the same constraint (`group_chat_claim`): **whichever lands second
  restates the full list**, and the PR says which it was. `listWhatsAppConnections` reads a value it does not know as
  `dashboard_code`, so a rollback to the release before this one mislabels an `organizer_confirmed` link on the connections page
  only (the same catch the earlier WhatsApp migration records).
- `control_plane.whatsapp_chat_presence`: `id` (opaque, `wip_<base62>`), `trip_id` (FK, cascade), `sender_id` (shape CHECK
  `^wa_[0-9a-f]{32}$`), `first_seen_at`, `last_seen_at`, `last_photo_at`, `display_name` (nullable, at most 80), `state`
  (`seen | left | ignored`), `left_at`, `prompt_count`, `last_prompt_at`, `blocked_until`. Unique `(trip_id, sender_id)`. A CHECK
  that `display_name IS NULL` when `state = 'ignored'`. **The fleet monitor's role is not granted this table** (it holds no
  grant by default; a test pins that), and `deployment/monitor-db-role.sql` is not touched.
- **Amends 625 AC-27** (stated in the PR): "a WhatsApp id or number is not written to the database" keeps its meaning for phone
  numbers and real ids; it now also allows the **keyed sender id** in this table (it is already in `trip_person_links`) and a
  bounded display name here, as AC-5's "never the number" requires.

**Control plane (`control-plane/api/src/`)**

- new `relay/whatsapp/presence.ts`: `noteSighting` (throttle, write), `noteLeft`, the purge; called from `poller.ts` `message()`
  after step 7 and from `left()`.
- new `relay/whatsapp/identity-prompt.ts`: the trigger, the prompt, the offered list in memory, the reply (D7's `claimTraveller`
  does the writes).
- new `relay/identity-claim.ts` (or the Telegram PR's, D7): claimable list, suggestion rule, `claimTraveller`, the block rules, the
  organizer notice, taking a `PlatformStore`.
- `people.ts`: `whatsappChat` on `PersonView`, `inChats`, the query joining a WhatsApp link (any `verified_via`, binding or not)
  to presence; **no phone or id leaves** (the header's "WHAT NEVER LEAVES" list gains the display name's absence).
- `portal.ts` + `portal-scope.ts`: `GET /v1/trips/:id/whatsapp-people` (the list), `POST .../whatsapp-people/:rowId/confirm`
  `{ username }`, `POST .../confirm-many` `{ pairs: [{ rowId, username }] }`, `POST .../whatsapp-people/:rowId/ignore`,
  `GET /v1/trips/:id/whatsapp-identity-links`, `DELETE .../:linkId`; policy "account".
- `chat-binding-codes.ts`: `redeemChatBindingCode` replaces an identity link (Behaviour 6); `listWhatsAppConnections` maps the new `via`.
- `shared/feature-switches.js`: `whatsapp_identity_link` and `whatsapp_identity_prompt`, surfaces `['relay', 'control_plane',
  'site']`, `memberVisible: false`. Each gates a new way to write an identity fact, so each joins `whatsapp` and
  `telegram_identity_link` as a **recorded exception** to "a switch never widens visibility or permission", in the same PR.
- `relay/trip-photo-gateway.ts`: roster read and the two site writes below; the roster cache is dropped on a claim.

**Runtime gateway (`control-plane/runtime-gateway/server.js`)**, shaped like the hero and participants routes (exchange key in, the
trip's own key out, no redirect, body cap, own response built, unreachable through `/t/<trip>/...` and host mode):
- `GET /internal/t/:trip/whatsapp-senders` → site; closed field list `{ ref, name, firstSeen, lastSeen, lastPhotoAt, photoCount,
  username, ignored }`, **never `phone`**, at most 500 rows.
- `PUT /internal/t/:trip/whatsapp-senders/:ref` body `{ username }` (assign: the site's `assign` logic, server-side, keyed by the
  exchange key rather than an organizer session); `200 { ok, recredited }`, `409` taken. `DELETE` with `{ username }` clears only
  when equal.
- the roster read gains `nameEn` (Telegram spec; the first PR to land adds it).

**Trip site (`server/control-plane-auth.js`, `server/server.js`)**, additive, behind the internal exchange key: the three routes above,
refactoring the body of `POST /api/photo-senders/:ref/assign|unassign` into one shared function so the organizer's page and this
claim cannot diverge (the "one member, one number", secondary-organizer and removed-member refusals, re-credit and location
privacy all live in one place). **No change** to `/api/photo-senders*`'s auth, `sanitizeConfig` or the config visibility list.

**Web (`web/src/pages/v2/`)**: the "WhatsApp people" section of the People panel (list, picker, Confirm, "Confirm all N" dialog,
Not a member, Hidden, Release); the tile's "In the chat · last seen" and "Left the chat"; Hebrew and English; the 375 px spec.

## Non-goals

- **AC-29/30 of the WhatsApp spec** (a person who writes to the number privately is bound and linked from the group) and a private
  binding for anyone: not built here, and not blocked by it (Behaviour 6 keeps them compatible).
- **Listing members who never spoke.** The bridge has no member list; `participant` answers for a known id only, and only the hash
  is stored. "Quiet members" stay out (also the People spec's non-goal).
- **Recovering text-only senders from the past**, or reading the companion's session history or logs to do it.
- **Message content, counts of messages, or any activity analytics.** The record is a last-seen time and a kind.
- **Signing anyone in**, an account, or any role (D5, D6). **Adding a traveller** from the chat: "none of these" ends with the organizer.
- **A second number per traveller**, one number for two travellers, or children without a phone.
- **A live "is in the group right now"** for WhatsApp (needs the real id stored; rejected by AC-27's reasoning).
- A button, poll or list message (Q2). A cold private message to a group member.
- Telegram (its own spec), the site's existing Photo senders page (kept, now sharing one assign function).

## Security and boundary notes

- **Security path: yes.** Boundary review (`boundary-reviewer`) with live request/response evidence before merge, for: AC-5 (nothing
  written by listing; no number), AC-8 (forged pairs), AC-9 (organizer never offered; no role from a link), AC-12 (someone else's
  reply), AC-13 (concurrent claim), AC-16 (route scoping), AC-17 (the site's photo-senders routes still organizer-session-only and
  the agent key refused), AC-23 (no id, number or name in any body or log), plus the 401/403/404 matrix of the three new gateway routes.
- **The sender id on an event is the only identity trusted**, and it comes from the bridge's own decrypted envelope. A display name,
  a quoted participant (a client can forge it: the relay prefers its own record, #798) and message text only choose what to
  **show**, never what to write. The reply is bound to the prompt by `quotedMessageId` **and** the subject's id.
- **A display name is attacker-chosen.** It is never echoed to the group, never sent to a model by this feature, shown to organizers
  as plain text, and erased once the sender is decided.
- **The prompt is the one new thing the bot says unprompted.** Fixed text, rate limits, group-level spacing, a separate switch.
- **Fail safe:** an unknown switch, role, state or a step that cannot be checked resolves to "no link" and no message.
- **Rule 6:** no host, number, group title, bot name, key or trip name appears here; the sender key is its existing secret, read at runtime.

## Test plan

Tests first, from the ACs.

- **Database:** your own `cptest_<name>` database; never remove a shared container (hard rule 7).
- **Bridge:** no change expected. A unit test already pins the event fields this uses (`senderName`, `senderId` canonical, device
  suffix stripped); AC-19 adds one with a phone-id-first sender.
- **Relay:** `control-plane/api/test/whatsapp-identity-presence.test.ts` (AC-1 to AC-4, AC-14, AC-19, AC-21, AC-23, with the WhatsApp
  stand-in's group, left and unresolved-sender events and a log scan); `whatsapp-identity-prompt.test.ts` (AC-10 to AC-14) with a site
  stand-in that enforces the real routes' patterns and a failing-store matrix.
- **Portal and tile:** `whatsapp-identity-routes.test.ts` (AC-5 to AC-9, AC-15, AC-16, AC-18, AC-20, AC-22) and the People suite for
  `whatsappChat` and `inChats`.
- **Gateway:** the three routes (key, trip id, redirect refused, body cap, own response, not reachable through `/t/`, no `phone`).
- **Site:** `tests/` against a booted site for the shared assign function: one member one number, secondary organizer and removed
  member refused, re-credit, location privacy kept, the organizer page's routes unchanged (AC-17).
- **Web:** component test and the 375 px spec for the list and the dialog.
- **Run** `scripts/preflight-deploy.sh` (default mode) before handing back; read `gh pr checks` and the base branch's last runs.
- **Manual check on staging (Dror):** a second number joins the staging group, sends a text and a photo, appears in the list with
  its display name and last seen; one with a matching name is suggested and confirmed; one without is picked; the bot's prompt
  (switch two) is answered by number and by name; a wrong person answering is ignored; Release; the tile reads "In the chat · last
  seen".

## Rollout and regression

- **A regression plan is required:** migration, an identity boundary path and relay behaviour (`regression-planner`).
- **Both switches ship OFF everywhere.** Order: `whatsapp_identity_link` on a staging trip, then one live trip, then future trips;
  `whatsapp_identity_prompt` only after the first has run and Dror has seen the list. **Never `--all`.**
- **Needs a trip-site release** (the three internal routes and the shared assign function) **and a VM release** (API, relay, gateway,
  web). Until a trip has the new site the feature shows presence only (AC-22). Subject to any freeze the lead holds on VM changes.
- **A live trip is in use.** A switch on a trip at `ready_private` or later is a deploy under hard rule 2. **For this feature the
  standing deploy approval does not apply: nothing is switched on, and no site release goes to a live trip, without Dror's explicit
  say-so naming the trip** (his instruction of 2026-12-06). The first prompt in a real family group is visible to the family, so
  the second switch is his separate call.
- **What switching on does and does not give, so nobody is surprised:** recording starts at the moment of switch-on; the backfill
  covers **photo senders** from the site; a person who has only written text appears when they next write; nothing already stored is
  rewritten, and photos keep saving as today until someone is linked.
- **Undo:** switch off stops recording and every route at once; Release (or the list) undoes a link; no database rollback is needed.
- **People spec dependency:** its AC-P10 ("no state is invented") holds: "In the chat" is a statement about a message that was seen.

## Open questions

Each with a recommendation; none blocks the draft.

- **Q1. Should the bot speak in the group at all (switch two)?** Alternative: organizer list only. Recommended: ship the list and
  recording first (switch one); keep the prompt behind its own switch and enable it only after Dror has seen who the list could not
  cover.
- **Q2. "One tap" on WhatsApp.** A numbered reply is what the bridge can do. A poll or buttons would need a spike and the unofficial
  client may not render them. Recommended: numbered reply, and a name works as well; no spike unless it proves too awkward.
- **Q3. The list in the group names unlinked travellers.** They are the family's own roster names, visible to people already in
  the group. Alternative: invite by a nameless line and list privately, which needs the person to write to the number first (AC-29's
  route). Recommended: names in the group for v1, fewer than 20 unlinked, with the prompt's rate limits.
- **Q4. Store the last four digits of the phone with the presence row?** It would tell two senders called "Mum" apart. Recommended:
  no (AC-27's spirit; the site's organizer page still shows the full number for photo senders); revisit if the list proves ambiguous.
- **Q5. Who sees the list and Release?** The People panel's viewers (this draft) or only the owner, as the WhatsApp connections
  page does. Recommended: the People panel's viewers, matching the Telegram spec's AC-16 and the data they already see.
- **Q6. Keep a link when the person leaves the group?** AC-30 deletes a `group_membership` link on leaving. Recommended: for a link
  with no private binding keep it and show "Left the chat" (the history is still true and the organizer can Release); delete only
  with a binding as AC-30 says. This spec's PR also amends AC-30's wording.
- **Q7. Confirm all.** Allowed for `site_assignment` and `exact_name` only, with the pair list shown. Recommended: yes; it is what
  makes one pass possible, and each pair is still an organizer's click.
- **Q8. Sequencing with the Telegram spec (D7).** Recommended: whichever is built first creates `identity-claim.ts`; this one is
  not blocked on the other. Confirm that `nameEn` on the roster is added by the first PR to land.
- **Q9. Retention.** 60 days for an unlinked unignored sender, deletion with the trip. Recommended as drafted; shorter if Dror prefers.
