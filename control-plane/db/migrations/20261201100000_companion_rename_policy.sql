-- rollback: compatible — adds one defaulted, range-checked column; a prior version ignores it and its /name stays as it was
-- Who may rename the companion on a trip (Dror, 2026-12-01): `organizers` (the trip's owner and organizers, the default) or
-- `everyone` (anyone in a bound chat, as `/name` worked before #761). One value per trip, read by the relay's `/name` command
-- and set from the dashboard's Companion panel (PUT /v1/trips/:id/companion).
--
-- A column and not a feature switch: a switch nobody recognises is OFF, and here the safe value is `organizers`, so a row
-- that is absent or unreadable must also mean `organizers`. A NOT NULL column with a default gives every existing trip that
-- value in the same statement, and the CHECK refuses any other string, so the router never meets a value it must interpret.
--
-- THE PREVIOUS RELEASE keeps running on this schema: it never names the column, so its inserts take the default and its
-- `/name` is whatever it was.

SET LOCAL lock_timeout = '5s';

ALTER TABLE control_plane.trips
  ADD COLUMN companion_rename_policy text NOT NULL DEFAULT 'organizers'
  CHECK (companion_rename_policy IN ('organizers', 'everyone'));
