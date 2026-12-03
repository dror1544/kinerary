# Who sent a WhatsApp group photo: capture the sender, let an organizer assign it once

Status: approved (2026-12-02, by Dror: capture the full number, the organizer confirms every match) → in build ·
Issue: none yet · Track: video look · Size: L · Tier: High
Security path: yes (the site's internal photos route, a new organizer route, and a phone number crossing the bridge) ·
Migration: no control-plane migration (trip SQLite columns and one new table) · Live-trip behaviour: yes

## Problem

A photo posted in a trip's WhatsApp group is saved to the album (`x-trip-photos-and-moments.md`), but only a sender the
control plane has linked to a site participant is credited by name. Everyone else is filed as "a guest", and the first
real trip (Alsace) had one WhatsApp link with no participant name, so every photo was anonymous.

WhatsApp does tell us who sent it: the sender's display name (they set it) and their phone number. The bridge today
sends only the last four digits, by design ("a full number never leaves the bridge"). That is not enough for an
organizer to tell two people apart or to recognise a family member.

## Decisions (Dror, 2026-12-02)

1. **Capture the full phone number**, with the display name, when a WhatsApp group photo is saved. This reverses the
   bridge's "never leaves the bridge" rule for this one purpose; the safeguards below are the price.
2. **An organizer confirms every match.** The site may suggest a member (same name) and never credits on its own.
   Once an organizer assigns a sender, that sender's later photos are credited automatically.
3. A photo whose sender is not yet assigned is kept as before (filed as the guest user), now carrying who it came from,
   so it can be re-credited later.

## Safeguards for the phone number

- **Only for a saved group photo.** The bridge adds the number to a message event only when the message is an image in
  a group. No other event, no text, no private chat carries it.
- **Relay: in memory, never written, never logged.** It rides the held photo to the saver and into one request to the
  trip's own site. It is never in a log line, the database, a gateway frame, a judge input, a reply or the companion's
  turn. `AC-27` of the WhatsApp spec (no id or number anywhere but `transport_address`) keeps its meaning with the one
  exception of that request body.
- **Site: organizers only.** The number is stored beside the sender record, returned only by the organizer routes,
  never in the album listing, the photo's public pages, Immich, the companion tools or any export.
- **Retention: until identified.** When an organizer assigns a sender to a member, the number and the name are
  erased from that sender's record (a photo row never holds them, only the anonymous sender id); the id is kept so later
  photos match. A sender
  an organizer marks "not a member" keeps nothing but the id. A sender whose last photo is deleted loses their name and
  number too, and an assignment to a member who is later removed lapses, so the sender waits for an organizer again.

## Behaviour

### Bridge and relay
- Message event gains `senderPhone` (digits only, 7 to 15) on a group image. The relay's client schema allows it only
  there. Existing `senderPhoneLast4` is unchanged.
- The relay passes, per saved photo: `senderRef` (the opaque sender id the relay already uses, `wa_` plus 32 hex),
  `senderName` (display name, trimmed to 80 characters; empty when WhatsApp gave none) and `senderPhone`.
- Resolution order is unchanged for a sender the control plane has linked to a participant (`senderUsername`). The new
  fields are sent only when that link is absent, and are ignored by an old site.

### Site (`POST /api/internal/control-plane/photos`)
- New optional fields `senderRef` (`^wa_[0-9a-f]{32}$`), `senderName` (cleaned like a caption, max 80),
  `senderPhone` (`^[0-9]{7,15}$`). Never together with a Telegram `sender`.
- Attribution order: Telegram id, then `senderUsername`, then the assigned mapping for `senderRef`, else the guest
  user. The `whatsapp_senders` row for `senderRef` is created or refreshed (name, phone, last seen) in every case
  where the photo is not credited by a link.
- A photo credited through a mapping stores `sender_ref` too, so a mapping removed later can be redone.

### Site data (SQLite, additive)
- `photos`: `sender_ref TEXT`.
- `whatsapp_senders(sender_ref TEXT PRIMARY KEY, name TEXT, phone TEXT, username TEXT, ignored INTEGER DEFAULT 0,
  first_seen TEXT, last_seen TEXT, assigned_by TEXT, assigned_at TEXT)`.

### Organizer routes (an organizer's own session only: never a member, and never the agent key a companion holds)
- `GET /api/photo-senders`: the senders with photos not yet credited, newest first: id, name, phone, photo count, the
  first and last photo date, a few photo ids, and `suggested` (a member whose name or English name equals the sender's
  display name after trimming and case folding, only when exactly one matches).
- `POST /api/photo-senders/:ref/assign` `{ username }`: the username must be an active participant (not a secondary
  organizer's local name, not removed). Re-credits every photo of that sender still filed as the guest user, records
  the mapping, then erases name and phone from the sender's record.
- `POST /api/photo-senders/:ref/ignore`: marks the sender as not a member (a visitor, a driver). Their photos stay as
  the guest's. Reversible by assigning.
- Every route returns Hebrew and English error texts in the site's usual shape.

### Organizer page
- In the trip's organizer area, a "Photo senders" list: each row shows the display name, the number, how many photos,
  a thumbnail strip, the suggestion when there is one, a member picker and "Not a member". Assigning updates the album
  at once. Empty state when nothing waits.

## Acceptance criteria

- **AC-1** A group image event from the bridge carries `senderPhone`; no other event type and no private chat does; the
  existing "no full number in any `/messages` item" test is narrowed to say exactly that.
- **AC-2** A saved WhatsApp group photo from an unlinked sender reaches the site with `senderRef`, `senderName` and
  `senderPhone`, and the photo is filed as the guest with `sender_ref` set. The relay logs and database hold no number.
- **AC-3** A sender linked to a participant is credited as before and none of the new fields is sent.
- **AC-4** The site refuses malformed new fields and any combination with `sender`, before any write.
- **AC-5** `GET /api/photo-senders` is refused to a member, to the agent key and to no key; for an organizer it lists senders with name,
  number, counts and at most one suggestion; the album listing and every member route never contain a number.
- **AC-6** Assigning re-credits the sender's earlier photos, makes the next photo from that sender credited
  automatically, and erases the number and name from the record and the photos. Assigning to a removed user, an unknown
  user or a secondary organizer's local name is refused.
- **AC-7** "Not a member" keeps photos with the guest and stops listing the sender; assigning later still works.
- **AC-8** An old site given the new fields ignores them (no error); a new site given an old relay's body works.
- **AC-9** The organizer page assigns, ignores and shows the empty state, in Hebrew and English, right to left.

## Test plan

Bridge unit tests (AC-1); relay unit and WhatsApp-loop tests with a site stand-in that enforces the site's field
patterns (AC-2, AC-3, AC-8); the site route and organizer route tests against a real booted site (AC-4 to AC-8); SPA
component tests (AC-9); boundary review with live requests (AC-4 to AC-6); regression plan before the merge.

## Rollout

Site first (additive columns, new routes), then the VM upgrade (bridge and relay). A photo saved before the site
rollout stays credited as it was; one saved after it but from an unassigned sender is re-creditable at any time.
