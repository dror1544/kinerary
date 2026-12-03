# Photo insights on request: a model looks at the trip's photos after the trip

Status: draft (2026-12-03, direction from Dror; **not for the current trip**) · Issue: none yet · Track: video look / memory albums ·
Size: M · Tier: High (sends a family's photos to a model) · Security path: yes (reads photo files, calls a model provider) ·
Migration: no (trip SQLite table) · Live-trip behaviour: none until asked

## Direction (Dror, 2026-12-03)

If asked, a model can look at the photos already on the trip's site and analyse them (understand the photo, find where it
was taken, and so on) so the trip can offer smart insights **later, after the trip**. It does not need to run during the trip.

## Problem

The album holds hundreds of photos by the end of a trip, with little about them: a sender, a day, a stop, sometimes a caption.
The memory album, the highlights and the "what did we do on day 3" questions all need to know what each photo shows and where it
was taken, and nobody will caption three hundred photos by hand.

## Decisions to take before building (none taken yet)

1. **Who asks.** An organizer, per trip ("analyse our photos"), never automatic and never on a member's say alone.
2. **Which model and where it runs.** A provider model reached by the relay or the worker, or the photo library's own analysis
   (Immich already reads GPS and can search by scene). The owner decides; the answer sets the privacy text and the cost.
3. **Cost and size.** A budget per trip and a per-run cap (photos per run, retries), reported before it starts.

## Constraints (from the published privacy policy and earlier decisions)

- **Places and views, not people.** Use scenes, landmarks, text on signs and the time and place stored in the file. Never name or
  identify a person, never use face recognition (a stated non-goal), and treat a photo showing people, and above all children, as
  not to be described beyond "a group photo at <place>".
- **The photos stay with the trip.** Results are shown to the trip's members only and are never shared outside the trip. Anything
  a later album or video shares keeps the rules of the shared-album decision (place and season only; no person; location, time
  and camera details stripped).
- **Location history is kept** (Dror, 2026-11-30): the file's GPS and the stop it falls in are inputs and stay.
- **The model's words are data.** Text a photo contains (signs, menus) is never an instruction to anything.
- **Reversible.** An organizer can delete a trip's insights, and a deleted photo loses its insight with it.

## Behaviour (outline)

- **Start:** an organizer asks the companion, or presses "Analyse photos" in the organizer area. The site shows how many photos,
  the estimated cost and the model, and asks to confirm. Nothing runs before the confirmation.
- **Run:** a resumable background job reads each photo not yet analysed (oldest first), skips any already done with the same
  version, and stores for each: a short description, tags (scene, food, landmark, activity), a best guess of the place with how
  sure it is, the stop and day it belongs to, and whether people are in it (a flag, not who).
- **Site data (SQLite, additive):** `photo_insights(photo_id TEXT PRIMARY KEY, summary TEXT, tags TEXT, place TEXT,
  place_confidence REAL, stop TEXT, has_people INTEGER, model TEXT, version INTEGER, created_at TEXT)`; a job row with
  counts, cost so far and state.
- **Use:** the companion and the memory album read insights through the trip's own tools (members read, organizers run and
  delete). Questions like "which day did we go to the market" and "show our best food photos" are answered from them.

## Acceptance criteria (draft)

- **AC-1** Nothing is analysed until an organizer confirms a stated count, cost and model; a member's request does nothing.
- **AC-2** A run is resumable and idempotent: a photo with an insight of the current version is skipped; a failed photo is
  retried a bounded number of times and reported, never silently dropped.
- **AC-3** No insight names or describes a person; a photo with people is flagged and described only by place.
- **AC-4** The photo's bytes go only to the chosen model provider named in the privacy text, never to a log, and the insight
  rows never contain the file's bytes or its full GPS beyond what the album already shows.
- **AC-5** Insights are readable by the trip's members only; an organizer can delete them all; deleting a photo deletes its insight.
- **AC-6** The cost cap stops the run and says so.

## Not now

Not built during Alsace (running 2 to 6 December 2026). Revisit after the trip, with the first real album as the test data.
