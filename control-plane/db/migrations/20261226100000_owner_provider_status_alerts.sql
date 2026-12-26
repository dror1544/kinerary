-- rollback: compatible — three new tables and one new index on the usage ledger; no existing table changes shape, and an older release reads none of them
-- Owner dashboard F6: provider status and budget alerts (docs/specs/sprint-10/x-owner-f6-provider-status-alerts.md, section 6).
--
-- model_provider_checks: the last check of each saved credential. An OUTCOME WORD and a time, never a status body or any part of a
--   credential. `credit_remaining_usd` is the one number a provider reported about the key (OpenRouter only), or NULL.
-- owner_alert_settings: ONE row (the `singleton` column can only be true) holding the three thresholds. No row means the defaults the
--   code carries; a NULL threshold means that alert is switched off.
-- owner_alerts: one row per kind, subject and UTC day (the unique key is what makes "once a day" true, whoever evaluates and however
--   often). `outbox_id` names the operator notice queued for it, or is NULL when none could be (no operator chat).

CREATE TABLE IF NOT EXISTS control_plane.model_provider_checks (
  provider              text PRIMARY KEY,
  outcome               text NOT NULL,
  checked_at            timestamptz NOT NULL,
  asked_by              text NOT NULL,
  credit_remaining_usd  numeric,
  credit_checked_at     timestamptz,

  CONSTRAINT model_provider_checks_provider_check CHECK (provider ~ '^[a-z][a-z0-9_]{1,39}$'),
  CONSTRAINT model_provider_checks_outcome_check CHECK (outcome IN ('accepted', 'rejected', 'unreachable', 'not_checkable')),
  CONSTRAINT model_provider_checks_asked_by_check CHECK (asked_by IN ('daily', 'owner')),
  CONSTRAINT model_provider_checks_credit_check CHECK (
    (credit_remaining_usd IS NULL) = (credit_checked_at IS NULL)
    AND (credit_remaining_usd IS NULL OR (credit_remaining_usd >= 0 AND credit_remaining_usd <= 1000000000))
  )
);

CREATE TABLE IF NOT EXISTS control_plane.owner_alert_settings (
  singleton            boolean PRIMARY KEY DEFAULT true,
  trip_daily_usd       numeric,
  account_daily_usd    numeric,
  backup_rate_percent  numeric,
  -- The owner account that saved it (owner_accounts.id). Not a foreign key: removing an owner must not remove the thresholds.
  changed_by           text NOT NULL,
  changed_at           timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT owner_alert_settings_singleton_check CHECK (singleton),
  CONSTRAINT owner_alert_settings_trip_check CHECK (trip_daily_usd IS NULL OR (trip_daily_usd > 0 AND trip_daily_usd <= 10000)),
  CONSTRAINT owner_alert_settings_account_check CHECK (account_daily_usd IS NULL OR (account_daily_usd > 0 AND account_daily_usd <= 10000)),
  CONSTRAINT owner_alert_settings_backup_check CHECK (backup_rate_percent IS NULL OR (backup_rate_percent > 0 AND backup_rate_percent <= 100)),
  CONSTRAINT owner_alert_settings_changed_by_check CHECK (char_length(changed_by) BETWEEN 1 AND 80)
);

CREATE TABLE IF NOT EXISTS control_plane.owner_alerts (
  id                  text PRIMARY KEY,
  kind                text NOT NULL,
  -- A trip id, a user id, a provider id or `fleet`. Never a name, slug or address.
  subject             text NOT NULL,
  day                 date NOT NULL,
  -- Dollars for the cost kinds, percent for backup_rate, the number of refusals seen for credential_refused.
  value               numeric NOT NULL,
  -- The limit that was crossed; NULL for credential_refused, which has none.
  threshold           numeric,
  unknown_cost_calls  bigint NOT NULL DEFAULT 0,
  raised_at           timestamptz NOT NULL DEFAULT now(),
  outbox_id           text,

  CONSTRAINT owner_alerts_id_check CHECK (id ~ '^alr_[a-f0-9]{24}$'),
  CONSTRAINT owner_alerts_kind_check CHECK (kind IN ('trip_cost', 'account_cost', 'backup_rate', 'credential_refused')),
  CONSTRAINT owner_alerts_subject_check CHECK (subject ~ '^[A-Za-z0-9_.-]{1,80}$'),
  CONSTRAINT owner_alerts_unknown_check CHECK (unknown_cost_calls >= 0),
  CONSTRAINT owner_alerts_once_per_day UNIQUE (kind, subject, day)
);
CREATE INDEX IF NOT EXISTS owner_alerts_day_idx ON control_plane.owner_alerts (day DESC, raised_at DESC);

-- The Models page asks for each provider's latest call that was not ok. Without this it sorts every failed row of the look-back.
CREATE INDEX IF NOT EXISTS model_usage_events_failed_by_provider
  ON control_plane.model_usage_events (provider, occurred_at DESC) WHERE outcome <> 'ok';
