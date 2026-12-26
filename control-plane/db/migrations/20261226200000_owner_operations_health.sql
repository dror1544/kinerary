-- rollback: compatible — three nullable columns and one new table; no existing column changes and an older release reads none of them
-- Owner dashboard F7: what the relay records for the Operations and Live pages (docs/specs/sprint-10/x-owner-f7-operations.md, section 6).
--
-- relay_health gains the document store's last check, in CODES: a state word, the check's reason code (NULL when ready) and when it was
--   checked. Never the check's detail text, which names a path. All three are NULL until the relay has written one.
-- system_send_refusals: one counter per UTC day and channel, for a system-started send the relay refused because that service is off.
--   A count and nothing else: no recipient, no chat, no text.

ALTER TABLE control_plane.relay_health
  ADD COLUMN IF NOT EXISTS document_store_state      text CHECK (document_store_state ~ '^[a-z][a-z_]{1,23}$'),
  ADD COLUMN IF NOT EXISTS document_store_reason     text CHECK (document_store_reason ~ '^[A-Z][A-Z_]{1,39}$'),
  ADD COLUMN IF NOT EXISTS document_store_checked_at timestamptz;

CREATE TABLE IF NOT EXISTS control_plane.system_send_refusals (
  day     date   NOT NULL,
  channel text   NOT NULL,
  count   bigint NOT NULL DEFAULT 0,

  PRIMARY KEY (day, channel),
  CONSTRAINT system_send_refusals_channel_check CHECK (channel ~ '^[a-z][a-z_]{1,19}$'),
  CONSTRAINT system_send_refusals_count_check CHECK (count >= 0)
);
