-- rollback: compatible — two new tables only; the previous code keeps using flight_provider_usage and flight_provider_status, which are left in place
-- The shared flight status service now supports two providers (docs/specs/sprint-9/x-flight-status-service.md, S-11), each with its own quota,
-- so the call count and the provider's last answer are kept PER PROVIDER. The existing rows are copied in as the first provider's
-- (AeroDataBox) so this month's count is not lost. Counts, times and a closed code only: no key, no flight, no passenger, no provider text.
CREATE TABLE control_plane.flight_provider_calls (
  month      text NOT NULL CHECK (month ~ '^[0-9]{4}-[0-9]{2}$'),
  provider   text NOT NULL CHECK (provider IN ('aerodatabox', 'aviationstack')),
  trip_id    text NOT NULL,
  calls      integer NOT NULL DEFAULT 0 CHECK (calls >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (month, provider, trip_id)
);

CREATE TABLE control_plane.flight_provider_state (
  provider             text PRIMARY KEY CHECK (provider IN ('aerodatabox', 'aviationstack')),
  last_success_at      timestamptz,
  last_key_refused_at  timestamptz,
  last_failure_at      timestamptz,
  last_failure_code    text CHECK (last_failure_code IS NULL OR last_failure_code ~ '^[A-Z0-9_]{1,40}$'),
  updated_at           timestamptz NOT NULL DEFAULT now()
);

INSERT INTO control_plane.flight_provider_calls (month, provider, trip_id, calls, updated_at)
  SELECT month, 'aerodatabox', trip_id, calls, updated_at FROM control_plane.flight_provider_usage;
INSERT INTO control_plane.flight_provider_state (provider, last_success_at, last_key_refused_at, last_failure_at, last_failure_code, updated_at)
  SELECT 'aerodatabox', last_success_at, last_key_refused_at, last_failure_at, last_failure_code, updated_at FROM control_plane.flight_provider_status WHERE id = 1;
