-- rollback: compatible — four new tables that no earlier release reads or writes; a prior version ignores them, and dropping them loses only the owner sign-ins, recovery codes and owner API keys (re-created with the bootstrap command)
--
-- OWNER DASHBOARD, SLICE S1 (docs/specs/sprint-10/x-owner-dashboard.md): the owner's own credential, sessions and API keys.
--
-- A SEPARATE CREDENTIAL, NOT A ROLE. An owner is never a row in `users`: nothing here references `users`, `password_credentials`
-- or `web_sessions`, so an organizer session cannot be mistaken for an owner session by a bug in a join, and the reverse. The owner
-- routes read these tables only; the organizer routes never do.
--
-- WHAT IS STORED, AND WHAT IS NOT.
--   - `password_hash` is the repository's scrypt string (password-identity.ts `hashPassword`), never the password.
--   - `totp_secret` is the authenticator seed, base32. It cannot be hashed (the server must recompute the code), so it sits in the
--     row as the seed of any TOTP verifier does; a reader of this table still needs the password hash cracked AND the seed to sign
--     in, and anyone who can WRITE this table can already add an owner. It is `NULL` until enrolment starts and is replaced by a fresh
--     seed every time an unconfirmed enrolment starts again; `totp_enrolled_at` is set only when a code from it was proven.
--   - `totp_last_step` is the last 30-second step a code was accepted for: a code is single-use, so a captured one cannot be replayed
--     inside its window.
--   - Recovery codes and API keys are stored as sha256 digests only. Both are random with at least 60 bits of entropy, so a plain
--     digest is enough; the value is shown once, when it is made.
--   - Sessions hold digests of the session token and the CSRF token, as `web_sessions` does.
-- NOTHING HERE HOLDS A MESSAGE, A TRAVELLER'S NAME OR A TRIP: the owner's own username is the only free text.
--
-- LOCKOUT lives on the account row (`failed_attempts`, `locked_until`): five consecutive failures lock it for 15 minutes, counted in
-- one atomic UPDATE so two parallel guesses cannot both pass the fifth.
SET LOCAL lock_timeout = '5s';

CREATE TABLE control_plane.owner_accounts (
  id               text PRIMARY KEY CHECK (id ~ '^ownr_[a-f0-9]{32}$'),
  username         text NOT NULL UNIQUE CHECK (username ~ '^[a-z0-9][a-z0-9._-]{2,63}$'),
  password_hash    text NOT NULL CHECK (password_hash LIKE 'scrypt:%'),
  totp_secret      text CHECK (totp_secret IS NULL OR totp_secret ~ '^[A-Z2-7]{32}$'),
  totp_enrolled_at timestamptz,
  totp_last_step   bigint,
  failed_attempts  integer NOT NULL DEFAULT 0 CHECK (failed_attempts >= 0),
  locked_until     timestamptz,
  disabled_at      timestamptz,
  last_login_at    timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT owner_accounts_enrolled_has_secret CHECK (totp_enrolled_at IS NULL OR totp_secret IS NOT NULL)
);

CREATE TABLE control_plane.owner_recovery_codes (
  id          text PRIMARY KEY CHECK (id ~ '^orec_[a-f0-9]{32}$'),
  owner_id    text NOT NULL REFERENCES control_plane.owner_accounts(id) ON DELETE CASCADE,
  code_digest text NOT NULL UNIQUE CHECK (code_digest ~ '^sha256:[a-f0-9]{64}$'),
  used_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX owner_recovery_codes_owner_idx ON control_plane.owner_recovery_codes (owner_id) WHERE used_at IS NULL;

CREATE TABLE control_plane.owner_sessions (
  id           text PRIMARY KEY CHECK (id ~ '^osess_[a-f0-9]{32}$'),
  owner_id     text NOT NULL REFERENCES control_plane.owner_accounts(id) ON DELETE CASCADE,
  token_digest text NOT NULL UNIQUE CHECK (token_digest ~ '^sha256:[a-f0-9]{64}$'),
  csrf_digest  text NOT NULL CHECK (csrf_digest ~ '^sha256:[a-f0-9]{64}$'),
  expires_at   timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  revoked_at   timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX owner_sessions_owner_idx ON control_plane.owner_sessions (owner_id) WHERE revoked_at IS NULL;

CREATE TABLE control_plane.owner_api_keys (
  id           text PRIMARY KEY CHECK (id ~ '^okey_[a-f0-9]{32}$'),
  owner_id     text NOT NULL REFERENCES control_plane.owner_accounts(id) ON DELETE CASCADE,
  name         text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  scope        text NOT NULL CHECK (scope IN ('read', 'act')),
  key_digest   text NOT NULL UNIQUE CHECK (key_digest ~ '^sha256:[a-f0-9]{64}$'),
  key_prefix   text NOT NULL CHECK (key_prefix ~ '^kok_[A-Za-z0-9_-]{6}$'),
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at   timestamptz
);
CREATE INDEX owner_api_keys_owner_idx ON control_plane.owner_api_keys (owner_id, created_at DESC);
