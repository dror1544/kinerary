# Private conversations inside the trip's web chat

Status: approved (2026-12-19, by Dror: "yes, live screen looking good", after the mockup of the five screens; D-2 amended and D-8 added in the same answer) · Issue: #915 · Track: companion · Size: L (six slices) · Tier: High
Security path: yes (per-viewer message visibility in `server/trip-chat.js`, the relay's internal chat routes, the companion's session and memory) · Migration: yes (site SQLite, chat schema; compatible) · Live-trip behaviour: no, until a new switch is turned on for a trip

Builds on `docs/specs/sprint-9/x-web-group-chat.md` (the room, D1 to D14) and touches
`docs/specs/sprint-10/x-trip-memory.md` (what the companion keeps).

## Problem

The web chat is one room per trip (`x-web-group-chat.md` D2). Everything a member writes there is read by every
member. A member who wants to ask the companion something on their own, or to talk with two of the six people on
the trip, has no way to do it on the site; today that means leaving for Telegram.

The owner's request (2026-12-19): from the people row at the top of the chat, a member opens the list of
participants and unticks people. Unticking everyone but the bot is a private chat with the companion. Keeping some
people is "a kind of subgroup in the group". "Only the participants and companion will see the messages between
them. If they will upload photos it will go to the public photos."

What the code has today, and why this is not a small change:

- A message has an `audience` of `all` or `organizers` only (`server/trip-chat.js`, `chat_messages.audience`;
  the read rule is `@organizer = 1 OR audience = 'all'`). There is no per-person visibility, and an organizer
  reads every row.
- The relay pulls only `audience = 'all'` member rows (`/pending`) and the companion's replies are written for the
  whole room.
- The companion has **one shared session for the room** (`x-web-group-chat.md`, "Spike findings":
  `thread_id: "room"`). A private message put into that session is context for its next answer to everybody.
  Privacy on the site means nothing if the companion repeats it in the room.
- Unread counts, the peek card above the button and the organizer strip are computed for the room.

## Terms

- **The room**: the trip's one chat, as today.
- **A private conversation**: a fixed set of two or more parties, at least one of them a member, inside the room.
  A party is a trip participant or the companion. The set is the conversation's identity: the same people again
  are the same conversation.
- **Companion-only conversation**: the member and the companion, nobody else.

## Behaviour

What is true when this is done, from a member's side:

- The people row in the chat header (D14: the bot's seat first, then the people) is a button. It opens the
  **people sheet**: the bot and every participant, each with a tick, all ticked at first. "Everyone" is the room.
- Unticking people and confirming sets **who the next messages are for**: the member plus who is left. The
  composer shows it for as long as it holds ("To: Maya, Chang", with a lock and its own tint) and one tap returns
  it to everyone. Nothing else on the page moves.
- Private messages are shown **in the room's one thread, in their place in time, marked differently** (D-1): a
  lock, the names of who it is for, and a tint the room's messages do not have. A member sees the room's messages
  and the private messages they are a party to, and nothing of the others.
- **Reply to a message** (D-7): swiping a message sideways on a phone, or its reply button on desktop and by
  keyboard, starts a reply to it. The reply carries a short quote of that message above its own text, and tapping
  the quote jumps to the original. This is for every message, the room's and private ones. A reply to a private
  message is for the same parties, set for the member without a visit to the people sheet. A quote is shown only
  to somebody who may read the quoted message: a private message can never be quoted into the room.
- Only the parties of a private conversation can read its messages, its files, its link previews and its typing
  state. This is decided by the site for each request, never by the browser.
- The companion answers inside the conversation it was asked in, and its answer has the same parties. It never
  quotes or uses a private conversation in the room or in another conversation (see "The companion").
- **Files stay private** (D-6, amended 2026-12-23): a photo or a document (a PDF) sent in a private conversation is
  read by its parties only. The sender can choose to share a photo to the trip album; what is shared is the photo,
  never the words.
- A member sees their private conversations listed in the people sheet, most recent first; choosing one sets
  the composer to it. The floating button's badge counts the room's messages and the private ones the member is a
  party to. The peek card shows a private message only to its parties.
- **An organizer who is not a party knows the conversation exists and reads none of it** (D-2): the organizer
  layer lists who is in it, when it started and when it was last used. No text, no quote, no count of messages by
  person. The people sheet tells every member this, in words.
- Parties are fixed. Adding or removing someone is a different conversation with its own history; a person who
  joins the trip later sees no earlier private conversation. A person removed from the trip loses access; what
  they wrote stays for the others (owner's rule, 2026-12-06).
- Bot behavior (D11): a companion-only conversation is a direct chat, so every message is answered and there is no
  "Ask {name}" switch. A conversation with other people in it follows the room's Bot behavior and has the switch.
- The bot can be unticked (D-3): a conversation without the bot is never sent to the relay at all.
- What the companion does from a private conversation is what that member may do in the room, no more (D-5): a
  change to the plan or a booking is visible to everyone, and the reply says so. Where an organizer has forbidden
  members' changes, a private conversation does not get around it.
- **An organizer can turn private conversations off for the trip** (D-8), on the trip's page in the dashboard.
  It is on by default. Off: the people row is not a button, no new private conversation is opened and no private
  message is sent; a conversation that exists stays readable to its parties, marked as closed by the organizer.
  Turning it on again reopens them. The room is never affected.
- It ships switched off (`web_chat_private`, member-visible so the browser knows whether to make the people row a
  button; only the literal `true` turns it on). With the switch off, every route below refuses and no private row
  is served.

## Decisions (Dror, 2026-12-19)

The draft offered six questions; these are his answers, in his words, and one addition.

- **D-1 Where private messages show:** "mixed into the room, marked differently (color, or other indication)".
- **D-2 Organizers:** "not reading, but aware of the private chat existence". Amended after the mockup: an
  organizer sees them "in the lower organizer bar as there is today that he can fold", in the card design of the
  mockup's fifth screen ("I liked it better than the existing one").
- **D-3 Leaving the bot out:** "Allowed".
- **D-4 The companion's memory:** "it remember the public on the private but not the private on the public".
- **D-5 The companion's actions:** "can change and the change is visible to everyone, unless organizer forbidden
  other members changes".
- **D-6 Files:** "photos and PDF are shown for the whole group". **Amended 2026-12-23:** "on the chat they stay
  private but they might be uploaded to the trip album which is available to all the trip members"; a photo reaches
  the album "only when the sender chooses to share it".
- **D-7 Reply to a message:** "allow a swipe reply to a message (like whatsapp/telegram) to make conversation
  more comprehensible".
- **D-8 The organizer can forbid private chats:** "organizer should have the ability on the trip dashboard to
  prevent private web chats (default allow)".

The three readings that were open (D-5 "unless organizer forbidden other members changes", where a PDF is shown,
how much an organizer sees) were shown in the mockup as below and approved with it: a private conversation gives a
member nothing they lack in the room; a file stays with the parties (amended 2026-12-23: only the sender's own choice puts a photo in the album); an organizer
sees the parties, the start and the last use.

"Who saw a message" in the request is read, as in the mockup's third screen, as **who can read it**, from the
lock on the message. Read receipts are not part of this.

D-1 is not what the draft recommended (a separate thread), so the guard against a message going to the wrong
people is in the composer: the audience is always written on it, it is tinted while it is private, and a reply
takes the audience of the message it answers.

## The companion

This is the part that decides whether the feature is private in fact.

- **One session per conversation.** The relay gives each private conversation its own companion session, keyed by
  the trip, the room and the conversation's id. The room's shared session never receives a private row, and a
  private session never receives the room's rows as its own turns.
- **The reply is bound to the conversation by the site, not by the companion.** The relay posts the companion's
  answer with the conversation id of the turn it answers. The site refuses a reply whose conversation does not
  match its turn's. A reply with no conversation, to a private turn, is refused: it can never fall into the room.
- **Public into private, never private into public** (D-4). In a private conversation the companion has what it
  has in the room: the trip's shared memory (`x-trip-memory.md`) and the room's recent messages, given to it as
  read-only context. Nothing said in a private conversation is written to the trip's shared memory, and the
  room's session and every other conversation's session never receive it.
- **Tools that speak** (a message to the group, a scheduled message, a reminder) started from a private
  conversation are addressed to that conversation or refused; they are never sent to the room, Telegram or
  WhatsApp from there without the member saying so in words.
- **The people in it** are given to the companion by name for each turn, so it knows whom it is talking to.
- **Fail safe.** Anything the relay or the site cannot place (an unknown conversation id, a conversation the
  switch is off for, a party list that does not match) is not delivered to anyone and is logged without its text.

## Slices

0. **S0 Reply to a message** (D-7), in the room as it is today. It stands on its own and can ship first: it needs
   no private conversation and no new switch decision beyond its own.
   **Built (2026-12-19), what was decided:** its own switch `web_chat_reply` (member-visible, off by default; off: no button,
   no swipe, no bar, a POST naming a message is refused `reply_not_enabled` (400, never `feature_off`, which the browser reads
   as the whole chat being off) and no row is served with a quote). Site: chat schema v7 adds `chat_messages.reply_to_seq`
   (nullable, compatible); a member's POST takes `reply_to_seq`; each row of a reply carries `reply_to` built at read time
   from the original, for the viewer, by the same read rule as the lists: the original's first non-empty line cut at 140
   characters, with its author and `attached` for a file-only message. A seq that does not exist and one the caller may not
   read are one answer (400 `invalid_reply_to`); an original that is not for everyone (an organizers-only row, which an
   organizer can read) is refused `reply_audience_wider` (the stricter of the two choices: the reply is never wider than what
   it quotes, and is not quoted at a narrower audience either). A reply whose original is gone is served with
   `reply_to: { unavailable: true }` and nothing else (no seq, no author, no text); one whose original exists but that the
   viewer may not read is served with no quote at all (the API never writes such a reply; this is the belt); a stored value
   that is not a seq the row could point at is no quote. The companion's `reply_to_seq` on the
   relay routes is not stored (it only marks the answered turn).
   **Follow-up (2026-12-23, owner reported live: the site showed the quote, the companion answered without knowing what was
   quoted):** the companion now receives the quote. The relay's `/pending` row of a reply carries `reply_to: { seq, author_kind,
   author, text }` for the COMPANION's view only: built by the same `quoteOf` for a viewer who is not an organizer, so only an
   original with audience `all` is ever quoted (an organizers-only original, or a gone one, gives no `reply_to` key at all, never
   a placeholder), only while `web_chat_reply` is on, `author` the member's display name (null for the companion's own message),
   `text` the first non-empty line cut at 140. The relay's web loop maps it onto the turn the way Telegram's is
   (`replyToMessageId`, `repliedToText`, `repliedToSenderName`, `isReplyToAssistant` = the original is the companion's), with the
   row's own defang on the text and the name. A reply to the companion counts as addressed in a `quiet` and a `judge` room
   (Telegram parity; a `default` room's switch-off row is still overheard context). The gate's quote line for `web` takes the
   site as the authority (a client claim does not exist here): a reply to the companion with no relay record quotes the site's
   text (`[replying to your message: "..."]`), and a member's quote keeps the site's author name (`[replying to Maya: "..."]`);
   WhatsApp's rules are unchanged, and the chat-binding-code and bracket filters apply as ever. Tests: `tests/trip-chat-reply.test.js`
   (pending page) and `control-plane/api/test/web-chat-relay.test.ts` ("reply context").
   Browser: a send of several photos is several messages and each carries the reply (kept in the outbox record across a
   reload); a refused reply is its own failure with "Send without the quote"; the jump reuses the deep link's search
   (older pages are loaded) and says so when the original is not found; a swipe is touch only, in the reading direction
   (mirrored in Hebrew), and the reply button is in the page for keyboard and screen reader on every device.
1. **S1 Site model and visibility.** Tables, the read rule, routes to open and list conversations and to send to
   one; the room's read route serves each viewer their own mix; unread per viewer. No UI, no companion. Boundary
   review here.
   **S1 built (2026-12-23), what was decided:** its own switch `web_chat_private` (member-visible, surface `site` only until S3, off
   by default; only the literal `true` turns it on; read on every request, never once at boot). Contract as built is under "Contracts"
   below; in short:
   - Chat schema v8 (compatible): `chat_conversations`, `chat_conversation_parties`, nullable `chat_messages.conversation_id` (NULL = the
     room). **A private row is stored with the column's restrictive `audience` (`organizers`) and `relay_state = 'local'`, not with `all`**:
     a v7 build run on this database after a rollback therefore never serves it to a member and never pulls it for the relay, and any
     `audience = 'all'` query not converted fails safe. It is not a full rollback guarantee: that build's organizer shortcut would still
     serve a private row's text to an organizer, so a rollback past v8 while private rows exist is an organizer-visible exposure for the
     release's regression plan to name. The conversation id, not the audience, decides who reads it.
   - **One read rule**, `readRule` in `server/trip-chat.js`, SQL, bound per request with `@organizer`, `@viewer`, `@priv`. Every list, count,
     cursor, `/read` clamp, quote, nonce replay, reply-original check and the file route is built from it. A row with no conversation is read
     as before (the unknown-audience-is-organizers-only rule of the room is unchanged and still pinned by `trip-chat.test.js`); a row with a
     conversation is read by its parties who are still on the trip, never through the organizer shortcut. A row whose conversation cannot be
     resolved (no such conversation, none of its parties, an id that is not an integer) is its member author's alone (AC-4 is read as "a row that
     claims to be private and cannot be resolved", not as a change to the room's rows). Off or unknown switch: no private row is read by anybody.
   - A person removed from the trip reads nothing private even with a session issued before (`users.removed_at` is part of the rule: removal does
     not revoke a session); her messages stay for the others, and she is still named among the parties.
   - Routes: see Contracts. A send naming a conversation the caller is not a party of, one that does not exist, and the switch off are the same
     404; a private message carries no `location` (S3's open question) and its photo's album caption is empty (the words stay private, D-6).
   - AC-21: a reply to a private message must be in the same conversation (`reply_audience_wider` otherwise); a non-party gets `invalid_reply_to`,
     the answer for a message that does not exist; a quote is built only for a viewer who may read the original AND only inside the original's own
     conversation. The relay's `/pending`, `/ack`, `/state`, `/media` and the companion's `reply_to_seq` see no private row, and `companionQuoteOf`
     asks as nobody.
   - Known limit, for the boundary review: `seq` and `change_seq` are the room's one counter, so a member who is not a party sees gaps where
     private rows are and the `chat` revision moves for them (the stream carries only that bare number, AC-6). That follows from "one table"
     (D-1) and from the existing organizers-only rows; hiding it would need a counter per viewer.
2. **S2 People sheet, the composer's audience and the marked messages** in `trip-web`; people-only conversations
   work end to end.
   **Built (2026-12-23), what was decided:** browser only (no server, relay or shared change); behind `web_chat_private`, read with `featureOn` (only
   the literal `true`). Off: the people row stays the `aria-hidden` decoration it was, no call is made to a private route, and a private row still in the
   browser's memory is neither drawn nor shown on the peek card (AC-1, browser half). On:
   - **The people row is a button** (`aria-haspopup="dialog"`) opening the **people sheet** (`chat-private.tsx`): a dialog inside the chat's own panel
     (the page's touch lock lets a touch through only there), the companion by the trip's bot name and every participant but the member, each a real
     checkbox, all ticked at first (or as the current audience when one is set), Tab kept inside, Escape closing it before the settings panel, a
     reply or the dock, and focus back on the button. Everyone ticked is the room (no call). Otherwise the browser sends the others only (never the
     member) and `with_bot` to `POST /conversations`, and the audience is the **conversation object the site answers**: the browser never builds or infers one
     (a send names exactly its `id`; a served row's `conversation_id` is the only other source, for a reply). Nobody ticked cannot be confirmed; a 400
     `invalid_parties`, a 404 or 409 and a network failure are said in words. Below the list, the member's own conversations from `GET /conversations`
     in the site's order; choosing one sets the audience to the listed object. The sheet says in words that organizers see that a conversation exists
     and who is in it, not what it says (D-2).
   - **The composer** shows "To: Maya, Chang" with a lock, a violet tint and "Back to everyone" (one tap) while the audience is private; the box points at
     it for a screen reader, and a change of audience is announced. A send carries `conversation_id` (and no `location`: the site refuses one, so none is
     taken). `addressed`: companion alone, always true and no "Ask" switch (D11, a direct chat); people and companion, the "Ask" switch as in the room;
     without the companion, false and no switch (D-3). The conversation id is kept in the outbox record across a reload, as `reply_to_seq` is (the
     composer's own pending words are never stored, as before); a stored id that is not a positive whole number is dropped and never posted, so it can
     never become the room's. A pending private message is marked private (lock, names) and a row of mine settles it only inside the same conversation.
     A private send the site refuses (404, or 409 `private_chats_off` once S5 ships) is its own failure with Remove only: never "try again", never to the room.
   - **The thread** shows each private row in time order with the room's, marked with a lock, "Only you, <names>" (Hebrew "פרטית: <names>", each name in
     its own bidi island) and the mockup's violet dashed tint; a room row is unchanged. A row that claims to be private without a resolvable conversation
     is drawn private with no names and cannot be replied to or become an audience. The peek card shows a private message with a lock, only from the rows
     as served.
   - **Reply (D-7, AC-21), the rule chosen:** a reply to a private message sets that message's conversation (taken from the served row), with no visit to
     the sheet. **A room message is not replied to from inside a private conversation** (owner, 2026-12-24: "People on the private chat can see the
     public chat messages (different color) but in order to reply they need to switch to the public chat"): the swipe or the reply button on a room
     message, while a private audience is set, starts no reply and changes nothing; it says "To reply to a message for everyone, tap “Back to everyone”
     first", on the screen and to a screen reader. After "Back to everyone" the same message is replied to as in the room. (This replaces the first
     build's rule, in which such a reply switched to everyone by itself.) Choosing another audience in the sheet, or "Back to everyone", ends a reply
     in progress.
   - **Files (owner's change, 2026-12-23, replaces the brief's notice):** files and photos in a private conversation stay private in the chat, seen only
     by its parties; a photo reaches the trip album **only when the sender chooses to share it, never automatically** ("only when the sender chooses to
     share it"). So S2 shows no notice that files are seen by everyone, and the sheet makes no claim about files. **Attaching is closed while the audience
     is private**: the "+" stays in the page and reachable (`aria-disabled`, not `disabled`) with the name "Files can't be sent in a private conversation
     yet" and does nothing; files already in the box hold the send, with a line saying to remove them. **This amends D-6 and AC-5, which still read as
     the older decision above; they are left as written for the doc-keeper.** S4 builds the new file rule, the sender's choice to share a photo to the
     album, and the narrowing of S1's `GET /attachments/:id` (which today serves a private message's file to every member).
   - Not built, on purpose: the mockup's "who sees this message" panel on tapping a lock (not in S2's scope; the names are already on each message);
     any "the companion will not answer" copy (the switch stays off on every live trip until S3).
   - Tests: `trip-web/src/chat-private.test.tsx` (31: the switch, the sheet, confirming, the audience line, files closed, marked rows, the peek card, reply
     rules, a refused send, Hebrew), `chat-api.test.ts` (the closed shapes and the request bodies), `chat-room-outbox.test.tsx` (the conversation across a
     reload, a malformed id dropped, a refused private send, settling inside the conversation). The browser-to-site check, three members against the real
     server, is in the S2 handover: the member who is not a party gets no private row, no count and a 404 on a send; the parties do.
3. **S3 Relay and companion sessions**: `/pending` and the reply route carry the conversation; one session per
   conversation; Bot behavior rules. Boundary review here, through the runtime gateway.
   **S3 built (2026-12-24), what was decided:** the switch `web_chat_private` gains the `relay` surface (`shared/feature-switches.js`; the worker's
   `feature_block.py` mirrors names and member-visibility only and already lists the switch, so it needs no change). Still off by default. Release
   order: control plane (relay) first, then the trip's site, then the switch. **Owner's amendment (2026-12-23), D-6 changed:** in the chat, files
   and photos stay private to the parties, and a photo reaches the trip album only when the sender chooses to share it. S3 builds none of it (files are
   S4): a private row's files and location are not served to the relay, `/media` still refuses a private row's file, and the relay posts no picture
   (a map) into a conversation (a fixed log word says so). Where D-6 and AC-5 above still read "shown to the whole group", they are the older decision.
   - **Site, `/pending`** (`server/trip-chat.js`): a private row is served only while the switch is on, only for a conversation that HAS the companion
     (AC-9), only a party's own row and only while its author is on the trip. It is served under `sender` (the username) and NEVER `author`, with
     `conversation_id`, `parties` (the people's display names, those still on the trip) and `with_bot: true`: a relay from before S3 reads `author` as the
     key of a room row, finds none and drops the row, so it cannot take a private message for a room turn (the two-clocks guard). Its quote (`reply_to`)
     is built inside its own conversation only; a room row never quotes a private one. `/ack`, `/state` and the expiry sweep cover a private row under the
     same conditions; the picture route still knows the room's rows only.
   - **Site, who is addressed:** the CONVERSATION decides, never the body. A companion-only conversation is forced `addressed = 1` and `pending`
     (AC-7, D11). A conversation without the companion is forced `addressed = 0` and `local`, and is never served (AC-9, D-3). With people and the
     companion the member's own Ask switch counts and the room's Bot behavior (default, judge, quiet) applies, as in the room (AC-8).
   - **Site, the reply binding (AC-11):** `POST .../messages` takes `conversation_id` beside `reply_to_seq`. The turn the reply names decides: a private
     turn must be answered with its own conversation, a room turn with none, and a conversation with no turn is refused. Every other case is one answer,
     409 `conversation_refused`, and writes nothing: a mismatch, a private turn answered with no conversation, an unknown conversation or one the switch
     is off for, a conversation with no companion, a turn whose author left the trip. It is decided before the retry answer, so a retry under another
     conversation is refused too. The row keeps the column's restrictive `audience` and does not clear the room's status line. `PATCH /messages/:seq`
     takes `conversation_id` and is scoped to it (S1 boundary review carry-forward): a row in another conversation, a private row edited with none, a
     room row edited with one, or the switch off are the same 404. `/images` takes no conversation and does not know a private turn. `lastUsedStmt` (S1)
     counts only a party's rows and the companion's.
   - **Relay, one session per conversation** (`relay/web/poller.ts`, `relay/web/private-scope.ts`): the room's wire is `chat_type: "group"`,
     `thread_id: "room"`; a conversation's is the same with `thread_id: "conv-<id>"`. Hermes keys a group session by
     `<profile>:telegram:group:<chat_id>:<thread_id>` (`build_session_key`, gateway/session.py, a thread being shared by every sender): run on 2026-12-24
     with Hermes's own builder (checkout `4097709b`), the room and two conversations give `...@r:room`, `...@r:conv-1` and `...@r:conv-2`, the same for
     two senders. No colon in the thread: the key is joined and read back on ":" (`_parse_session_key`, run.py). `chat_type` stays `group` for
     companion-only too, because `dm` is where organizer-only actions are granted and D-5 forbids that.
   - **Relay, what is kept apart:** the gate's overheard lines are held per chat and every session of a trip shares one chat id, so a conversation's
     lines live under their own key (`ScopedGroupContext`): what a conversation overheard never reaches the room's next turn, nor the room's chatter
     its own. The gate's chat-wide windows (the "?" reply window and the per-person conversation window) are the room's: a private turn
     (`conversationScoped`) neither consumes the first nor opens the second. Each private turn begins with ONE line naming the people in it
     (`[private conversation: only Maya and you are in it ...]`, built by the relay from display names that carry no bracket or control character); it
     also says the words are not to be repeated in the group, another conversation or a message sent or scheduled later.
   - **Relay, the answer is bound by the turn it answers** (`relay/web/outbound.ts`): the relay records each queued turn's conversation (bounded). An
     answer's turn is the id Hermes named, else the turn in flight (one at a time per trip, in the room's one slot, which private turns share), else the
     last ROOM turn: never the last private one, so a message the room's session starts later does not land in a conversation or name a private row. A
     turn the relay never queued is unknown, not "the room". Every part of a long answer and every edit carries the conversation; a private answer never
     strips its turn and retries (the room's cosmetic `reply_to_not_found` retry stays for room answers). A refused answer is the error word
     `PRIVATE_CONVERSATION_REFUSED`, so the model can tell the member.
     **Follow-up after the boundary review of PR #936 (binding after the first send):** the thread Hermes sets is the session's claim and decides
     which session a send is from. A conversation's turn stays OPEN for the turn hold (120 s) after it was forwarded and again after each message bound
     to it, so a second message (a progress line, then the answer) still lands in its conversation after the first send freed the room's slot, even while
     another turn is in flight; after the window a `conv-N` send that matches no turn of that conversation is refused. A send releases ONLY the turn it
     was bound to: a message from the room's session (`room`) while a private turn is in flight goes to the room and does not end that turn, and a
     send with NO thread while a private turn is in flight (or after one, with nothing in flight) is REFUSED, never placed in the conversation and never
     in the room, because it cannot be shown to be either's. A send claiming another conversation than the turn in flight is refused and releases nothing.
   - **Fail safe, at the relay:** a private row is delivered to nobody, and logged by reason and never by text, when the switch is off or unreadable (or
     the relay is wired with no reader for it, said once), when the row is not exactly the served shape (no companion, a bad id, no names, a writer who is
     not among them), or when the switch goes off before the turn is built. A row the relay cannot place is let go as `expired`.
   - **Tools that speak, what was done:** Hermes puts the session's thread in an outbound send's `metadata.thread_id`. The relay now reads it
     (`SendAction.threadId`) as a hint that can only restrict. A send that says it comes from conversation N must answer a turn of conversation N; one
     that answers no turn (a scheduled message, a reminder, a message to the group started later) is REFUSED with `PRIVATE_SESSION_SEND_REFUSED`, a tool
     error the companion can relay, and nothing is written. **Not covered, and not coverable from the relay:** Hermes's `send_message` tool takes
     its thread from the TARGET the model writes, not from the session it runs in. A `conv-*` session can therefore address `<chat>:room`, or a target
     with no thread, and the send arrives as the room's (or as a send with no thread) with no marker of the session it came from; it can equally address
     the trip's Telegram group or WhatsApp chat, which carry another chat id. A scheduled job (`cronjob`) whose delivery carries no thread is the same. The
     relay cannot tell any of these from the room's own session. **The closing rule is on the companion's side, in two layers, and it is a RELEASE CONDITION:
     the `web_chat_private` switch is not turned on for any trip until both layers are on that trip's companion and the live check below has been done.**
     **Built (2026-12-24, follow-up to S3, `profile-templates/familytrip-companion/` and `.agents/hermes-plugins/private-conversation-guard/`):**
     (1) the SOUL's section "In a private conversation on the website, nothing leaves it", keyed on the line the relay puts at the head of every private
     turn (`[private conversation: ...`, `privateLine`): no send elsewhere, no scheduled message, reminder or briefing created or changed, no group update,
     daily message or reply for the room, nothing said there repeated anywhere; asked, it says plainly that this is not available in a private conversation
     and that it can be done once they ask again in the chat for everyone ("Back to everyone"). The room may flow into a private conversation, never the
     reverse (owner decision 4). The two SOUL rules it outranks (where a scheduled message goes, mirroring a group update) point at it.
     (2) A Hermes plugin, `hermes-private-conversation-guard`, listed in `hermes-plugins.txt` so `companion-install-host.sh` installs and enables it like the
     session-reset plugin. On Hermes's `pre_tool_call` it vetoes, in a turn whose session thread is `conv-<id>` (read from the session context; the session
     key's last part is the second source), `cronjob_manage` for every action but `list`, `send_message` likewise, and the trip connection's
     `publish_companion_group_update`, `publish_daily_message` and `publish_companion_reply`, with a message the companion can relay. Anything it cannot read is
     allowed (the relay still refuses at delivery, and a guard that raises makes Hermes veto every tool). **Found while building it:** at the pinned Hermes
     revision `4097709b0c` (the repo's `BASE_REV`; the four patches in `control-plane/deployment/hermes-patches/` do not touch the hook) `send_message` is
     deliberately NOT a model tool, so the `<chat>:room` gap above is closed there by the model having no such tool; the scheduler and the trip connection's
     publishing tools are the real roads out, and the guard names `send_message` only so a later revision does not bring the gap back.
     **Tests:** `tests/scripts/test_private_conversation_guard.py` (digest, static read, the decision, the installer, and the veto through Hermes's own dispatch
     with the session variables bound as the gateway binds them, including from the worker thread a tool runs on) and
     `profile-templates/familytrip-companion/tests/test_template.py::test_soul_keeps_a_private_web_conversation_inside_itself`.
     **Not done, and what the release condition still waits for:** the live AC-10 check with a real companion on a test trip, in a `conv-*` conversation:
     ask it to schedule a message, to send one to the Telegram group and to publish a daily message, and see each refused in plain words with nothing
     written; then the same asks in the room, which must still work. Before that, on the VM: the companion's install re-run and its gateway restarted
     (the plugin reaches a companion only then), and `hermes plugins list` for that profile showing `hermes-private-conversation-guard` enabled. Not
     confirmed from this repo: the Hermes revision the VM image actually runs (`BASE_REV` is what the repo builds from; `hermes-image-check.sh` compares the patch set, not the base); a delegated
     child's access to the connection's publishing tools; the MCP tool names when a connection's name makes `mcp__<connection>__<tool>` longer than 64
     characters (Hermes then adds a hash and the guard's by-name match misses; every trip's connection is `trip-mcp` today).
   - **Working state:** the three dots are drawn by the browser from the row's own `delivered` state, which only a party is served (the read rule), so
     they reach the parties alone and nothing in the browser changes. The room's status line ("the companion is checking") is room-wide and every
     member reads it, and `typing` has no reader: a private turn sets neither, so a non-party sees nothing and a party sees the dots only. A
     per-conversation status line would need a conversation id on `/status` and a place on the site to keep it.
   - **Not done, on purpose:** the room's recent messages as read-only context for a private session and the memory rule (D-4, S4); files and the album
     (S4); the organizer view and the trip setting (S5). A conversation's turns share the room's one turn slot, so a private turn can wait behind a
     room turn (at most the hold, 120 s).
   - **Needs a change outside this slice's paths, released with it:** the runtime gateway's `CHAT_ROUTES` (`control-plane/runtime-gateway/server.js`)
     names the body fields of each relay route and answers any other with 400. `messages` and `edit` must each add `conversation_id`. Until then a
     private answer is refused at the gateway and posted nowhere (tested against a fake site that behaves as that gateway does).
   - Tests: `tests/trip-chat-private-relay.test.js` (site), `control-plane/api/test/web-chat-private-relay.test.ts` (relay), and the amended
     `tests/trip-chat-private.test.js`. The live AC-10 check with a real companion on a test trip is the manager's, after merge.
4. **S4 Files and memory**: S4a files and the sender's choice to share a photo (built); S4b the companion receiving a
   private file and the memory rule (D-4).
   **S4a built (2026-12-24), what was decided** (the owner's amendment of 2026-12-23: "on the chat they stay private but they might be uploaded to
   the trip album which is available to all the trip members"; asked whether a private photo goes to the album on its own: "only when the sender
   chooses to share it"):
   - Site (`server/trip-chat.js`): `GET /attachments/:id` serves a private message's file by `readRule`, the rule its words use, so only its parties (still on
     the trip) read it; a non-party, an organizer who is not a party, the switch off and a removed person get the answer for a file that does not exist
     (404 `not_found`; no session is 401 from the route's guard). The uploader's own unclaimed upload stays the uploader's. S1's separate "files are every
     member's" rule and its neutral filename are gone. A private message's files are NOT told to the album on send; a room message's still are.
   - The sender's choice: `POST /attachments/:id/share-to-album`, member routes only (the agent key is refused). It is for the AUTHOR of a private message
     and a photo (an image) it holds. It adds the photo to the trip album the way a room photo is added (the same hard link, through the same album gate,
     under the sender's name) with an EMPTY caption: the words stay private. 200 `{id, in_album: true}`, also when it already was (idempotent). 404 for a
     file the caller may not read, one that does not exist, an unclaimed one, the switch off, or a sender who left the trip (one answer). 403 `not_author`
     (a party who is not the sender). 409 `not_private` (a room photo), `not_a_photo`, and `not_added_to_album` (the album did not take it:
     `chat_photos_to_album` is off, the same image is already there, or the file is too large; nothing is marked). The organizer's automatic saving
     does not stop a share (owner, 2026-12-25: it is about photos going in on their own; a share is the sender's choice). The change moves the
     message's `change_seq` so an open browser refetches it. Sharing widens the album, not the chat: the file route still answers a non-party as above.
   - The mark: a private row's attachment descriptor carries `in_album: true` once the album holds the photo, read from the album's own row
     (`photos.source_ref = web:<attachment id>`); there is no chat schema change. A room photo's descriptor keeps its shape. "Unshare" is not offered: the
     album's own delete removes the album's name, the chat keeps its file, and the row stops saying it is in the album (it can be shared again).
   - A private row with no words (files alone) is not a turn for the companion: stored `addressed = 0`, `relay_state = 'local'`, and never served by
     `/pending`. A private row with words and a photo is a turn; the companion gets the words, no file.
   - Browser: attaching works in a private conversation (files go up and ride the message that names the conversation, no location). Under the sender's own
     private photo: "Share to the trip album" (a button, with a confirm line that everyone on the trip will see the photo, not the words; Escape and Cancel
     go back; focus follows), then "In the trip album". The other party sees the mark and no button. A conversation that has the companion says, while a
     file is in the box, that the companion cannot open files in a private conversation yet. English and Hebrew (singular, gender-neutral).
   - Decided by the owner (2026-12-25), was open: a sender's explicit share goes through even when the organizer turned automatic album saving off. A room
     photo sent while it is off still stays out of the album.
   - Not built (S4b): the companion receiving a private file (`/pending`, `/ack`, `/media`, the relay's poller, the media store) and D-4's memory rule.
   - Tests: `tests/trip-chat-private-files.test.js`, `tests/trip-chat-private.test.js`, `trip-web/src/chat-private-files.test.tsx`.
   **S4b built (2026-12-24), what was decided:**
   - Site (`server/trip-chat.js`): a private row of files alone is a turn like a room photo alone (the conversation and "Ask" decide; S4a's
     "no words, no turn" is gone). `/pending` describes a private row's files only for an addressed, pending row; `/media` serves a private file only
     for an addressed, pending, servable row (switch on, conversation with the companion, author a party still on the trip), with no position;
     `/ack`'s `read_attachments` marks them read. An unaddressed row of files alone is not served and its files are not fetchable. This supersedes the
     "no files" and "`/media` still serves no private file" lines of the S3 block and the Contracts.
   - Relay: `readRow` believes private attachments only on an addressed, pending row; the gate fetches and re-hosts them (the room's MediaStore) only
     when it forwards the turn, and the URL rides only on the `conv-N` event. The relay still posts no picture into a conversation.
   - D-4: a private turn carries, after the people line, one fenced read-only block of the room's recent lines (`relay/web/room-context.ts`: last 12,
     at most 2 h old, 300 characters each, 3000 in all; members' room lines and the companion's own room messages; never a private row; defused as the
     gate's overheard lines; none if the room is quiet). It is read, not taken: the room's overheard lines are untouched. Nothing of a private turn
     reaches the room's session, the room's block or another conversation's.
   - The trip's shared memory (`x-trip-memory.md`, `trip_log`) is not built, so there is no write to guard; whoever builds it must exclude private turns.
   - **Release condition, partly closed (guard plugin 1.3.1; `memory` and `session_search` came with 1.1.0, PR #940):** Hermes's `memory` and `session_search` are per profile, not per session.
     In a `conv-N` session the guard vetoes `memory` (no read action exists) and `session_search`; in every session a `transform_tool_result` hook
     removes `conv-*` sessions from every `session_search` result (all four shapes, unplaceable sessions dropped, fail closed). Since 1.2.0 any Hermes
     tool that is not on a short read-only list is refused in a `conv-N` session (writes are default-deny); since 1.3.0 an MCP tool runs there only if it is on an
     explicit list, and a session the guard cannot place is refused as a private one would be; 1.3.1 raises the ancestor limit and tightens the
     armed-line and scheduled-job checks. The SOUL tells the
     companion not to save or search from a private conversation. The file toolset is closed in code (Hermes patch 0005, `control-plane/deployment/hermes-patches/`, PR #941):
     `read_file`, `search_files` and `patch` no longer read the session database, `sessions/`, `logs/`, `pending/`, `backups/` or the media caches
     of the active profile, the root or sibling profiles; a search rooted at or above them is refused; the relay hand-off directory and
     `cache/scratch|generated` are readable by exact path only. **Still open until deployed:** the Hermes image rebuilt with 0005, each trip's
     companion refreshed onto guard 1.3.1 and its gateway restarted, and the live AC-10 check. A profile with a shell toolset is not covered.
     `web_chat_private` may be switched on for a trip only after all of that.
   - Browser: the S4a line "the companion can't open files in a private conversation yet" is removed; `site/modern` rebuilt.
   - Boundary review (2026-12-25) fixes: the room-context block folds every control character (FS, GS, RS, NEL and the rest) and drops format
     characters, so a room member cannot start a line of the relay's own; look-alike brackets before the relay's wording become a parenthesis; a
     member whose name reads as the companion's is shown as "a member"; the gate's own defusing also splits on FS, GS and RS. A private photo goes
     to the relay with no position whatever its owner's setting (`servedImage`'s `strip`); a room photo is unchanged (D7).
   - Deploy order: relay (control plane) before trip sites.
   - Tests: `tests/trip-chat-private-files.test.js`, `tests/trip-chat-private.test.js`, `tests/trip-chat-private-relay.test.js`,
     `control-plane/api/test/web-chat-private-relay.test.ts` (39), `trip-web/src/chat-private-files.test.tsx`.
5. **S5 Organizer view, the organizer's setting and teardown**: the organizer bar at the foot of the chat lists
   that a conversation exists (D-2: the existing foldable bar, `ChatOrganizerStrip`, with a "Private
   conversations" group in the mockup's card design); the trip's "private conversations" setting on the dashboard
   (D-8); and a
   trip's teardown or archive removes private conversations with the rest of the chat (see #744).

## Acceptance criteria

- AC-1 With `web_chat_private` off or unknown, every private route answers 404, no private row is served by any
  chat route, and the people row is not a button.
- AC-2 A member opens a conversation with a set of parties; opening the same set again returns the same
  conversation. A set with somebody who is not on the trip, or with no member but the caller and no bot, is 400.
- AC-3 A message sent in a conversation is returned by the chat routes to its parties and to nobody else:
  another member's request, signed in, gets no row, no count, no quote and no preview of it. Shown as live requests
  and responses for a party, a non-party member, an organizer who is not a party and no session.
- AC-4 An unknown or missing visibility value on a row resolves to the most restrictive reading: the author only.
- AC-5 (amended 2026-12-23) A file sent with a private message is served to its parties only; anyone else gets the answer
  for a file that does not exist. The uploader's own unclaimed upload stays the uploader's.
- AC-6 The live event stream tells a non-party nothing about a private message beyond what it tells them about
  any revision of the room; the peek card and the unread badge do not count it for them.
- AC-7 A companion-only conversation: every message is delivered to the relay and answered in that conversation;
  there is no "Ask {name}" switch.
- AC-8 A conversation with people and the bot follows the room's Bot behavior (default, judge, quiet).
- AC-9 A conversation without the bot is never returned by the relay's `/pending`.
- AC-10 The companion's session for a conversation is not the room's and not another conversation's; a fact said
  in one private conversation is not available to the companion's turn in the room. Shown with a real companion
  on a test trip.
- AC-11 The site refuses a companion reply whose conversation differs from its turn's, and one with no
  conversation for a private turn; nothing is written to the room.
- AC-12 (amended 2026-12-23) A photo sent in a private conversation appears in the trip's shared photos only when its sender
  shares it, with no caption.
- AC-13 A person removed from the trip can no longer read a conversation they were in; the others still can, with
  that person's messages in place.
- AC-14 Hebrew and English, right-to-left correct; the people sheet works by keyboard and is announced by a
  screen reader; Hebrew copy follows the singular, gender-neutral rule.
- AC-15 Teardown and archive of a trip treat private conversations as they treat the room's messages.
- AC-16 (D-1) The room's thread shows a party the room's messages and their private ones in time order, each
  private one with the lock, the names and the tint; the composer names its audience whenever it is not everyone.
- AC-17 (D-2) An organizer who is not a party is served, for each conversation, its parties, its start and its
  last use, and nothing else: no text, no quote, no file name. A member who is neither is served nothing. The
  organizer bar at the foot of the chat shows them as a group of cards (lock, names, started, last used) that
  folds with the rest of the bar.
- AC-22 (D-8) The trip's page in the dashboard has a "Private conversations in the trip chat" setting for an
  organizer, on unless set off. A member cannot change it (403). With it off: the people row is not a button,
  opening a conversation and sending a private message are refused (409, `private_chats_off`), the parties still
  read what exists, each such conversation says it was closed by the organizer, and the room works as before.
  On again: they reopen. The setting changes no switch and no other trip.
- AC-18 (D-4) In a private conversation the companion is given the room's recent messages as read-only context; nothing of a private
  turn reaches the room's session or the trip's shared memory (when that is built), and Hermes's profile-wide memory and session search do not
  carry it there (the S4b release condition).
- AC-19 (D-5) A change the member may not make in the room is refused the same way from a private conversation.
- AC-20 (D-7) Swiping a message, or its reply button, starts a reply; the sent message shows the quote and jumps
  to the original; the reply button is reachable by keyboard and announced; the swipe follows the reading
  direction in Hebrew.
- AC-21 (D-7) A reply to a private message is for that message's parties. The site refuses a reply whose
  audience is wider than the quoted message's, and serves a quote only to a viewer who may read the original
  (others get the reply, if it is theirs to read, with no quote).

## Contracts

As built in S1 (the browser's and the relay's parts are S2 and S3 and are still as expected):

- **Schema** (site SQLite, chat schema v8, `-- rollback: compatible`): `chat_conversations` (`id`, `party_key` unique: the sorted usernames as
  JSON plus `+bot` when the companion is one, `with_bot`, `created_by`, `created_at`), `chat_conversation_parties` (`conversation_id`,
  `username`, primary key on both), `chat_messages.conversation_id` (nullable; null is the room; no default, check or foreign key),
  `chat_messages.reply_to_seq` for a member's reply (D-7; v7, built in S0). A private row has `audience = 'organizers'` (the column's
  default, see S1 above) and a conversation id; the existing `organizers` rows are untouched. Per-viewer unread is the existing
  `chat_read_state` cursor counted through the read rule, so it never counts a row the viewer cannot read. Neither new table is on the live-update
  map: only a message moves the `chat` revision.
- **Member routes** under `/api/chat` (`authRequired`, agent key refused, `web_chat` on, then the `web_chat_private` switch: off is 404 `not_found`):
  - `POST /conversations {parties: [username], with_bot?: boolean}` open or find. The caller is always a party; `parties` names the others
    (at most 12). 201 new, 200 found; 400 `invalid_parties` (not on the trip: removed, the guest login, a secondary organizer's; not a list
    of names; nobody else and no companion; an unknown key or a non-boolean `with_bot`); 403 `not_a_member` for a caller who is not on the trip.
    Answer: `{ id, parties: [{ username, name, name_en }], with_bot, started_at, last_used_at }`.
  - `GET /conversations` mine, most recently used first: `{ conversations: [...] }`.
  - `GET /conversations/:id/messages?before&limit` read in one: `{ messages, has_more, cursor, conversation }`; one 404 for a conversation that is
    not there and one the caller is not a party of.
  - `POST /messages {conversation_id, ...}` send to one (the rest of the body as for the room; 404 as above; no `location`; stored with
    `relay_state = 'local'`).
  - `GET /organizer/conversations` (an organizer's own check inside the route; 403 `organizer_only` for a member) every conversation as the
    list above, newest use first, at most 200: parties, `started_at`, `last_used_at`, `with_bot`, and nothing else (AC-17).
  - The room's routes keep their shape. A private row is served on `/messages` and `/changes` to its parties only, in time order with the
    room's, marked `private: true` with `conversation_id`, `parties` (`{ username, name, name_en }`) and `with_bot`, and without `audience`;
    a room row carries none of these keys.
- **Files**: `GET /attachments/:id` serves a private message's file to its parties only (the read rule its words use);
  `POST /attachments/:id/share-to-album` is the sender's choice (see the S4a block). The uploader's unclaimed upload stays the uploader's.
- **Relay routes** (exchange key only), as built in S3: `/pending` serves a private row only for a conversation with the companion, under `sender`
  (never `author`), with `conversation_id`, `parties` (display names) and `with_bot: true`, no files and no location; `/ack`, `/state` and the expiry
  sweep cover it; `/media` still serves no private file (S4). The companion's `POST /messages` and `PATCH /messages/:seq` take `conversation_id`, bound by
  the site to the turn (409 `conversation_refused`, nothing written, otherwise). The runtime gateway's `CHAT_ROUTES` passes `conversation_id` on those two
  routes only.
- **Relay**: `relay/web/poller.ts`, `rooms.ts`, `outbound.ts`, `client.ts`, `private-scope.ts`: one Hermes session per conversation (thread
  `conv-<id>`), the people line, the reply binding (S3 block above).
- **Switch**: `web_chat_private` in `shared/feature-switches.js` (surfaces `site` and `relay` since S3) and its worker mirror (`feature_block.py`),
  member-visible, off by default.
- **Files expected to change** in the later slices: `trip-web/src/ChatDock.tsx` and a new people-sheet module, `trip-web/src/chat-api.ts`,
  `control-plane/api/src/relay/web/*`, the companion profile template (how it is told who is in the conversation), the tests beside each.

## Non-goals

- End-to-end encryption. Messages are stored on the trip's site like the room's; the operator's access is as it
  is today.
- Private conversations on Telegram or WhatsApp, or mirroring to them.
- Naming a conversation, changing its parties, leaving it, or deleting messages.
- A separate screen or thread per conversation (D-1 chose the room's one thread).
- Reactions, forwarding, or replying across trips.
- Read receipts and "seen by".
- Any change to the room's own behaviour when the switch is off.

## Security and boundary notes

- The read rule is the feature. It is one function used by every route that returns a row, a count, a file or a
  preview, and it fails to "author only".
- Organizers do not read private rows (D-2): today's `@organizer = 1` shortcut must not reach them, and the list
  an organizer is served carries no text. One thread for everything (D-1) makes the read rule the only wall: a
  private row and a room row leave the same route.
- A quote is content: it is served by the same read rule as the message it quotes (AC-21).
- The companion is a party with a memory. AC-10 and AC-11 are the tests that the privacy holds outside the site.
- Boundary review with live request and response evidence after S1 and after S3.
- A regression plan before the release that carries it: it changes a relay path used by every `web_chat` trip.

## Test plan

- Site: route tests for AC-1 to AC-6, AC-13, AC-15, AC-17, AC-19 and AC-21 written first, including the fail-safe row.
- Relay: unit tests for the session key and the reply binding; a refused reply writes nothing.
- Web: the people sheet, the composer's audience, the marked messages, reply and its quote, the share action, the
  counts; RTL and keyboard.
- Live, on a test trip with a real companion: AC-7 to AC-12 and AC-18, with three members signed in side by side.

## Open questions

- Where the D-8 setting is stored and how the dashboard reaches the site (the chat's own state on the site,
  written by the control plane through the runtime gateway, as other per-trip settings are): fixed in S5's brief.
- How a member is told that a private conversation was opened with them when the chat is closed (the badge
  alone, or a line in the peek card).
- Whether the phone's location (D9) may ride a private addressed message as it rides one in the room. Proposed:
  yes, same rule.
- Whether the daily message and other system messages can ever target a private conversation. Proposed: no.
