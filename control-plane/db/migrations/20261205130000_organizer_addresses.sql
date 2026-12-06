-- rollback: compatible — one new table no earlier release reads or writes, and a trigger on users that only deletes from it; a prior version ignores both, and dropping the table loses only the stored (encrypted) addresses, which each organizer's next sign-in writes again
--
-- ORGANIZERS' EMAIL ADDRESSES, ENCRYPTED (owner decision 2026-12-05; docs/specs/sprint-10/x-owner-dashboard.md S6 decision 5).
--
-- Until now the control plane kept an email address only as a digest, so announcements had nothing to mail. This stores the ADDRESS OF AN
-- ORGANIZER, and only that, sealed with AES-256-GCM under a key the deployment supplies (organizer-addresses.ts). A member's address is
-- never stored: the code writes a row only for an account that organizes a trip, and reads one back only while it still does.
--
--   - `ciphertext` is base64url(nonce || tag || sealed address); `key_id` names the key that sealed it (a fingerprint, never the key). The
--     authenticated data binds both to `user_id`, so a row copied onto another user does not open.
--   - `email_digest` is the existing digest of the address (the same one `user_identities` holds): the lookup, and the check that a
--     captured address belongs to the account it is filed under.
--   - ONE ROW PER USER, replaced when the address or the key changes.
--   - GONE WITH THE ACCOUNT: the foreign key cascades on a hard delete, and the trigger below removes the row when an account is only
--     MARKED deleted (`users.status = 'deleted'`), which is how this codebase retires one.
-- NOTHING READS THIS TABLE BUT organizer-addresses.ts, in-process. No API route, audit row or log line carries it.
SET LOCAL lock_timeout = '5s';

CREATE TABLE control_plane.organizer_addresses (
  user_id      text PRIMARY KEY REFERENCES control_plane.users(id) ON DELETE CASCADE,
  email_digest text NOT NULL CHECK (email_digest ~ '^sha256:[a-f0-9]{64}$'),
  ciphertext   text NOT NULL CHECK (char_length(ciphertext) BETWEEN 40 AND 1000),
  key_id       text NOT NULL CHECK (key_id ~ '^k_[a-f0-9]{16}$'),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

CREATE FUNCTION control_plane.organizer_address_purge() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM control_plane.organizer_addresses WHERE user_id = NEW.id;
  RETURN NEW;
END $$;

CREATE TRIGGER users_deleted_purge_organizer_address
  AFTER UPDATE OF status ON control_plane.users
  FOR EACH ROW WHEN (NEW.status = 'deleted' AND OLD.status IS DISTINCT FROM 'deleted')
  EXECUTE FUNCTION control_plane.organizer_address_purge();
