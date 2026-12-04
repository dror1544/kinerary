-- rollback: compatible — two nullable columns on a table (owner_accounts) that no earlier release reads or writes (the previous migration is part of the same unreleased feature); a prior version ignores them, and dropping them loses only the pending enrolment codes, which `reset-2fa` issues again
--
-- OWNER DASHBOARD, S1 (boundary review follow-up, owner decision 2026-12-04): a ONE-TIME ENROLMENT CODE. Until an authenticator is
-- confirmed, a password alone could start enrolment, so whoever held the password in that window could take over the second factor.
-- `owner create` (and `reset-2fa`) now print a code once; enrolment needs it IN ADDITION to the password. Only its sha256 digest is
-- kept (the code carries 100 bits), it expires after 24 hours, and it is cleared in the same statement that turns the authenticator on.
SET LOCAL lock_timeout = '5s';

ALTER TABLE control_plane.owner_accounts
  ADD COLUMN enrolment_token_digest     text CHECK (enrolment_token_digest IS NULL OR enrolment_token_digest ~ '^sha256:[a-f0-9]{64}$'),
  ADD COLUMN enrolment_token_expires_at timestamptz,
  ADD CONSTRAINT owner_accounts_enrolment_token_pair CHECK ((enrolment_token_digest IS NULL) = (enrolment_token_expires_at IS NULL));
