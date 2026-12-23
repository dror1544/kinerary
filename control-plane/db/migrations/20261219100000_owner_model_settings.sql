-- rollback: compatible — two new tables and one new column with a default on each of two existing tables; an older release ignores all of it
-- Owner model settings (docs/specs/sprint-10/x-owner-model-settings.md).
--
-- 1. Provider credentials the owner saves from the dashboard, SEALED (AES-256-GCM, model-credentials.ts) under a key the
--    deployment names in MODEL_CREDENTIAL_KEY_REF. No plaintext column exists. `hint` is the last four characters, kept
--    so the page can say which key is saved without anything having to open it.
-- 2. What the relay last reported about itself: which providers it holds a credential for and which binding serves each
--    task. The API process holds neither the relay's environment nor its logins, so the page reads them here.
-- 3. A task's fallbacks, after its first binding. One store, not two: `/model`, the relay's 30-second poll and the
--    append-only history keep working, and a row written before this migration reads as "no fallbacks".

CREATE TABLE IF NOT EXISTS control_plane.model_provider_credentials (
  provider    text PRIMARY KEY,
  kind        text NOT NULL,
  sealed      text NOT NULL,
  key_id      text NOT NULL,
  hint        text NOT NULL,
  -- The owner account that saved it (owner_accounts.id). Not a foreign key: removing an owner must not remove the key the relay runs on.
  changed_by  text NOT NULL,
  changed_at  timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT model_provider_credentials_provider_check CHECK (provider IN ('anthropic', 'openrouter', 'claude_cli')),
  CONSTRAINT model_provider_credentials_kind_check CHECK (kind IN ('api_key', 'oauth_token')),
  CONSTRAINT model_provider_credentials_sealed_check CHECK (sealed ~ '^[A-Za-z0-9_-]+$' AND char_length(sealed) BETWEEN 40 AND 12000),
  CONSTRAINT model_provider_credentials_key_id_check CHECK (key_id ~ '^k_[a-f0-9]{16}$'),
  CONSTRAINT model_provider_credentials_hint_check CHECK (char_length(hint) <= 4),
  CONSTRAINT model_provider_credentials_changed_by_check CHECK (char_length(changed_by) BETWEEN 1 AND 80)
);

CREATE TABLE IF NOT EXISTS control_plane.model_runtime_reports (
  reporter     text PRIMARY KEY,
  -- Closed words only (model-credentials.ts `runtimeReport`): availability, sources, runner kinds and model ids. Never a credential.
  report       jsonb NOT NULL,
  reported_at  timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT model_runtime_reports_reporter_check CHECK (reporter ~ '^[a-z][a-z_-]{1,39}$'),
  CONSTRAINT model_runtime_reports_size_check CHECK (pg_column_size(report) <= 16384)
);

ALTER TABLE control_plane.model_task_settings
  ADD COLUMN IF NOT EXISTS fallbacks jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE control_plane.model_task_settings
  DROP CONSTRAINT IF EXISTS model_task_settings_fallbacks_check;
ALTER TABLE control_plane.model_task_settings
  ADD CONSTRAINT model_task_settings_fallbacks_check CHECK (jsonb_typeof(fallbacks) = 'array' AND jsonb_array_length(fallbacks) <= 3);

ALTER TABLE control_plane.model_task_setting_history
  ADD COLUMN IF NOT EXISTS fallbacks jsonb NOT NULL DEFAULT '[]'::jsonb;
