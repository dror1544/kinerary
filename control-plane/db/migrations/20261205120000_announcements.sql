-- rollback: compatible — three new tables that no earlier release reads or writes; a prior version ignores them, and dropping them loses only drafts, delivery results and consent choices for product news
--
-- OWNER DASHBOARD, SLICE S6 (docs/specs/sprint-10/x-owner-dashboard.md): announcements to active users.
--
-- WHAT IS STORED, AND WHAT IS NOT.
--   - `announcements` holds what the OWNER wrote (a subject and a text in each language) and who it is for. It is the owner's own text,
--     not a traveller's. It is read at send time, so a delivery row never carries a copy of it.
--   - `announcement_deliveries` is the queue AND the audit trail: one row per recipient and channel, with a closed result word. It holds
--     NO address, NO chat id and NO text (AC-14). The address and the chat are looked up again at the moment of sending, so a person who
--     changed or left a chat in between is not written to a stale one.
--   - `product_news_consent` records a person's own choice per channel. A MISSING row is the default, and the default is decided in code
--     (announcements.ts): organizers are in, members are out. A row is written only when a person (or an owner, on a complaint, and only
--     to turn it OFF) says so. Nothing here ever turns a person ON on their behalf.
--
-- THE CONTROL PLANE HOLDS NO EMAIL ADDRESS (users carry only digests, by an earlier decision), so the delivery worker takes the address
-- from a resolver it is handed. That is code, not schema.
--
-- CHILDREN: nothing in the data model marks a minor, so the only guard is the rule itself: a member is never addressed until they said yes
-- from their own account.
SET LOCAL lock_timeout = '5s';

CREATE TABLE control_plane.announcements (
  id               text PRIMARY KEY CHECK (id ~ '^ann_[a-f0-9]{32}$'),
  owner_id         text NOT NULL REFERENCES control_plane.owner_accounts(id),
  subject_en       text NOT NULL DEFAULT '' CHECK (char_length(subject_en) <= 200),
  subject_he       text NOT NULL DEFAULT '' CHECK (char_length(subject_he) <= 200),
  text_en          text NOT NULL DEFAULT '' CHECK (char_length(text_en) <= 3000),
  text_he          text NOT NULL DEFAULT '' CHECK (char_length(text_he) <= 3000),
  -- Who: account holders ('organizers'), the opted-in members of trips in a phase ('members'), or one trip ('trip': its organizers and
  -- its opted-in members). A phase is derived from dates and lifecycle in code (announcements.ts `phaseOf`); null means any.
  audience_kind    text NOT NULL CHECK (audience_kind IN ('organizers', 'members', 'trip')),
  audience_state   text CHECK (audience_state IS NULL OR audience_state IN ('active', 'upcoming', 'past')),
  audience_trip_id text REFERENCES control_plane.trips(id),
  -- Never WhatsApp: the only channel words that exist are these two, and a group post is Telegram by its own flag.
  channels         text[] NOT NULL DEFAULT '{}' CHECK (channels <@ ARRAY['email', 'telegram_dm']::text[]),
  group_post       boolean NOT NULL DEFAULT false,
  state            text NOT NULL DEFAULT 'draft' CHECK (state IN ('draft', 'sending', 'sent')),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  sent_at          timestamptz,
  completed_at     timestamptz,
  CONSTRAINT announcements_trip_audience_ck CHECK ((audience_kind = 'trip') = (audience_trip_id IS NOT NULL)),
  CONSTRAINT announcements_trip_has_no_state_ck CHECK (audience_kind <> 'trip' OR audience_state IS NULL),
  CONSTRAINT announcements_sent_shape_ck CHECK ((state = 'draft') = (sent_at IS NULL))
);
CREATE INDEX announcements_owner_idx ON control_plane.announcements (owner_id, created_at DESC);
CREATE INDEX announcements_sending_idx ON control_plane.announcements (created_at) WHERE state = 'sending';

CREATE TABLE control_plane.announcement_deliveries (
  id              text PRIMARY KEY CHECK (id ~ '^andl_[a-f0-9]{32}$'),
  announcement_id text NOT NULL REFERENCES control_plane.announcements(id),
  -- The person (null for a post into a trip's group) and the trip they were reached through: the trip's time zone decides WHEN.
  user_id         text REFERENCES control_plane.users(id),
  trip_id         text NOT NULL REFERENCES control_plane.trips(id),
  channel         text NOT NULL CHECK (channel IN ('email', 'telegram_dm', 'telegram_group')),
  -- A closed word, never free text. 'queued' waits for its trip's daytime; 'sending' is claimed by the worker (a claim older than ten
  -- minutes is closed as 'failed': at most once, never twice); the rest are final.
  result          text NOT NULL DEFAULT 'queued' CHECK (result IN (
                    'queued', 'sending', 'sent', 'failed', 'opted_out', 'no_address', 'no_chat', 'trip_running', 'not_configured', 'expired')),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  sent_at         timestamptz,
  CONSTRAINT announcement_deliveries_recipient_ck CHECK ((channel = 'telegram_group') = (user_id IS NULL))
);
CREATE UNIQUE INDEX announcement_deliveries_person_idx ON control_plane.announcement_deliveries (announcement_id, user_id, channel) WHERE user_id IS NOT NULL;
CREATE UNIQUE INDEX announcement_deliveries_group_idx ON control_plane.announcement_deliveries (announcement_id, trip_id) WHERE channel = 'telegram_group';
CREATE INDEX announcement_deliveries_queue_idx ON control_plane.announcement_deliveries (created_at) WHERE result IN ('queued', 'sending');
CREATE INDEX announcement_deliveries_user_idx ON control_plane.announcement_deliveries (user_id, created_at DESC) WHERE user_id IS NOT NULL;

CREATE TABLE control_plane.product_news_consent (
  user_id    text NOT NULL REFERENCES control_plane.users(id),
  channel    text NOT NULL CHECK (channel IN ('email', 'telegram_dm')),
  status     text NOT NULL CHECK (status IN ('in', 'out')),
  -- How the choice was made: a closed word. 'owner' may only ever say 'out'.
  source     text NOT NULL CHECK (source IN ('unsubscribe_link', 'stop_reply', 'news_command', 'owner')),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- The private chat a member said `/news on` from. A member who signed in through the site has NO chat binding (only a Telegram digest),
  -- so without this there would be nowhere to send to; the chat is the one the person themselves opened with the bot and used to say yes.
  -- It exists only on a Telegram 'in' row and is cleared by any later choice. It is read at send time and never copied to a delivery row.
  telegram_chat_id text,
  PRIMARY KEY (user_id, channel),
  CONSTRAINT product_news_consent_owner_only_out_ck CHECK (source <> 'owner' OR status = 'out'),
  CONSTRAINT product_news_consent_chat_shape_ck CHECK (telegram_chat_id IS NULL OR (channel = 'telegram_dm' AND status = 'in' AND telegram_chat_id ~ '^[0-9]{1,20}$'))
);
