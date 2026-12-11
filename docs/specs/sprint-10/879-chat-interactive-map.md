# Chat interactive map, and wider media in the chat

Status: approved (2026-12-09, by Dror; open questions not answered, recommendations apply; build starts 2026-12-10 22:10) · Issue: #879 · Track: chat · Size: L · Tier: Normal
Security path: yes (a new field accepted from the relay and served to members; text from a geocoder reaches the DOM) · Migration: yes (compatible) · Live-trip behaviour: no (the map tool is off until `MAP_SNAPSHOT_TOOL=1`; the new card ships behind a feature switch, off)

## Problem

Since #786/#788 the companion can put "a map of these places" into the web chat. What arrives is a **static 600×400 PNG** posted as
its own companion row (`relay/web/outbound.ts`, token `[[map:<id>]]`, `map-snapshot.ts`). Three things are wrong with it from the
reader's side:

1. **It is small and dead.** A chat bubble is capped at `max-width: min(292px, 82%)` (`.video-layout .chat-bubble`,
   `styles.css`). A map with eight numbered pins squeezed into 292 px cannot be read, cannot be zoomed, and a tap does nothing.
2. **The details are somewhere else.** The pin numbers mean "visit in this order", but the name, address, rating and what to do
   there are in the message text above, or in the plan. The reader flips between a picture and a paragraph.
3. **Media is treated as text.** Photos in the chat sit in the same narrow bubble. WhatsApp, which the families already use, gives
   a picture or a map most of the screen width, with the caption underneath.

The dashboard already has a real interactive map (`InteractiveMap` in `App.tsx`: MapLibre, raster OSM style, next/previous, 2D/3D).
The chat should reuse its engine, not grow a second one, but a chat is a **scrolling surface**, and that is the hard part:
a map that eats one-finger drags makes the conversation impossible to scroll past.

## Behaviour

### 1. Media messages are wide

A message whose content is a map or photos is a **media message**. It leaves the 292 px text cap:

- Width: the message column minus its side margin, up to **520 px** (`min(100% - 16px, 520px)`), so on a phone it is nearly full width
  and on the desktop dock it stops being a billboard. Text messages keep today's cap.
- The bubble padding around media is 3 px (WhatsApp-style): the picture or map is the bubble, a caption sits under it inside the
  same bubble, then the time and delivery state as today.
- Alignment, tail and colours follow the sender exactly as for text (own messages right, others left; mirrored in Hebrew).
- A photo keeps its own aspect ratio, clamped to between 3:4 (tall) and 16:9 (wide); the space is reserved from the stored
  width/height **before the image loads**, so the chat does not jump when it arrives. A map is 4:3.
- Several photos in one message become a grid: 2 side by side, 3 as one large and two small, 4 as 2×2, more than 4 shows "+N" on the
  fourth. A tap opens the existing photo viewer at that photo, with swipe between them.

### 2. The map card

The card has two parts, one above the other, inside one media bubble:

```
┌──────────────────────────────┐
│                      [+][−][⤢]│   map area, 4:3
│     ①───②                    │   numbered pins, dashed route
│          ╲                   │   selected pin larger, ringed
│           ③        (you)     │
├──────────────────────────────┤
│ ‹ │ 2  Café de la Poste     │ › │   detail strip: ONE place at a time
│   │ Café · Rue Berthe 4     │   │   name, kind, address
│   │ ★ 4.6 (family 3)  Open  │   │   rating, hours when known
│   │ [Navigate]  [In the plan]│   │   actions
│   │        ● ○ ○             │   │   position dots
└──────────────────────────────┘
```

**The detail strip** shows the details of the **selected place**: its number and name, what kind of place it is, the address, the
rating, opening hours when known, and two actions (navigate in the viewer's own navigation app, as `GoChip` does today; open in
the plan when the place is in the plan).

**Moving between places** works three ways and all of them keep the map and the strip in step:

- **Swipe the strip sideways** (it is a snap-scrolling row, one place per snap). When the snap settles on a place, the map flies to
  it, its pin grows and the other pins return to normal size. During the swipe nothing moves on the map.
- **Tap a pin**: the strip scrolls to that place.
- **‹ › buttons** at the strip's edges (and the arrow keys when the strip has focus): previous and next in route order. These are the
  non-gesture way and are required (see Accessibility). In Hebrew the strip runs right to left, and "next" is on the left.

When the map opens, place 1 is selected and the map is fitted to show **all** pins (the overview); selecting a place pans to it
**without changing the zoom the reader chose** unless the place is outside the view. A **fit all** control returns to the overview.

**Tapping the strip's body** (not an action) expands the place: the strip grows upward to about 40% of the card (never beyond the
card) to show the longer description, all hours and the family's comments on it; tapping again, or swiping down on it, collapses it.
The strip is part of the card, **not an overlay on the chat**: it never covers other messages.

**The expand control (⤢)** opens the same card full screen (a viewer, like the photo viewer): the map fills the screen, the strip
becomes a draggable bottom sheet with three heights (peek: name and rating; half: details; full: everything), and a close button
and the system back gesture return to the chat at the same scroll position. State (selected place, zoom, centre) carries over both
ways.

### 3. Gestures: the chat keeps its scroll

The rule: **one finger always belongs to the chat; two fingers belong to the map.** This is how embedded maps behave on Google
Maps embeds and most web pages.

| Input | On the map area | On the detail strip |
|---|---|---|
| One-finger vertical drag | scrolls the chat (the map does not move) | scrolls the chat |
| One-finger horizontal drag | scrolls the chat (nothing to scroll sideways) | swipes between places |
| Tap | selects the pin under the finger; a tap on empty map does nothing | expands/collapses the place |
| Two-finger drag | pans the map | – |
| Two-finger pinch | zooms the map | – |
| Double tap, one-finger zoom, rotate, tilt | **off** (accidental in a scrolling list) | – |
| Mouse wheel | scrolls the chat; **Ctrl/⌘ + wheel** zooms the map | – |
| Mouse drag | pans the map (a mouse has no scrolling conflict) | – |

- Implementation basis: MapLibre's **cooperative gestures** (`cooperativeGestures: true`), with `dragRotate`, `touchPitch`,
  `doubleClickZoom` and `touchZoomRotate`'s rotation disabled. The map element carries `touch-action: pan-y` so the browser keeps
  one-finger vertical scrolling for the chat; the strip carries `touch-action: pan-x pan-y` and handles the horizontal axis itself.
- **The hint.** A one-finger drag on the map shows a short, non-blocking overlay on the map: "Use two fingers to move the map" /
  "השתמשו בשתי אצבעות כדי להזיז את המפה" (desktop: "Hold Ctrl and scroll to zoom the map"). It fades after 1.2 s, is not announced
  to screen readers, and is shown at most once per map per session.
- **Visible zoom buttons** (+ and −) sit on the map. They are the only zoom a person without two fingers (one hand, a mouse, a
  switch device, a motor limitation) has, so they are always there, not only on desktop.
- The chat's own gestures (pull to load older messages, swipe to reply if it exists, dock drag handle) are never started from a
  two-finger touch on the map.
- Scrolling momentum: a fling that starts on the map continues through it; the map never stops a fling.

### 4. When the live map is not available

- **Poster first.** The card always renders the stored PNG immediately at the final size (so layout is stable and the first paint is
  instant). The live map is created only when the card is within one screen of the viewport (IntersectionObserver) and replaces
  the poster without a flash.
- **At most two live maps** exist at a time across the chat. A card scrolled far away destroys its map and returns to its poster
  (the WebGL context limit on phones is real). The selected place and zoom are kept in the card's state and restored.
- **No WebGL, a tile or style failure, a slow network (no map after 8 s):** the poster stays as it is (pins are not redrawn on a picture),
  the detail strip and the ‹ › buttons still work and change the place whose details are shown, and a small "Open in Maps" link
  opens the whole route in the viewer's navigation app.
- **Older clients and other channels** (Telegram, WhatsApp, a site build that does not know the card) keep receiving the PNG and the
  words, exactly as today. The interactive card is an addition on the web chat, never a requirement for the map to be useful.

### 5. What the details are, and where they come from

Each place has: `name`, `kind` (café, museum, hotel…), `address`, `lat/lng`, optional `rating`, optional `hours`, optional `blurb`,
and optional `plan_ref` (an itinerary item or booking of this trip).

1. **The geocoder** (what `map-snapshot.ts` already queries) gives name, address, category and position. This is the floor: every
   place has at least these.
2. **Match to the trip.** When a place matches an itinerary item or booking of this trip by name and proximity, the card uses the
   trip's own data: the plan text, the booking's dates, the family's ratings (`star-rating.tsx`, the venue ratings the site
   already stores) and comments, and "In the plan" becomes available. This is resolved **in the viewer's browser from the data the page
   already fetches** (the same way `chat-blocks.tsx` resolves a block id), never by the relay copying trip data into the message.
3. **Rating.** Shown only when we have one: the **family's own rating** of that venue ("★ 4.6 · 3 of us"). A public rating (Google,
   Tripadvisor) is **not available to us today** — no places API is wired — so the first version does not invent or scrape one. See
   Open question 1.
4. Anything a source did not give is **omitted, not shown as "—"** (no empty "Hours:" line).

All of this text came from outside (a geocoder, a companion's words): it is drawn as text, escaped, length-capped (name 90, address
160, blurb 400 chars), with `dir="auto"` so an English name inside a Hebrew card does not scramble.

### 6. Languages and direction

Every string is in both languages, following the viewer's language, as the rest of the site. The strip, the pin order labels and the
‹ › buttons mirror in Hebrew; the map itself never mirrors. Place names keep their own script.

## Acceptance criteria

Width and media
- AC-1 Given a map or photo message on a 390 px phone, when it renders, then the bubble is between 360 px and 374 px wide (full column minus margin), not 292 px; a text message beside it is still capped at 292 px.
- AC-2 Given a viewport wider than 600 px, when a media message renders, then it is at most 520 px wide.
- AC-3 Given a photo message whose stored size is known, when the page lays out and before the image loads, then the bubble already has its final height (no layout shift when the image arrives), and a 1:3 photo is shown at 3:4, a 5:1 photo at 16:9.
- AC-4 Given a message with 1, 2, 3, 4 and 6 photos, then the layouts are single, 2-up, 1+2, 2×2 and 2×2 with "+2" on the fourth; a tap opens the viewer at the tapped photo and swiping moves through all six.

Map card and details
- AC-5 Given a map with three places, when the card opens, then place 1 is selected (its pin larger, the strip showing its name, kind and address) and the map shows all three pins.
- AC-6 Given the card, when the strip is swiped to place 2 and settles, then the map is centred on place 2, pin 2 is the selected one and pin 1 is normal size; the strip's position dots show 2 of 3.
- AC-7 Given the card, when pin 3 is tapped, then the strip scrolls to place 3 and the strip's content is place 3's.
- AC-8 Given the card, when ‹ or › is pressed (or the arrow keys with the strip focused), then the selection moves one place in route order; at the first/last place the button is disabled, not wrapped.
- AC-9 Given the reader zoomed in to street level, when another place is selected, then the map pans to it at the same zoom; given the new place is farther than the view, then it fits both; "fit all" restores the overview.
- AC-10 Given a place that matches a plan item, then the strip shows "In the plan", and the family rating when one exists; given a place that matches nothing, then neither is shown and nothing is blank.
- AC-11 Given place data with a name containing `<img src=x onerror=…>` or a 1,000-character address, then it appears as escaped text, truncated, and nothing executes.
- AC-12 Given the Hebrew site language, then the strip runs right to left, "next" is on the left, and an English place name renders in the right order inside it.

Gestures
- AC-13 Given a touch device, when one finger drags vertically starting on the map, then the chat scrolls and the map centre does not change.
- AC-14 Given a touch device, when two fingers drag on the map, then the map pans and the chat does not scroll; when they pinch, then the map zooms and the chat does not scroll.
- AC-15 Given a one-finger drag on the map, then the "use two fingers" hint appears once, fades, and does not appear again for this map in this session.
- AC-16 Given a mouse, when the wheel turns over the map, then the chat scrolls; with Ctrl/⌘ held, then the map zooms.
- AC-17 Given the map, then double-tap zoom, rotation and tilt do nothing.
- AC-18 Given the + and − buttons, then they zoom the map by one level each and are present on touch and non-touch devices.
- AC-19 Given a fling that starts on the map, then the chat keeps scrolling through the map without stopping.

Fallbacks and cost
- AC-20 Given the card is far off-screen, then no MapLibre instance exists for it, and the poster is shown at the same size.
- AC-21 Given five map messages in the chat, then at most two live map instances exist at any time; scrolling back to a destroyed one restores its selected place and zoom.
- AC-22 Given WebGL is unavailable (test: the constructor throws) or no style loads within 8 s, then the poster stays, the strip and ‹ › still change the displayed place's details, and an "Open in Maps" link is present.
- AC-23 Given a Telegram or WhatsApp reply carrying a map token, then the channel output is unchanged from today (no card, no new field).

Expand and accessibility
- AC-24 Given the expand control, then a full-screen viewer opens with the same selected place, zoom and centre; the bottom sheet has peek, half and full heights; closing (button or back gesture) returns to the chat at the same scroll position with the state carried back.
- AC-25 Given a keyboard or screen-reader user, then every action works without gestures (select a place, next/previous, zoom, fit all, expand, open actions), the card is a labelled group ("Map, 3 places"), the selected place change is announced politely, and a pin has an accessible name ("2, Café de la Poste").
- AC-26 Given `prefers-reduced-motion`, then the map jumps instead of flying and the strip snaps without animation.

Safety and scope
- AC-27 Given a `map` object that is malformed, has more than 8 places, an out-of-range coordinate, an over-long string or a non-string field, then the site refuses it (the picture alone is still posted), and nothing of it is stored or rendered.
- AC-28 Given a request without the viewer's session, then the chat's message endpoints answer 401 and no place detail appears in any unauthenticated response; given a member of another trip, no map data of this trip is returned.
- AC-29 Given the feature switch is off for a trip, then the chat shows the PNG as today and the new code path is not entered.

## Contracts

**Stored map.** `control_plane.map_snapshots` already holds `id`, `trip_id`, `status`, `png`, `expires_at`. Add a nullable
`places jsonb` column: an array (max 8) of `{ n, name, kind?, address?, lat, lng }` as `renderMap` already computes them.
No bbox: the browser fits bounds. Migration `YYYYMMDDHHMMSS_map_snapshot_places.sql`, first line
`-- rollback: compatible — an added nullable column; the old code ignores it`. A row without `places` is a PNG-only map.

**Reading it (changed 2026-12-10, before build).** No new read route. The relay already posts the picture to the trip site
(`POST /internal/t/<trip>/chat/images`, `server/trip-chat.js`); that call gains an optional `map` object
`{ places }`, validated and capped by the site, stored with the message row, and returned by the chat's existing
member-authenticated message endpoints. The data is therefore exactly as visible as the picture already is: to the members of that
trip's chat, and to nobody else. It carries no asker position beyond the 0.01° grid the PNG shows.

**The message.** The companion row posted by `web/outbound.ts` gains `kind: "map"` and `map_id`, alongside the existing image
fields, so a client that does not know `kind: "map"` draws the image as today (AC-23, AC-29). No token ever appears in text.

**Front end.** One shared engine: factor the map set-up out of `InteractiveMap` (style, marker, fly/fit helpers, the
raster style and its attribution) so the dashboard and the chat card use the same code; the card adds cooperative gestures and the
strip. A `MediaBubble` wrapper carries the width rules for map and photos; `chat-attachments.tsx` adopts it.

**Switch.** `chat_interactive_map` feature switch (per-trip, default off; an unknown switch is off).

**Files expected to change** (not exhaustive): `trip-web/src/chat-blocks.tsx` (or a new `chat-map.tsx`), `chat-attachments.tsx`, `map-engine.ts`,
`ChatDock.tsx`, `App.tsx` (engine extraction only), `styles.css`, `trip-web/src/api.ts`; `server/trip-chat.js` (accept, validate, store and return the `map` object);
`control-plane/api/src/map-snapshot.ts`, `relay/web/outbound.ts`, `relay/web/client.ts`; a migration; the rebuilt `site/modern`
bundle (a `trip-web/src` PR must commit it or the release ships the old site).

## Non-goals

- No public ratings, reviews, photos of places or opening hours from a third-party places API in this version (Open question 1).
- No turn-by-turn directions, no live traffic, no route calculation: the dashed line is a straight "visit in this order" line, as
  the picture says today.
- No sharing of a person's live location to the map; only the grid-rounded position the PNG already used.
- No drawing or editing places on the map from the chat; no "add to plan" yet (a follow-up, it is a write).
- No change to Telegram/WhatsApp output.
- No new map provider: the raster OSM style the dashboard uses today, with its attribution. Satellite and 3D stay dashboard-only.

## Security and boundary notes

- **Stored message data = boundary path.** It is returned only by the chat's existing endpoints, which use the viewer's own session (a family member's JWT), is scoped by trip, and follows
  `authRequired` semantics; it is a read of data any member of the trip may see (members see all trip data). It is **not** an
  organizer route. A boundary review with live request/response evidence for AC-27 and AC-28 is part of the PR.
- **`sanitizeConfig()` is untouched.** Plan and rating data for the strip is resolved in the browser from queries the page already
  makes; the relay does not put trip config values into the map payload.
- **Untrusted text.** Names and addresses come from a geocoder and a model: escaped text only, length-capped, never `href`, never
  markup (the rule `chat-blocks.tsx` already states). Navigation links are built by `chat-actions.ts` from coordinates, not taken from
  the payload.
- **Privacy.** The viewer's browser fetches map tiles from the tile server, so the tile server sees which area is viewed from that IP,
  as the dashboard map already does. No trip, person or place name goes to it. The asker's position stays rounded to the grid.

## Test plan

Suites: `tests` (site route), `trip-web` (vitest), `control-plane/api` (relay, migration, `map-tokens`/`map-snapshot`).
New tests, written first from the criteria:

- `chat-map.test.tsx`: AC-5–AC-12, AC-20–AC-22, AC-24–AC-26, AC-29 (MapLibre mocked as in `interactive-map.test.tsx`; the mock
  gains `cooperativeGestures`/`touchZoomRotate` and `IntersectionObserver` is stubbed).
- `chat-media-width.test.tsx`: AC-1–AC-4 (layout assertions on the class/inline size rules and the reserved aspect ratio).
- `chat-map-gestures.test.tsx`: AC-13–AC-19 as far as jsdom allows: asserts the map options (`cooperativeGestures: true`, rotate,
  pitch and double-click zoom off), the `touch-action` styles, and the hint's show-once behaviour.
- site chat test: AC-27, AC-28 (validation caps on the `map` object, 401 without a session, no leak across trips).
- `control-plane` test: `renderMap` stores `places`; `outbound.ts` posts `kind: "map"` with the picture still attached; the
  migration header passes preflight B7; Telegram/WhatsApp output is byte-identical (AC-23).
- **Manual (real devices, Dror or a tester; jsdom cannot judge scrolling):** iPhone Safari and Android Chrome, installed app and
  browser tab: AC-13, AC-14, AC-19 (the fling), the hint, and the strip swipe against the chat's own vertical scroll. A two-line
  pass/fail table goes in the PR.

## Rollout and regression

- The map tool itself is off until `MAP_SNAPSHOT_TOOL=1`, and the card is behind `chat_interactive_map`, default off: **no live
  trip changes behaviour when this merges.** Turn it on for one test trip first, then others (a switch on a test trip needs no
  approval; on a trip in use it is a deploy).
- The site bundle changes (media width applies to photos too, which is **not** behind the map switch unless Open question 3 says
  so): every trip feels the photo width change at its next site rollout. That part wants a look on a staging trip first.
- Migration is `compatible`; a rollback of the code leaves the column unused.
- Assessment: **needed at release time** with the rest of the change set (an authenticated route and a migration are risk-class
  paths); not per PR.

## Open questions

1. **Rating source.** Family ratings only for v1 (recommended: nothing invented, nothing to license), or integrate a places API
   (cost, terms of use, a key, and a per-place data egress that names the places to a third party)? "Rating etc." in the request is
   met by the family rating plus the geocoder's kind and address.
2. **Strip height at rest.** One compact card (name, kind, rating, two actions: recommended, so the map keeps most of the card) or a
   taller default?
3. **Photos in the same switch or not.** The wider photo bubble is a pure improvement; ship it for every trip at the next
   rollout (recommended) or behind the same switch?
4. **Full-screen viewer in v1 or v2.** It is the most work (a sheet with three heights, back-gesture handling). The inline card
   already solves the main complaint; the viewer could follow.
5. **Where else does the card appear.** Only on the companion's `render_map`, or also when a member shares several places or a
   day's route from the plan ("show this day on a map")? The second reuses the card with places taken from the viewer's plan data.
