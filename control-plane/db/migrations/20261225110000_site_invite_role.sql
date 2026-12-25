-- rollback: compatible — two additive columns on site_invites, each with a default (member) or NULL; an older release never reads them, so an invitation made after this migration is redeemed by it as a plain member
-- What an invitation from the dashboard's "Add a person" lets its holder be (docs/specs/sprint-9/x-dashboard-user-pages.md, S6, D5).
--
--   role       'member' (the default, and what every invitation made before this was) or 'organizer'. An organizer invitation is redeemed
--              into an organizer membership of THIS trip with NO dashboard access (the secondary-organizer limits, #523); it never creates
--              a traveller on the trip site. Only the trip's owner can make one (checked when it is made and again when it is redeemed).
--              A traveller invitation can never be anything but 'member': the route that makes one does not read a role.
--   age_group  'adult' or 'child' as the organizer chose it when adding the person, or NULL. Kept on the invitation because the trip site
--              stores an age only as a number of years, and no number is invented for a child.
ALTER TABLE control_plane.site_invites
  ADD COLUMN IF NOT EXISTS role text NOT NULL DEFAULT 'member',
  ADD COLUMN IF NOT EXISTS age_group text;

ALTER TABLE control_plane.site_invites
  ADD CONSTRAINT site_invites_role_check CHECK (role IN ('member', 'organizer')),
  ADD CONSTRAINT site_invites_age_group_check CHECK (age_group IS NULL OR age_group IN ('adult', 'child'));
