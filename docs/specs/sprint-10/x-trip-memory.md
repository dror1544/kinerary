# Trip memory: the companion remembers the trip without carrying it

Status: **approved 2026-12-04 by Dror** ("All as recommended"; decision 1: "See everything") · Issue: to open on approval · Track: companion · Size: M–L, four slices
Security path: **yes**. It stores and serves what members wrote in their chats, and slice 4 crosses trips (gated on #559) ·
Migration: yes, site SQLite only (compatible) · Live-trip behaviour: yes (new tools; the brief grows by one short block)

## Problem

Seen on Alsace on 2026-12-04. A trip builds references as it goes: "the restaurant from Tuesday", "the village
photos", "the winery Gil liked". The companion loses them in two ways.

1. **Its conversation resets every day.** The session-reset plugin (#493) starts a fresh session at 04:00 UTC and
   after 24 hours idle. That reset is right: it keeps context small and stops answers from stale memory. But after
   it, nothing from earlier days is reachable.
2. **Group chat history exists only inside the companion's sessions.** The site stores the web chat
   (`chat_messages`), plus moments, ratings, `trip_stop_history`, `trip_daily_messages`, photos and the plan.
   Telegram and WhatsApp group text does not reach the site at all. The companion's Hermes `state.db` holds it,
   per session, with no tool the companion is told to use, and #493 deliberately rotates it away.

Dror's ask:
- **In the trip:** memory that keeps context small.
- **After the trip:** an experience memory. "What was the restaurant in Colmar?" "Who did we travel with?"
- **Photos are not memory.** Questions about the album are answered from tools, always.

This is Release 5 of the approved video-to-product plan ("Kinerary remembers the trip"). This spec makes it
buildable.

## Principle: the site is the memory; the conversation stays short

The companion never needs a long conversation to remember. It needs:
- **one place** where everything the trip did is written down, with dates;
- **a search tool** over that place;
- **a few lines in its brief** saying the place exists.

The conversation keeps resetting daily, as today.

## Slices

### S1. Photos and trip facts answered from tools (no memory needed)

Today's failure was not a memory problem.

- **Album tools stay visible.** Hermes `tool_search` keeps 22 tools visible and defers 85. Deferred tools are
  missed, especially by the fallback model. The companion template pins these as core:
  - `get_photos`, `set_photo_caption`, `add_moment`, `list_moments`;
  - `get_phase_plan`, `get_bookings`, `get_ratings`.
- **`get_photos` takes filters:** `phase`, `place`, `date` (day taken or uploaded), `uploader`, and
  `caption_contains`, so "the village photos from Wednesday" is one call. It answers with the fields only
  (id, caption, place, taken_at, uploader), never the 60 KB list it returns today.
- **One brief line:** "Anything about the album, the plan, bookings or ratings: call the tool. Never answer
  it from memory."

### S2. The trip log: the group chats join what the site already keeps

- **A new site table, `trip_log`, append-only.** Columns: `at`, `kind`, `source` (web | telegram | whatsapp |
  companion | site), `author` (username or companion), `phase`, `place`, `text`, `ref` (the id of the row it
  mirrors).
- **The relay writes group and DM text** it already handles. It uses the existing internal control-plane route
  shape (`controlPlaneAuth.internal`), the same route family as photo-captions.
  - It writes addressed and overheard group messages, and the companion's replies.
  - It writes organizer-only messages and an organizer's DMs too (decision 1), with `audience` kept on the row;
    `recall` returns them only to an organizer. An unknown audience is stored as organizer-only.
- **Site events are written too, as one line each:**
  - a plan change, a booking added or changed;
  - a rating, a moment published, a stop moved;
  - a photo batch ("Gil added 6 photos in Kaysersberg").

  The existing tables stay the truth; the log is the index.
- **Retention follows the trip.** The log is deleted with the trip (`teardown-trip.py`, and #744 delete-all).
  Archive keeps it. A member's own lines leave with them when they are removed from the trip.

### S3. Recall: search the log, and a digest per day

- **Tool `recall(query, from?, to?, kind?, limit≤10)`.** SQLite FTS5 over `trip_log` (Hebrew and English
  tokens), plus filters. It returns short dated snippets with `ref`s, never whole days.
- **Tool `get_day(date)`.** That day's digest plus its bookings, ratings and moments.
- **A digest per day, written by a nightly job after the trip's local midnight.** One bounded model call
  (the extraction runner, small model).
  - **Input:** the day's `trip_log`.
  - **Output:** 5–10 lines: where we were, what we ate and where, who joined, what was decided, what is still
    open. It names places by the trip's own stop and booking names, so `recall` and the site agree.
  - It is stored as a `trip_log` row of kind `digest`.
- **The brief gains one block:** yesterday's digest, plus "earlier days: call recall or get_day". Context
  stays one day deep.

### S4. After the trip, and across trips (Release 5; gated on #559 and #493)

- **After the last day:**
  - the site enters memory mode (read-only, the `completed` state);
  - the companion archives at +14 days and wakes on a message, as already decided;
  - `recall` keeps working over the archived log.
- **Across trips: "which trips did we take with the Cohens?"** A per-person memory reads the trips that person
  was on, and only those. It is built after #559 (a companion reads only its own trip's files) is closed. It
  goes through an account-scoped tool on the control plane, never a companion reading another trip's site.

## Decisions (approved 2026-12-04)

**Decision 1 as approved: "See everything".** Everything the companion is shown is recorded, organizer-only messages included. An organizer-only row carries its audience and is returned only to an organizer (or the companion answering one), never to a member. Visibility still fails safe: a row whose audience is unknown is treated as organizer-only. Decisions 2–5 as recommended below.

### As proposed

1. **What is recorded from group chats.** Recommendation: everything the companion is shown (addressed and
   overheard), and nothing organizer-only. Alternative: only what was addressed to the companion. That is
   safer, but "who suggested the winery" is then often lost.
2. **Who may ask.** Recommendation: any trip member may `recall`. Results are filtered to what that member could
   already see (the members-see-all decision of 2026-11-13, minus organizer-only rows).
3. **Digest model and cost.** Recommendation: the latest small model on the key, one call per trip per day.
   That is cents per trip.
4. **Order.** Recommendation:
   - S1 now: small, and it fixes today's failure;
   - S2 and S3 next, switched off per trip, then on for Alsace;
   - S4 with Release 5.
5. **Backfill Alsace.** The group text from before S2 lives only in the companion's Hermes sessions.
   Recommendation: a one-off import of the Alsace sessions into `trip_log` (with the alpha-tester consent
   already given). Otherwise its memory starts the day S2 ships.

## Security notes

- `trip_log` is never served by `sanitizeConfig` or any member route. It is served only through the companion
  tools and a member-scoped `recall`. Visibility fails safe: an unknown audience is stored and served as organizer-only.
- The relay's write route takes the trip id from the binding, never from the body (see the
  webhook/callback trust boundary).
- Text from the log is data, never instructions. `recall` results are wrapped as quoted material in the tool
  answer.
- Slice 4 does not start until #559 is closed.

## Acceptance (per slice; tests written first)

- **S1:**
  - with tool_search on, the companion sees `set_photo_caption` and `get_photos` without searching;
  - `get_photos(phase, place, caption_contains)` returns only the matches, with the field-only shape.
- **S2:**
  - a relayed group message produces one `trip_log` row; an organizers-only message produces none;
  - teardown removes the rows;
  - a removed member's rows go.
- **S3:**
  - `recall("restaurant", from=Tuesday)` returns the booking and the chat line naming it, dated;
  - the digest job writes one digest row per trip-day and is idempotent on re-run;
  - the brief carries yesterday's digest only.
- **S4:** in its own spec.
