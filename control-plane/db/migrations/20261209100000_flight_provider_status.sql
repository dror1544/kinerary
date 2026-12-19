-- rollback: compatible — one new table only; nothing else reads or writes it
-- The shared flight status service's own state (docs/specs/sprint-9/x-flight-status-service.md), kept so the owner dashboard can show
-- it: the API process that makes the provider calls records, in ONE row, when the provider last answered, when it last refused the key,
-- and the last failure's short code. Times and a code from a closed set only: no key, no flight number, no passenger, no provider text.
CREATE TABLE control_plane.flight_provider_status (
  id                   smallint PRIMARY KEY CHECK (id = 1),
  last_success_at      timestamptz,
  last_key_refused_at  timestamptz,
  last_failure_at      timestamptz,
  last_failure_code    text CHECK (last_failure_code IS NULL OR last_failure_code ~ '^[A-Z0-9_]{1,40}$'),
  updated_at           timestamptz NOT NULL DEFAULT now()
);
