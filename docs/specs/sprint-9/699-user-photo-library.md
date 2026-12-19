# A photo library per user: connect Immich or Google Photos once, every trip uses it

Status: approved (2026-11-27, by Dror: L1–L5 and open questions 1–5 as the lead's leans; question 6 amended, see "Photos keep their experience") → S1, S2 and S3 merged (S3, Google Photos, in two PRs on 2026-12-01: #757 control plane, #745 dashboard), **S3 dark** until the three Google profile values are set (see "S3 as built"); S4 after 6 December 2026. **L5 changed by Dror, 2026-12-01** (see "Decided 2026-12-01") · Issue: #699 · Track: video look · Size: L, built as four PRs (S1–S4) · Tier: High
Security path: yes (the control plane stores a third party's credential; it fetches an address the user typed; an OAuth
sign-in) · Migration: yes (new tables only, `-- rollback: compatible`) · Live-trip behaviour: yes, once the switch is on

## Problem

Photos reach a family's library only if an operator has typed that library's address and key into the trip site's
environment, one trip at a time (`IMMICH_URL`, `IMMICH_API_KEY`: `server/server.js:66-67`). Today that is true of one
trip. Nothing lets a person choose a library themselves, and the key sits on every trip site that uses it.

- **A reused Immich key is a user key.** It reads and deletes the owner's whole library, not one trip's photos. Copied
  onto every trip site, one compromised site exposes the library.
- **The site's use of Immich is write-only.** It uploads an asset and adds it to a phase album (`pushPhotoToImmich`,
  `POST /api/upload`), deletes the asset it uploaded (`DELETE /api/photos/:id`; the new road drops this, P1), and creates a shared link for an album
  (`getOrCreateShareLink`, `GET /api/album-share/:phase`). The photo itself is served from the site's own storage, and until
  S2 the web app drew the album button only when `/api/health` said `immich: true`. So the key can leave the site
  without a photo going missing from it. Since S2 the button reads the member-only `GET /api/photo-album/capabilities`
  instead, and `/api/health` says nothing of the library (AC-20).
- **The site never calls the control plane.** Every road between them is one the control plane starts through the runtime
  gateway with the trip's own key (`597-per-gateway-and-per-trip-keys.md`, K2). The group photo and the plan-change line
  use it (`group-photo-poller.ts`, `plan-change-poller.ts`).
- **The product already says it should.** The product spec calls Kinerary a layer "on top of" the tools people use,
  Google Photos among them, and the §9 photos row has "shared album" in v1 (principle 1, "integrate, don't replace").
  Nothing in the specs or the sprint plan covers a per-user connection.

## Decisions (Dror, 2026-11-27, on #699)

1. **The control plane keeps each user's connection and sends the photos itself.** A trip site never holds the key.
2. **Google Photos:** an album per trip, or one general album, "Kinerary trips", holding all of them. Left open by
   the owner; the lead's choice is in L2 below, for his confirmation.
3. **Which trips use it.** A user with more than one service connected picks a default. With one connected, it is
   available to every trip of that user, unless an organizer turns it off for a specific trip.

**Lead's choices inside those decisions (for approval with the spec):**

- L1. **A trip uses its owner's connection.** The user who created the trip, the `owner` row in `trip_memberships`.
  An organizer who is not the owner can turn the library off for the trip but cannot connect their own to it. Several
  libraries per trip is a later question, not v1.
- L2. **Google Photos gets one album per trip, named like the trip, not one "Kinerary trips" album.** Reason: the person
  shares an album from the Google Photos app, and a single album holding every trip would share all of them at once.
  Immich keeps one album per phase, as it does today (the site's naming, `sectionName`), now per trip (Behaviour, Immich).
- L3. **One connection per service per user.** A second Immich server is a later question.
- L4. **A new feature switch, `photo_library`, off by default.** Switching it on for a trip turns that trip's photo
  sync over to this road and turns the trip site's own `IMMICH_*` path off for it. The per-trip organizer setting is
  separate from the switch (see AC-9).
- L5. **The group is not told by the bot; the organizer dashboard says where photos go.** *(Changed by Dror,
  2026-12-01. The first version, agreed 2026-11-27, had the line the bot says once in a group
  (`x-trip-photos-and-moments.md` L2) gain "and copied to <owner's name>'s photo library".)* Now: the group's one-time
  bot notice stays as L2 of `x-trip-photos-and-moments.md` words it and says nothing of a library. The notice that photos
  are copied to a library lives on the organizer dashboard only: the trip's photo-library setting states plainly whose
  library receives copies, and an organizer can turn the sync off (AC-9). *Decided; reason not recorded — ask Dror.* The
  earlier text asked for the group to be told because LM5 in the product spec asks for consent before sharing; how LM5
  is met now is not recorded either, and is not inferred here.

**Agreed by Dror, 2026-11-27:** L1 to L4; L5 as first written (changed 2026-12-01, above); the Google Photos album per trip; backfill of new photos only, with a "copy the
existing photos" button; the Google Cloud project and consent screen are the owner's to create; the share-link spike at the
start of S3 (not done as a spike against real Google: see "S3 as built"). Delete behaviour changed: see the next section.

## Photos keep their experience (Dror, 2026-11-27, on delete behaviour)

"The trip captures the experience related to the photo, so make sure this is captured and an album can be
produced. An AI runs on all the photos and selects which are the best; make sure this is not lost."

Read as three rules, none of which was in the first draft:

- **P1. Nothing is lost when a photo leaves the trip.** Deleting a photo on the site does **not** delete the copy in the
  user's library. Kinerary marks the library asset "removed from the trip" in its own records and never deletes anything
  in a user's library (this replaces the first draft's AC-13). Removing it from the library is the user's own act.
- **P2. The experience travels with the photo.** The photo's caption, the moment it belongs to (its caption and body),
  who took it, the place (phase) and the date are written onto the library copy as its description, and updated when
  they change. The same data stays on the site, so an album with its story can be produced from either side.
- **P3. The selection of best photos is kept.** Every photo goes to the library at full quality, as uploaded (the site
  stores the original untouched), so whatever picks the best ones sees all of them. A photo's "best" mark, set by the
  AI or by a person, is stored on the photo and mirrored in the library as an album "Best of <trip>" (Immich also
  marks it a favourite). Un-marking a photo does not take it out of that album: removal is a delete P1 forbids (AC-23).
  **No AI photo selection exists in the code today**: this spec reserves the mark and the
  mirroring and does not build the selector (open question 1).

## Behaviour

**On the dashboard (account level).** A "Photo library" section under the account. The user can connect **Immich**
(server address, API key) or **Google Photos** (a Google sign-in), see each connection's state (`active`,
`needs_reconnect`), test it, disconnect it, and choose the **default** when two are connected. The page says in
plain words what Kinerary does with a connection: it adds trip photos to an album and writes each photo's story on it, never deletes anything in
the library, and (Immich only) can create a share link for an album; Google Photos gives apps no way to make one, and the
Google connect step says so. The Immich connect step names the permissions the key needs
(see "Security and boundary notes").

**On a trip (dashboard, organizer).** One switch, "Copy this trip's photos to my photo library", on by default when the
owner has a connection, and off if an organizer turns it off. It shows which library the trip uses, and (L5, 2026-12-01)
it is the only place the trip says so: the group in the chat is not told. As built on `main` the section reads "my photo
library" to the owner and "the owner's photo library" to another organizer, with the service's mark and, for Immich, the
server's host (a Google Photos connection has no host to show), and, since #759 (merged 2026-12-01), a notice that says whose
library receives the copies: "your" to the owner, the owner's display name (`library.ownerName`) to another organizer, "the trip
owner's" when the server sends no name (`web/src/pages/TripPhotoLibrary.tsx`).

**On the trip site.** A member uploads or the bot saves a photo, as today. If the trip syncs, the photo also lands in
the owner's library, in the trip's album, within about two minutes. The album button shows when a share link
exists for the phase; whether to draw it is read from `GET /api/photo-album/capabilities` (AC-20). A photo deleted from
the trip stays in the library (P1). A caption or moment change reaches the library copy's description (P2).

**Immich.** An album per phase, per trip. The album Kinerary makes carries the description `Created by Kinerary for
<tripId>` and is matched by its exact name **and** that marker, so two trips never share an album or its share link; the
visible name is still the site's name (`sectionName`), as today. A person's own album of the same name, another trip's,
and an album the site's own legacy path made (it carries no marker) are never matched. This came from boundary review
finding F1 on #713: two trips could share an album and its public link.
A phase's share link is created once, with the rules of #508 (no per-photo metadata, no download), and kept. It is built
on the connection's `public_url` and on nothing else: the server address is never used for a link, because it may be a
private one. A connection with no public address therefore has no public album link: the photo still reaches the album,
the job still ends `done`, the connection's last error reads `no_public_address`, and the dashboard says it needs an
address. A key that lacks the share-link permission notes `key_lacks_share_permission` the same way, and does not fail
the photo.

**Google Photos.** An album per trip, created by Kinerary. Google Photos gives an album Kinerary made back only to
Kinerary, and Google removed `albums.share` and the sharing scope from the Library API on 31 March 2025, so Kinerary
**cannot create a share link for it: there is no Google share link**. The site shows no public album link for a Google
Photos trip; the organizer is to see "Open in Google Photos" and share the album from there. That statement rests on
Google's documentation and a stand-in Google, not on a run against the real one (see "S3 as built"). The "Open in Google
Photos" half is **not built**: the album's `productUrl` is stored (`photo_google_albums.product_url`) and nothing reads
it. The three scopes asked for let Kinerary add to, read and describe only what it made itself (see "S3 as built").

## Acceptance criteria

**Connections (control plane)**

- AC-1 Given a signed-in user and a valid Immich address and key, when they connect, then a connection row exists for
  that user, with the key encrypted (AC-3), and the dashboard shows it `active`. Given a wrong key, an address that is
  not Immich, or one the control plane may not reach (AC-4), then nothing is stored and the answer says which.
- AC-2 Given a user with one connection, then it is their default. Given two, then exactly one is the default, the user
  changes it, and disconnecting the default makes the other the default. Given none, no trip syncs.
- AC-3 Given a connection row, then no column, log line, response or error text holds the key in the clear. The key
  is encrypted with a key named by a secret reference in the architecture profile; a row records which key encrypted
  it, so the key can be rotated. A response about a connection carries the server address, the service, the state and
  the last check, never the credential.
- AC-4 Given a user-typed Immich address, then the control plane refuses a loopback, link-local, metadata or
  private-range target unless the deployment's allow-list (`photo_library.allowed_private_hosts`, an env or profile
  value) names it; refuses a non-http(s) scheme and a redirect to another host; and applies a short timeout and a size
  cap to every response. The check is on the resolved address, at connect time and at every call.
- AC-5 Given a user disconnects, then their stored credential is deleted, trips using it stop syncing and say so on
  the dashboard, and nothing already in the library is touched.
- AC-6 Given the library answers 401 or 403, then the connection becomes `needs_reconnect` and the dashboard says so;
  it is not retried in a loop. Given Google revokes the refresh token, the same.

**Which library a trip uses**

- AC-7 Given a trip, its library is the owner's default connection, or their only one, in state `active`. A user with
  none, or whose connection needs reconnecting, gives the trip no library, and photos are kept on the site only.
- AC-8 Given the switch `photo_library` off for a trip, then the site's own `IMMICH_*` path runs exactly as it does
  today and the control plane touches nothing. Given it on, the site's own path does not run for that trip (one
  upload, never two).
- AC-9 Given an organizer turns the trip's library off, then no new photo is queued for it and the album button stays
  as it is. Turning it on again syncs only photos saved from then on (open question 3 says whether to backfill). Met by
  the claim job's `created_at`, the moment the site queued it: the control plane skips a job queued before sync was last
  turned on, reporting it `skipped` with reason `before_sync_on`. "Last turned on" is the later of the connection's
  creation and the moment the trip's setting last changed value (`trip_photo_library.updated_at`, which a write that
  changes nothing does not move; a trip with no row has only the connection's creation as the bound). A job that arrives without a
  `created_at` is never held back as too old.
- AC-10 Given a member's JWT, then the trip setting and the trip's library choice are refused (403). Only an organizer
  of the trip, through the dashboard, changes them.

**Sync (site, poller)**

- AC-11 Given a photo is saved on the site (member upload, the bot's group save, or the agent), then the site
  records one `photo_library_jobs` row for it in the same transaction, `op = upload`, and stores nothing about any
  library key.
- AC-12 Given the poller sees a trip with the switch on and a library, then it claims the oldest pending job through
  the gateway, reads the photo bytes and phase, pushes it into this trip's library album for that phase (created if
  missing, and matched by name and the trip's marker), and reports `done` with the library's asset id and, for Immich,
  the album's share link, or `failed` with a reason. A claim lost mid-way is claimed again and never uploads twice (the job's own identity is the library's
  device asset id). That identity is `device_asset_id = kinerary:<tripId>:<photoId>`, written by the site; the poller
  accepts a job only if it starts with `kinerary:` and the id of the trip it is polling, and otherwise reports it `failed`
  (`device_asset_mismatch`) before the library is touched, so a site cannot name another trip's photo. The form the site
  falls back to for an id over 128 characters (`kinerary:<64 hex>`) names no trip and is refused the same way; with the
  trip and photo ids in use it is not reachable. The claim's `photo_id` is a site-owned sequence number (`photo_seq`),
  not the site's photo id: the control plane's claim schema wants an integer and the site's photo ids are strings. It is
  fixed when a photo's first job is written and kept on every later job, so it survives the photo's deletion.
- AC-13 Given a photo is deleted on the site, then its library copy is left in place and the site's job row records
  `removed_from_trip`. Kinerary never deletes an asset in a user's library, whoever put it there (P1).
- AC-14 Given the library is unreachable, then the job is retried a bounded number of times with backoff and then
  reads `failed`; the photo stays on the site either way.
- AC-15 Given a share link is stored for a phase, then `GET /api/album-share/:phase` returns it without a call to any
  library. Given none, it answers 404 `no_album_link` (for
  instance a phase with no photo uploaded yet, or a connection with no public address: Behaviour, Immich).

**Experience and selection (P2, P3)**

- AC-21 Given a photo with a caption, or a moment that carries it, when it is uploaded, then the library copy's description
  holds the caption, the moment's caption and body, the author's name, the phase's place name and the date. Given the
  caption or the moment changes, then an `update` job rewrites the description within two minutes. A description never
  holds a trip key, a booking detail or text from a moment still a `draft`.
- AC-22 Given a photo as uploaded by a member, then the library receives exactly those bytes: the site's stored file, not
  a resized or re-encoded copy.
- AC-23 Given a photo is marked best (by a person today; by the selector when there is one), then it is added to the album
  "Best of <trip>" in the library (and, on Immich, marked a favourite). Given the mark is removed, it leaves that album.
  **Not met, by design** (a consequence of P1). Taking an asset out of an album is a library DELETE call, which P1 forbids and which the
  library client refuses at run time (AC-13's last sentence; Contracts). Removing the mark on the site queues a `best`
  job, the control plane skips it (`not_best`) before any library call, and the photo stays in "Best of <trip>" (and
  stays a favourite) until the person removes it themselves. Whether that ever changes is the owner's call.
  Given the library or the mark is missing, nothing else about the photo changes.
- AC-24 Given a trip's photos and moments on the site, then an ordered album (by date, then phase, with each photo's
  caption and moment) can be produced from the site's own data alone, with no library connected.

**Google Photos**

- AC-16 Given the user signs in with Google and grants the photo scopes, then a connection exists with the refresh
  token encrypted (AC-3), and the sign-in uses the authorization-code flow with PKCE and a state value tied to the
  user's session. A state that does not match is refused. *Built (S3a, merged in #757); the state's rules are under "S3 as
  built".*
- AC-17 Given a Google Photos trip, then one album named like the trip is created once and every photo is uploaded
  into it; no album of the user's own is read or changed. *Built (S3a, merged in #757).*
- AC-18 Given the Google library cannot create a share link, then the site draws no public album button for the trip,
  and the dashboard offers "Open in Google Photos". *Half built, as of 2026-12-09: the poller ends the job `done` with no link, so the site
  draws no album button, and the web's Google step now says plainly that Kinerary makes no share link because Google does not let
  an app make one. The "Open in Google Photos" offer is not built. What is missing: nothing reads
  `photo_google_albums.product_url` (it is stored only when it is an https address on `photos.google.com` or `photos.app.goo.gl`,
  else null); `GET /v1/trips/:id/photo-library` carries no album address; and no dashboard page draws the link. Who is shown the
  link, where the address is carried, and what the dashboard says when the trip has no album yet are not recorded in this spec.*

**Boundary**

- AC-19 Given any request that reads or changes a connection, then it is the signed-in account's own connection. A
  request naming another account's connection id answers 404, never 403.
- AC-20 Given a trip site, then no environment variable, file, response or log on it holds a library credential once the
  trip syncs through this road. `/api/health` is byte-identical with the switch on and off and says nothing of the
  library; it still reports the legacy `immich` value, which is true only while the site's own `IMMICH_*` values are set.
  The first version of this criterion had it report the library state; the route is unauthenticated, and the blanket
  invariant behind `sanitizeConfig()` (CLAUDE.md, "Security-sensitive paths") is that no raw trip value is served on
  the strength of a field-by-field judgement that it is harmless. Boundary review finding F3 on #715 found the health
  route disclosing the switch. What the album button needs is read from `GET /api/photo-album/capabilities`, which requires a member's session and answers
  `{ album, upload }`: with the switch on, `album` is whether the site holds a share link and `upload` is false (the site
  sends every photo itself); with it off, both are true when the site's own Immich is configured.

## Contracts

**Tables (one migration, `YYYYMMDDHHMMSS_photo_libraries.sql`, header `-- rollback: compatible — new tables only`):**

- `control_plane.photo_connections` (id, user_id, provider `immich|google_photos`, server_url, public_url,
  credential_ct, credential_key_id, status `active|needs_reconnect`, is_default, last_checked_at, last_error_code,
  created_at; unique (user_id, provider); at most one default per user, by a partial unique index).
- `control_plane.trip_photo_library` (trip_id, sync_enabled default true, updated_by, updated_at). `updated_at` is the
  moment `sync_enabled` last changed value (AC-9).
- **Second migration, `20261130100000_photo_google.sql`** (S3a, `-- rollback: compatible`, three more tables, all new):
  `control_plane.photo_google_albums` (connection_id, trip_id, kind `trip|best`, album_id, product_url; primary key
  (connection_id, trip_id, kind)), `photo_google_items` (connection_id, device_asset_id, media_item_id, best_added) and
  `photo_oauth_states` (state_digest, user_id, session_id, verifier_ct, credential_key_id, expires_at). The first two
  cascade from the connection, so disconnecting removes the maps and touches nothing at Google. Why the maps exist:
  Google gives an album back only to the app that made it and an album has no description to carry Kinerary's marker
  (Immich's name-and-marker match), so which album is a trip's is kept here, never found by title; and Google has no "already
  have these bytes" answer, so the items map is what makes a lost claim not upload twice and what later `update` and
  `best` jobs find their photo by, without searching the library.

**Trip SQLite (site):** `photo_library_jobs` (id, photo_id, photo_seq, op `upload|update|best`, phase_id, status, attempt, claim_token, library_ref,
detail, created_at, finished_at) and `photo_library_albums` (phase_id, album_ref, share_url, updated_at). `photos` gains `best` (0 or 1, who,
when), the reserved mark of P3. All are created in the site's own migration list (`ALTER`/`CREATE IF NOT EXISTS` at boot,
as the site does today).

**Routes**

- Control plane portal (account session): `GET /v1/photo-connections`, `POST /v1/photo-connections/immich`,
  `POST /v1/photo-connections/:id/test`, `PUT /v1/photo-connections/:id/default`, `DELETE /v1/photo-connections/:id`,
  `GET /v1/photo-connections/google/start`, `GET /v1/photo-connections/google/callback` (S3a, merged in #757: `start` answers
  302 to Google, `callback` answers 302 back to `/trips`; both are account-scoped, so a Telegram-minted session gets 403;
  `start` checks, in this order, the session (401, or 403 for a Telegram-minted one), `Sec-Fetch-Site: cross-site` (**403
  `CROSS_SITE_REFUSED`**, before the rate limit is spent or the user's pending connect is replaced; `same-origin`, `same-site`,
  `none` and an absent header pass), then whether the photo library and Google are configured (503), then the connect rate
  limit (429); `callback` answers a caller with **no session 302 `/trips?photo=google_error&code=not_signed_in` whether Google
  is lit, dark or the photo library absent** (so an anonymous request cannot learn whether Google Photos is on), a
  Telegram-minted session 403, and only a signed-in caller of the right scope is told 503 `google_photos_not_configured`; both
  orderings were added by review findings F1 and F2 on #757, `7d9874b2`;
  and `GET /v1/photo-connections` gains `providers: { immich, google }`, `google` true only when the three profile values are
  set), `GET|PUT /v1/trips/:id/photo-library` (organizer). The answer is `{ syncEnabled, switchEnabled, library }`:
  `switchEnabled` is whether the trip's `photo_library` switch is on, so the dashboard can say plainly that copying is off
  at the switch rather than show "On"; `library` is the owner's default connection (id, service, host), never the caller's.
  The PUT body is `{ syncEnabled: boolean }` and nothing else.
- Site, behind `internal()` and reached through the gateway: `POST /api/internal/control-plane/photo-library/claim` and
  `.../result`, shaped like `group-photo/claim` and `group-photo/result`; the gateway's `tripPhotoRoute` grows the
  matching two paths. The site also gains the member-only `GET /api/photo-album/capabilities` (AC-20).
- Control plane, `control-plane/api/src/photo-library-poller.ts` and `photo-library.ts` (one adapter per service behind
  one interface: `ensureAlbum` (takes the trip's id, for the marker, and, since S3a, a `kind`, `trip` or `best`, which Immich
  ignores), `upload`, `describe`, `addToBest`, `shareLink`, `check`; no delete, P1). Besides having no delete call, the guarded fetch under every library call sends only GET,
  POST or PUT, checked at run time before the address is looked at, so a cast, a lower-case spelling or a later edit
  cannot make a DELETE (`method_not_allowed`). Since S3a there is one opt-in: `allowPatch`, set by the Google
  adapter alone, adds PATCH (Google's `mediaItems.patch` is its documented way to rewrite a description, P2). Immich and
  everything else still cannot send PATCH, and DELETE has no switch. "No DELETE anywhere" means no DELETE is ever sent
  *to a library*: the portal's own `DELETE /v1/photo-connections/:id` and the deletion of Kinerary's own rows are
  unaffected.

**Config:** `photo_library.credential_key_secret_ref` (the encryption key), `photo_library.allowed_private_hosts`,
and, for Google Photos (S3a), three more keys **in the same `photo_library` block of the architecture profile**:
`google_photos_client_id` (an OAuth client id ending `.apps.googleusercontent.com`), `google_photos_client_secret_ref` (a
secret reference) and `google_photos_redirect_uri` (https, or http on a loopback name only; no credentials, query or
fragment). All three are needed together: with none, or with only some (logged at start, naming the missing ones), Google is
dark and its routes answer 503 `google_photos_not_configured`. Because they sit inside the block, a typo in one of them sets
the whole `photo_library` block aside, Immich too (the existing rule for an invalid block). All are references or ids;
none names a host (hard rule 6). An earlier version of this spec put the Google keys under `web.`; nothing under that name
was ever built. Why they are in the control plane's block is not recorded beyond what the code shows: the code exchange,
the refresh and the client secret are all the control plane's, and the redirect address is fixed in the profile and never
taken from a request.

**Switch:** `photo_library`, surfaces `site` and `control_plane` (the registry's surfaces are `relay`, `site`, `companion` and `control_plane`; there is no `web`), `memberVisible: false`, default off; in
`shared/feature-switches.js`, `control-plane/worker/control_plane_worker/feature_block.py` and the recent-changes test,
in registry order.

**Files expected to change:** `server/server.js` (the three Immich call sites), a new
`server/photo-library.js`, `control-plane/runtime-gateway/server.js`, the two new control-plane files above, the portal
routes in `portal.ts`, `config.ts`, `web/` (the dashboard section, `web/src/pages/PhotoLibrary.tsx`, and the trip toggle,
`web/src/pages/TripPhotoLibrary.tsx`), `trip-web/src/immich.tsx` and `shared/feature-switches.js`. The first version also
listed the bot's notice copy; since 2026-12-01 (L5) the bot says nothing of a library, so that entry is gone. What was
left of it on `main`, `autosaveNoticeWithLibrary` in `control-plane/api/src/relay/photo-copy.ts` and its test
(`control-plane/api/test/photo-copy.test.ts`), had no caller outside that test, so no group was ever told; both were removed
in the `chore/699-follow-ups` change (2026-12-09).

## Non-goals

- Reading a user's library, listing their photos, or importing from it. Kinerary writes to an album it made and reads
  back only what it needs to find that album.
- Several libraries for one trip, or a library per co-organizer (L1).
- A second Immich server per user (L3).
- Faces, tagging, or any use of the library's own recognition (LM5).
- Moving photos already on the site into the library, except by the owner's "copy the existing photos" button.
- Building the AI that selects the best photos. P3 keeps the mark and its mirroring. The selector is to be a
  **separate, stand-alone service**, designed later (open question 1); nothing here builds, calls or waits for it.

## Security and boundary notes

- **The credential.** Encrypted at rest with a key the deployment supplies by reference; decrypted only in the poller
  and the connection test, never returned, never logged (AC-3). The redaction list (`redaction.ts`) gains the field
  names. A trip site never has it, so a compromised site cannot read the library (the point of decision 1).
- **A server fetches an address a person typed (AC-4).** This is the classic request-forgery shape: the guard is on the
  resolved address, not the string, and runs on every call, since a name can start resolving somewhere else. The
  deployment that keeps its Immich on the home network names that host in the allow-list; everyone else gets the
  public-address rule only.
- **The Immich key's permissions.** What Kinerary does with a connection needs these on the key: `asset.upload`,
  `asset.update`, `album.read`, `album.create`, `albumAsset.create`, `sharedLink.read` and `sharedLink.create`. The
  connect step on the dashboard lists them. The connection test needs `album.read` (never `users/me`: a narrow key lacks
  `user.read`), and a 403 names the missing one. The list has been exercised **only against a stand-in
  Immich**, until the manual staging test (Test plan) runs it against the owner's real one. What a missing permission
  does depends on the call. No share-link permission leaves a note on the connection (`key_lacks_share_permission`) and
  the photo still lands; no permission to mark a favourite is only logged, and the photo is still in "Best of". Any other
  call a key is refused (401 or 403) fails that job and makes the connection `needs_reconnect` (`invalid_key` or
  `key_lacks_permission`), as AC-6 says.
- **OAuth (AC-16).** Authorization code with PKCE, `state` bound to the session, the redirect address fixed in the
  profile and never taken from the request, the narrowest scopes that let Kinerary create and fill its own album. As built
  as built in S3a, see "S3 as built".
- **Connection attempts are rate-limited per account** (`photo-attempt-limit.ts`): 5 connects and 10 tests per account per
  rolling 10 minutes, counted in the process's memory (a restart resets them). Attempts are counted, not successes, because
  the outbound call is what is bounded: without a limit one signed-in account could make the control plane hammer any
  address, or the library's own API, in a loop. Google's `start` shares the connect limit (5).
- **The Immich connect check** asks the key what it may do, `GET /api/api-keys/me` (a key may always read about itself),
  and refuses a key missing `asset.upload`, `album.read`, `album.create`, `albumAsset.create` or `asset.update`, by name, at
  connect time rather than on the first photo. An Immich that does not answer it is trusted as before; a key of `all` passes.
  Share-link permissions are not required here (no link is made without them).
- **Boundary review applies** (CLAUDE.md "Security-sensitive paths"): `boundary-reviewer` with live request/response
  evidence for AC-10, AC-19 and AC-20 before S1 merges. `authRequired` is not an organizer check: the trip setting uses
  the organizer gate, the account routes use the account session.
- **What the family's photos do.** They leave the family's site for the owner's library. That is the owner's own
  choice. Since 2026-12-01 (L5) the group is not told by the bot; the organizer dashboard says whose library receives
  copies, and an organizer can turn it off at any time (AC-9).

## Test plan

Tests are written from the criteria first.

- `control-plane/api/test/photo-connections.test.ts` (own `cptest_*` database): AC-1, 2, 3 (a scan of every response
  and log for the test key), 5, 6, 19.
- `control-plane/api/test/photo-library-address-guard.test.ts`: AC-4, with loopback, link-local, `169.254.169.254`, a
  private range, a redirect, a name that resolves to a private address, and the allow-list.
- `control-plane/api/test/photo-library-poller.test.ts`, against a stand-in Immich and a stand-in gateway: AC-7 to 9,
  12 to 15, with a lost claim and a failing library.
- `tests/photo-library-site.test.js`: AC-8, 11, 13, 15, 20, 21 (the description, and that a draft moment never appears in it),
  22 (byte-for-byte), 23 and 24 on the site; the legacy path is unchanged with the switch
  off.
- `control-plane/api/test/photo-google.test.ts` (S3a; it was planned as `photo-library-google.test.ts`), with the
  stand-in `photo-google-standin.ts`: AC-16 to 18 against a stand-in Google, including a wrong `state`, PKCE enforced, a
  revoked token, the redaction of the OAuth values, and that no DELETE can be sent. And `web/src/pages/PhotoLibraryGoogle.test.tsx`
  (S3b): the Google tile, the explanation step, the return from Google and the reconnect road.
- Manual, once: connect the owner's Immich on the dashboard, upload one photo to the staging trip, see it in the album
  and the share link open; then the same for a Google Photos test account.

## Rollout and regression

- **S1** the connection (tables, encryption, address guard, Immich adapter, dashboard section). Nothing syncs yet.
- **S2** the sync road and the trip setting; the switch `photo_library` on for a staging trip, then one real trip.
  *Superseded by the decisions agreed 2026-11-28, below: no real trip in S2.*
- **S3** Google Photos: built and merged (#757, #745, 2026-12-01), dark until the profile values are set. See "S3 as built".
- **S4** (**after 6 December 2026**, recorded 2026-12-01; the reason is not recorded here) move the one trip that has a per-site key: the owner connects Immich on the dashboard, the switch goes on for the trip, one photo is
  checked, and the trip's own `IMMICH_*` values come out of the site's environment and the deployment repo's copy. The
  one live trip that uses a per-site key today is the only one this touches.
- A migration and an auth/boundary path are both in scope, so a **regression plan** (`regression-planner`) is owed
  before the merge to `main` that carries S1. The PRs that add code behind the switch carry the assessment.
- Every trip is untouched until its switch is on.

**Decided 2026-11-28, for S2:**

- **S2 reaches no live trip.** The one live trip with a per-site key takes it at S4, not before. The poller starts only
  when the profile has a `photo_library` block with `credential_key_secret_ref`; without it the control plane says so once at
  start and no trip's photos are copied, whatever its switch says.
- **Staging only first.** The poller has never run against a real site: the manual staging test (Test plan) is owed
  before the merge to `main`, and #715 is released only from a commit that also holds #713 (which registers the switch).
- **Two VM restarts** in taking it. *(Which two restarts: not recorded.)*
- **The credential key comes from a secret file**, named by the profile's
  `photo_library.credential_key_secret_ref`.
- **A second album per phase, on that trip at S4, is accepted.** The albums the trip's own `IMMICH_*` path made carry no
  Kinerary marker, so albums are matched by name and marker (Behaviour, Immich) and Kinerary makes its own beside them
  rather than adopt them, so two albums exist for a phase on that trip. *(Why it was accepted: not recorded.)*

## S3 as built: Google Photos (built and merged 2026-12-01, dark)

**Status.** Both PRs are merged into `main` (2026-12-01): #757, `feat/699-s3a-google-photos-cp`, the control plane, and #745,
`feat/699-s3b-google-photos-web`, the dashboard. This section was first written from the diffs of the branches
(`8b54c9c6`, and `4d2c6847` with `b4d7bc37`), not from running their suites, and has **not been re-read line by line against
the merged code**. What was re-checked on 2026-12-09, against `main`: the start and callback ordering (Routes), the callback's
`not_signed_in` row, the AC-18 state and the status of the branches; the rest stands as first written. The web half
reads the `providers` answer and falls back to a disabled Google tile that says "Coming soon" when the server does not send it. "Dark" now has one
layer: a 503 `google_photos_not_configured` until all three `photo_library.google_photos_*` profile values are set (Config).

**Review findings on #757 (`7d9874b2`).** F1: `start` refuses `Sec-Fetch-Site: cross-site` (Routes). F2: an anonymous
callback is the same 302 `not_signed_in` lit or dark (Routes). F3: log redaction covers OAuth `code=` and `state=` in free text.
F4: an album's `productUrl` is stored only for an https address on `photos.google.com` or `photos.app.goo.gl`, else null. The
same commit documents, in a test, an **open risk left unfixed**: connecting again, possibly as another Google account, keeps the
connection id and the album mapping of the first, and the stale mapping is dropped only when Google answers 404 for it
(`photo-google.test.ts`, "OPEN RISK"). The reasons for the order in F1 and F2 are the ones in the code comments in `portal.ts`;
no other rationale is recorded.

**Real Google has never been run.** The adapter is written against Google's documented Library API as changed on 31 March
2025 (an app sees and changes only what it created) and has run **only against a stand-in**
(`control-plane/api/test/photo-google-standin.ts`). Three points are marked `UNCERTAIN` in `photo-google.ts` and are what a
real test checks first: (1) whether a refreshed access token can come with a rotated refresh token (Google documents none,
so none is kept); (2) whether a 403 can mean the Photos Library API is not enabled on the Google Cloud project (read as the
deployment's own fault, so it never flips a user's connection); (3) whether Google refuses an album add of an item already in
it (so a second add is never sent). The brief for this update also says a real-Google checklist of nine points is pending
the owner's Google Cloud project, and that a consent screen left in Google's testing mode expires refresh tokens after 7 days.
**Neither is in the tree or in a handover this update could read, so both are unverified here and the nine points are not
listed.** If the 7-day rule holds, such a connection falls to `needs_reconnect` after a week through the AC-6 road
(`invalid_grant`).

**The sign-in** (`photo-google-connect.ts`, `photo-google.ts`): authorization code with PKCE (S256), `access_type=offline` and
`prompt=consent` (Google sends a refresh token only on a consent screen). The `state` is 32 random bytes, stored **as its
SHA-256 only** in `photo_oauth_states` with the PKCE verifier sealed under the connection-credential key. *Why a table:*
the state is the only thing that ties Google's answer to the person who asked, so it is bound to the user **and** the web
session that started it, lives ten minutes, and is single use: it is `DELETE`d to be read, in one statement, before
anything else is looked at, so a replay, a wrong session and an `error=` answer all spend it. One pending flow per user: a
new start replaces the last. The refresh token is sealed with **the same AES-256-GCM key as an Immich key**
(`photo-credentials.ts`; the connection id and user id are bound in as additional data), so one rotation story covers both.
A second connect replaces the first in place (L3). Google's own error text is never echoed or logged: the redirect carries a
fixed code.

**Scopes** (the narrowest the calls need; all three are required, and a person who unticks one at Google's screen is refused,
naming it): `photoslibrary.appendonly` (upload, create items, create albums, add to an album),
`photoslibrary.readonly.appcreateddata` (read back an item Kinerary made, to see whether a mapping is still true) and
`photoslibrary.edit.appcreateddata` (the description, P2). Not asked for: the user's own library, and the sharing scope
(removed by Google). The library is never listed or searched; nothing is ever deleted (P1).

**Google's callback answers** with a 302 to `/trips?photo=google_connected` or `/trips?photo=google_error&code=<code>`. The
codes, all fixed text, never Google's:

| Code | When |
|---|---|
| `access_denied` | Google answered `error=access_denied` (the person refused) |
| `google_refused` | Google answered any other `error` |
| `state_invalid` | the state is missing, malformed, unknown, spent, expired, or another user's or session's |
| `code_rejected` | Google's token endpoint refused the code (`invalid_grant` or another 4xx) |
| `exchange_failed` | no usable code came back, the sealed verifier would not open, the token call failed otherwise (an unreachable Google; a wrong client id or secret too, which is also logged loudly as the operator's), or the callback threw |
| `no_refresh_token` | the exchange worked and carried no refresh token |
| `scope_missing` | Google's granted scopes lack one of the three |
| `not_signed_in` | the browser arrived with no session (answered before the configuration is looked at, so the same whether Google is lit or dark) |
| `not_configured` | the three profile values, the encryption key or the client secret did not resolve |

The brief for this update listed eight codes; `state_invalid` is the ninth and is in the code. The web maps these to plain
sentences, a code it does not know to a general one, and it never shows the code; it also maps four spellings the server
does not send (`google_denied`, `token_exchange_failed`, `google_not_configured`, `rate_limited`), harmless but dead.

**One album per trip (L2).** Which album is a trip's is kept in `photo_google_albums`, never searched by title (Google
gives back no marker and listing would read the user's albums). The album is named like the trip (its title, else its
destination, else the name the job brings), cut to Google's 500 characters; "Best of <trip>" is a second album. Descriptions
are cut to 999 characters with an ellipsis. Google has no favourite call, so `addToBest` only adds to the album. The photo's
original bytes go up untouched (AC-22); an item already mapped and still known to Google is not sent again, and the residual
window is a crash between Google answering and the mapping row being written, which would upload that one photo twice on the
retry.

**Failure meaning.** A revoked or expired refresh token (`invalid_grant`), or a 401 or 403 on a call, makes the connection
`needs_reconnect` (AC-6). A wrong client id or secret on the profile (`invalid_client`) is the deployment's, so it is
`client_rejected`: loud for the operator, and no connection changes. With Google dark while an owner has a Google connection,
the poller claims nothing for that trip and says so.

**Tests.** `control-plane/api/test/photo-google.test.ts` and `web/src/pages/PhotoLibraryGoogle.test.tsx` (Test plan).
`google-id-token-db.test.ts`, `migrations.test.ts` and `photo-connections.test.ts` also changed in S3a.

## Decided 2026-12-01

- **L5 changed (Dror).** The group is not told by the bot that photos are copied to a library; the organizer dashboard says
  whose library receives copies. Rejected: the first version, "and copied to <owner's name>'s photo library" added to the
  group's one-time notice. *Reason: not recorded — ask Dror.* Since #759 (merged 2026-12-01) the trip's setting names the
  owner (Behaviour, "On a trip"). Still open for the developer and the lead: no acceptance criterion carries this notice. If
  one is wanted, a candidate: "AC-25 Given an organizer opens the trip's photo-library setting, then it says whose library
  receives the copies, and no message to the group's chat mentions a library." *Not added: it is a requirement nobody has
  stated.* The base notice in `x-trip-photos-and-moments.md` (L2, AC-12) is unchanged and still says the photos are saved
  to the trip album.
- **The best-photo selector is a separate, stand-alone service**, designed later, after the trip that ends on 6 December
  2026. #699 keeps the `best` mark and its mirroring (P3) and builds no selector. Its requirements are in the owner's
  notes folder (`specs/`, `2026-11-29-best-photo-album-requirements.md`); that file is the source for what follows, it
  is not in the repo. It is started from the dashboard or from the trip's chat, reads the trip's photos through the owner's
  connection under #699's rules, holds none of the trip site's keys, and connects to an album-printing service; where "best"
  is chosen, how a print order is approved (it costs money) and how its mark feeds "Best of" are left to its designer.
- **S4 is after 6 December 2026.** *Reason: not recorded here.*
- **Unmarking "best" leaves the photo in "Best of <trip>"** (AC-23 is unmet by design). Already stated in AC-23; recorded
  here as part of this update's brief. Reason: P1, no delete is sent to a library.

## Open questions

1. **Where does the AI that selects the best photos run?** *Answered 2026-12-01: in a separate, stand-alone service, not
   in #699 and not in the library* ("Decided 2026-12-01"). Still open for its designer: how its mark feeds the existing
   "Best of" album (P3).
2. **Backfill button.** Agreed in principle; its wording and where it sits on the trip's dashboard page are for S2.
   *(Not found built on `main`, checked 2026-12-09.)*
