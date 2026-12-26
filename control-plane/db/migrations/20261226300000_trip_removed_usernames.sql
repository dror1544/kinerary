-- rollback: compatible — new table only; the previous release neither reads nor writes it, so a rollback keeps the rows and nothing else changes
--
-- A REMOVED TRAVELLER'S USERNAME, REMEMBERED (single-message-identity project, PR 5 of 8; the gap PR 4 left open and named).
--
-- `removeMember` ends a person's place on a trip and, to do it, DELETES the trip-password credential and revokes the invite the person redeemed.
-- For a member who joined by invite the revoked invite stays behind as the record "this username was a person, and was removed", and the
-- identity writers read it (`removedUsername`, write.ts) to refuse the name. A member who had only a trip PASSWORD leaves nothing behind: the
-- credential was the only row tying their roster username to their account, and it is deleted. The trip site is never told (this control plane has
-- no call that removes a traveller there), so the site still lists the username and still names it for the sender it credited, and the next
-- identity backfill would build the removed member's row again. This table is the one thing kept: (trip, username) and when.
--
-- WRITTEN BY `removeMember`, in the transaction that removes the person, for every username the person held (invite or password). READ ONLY by the
-- identity writers' removal guard, which still lets a name through once a REDEEMED invite or a password credential names it again (the person was
-- added back and took the place; an unused or expired invite is an offer, not a person). No account, sender key, phone number or name is stored: a username is already the roster's public handle for the trip.
-- Cascades with the trip. Nothing existing is altered.
CREATE TABLE IF NOT EXISTS control_plane.trip_removed_usernames (
  trip_id          text        NOT NULL REFERENCES control_plane.trips(id) ON DELETE CASCADE,
  runtime_username text        NOT NULL CHECK (runtime_username ~ '^[a-z0-9][a-z0-9._-]{0,79}$'),
  removed_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (trip_id, runtime_username)
);
