-- rollback: compatible — one new table only; nothing else reads or writes it, and a prior version simply never counts a call
-- The shared flight status service (docs/specs/sprint-9/x-flight-status-service.md): the control plane holds the one
-- flight-data key and asks the provider for every trip. The provider's free plan is a fixed number of calls a month, so the
-- calls are COUNTED here, per calendar month (UTC) and per trip (the trip that asked is charged; a trip may use only a share of
-- the month), before each one is made: a restart never forgets how many were spent. No flight data and no key are stored.
CREATE TABLE control_plane.flight_provider_usage (
  month      text NOT NULL CHECK (month ~ '^[0-9]{4}-[0-9]{2}$'),
  trip_id    text NOT NULL,
  calls      integer NOT NULL DEFAULT 0 CHECK (calls >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (month, trip_id)
);
