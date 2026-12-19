# Private conversations inside the trip's web chat

Status: draft (2026-12-19), not approved. Six decisions wait for Dror (see "Decisions needed") · Issue: to file with this draft · Track: companion · Size: L (five slices) · Tier: High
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
- Unticking people and confirming opens the private conversation of who is left plus the member. The header says
  who is in it ("Private: you, Maya, Chang"), the thread shows only that conversation's messages, and the composer
  sends to it. A clear "Back to everyone" returns to the room. (Decision 1: a separate thread, not private
  messages mixed into the room's thread.)
- Only the parties of a private conversation can read its messages, its files, its link previews and its typing
  state. This is decided by the site for each request, never by the browser.
- The companion answers inside the conversation it was asked in, and its answer has the same parties. It never
  quotes or uses a private conversation in the room or in another conversation (see "The companion").
- A photo or file sent in a private conversation is delivered there. A **photo** is also added to the trip's
  shared photos, where every member sees it (the owner's decision). The composer says so before the first photo
  of a conversation is sent: "Photos you send here are added to the trip's photos."
- A member sees their private conversations listed in the people sheet, most recent first, each with its own
  unread count. The floating button's badge counts the room and the member's own conversations. The peek card
  shows a private message only to its parties.
- Each party sees a small lock and the names on the conversation, so nobody mistakes it for the room.
- Parties are fixed. Adding or removing someone is a different conversation with its own history; a person who
  joins the trip later sees no earlier private conversation. A person removed from the trip loses access; what
  they wrote stays for the others (owner's rule, 2026-12-06).
- Bot behavior (D11): a companion-only conversation is a direct chat, so every message is answered and there is no
  "Ask {name}" switch. A conversation with other people in it follows the room's Bot behavior and has the switch.
  A conversation without the bot is never sent to the relay at all.
- It ships switched off (`web_chat_private`, member-visible so the browser knows whether to make the people row a
  button; only the literal `true` turns it on). With the switch off, every route below refuses and no private row
  is served.

## Decisions needed (Dror)

The recommended answer is first in each.

1. **Where private messages show.** (a) A separate thread per conversation, reached from the people sheet
   (recommended: a message cannot go to the wrong people by mistake). (b) Mixed into the room's thread with a lock
   and the names on each message.
2. **Do organizers read private conversations they are not in?** (a) No: "only the participants and companion
   will see" (recommended, it is what was asked; the sheet says so). (b) Yes, as they read everything else today.
   Trips with children are the case for (b). Whichever is chosen is said in the people sheet, in words.
3. **Can the bot be unticked?** (a) Yes: people only, the companion never receives it (recommended).
   (b) No: the companion is in every conversation.
4. **What the companion keeps from a private conversation.** (a) It remembers it inside that conversation only;
   nothing goes into the trip's shared memory (`x-trip-memory.md`) (recommended). (b) Facts may go into the trip's
   memory, marked private to those people.
5. **What the companion may do from a private conversation.** (a) Anything it may do in the room; a change to the
   plan or a booking is visible to everyone, and the reply says so (recommended). (b) Read-only: questions and
   advice, no changes.
6. **Photos.** Confirm: every photo sent in a private conversation is added to the shared trip photos, with the
   notice above, and other files (a PDF) stay private to the conversation.

## The companion

This is the part that decides whether the feature is private in fact.

- **One session per conversation.** The relay gives each private conversation its own companion session, keyed by
  the trip, the room and the conversation's id. The room's shared session never receives a private row, and a
  private session never receives the room's rows as its own turns.
- **The reply is bound to the conversation by the site, not by the companion.** The relay posts the companion's
  answer with the conversation id of the turn it answers. The site refuses a reply whose conversation does not
  match its turn's. A reply with no conversation, to a private turn, is refused: it can never fall into the room.
- **Memory** follows decision 4. With (a), the trip-memory writer is not called for a private turn.
- **Tools that speak** (a message to the group, a scheduled message, a reminder) started from a private
  conversation are addressed to that conversation or refused; they are never sent to the room, Telegram or
  WhatsApp from there without the member saying so in words.
- **The people in it** are given to the companion by name for each turn, so it knows whom it is talking to.
- **Fail safe.** Anything the relay or the site cannot place (an unknown conversation id, a conversation the
  switch is off for, a party list that does not match) is not delivered to anyone and is logged without its text.

## Slices

1. **S1 Site model and visibility.** Tables, the read rule, routes to open and list conversations, send and read
   in one; unread per viewer. No UI, no companion. Boundary review here.
2. **S2 People sheet and private thread** in `trip-web`, people-only conversations work end to end.
3. **S3 Relay and companion sessions**: `/pending` and the reply route carry the conversation; one session per
   conversation; Bot behavior rules. Boundary review here, through the runtime gateway.
4. **S4 Photos, files, memory**: photos to the shared trip photos with the notice; the memory rule of decision 4.
5. **S5 Organizer view and teardown**: what the organizer strip shows (nothing private under decision 2a), and a
   trip's teardown or archive removes private conversations with the rest of the chat (see #744).

## Acceptance criteria

- AC-1 With `web_chat_private` off or unknown, every private route answers 404, no private row is served by any
  chat route, and the people row is not a button.
- AC-2 A member opens a conversation with a set of parties; opening the same set again returns the same
  conversation. A set with somebody who is not on the trip, or with no member but the caller and no bot, is 400.
- AC-3 A message sent in a conversation is returned by the chat routes to its parties and to nobody else:
  another member's request, signed in, gets no row, no count, no file and no preview of it. Shown as live requests
  and responses for a party, a non-party member, an organizer who is not a party (per decision 2) and no session.
- AC-4 An unknown or missing visibility value on a row resolves to the most restrictive reading: the author only.
- AC-5 A file in a private message is served to the parties only; the uploader's own unclaimed upload stays the
  uploader's.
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
- AC-12 A photo sent in a private conversation appears in the trip's shared photos for every member, and the
  notice was shown before the first one. A non-photo file does not.
- AC-13 A person removed from the trip can no longer read a conversation they were in; the others still can, with
  that person's messages in place.
- AC-14 Hebrew and English, right-to-left correct; the people sheet works by keyboard and is announced by a
  screen reader; Hebrew copy follows the singular, gender-neutral rule.
- AC-15 Teardown and archive of a trip treat private conversations as they treat the room's messages.

## Contracts

To be fixed when the decisions are in. The shape expected:

- **Schema** (site SQLite, chat schema next version, `-- rollback: compatible`): `chat_conversations`
  (`id`, `party_key` unique: the sorted parties, `with_bot`, `created_by`, `created_at`),
  `chat_conversation_parties` (`conversation_id`, `username`), and `chat_messages.conversation_id` (nullable;
  null is the room). `audience` gains no new value: a private row is read by its party list, and the existing
  `organizers` rows are untouched. Per-viewer read state for unread counts.
- **Member routes** under `/api/chat` (`authRequired`): open or find a conversation by its parties, list mine,
  read and send in one. The existing room routes do not change shape.
- **Relay routes** (exchange key only): `/pending` rows and the reply route carry `conversation_id` and the
  parties' names; `/state` as today.
- **Relay**: `relay/web/poller.ts`, `rooms.ts`, `client.ts`: the session key and the reply binding.
- **Switch**: `web_chat_private` in `shared/feature-switches.js` and its worker mirror.
- **Files expected to change**: `server/trip-chat.js`, `shared/feature-switches.js`, `trip-web/src/ChatDock.tsx`
  and a new people-sheet module, `trip-web/src/chat-api.ts`, `control-plane/api/src/relay/web/*`, the companion
  profile template (how it is told who is in the conversation), the tests beside each.

## Non-goals

- End-to-end encryption. Messages are stored on the trip's site like the room's; the operator's access is as it
  is today.
- Private conversations on Telegram or WhatsApp, or mirroring to them.
- Naming a conversation, changing its parties, leaving it, or deleting messages.
- Read receipts and "seen by".
- Any change to the room's own behaviour when the switch is off.

## Security and boundary notes

- The read rule is the feature. It is one function used by every route that returns a row, a count, a file or a
  preview, and it fails to "author only".
- Organizer access is a product decision (2), not a default: today's `@organizer = 1` shortcut must not reach
  private rows by accident.
- The companion is a party with a memory. AC-10 and AC-11 are the tests that the privacy holds outside the site.
- Boundary review with live request and response evidence after S1 and after S3.
- A regression plan before the release that carries it: it changes a relay path used by every `web_chat` trip.

## Test plan

- Site: route tests for AC-1 to AC-6, AC-13, AC-15 written first, including the fail-safe row.
- Relay: unit tests for the session key and the reply binding; a refused reply writes nothing.
- Web: the people sheet, the private thread, the notice, the counts; RTL and keyboard.
- Live, on a test trip with a real companion: AC-7 to AC-12, with three members signed in side by side.

## Open questions

- How a member is told that a new private conversation was opened with them when the chat is closed (the badge
  alone, or a line in the peek card).
- Whether the phone's location (D9) may ride a private addressed message as it rides one in the room. Proposed:
  yes, same rule.
- Whether the daily message and other system messages can ever target a private conversation. Proposed: no.
