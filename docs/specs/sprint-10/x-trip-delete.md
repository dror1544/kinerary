# Delete a trip from the organizer dashboard: keep memories, or remove everything

Status: approved 2026-12-25 (Dror: "go ahead, build the trip delete feature"; every open question answered by Dror, 2026-12-24 and 2026-12-25, quoted under "Decisions already made") · Issue: #477, #744 (one spec for both) · Track: dashboard · Size: L, seven slices · Tier: High
Security path: yes (a new owner-only, irreversible route; a new forced command on the host; a session property that
decides who may press it; a new account-scoped read surface over trip data, by API and MCP) · Migration: yes (compatible: nullable columns, one new table) · Live-trip behaviour: no,
until the `trip_delete` switch is turned on for a trip

Builds on `scripts/teardown-trip.py` (the order), `control-plane/api/src/trip-clear.ts` (preview/execute, the archive
table, the `pg_constraint` test), `docs/specs/sprint-9/699-user-photo-library.md` (P1: nothing in a user's library is
ever deleted) and `docs/specs/sprint-9/x-web-group-chat.md` (D7 attachments, D9/D10 location). The regression
assessment on #744 (findings F1 to F10) is the risk register this spec answers.

## Problem

- **No organizer can delete a trip.** The dashboard trip page (`web/src/pages/v2/TripPageV2.tsx`) has no delete or
  archive action. `control-plane/api/src/portal.ts` has DELETE routes for links, photo connections, WhatsApp
  connections, Telegram groups, secondary organizers, site invites and members, and none for a trip.
- **The operator tool is neither an archive nor a delete.** `scripts/teardown-trip.py` refuses every trip past
  `ready_private` (`REFUSED_STATES`: "real people have used those"; there is no `--force`). For the trips it does
  take, it backs up the Hermes profile, control-plane rows and kept documents into a backup directory and moves the
  deploy directory to `retired-trips/`. It leaves the trip's own store directory (`server-data/`, uploads, chat
  attachments, avatars) where it is: "the next first-provision of the same slug wipes it, and until then it is the
  only copy of whatever the trip held."
- **The control plane's own clear refuses this case on purpose.** `trip-clear.ts` refuses any trip that was ever
  provisioned, without override, because a provisioned trip's companion-attach phase runs for minutes outside any
  database transaction (#390). Deleting a built trip needs a differently shaped capability. This spec is that
  capability.
- **Archive/revive (#459) exists for the companion only.** `control_plane_worker/gateway_reconcile.py` stops a
  companion 14 days after its trip ends (rule ARCHIVED) and starts it again for two days when somebody writes to it
  (rule REVIVED). Nothing archives a website, and nothing lets an organizer archive a trip on purpose.
- **A naive delete-all would delete photos from a person's own library** (#744 F2). `DELETE /api/photos/:id` in
  `server/server.js` calls the library's `DELETE /api/assets` with `force: true` whenever the trip has a legacy
  `IMMICH_*` key and its `photo_library` switch is off. A delete-all that loops over the site's own photo-delete
  path does the one thing the owner said must never happen.

## Decisions already made

Quoted from their sources. They are not open.

**#477, owner, 2026-10-25:**
- "**Not started / interview not finished:** simple delete — teardown of whatever was built (draft rows, interview
  session, links, bindings, any partial site)."
- "**Started or finished trip:** the organizer chooses: **Keep memories** … downloadable from the dashboard.
  Restorable later … **Remove all:** delete every trace of the trip from the site and storage (site container, NFS
  data and media, companion profile, Telegram/chat bindings, links and tokens, DNS/ingress), and the trip's
  control-plane data."
- "**Trip happening right now (today within its dates):** allowed, but only after an explicit warning that everyone
  on the trip loses the site and the assistant immediately, **and** a typed safe word (e.g. typing DELETE in a box)."
- "**Owner only**, from a full session (password or Google; not a Telegram Mini App session), confirming by typing
  the trip name (plus the safe word for a live trip)."
- "Reuse teardown-trip.py's order-sensitive steps … through the worker, not a second copy."
- "Restore must refuse a slug now taken by another trip."

**#744, owner, 2026-11-30:** "If archived data is preserved for trips memory and post trips activities and sharing
the trip to others. A user however can delete a trip and all it data away including photos kept on the trip storage
but not photos uploaded to external services."

**F1, resolved by the owner on 2026-11-30:** chat location and photo GPS are kept for albums and never stripped
(`x-web-group-chat.md` D10: "It is fine to keep location history so in the future when creating a memory album or
video to share"). That supersedes the 24-hour removal as a rule about the trip's memory. Archive keeps location
history; remove-all deletes it. See "Follow-ups" for the one bullet of D9 that still says otherwise.

**F2 is a hard rule, not a question.** Remove-all never calls a photo library's delete, whatever the `photo_library`
switch says. It never goes through the site's `DELETE /api/photos/:id`. AC-14 makes it a test.

**A new feature ships switched off** (CLAUDE.md, "Faster delivery"): the switch `trip_delete`, below.

**Owner, 2026-12-24, answering what Keep memories means:** "Keep memory allowing the owner of the trips (the account
owner) to be able to get information about previous trips, see chat history, places visited, planned locations. This
should be accessible from MCP, API and if we create a organizer companion it can know the preferences the parties you
are traveling with and can adjust tue future trips. Organizer, is allowed to fully delete or archive (to zip)
cancelled or postponed trips."

**Owner, 2026-12-24, on the container after Keep memories:** "No, the trip container should go down."

**Owner, 2026-12-24, on who:** "yes, only the owner can delete or zip". That holds for every trip, cancelled and
postponed ones included.

**Owner, 2026-12-26, on who may mark a trip cancelled or postponed:** "yes, only the owner can mark it". One person
decides, because the mark stops the companion for everyone. This replaces the earlier rule that a co-organizer could.

**Owner, 2026-12-26, on marking a trip that is running now:** the owner must confirm first ("Yes" to that question),
because the companion stops for people who are travelling. The dashboard says so and asks; the server refuses the mark
(409 `TRIP_RUNNING_CONFIRM_REQUIRED`) until the request carries `confirmRunning: true`. No typed word is needed. A trip
that has not started or has ended, a draft, and undoing or changing a mark ask nothing.

**Owner, 2026-12-25, on the grace window:** "yes, keep it 7 days". After Remove everything, or after Delete the
archive, the data is kept 7 days and then purged for good. `purge_after` is the request's close time plus 7 days. The
window is a fixed product rule, not a setting; only the by-hand staging test shortens it, through a test-only
override that refuses to load in production.

**Owner, 2026-12-25, on Kinerary's own copies:** "yes, erase the older copies too". At the purge, after the 7 days,
Remove everything (and Delete the archive) also erases Kinerary's earlier copies of the trip: `trip_clear_archives`
rows, teardown backups (including any from earlier operator teardowns of the trip) and `trip_suspension_history`.
Records that hold only ids and counts are kept: `audit_events`, the usage ledger, `assistant_events` and
`funnel_events`.

**Owner, 2026-12-25, on telling the groups:** "yes, one line to Telegram, nothing to WhatsApp". When a trip is
archived or removed, the bot posts one line in each linked Telegram group before that group's binding closes.
Nothing is sent to WhatsApp, private or group.

Read together:
- **Keep memories closes the trip for everyone**: the container, the site, its address and the companion go down, in
  teardown order. The trip's data stays in Kinerary as one archive. The account owner can read it through an owner
  memory API and an MCP surface, served from a stored copy ("The archive and the memory copy", "The owner's memory").
- **A future organizer companion is a consumer of that surface**, reading the travel party's preferences across past
  trips. The companion itself is not in this spec.
- **A cancelled or postponed trip** may be fully deleted, or archived to a zip, by its owner only. Keep memories is
  exactly that archive, so the zip is the archive's download ("Cancelled and postponed trips").

## Terms

- **Owner**: the trip's `owner` membership with dashboard access, `tripEntitlement().owner`. A co-organizer
  (secondary organizer) is not the owner.
- **Full session**: a web session signed in with the account's password or with Google. A Telegram-minted (scoped)
  session is not one. See "Who may press it" for the sessions in between.
- **Built**: the trip was ever provisioned, by `trip-clear.ts`'s `everProvisioned` predicate (its four signals,
  over-inclusive on purpose). Not built means no site, no companion and no bound chat exist or ever existed.
- **Running now**: today, in the trip's own time zone, is on or between its start and end dates. These are the
  dates the reconciler's UNDERWAY rule reads. The server decides; the browser only shows what the server said. A trip
  with no return date yet counts as running from its start date on, so it asks for the safe word.
- **Delete draft**: what a trip that is not built gets. **Keep memories** and **Remove everything**: the two choices
  a built trip gets.

## Behaviour

### Who may press it

- Only the owner, from a full session. A co-organizer, a member, a Telegram-minted session, the agent key and an
  operator key get no button. Their requests get the same 404 as a trip that does not exist, or 403
  `ACCOUNT_SIGN_IN_REQUIRED` for a Telegram-minted session ("Sign in with your password or Google to delete a trip").
- **A session records how it was signed in.** Today `web_sessions` cannot tell a password or Google sign-in from a
  session minted by an email-verification link, a password reset, a site-invite redemption or a trip password: all
  of them call `createWebSession` the same way. This spec adds `web_sessions.sign_in_method`. The delete routes
  accept only `password` (the account's own email and password) and `google`, as #477 decided ("password or
  Google"). A session from an email link, a password reset, an invite or a trip password is asked to sign in again.
  A trip password is the trip's shared password, not the account's. A session from before the column has no method
  and is asked to sign in again. That fails safe: an unknown method counts as not full.
- The server compares the typed trip name (trimmed, case-insensitive, Unicode NFC) and the safe word. A request
  without them, or with the wrong ones, changes nothing.

### Which choice a trip gets

| The trip | What the owner sees | Safe word |
|---|---|---|
| Not built | **Delete draft**: one confirmation, then the draft is gone. A confirmed interview that is not built yet gets this too (lead's choice: no site, companion or memory exists yet) | no |
| Built, not running now (also when marked cancelled or postponed) | **Keep memories** (the archive, downloadable as a zip) or **Remove everything** | no |
| Built, running now | Both choices, each after the warning that everyone on the trip loses the site and the companion now | yes, both choices |

A trip that is being built at that moment (a provision job that is not finished) cannot be deleted yet: "The trip is
being built right now. Try again in a few minutes." See "Never racing a build".

### Keep memories (archive)

The owner's answers, 2026-12-24: the data stays in Kinerary, readable by the account owner by API and MCP, and "No,
the trip container should go down".

- **The trip closes for everyone, in teardown order.** The archive's close is remove-all's close (below): pin the
  gateway off, the interviewer allowlist, the gateway, the bridge, the container and its address (ingress and DNS, or
  the host route), then the database step (codes, tokens, links, bindings, the route, the slug retired), the deploy
  directory, the profile. There are two differences. The snapshot runs first. And what remove-all would later purge
  is frozen instead, as the archive.
- **The snapshot comes first.** It runs after the container has stopped, so the site database is quiet and
  consistent. The worker makes the trip's one full copy (the archive) and, from it, the owner's readable memory copy
  ("The archive and the memory copy"). Nothing more is torn down until both are written and checked.
- **The trip moves to the owner's Archive list**, with **Download as zip**, **Bring back** and **Delete the archive**.
  The slug is retired as in remove-all, so it is free for a new trip. The owner still sees the trip through a new
  check, `archivedTripOwner`, because `tripEntitlement` hides a retired trip.
- **The owner can read it** through "The owner's memory", for as long as the archive exists.
- **Bring back** re-provisions the site from the archive and reinstalls the companion profile from the backup kept
  inside it. It refuses a slug another trip now holds (#477). It is a later slice (S7); until then the button is not
  drawn.
- **Delete the archive** is Remove everything's purge, with its grace window, applied to the archive and the memory
  copy.
- **Telegram groups get one line** before their bindings close: "This trip was moved to the archive. Its site and
  companion are closed." Nothing goes to WhatsApp (owner, 2026-12-25; AC-23).
- **Scheduled messages end** with the profile. A restored profile comes back with its cron jobs paused. *Verify in S7*
  that Hermes can pause one profile's jobs. If it cannot, they are kept in a file inside the archive instead.

### What the family loses and keeps

When a trip is archived:

| They lose | They keep |
|---|---|
| The trip site, its web chat and its album page | Their Telegram and WhatsApp groups and those groups' history, in the apps. Only the bot stops answering there |
| The companion in every chat, and its scheduled messages | Photos already copied to an outside photo library (the owner's Immich or Google Photos album). Kinerary never deletes them (P1). An Immich share link the site made lives in Immich and keeps working unless the library's owner revokes it |
| The trip connector for Claude or ChatGPT (its tokens die with the site) | Anything they downloaded or saved themselves |
| Their links and sign-in to this trip | Their Kinerary account and their other trips |

Nothing they wrote or uploaded is deleted. It is in the archive, readable by the trip's owner only. In this spec
members cannot read an archived trip. A per-person memory across trips is `x-trip-memory.md` S4, gated on #559. The
owner may share the zip with them.

On Remove everything they lose the same, and at the purge, 7 days later:

| Erased | Kept |
|---|---|
| Everything they wrote and uploaded to the trip, and Kinerary's copies of their photos | Photos in an outside photo library, and anything they saved themselves |
| Kinerary's earlier copies of the trip: earlier archives, teardown backups, suspension history | Records of ids and counts only (audit, usage, assistant and funnel events), which name no person and hold no text |
| The memory copy and the archive, when an archive is deleted | Their Kinerary account and their other trips |

### Remove everything (delete-all)

What #744 asks for: "every piece of trip data Kinerary holds, including photos on the trip's own storage". Photos
already in an external service stay there.

It runs in two phases, as #744's assessment recommended (risk-reducer 4):

1. **Close, at once.** Nobody can reach the trip any more. The site, the companion, the chats, the links and the
   address all go, in `teardown-trip.py`'s order. The bytes are kept at rest, reachable by nobody but an operator,
   until the purge date.
2. **Purge, after the grace window** (7 days, decided by the owner on 2026-12-25). A reaper deletes the bytes and the rows, reports
   what it deleted by count, and reports loudly anything it could not delete.

**The grace window is not an undo.** The close phase retires the slug, deletes the profile, clears chat addresses
and revokes links, so the trip cannot come back as it was. The window protects against two things: a purge that
fails halfway, and an owner who asks the operator for the family's data back in time. In the window an operator can
make the export (below) from the kept store and backup, or stop the purge with
`scripts/trip-deletion.py --hold <request>` (the only producer of the `held` state). Bringing a removed trip back to
life is not offered.

The dashboard shows the trip as "Being removed: everything is deleted on {date}" until the purge. That row comes from
the owner's own `trip_deletion_requests`, not through `tripEntitlement`, which hides a retired trip. After the purge
the trip is gone from the list.

- **Telegram groups bound to the trip get one line** before their binding closes, on remove-all and on archive (owner,
  2026-12-25): "This trip was removed. Its site and companion are closed." WhatsApp gets nothing: no system-started message goes to WhatsApp
  (owner, 2026-12-09, ban risk). The group itself stays the family's own.
- **Photos in a library are never touched** (P1, F2): no call of any kind goes to Immich or Google Photos. The
  album a library holds stays. Kinerary's own records of it (`trip_photo_library`, `photo_google_albums`,
  `photo_save_log`, the site's `photo_library_jobs`) are deleted at the purge.

### Delete draft

A trip that is not built is removed by the same request and phases as remove-all. Every step that finds nothing (no container, no
profile, no binding) is a no-op that says so. It has the same grace window and purge, and no safe word.

## The archive and the memory copy

The container goes down, so the owner's memory cannot read the live site. Keep memories makes two things. They are
one copy of record plus one index derived from it, not two copies.

**1. The archive: the one full copy.** It is the trip's own store directory, frozen, with what lives outside it moved
in.
- **What goes in:**
  - the store directory itself: the site database (`server-data/`), uploads with their GPS, chat attachments,
    avatars and media, and the trip config;
  - the document originals from the document store, moved into `documents/`;
  - the companion profile backup that teardown already makes (memory, sessions with their locations, cron jobs,
    skills), moved into `companion/`;
  - a `MANIFEST.json`: the trip id, the release the site ran, a file list with sizes and SHA-256s, row counts per
    table, and the time taken.
- **`.env` is removed** before freezing. Keys are never archived; a restore is given new ones.
- **Where:** on the trip store the deployment already configures for trip sites (the store root that teardown reads
  today), renamed `archived-<trip_id>`, made read-only, and never mounted by any container. It is described by its
  variable only; the place is set in `kinerary-deploy` (hard rule 6, alpha-tester data policy).
- **Who reaches it:** only the trip-container host's forced command, through three new audited verbs:
  - `freeze-store` (rename, move in, write the manifest, make read-only);
  - `export-archive` (stream it as a zip);
  - `read-archived` (one file under `server-data/uploads/` or `media/`, by a name the memory copy holds, charset-checked).
  For an LXC trip the same actions run through the provisioner's Proxmox adapter on `nfs_host_dir`.
- **What uses it:** the zip download (streamed on request; no zip is stored), photo bytes for the memory surface, a
  later Bring back, and a re-extract of the memory copy. Delete the archive purges it.

**2. The memory copy: what the owner can read.** A derived, filtered index in the control plane's database.
- **How it is made:** the trip-container host runs a one-shot container of the trip's own release image. The archive
  is mounted read-only, there is no network, and the command is `node server/memory-extract.js`. The extractor is
  site code, so it reads the site's own tables with the site's own schema.
- **What it writes:** JSON lines, one item per line, which the worker loads into `control_plane.trip_memory_items`:
  - kinds: `trip`, `person`, `need`, `place`, `plan_item`, `booking`, `moment`, `photo`, `rating`, `chat_message`,
    `log_line`, `private_conversation`;
  - per item: trip id, kind, source id, `at`, `audience`, a `payload` jsonb, and a `text` column with a Postgres
    full-text index (Hebrew and English, the `simple` configuration) for search;
  - plus a `control_plane.trip_memory_snapshots` row: trip id, made at, the archive manifest's digest,
    `allow_list_version`, item counts.
- **The allow-list is applied when the copy is made**, by `shared/memory-visibility.js`. It names the fields the
  extractor may emit per kind, as `shared/config-visibility.js` does for config. A field it does not name is not
  written. An item stricter than organizers-only, or of unknown visibility (`normalizeVisibility`), is not written at
  all. A private web-chat conversation is written as its existence only: parties, start and last use, never text.
- **Why at copy time, and a second check at read time.** At copy time is the primary rule, because then the readable
  store holds nothing the owner may not read, and a later bug in a read route cannot leak what was never stored. The
  cost: a field the owner decides to widen later is not there until the copy is made again. That is cheap and
  possible, because the full archive is kept: a re-extract is idempotent and keyed by `allow_list_version`. The read
  routes still check the owner per trip and the stored `audience` on every item, as defence in depth. They are not the
  only guard.
- **No coordinates are written.** Places come from the plan, stops, bookings and the phase or place a photo belongs
  to. GPS and `chat_locations` stay in the archive (F1: kept for albums) and are not in the memory copy.
- **Group chat text** from Telegram and WhatsApp reaches the memory copy only through the site's trip log
  (`x-trip-memory.md` S2). Text that lives only in the companion's sessions stays in the archive, unread by the
  memory surface.

## The owner's memory: API and MCP

The account owner reads their own archived trips. It is read-only, and it serves the memory copy only. It never
reads a live site and never widens what a visibility rule already hides.

**Who.** The account that held the `owner` membership with dashboard access on the trip when it was archived,
checked per trip by `archivedTripOwner` (the archive's request records the owner; the membership must still be
active). A co-organizer, a member, the agent key and an operator key get nothing. Only archived trips with a memory
copy are covered. A trip whose archive is being deleted or was purged is never covered. A live trip is read on its
own site, as today.

**API** (portal, policy `account`, full session as above, `GET` only, `cache-control: private, no-store`):
- `GET /v1/memory/trips`: the owner's trips. Per trip: id, title, destination, dates, state (active, archived,
  completed), the people (display names and roles), and counts.
- `GET /v1/memory/trips/:id/places?kind=visited|planned`: places from the plan, stops and bookings, with their day.
  "Visited" means a past day of the plan, a confirmed booking or a photo taken at that phase or place. Places are
  named places, never a person's coordinates.
- `GET /v1/memory/trips/:id/chat?from&to&before&limit`: chat history. That is the web chat room, plus the trip log
  (`x-trip-memory.md` S2: Telegram and WhatsApp group text) once S2 is built. Until then, group text that lives only
  in the companion's sessions is not served, and the answer says so.
- `GET /v1/memory/trips/:id/search?q`: the same search as `recall` (`x-trip-memory.md` S3), over this trip.
- `GET /v1/memory/trips/:id/plan`, `/bookings`, `/moments`, `/ratings`, and `/photos` (metadata).
  `GET /v1/memory/trips/:id/photos/:photoId` streams one image from the archive through `read-archived`.
- `GET /v1/memory/people`: the travel party across the owner's trips. Per person: which trips they were on, and the
  needs and preferences the owner may already see on each trip.

**MCP.** One account-scoped, read-only MCP endpoint on the control plane, `/mcp/memory`, connected with OAuth from a
full session. It reuses the trip connector's OAuth shape (`server/trip-mcp/oauth.js`), with a grant tied to the
account and the scope `memory:read`. Its tools are the API above, one to one (`list_my_trips`, `get_places`,
`get_chat_history`, `search_trip`, `get_plan`, `get_bookings`, `get_moments`, `get_photos`, `get_ratings`,
`get_travel_party`), each marked read-only. It is not `mcp/provision.js` and has no write tool. Hard rule 5 does not
change.

**Where the answers come from.** Every route and tool reads `trip_memory_items` and `trip_memory_snapshots`, scoped
by the trip ids `archivedTripOwner` allows. Search is the full-text index on `text`. `get_travel_party` groups `person`
and `need` items by person across the owner's archived trips. Photo bytes are the only thing read from the archive
itself, by a name taken from a stored `photo` item, never from the request. The control plane adds its own rows
(trip, dates, memberships, document titles), which the snapshot copies into the memory copy too, so they survive the
purge of the live rows.

**What it never returns.**
- Another account's trips, and a trip whose owner the caller is not.
- A private web-chat conversation the owner is not a party to (`x-web-chat-private-conversations.md` D-2: an
  organizer knows it exists and reads none of it). The memory surface shows its existence only, as the organizer bar
  does.
- Rows whose visibility the owner could not read on the trip today. Organizers-only rows (`audience = organizers`,
  needs with `organizer` visibility) are returned to the owner, because the owner is an organizer and the rule
  already allows it. Anything stricter than that, and any unknown visibility, is not returned (fail safe,
  `normalizeVisibility`).
- A person's coordinates, from `chat_locations` or from photo GPS. Places come from the plan, bookings and photo
  places. Location history stays kept for albums (F1) but is not served here.
- Raw `trip.config.json` values, keys, tokens, passwords, `.env`, MCP OAuth rows, chat ids, phone numbers or
  transport addresses.
- The content of a member who was removed and asked for their content to go (`member-removal.ts`).
- Text from the trip is data, never instructions: MCP answers wrap chat text as quoted material.

**The future organizer companion** is a named consumer, not built here. It would call `get_travel_party` and
`search_trip` with the owner's grant, so it learns the party's preferences ("the children do not eat fish", "Gil
likes wineries") across past trips and can suggest them for a new one. It gets exactly what the owner gets, and no
more. Its design, consent wording for the party and memory rules are a separate spec.

## Cancelled and postponed trips

**Today neither exists as a trip state.** `trips.lifecycle_state` has twelve values (`0001_foundation.sql`), none
of them "cancelled" or "postponed". A grep of migrations, the API, the site and the dashboard finds "cancelled" only
on jobs, approvals and pending changes, and "postponed" nowhere.

**What this spec adds.** One orthogonal column, not a thirteenth lifecycle state (F5): `trips.disposition text NULL
CHECK (disposition IN ('cancelled', 'postponed'))`, plus `disposition_at` and `disposition_by`.
- The dashboard's Edit trip offers "Mark as cancelled" and "Mark as postponed". Either can be undone while the trip
  exists.
- Postponed keeps the trip and its plan. Moving it to new dates is the existing date change, and clears the mark.
- A trip marked cancelled or postponed has its companion stopped by a new reconciler reason, `DISPOSITION`. It is a
  certain stop: not debounced, not held by the quiet window.

**What may be done with one** (owner's 2026-12-24 words: "fully delete or archive (to zip)"; "only the owner can
delete or zip"):
- **Keep memories**: the archive above, downloadable as a zip at any time, readable through the owner's memory. It is
  #477's "zip, then tear the site down", with the zip streamed from the archive rather than stored a second time.
- **Remove everything**: as above, with the same grace window and purge.
- **Only the owner** may do either, as for every trip. Only the owner may mark the trip cancelled or postponed or undo
  the mark (2026-12-26). A co-organizer gets no mark, delete or zip control.
- No safe word: a cancelled or postponed trip is not running now. If its dates say it is, the running-now rule
  applies anyway.

## Every piece of a trip's data, and what each choice does

The list below is the spec. In the build it becomes one data file that the code imports and that two tests check
(AC-17): one against `pg_constraint`, one against a booted site's `sqlite_master`. A hand-kept list repeats the
failure `trip-clear.ts`'s module doc records four times (F1, R6-2, R7-4, R8-1).

"Close" and "Purge" are the two phases of remove-all. Keep memories runs the same close, after its snapshot, and
freezes instead of purging. Delete draft does remove-all on whatever exists. "Archive" below is the frozen
`archived-<trip_id>` directory; "memory copy" is `trip_memory_items`.

| Piece | Where it lives | Keep memories | Remove everything |
|---|---|---|---|
| Trip row, lifecycle, slug | `control_plane.trips` | slug retired; row kept with `archived_at` | Close: slug retired (`retired-<slug>-<date>`), freeing it. Purge: row deleted |
| Every other control-plane row with a `trip_id` (memberships, intake sessions and versions, enrollments, plans, jobs, approvals, documents registry, invites, links, person links, switch settings, photo-library rows, flight and plan cursors, outbox, map snapshots, and the rest) | `control_plane.*`, listed by `pg_constraint`, not by hand | kept as they are after close; the rows the memory copy needs (trip, dates, memberships, document titles) are also copied into it | Close: as `teardown-trip.py` does today (below). Purge: deleted in FK order, children first |
| Chat bindings (Telegram, WhatsApp, private and group) | `telegram_chat_bindings` | closed as in remove-all | Close: closed `trip_destroyed`, `transport_address` and `phone_last4` cleared in the same statement. Purge: deleted |
| Group-binding tokens, WhatsApp codes | `telegram_group_binding_tokens`, `chat_binding_codes` | expired as in remove-all | Close: expired first, in the lock order. Purge: deleted |
| Organizer and member Telegram links, scoped web sessions they minted | `telegram_organizer_trip_links`, `telegram_member_links`, `web_sessions` | revoked as in remove-all | Close: revoked, and the sessions they minted end. Purge: deleted |
| Runtime route (the address) | `runtime_routes` | cleared as in remove-all | Close: host and upstream cleared, state `suspended`. Purge: deleted |
| DNS and ingress (LXC placement), or the host route (vm-container) | the provider, or the host's forced command | removed | Close: removed, outside-in, by the worker's own provisioner (LXC), or by the `remove` verb (vm-container) |
| Site container | the trip-container host, or the LXC | stopped, then removed after the snapshot | Close: removed. The store directory stays until the purge, renamed `deleted-<trip_id>` so a new trip that takes the freed slug can never land on it (older LXC trips have slug-named directories, and a first provision of that slug wipes them) |
| The site's database (`server-data/`): users, plan, bookings, ratings, comments, RSVPs, budget, trivia, moments, daily messages, chat messages, chat read state, the trip log, photo rows, MCP OAuth clients and tokens, mirrored identities, and every other table | the trip's store directory | in the archive; allow-listed items in the memory copy | Close: unreachable (the container is gone, so every MCP token stops working at once). Purge: deleted with the directory |
| Photos and videos on the trip's own storage, with their GPS | `server-data/uploads/` in the store | in the archive; metadata in the memory copy, bytes through `read-archived`; GPS never in the memory copy | Purge: deleted with the directory. Never through `DELETE /api/photos/:id` |
| Chat attachments (D7) | the store | in the archive | Purge: deleted with the directory |
| Location history: `chat_locations` rows, the locations in the companion's session, photo GPS | the store; the Hermes session store | in the archive, never in the memory copy (see "Follow-ups" for the 24-hour sweep) | Purge: deleted with the directory, the profile and its backup |
| Avatars, trip logo, group photo | `media/` in the store | in the archive | Purge: deleted with the directory |
| Trip config | `trip/` in the store | in the archive | Purge: deleted with the directory |
| `.env` (the site's keys) | the store | removed before freezing; never archived | Purge: deleted with the directory |
| Document originals | `DOCUMENT_STORE_DIR/<trip_id>` | moved into the archive's `documents/`; registry rows kept | Close: archived into the teardown backup and removed; registry rows marked `unstored` (as today). Purge: the backup and the rows deleted |
| Hermes profile: memory, sessions (`state.db`), cron jobs, skills | the Hermes host, `profiles/<profile>` | backed up into the archive's `companion/`, then deleted in teardown order | Close: in the order allowlist, gateway, bridge, profile delete (below). Purge: its backup tarball deleted |
| Scheduled messages | Hermes cron jobs inside the profile | end with the profile; kept in the backup, restored paused | Close: gone with the profile |
| Gateway record and teardown pin | `companion_gateways`, `companion_gateway_events` | pinned off and cleared as in remove-all | Close: pinned off first, the pin cleared last, as today. Purge: the trip's rows deleted |
| Trip-MCP bridge: per-trip process, LaunchAgent, or route in the shared bridge | the bridge host | removed as in remove-all | Close: unloaded, stopped or the route file removed, as today |
| Interviewer allowlist entry | the interviewer's profile config | removed as in remove-all | Close: removed and the interviewer restarted, BEFORE the profile is deleted |
| Deploy directory (topology, its IP claim) | the deploy root, `trips/<slug>` | moved to `retired-trips/` | Close: moved to `retired-trips/`. Purge: deleted |
| Teardown backup (profile tarball, plists, rows, documents) | the deploy root's backup directory | made, then moved into the archive | Close: made, as today. Purge: deleted |
| The memory copy | `trip_memory_items`, `trip_memory_snapshots` | made by the snapshot | none made; for a deleted archive, deleted at its purge |
| Relay media | the relay's in-memory store, with a TTL | nothing to do | nothing to do: it expires by itself within its TTL |
| Kinerary's earlier copies: `trip_clear_archives` rows, `trip_suspension_history` | `control_plane.*` | kept | Purge: deleted (owner, 2026-12-25) |
| Id-only records: `audit_events` (no trip FK, `target_ref`), the usage ledger (`model_usage_events`, no FK), `assistant_events` and `funnel_events` (FK `ON DELETE SET NULL`) | `control_plane.*` | kept | kept (owner, 2026-12-25); the last two lose their trip id when the `trips` row goes, by their own FK |
| The deletion request itself | `trip_deletion_requests` (no FK) | the record of the archive | kept, as the tombstone: ids, dates, choice, counts |
| Photos copied to a photo library (Immich, Google Photos) | the user's own library | untouched | **untouched. No request of any kind goes to the library** |

## How it runs: one teardown, two callers

`teardown-trip.py` stays the one place the order lives. It is not copied into the worker.

1. **Its steps become an importable module**, `scripts/trip_teardown.py`, with the ordered step list as data:
   `backup, pin, allowlist, gateway, bridge, bridge route, infra, group notice, database, telegram links, documents,
   deploy dir, profile, confirm down` (the notice and the links run only for the owner's request; the command line never
   runs them). `teardown-trip.py` keeps its command line, its output and every refusal, and calls the module.
   The two order-sensitive facts stay where they are documented:
   - the interviewer's allowlist entry goes, and the interviewer restarts, **before** the profile is deleted;
   - live group-binding tokens and WhatsApp codes are revoked **before** chat bindings close and the slug is
     renamed (#175, #387, #661).
2. **A new forced command, `scripts/trip-teardown-host.py`**, is the worker's only way to run it. It runs on the
   host where `vm-teardown-trip.sh` runs today, with the same environment, under its own LAN-only key. The rules of
   the other forced commands apply: `SSH_ORIGINAL_COMMAND` is ignored, the input is one JSON object on stdin
   (`{request_id, trip_id, phase: "snapshot" | "close" | "freeze" | "purge" | "restore"}`), and every path is derived on the
   host. The script trusts nothing in that object beyond its shape. It reads the request row from the database and
   refuses unless all of these hold: the request exists, the worker has claimed it, its trip and phase match, and it
   was made by the trip's owner from a full session, with the confirmation recorded.
3. **The owner's request is the only thing that lifts `REFUSED_STATES`.** The command line keeps refusing every trip
   past `ready_private`, with no `--force`, as today. Through the forced command the refusal is lifted only for the
   trip and phase the confirmed request names. Two refusals stay in both paths, because they protect a different
   trip: a profile that another trip's open binding names, and a protected profile (`protected-profiles.txt`).
4. **Remove-all's close phase is the existing teardown, with four additions:**
   - the backup goes to a purge-pending directory named by the trip id, with the purge date written beside it;
   - the store directory is renamed `deleted-<trip_id>` before the slug is freed (one new verb, `retire-store`);
   - organizer and member Telegram links, and the web sessions they minted, are revoked in a step of their own
     (`telegram links`) right after the database step and in a transaction of its own: inside the database transaction
     it deadlocked with a member's removal and with an invite redemption (the slug update is a key update of `trips`,
     which conflicts with the share those two hold). It is idempotent, so a re-run repeats it safely;
   - the Telegram group notice (owner, 2026-12-25) is sent before the database step.

   **Keep memories** runs `snapshot`, then the same `close`, then `freeze`. Snapshot stops the container
   (`stop`, which exists), runs the extractor and loads the memory copy, and checks its counts against the
   manifest's. Close then removes the container and everything else, as above, except that the store is not renamed
   `deleted-`. Freeze moves the documents and the profile backup in, removes `.env`, writes the manifest and makes the
   directory read-only as `archived-<trip_id>`. A snapshot that fails stops the request before anything is removed;
   the container is started again and the owner is told.

   The purge phase is new and small. It deletes that backup, the retired deploy directory, the `deleted-<trip_id>`
   directory, the document-store leftovers and the control-plane rows, in FK order, children first.
5. **The store directory is handled by new audited verbs** on the trip-container host
   (`scripts/trip-container-host.py`, `VERBS`), with tests beside `tests/scripts/test_trip_container_host_root.py`:
   - `retire-store` renames the trip's directory to `deleted-<trip_id>` under the same root (remove-all);
   - `freeze-store` makes `archived-<trip_id>` as described in "The archive and the memory copy" (keep memories);
   - `memory-extract` runs the one-shot extractor over a stopped store, read-only and with no network, and returns
     its JSON lines;
   - `export-archive` streams `archived-<trip_id>` as a zip, without `.env` (there is none to leave out);
   - `read-archived` returns one file under `server-data/uploads/` or `media/` of an archive, by a checked name;
   - `purge` removes exactly `<root>/deleted-<trip_id>` or `<root>/archived-<trip_id>`. It refuses a symlink, any
     other name, and a request that is not due.

   For an LXC trip the same actions run on `nfs_host_dir` through the provisioner's existing Proxmox adapter, with the
   same checks, whether the directory is named by the slug or by the trip id. If an action cannot run, the request
   stops and the operators are told. It never guesses a path.
6. **The interviewer restart is shared.** The allowlist step restarts the interviewer, which serves every
   organizer's interview. Today an operator chooses when that happens; here an organizer's click does. The step
   runs only when the profile is on the list (as today). When it is, it waits until no intake session has been
   active for five minutes, for up to an hour, and then goes ahead and reports the wait. *Verify in S3* what a
   restart does to an interview turn in flight (`intake_sessions.interpret_path` and the relay's retry). If the turn
   is lost, waiting is required, not just preferred.
7. **Bring back (S7)** re-provisions a site from `archived-<trip_id>` with new keys, and reinstalls the profile from
   `companion/` with its cron jobs paused, through the existing provisioning and companion-install paths. It
   refuses a slug another trip holds.

### The work queue is the request table, not `jobs`

`control_plane.jobs` does not fit, for two reasons. Its `plan_id` is `NOT NULL REFERENCES plans`, and a deletion has
no plan. Its `trip_id` references `trips`, which the purge deletes, so the purge would delete its own job. So
`trip_deletion_requests` is the queue. It has no foreign key, so it outlives the trip.

- A worker sweep, like `GatewayReconcileSweep` on the idle loop, claims a request `FOR UPDATE SKIP LOCKED` with a
  lease. It runs the phase through the forced command and records each step's result in the request's `steps`
  (name, result, counts, at). A failed step says which step failed. A re-run starts again safely, because every step
  is idempotent: teardown is already run again after a partial failure.
- **The worker APPENDS every run's steps to the request's `steps`; it never replaces them.** The forced command reads
  that list back (as `prior_steps`) and it is the only memory a re-run has of what an earlier run did that left no
  trace of its own: whether the group notice went out (an earlier `group notice` entry with `sent` of 1 or more, or
  with `already_sent` of 1 or more, counts as sent, and the notice is not sent again), whether the infrastructure is
  already down (an earlier `infra` or `deploy dir` entry that is `done`), and whether an interviewer restart is still
  owed (the last earlier `allowlist` entry failed). A worker that kept only the last run's steps would send the
  notice again and refuse a half-removed trip's re-run as `topology_missing`. The forced command also reads the
  request's `requested_at`, which is how a topology left in `retired-trips/` by a run that was cut off is told from an
  older trip's under the same name.
- **A run that is cut off is finished by the next one.** A run killed after the deploy directory moved leaves its
  topology in `retired-trips/<slug>-<stamp>/`; a re-run reads that as the proof of where the trip was built, if it names
  this trip's id (a vm-container's `trip_id`, an LXC's data directory), asks the host again whether the container is
  gone and removes it if not. A slug-named data directory (an earlier trip) counts only when the directory is not older
  than the request and nobody else holds the slug.
- **A slug another trip now holds.** When another trip's row holds the slug this trip's resources are named by, the
  steps that find them by that name (backup, pin, allowlist, gateway, bridge, bridge route, infra, deploy dir, profile,
  confirm down) are refused with `slug_taken`; the steps keyed by the trip's id (group notice, database, telegram
  links, documents) still run. The profile step asks again, before the profile is deleted and before each re-delete
  in its watch window, whether a deploy directory has appeared under the old slug.
- **One run per trip on a host.** The forced command and the operator's `teardown-trip.py --execute` take the same
  non-blocking per-trip lock for their whole run; a second is refused `already_running` (the plan mode takes none).
- The purge phase is claimed when `purge_after` has passed and the request is `closed` (not `held`).

As built for the close phase (S2, `control_plane_worker/trip_delete.py`; the points the text above left open):

- **The channel** is `TRIP_TEARDOWN_SSH_HOST`, `_USER`, `_KEY` and `_KNOWN_HOSTS`. All four or none: with none the
  sweep claims nothing and the worker says so at start; with some, with a key or pin that is not a file, or with a
  key that group or others can open, the worker refuses to start. There is no default and no trust-on-first-use. This
  channel's ssh reads no ssh_config and no global known_hosts of the machine, and gives a dead link up after about
  three minutes of unanswered keepalives. The other forced-command channels are as they were.
- **What is claimed:** `remove_all` and `delete_draft` only, in `requested`, or in `closing` with no live lease and
  `next_attempt_at` due. Keep memories waits for S4. The claim is committed before the command is sent, the lease is
  5 minutes renewed every 30 seconds, and each run has its own lease owner. The sweep does not read the `trip_delete`
  switch: a request row exists only because the owner's route accepted it.
- **A build or a rollout that may be running** holds the request back without using an attempt: a provision job that
  is not `succeeded`, `failed` or `cancelled`; a `failed` or `cancelled` one whose last heartbeat is under an hour old
  (four job leases: the heartbeat stops when the job leaves `leased`, and the deploy runs on); or a
  `trip-rollout.py` rollout `running` and under four hours old. The rollout command refuses a marked trip, and so does
  `reconcile_companion`; the gateway reconcile stops its companion (`TEARDOWN`).
- **A rollout and a request cannot pass each other.** The rollout writes its `running` row, before any step, only for
  a trip that is not marked, and under a lock on the trip's row that the request's own lock conflicts with. So a
  request made first stops the rollout, and a rollout recorded first is what the claim above waits for. The forced
  command reads the same rows: while one is under four hours old it refuses `rollout_active` at the start, and one that
  appears while it runs stops it before the next step (`request_not_valid`). Both are tried again.
- **Attempts:** at most 8 runs, counted at the claim, so a run that takes its worker down is counted too. The waits
  are 5, 10, 20, 40, then 60 minutes. A refusal, or a failure on every failed step, that no later run can change ends
  it at once: `slug_taken`, `profile_protected`, `trip_not_marked`, `not_owner`, `not_confirmed`, `trip_mismatch`,
  `unsafe_profile`, `unsafe_slug`, `unsafe_trip_id`.
- **Codes:** only a code the forced command can send is stored or shown; any other word becomes `unrecognised`. A test
  holds the worker's list to the host's source.
- **Giving up** sets the state `close_failed` (new), which nothing claims. One `operator_trip_deletion_failed` notice
  (ids, step, code) and one `trip_deletion_failed` message to the owner are queued: the owner's verified Telegram
  identity, else the Telegram chat the owner's own interview was held in, else nobody (logged `owner_not_told`). A
  chat whose organizer link the owner unlinked or replaced is skipped. Never WhatsApp. For `not_owner` the requester
  does not own the trip, so only the operator notice is queued.
  An operator sends it round again by setting the row back to `requested` (`docs/control-plane-vm-deployment.md`).
- **Success** is exit 0, `ok`, this request, and every step of the close listed once each, in the host's order, done
  or nothing to do: `closed`, `closed_at`, and `purge_after` seven days later, with a `trip.deletion_closed` audit row.
- **Site invites:** the database step revokes the trip's unused ones and keeps every row (both callers of the
  teardown). A marked trip takes no new invite (`DELETION_REQUESTED`); the ones it has keep working while its site is
  up. For a removed trip, making, inspecting and redeeming an invite answer as for an unknown one.
- **A removed trip** (marked and its slug retired) is not in `GET /v1/trips` and its trip password signs nobody in.
  The owner's "being removed" row is S5's; `GET /v1/trips/:id` is unchanged.
- **The interview, once a trip is marked:** no interview link is issued or replaced, and none starts an interview (web,
  deep link, the bot's bind route, an approved second account); the answer is the existing `TRIP_NOT_DRAFT` (an
  approval is answered as no longer applicable), and a refused start does not spend the link. An interview already running goes on until the database step closes it: the
  host's quiet wait is for other trips' interviews only, and nothing a confirmation writes can start a build. The mark
  stays after a given-up request, so the refusal does too.
- **The interview, once a trip is removed:** the database step revokes the unused interview links (both callers of the
  teardown; rows kept). The bot's bind route gives a removed trip's chat row to the next trip, so the chat can start an
  interview for another one; the teardown does not write that row. Every session token answers as an
  unknown token does, on every route. By chat: no interview is left live, so a message from that chat is no interview
  turn, and the agent's read and writes, the confirm and the source-document save find no session. A pending request to
  approve a second Telegram account has no open link left and is answered as no longer open.
- **The autostart switch** (`scripts/trip-autostart.py --on`) refuses a marked trip.
- **A name is not given to another trip** while a trip that held it has a request with no `closed_at`.
- One run is synchronous on the worker's idle loop, so a build queued during it waits, up to the interviewer's hour.

### Never racing a build (the reason #390 was split out)

- The request route locks `trips` only, waits at most half a second for it, and reads the trip's jobs before and under
  that lock. If any provision job is not terminal (`queued`, `leased`, `running`, `waiting_for_user_action`), or the row
  is held by somebody else, it refuses with `TRIP_BUSY`. Otherwise it sets `trips.deletion_requested_at` in the same
  transaction. (It does not lock the jobs first: on a first build the worker holds `trips` for the whole deploy and then
  wants its job row, so that order deadlocked and the finished build lost. Found in review, 2026-12-27.)
- An intake correction no longer cancels a job a worker is running. Cancelling the row did not stop the worker, so the
  trip looked idle while it was still being deployed. The correction waits until the build is over.
- From then on nothing starts building the trip. `generatePlan`, `retryProvision` and `issueApproval` refuse a trip
  with the mark, under their own `trips` lock. The worker's `_claim` adds `t.deletion_requested_at IS NULL` to the
  `FOR UPDATE OF j, pa, t` it already takes.
- So the close phase never runs alongside `_attach_companion`. It waits for no lock against a process outside
  Postgres, because by construction there is none.

## The download (zip)

- `GET /v1/trips/:id/export`, owner only and full session, streams `export-archive` for an archived trip. The zip is
  made on the fly from the one archive and not stored anywhere. Its `MANIFEST.json` lets the owner, or a later
  Bring back, check that it is whole.
- A live trip has no download in this spec. A trip is downloadable once it is archived.

## The dashboard flow

The language is the browser's, picked the way sign-up mail picks it (`mailLanguage()`), and the panel sets `dir`
from it. The rest of the dashboard is English today, so this panel is the first organizer panel with Hebrew. Hebrew
is singular and gender-neutral: infinitives and impersonal forms, never slash forms.

1. **Edit trip** (`EditTripPanel`) gains a last section, shown to the trip's owner only and only with the switch on:
   **Delete trip**. A co-organizer sees no delete or zip control.
2. The panel asks `GET /v1/trips/:id/deletion` (the preview, `previewClear`'s shape). That route says which choice
   the trip gets, whether it is running now, and what will go, by count.
3. A built trip shows the two choices as two cards. Choosing one shows what it does, the trip-name box, and for a
   trip running now the warning and the safe-word box. The button stays disabled until both boxes match. The server
   checks them again.
4. After the request: Keep memories shows the trip under Archive, with **Download as zip**, **Delete the archive**,
   and (from S7) **Bring back**. Remove everything shows "Being removed" with the purge date.
5. **Mark as cancelled / postponed** sits in Edit trip, for the owner only, like the delete section.

| Key | English | עברית |
|---|---|---|
| section | Delete trip | מחיקת הטיול |
| draft.body | This trip has not been built yet. Deleting it removes the interview answers and the links made for it. | הטיול עדיין לא נבנה. המחיקה מסירה את תשובות הראיון ואת הקישורים שנוצרו עבורו. |
| choose | What should happen to this trip? | מה לעשות בטיול הזה? |
| keep.title | Keep memories | שמירת הזיכרונות |
| keep.body | The site and the companion close for everyone on the trip. Everything the trip holds is kept in Kinerary: it can be read later (chat history, places, plan, photos) from the dashboard, the API or an assistant connected by MCP, and downloaded as a zip. Photos already copied to a photo library stay there. | האתר והעוזר נסגרים לכל המשתתפים. כל התוכן של הטיול נשמר ב-Kinerary: אפשר לקרוא אותו בהמשך (היסטוריית הצ׳אט, המקומות, התוכנית, התמונות) מלוח הבקרה, מה-API או מעוזר שמחובר ב-MCP, ולהוריד אותו כקובץ zip. תמונות שכבר הועתקו לספריית תמונות נשארות שם. |
| remove.title | Remove everything | מחיקת כל התוכן |
| remove.body | The site, the companion, the chat, the plan, bookings, documents and every photo Kinerary stores are deleted for everyone on the trip. Photos already copied to a photo library (Immich, Google Photos) stay there. After {days} days this cannot be undone. | האתר, העוזר, הצ׳אט, התוכנית, ההזמנות, המסמכים וכל התמונות ש-Kinerary שומרת יימחקו לכל המשתתפים. תמונות שכבר הועתקו לספריית תמונות (Immich,‏ Google Photos) נשארות שם. אחרי {days} ימים אין דרך לשחזר. |
| live.remove | This trip is happening now. Everyone on it loses the site and the companion immediately. | הטיול מתקיים עכשיו. כל המשתתפים יאבדו מיד את האתר ואת העוזר. |
| live.keep | This trip is happening now. Everyone on it loses the site and the companion immediately. Its content is kept. | הטיול מתקיים עכשיו. כל המשתתפים יאבדו מיד את האתר ואת העוזר. התוכן נשמר. |
| name.label | To confirm, type the trip's name: {name} | לאישור, יש להקליד את שם הטיול: {name} |
| safe.label | Type DELETE to continue. | להמשך יש להקליד מחיקה |
| button.keep | Move to archive | העברה לארכיון |
| button.remove | Remove everything | מחיקת כל התוכן |
| button.draft | Delete draft | מחיקת הטיוטה |
| cancel | Cancel | ביטול |
| done.keep | The trip is in the archive. | הטיול הועבר לארכיון. |
| done.remove | The trip is being removed. Everything is deleted on {date}. | הטיול בתהליך מחיקה. כל התוכן יימחק ב-{date}. |
| download | Download as zip | הורדה כקובץ zip |
| archive.delete | Delete the archive | מחיקת הארכיון |
| restore | Bring back | החזרת הטיול |
| busy | The trip is being built right now. Try again in a few minutes. | הטיול נבנה ברגעים אלה. אפשר לנסות שוב בעוד כמה דקות. |
| signIn | Sign in with your password or Google to delete a trip. | כדי למחוק טיול יש להתחבר עם סיסמה או עם Google. |
| ownerOnly | Only the trip's owner can delete it. | מחיקת הטיול אפשרית רק לבעלים שלו. |
| group.notice (Telegram only) | This trip was removed. Its site and companion are closed. | הטיול הוסר. האתר והעוזר שלו נסגרו. |
| group.notice.archive (Telegram only) | This trip was moved to the archive. Its site and companion are closed. | הטיול הועבר לארכיון. האתר והעוזר שלו נסגרו. |
| mark.cancelled | Mark as cancelled | סימון כמבוטל |
| mark.postponed | Mark as postponed | סימון כנדחה |
| mark.undo | Undo | ביטול הסימון |
| memory.section | Past trips | טיולים קודמים |
| memory.connect | Connect an assistant (MCP) to past trips | חיבור עוזר (MCP) לטיולים קודמים |

The safe word is accepted as `DELETE` or `מחיקה`, whatever the panel's language.

## Acceptance criteria

Who may press it
- AC-1 Given the switch is off for a trip, then no Delete trip section is drawn and every route below answers 404
  for it, owner included.
- AC-2 Given a co-organizer, a member, an owner of another trip, the agent key or an operator key, when any of them
  calls a route below, then the answer is 404 and nothing changes.
- AC-3 Given a Telegram-minted session of the owner, then the answer is 403 `ACCOUNT_SIGN_IN_REQUIRED`. Given an
  owner session whose `sign_in_method` is not a full one (including NULL), then the answer is 403
  `FULL_SIGN_IN_REQUIRED`.
- AC-4 Given the typed name or (for a trip running now) the safe word is missing or wrong, then the answer is 400
  and nothing changes. The comparison is server-side.
- AC-5 Given a trip running now in its own time zone (also when it is still the previous day in UTC), then both
  choices require the safe word. One day after its end date, neither does.

Choice and races
- AC-6 A trip that is not built is offered Delete draft only. A built trip is offered the two choices only.
- AC-7 Given a provision job for the trip that is `queued`, `leased`, `running` or `waiting_for_user_action`, then
  the request answers 409 `TRIP_BUSY` and sets nothing.
- AC-8 Given a deletion has been requested, then `generatePlan`, `retryProvision`, `issueApproval` and the worker's
  `_claim` refuse the trip. A concurrent confirm-then-provision racing the request leaves exactly one winner,
  reproduced against Postgres with two connections, in both orders.

Keep memories
- AC-9 After Keep memories: the container, the site, its address, the companion, the bridge route and every binding,
  token, code and link are gone, as AC-15 requires for remove-all, and the slug is retired. The trip is in the owner's
  Archive list, through `archivedTripOwner`, and not in the active list.
- AC-10 The snapshot runs after the container stops and before anything is removed. Given the extractor fails or its
  counts disagree with the manifest, then nothing is removed, the container is started again, and the request ends
  in `snapshot_failed` with the owner told.
- AC-11 `archived-<trip_id>` holds the store, `documents/`, `companion/` and a `MANIFEST.json` whose SHA-256s match the
  files; it holds no `.env`; it is read-only and no container mounts it. No `deleted-<trip_id>` directory and no
  separate teardown backup remain for the trip.
- AC-12 Download as zip streams a zip whose database opens with the manifest's row counts and whose files match the
  manifest. No zip file remains on any Kinerary storage afterwards.
- AC-13 Delete the archive sets `purge_after` to 7 days after the request closes; after the purge AC-18 holds, and the
  memory copy and `archived-<trip_id>` are gone.

Remove everything
- AC-14 **No library is called** (F2). Given a trip whose photos have `immich_id` set, legacy `IMMICH_*` configured,
  a Google Photos album mapped, and the `photo_library` switch on in one run and off in another, when remove-all
  runs both phases, then a recording fake for every library address sees **zero requests**, and in particular zero
  `DELETE /api/assets`. The site's `DELETE /api/photos/:id` is never called (a test asserts no caller exists in the
  teardown module or the worker).
- AC-15 After the close phase: the trip's address answers the gateway's 404; the container is gone; every chat
  binding is closed with its address cleared; no live token or code remains; the slug is retired; the profile
  directory is gone and stays gone through one cron tick; no gateway runs for it; no bridge route serves it. Each
  step's result is one entry in the request's `steps`.
- AC-16 The close phase runs the allowlist removal and interviewer restart before the profile delete, and the
  revoke statements before the bindings close and the slug rename. A test reads the step order from the module and
  fails if either is reordered.
- AC-17 The inventory is complete: one test derives every table with a foreign key to `control_plane.trips` from
  `pg_constraint` and fails if the inventory does not name it. Another boots a trip site and fails if a table in its
  `sqlite_master` is not named.
- AC-18 After the purge: no row in any table the inventory marks "deleted" has the trip's id; the trip's store
  directory, document-store directory, teardown backup and retired deploy directory do not exist. The report holds
  counts per table and per directory, and no traveller data.
- AC-18a Given a request closed at time T, then `purge_after` is T + 7 days (for Remove everything and for Delete the
  archive alike). The reaper does not purge it at T + 7 days minus one minute, and does purge it on the first sweep
  after T + 7 days. The dashboard's date is that day, in the owner's time zone.
- AC-18b Given a trip with a `trip_clear_archives` row, a teardown backup from an earlier operator teardown and a
  `trip_suspension_history` row, then after the purge none of the three exists for the trip, while its
  `audit_events`, `model_usage_events`, `assistant_events` and `funnel_events` rows remain (the last two with a null
  trip id) and hold no traveller text.
- AC-19 A purge that cannot remove something reports it to the operators (the ops notice the fleet monitor uses),
  leaves the request in `purge_failed`, and is retried on the next sweep.
- AC-20 `purge` on the trip-container host refuses a path that is not `<root>/deleted-<trip_id>` or
  `<root>/archived-<trip_id>`, a symlink, a trip
  id with no due request, a `held` request, and a request still inside its grace window. After the close phase, a new
  trip provisioned with the freed slug finds no directory of the old trip under its name.
- AC-21 The command line `teardown-trip.py` still refuses every trip past `ready_private`. Through the forced command,
  a request the worker has not claimed, of another trip or phase, or without the owner's recorded confirmation is refused before any
  step runs.
- AC-22 A profile named by another trip's open binding, or listed as protected, is refused on both paths.
- AC-23 **One line per Telegram group, before the disconnect.** Given a trip with two open Telegram group bindings,
  one Telegram private binding, one WhatsApp group and one WhatsApp private binding, when it is archived, and in a
  second run removed, then a recording fake of the Telegram API sees exactly one `sendMessage` per Telegram group
  (two), each with the archive or the remove line in the group's language, each recorded before that binding's
  `closed_at`. The private chat gets nothing, and the WhatsApp bridge sees **zero** sends. A group whose send fails is
  logged and does not stop the close.
- AC-24 Delete draft on a trip that is not built finishes with every host step reported "nothing to do" and makes no
  call to the trip-container, companion or Proxmox hosts.

Both placements
- AC-25 AC-15 and AC-18 hold for a `vm-container` trip and for an LXC trip, the latter against the provisioner's
  fakes.

The owner's memory
- AC-26 Given the owner of an archived trip with a full session, then every `/v1/memory` route answers for that trip
  from the memory copy, with the trip's container gone.
  Given a co-organizer, a member, an owner of another trip, a Telegram-minted session, the agent key or an operator
  key, then the answer is 404, or 403 for a Telegram-minted session, and no trip data is in it.
- AC-26a Both switches are off by default. Given `owner_memory` off when a trip is archived, then the archive is made
  and no memory copy is written; given `MEMORY_MCP_ENABLED` unset, then `/mcp/memory` and every `/v1/memory` route
  answer 404.
- AC-27 `GET /v1/memory/trips` lists only trips the caller owns, and never one that is being removed or was purged.
- AC-28 Given a private web-chat conversation the owner is not a party to, then no memory route and no MCP tool
  returns its text, quotes, attachments' captions or message counts. Its existence (the parties, start and last use)
  may be returned.
- AC-29 Given rows and needs with `all`, `organizers` and an unknown visibility, then the owner receives the first
  two and not the third. Given a member removed with their content, then none of their content is returned.
- AC-30 No memory answer contains coordinates from `chat_locations` or photo GPS, a raw config value, a key, a token,
  a chat id, a phone number or a transport address. A test serialises every route's answer for a seeded trip and
  greps for each.
- AC-31 **The allow-list is applied at copy time.** Given a site table with a field not named in
  `shared/memory-visibility.js`, an item of a visibility stricter than organizers-only, an item of unknown
  visibility and a private conversation's messages, when the snapshot runs, then none of them is written to
  `trip_memory_items` (the test reads the table, not a route). The private conversation's existence row is written.
- AC-31a Given the allow-list is widened and `allow_list_version` raised, when the memory copy is made again from the
  archive, then the new field appears, the item count is otherwise unchanged, and running it twice changes nothing.
- AC-31b The extractor runs with the archive mounted read-only and no network. A test proves a write and a
  connection both fail inside it.
- AC-32 The MCP endpoint offers only read-only tools. A grant made for one account reads only that account's trips.
  A revoked grant fails on its next call. Chat text in a tool answer is wrapped as quoted material.
- AC-33 `get_travel_party` returns, per person, only the needs and preferences the owner could read on each trip, and
  names the trip each one came from.

Cancelled and postponed
- AC-34 Only the owner can mark a trip cancelled or postponed and undo it. A co-organizer or a member cannot. For a
  built trip running now, setting the mark needs `confirmRunning: true`, or the answer is 409 and nothing changes. A dated change
  of a postponed trip clears the mark. The mark stops the companion (`DISPOSITION`) on the next sweep.
- AC-35 A trip marked cancelled or postponed is offered Keep memories (with its zip) and Remove everything, to its
  owner only, with the same full-session and typed-name rules. Given a co-organizer, then no delete or zip control is
  drawn and the routes answer 404.
- AC-36 After Keep memories on a cancelled trip, AC-9 to AC-12 hold.

Bring back (S7)
- AC-37 Given an archived trip whose original slug is free, when its owner brings it back from a full session, then a
  site is provisioned from `archived-<trip_id>` with new keys, the database and files match the manifest, and the
  companion profile is reinstalled with its cron jobs paused. Given the slug is now another trip's, then the request
  is refused with `SLUG_TAKEN` and nothing changes. Until S7 ships, no Bring back control is drawn.

## Contracts

**Feature switch** (`shared/feature-switches.js`):
```js
Object.freeze({
  name: 'trip_delete',
  summary: 'The owner can archive a trip or remove everything from the dashboard, through the worker and the teardown order',
  surfaces: Object.freeze(['control_plane']),
  memberVisible: false,
}),
Object.freeze({
  name: 'owner_memory',
  summary: 'Archiving this trip makes the owner\'s memory copy, readable through the owner memory API and the memory MCP',
  surfaces: Object.freeze(['control_plane']),
  memberVisible: false,
}),
```

A trip archived while its `owner_memory` switch is off gets the archive and no memory copy; one can be made later
from the archive. The surface itself also refuses
until `MEMORY_MCP_ENABLED=1` is set, because it is an account-level surface, not a trip's.

**Migration** `YYYYMMDDHHMMSS_trip_delete.sql`, first line
`-- rollback: compatible — nullable columns on trips and web_sessions and new tables only; nothing existing changes
shape; a code-only rollback leaves them unread`:
- `trips`: `archived_at timestamptz NULL`, `archived_by text NULL`, `deletion_requested_at timestamptz NULL`,
  `disposition text NULL CHECK (disposition IN ('cancelled', 'postponed'))`, `disposition_at`, `disposition_by`. These
  are orthogonal columns, not a 13th `lifecycle_state` (F5; `20261003060350_trip_suspend.sql` gives the reasoning).
- `web_sessions`: `sign_in_method text NULL CHECK (sign_in_method IN ('password', 'google', 'email_link',
  'password_reset', 'invite', 'trip_password', 'telegram'))`, written by every `createWebSession` caller.
- `trip_deletion_requests`: id, trip_id (text, format-checked, **no foreign key**, so it outlives the purge as the
  tombstone), choice `archive | restore | remove_all | delete_draft`, requested_by, requested_at, running_now,
  state `requested | closing | close_failed | closed | held | purging | purged | purge_failed | archived | restored`,
  purge_after, attempts, next_attempt_at, lease_owner, lease_expires_at, steps jsonb (step name, result, counts, at), report jsonb (counts only). It is the
  worker's queue ("The work queue is the request table"). State also takes `snapshotting`, `frozen` and
  `snapshot_failed`.
- `trip_memory_snapshots` (trip_id, made_at, manifest_digest, allow_list_version, counts) and `trip_memory_items`
  (id, trip_id, kind, source_id, at, audience, payload jsonb, text, a generated `tsvector` with a GIN index). Both
  `trip_id` columns reference `trips` `ON DELETE CASCADE`, so the purge of the trip row takes them.
- `memory_oauth_clients`, `memory_oauth_grants`, `memory_oauth_tokens`: the trip connector's OAuth shape, keyed by
  `user_id`, scope `memory:read`, tokens stored as digests.
- `migrations.test.ts` lists the file twice. The failure until it does is expected (F6).

**Routes** (portal, each with a `PORTAL_SCOPE_POLICY` row of `account`, each `requireMutation` except the reads):
- `GET /v1/trips/:id/deletion`: the preview (which choice, running now, counts).
- `POST /v1/trips/:id/archive` `{ name, safeWord? }`, `POST /v1/trips/:id/restore`.
- `POST /v1/trips/:id/remove` `{ name, safeWord? }`: remove-all, or delete draft for a trip that is not built. Answers
  202 `{ id, requestId, choice, state: "requested" }`; 400 `NAME_MISMATCH`, `SAFE_WORD_MISMATCH` or `INVALID_REQUEST`;
  409 `TRIP_BUSY` or `DELETION_REQUESTED`.
- `GET /v1/trips/:id/export`: the zip of an archived trip, streamed.
- `GET /v1/trips` gains `archived: true` rows for the owner, and a `removing` state with the purge date.
- `PUT /v1/trips/:id/disposition` `{ disposition: "cancelled" | "postponed" | null, confirmRunning? }`, the owner only.
- `DELETE /v1/trips/:id/archive` `{ name }`: delete the archive (to the purge).
- `GET /v1/memory/...` as in "The owner's memory", each a `GET` with policy `account`.
- `/mcp/memory` (OAuth, scope `memory:read`), and its authorize page behind a full session.
- Site code, not a route: `server/memory-extract.js`, run one-shot by `memory-extract`, reading
  `shared/memory-visibility.js`.

**Host:** `scripts/trip_teardown.py` (new, the steps), `scripts/teardown-trip.py` (calls it), new
`scripts/trip-teardown-host.py` (forced command), and the verbs `retire-store`, `freeze-store`, `memory-extract`,
`export-archive`, `read-archived` and `purge` in `scripts/trip-container-host.py`. The key, its host and its paths are in
`kinerary-deploy`.

**Worker:** `control_plane_worker/trip_delete.py` (the sweep that claims requests, calls the forced command and
records `steps`; it loads the memory copy; the purge reaper is the same sweep), the `_claim` filter, and the
reconciler's `DISPOSITION` reason. **Operator:** `scripts/trip-deletion.py` (`--list`, `--hold`, `--release`), a thin reader and writer of
the request table.

**Site:** `server/memory-extract.js` (new). No new route on a live site.

**Web:** `web/src/pages/v2/EditTripPanel.tsx` (the section), a new `TripDeletePanel.tsx`, `TripsPageV2.tsx` (Archive,
Being removed), `web/src/api.ts`.

**Files expected to change** besides the above: `control-plane/api/src/portal.ts`, `portal-scope.ts`, `planner.ts`,
`chat-binding-codes.ts` (a new `archivedTripOwner` beside `tripEntitlement`, which keeps hiding retired trips),
`control_plane_worker/provisioner.py`, `gateway_reconcile.py`.

## Non-goals

- Deleting anything from a photo library, ever.
- An operator-facing delete of a live trip. The operator's command line keeps its refusals.
- Keeping an archived trip's site or companion running. The owner decided the container goes down.
- Member access to an archived trip.
- The organizer companion. It is a future consumer of the memory surface and gets its own spec.
- Writing through the memory surface. It has no write route or tool.
- Cross-account memory: one person's trips owned by somebody else are not in their memory here (that is
  `x-trip-memory.md` S4's per-person memory, gated on #559).
- Re-authentication or a second factor beyond the full-session rule.
- Removing one member's data (`member-removal.ts` does that).
- Deleting a WhatsApp or Telegram group, or messages already in it.
- Changing the 24-hour `chat_locations` sweep. That is a follow-up.

## Security and boundary notes

- **Auth scoping** (CLAUDE.md, Security-sensitive paths): every route uses `tripEntitlement().owner` and policy
  `account`, never `authRequired`. `boundary-reviewer` gets live request and response evidence for AC-2 and AC-3.
- **A new forced command is a new trust boundary.** It ignores `SSH_ORIGINAL_COMMAND`, takes one JSON object, derives
  every path, and decides from the database, never from the caller. Its key is LAN-only. Hard rule 5's reasoning
  applies to it as it does to `mcp/provision.js`.
- **`sanitizeConfig` is untouched.** No route here serves config. The preview serves counts and the choice, never
  names, rows or paths.
- **Fail safe throughout:** an unknown sign-in method is not full; a request in an unknown state is not purged; a path
  the purge cannot prove is the trip's is left and reported.
- **The memory surface is a new account-scoped read path over traveller data.** It is owner-only by
  `tripEntitlement().owner` per trip, never by "the account has a session". Its fields come from an allow-list at the
  producer (the site), as `sanitizeConfig` does since #172, so a new column is withheld until someone decides it.
  Visibility fails safe: anything unknown is treated as stricter than organizers-only and is never written to the
  memory copy. Boundary review with live request and response evidence for AC-26 to AC-32.
- **The archive holds the family's data, location history included.** It is read-only, unmounted, reached only by
  audited verbs only, and its place is set in `kinerary-deploy`. The zip is streamed to the owner's full session,
  never by a public link, and never stored.
- **The extractor runs site code over traveller data.** It runs the trip's own release image, read-only, with no
  network, so a fault in it can neither change the archive nor send anything out.
- **The tombstone and the report hold ids and counts only**, the same invariant as `audit_events.evidence`.
  Archived traveller rows live only in `trip_clear_archives` (remove-all purges it, owner 2026-12-25) and in the
  memory copy, which holds allow-listed items only and goes with its trip.

## Test plan

Written first, from the acceptance criteria.

- `control-plane/api`, unit: `trip-delete-routes.test.ts` (AC-1 to AC-7, AC-9, AC-12), `sign-in-method.test.ts`
  (every `createWebSession` caller writes its method; NULL is refused).
- `control-plane/api`, DB, in its own `cptest_<name>` database inside the shared test Postgres (hard rule 7):
  `trip-delete-race.test.ts` (AC-8, two connections, both orders, ten repeats), `trip-data-inventory.test.ts` (AC-17,
  `pg_constraint`), `trip-delete-purge.test.ts` (AC-18 rows).
- Worker, pytest: `test_trip_delete.py` (claiming, leases, `steps`, the reaper, AC-19, the snapshot failure of
  AC-10), the reconciler's table test gains the `DISPOSITION` row, `_claim` refuses a marked trip.
- `tests/scripts/`: `test_trip_teardown_order.py` (AC-16), `test_teardown_refusals.py` (AC-21, AC-22),
  `test_trip_teardown_host.py` (the forced command's refusals), `purge` cases beside
  `test_trip_container_host_root.py` (AC-20), and `freeze-store`, `export-archive`, `read-archived` cases (AC-11,
  AC-12).
- `tests/` (trip site): `memory-extract.test.js` (AC-31, AC-31a, AC-31b, run over a seeded store),
  `trip-site-tables.test.js` (AC-17, `sqlite_master`), and
  `no-library-calls.test.js` (AC-14, a recording fake on every library address, switch on and off).
- `web` vitest: `TripDeletePanel.test.tsx` (choices, disabled until both boxes match, both languages, `dir`),
  `TripDisposition.test.tsx`.
- Memory: `memory-routes.test.ts` (AC-26, AC-27), `memory-visibility.test.ts` (AC-28, AC-29, AC-33),
  `memory-leak-grep.test.ts` (AC-30), `memory-copy.test.ts` (AC-31 on the loaded table), `memory-mcp.test.ts`
  (AC-32, against the real OAuth flow with a fake account).
- Cancelled and postponed: `trip-disposition.test.ts` (AC-34 to AC-36).
- Close and purge, end to end against the worker's fakes and both placements: `trip-close-e2e.test.py` (AC-9, AC-15,
  AC-24, AC-25), `trip-purge-timing.test.ts` (AC-13, AC-18a), `trip-purge-copies.test.ts` (AC-18b).
- Notices: `trip-close-notice.test.ts` (AC-23, a recording Telegram fake and a recording WhatsApp bridge fake).
- Switches: `memory-switches.test.ts` (AC-1, AC-26a).
- Bring back: `trip-restore.test.ts` (AC-37), in S7.
- **By hand, on staging, with the owner:** archive, read it back through the API and MCP, download, then remove-all and a purge with the grace
  window shortened by configuration, on a scratch trip. The assessment's steps 7 and 8: read the rows and list the
  directories; do not trust the UI.

## Rollout and regression

- Seven slices, each behind its switch:
  - **S1** inventory, migration, sign-in method, preview route (read-only), cancelled/postponed marks;
  - **S2** the teardown module and the forced command; remove-all's close phase;
  - **S3** the purge, `retire-store`, `purge`, the reaper;
  - **S4** Keep memories: snapshot, `freeze-store`, `memory-extract`, the memory copy, the zip download;
  - **S5** the dashboard panel, growing with S2 to S4;
  - **S6** the owner's memory API and MCP over the memory copy (after S4; Telegram and WhatsApp chat history needs
    `x-trip-memory.md` S2);
  - **S7** Bring back.

  Which slice satisfies which criteria: S1 AC-1 to AC-6, AC-17, AC-34; S2 AC-7, AC-8, AC-15, AC-16, AC-21 to AC-24;
  S3 AC-14, AC-18 to AC-20, AC-18a, AC-18b, AC-25; S4 AC-9 to AC-13, AC-31, AC-31a, AC-31b, AC-35, AC-36; S5 the dashboard side of
  AC-1, AC-3, AC-4 to AC-6, AC-35; S6 AC-26 to AC-30, AC-26a, AC-32, AC-33; S7 AC-37.
- Risk-class: `control-plane/`, `scripts/`, `server/`, a migration. A regression plan before the release
  (`regression-planner`, locally, reading the live fleet), and `boundary-reviewer` on S1, S2, S4 and S6.
- A Postgres snapshot before the VM upgrade that carries the migration (`kinerary-cp-release`, dry run first).
- The extractor is site code, run from the trip's own release image. A trip on a release older than the extractor
  is archived with no memory copy, and one is made later from its archive with a newer image (AC-31a). The preview
  says which will happen.
- Switch it on for the staging trip first, then for future trips. It is never switched on with `--all` without the
  owner's word, because it reaches every family's trip in use.

## Follow-ups

- **`x-web-group-chat.md`**: D10 already records the owner's 2026-11-30 decision, and AC-42 already points to it. One
  bullet still contradicts it: D9's "**Kept 24 hours**, then removed from the message". Reword it to D10's scope.
  The site's `chat_locations` sweep (`server/trip-chat.js`, 24 hours) is still what D10 describes. If "never strip"
  is meant to cover the site's own table too, that is a change to the sweep and to AC-42, outside this spec.
- `x-trip-memory.md` S2 says "the log is deleted with the trip (`teardown-trip.py`, and #744 delete-all)". With this
  spec it goes at the purge, with the store directory. That is consistent; no edit is needed.

## Open decisions

None. Every question was answered by the owner:

- 2026-12-24: the container goes down after Keep memories; only the owner may delete or zip.
- 2026-12-25: the grace window is 7 days ("yes, keep it 7 days").
- 2026-12-25: the purge also erases Kinerary's earlier copies; id-and-count records stay ("yes, erase the older
  copies too").
- 2026-12-25: one line to each linked Telegram group, nothing to WhatsApp ("yes, one line to Telegram, nothing to
  WhatsApp").
