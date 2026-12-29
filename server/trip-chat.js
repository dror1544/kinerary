// The trip's live group chat, the site's half (docs/specs/sprint-9/x-web-group-chat.md, slice S3).
//
// One room per trip, in this trip's own SQLite database. This slice serves the people: members read and post through
// authenticated routes, and every change moves the `chat` live-update revision (server/trip-events.js) so open browsers
// refetch. The relay's loop, attachments, blocks and organizer rows are later slices; the tables already carry their
// columns so none of them needs an ALTER.
//
// Boundary, in the order a request meets it (all of it is `router.use` below, so a route added to this router later
// cannot be mounted outside it):
//   1. authRequired            a signed-in session, or the agent key
//   2. the `web_chat` switch   off -> 409 for everyone who got past 1, so a trip without the chat has no chat surface
//   3. no agent                the agent key is a service account, not a person: 403 on every member route
//   4. the read rule           `readRule` below, ONE definition for every route that returns a row, a count, a quote, a file or a
//                              preview. A ROOM row (no conversation) is read as before: a member is served `audience = 'all'` rows and
//                              nothing else (an unknown value is organizers-only: the filter is an allow-list of one, never a
//                              deny-list), an organizer reads the rest. A PRIVATE row (it names a conversation, S1 of
//                              x-web-chat-private-conversations.md) is read by the conversation's parties only; an organizer's shortcut
//                              does not reach it (D-2), a row whose conversation cannot be resolved is its author's alone, and with the
//                              `web_chat_private` switch off or unknown it is read by nobody. A quote of the message a reply answers
//                              (D-7, `quoteOf`) goes through the same rule, for the viewer it is served to.
//
// The relay's half (slice S5) is a second router, `/api/internal/control-plane/chat/*`, behind `controlPlaneAuth.internal` (the
// dedicated exchange key and this trip's own id: never a member's session, never the agent key) and then the same switch. It is
// reached only through the runtime gateway. A caller that fails the key or the trip id is refused with no body. See
// `registerInternalRoutes` below for the contract of each route.
//
// Blocks (S8): the companion's id-only tokens (shared/chat-blocks.js) become `blocks` when the relay stores or edits a companion row, and
// only then. The tokens leave the text; what is stored is the text without them and the blocks beside it. A member's text is never
// parsed, so a member cannot make a card, and a block is read back through the registry again before it is served.
//
// Attachments (S7) and the phone's location (S11) are in the section marked S7/S11 at the end of this file and in the routes
// marked the same way. A file is stored under DATA_DIR/chat-attachments/<id> and is served only through a route that applies the
// message's audience; it stays as long as its message does (D7: no job removes it by age; only an upload no message ever claimed is
// swept). A photo that reaches the trip album is NOT copied there: the album gets a second name (a hard link) for this same file
// (server.js, savePhotosFromWebChat), so deleting either name leaves the other, and a change to the bytes is made in place. That happens when
// a ROOM message is sent. A PRIVATE message's file is its parties' alone (owner's amendment of D-6, 2026-12-23): it reaches the album only when
// its sender chooses to share it (POST /attachments/:id/share-to-album), never on send. A location lives in its own table, `chat_locations`, which no member query selects: the only reader is the relay's
// `pending`, for the sender's own addressed row, and a sweep removes it 24 hours after it was taken (D9).
//
// The author of a message is `req.user.username`. Nothing else in a request body is trusted: not the author, the kind,
// the audience, the delivery state or the blocks. Text is stored exactly as written and served as JSON; a client must
// render it as text.

const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const multer = require('multer');
const { parseBlocks, canonicalBlocks } = require('../shared/chat-blocks');

const TEXT_MAX = 4000;
const NONCE_MAX = 64;
const NONCE_PATTERN = /^[A-Za-z0-9_.:-]+$/;
const PAGE_MAX = 50;
const CHANGES_MAX = 200;
// Per member: messages accepted in any 60 seconds. A family chat does not need more, and a stuck client retrying
// (with fresh nonces) cannot fill the room or the relay's queue.
const POST_LIMIT = 30;
const POST_WINDOW_MS = 60_000;

// The relay's side (S5).
const COMPANION_TEXT_MAX = 8000;
const PENDING_MAX_ROWS = 50;
// A page of /pending is bounded by bytes as well as rows: the gateway caps the answer (256 KB), and fifty rows of long Hebrew
// text can outgrow that, which would be a permanent 502 on the same cursor. Always at least one row, so a page is never empty
// while rows wait.
const PENDING_MAX_BYTES = 200_000;
const PENDING_WAIT_MAX_SECONDS = 25;
const PENDING_MAX_HELD = 8;
const PENDING_POLL_MS = 2000; // the fallback re-check while a long-poll is held (a write by anything but this process)
// AC-21: an addressed message nobody picked up within this long is never delivered. Stale answers to a question asked ten
// minutes ago would read as the companion ignoring what was said since.
const PENDING_EXPIRES_MS = 10 * 60_000;
const TYPING_MAX_SECONDS = 10;
// The room's status line (the relay's "one moment, checking", control-plane/api/src/relay/interim.ts): a KEY from a closed set, never words, so
// the site holds nothing the relay or a model wrote and the browser chooses the wording. It expires by itself, the longest being a little
// over the relay's own two-minute hold on a turn; the relay clears it when the turn settles, and a companion row stored here clears it too.
const STATUS_KEYS = Object.freeze(['checking']);
const STATUS_MAX_SECONDS = 180;
const REQUEST_ID_MAX = 64;
// D-7 (reply to a message): a quote is the original's first non-empty line, cut by code points, never the whole text.
const QUOTE_MAX = 140;
const REPLY_SWITCH = 'web_chat_reply';
// Private conversations (x-web-chat-private-conversations.md, S1). Evaluated on EVERY request (the switch can be pushed at runtime), never
// once at boot. Off or unknown: every private route is a 404 and no private row is read by anybody.
const PRIVATE_SWITCH = 'web_chat_private';
// The album's name for a chat file: the photos row a web-chat photo makes has source_ref `web:<attachment id>` (server.js, savePhotosFromWebChat).
const ALBUM_REF = 'web:';
// A conversation names at most this many people besides the caller (a trip is a family or a small group), and each name is a username.
const PARTIES_MAX = 12;
const GUEST_USERNAME = '_guest';
const ORGANIZER_CONVERSATIONS_MAX = 200;
// relay_state moves the relay may make. Anything else is refused, in particular unanswered -> pending: that row sits below the
// relay's cursor (it would never be pulled again) and its age would expire it at the next sweep.
// `unanswered -> answered` is allowed because a SLOW answer is still an answer: the relay marks a turn unanswered after two minutes of silence
// to free the room, and the companion's reply that arrives later (a long tool run, a cold start) must not leave the organizer's strip saying
// it never answered.
// `local -> delivered` (spec D11, AC-54) is the relay saying it FORWARDED a message nobody addressed to the companion (judge YES, quiet named): the row
// then runs the ordinary ladder, so "the companion is writing", the strip and the reply link work for it as for an explicit turn. It is offered by
// this route alone (never /ack, never a member route) and only for an unaddressed member row (`UNADDRESSED_MOVES`); every other `local` row stays put.
const STATE_MOVES = { delivered: ['answered', 'unanswered'], unanswered: ['answered'], pending: ['expired'], local: ['delivered'] };
const UNADDRESSED_MOVES = new Set(['local>delivered']);
const RELAY_STATES = ['pending', 'delivered', 'answered', 'unanswered', 'expired', 'local'];


// The chat's own schema version. Every object below is `IF NOT EXISTS`, so editing a default, a CHECK or a trigger
// in place would silently never reach a trip that already booted an older version (measured in the S3 regression plan:
// the audience default stayed 'all' on a database first created before the fail-safe fix). So the statements below are
// version 1 and FROZEN. A later change is a new entry in CHAT_MIGRATIONS: { version, up(db) }, applied once, in order,
// in one transaction, and recorded in chat_schema_version.
const CHAT_MIGRATIONS = Object.freeze([
  // v2 (S5): the companion's request id lives in client_nonce and is unique among companion rows, so a retried send stores
  // one row. It is never served to a member.
  Object.freeze({ version: 2, up: (db) => db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS chat_messages_companion_request
    ON chat_messages (client_nonce) WHERE author_kind = 'companion' AND client_nonce IS NOT NULL`) }),
  // v3 (S7/S11): who uploaded a file (a message may claim only its own member's uploads), and the phone's location in a table of its own
  // so that no `SELECT * FROM chat_messages` a member route runs can ever carry it. Neither table is on the live-update map.
  Object.freeze({ version: 3, up: (db) => db.exec(`
    ALTER TABLE chat_attachments ADD COLUMN owner TEXT;
    CREATE INDEX IF NOT EXISTS chat_attachments_message ON chat_attachments (message_seq);
    CREATE TABLE IF NOT EXISTS chat_locations (
      message_seq INTEGER PRIMARY KEY REFERENCES chat_messages (seq),
      lat REAL NOT NULL,
      lng REAL NOT NULL,
      accuracy_m INTEGER,
      taken_at TEXT NOT NULL,
      received_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS chat_locations_taken_at ON chat_locations (taken_at);`) }),
  // v4: the room's status line. One key and the moment it stops being true, on the room's single state row. Writing it moves the `chat`
  // revision (chat_room_state is on the live-update map), which is what makes open browsers refetch and see it; it is written twice a
  // turn, set and cleared, and never on a tick.
  Object.freeze({ version: 4, up: (db) => db.exec(`
    ALTER TABLE chat_room_state ADD COLUMN status TEXT;
    ALTER TABLE chat_room_state ADD COLUMN status_until TEXT;`) }),
  // v5 (spec D11): the room's "Bot behavior", one of BOT_BEHAVIORS. NULL, the value of a room nobody has set, reads `default`: every trip
  // that exists keeps the behaviour it has. No default and no CHECK on purpose: a value written by a later version, then a rollback, must
  // still be readable here, and it reads `quiet` (resolveBotBehavior).
  Object.freeze({ version: 5, up: (db) => db.exec('ALTER TABLE chat_room_state ADD COLUMN bot_behavior TEXT') }),
  // v6 (#879): the places behind a companion's map picture, as JSON on the picture's own row (`cleanMap` is the one writer and the one
  // reader). NULL on every row from before and on every row that is not a map picture. No default and no CHECK on purpose: what is in
  // the column is never trusted, `toRow` checks it again on the way out.
  Object.freeze({ version: 6, up: (db) => db.exec('ALTER TABLE chat_messages ADD COLUMN map TEXT') }),
  // v7 (S0 of x-web-chat-private-conversations.md, D-7): the message a member's message replies to, by seq. One nullable column: no default, no
  // CHECK and no foreign key on purpose (an old build that never heard of it keeps working, and a value this build does not understand is
  // read as "no quote", never trusted). No text is copied: the quote is built from the original at READ time (`quoteOf`). Only a member's own
  // reply writes it; the companion's `reply_to_seq` on the relay routes still only marks the answered turn.
  Object.freeze({ version: 7, up: (db) => db.exec('ALTER TABLE chat_messages ADD COLUMN reply_to_seq INTEGER') }),
  // v8 (S1 of x-web-chat-private-conversations.md): private conversations. `chat_conversations` is the conversation (its identity is the SET of
  // its parties: `party_key` is the sorted usernames as JSON, plus `+bot` when the companion is one, and is unique, so the same people again
  // are the same conversation); `chat_conversation_parties` holds who is in it, fixed for good. `chat_messages.conversation_id` is nullable:
  // NULL is the room, every row there was. No default, no CHECK and no foreign key on purpose, as for v7: a value this build cannot resolve
  // is read as "for its author only" (`readRule`), never trusted. Neither new table is on the live-update map (server/trip-events.js): only a
  // message moves the `chat` revision, so opening a conversation tells no browser anything. A private row is stored with the column's
  // restrictive audience ('organizers') and relay_state 'local': a build from before this migration, run on this database after a rollback,
  // therefore never serves it to a MEMBER and never pulls it for the relay. It WOULD serve its text to an organizer (that build's
  // `@organizer = 1` shortcut knows no conversation): a rollback past v8 while private rows exist is an organizer-visible leak, which the
  // release's regression plan has to name (they are only ever written with `web_chat_private` on, and it ships off).
  Object.freeze({ version: 8, up: (db) => db.exec(`
    CREATE TABLE IF NOT EXISTS chat_conversations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      party_key TEXT NOT NULL UNIQUE,
      with_bot INTEGER NOT NULL DEFAULT 0,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS chat_conversation_parties (
      conversation_id INTEGER NOT NULL REFERENCES chat_conversations (id),
      username TEXT NOT NULL,
      PRIMARY KEY (conversation_id, username)
    );
    CREATE INDEX IF NOT EXISTS chat_conversation_parties_user ON chat_conversation_parties (username);
    ALTER TABLE chat_messages ADD COLUMN conversation_id INTEGER;
    CREATE INDEX IF NOT EXISTS chat_messages_conversation ON chat_messages (conversation_id) WHERE conversation_id IS NOT NULL;`) }),
]);

// The places behind a map picture (#879). The relay posts `map: {places}` with the picture; the site checks it HERE, before it is stored,
// and again in `toRow` before it is served. All or nothing: a value over a cap is refused whole, never cut, and a key outside the contract
// (the relay may be a newer build than this site) is dropped. What a geocoder or a model wrote is text: no markup rule is needed because
// the browser draws it as text, but no control character gets in and every length has a cap.
const MAP_PLACES_MAX = 8;
const MAP_NAME_MAX = 90;
const MAP_ADDRESS_MAX = 160;
const MAP_KIND_MAX = 40;
const mapText = (v, max) => typeof v === 'string' && v.length > 0 && [...v].length <= max && !/[\p{Cc}<>\u202A-\u202E\u2066-\u2069]/u.test(v);
function cleanMap(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw) || !Array.isArray(raw.places)) return null;
  const places = raw.places;
  if (places.length < 1 || places.length > MAP_PLACES_MAX) return null;
  const seen = new Set();
  const out = [];
  for (const item of places) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return null;
    const { n, name, kind, address, lat, lng } = item;
    if (!Number.isInteger(n) || n < 1 || n > MAP_PLACES_MAX || seen.has(n)) return null;
    seen.add(n);
    if (!mapText(name, MAP_NAME_MAX)) return null;
    if (typeof lat !== 'number' || typeof lng !== 'number' || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
    if (kind !== undefined && !mapText(kind, MAP_KIND_MAX)) return null;
    if (address !== undefined && !mapText(address, MAP_ADDRESS_MAX)) return null;
    out.push({ n, name, ...(kind !== undefined ? { kind } : {}), ...(address !== undefined ? { address } : {}), lat, lng });
  }
  return { places: out };
}

// How the companion takes part in the web room (spec D11; the relay's copy is control-plane/api/src/relay/web/behavior.ts, the browser's
// is trip-web/src/chat-api.ts, and a test pins each). `default`: "Ask companion" on is a turn, off is overheard context. `judge`: off goes
// to the group judge. `quiet`: off reaches the companion only by its name. Only the three are ever WRITTEN; reading is fail-safe: NULL (never
// set) is `default`, anything else this code does not know is `quiet`, the most restrictive, never `default` or `judge`.
const BOT_BEHAVIORS = Object.freeze(['default', 'judge', 'quiet']);
function resolveBotBehavior(value) {
  if (value === undefined || value === null) return 'default';
  return BOT_BEHAVIORS.includes(value) ? value : 'quiet';
}

function createSchema(db, { migrations = CHAT_MIGRATIONS } = {}) {
  createVersionOne(db);
  db.exec('CREATE TABLE IF NOT EXISTS chat_schema_version (version INTEGER NOT NULL)');
  if (!db.prepare('SELECT 1 FROM chat_schema_version').get()) db.prepare('INSERT INTO chat_schema_version (version) VALUES (1)').run();
  const current = () => db.prepare('SELECT MAX(version) AS v FROM chat_schema_version').get().v;
  for (const step of [...migrations].sort((a, b) => a.version - b.version)) {
    if (!Number.isInteger(step.version) || step.version < 2) throw new Error(`trip-chat: bad migration version ${step.version}`);
    if (step.version <= current()) continue;
    db.transaction(() => {
      step.up(db);
      db.prepare('UPDATE chat_schema_version SET version = ?').run(step.version);
    })();
  }
}

function createVersionOne(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS chat_room_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      typing_until TEXT,
      change_counter INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT
    );
    INSERT OR IGNORE INTO chat_room_state (id) VALUES (1);

    CREATE TABLE IF NOT EXISTS chat_messages (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      author_kind TEXT NOT NULL CHECK (author_kind IN ('member', 'companion', 'system')),
      author TEXT,
      text TEXT NOT NULL,
      blocks TEXT,
      addressed INTEGER NOT NULL DEFAULT 1,
      -- Fail safe: a writer that names no audience writes for organizers only. Every route that means 'everyone' says so.
      audience TEXT NOT NULL DEFAULT 'organizers',
      client_nonce TEXT,
      relay_state TEXT NOT NULL DEFAULT 'pending'
        CHECK (relay_state IN ('pending', 'delivered', 'answered', 'unanswered', 'expired', 'local')),
      change_seq INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    -- One stored message per member and nonce. Scoped to member rows: a companion or system row never blocks a member's nonce.
    CREATE UNIQUE INDEX IF NOT EXISTS chat_messages_member_nonce ON chat_messages (author, client_nonce)
      WHERE author_kind = 'member' AND client_nonce IS NOT NULL;
    CREATE INDEX IF NOT EXISTS chat_messages_change_seq ON chat_messages (change_seq);

    CREATE TABLE IF NOT EXISTS chat_attachments (
      id TEXT PRIMARY KEY,
      message_seq INTEGER REFERENCES chat_messages (seq),
      filename TEXT,
      mime TEXT,
      size INTEGER,
      read_at TEXT,
      created_at TEXT
    );

    CREATE TABLE IF NOT EXISTS chat_read_state (
      username TEXT PRIMARY KEY,
      last_seq INTEGER NOT NULL DEFAULT 0
    );

    -- change_seq is the room's own monotonic counter, taken from chat_room_state inside the writer's transaction. It is
    -- stamped on every insert and on every update of a row, whoever writes it, so a client that holds a cursor is handed
    -- an edited message again. (The stamping update changes change_seq, so it does not re-fire the update trigger.)
    CREATE TRIGGER IF NOT EXISTS chat_messages_stamp_insert AFTER INSERT ON chat_messages BEGIN
      UPDATE chat_room_state SET change_counter = change_counter + 1 WHERE id = 1;
      UPDATE chat_messages SET change_seq = (SELECT change_counter FROM chat_room_state WHERE id = 1) WHERE seq = NEW.seq;
    END;
    CREATE TRIGGER IF NOT EXISTS chat_messages_stamp_update AFTER UPDATE ON chat_messages
      WHEN NEW.change_seq = OLD.change_seq BEGIN
      UPDATE chat_room_state SET change_counter = change_counter + 1 WHERE id = 1;
      UPDATE chat_messages SET change_seq = (SELECT change_counter FROM chat_room_state WHERE id = 1) WHERE seq = NEW.seq;
    END;
  `);
}

// ── S7/S11: attachments and the phone's location ──────────────────────────────────────────────────────────────────────────────
const ATTACHMENT_MAX_BYTES = 25 * 1024 * 1024; // AC-25, and the relay's MEDIA_MAX_BYTES
const ATTACHMENTS_PER_MESSAGE = 10;
// A picture the companion posts (POST /api/internal/control-plane/chat/images): the relay's map snapshot is a 600x400 PNG, well under this.
const COMPANION_IMAGE_MAX_BYTES = 2 * 1024 * 1024;
const ATTACHMENT_ID = /^[0-9a-f]{32}$/;
const UPLOAD_LIMIT = 20; // per member per minute
const UPLOAD_UNCLAIMED_MAX = 20; // uploads one member holds that no message has claimed yet (counted whatever their age, until the sweep takes them)
// Uploads being read at this moment (boundary review of PR #741, L2): a file is buffered in memory up to 25 MB, so what is allowed to
// be in flight is bounded before a body is read, not only what is allowed per minute.
const UPLOAD_INFLIGHT_PER_MEMBER = 2;
const UPLOAD_INFLIGHT_PER_SITE = 8;
// A message may claim an upload its own author made in this window. An upload nobody claimed is removed after ORPHAN_AGE_MS. That is
// the ONLY thing the sweep removes (D7, AC-27a): a file a message holds is never touched by age.
// Both are a day, not minutes (2026-12-05): the browser keeps the id of a photo that is up and not yet posted (a phone that was locked or
// killed mid-send comes back later) and posts it then. Orphan > claim stays true, so an upload that can still be claimed is never swept.
// What an unclaimed upload costs on disk is bounded by UPLOAD_UNCLAIMED_MAX (counted over ORPHAN_AGE_MS, below), not by these.
const ATTACHMENT_CLAIM_WINDOW_MS = 24 * 60 * 60_000;
const ATTACHMENT_ORPHAN_AGE_MS = 25 * 60 * 60_000;
// D9 / AC-39 / AC-42.
const LOCATION_KEEP_MS = 24 * 60 * 60_000;
const LOCATION_FIX_MAX_AGE_MS = 2 * 60_000 + 30_000; // two minutes, and the time a request takes to arrive
const LOCATION_FUTURE_SKEW_MS = 60_000;
const SWEEP_EVERY_MS = 10 * 60_000;

const startsWith = (bytes, signature, at = 0) => bytes.length >= at + signature.length && signature.every((b, i) => bytes[at + i] === b);
const ascii = (bytes, from, to) => bytes.subarray(from, to).toString('latin1');
const OFFICE_ZIP = {
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.odt': 'application/vnd.oasis.opendocument.text',
  '.ods': 'application/vnd.oasis.opendocument.spreadsheet',
};
const OFFICE_OLE = { '.doc': 'application/msword', '.xls': 'application/vnd.ms-excel', '.ppt': 'application/vnd.ms-powerpoint' };
const TEXT_EXTENSIONS = new Set(['.txt', '.csv', '.md']);
// What a browser may draw inline from the member route: raster images only. SVG and HTML never get here (they sniff as nothing).
const INLINE_MIMES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);
const CANONICAL_EXTENSIONS = { 'image/jpeg': ['.jpg', '.jpeg'], 'image/png': ['.png'], 'image/gif': ['.gif'], 'image/webp': ['.webp'], 'image/heic': ['.heic', '.heif'], 'application/pdf': ['.pdf'] };

// What a file IS, from its bytes. The mime the browser sent and the name it was given are never believed: a file is accepted only if
// its own signature says it is a picture, a PDF, an office document or plain text, and the type served later is the one found here.
function sniffAttachment(bytes, extension) {
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (ascii(bytes, 0, 6) === 'GIF87a' || ascii(bytes, 0, 6) === 'GIF89a') return 'image/gif';
  if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 12) === 'WEBP') return 'image/webp';
  if (ascii(bytes, 4, 8) === 'ftyp' && ['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1'].includes(ascii(bytes, 8, 12))) return 'image/heic';
  if (ascii(bytes, 0, 5) === '%PDF-') return 'application/pdf';
  if (startsWith(bytes, [0x50, 0x4b, 0x03, 0x04])) return OFFICE_ZIP[extension] || null; // a bare .zip is not a document
  if (startsWith(bytes, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) return OFFICE_OLE[extension] || null;
  if (TEXT_EXTENSIONS.has(extension) && bytes.length > 0 && !bytes.includes(0)) {
    try { new TextDecoder('utf-8', { fatal: true }).decode(bytes); return 'text/plain'; } catch { return null; }
  }
  return null;
}

// A name a person typed, made safe to store and to put in a header: no path, no control or direction characters, no leading dot, a
// bounded length, and an extension that agrees with what the file turned out to be.
function cleanFilename(raw, mime) {
  let name = String(raw ?? '');
  // multer reads a header as latin1; a name in Hebrew arrives as bytes read that way and is read back as UTF-8 here.
  const utf8 = Buffer.from(name, 'latin1').toString('utf8');
  if (!utf8.includes('�')) name = utf8;
  name = name.replace(/\\/g, '/').split('/').pop() ?? '';
  name = name.replace(/[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩<>:"|?*]/g, '').replace(/^[.\s]+/, '').trim();
  const ext = path.extname(name).toLowerCase();
  const canonical = CANONICAL_EXTENSIONS[mime];
  if (canonical && !canonical.includes(ext)) name = `${ext ? name.slice(0, -ext.length) : name}${canonical[0]}`;
  if (!name || name === ext) name = `file${ext || (canonical ? canonical[0] : '')}`;
  if (name.length > 120) {
    // By code point, never through the middle of a surrogate pair: a lone half cannot be percent-encoded for a header.
    const keep = path.extname(name).slice(0, 12);
    name = `${Array.from(name.slice(0, name.length - keep.length)).slice(0, 120 - keep.length).join('')}${keep}`;
  }
  return name.toWellFormed();
}

// The phone's location as the browser sends it (D9). Returns the rounded record and the fix time, or null for anything that is not
// exactly four finite, in-range fields: a location is never half-stored.
function readLocation(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  if (Object.keys(value).some((k) => !['lat', 'lng', 'accuracy_m', 'taken_at'].includes(k))) return null;
  const { lat, lng, accuracy_m: accuracy, taken_at: takenAt } = value;
  if (typeof lat !== 'number' || !Number.isFinite(lat) || lat < -90 || lat > 90) return null;
  if (typeof lng !== 'number' || !Number.isFinite(lng) || lng < -180 || lng > 180) return null;
  if (typeof accuracy !== 'number' || !Number.isFinite(accuracy) || accuracy < 0 || accuracy > 100_000) return null;
  if (typeof takenAt !== 'string' || takenAt.length > 40) return null;
  const takenMs = Date.parse(takenAt);
  if (!Number.isFinite(takenMs)) return null;
  const round3 = (n) => Math.round(n * 1000) / 1000;
  return {
    takenMs,
    record: { lat: round3(lat), lng: round3(lng), accuracy_m: Math.round(accuracy), taken_at: new Date(Math.floor(takenMs / 1000) * 1000).toISOString() },
  };
}
// AC-39: a fix at most two minutes old when the message was sent (a few seconds more for the request to arrive), and not from the future.
const fixIsFresh = (takenMs, now) => now - takenMs <= LOCATION_FIX_MAX_AGE_MS && takenMs - now <= LOCATION_FUTURE_SKEW_MS;

// A location is kept 24 hours from the EARLIER of the time the fix says it was taken and the time it arrived, so a clock that lies
// cannot make it outlive the day.
function sweepLocations(db, now = Date.now()) {
  const cut = new Date(now - LOCATION_KEEP_MS).toISOString();
  return db.prepare('DELETE FROM chat_locations WHERE taken_at < ? OR received_at < ?').run(cut, cut).changes;
}

// The only removal by age in the chat: an upload that no message claimed within ATTACHMENT_ORPHAN_AGE_MS (its sender never sent the message), and a
// stored file with no row (a crash between the write and the insert). A file a message holds is not selected here (D7, AC-27a).
function sweepUploads(db, dir, now = Date.now()) {
  const cut = new Date(now - ATTACHMENT_ORPHAN_AGE_MS).toISOString();
  let removed = 0;
  for (const row of db.prepare('SELECT id FROM chat_attachments WHERE message_seq IS NULL AND created_at < ?').all(cut)) {
    db.prepare('DELETE FROM chat_attachments WHERE id = ? AND message_seq IS NULL').run(row.id);
    try { fs.unlinkSync(path.join(dir, row.id)); } catch { /* already gone */ }
    removed += 1;
  }
  let names = [];
  try { names = fs.readdirSync(dir); } catch { /* no directory yet */ }
  for (const name of names) {
    if (!ATTACHMENT_ID.test(name) || db.prepare('SELECT 1 FROM chat_attachments WHERE id = ?').get(name)) continue;
    try {
      if (now - fs.statSync(path.join(dir, name)).mtimeMs > ATTACHMENT_ORPHAN_AGE_MS) { fs.unlinkSync(path.join(dir, name)); removed += 1; }
    } catch { /* gone meanwhile */ }
  }
  return removed;
}

const sweepChat = (db, dir, now = Date.now()) => ({ locations: sweepLocations(db, now), uploads: sweepUploads(db, dir, now) });

// An attachment id list from a request body: absent is none, anything that is not a short list of ids is not a list.
function readAttachmentIds(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > ATTACHMENTS_PER_MESSAGE) return null;
  if (!value.every((id) => typeof id === 'string' && ATTACHMENT_ID.test(id)) || new Set(value).size !== value.length) return null;
  return value;
}

// A per-key sliding window (the members' message limiter's shape, for uploads).
function windowLimiter(limit, windowMs) {
  const seen = new Map();
  return (key, now) => {
    const stamps = (seen.get(key) || []).filter((t) => now - t < windowMs);
    if (stamps.length >= limit) { seen.set(key, stamps); return Math.max(1, Math.ceil((windowMs - (now - stamps[0])) / 1000)); }
    stamps.push(now); seen.set(key, stamps);
    return 0;
  };
}

// Slots for work in flight: `acquire(key)` gives a release function, or null when the key or the whole site is at its cap. A release
// frees its slot once, however many times it is called (a request ends with `close` after a `finish`, or on its own when it is cut).
function inflightGate(perKey, total) {
  const held = new Map();
  let all = 0;
  return {
    acquire(key) {
      if (all >= total || (held.get(key) || 0) >= perKey) return null;
      held.set(key, (held.get(key) || 0) + 1);
      all += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        all -= 1;
        const left = (held.get(key) || 1) - 1;
        if (left <= 0) held.delete(key); else held.set(key, left);
      };
    },
    held: () => all,
  };
}

class AttachmentRefused extends Error {}

// Streams a stored file. The path is the directory plus an id that came out of the table and matched ATTACHMENT_ID: no part of a
// request is ever a path. The type is the one the bytes were sniffed as at upload; `nosniff` and a sandboxing CSP stop a browser from
// reading it as anything else, and only a raster image is ever shown inline.
//
// `servedImage(row, read)` is the site's one gate on a photo's position (server/photo-strip.js, wired in server.js). It is asked for every
// picture, from every road that uses this function, and for nothing else. It answers `null` (send the stored file as it is, streamed),
// `{ bytes }` (send this copy, which has no position; `read()` gives it the stored bytes) or `{ withheld: true }` (the position cannot be
// removed, so nothing is sent). A gate that throws sends nothing either.
function sendAttachment(res, dir, row, servedImage) {
  const stored = path.join(dir, row.id);
  fs.stat(stored, (statError, stats) => {
    if (statError || !stats.isFile()) return res.status(404).json({ error: 'not_found' });
    const fallback = String(row.filename || 'file').replace(/[^\x20-\x7e]|["\\;]/g, '_');
    // A name the table holds is encoded before anything is sent: a value that cannot be (a row written some other way) is a plain 'file'.
    let encoded;
    try { encoded = encodeURIComponent(String(row.filename || 'file')); } catch { encoded = 'file'; }
    const headers = (length) => {
      res.status(200);
      res.setHeader('Content-Type', row.mime === 'text/plain' ? 'text/plain; charset=utf-8' : row.mime);
      res.setHeader('Content-Length', String(length));
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
      res.setHeader('Content-Disposition', `${INLINE_MIMES.has(row.mime) ? 'inline' : 'attachment'}; filename="${fallback}"; filename*=UTF-8''${encoded}`);
    };
    const stream = () => {
      headers(stats.size);
      const body = fs.createReadStream(stored);
      body.on('error', () => res.destroy());
      body.pipe(res);
    };
    if (!servedImage || typeof row.mime !== 'string' || !row.mime.startsWith('image/')) return stream();
    Promise.resolve()
      .then(() => servedImage(row, () => fs.readFileSync(stored)))
      .then((verdict) => {
        if (!verdict) return stream();
        if (verdict.withheld || !Buffer.isBuffer(verdict.bytes)) return res.status(404).json({ error: 'not_found' });
        headers(verdict.bytes.length);
        return res.end(verdict.bytes);
      })
      .catch(() => (res.headersSent ? res.destroy() : res.status(404).json({ error: 'not_found' })));
  });
}

// A non-negative integer from a query string; anything else (an array from `a=1&a=2`, an object from `a[b]=1`, a float,
// a sign, an exponent) is not a number.
function queryInt(value, { min = 0 } = {}) {
  if (typeof value !== 'string' || !/^\d{1,15}$/.test(value)) return null;
  const n = Number(value);
  return n >= min ? n : null;
}

// A body that is a plain object with only these keys (the trip id the gateway adds for `internal` is one of them).
function exactBody(body, allowed) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null;
  const keys = Object.keys(body);
  return keys.every((k) => k === 'tripId' || allowed.includes(k)) ? body : null;
}
const positiveInt = (v) => (Number.isSafeInteger(v) && v >= 1 ? v : null);
function companionText(v) {
  const text = typeof v === 'string' ? v.trim() : '';
  return text && text.length <= COMPANION_TEXT_MAX && !text.includes('\u0000') ? text : null;
}
// `internal` answers a refusal with a JSON body. The relay's chat routes refuse with none (AC-16): the same decision, stripped.
function refusingWithoutBody(internal) {
  return (req, res, next) => {
    const original = res.json;
    res.json = function emptyRefusal() { this.removeHeader('Content-Type'); return this.end(); };
    internal(req, res, (err) => { res.json = original; next(err); });
  };
}

// ── The read rule (x-web-chat-private-conversations.md, S1) ────────────────────────────────────────────────────────────────────
// ONE definition of who may read a row. Every query that returns a row, a count, a quote, a file's bytes or a preview to a person is built from
// `readRule`; nothing else in this file decides visibility. It is SQL so that a list, a count, a cursor and a single-row check cannot disagree.
//
// The parameters every statement that uses it binds (`viewOf` builds them for a request):
//   @organizer  1 or 0   an organizer reads the ROOM's organizers-only rows. It reaches no private row (D-2).
//   @viewer     the signed-in username, or NULL for a caller who is nobody (the relay's quote): NULL reads no private row at all.
//   @priv       1 or 0   the `web_chat_private` switch, read per request. 0: no private row is read by anybody, its author included (AC-1).
//
// A row with no `conversation_id` is the room's, read as it always was: `audience = 'all'` by every member, anything else by organizers.
// A row WITH a conversation_id is private, whatever its audience says (an audience of 'all' on it widens nothing):
//   - the conversation exists, has parties, and its id is an integer  -> read by those parties, who are still on the trip (`users.removed_at`
//     is null: removal does not revoke a session already issued, so the rule itself must say that a person who left reads nothing);
//   - anything else (an id nothing resolves, a conversation with no parties, a value that is not an integer) -> for its member AUTHOR only, and
//     only while they are on the trip: the most restrictive reading there is (AC-4). A companion row that cannot be resolved is read by nobody.
// A private row's FILE is read by the same rule as its words (owner's amendment of D-6, 2026-12-23: "on the chat they stay private"): there is no
// second, wider rule for files. The one thing that makes a private photo public is its sender sharing it to the trip ALBUM, which is a copy of the
// photo under the album's own rules and widens nothing here.
function readRule(m) {
  const resolved = `(typeof(${m}.conversation_id) = 'integer'
      AND EXISTS (SELECT 1 FROM chat_conversations rc WHERE rc.id = ${m}.conversation_id)
      AND EXISTS (SELECT 1 FROM chat_conversation_parties rp WHERE rp.conversation_id = ${m}.conversation_id))`;
  const partyOfIt = `EXISTS (SELECT 1 FROM chat_conversation_parties vp WHERE vp.conversation_id = ${m}.conversation_id AND vp.username = @viewer)`;
  return `(
    (${m}.conversation_id IS NULL AND (@organizer = 1 OR ${m}.audience = 'all'))
    OR (${m}.conversation_id IS NOT NULL AND @priv = 1 AND @viewer IS NOT NULL
      AND EXISTS (SELECT 1 FROM users vu WHERE vu.username = @viewer AND vu.removed_at IS NULL)
      AND CASE WHEN ${resolved} THEN ${partyOfIt} ELSE (${m}.author_kind = 'member' AND ${m}.author = @viewer) END)
  )`;
}
// The rule on the messages table, unaliased.
const READABLE = readRule('chat_messages');
// The same rule for the message a FILE hangs on (the table is joined as `m`).
const FILE_READABLE = readRule('m');
// The binding for one request: who is asking, as the rule reads it. The relay's quote is nobody (`RELAY_VIEW`): it reads the room's rows for
// everyone and no private row, whatever the switch says.
const viewOf = (req, { isOrganizer, featureOn }) => ({
  organizer: isOrganizer(req) ? 1 : 0, viewer: req.user.username, priv: featureOn(PRIVATE_SWITCH) ? 1 : 0,
});
const RELAY_VIEW = Object.freeze({ organizer: 0, viewer: null, priv: 0 });

// D-7's quote builder, shared by the members' pages (registerRoutes) and the relay's pending page (registerInternalRoutes). `view` is
// `viewOf`'s binding (or RELAY_VIEW); the audience rule is `readRule`, the same one the lists use.
function makeQuoter(db, featureOn) {
  const originalStmt = db.prepare(`SELECT seq, author_kind, author, text, audience, conversation_id FROM chat_messages WHERE seq = @seq AND ${READABLE}`);
  const existsStmt = db.prepare('SELECT 1 AS yes FROM chat_messages WHERE seq = ?');
  const hasFilesStmt = db.prepare('SELECT 1 AS yes FROM chat_attachments WHERE message_seq = ? LIMIT 1');
  function quoteOf(row, view) {
    if (!featureOn(REPLY_SWITCH)) return undefined;
    const target = row.reply_to_seq;
    if (typeof target !== 'number' || !Number.isSafeInteger(target) || target < 1 || target >= row.seq) return undefined;
    const original = originalStmt.get({ seq: target, ...view });
    if (!original) return existsStmt.get(target) ? undefined : { unavailable: true };
    // AC-21: a private original is quoted only inside its own conversation, even to one of its parties. A reply that sits in the room, or in
    // another conversation, would carry its words to people who may not read them: no quote (the API never writes such a reply; this is the belt).
    if (original.conversation_id !== null && original.conversation_id !== (row.conversation_id ?? null)) return undefined;
    return formatQuote(original);
  }
  function formatQuote(original) {
    const firstLine = (typeof original.text === 'string' ? original.text : '').split(/\r?\n/).find((part) => part.trim()) ?? '';
    const letters = [...firstLine.trim()];
    const quote = {
      seq: original.seq,
      author_kind: original.author_kind,
      author: original.author_kind === 'member' ? original.author : null,
      text: letters.length > QUOTE_MAX ? `${letters.slice(0, QUOTE_MAX).join('')}…` : letters.join(''),
    };
    if (hasFilesStmt.get(original.seq)) quote.attached = true;
    return quote;
  }
  // S3: the quote of a PRIVATE row for the companion, a party of its conversation: the original must be in THE SAME conversation (a reply to a
  // room row, or to another conversation's row, is no quote). No viewer is stood in for the relay; the conversation is the whole test.
  // A row with no words (files alone) has no text to quote, so it is no quote (boundary review F2; a files-alone row to the companion is a turn since S4b, but a reply to it quotes nothing).
  const inConversationStmt = db.prepare("SELECT seq, author_kind, author, text FROM chat_messages WHERE seq = @seq AND conversation_id = @conversation AND text <> ''");
  quoteOf.inConversation = (row) => {
    if (!featureOn(REPLY_SWITCH)) return undefined;
    const target = row.reply_to_seq;
    if (typeof target !== 'number' || !Number.isSafeInteger(target) || target < 1 || target >= row.seq) return undefined;
    const original = inConversationStmt.get({ seq: target, conversation: row.conversation_id });
    return original ? formatQuote(original) : undefined;
  };
  quoteOf.originalStmt = originalStmt; // the reply POST reads the same row under the same rule
  return quoteOf;
}

// deps: db, authRequired, internal (controlPlaneAuth.internal), featureOn, isOrganizer(req) -> boolean (server.js builds it from
// the logic organizerSession uses).
function registerRoutes(app, { db, authRequired, internal, featureOn, isOrganizer, attachmentsDir, onMessageFiles, servedImage, recordSeen }) {
  if (typeof internal !== 'function') throw new Error('trip-chat: the relay routes need controlPlaneAuth.internal');
  // S7: where uploaded files live. Not optional: without it a member could post a file nothing could store.
  if (typeof attachmentsDir !== 'string' || !path.isAbsolute(attachmentsDir)) throw new Error('trip-chat: attachments need an absolute attachmentsDir');
  // The folder must never take the site's boot with it (regression plan of PR #741): if it cannot be made, one line says so and the
  // attachment routes answer 503 until it can; chat text, the one thing every member has, is untouched. Each attachment request
  // tries again, so a folder that appears (a mount that came up late) heals without a restart.
  let attachmentsUsable = false;
  const attachmentsReady = () => {
    if (attachmentsUsable) return true;
    try { fs.mkdirSync(attachmentsDir, { recursive: true }); attachmentsUsable = fs.statSync(attachmentsDir).isDirectory(); } catch { attachmentsUsable = false; }
    return attachmentsUsable;
  };
  if (!attachmentsReady()) {
    let code = 'ENOTDIR';
    try { fs.mkdirSync(attachmentsDir, { recursive: true }); } catch (err) { code = err.code || err.name; }
    console.error(`trip-chat: attachments unavailable (${code}); the attachment routes answer 503 until the folder can be made`);
  }
  // S7/S11: once at boot and then every ten minutes. Locations older than a day and uploads nobody claimed; nothing a message holds.
  const sweep = () => { try { sweepChat(db, attachmentsDir); } catch (err) { console.error(`trip-chat: sweep failed: ${err.code || err.name}`); } };
  sweep();
  setInterval(sweep, SWEEP_EVERY_MS).unref();
  const recent = new Map(); // username -> timestamps of accepted messages in the window
  const waiters = new Set(); // long-polls held open: woken by a member's message
  const wake = () => { for (const check of [...waiters]) check(); };

  function rateLimited(username, now) {
    const stamps = (recent.get(username) || []).filter((t) => now - t < POST_WINDOW_MS);
    if (stamps.length >= POST_LIMIT) {
      recent.set(username, stamps);
      return Math.max(1, Math.ceil((POST_WINDOW_MS - (now - stamps[0])) / 1000));
    }
    stamps.push(now);
    recent.set(username, stamps);
    return 0;
  }

  // What a caller may read is `readRule` (above); `view()` binds it for this request.
  const view = (req) => viewOf(req, { isOrganizer, featureOn });

  // The conversation a private row belongs to, as it is served: who is in it (names a member already sees on the people row) and whether
  // the companion is. A conversation that cannot be resolved serves no parties (only its author is ever served such a row).
  const conversationStmt = db.prepare('SELECT id, with_bot, created_at FROM chat_conversations WHERE id = ?');
  const partiesStmt = db.prepare(`SELECT p.username, u.name, u.name_en FROM chat_conversation_parties p LEFT JOIN users u ON u.username = p.username
    WHERE p.conversation_id = ? ORDER BY p.username`);
  const partiesOf = (id) => partiesStmt.all(id).map((p) => ({ username: p.username, name: p.name ?? null, name_en: p.name_en ?? null }));
  // Only a party's own rows and the companion's count as use: a row somebody who is not a party put under the id (a seeded or forged one) moves nothing.
  const partyCountStmt = db.prepare('SELECT count(*) AS n FROM chat_conversation_parties WHERE conversation_id = ?');
  const lastUsedStmt = db.prepare(`SELECT MAX(m.created_at) AS at FROM chat_messages m WHERE m.conversation_id = @id
    AND (m.author_kind = 'companion' OR m.author IN (SELECT username FROM chat_conversation_parties WHERE conversation_id = @id))`);
  // A conversation as a list serves it: its parties, when it started and when it was last used. Never a word of it, a count, or a file's name.
  function conversationView(c) {
    return { id: c.id, parties: partiesOf(c.id), with_bot: c.with_bot === 1, started_at: c.created_at, last_used_at: lastUsedStmt.get({ id: c.id }).at ?? c.created_at };
  }

  function toRow(row, view) {
    const organizer = view.organizer;
    // Blocks belong to the companion's rows. Each is checked against the closed registry again on the way out, so a value that
    // got into the column some other way is dropped here, not drawn.
    let blocks = null;
    if (row.blocks && row.author_kind === 'companion') {
      try {
        // Rebuilt, not passed through: only the registry's keys, each block once, at most MAX_BLOCKS (boundary review of S8, L1).
        // `at` (where in the text the token stood) is one of those keys, kept only while it points inside this row's text.
        const valid = canonicalBlocks(JSON.parse(row.blocks), typeof row.text === 'string' ? row.text.length : 0);
        blocks = valid.length ? valid : null;
      } catch { blocks = null; }
    }
    const out = {
      seq: row.seq, change_seq: row.change_seq, author_kind: row.author_kind, author: row.author, text: row.text,
      blocks, addressed: row.addressed, relay_state: row.relay_state, created_at: row.created_at,
    };
    if (row.conversation_id === null || row.conversation_id === undefined) {
      if (organizer) out.audience = row.audience;
    } else {
      // A private row: marked, with its conversation and who is in it. Its audience is the column's restrictive default and says nothing
      // about who reads it, so it is not served (an organizer reads it only as a party, never because they are an organizer).
      const conversation = Number.isSafeInteger(row.conversation_id) ? conversationStmt.get(row.conversation_id) : undefined;
      out.private = true;
      out.conversation_id = conversation ? conversation.id : null;
      out.parties = conversation ? partiesOf(conversation.id) : [];
      out.with_bot = conversation ? conversation.with_bot === 1 : false;
    }
    // D-7: the quote of the message this one replies to, for THIS viewer (absent: not a reply, the switch is off, or the value is not one).
    const quote = quoteOf(row, view);
    if (quote) out.reply_to = quote;
    // #879: the places behind a companion's map picture, checked again here. Only a companion row can carry them, and only a valid
    // value is ever served: absent otherwise, so a client that does not know the field sees nothing different.
    if (row.map && row.author_kind === 'companion') {
      try { const map = cleanMap(JSON.parse(row.map)); if (map) out.map = map; } catch { /* not served */ }
    }
    out.attachments = attachmentsOf(row.seq, out.private === true); // S7: descriptors only; the bytes are behind GET /attachments/:id
    return out;
  }
  // D-7 (reply to a message). The quote is built here, at read time, from the original as it is now: no text is copied into the reply, so
  // an edited or removed original is never quoted stale, and the audience rule is applied to the original FOR THIS VIEWER by the same
  // readRule the lists use. What comes back:
  //   undefined                the switch is off, the row is not a reply, its stored value is not a seq it could point at, or the original
  //                            EXISTS but this viewer may not read it (fail safe: no quote, and nothing that says why)
  //   { unavailable: true }    the original is gone (no row at all). No seq in it, no author, no text
  //   { seq, author_kind, author, text, attached? }   a readable original: its first non-empty line, at most QUOTE_MAX code points
  // The API never writes a reply to a row its sender cannot read, so "exists but unreadable" is a belt for a row written some other way.
  // `reply_to_seq` itself is never served, on any page. The relay's /pending carries the same quote for the companion's view only
  // (`companionQuoteOf`, below): an original everyone may read, never an organizers-only one.
  const quoteOf = makeQuoter(db, featureOn);
  const originalStmt = quoteOf.originalStmt;
  // S7. A member row's files as the member sees them. `read` is the companion having taken the file in (set by the relay's ack).
  const attachmentsStmt = db.prepare('SELECT id, filename, mime, size, read_at FROM chat_attachments WHERE message_seq = ? ORDER BY rowid');
  // S4a: a PRIVATE row's descriptor says `in_album: true` once its sender shared the photo. The fact is the album's own row (the photo the share
  // made, `source_ref` web:<id>), read here and never stored twice, so a photo taken out of the album stops saying it is in it. Only a private
  // row's descriptor can carry it: a room photo keeps the shape it has always had. The statement is prepared on first use, so a database with
  // no photos table (a chat-only test) serves private rows with no mark instead of failing.
  let albumStmt;
  const inAlbum = (id) => {
    try {
      albumStmt ??= db.prepare('SELECT 1 AS yes FROM photos WHERE source_ref = ?');
      return Boolean(albumStmt.get(`${ALBUM_REF}${id}`));
    } catch { return false; }
  };
  function attachmentsOf(seq, isPrivate = false) {
    return attachmentsStmt.all(seq).map((a) => {
      const out = { id: a.id, filename: a.filename, mime: a.mime, size: a.size, read: a.read_at !== null };
      if (isPrivate && inAlbum(a.id)) out.in_album = true;
      return out;
    });
  }

  const unreadStmt = db.prepare(`SELECT count(*) AS n FROM chat_messages
    WHERE seq > COALESCE((SELECT last_seq FROM chat_read_state WHERE username = @viewer), 0)
      AND ${READABLE} AND NOT (author_kind = 'member' AND author = @viewer)`);
  const unread = (v) => unreadStmt.get(v).n;
  // The caller is a party of this conversation and still on the trip (the one place a send or a page of one conversation asks).
  const partyStmt = db.prepare(`SELECT 1 AS yes FROM chat_conversations c
    JOIN chat_conversation_parties cp ON cp.conversation_id = c.id AND cp.username = @viewer
    JOIN users u ON u.username = cp.username AND u.removed_at IS NULL WHERE c.id = @id`);
  const readableStmt = db.prepare(`SELECT 1 AS yes FROM chat_messages WHERE seq = @seq AND ${READABLE}`);
  const canRead = (seq, v) => Boolean(readableStmt.get({ seq, ...v }));

  // The room's status line, as a member reads it: the key and the whole seconds it has left, or null. A GET never writes, so expiry is
  // judged here by the clock and the page says how long is left; the browser drops it at that moment without asking again. A key this
  // code does not know (a row written by a later version, then a rollback) is no status: the allow-list is the only way in.
  const statusStmt = db.prepare('SELECT status, status_until FROM chat_room_state WHERE id = 1');
  function roomStatus() {
    const row = statusStmt.get();
    if (!row || !STATUS_KEYS.includes(row.status)) return null;
    const left = Math.ceil((Date.parse(row.status_until) - Date.now()) / 1000);
    return Number.isFinite(left) && left > 0 ? { key: row.status, seconds_left: Math.min(left, STATUS_MAX_SECONDS) } : null;
  }

  const router = express.Router();
  router.use((req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!featureOn('web_chat')) return res.status(409).json({ error: 'feature_off' });
    if (req.user?.isAgent) return res.status(403).json({ error: 'agent_not_allowed' });
    next();
  });
  // The private routes (S1). Off or unknown: a 404 that says nothing (never `feature_off`: the browser reads that as the whole chat being gone).
  const privateOnly = (_req, res, next) => (featureOn(PRIVATE_SWITCH) ? next() : res.status(404).json({ error: 'not_found' }));

  router.get('/changes', (req, res) => {
    const after = req.query.after === undefined ? 0 : queryInt(req.query.after);
    if (after === null) return res.status(400).json({ error: 'invalid_after' });
    const v = view(req);
    const rows = db.prepare(`SELECT * FROM chat_messages WHERE change_seq > @after AND ${READABLE}
      ORDER BY change_seq LIMIT ${CHANGES_MAX + 1}`).all({ after, ...v });
    const hasMore = rows.length > CHANGES_MAX;
    const page = hasMore ? rows.slice(0, CHANGES_MAX) : rows;
    res.json({
      changes: page.map((r) => toRow(r, v)), has_more: hasMore,
      cursor: page.length ? page[page.length - 1].change_seq : after,
      unread: unread(v),
      status: roomStatus(),
    });
  });

  router.get('/messages', (req, res) => {
    const before = req.query.before === undefined ? null : queryInt(req.query.before, { min: 1 });
    let limit = req.query.limit === undefined ? PAGE_MAX : queryInt(req.query.limit, { min: 1 });
    if ((req.query.before !== undefined && before === null) || limit === null) return res.status(400).json({ error: 'invalid_query' });
    limit = Math.min(limit, PAGE_MAX);
    const v = view(req);
    const rows = db.prepare(`SELECT * FROM chat_messages WHERE ${READABLE} AND (@before IS NULL OR seq < @before)
      ORDER BY seq DESC LIMIT ${limit + 1}`).all({ before, ...v });
    const hasMore = rows.length > limit;
    const page = (hasMore ? rows.slice(0, limit) : rows).reverse(); // oldest first, for drawing
    const cursor = db.prepare(`SELECT COALESCE(MAX(change_seq), 0) AS c FROM chat_messages WHERE ${READABLE}`).get(v).c;
    res.json({ messages: page.map((r) => toRow(r, v)), has_more: hasMore, cursor, unread: unread(v), status: roomStatus() });
  });

  router.post('/messages', (req, res) => {
    const body = req.body;
    if (body === null || typeof body !== 'object' || Array.isArray(body)) return res.status(400).json({ error: 'invalid_message' });
    // S1: a message may name a conversation. It is decided FIRST, before the body is read any further: with the switch off or unknown it is
    // the same 404 as every private route (nothing about the body is learned), and a conversation that does not exist and one the caller is
    // not a party of (or has left the trip) are ONE answer.
    let conversationId = null;
    if (body.conversation_id !== undefined && body.conversation_id !== null) {
      if (!featureOn(PRIVATE_SWITCH)) return res.status(404).json({ error: 'not_found' });
      conversationId = positiveInt(body.conversation_id);
      if (!conversationId || !partyStmt.get({ id: conversationId, viewer: req.user.username })) return res.status(404).json({ error: 'not_found' });
    }
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    // S7: a message may be files alone. It always has text or at least one file.
    const attachmentIds = readAttachmentIds(body.attachments);
    if (attachmentIds === null) return res.status(400).json({ error: 'invalid_attachments' });
    if ((!text && !attachmentIds.length) || text.length > TEXT_MAX || text.includes('\u0000')) return res.status(400).json({ error: 'invalid_message' });
    if (body.addressed !== undefined && typeof body.addressed !== 'boolean') return res.status(400).json({ error: 'invalid_addressed' });
    // S3: the CONVERSATION decides, never the body. A companion-only conversation is a direct chat (D11, AC-7): every message is addressed. A
    // conversation without the companion (D-3) is never addressed to it, whatever the body says (AC-9). With people and the companion the
    // member's own "Ask" switch counts, as in the room.
    let conversation = null;
    let addressed = body.addressed === false ? 0 : 1;
    if (conversationId !== null) {
      conversation = conversationStmt.get(conversationId);
      if (!conversation) return res.status(404).json({ error: 'not_found' });
      if (conversation.with_bot !== 1) addressed = 0;
      else if (partyCountStmt.get(conversationId).n === 1) addressed = 1;
      // S4b: a private row's files reach the companion the way a room's do (`/pending` describes them, `/media` serves them, for this turn alone),
      // so a photo alone in a conversation with the companion is a turn exactly as a photo alone is in the room: the conversation and the member's
      // own "Ask" switch decide above, and the words do not. (S4a stored it `local` while the companion could not open a file.)
    }
    // D-7: the message this one answers, by seq. Only a positive integer is a seq; `null` is the same as not saying.
    let replyTo = null;
    if (body.reply_to_seq !== undefined && body.reply_to_seq !== null) {
      replyTo = positiveInt(body.reply_to_seq);
      if (!replyTo) return res.status(400).json({ error: 'invalid_reply_to' });
    }
    // S11 (D9): the phone's location rides the member's own ADDRESSED message and nothing else. A family-only message that carries
    // one is refused, not quietly stripped: the client must never send it, and a bug that does should be loud.
    // A private message carries no location (S1: nothing reads it yet, and whether a position may ride a private message is S3's open question).
    const location = body.location === undefined ? null : readLocation(body.location);
    if (body.location !== undefined && (!location || !addressed || conversationId !== null)) return res.status(400).json({ error: 'invalid_location' });
    const nonce = body.client_nonce;
    if (nonce !== undefined && (typeof nonce !== 'string' || nonce.length < 1 || nonce.length > NONCE_MAX || !NONCE_PATTERN.test(nonce))) {
      return res.status(400).json({ error: 'invalid_client_nonce' });
    }
    const username = req.user.username;
    const v = view(req);
    const findByNonce = () => (nonce === undefined ? null
      : db.prepare("SELECT * FROM chat_messages WHERE author_kind = 'member' AND author = ? AND client_nonce = ?").get(username, nonce));
    // A retry of a stored message is answered with the stored row, before the limiter: the retry is not a new message. A row
    // the caller may not see (its audience is not 'all' and the caller is no organizer) is never returned: the nonce is taken.
    const replay = (row) => (canRead(row.seq, v)
      ? res.status(200).json(toRow(row, v))
      : res.status(409).json({ error: 'client_nonce_in_use' }));
    const existing = findByNonce();
    if (existing) return replay(existing);
    // D-7: a reply is checked after the retry answer (a stored message is returned as it is) and before the limiter (a refused reply is not
    // a message). The fixed codes: `reply_not_enabled` is about the switch alone; `invalid_reply_to` is the ONE answer for a seq that does not
    // exist and for one this caller may not read (never confirming which); `reply_audience_wider` is reached only by a caller who can read the
    // original and means its audience is narrower than the reply would have (a member's message is always for the whole room), so the reply is
    // refused rather than quoted into a wider audience. Nothing is stored for a refusal.
    if (replyTo !== null) {
      if (!featureOn(REPLY_SWITCH)) return res.status(400).json({ error: 'reply_not_enabled' });
      const original = originalStmt.get({ seq: replyTo, ...v });
      if (!original) return res.status(400).json({ error: 'invalid_reply_to' });
      // AC-21: a private original is answered inside its own conversation and nowhere else; a room original that is not for everyone (an
      // organizers-only row) is not answered into the room, as before. A private reply to a room row everyone reads is narrower: allowed.
      if (original.conversation_id !== null ? original.conversation_id !== conversationId : original.audience !== 'all') {
        return res.status(400).json({ error: 'reply_audience_wider' });
      }
    }
    const wait = rateLimited(username, Date.now());
    if (wait) { res.setHeader('Retry-After', String(wait)); return res.status(429).json({ error: 'rate_limited' }); }
    // The fix's age is judged on arrival, after a retry of a stored message was answered with the stored row.
    if (location && !fixIsFresh(location.takenMs, Date.now())) return res.status(400).json({ error: 'invalid_location' });
    let seq;
    try {
      // The message, the files it claims and its location are written together or not at all. A claim is an UPDATE that names the
      // uploader, an unclaimed file and the claim window, and must change exactly one row each: a file of someone else's, one already
      // in a message, one that does not exist and one that is too old all fail the same way (the caller learns nothing about which).
      const claimAfter = new Date(Date.now() - ATTACHMENT_CLAIM_WINDOW_MS).toISOString();
      seq = db.transaction(() => {
        // A private row is stored with the column's restrictive audience (who reads it is its conversation, never its audience). It is `pending`
        // for the relay only when its conversation has the companion and the row is addressed; any other private row is `local` and never served.
        const created = db.prepare(`INSERT INTO chat_messages (author_kind, author, text, addressed, audience, client_nonce, relay_state, created_at, reply_to_seq, conversation_id)
          VALUES ('member', @author, @text, @addressed, @audience, @nonce, @state, @createdAt, @replyTo, @conversation)`).run({
          author: username, text, addressed, nonce: nonce === undefined ? null : nonce, replyTo, conversation: conversationId,
          audience: conversationId === null ? 'all' : 'organizers',
          state: addressed && (conversation === null || conversation.with_bot === 1) ? 'pending' : 'local', createdAt: new Date().toISOString(),
        }).lastInsertRowid;
        const claim = db.prepare('UPDATE chat_attachments SET message_seq = ? WHERE id = ? AND owner = ? AND message_seq IS NULL AND created_at >= ?');
        for (const id of attachmentIds) if (claim.run(created, id, username, claimAfter).changes !== 1) throw new AttachmentRefused();
        if (location) {
          db.prepare('INSERT INTO chat_locations (message_seq, lat, lng, accuracy_m, taken_at, received_at) VALUES (?, ?, ?, ?, ?, ?)')
            .run(created, location.record.lat, location.record.lng, location.record.accuracy_m, location.record.taken_at, new Date().toISOString());
        }
        return created;
      })();
    } catch (err) {
      if (err instanceof AttachmentRefused) return res.status(400).json({ error: 'invalid_attachments' });
      if (err && String(err.code).startsWith('SQLITE_CONSTRAINT')) { // a concurrent retry won the unique index
        const raced = findByNonce();
        if (raced) return replay(raced);
      }
      throw err;
    }
    // The files this message holds are told to the site (the album takes the photos among them, x-web-group-chat and
    // x-trip-photos-and-moments): AFTER the message is stored, and never able to fail it. Only a ROOM message's: a private message's files
    // are its parties' and reach the album only when the sender shares one (POST /attachments/:id/share-to-album; owner's amendment of D-6).
    if (typeof onMessageFiles === 'function' && attachmentIds.length && conversationId === null) {
      try {
        const files = db.prepare('SELECT id, mime, size FROM chat_attachments WHERE message_seq = ? ORDER BY rowid').all(seq)
          .map((a) => ({ id: a.id, mime: a.mime, size: a.size, path: path.join(attachmentsDir, a.id) }));
        onMessageFiles({
          seq: Number(seq), username, text, addressed: Boolean(addressed), createdAt: db.prepare('SELECT created_at FROM chat_messages WHERE seq = ?').get(seq).created_at,
          files, location: location ? { lat: location.record.lat, lng: location.record.lng, accuracy_m: location.record.accuracy_m } : null,
        });
      } catch (err) { console.error(`trip-chat: message files not passed on (${err && (err.code || err.name) || 'error'})`); }
    }
    wake();
    // Someone who wrote in the web chat was certainly on the site: their time is recorded (the authenticated request has recorded it
    // already; this is the chat's own statement of the same fact, so it holds even if the route's guard is ever changed). The same
    // once-an-hour conditional write, never able to fail the send.
    if (typeof recordSeen === 'function') recordSeen(username);
    res.status(201).json(toRow(db.prepare('SELECT * FROM chat_messages WHERE seq = ?').get(seq), v));
  });

  // ── S7: files ────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  // POST /attachments   one file (multipart field `file`), up to 25 MB (AC-25). The auth, the switch and the agent refusal above ran
  //                     before multer reads a byte. The file is stored under a random id, never under its name, and what it is comes
  //                     from its bytes. It belongs to its uploader until a message claims it (POST /messages {attachments}).
  // GET  /attachments/:id   the bytes, to whoever may read the message that holds the file (the audience rule), or to the uploader
  //                     while no message holds it. Anything else, and anything that is not an id, is the same 404.
  const uploadOne = multer({ storage: multer.memoryStorage(), limits: { fileSize: ATTACHMENT_MAX_BYTES + 1, files: 1, fields: 2, parts: 4 } }).single('file');
  const uploadLimited = windowLimiter(UPLOAD_LIMIT, 60_000);
  const uploadsInFlight = inflightGate(UPLOAD_INFLIGHT_PER_MEMBER, UPLOAD_INFLIGHT_PER_SITE);
  // Everything that can refuse an upload runs BEFORE multer reads a byte (boundary review of PR #741, L2): the folder, the unclaimed
  // count, the in-flight caps, the per-minute window. Nothing of the body is buffered for a refused request: multer never sees it, and
  // Node discards what is still arriving. (A `Connection: close` on the refusal was tried and dropped: a browser or fetch that is
  // still sending a large body then sees a reset instead of the 429.) The slot an upload holds is given back when the request ends,
  // however it ends (`close`).
  const refuseUpload = (res, status, error, retryAfter) => {
    res.setHeader('Retry-After', String(retryAfter));
    return res.status(status).json({ error });
  };
  const guardUpload = (req, res, next) => {
    if (!attachmentsReady()) return res.status(503).json({ error: 'attachments_unavailable' });
    const username = req.user.username;
    // Every unclaimed upload of this member counts, whatever its age: one past ORPHAN_AGE_MS stays on the disk until the next sweep (every
    // SWEEP_EVERY_MS), and counting only the younger ones would let a member hold twice the cap for that long. So what one member can hold
    // on the disk is UPLOAD_UNCLAIMED_MAX files, at every moment.
    if (db.prepare('SELECT count(*) AS n FROM chat_attachments WHERE owner = ? AND message_seq IS NULL').get(username).n >= UPLOAD_UNCLAIMED_MAX) {
      return refuseUpload(res, 429, 'too_many_unsent_files', 60);
    }
    const release = uploadsInFlight.acquire(username);
    if (!release) return refuseUpload(res, 429, 'too_many_uploads_in_flight', 2);
    res.once('close', release);
    const wait = uploadLimited(username, Date.now());
    if (wait) { release(); return refuseUpload(res, 429, 'rate_limited', wait); }
    next();
  };
  const readUpload = (req, res, next) => uploadOne(req, res, (err) => {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'file_too_large', max_bytes: ATTACHMENT_MAX_BYTES });
    return res.status(400).json({ error: 'invalid_upload' });
  });
  router.post('/attachments', guardUpload, readUpload, (req, res) => {
    if (!req.file || !req.file.buffer.length) return res.status(400).json({ error: 'no_file' });
    const username = req.user.username;
    const declared = path.extname(String(req.file.originalname || '')).toLowerCase();
    const mime = sniffAttachment(req.file.buffer, declared);
    if (!mime) return res.status(415).json({ error: 'unsupported_file_type' });
    const id = crypto.randomBytes(16).toString('hex');
    const filename = cleanFilename(req.file.originalname, mime);
    try {
      fs.writeFileSync(path.join(attachmentsDir, id), req.file.buffer, { flag: 'wx', mode: 0o600 });
      db.prepare('INSERT INTO chat_attachments (id, message_seq, filename, mime, size, read_at, created_at, owner) VALUES (?, NULL, ?, ?, ?, NULL, ?, ?)')
        .run(id, filename, mime, req.file.buffer.length, new Date().toISOString(), username);
    } catch (err) {
      try { fs.unlinkSync(path.join(attachmentsDir, id)); } catch { /* nothing was written */ }
      console.error(`trip-chat: attachment not stored: ${err.code || err.name}`);
      return res.status(500).json({ error: 'save_failed' });
    }
    res.status(201).json({ id, filename, mime, size: req.file.buffer.length });
  });

  router.get('/attachments/:id', (req, res) => {
    if (!attachmentsReady()) return res.status(503).json({ error: 'attachments_unavailable' });
    const id = req.params.id;
    if (!ATTACHMENT_ID.test(id)) return res.status(404).json({ error: 'not_found' });
    // An unclaimed upload is its uploader's. A message's file is read by whoever may read the message (`readRule`): a private message's file is its
    // parties', and anybody else is given the answer for a file that does not exist. A file whose message is not there (`m.seq IS NULL` in the
    // LEFT JOIN) is nobody's: every `m.*` would read NULL, which the room's branch of the rule would open to an organizer (boundary review F3).
    const row = db.prepare(`SELECT a.id, a.message_seq, a.filename, a.mime, a.size, a.owner
      FROM chat_attachments a LEFT JOIN chat_messages m ON m.seq = a.message_seq
      WHERE a.id = @id AND ((a.message_seq IS NULL AND a.owner = @viewer) OR (a.message_seq IS NOT NULL AND m.seq IS NOT NULL AND ${FILE_READABLE}))`).get({ id, ...view(req) });
    if (!row) return res.status(404).json({ error: 'not_found' });
    // The viewer is the signed-in member; the gate keeps another person from a private member's coordinates.
    sendAttachment(res, attachmentsDir, row, servedImage && ((r, read) => servedImage({ row: r, viewer: req.user.username, read })));
  });

  // POST /attachments/:id/share-to-album   (S4a; owner's amendment of D-6, 2026-12-23: "only when the sender chooses to share it")
  //   The AUTHOR of a private message adds one of its photos to the trip album, which every member reads. What is added is the photo, never the
  //   words: the caption is empty. The album gets the same name for the same file a room photo gets (a hard link, server.js
  //   savePhotosFromWebChat, reached through `onMessageFiles` with no text and no location), under the album's own rules and the organizer's
  //   own settings. It widens nothing in the chat: the file route above still answers a non-party as for a file that does not exist.
  //   Answers: 200 { id, in_album: true } (also when it already was: idempotent); 404 for a file the caller may not read, one that does not
  //   exist, one no message holds, the switch off, a sender who left the trip (one answer); 403 not_author (a party, not the sender);
  //   409 not_private (a room photo: it went to the album when it was sent), not_a_photo, and not_added_to_album (the album did not take it:
  //   `chat_photos_to_album` is off, the same image is already there, the file is too large). The organizer's AUTOMATIC saving does not
  //   stop a share: it is about photos going in on their own, and this is the sender's choice (owner, 2026-12-25). Nothing is marked in
  //   that case. There is no "unshare": the album's own delete removes the album's name, the chat keeps its file, and the row stops saying it is
  //   in the album, because that mark IS the album's row.
  router.post('/attachments/:id/share-to-album', (req, res) => {
    if (!attachmentsReady()) return res.status(503).json({ error: 'attachments_unavailable' });
    const id = req.params.id;
    if (!ATTACHMENT_ID.test(id)) return res.status(404).json({ error: 'not_found' });
    const v = view(req);
    const row = db.prepare(`SELECT a.id, a.mime, a.size, m.seq, m.author_kind, m.author, m.created_at, m.conversation_id
      FROM chat_attachments a JOIN chat_messages m ON m.seq = a.message_seq WHERE a.id = @id AND ${FILE_READABLE}`).get({ id, ...v });
    if (!row) return res.status(404).json({ error: 'not_found' });
    if (row.conversation_id === null || row.conversation_id === undefined) return res.status(409).json({ error: 'not_private' });
    // A party of a conversation that resolves, still on the trip (the sender of a row nobody can resolve is not a party of anything).
    if (!Number.isSafeInteger(row.conversation_id) || !partyStmt.get({ id: row.conversation_id, viewer: req.user.username })) return res.status(404).json({ error: 'not_found' });
    if (row.author_kind !== 'member' || row.author !== req.user.username) return res.status(403).json({ error: 'not_author' });
    if (typeof row.mime !== 'string' || !row.mime.startsWith('image/')) return res.status(409).json({ error: 'not_a_photo' });
    if (inAlbum(id)) return res.status(200).json({ id, in_album: true });
    try {
      if (typeof onMessageFiles !== 'function') throw new Error('no album');
      onMessageFiles({
        // The share's own time, never the private message's: that would date the conversation for every member (boundary review F1).
        seq: Number(row.seq), username: req.user.username, text: '', addressed: false, createdAt: new Date().toISOString(),
        files: [{ id: row.id, mime: row.mime, size: row.size, path: path.join(attachmentsDir, row.id) }], location: null,
        // The sender's own choice: the organizer's automatic saving does not stop it (owner, 2026-12-25).
        deliberate: true,
      });
    } catch (err) { console.error(`trip-chat: share to album failed (${err && (err.code || err.name) || 'error'})`); }
    // The album's add says nothing when it declines, so the answer is read from the album itself: marked only when its row is there.
    if (!inAlbum(id)) return res.status(409).json({ error: 'not_added_to_album' });
    // The attachments table is not on the live-update map: touching the message moves its change_seq, so an open browser refetches the row.
    db.prepare('UPDATE chat_messages SET relay_state = relay_state WHERE seq = ?').run(row.seq);
    wake();
    res.status(200).json({ id, in_album: true });
  });

  // DELETE /attachments/:id   the uploader lets go of an upload no message holds (a photo taken off a pending message): the file and its row.
  //                     Anything else (a file a message holds, someone else's, a missing id, not an id) is the same 404 as the GET's. Without it
  //                     a member who removes photos would hold their slots (UPLOAD_UNCLAIMED_MAX) for the day the orphan lives.
  router.delete('/attachments/:id', (req, res) => {
    if (!attachmentsReady()) return res.status(503).json({ error: 'attachments_unavailable' });
    const id = req.params.id;
    if (!ATTACHMENT_ID.test(id)) return res.status(404).json({ error: 'not_found' });
    const gone = db.prepare('DELETE FROM chat_attachments WHERE id = ? AND owner = ? AND message_seq IS NULL').run(id, req.user.username).changes;
    if (gone !== 1) return res.status(404).json({ error: 'not_found' });
    try { fs.unlinkSync(path.join(attachmentsDir, id)); } catch { /* already gone */ }
    res.status(204).end();
  });

  router.post('/read', (req, res) => {
    const seq = req.body && typeof req.body === 'object' && !Array.isArray(req.body) && Number.isSafeInteger(req.body.seq) && req.body.seq >= 0 ? req.body.seq : null;
    if (seq === null) return res.status(400).json({ error: 'invalid_seq' });
    const v = view(req);
    const username = req.user.username;
    // Clamped to the newest row this member can see: reading cannot mark a message that does not exist yet as read.
    const newest = db.prepare(`SELECT COALESCE(MAX(seq), 0) AS s FROM chat_messages WHERE ${READABLE}`).get(v).s;
    const upTo = Math.min(seq, newest);
    db.prepare(`INSERT INTO chat_read_state (username, last_seq) VALUES (?, ?)
      ON CONFLICT (username) DO UPDATE SET last_seq = MAX(last_seq, excluded.last_seq)`).run(username, upTo);
    res.json({ ok: true, unread: unread(v) });
  });

  // The room's Bot behavior (spec D11). Every signed-in member reads it (GET: that one key and nothing else); only an organizer writes it.
  // `authRequired` takes a member's session or the agent key and the router's gate above refuses the agent, so the organizer check here is
  // what makes a write an organizer's: it comes BEFORE the body is looked at, so a member learns nothing about what would have been accepted.
  const botBehaviorStmt = db.prepare('SELECT bot_behavior FROM chat_room_state WHERE id = 1');
  router.get('/settings', (_req, res) => {
    res.json({ bot_behavior: resolveBotBehavior(botBehaviorStmt.get()?.bot_behavior) });
  });
  router.put('/settings', (req, res) => {
    if (!isOrganizer(req)) return res.status(403).json({ error: 'organizer_only' });
    const body = req.body;
    const keys = body !== null && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
    if (keys.length !== 1 || keys[0] !== 'bot_behavior' || typeof body.bot_behavior !== 'string' || !BOT_BEHAVIORS.includes(body.bot_behavior)) {
      return res.status(400).json({ error: 'invalid_settings' });
    }
    // The same value again writes nothing: the write moves the `chat` revision, and every open browser refetches on it.
    db.prepare('UPDATE chat_room_state SET bot_behavior = ?, updated_at = ? WHERE id = 1 AND bot_behavior IS NOT ?')
      .run(body.bot_behavior, new Date().toISOString(), body.bot_behavior);
    res.json({ bot_behavior: resolveBotBehavior(botBehaviorStmt.get()?.bot_behavior) });
  });

  // ── Private conversations (S1) ───────────────────────────────────────────────────────────────────────────────────────────────
  // POST /conversations {parties: [username], with_bot?: boolean}   open or find. The caller is always a party; `parties` names the OTHERS
  //                     (naming oneself changes nothing). The set (with the companion as one more member of it) is the identity: the same
  //                     set again, whoever asks and in whatever order, is the same conversation (200); a new one is 201. 400 `invalid_parties`
  //                     for somebody who is not on the trip (a person who left, the guest, an operator's login), for a list that is not a list
  //                     of names, and for nobody else with no companion. 403 `not_a_member` for a caller who is not a trip member.
  // GET  /conversations                       mine, most recently used first: { conversations: [{ id, parties, with_bot, started_at, last_used_at }] }
  // GET  /conversations/:id/messages          read in one: { messages, has_more, cursor, conversation }; `before` and `limit` as on /messages.
  //                     A conversation that does not exist and one the caller is not a party of (or has left the trip) are ONE 404.
  // GET  /organizer/conversations             an organizer who is not necessarily a party (D-2, AC-17): every conversation as the list above, and
  //                     nothing more. The check is the organizer's own (`authRequired` is not one), after the switch and the agent refusal.
  // Every one of them is a 404 with the `web_chat_private` switch off or unknown, for everybody.
  const userStmt = db.prepare('SELECT username, removed_at FROM users WHERE username = ?');
  const secondaryStmt = () => (db.prepare("SELECT 1 AS yes FROM sqlite_master WHERE type = 'table' AND name = 'control_plane_secondary_organizers'").get()
    ? db.prepare('SELECT 1 AS yes FROM control_plane_secondary_organizers WHERE username = ?') : null);
  // On the trip: a row in `users` that has not been removed, that is not the guest login and not an operator's secondary-organizer login.
  function onTheTrip(username) {
    if (typeof username !== 'string' || !username || username === GUEST_USERNAME) return false;
    const user = userStmt.get(username);
    if (!user || user.removed_at) return false;
    const secondary = secondaryStmt();
    return !(secondary && secondary.get(username));
  }
  const findByKeyStmt = db.prepare('SELECT id, with_bot, created_at FROM chat_conversations WHERE party_key = ?');
  const byUsedDesc = (a, b) => (a.last_used_at < b.last_used_at ? 1 : a.last_used_at > b.last_used_at ? -1 : b.id - a.id);

  router.post('/conversations', privateOnly, (req, res) => {
    const body = req.body;
    const refuse = () => res.status(400).json({ error: 'invalid_parties' });
    if (body === null || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((k) => k !== 'parties' && k !== 'with_bot')) return refuse();
    if (body.with_bot !== undefined && typeof body.with_bot !== 'boolean') return refuse();
    const withBot = body.with_bot === true;
    if (!Array.isArray(body.parties) || body.parties.length > PARTIES_MAX || !body.parties.every((u) => typeof u === 'string' && u.length > 0 && u.length <= 64)) return refuse();
    const caller = req.user.username;
    if (!onTheTrip(caller)) return res.status(403).json({ error: 'not_a_member' });
    const set = new Set([caller, ...body.parties]);
    if (![...set].every(onTheTrip)) return refuse();
    if (set.size === 1 && !withBot) return refuse(); // nobody else, and no companion: that is not a conversation
    const parties = [...set].sort();
    const key = JSON.stringify(parties) + (withBot ? '+bot' : '');
    const found = findByKeyStmt.get(key);
    if (found) return res.status(200).json(conversationView(found));
    let created;
    try {
      created = db.transaction(() => {
        const at = new Date().toISOString();
        const id = Number(db.prepare('INSERT INTO chat_conversations (party_key, with_bot, created_by, created_at) VALUES (?, ?, ?, ?)').run(key, withBot ? 1 : 0, caller, at).lastInsertRowid);
        for (const username of parties) db.prepare('INSERT INTO chat_conversation_parties (conversation_id, username) VALUES (?, ?)').run(id, username);
        return { id, with_bot: withBot ? 1 : 0, created_at: at };
      })();
    } catch (err) {
      if (err && String(err.code).startsWith('SQLITE_CONSTRAINT')) { // a concurrent open of the same set won the unique key
        const raced = findByKeyStmt.get(key);
        if (raced) return res.status(200).json(conversationView(raced));
      }
      throw err;
    }
    res.status(201).json(conversationView(created));
  });

  router.get('/conversations', privateOnly, (req, res) => {
    const rows = db.prepare(`SELECT c.id, c.with_bot, c.created_at FROM chat_conversations c
      JOIN chat_conversation_parties cp ON cp.conversation_id = c.id AND cp.username = @viewer
      JOIN users u ON u.username = cp.username AND u.removed_at IS NULL`).all({ viewer: req.user.username });
    res.json({ conversations: rows.map(conversationView).sort(byUsedDesc) });
  });

  router.get('/conversations/:id/messages', privateOnly, (req, res) => {
    const id = /^\d{1,15}$/.test(req.params.id) ? Number(req.params.id) : 0;
    if (!id || !partyStmt.get({ id, viewer: req.user.username })) return res.status(404).json({ error: 'not_found' });
    const before = req.query.before === undefined ? null : queryInt(req.query.before, { min: 1 });
    let limit = req.query.limit === undefined ? PAGE_MAX : queryInt(req.query.limit, { min: 1 });
    if ((req.query.before !== undefined && before === null) || limit === null) return res.status(400).json({ error: 'invalid_query' });
    limit = Math.min(limit, PAGE_MAX);
    const v = view(req);
    const rows = db.prepare(`SELECT * FROM chat_messages WHERE conversation_id = @id AND ${READABLE} AND (@before IS NULL OR seq < @before)
      ORDER BY seq DESC LIMIT ${limit + 1}`).all({ id, before, ...v });
    const hasMore = rows.length > limit;
    const page = (hasMore ? rows.slice(0, limit) : rows).reverse();
    const cursor = db.prepare(`SELECT COALESCE(MAX(change_seq), 0) AS c FROM chat_messages WHERE conversation_id = @id AND ${READABLE}`).get({ id, ...v }).c;
    res.json({ messages: page.map((r) => toRow(r, v)), has_more: hasMore, cursor, conversation: conversationView(conversationStmt.get(id)) });
  });

  router.get('/organizer/conversations', privateOnly, (req, res) => {
    if (!isOrganizer(req)) return res.status(403).json({ error: 'organizer_only' });
    const rows = db.prepare('SELECT id, with_bot, created_at FROM chat_conversations').all();
    res.json({ conversations: rows.map(conversationView).sort(byUsedDesc).slice(0, ORGANIZER_CONVERSATIONS_MAX) });
  });

  registerOrganizerRoute(router, { db, isOrganizer });
  app.use('/api/chat', authRequired, router);
  registerInternalRoutes(app, { db, internal, featureOn, waiters, attachmentsDir, attachmentsReady, servedImage, quoteOf });
}

// The relay's routes (S5). `req.user` does not exist here: the caller is the control plane, proved by the exchange key.
//   GET   /pending?after&wait   member rows with seq > after (addressed or not: an unaddressed one is overheard context), oldest
//                               first, at most 50 rows and PENDING_MAX_BYTES, as {messages, cursor, has_more}. Only audience
//                               'all' rows: a row for organizers is never handed to the companion's shared session. A PRIVATE row (S3) is served
//                               only for a conversation with the companion (`SERVABLE`), under `sender`; its files (S4b) are described only while
//                               it is an addressed, pending turn, and a private row of files alone is served only as such a turn. A row
//                               pending past ten minutes is expired first and served as relay_state 'expired' (so the relay can
//                               move its cursor past it and knows not to deliver it). cursor is the highest seq returned, or
//                               `after` when there is none. Holds up to `wait` (0..25) seconds for a new row.
//   POST  /ack {seq, read_attachments?}   addressed pending -> delivered. Idempotent; any other state is left as it is and reported.
//   POST  /state {seq, relay_state}   delivered -> answered|unanswered, pending -> expired, and local -> delivered for an unaddressed row the
//                               relay forwarded (D11); the same state again is a no-op; 409 else.
//   POST  /messages {text, request_id, reply_to_seq?}   the companion's message: audience 'all' (said here, the column's default
//                               is the restrictive one), relay_state 'local' (never pulled back). request_id is idempotent.
//                               Recognised tokens ([[item:<uid>]] ...) are lifted into `blocks` and leave the stored text (S8).
//   PATCH /messages/<seq> {text}   edit a companion row (its blocks are re-read from the new text); any other row is 404.
//   POST  /typing {seconds}     0..10; the room's typing_until moves (the `chat` live resource wakes); 0 clears.
//   POST  /status {key, seconds} | {key: null}   the room's status line (a closed set of keys, 1..180 s, or cleared); served to members in
//                               `changes` and `messages` as `status: {key, seconds_left} | null`. A companion row stored here clears it.
function registerInternalRoutes(app, { db, internal, featureOn, waiters, attachmentsDir, attachmentsReady, servedImage, quoteOf }) {
  const router = express.Router();
  router.use((req, res, next) => {
    if (!featureOn('web_chat')) return res.status(409).json({ error: 'feature_off' });
    next();
  });

  // A pending private row expires like a room's (a conversation with the companion that nobody answered), whatever the switch says now.
  const sweepExpired = () => db.prepare(`UPDATE chat_messages SET relay_state = 'expired'
    WHERE author_kind = 'member' AND addressed = 1 AND relay_state = 'pending' AND created_at < ?
      AND ((audience = 'all' AND conversation_id IS NULL) OR conversation_id IS NOT NULL)`)
    .run(new Date(Date.now() - PENDING_EXPIRES_MS).toISOString());
  // Only rows `pending` could have served: a member row for everyone. An organizers-only row does not exist for the relay
  // (boundary review of S5, F2: ack, state and reply_to_seq must not touch it or confirm that it exists).
  // `memberRow` is the ROOM's row alone (the picture route uses it: a picture is never posted for a private turn).
  const memberRow = (seq) => db.prepare("SELECT * FROM chat_messages WHERE seq = ? AND author_kind = 'member' AND audience = 'all' AND conversation_id IS NULL").get(seq);
  // S3: a PRIVATE row exists for the relay only while the switch is on and the conversation has the companion, its author is one of its parties
  // and is still on the trip. `turnRow` is a room row or such a private row: what /ack, /state and a companion reply's `reply_to_seq` may touch.
  // A private row is served when it has words, or when it is an ADDRESSED row of files alone (S4b: a turn, as a photo alone is in the room). An
  // unaddressed row with no words is no turn and no context, so it is never served and its files are never fetched.
  const SERVABLE = (m) => `(typeof(${m}.conversation_id) = 'integer' AND @priv = 1
    AND (${m}.text <> '' OR (${m}.addressed = 1 AND EXISTS (SELECT 1 FROM chat_attachments sa WHERE sa.message_seq = ${m}.seq)))
    AND EXISTS (SELECT 1 FROM chat_conversations sc JOIN chat_conversation_parties sp ON sp.conversation_id = sc.id AND sp.username = ${m}.author
      JOIN users su ON su.username = sp.username AND su.removed_at IS NULL WHERE sc.id = ${m}.conversation_id AND sc.with_bot = 1))`;
  const turnRowStmt = db.prepare(`SELECT * FROM chat_messages m WHERE m.seq = @seq AND m.author_kind = 'member'
    AND ((m.audience = 'all' AND m.conversation_id IS NULL) OR ${SERVABLE('m')})`);
  const turnRow = (seq) => turnRowStmt.get({ seq, priv: featureOn(PRIVATE_SWITCH) ? 1 : 0 });
  const conversationOfStmt = db.prepare('SELECT conversation_id FROM chat_messages WHERE seq = ?');
  const bad = (res, error = 'invalid_request') => res.status(400).json({ error });
  // The companion has put a row in the room, so what it said it was checking has been said: the status line goes with it, in the same
  // transaction as the row (the row's own writes already move the `chat` revision, so this adds no second wake-up).
  const clearStatus = db.prepare('UPDATE chat_room_state SET status = NULL, status_until = NULL WHERE id = 1 AND status IS NOT NULL');

  // S7/S11: what a pending row carries beyond its text. The files are descriptors (the bytes come from /media/<id>). The location is
  // served for ONE kind of row only: the sender's own addressed row that is still waiting to be delivered, and only while it is under a
  // day old. After a restart the relay re-reads old rows from seq 0; none of those gets its location again.
  const botBehaviorOf = db.prepare('SELECT bot_behavior FROM chat_room_state WHERE id = 1');
  const filesStmt = db.prepare('SELECT id, filename, mime, size FROM chat_attachments WHERE message_seq = ? ORDER BY rowid');
  const locationStmt = db.prepare('SELECT lat, lng, accuracy_m, taken_at FROM chat_locations WHERE message_seq = ? AND taken_at >= ? AND received_at >= ?');

  // The message a pending row replies to, as the COMPANION may be told it (follow-up to S0: a swipe reply must reach the companion as
  // context). Built by `quoteOf` for a viewer who is NOT an organizer, so the audience rule is the same readRule the members' lists use:
  // an original for organizers only is never quoted to the relay, whoever replied to it (fail safe: no quote and nothing that says why).
  // Absent too: the switch is off, the row is not a reply, or the original is gone (the relay is told nothing about a vanished message).
  // The author is the member's DISPLAY name (as `display_name` on the row), never the username; a companion row has none.
  const quoteAuthorStmt = db.prepare('SELECT u.name, u.name_en FROM users u WHERE u.username = ?');
  function companionQuoteOf(row) {
    if (row.reply_to_seq === null || row.reply_to_seq === undefined) return undefined;
    // A private row is quoted INSIDE its own conversation and nowhere else (AC-21): by its own statement, never by a viewer stood in for the
    // relay. A room row is quoted as the room's rows are (a viewer who is nobody: no private original is ever read, whatever the switch says).
    const quote = row.conversation_id !== null && row.conversation_id !== undefined
      ? quoteOf.inConversation({ seq: row.seq, reply_to_seq: row.reply_to_seq, conversation_id: row.conversation_id })
      : quoteOf({ seq: row.seq, reply_to_seq: row.reply_to_seq }, RELAY_VIEW);
    if (!quote || quote.unavailable) return undefined;
    let author = null;
    if (quote.author_kind === 'member' && typeof quote.author === 'string') {
      const u = quoteAuthorStmt.get(quote.author);
      author = u?.name_en || u?.name || quote.author;
    }
    return { seq: quote.seq, author_kind: quote.author_kind, author, text: quote.text };
  }

  // S3: the people of a conversation as the companion is told them: display names (the same words `display_name` is), only those still on the trip.
  const partyNamesStmt = db.prepare(`SELECT p.username, u.name, u.name_en FROM chat_conversation_parties p JOIN users u ON u.username = p.username
    WHERE p.conversation_id = ? AND u.removed_at IS NULL ORDER BY p.username`);
  const partyNames = (id) => partyNamesStmt.all(id).map((p) => p.name_en || p.name || p.username);

  function page(after) {
    sweepExpired();
    sweepLocations(db);
    const priv = featureOn(PRIVATE_SWITCH) ? 1 : 0;
    // A private row is served only for a conversation WITH the companion (AC-9), while the switch is on, and only a party's own row. It is
    // served under `sender`, never `author`: a relay from before S3 reads `author` as the key of a room row, finds none, and drops the row (it
    // would otherwise take a private message for a room turn).
    const rows = db.prepare(`SELECT m.seq, m.author, m.text, m.addressed, m.relay_state, m.created_at, m.reply_to_seq, m.conversation_id, u.name, u.name_en
      FROM chat_messages m LEFT JOIN users u ON u.username = m.author
      WHERE m.author_kind = 'member' AND m.seq > @after
        AND ((m.audience = 'all' AND m.conversation_id IS NULL) OR ${SERVABLE('m')})
      ORDER BY m.seq LIMIT ${PENDING_MAX_ROWS + 1}`).all({ after, priv });
    const messages = [];
    let bytes = 0;
    let truncated = rows.length > PENDING_MAX_ROWS;
    for (const r of rows.slice(0, PENDING_MAX_ROWS)) {
      const isPrivate = r.conversation_id !== null;
      const names = isPrivate ? partyNames(r.conversation_id) : null;
      const out = isPrivate
        ? {
          seq: r.seq, conversation_id: r.conversation_id, sender: r.author, display_name: r.name_en || r.name || r.author, text: r.text,
          addressed: r.addressed, relay_state: r.relay_state, created_at: r.created_at, parties: names, with_bot: true,
        }
        : {
          seq: r.seq, author: r.author, display_name: r.name_en || r.name || r.author, text: r.text,
          addressed: r.addressed, relay_state: r.relay_state, created_at: r.created_at,
        };
      const quote = companionQuoteOf(r);
      if (quote) out.reply_to = quote;
      // A room row's files are described as ever. A PRIVATE row's files (S4b) are described for ONE kind of row only: the addressed row that is still
      // pending, the turn the relay is about to forward and the only row `/media` serves a private file for. A delivered row that a restarted relay
      // reads again, an unaddressed row and anything else is described with no file. A location stays the room's.
      const files = !isPrivate || (r.addressed === 1 && r.relay_state === 'pending') ? filesStmt.all(r.seq) : [];
      if (files.length) out.attachments = files;
      if (!isPrivate && r.addressed === 1 && r.relay_state === 'pending') {
        const cut = new Date(Date.now() - LOCATION_KEEP_MS).toISOString();
        const where = locationStmt.get(r.seq, cut, cut);
        if (where) out.location = where;
      }
      const size = Buffer.byteLength(JSON.stringify(out)) + 1;
      if (messages.length && bytes + size > PENDING_MAX_BYTES) { truncated = true; break; }
      bytes += size;
      messages.push(out);
    }
    // The room's Bot behavior rides on EVERY page, an empty one too (resolved, never the stored string): the relay applies it to the rows
    // of the page it came with, so a change reaches the next rows it reads without a second call or a secret of its own.
    return { messages, cursor: messages.length ? messages[messages.length - 1].seq : after, has_more: truncated, bot_behavior: resolveBotBehavior(botBehaviorOf.get()?.bot_behavior) };
  }

  router.get('/pending', (req, res) => {
    const after = req.query.after === undefined ? 0 : queryInt(req.query.after);
    const wait = req.query.wait === undefined ? 0 : queryInt(req.query.wait);
    if (after === null || wait === null || wait > PENDING_WAIT_MAX_SECONDS) return bad(res);
    notePull(db); // the relay reached us (S9: the organizer strip's "companion connected"); after the exchange key, never before
    // At most PENDING_MAX_HELD polls held at once (boundary review of S5, F3). The relay holds one per trip; more is a fault.
    if (wait > 0 && waiters.size >= PENDING_MAX_HELD) { res.setHeader('Retry-After', '5'); return res.status(429).json({ error: 'too_many_polls' }); }
    const deadline = Date.now() + wait * 1000;
    let finished = false; let deadlineTimer = null; let pollTimer = null;
    const finish = () => {
      finished = true;
      waiters.delete(check); clearTimeout(deadlineTimer); clearInterval(pollTimer);
    };
    function check() {
      if (finished) return;
      let answer;
      try { answer = page(after); } catch (err) { finish(); if (!res.headersSent) res.status(500).json({ error: 'internal_error' }); return; }
      if (answer.messages.length || Date.now() >= deadline) { finish(); res.json(answer); }
    }
    res.on('close', finish); // a relay that went away leaves nothing behind
    check();
    if (finished) return;
    waiters.add(check);
    deadlineTimer = setTimeout(check, Math.max(0, deadline - Date.now())); deadlineTimer.unref?.();
    pollTimer = setInterval(check, PENDING_POLL_MS); pollTimer.unref?.();
  });

  router.post('/ack', (req, res) => {
    const body = exactBody(req.body, ['seq', 'read_attachments']);
    const seq = body && positiveInt(body.seq);
    // S7: the files the relay actually took in, by id. Absent means none: a file is shown as read only when the relay says it read it.
    const read = body ? readAttachmentIds(body.read_attachments) : null;
    if (!seq || read === null) return bad(res);
    const out = db.transaction(() => {
      sweepExpired();
      const row = turnRow(seq);
      if (!row) return null;
      if (row.addressed === 1 && read.length) {
        const mark = db.prepare('UPDATE chat_attachments SET read_at = ? WHERE id = ? AND message_seq = ? AND read_at IS NULL');
        const now = new Date().toISOString();
        const changed = read.reduce((n, id) => n + mark.run(now, id, seq).changes, 0);
        // The attachments table is not on the live-update map: touching the message moves its change_seq, so open browsers refetch it.
        if (changed) db.prepare('UPDATE chat_messages SET relay_state = relay_state WHERE seq = ?').run(seq);
      }
      if (row.addressed === 1 && row.relay_state === 'pending') {
        db.prepare("UPDATE chat_messages SET relay_state = 'delivered' WHERE seq = ? AND relay_state = 'pending'").run(seq);
        return { seq, relay_state: 'delivered' };
      }
      return { seq, relay_state: row.relay_state };
    })();
    if (!out) return res.status(404).json({ error: 'not_found' });
    res.json(out);
  });

  router.post('/state', (req, res) => {
    const body = exactBody(req.body, ['seq', 'relay_state']);
    const seq = body && positiveInt(body.seq);
    if (!seq || typeof body.relay_state !== 'string' || !RELAY_STATES.includes(body.relay_state)) return bad(res);
    const target = body.relay_state;
    const out = db.transaction(() => {
      sweepExpired();
      const row = turnRow(seq);
      if (!row) return { status: 404, body: { error: 'not_found' } };
      if (row.relay_state === target) return { status: 200, body: { seq, relay_state: target } };
      if (!(STATE_MOVES[row.relay_state] || []).includes(target)
        || (UNADDRESSED_MOVES.has(`${row.relay_state}>${target}`) && row.addressed !== 0)) {
        return { status: 409, body: { error: 'transition_not_allowed', relay_state: row.relay_state } };
      }
      db.prepare('UPDATE chat_messages SET relay_state = ? WHERE seq = ? AND relay_state = ?').run(target, seq, row.relay_state);
      return { status: 200, body: { seq, relay_state: target } };
    })();
    res.status(out.status).json(out.body);
  });

  // S3 (AC-11): the companion's reply is bound to its conversation by THE TURN IT ANSWERS, which the site holds, and the relay's claim must
  // agree with it. `conversation_id` is the relay's claim; `reply_to_seq` names the turn. Every one of these is the same refusal, 409
  // `conversation_refused`, and writes nothing (nothing is said about which it was):
  //   - the turn is a private row and the reply names no conversation (it could fall into the room), or names another one;
  //   - the reply names a conversation and the turn is a room row, or there is no turn at all;
  //   - the conversation does not exist, has no companion, or the `web_chat_private` switch is off;
  //   - the turn is one the relay may not touch (its author left the trip).
  // Returns { ok: true, conversation: number | null, target } or { ok: false }. Never throws.
  function bindReply(replyTo, claimed) {
    const turn = replyTo === null ? undefined : conversationOfStmt.get(replyTo);
    const turnConversation = turn ? turn.conversation_id : undefined; // undefined: no such row
    const turnIsPrivate = turnConversation !== null && turnConversation !== undefined;
    if (!turnIsPrivate && claimed === null) {
      const target = replyTo === null ? null : memberRow(replyTo);
      return replyTo !== null && !target ? { ok: false, missing: true } : { ok: true, conversation: null, target };
    }
    // A private turn answered with no conversation: ALWAYS refused (409), whatever the relay may still do with the row (no companion, the
    // switch turned off, its author left). It used to be 404 `reply_to_not_found` for a row the relay may not touch, so as not to confirm the
    // row; but the relay drops a reply target the site answers `reply_to_not_found` about and posts the answer to the ROOM, so that answer
    // could reach everyone (boundary review 2026-12-26, F2: a trip whose switch went off after private turns). Confirming "a private row" to
    // the relay, which named it, tells it no more than the gaps in seq already do (accepted in the same review).
    if (claimed === null) return { ok: false };
    if (!turnIsPrivate || turnConversation !== claimed || !Number.isSafeInteger(claimed)) return { ok: false };
    const target = turnRow(replyTo);
    if (!target || target.conversation_id !== claimed) return { ok: false };
    return { ok: true, conversation: claimed, target };
  }
  const REFUSED_CONVERSATION = { error: 'conversation_refused' };

  router.post('/messages', (req, res) => {
    const body = exactBody(req.body, ['text', 'request_id', 'reply_to_seq', 'conversation_id']);
    const text = body && companionText(body.text);
    const id = body?.request_id;
    if (!text || typeof id !== 'string' || id.length < 1 || id.length > REQUEST_ID_MAX || !NONCE_PATTERN.test(id)) return bad(res);
    let replyTo = null;
    if (body.reply_to_seq !== undefined) { replyTo = positiveInt(body.reply_to_seq); if (!replyTo) return bad(res); }
    let claimed = null;
    if (body.conversation_id !== undefined) { claimed = positiveInt(body.conversation_id); if (!claimed) return bad(res); }
    // Decided BEFORE the retry answer and before anything is written: a retry of a private reply is checked as the first send was.
    const bound = bindReply(replyTo, claimed);
    if (!bound.ok && !bound.missing) return res.status(409).json(REFUSED_CONVERSATION);
    const stored = () => db.prepare("SELECT seq, conversation_id FROM chat_messages WHERE author_kind = 'companion' AND client_nonce = ?").get(id);
    const replay = (row) => res.status(200).json({ seq: row.seq });
    const again = stored();
    if (again) return (again.conversation_id ?? null) === claimed ? replay(again) : res.status(409).json(REFUSED_CONVERSATION);
    if (!bound.ok) return res.status(404).json({ error: 'reply_to_not_found' });
    // The text was checked whole above; the tokens come out of what is stored. A message of nothing but tokens stores '' and its blocks.
    const parsed = parseBlocks(text);
    const blocksJson = parsed.blocks.length ? JSON.stringify(parsed.blocks) : null;
    let result;
    try {
      result = db.transaction(() => {
        const target = bound.target;
        // audience is named here on purpose: the column's default is organizers-only. A room row is for the whole room; a private one keeps the
        // restrictive value (who reads it is its conversation, as for a member's private row).
        const seq = db.prepare(`INSERT INTO chat_messages (author_kind, author, text, blocks, addressed, audience, client_nonce, relay_state, created_at, conversation_id)
          VALUES ('companion', NULL, @text, @blocks, 1, @audience, @id, 'local', @createdAt, @conversation)`)
          .run({ text: parsed.text, blocks: blocksJson, id, createdAt: new Date().toISOString(), audience: bound.conversation === null ? 'all' : 'organizers', conversation: bound.conversation }).lastInsertRowid;
        // The room's status line is the room's: a private reply says nothing about it.
        if (bound.conversation === null) clearStatus.run();
        if (target && (target.relay_state === 'delivered' || target.relay_state === 'unanswered')) {
          db.prepare("UPDATE chat_messages SET relay_state = 'answered' WHERE seq = ? AND relay_state IN ('delivered', 'unanswered')").run(replyTo);
        }
        return { seq: Number(seq) };
      })();
    } catch (err) {
      if (err && String(err.code).startsWith('SQLITE_CONSTRAINT')) { const raced = stored(); if (raced) return (raced.conversation_id ?? null) === claimed ? replay(raced) : res.status(409).json(REFUSED_CONVERSATION); }
      throw err;
    }
    res.status(201).json(result);
  });

  // An edit is scoped to the conversation the row is in (S1 boundary review, carry-forward): `conversation_id` must be the row's own, and a room
  // row is edited with none. A row in another conversation, or a private row with the switch off, is the same 404 as a row that is not there.
  router.patch('/messages/:seq', (req, res) => {
    const seq = /^\d{1,15}$/.test(req.params.seq) ? Number(req.params.seq) : 0;
    const body = exactBody(req.body, ['text', 'conversation_id']);
    const text = body && companionText(body.text);
    if (!seq || !text) return bad(res);
    let claimed = null;
    if (body.conversation_id !== undefined) { claimed = positiveInt(body.conversation_id); if (!claimed) return bad(res); }
    const row = db.prepare("SELECT conversation_id FROM chat_messages WHERE seq = ? AND author_kind = 'companion'").get(seq);
    if (!row || (row.conversation_id ?? null) !== claimed || (claimed !== null && !featureOn(PRIVATE_SWITCH))) return res.status(404).json({ error: 'not_found' });
    // An edit is parsed like the first write: a streamed answer is a send and then edits, and the last edit is what the room keeps.
    const parsed = parseBlocks(text);
    const changed = db.prepare("UPDATE chat_messages SET text = ?, blocks = ? WHERE seq = ? AND author_kind = 'companion' AND conversation_id IS ?")
      .run(parsed.text, parsed.blocks.length ? JSON.stringify(parsed.blocks) : null, seq, claimed).changes;
    if (!changed) return res.status(404).json({ error: 'not_found' });
    res.json({ seq });
  });

  // POST /images {request_id, png_base64, reply_to_seq?, map?}   a picture the companion made (the relay's map snapshot): a companion row with
  //                    no text and one PNG attachment, for the whole room. Only a PNG, by its own bytes, at most COMPANION_IMAGE_MAX_BYTES.
  //                    request_id is idempotent like /messages: a re-send of the same picture returns the row it made, and writes nothing.
  router.post('/images', (req, res) => {
    if (!attachmentsReady()) return res.status(503).json({ error: 'attachments_unavailable' });
    const body = exactBody(req.body, ['request_id', 'png_base64', 'reply_to_seq', 'map']);
    const id = body?.request_id;
    if (!body || typeof id !== 'string' || id.length < 1 || id.length > REQUEST_ID_MAX || !NONCE_PATTERN.test(id)) return bad(res);
    const encoded = body.png_base64;
    if (typeof encoded !== 'string' || encoded.length > Math.ceil(COMPANION_IMAGE_MAX_BYTES / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return bad(res);
    let replyTo = null;
    if (body.reply_to_seq !== undefined) { replyTo = positiveInt(body.reply_to_seq); if (!replyTo) return bad(res); }
    // The places (#879): checked whole. A map that is not valid is not stored, and the picture is posted without it; the answer says which.
    const mapSent = body.map !== undefined;
    const map = mapSent ? cleanMap(body.map) : null;
    if (mapSent && !map) console.error('trip-chat: companion map places refused (the picture is posted without them)');
    const stored = () => db.prepare("SELECT seq FROM chat_messages WHERE author_kind = 'companion' AND client_nonce = ?").get(id);
    const again = stored();
    if (again) return res.status(200).json({ seq: again.seq });
    const bytes = Buffer.from(encoded, 'base64');
    if (!bytes.length || bytes.length > COMPANION_IMAGE_MAX_BYTES || sniffAttachment(bytes, '.png') !== 'image/png') return bad(res, 'invalid_image');
    const fileId = crypto.randomBytes(16).toString('hex');
    const file = path.join(attachmentsDir, fileId);
    try { fs.writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 }); } catch (err) {
      try { fs.unlinkSync(file); } catch { /* nothing was written */ }
      console.error(`trip-chat: companion image not stored: ${err.code || err.name}`);
      return res.status(500).json({ error: 'save_failed' });
    }
    let result;
    try {
      result = db.transaction(() => {
        // A picture that names a PRIVATE row is refused, never "not found": the relay would post it to the room unattached (F2, as above).
        if (replyTo !== null && (conversationOfStmt.get(replyTo)?.conversation_id ?? null) !== null) return { refused: true };
        const target = replyTo === null ? null : memberRow(replyTo);
        if (replyTo !== null && !target) return null;
        const now = new Date().toISOString();
        const seq = Number(db.prepare(`INSERT INTO chat_messages (author_kind, author, text, blocks, addressed, audience, client_nonce, relay_state, created_at, map)
          VALUES ('companion', NULL, '', NULL, 1, 'all', ?, 'local', ?, ?)`).run(id, now, map ? JSON.stringify(map) : null).lastInsertRowid);
        db.prepare('INSERT INTO chat_attachments (id, message_seq, filename, mime, size, read_at, created_at, owner) VALUES (?, ?, ?, ?, ?, NULL, ?, NULL)')
          .run(fileId, seq, 'map.png', 'image/png', bytes.length, now);
        clearStatus.run();
        return { seq };
      })();
    } catch (err) {
      try { fs.unlinkSync(file); } catch { /* already gone */ }
      if (err && String(err.code).startsWith('SQLITE_CONSTRAINT')) { const raced = stored(); if (raced) return res.status(200).json({ seq: raced.seq }); }
      throw err;
    }
    if (!result || result.refused) {
      try { fs.unlinkSync(file); } catch { /* already gone */ }
      return result ? res.status(409).json(REFUSED_CONVERSATION) : res.status(404).json({ error: 'reply_to_not_found' });
    }
    res.status(201).json(mapSent ? { ...result, map_stored: map !== null } : result);
  });

  // POST /status {key, seconds} | {key: null}   the room's status line: `key` from STATUS_KEYS (the browser owns the wording), live for
  //                    1..STATUS_MAX_SECONDS seconds from now, or cleared with null. It is a line, never a row: nothing in chat_messages, no seq,
  //                    no change_seq. A clear that changes nothing writes nothing, so a repeat does not wake every browser again.
  router.post('/status', (req, res) => {
    const body = exactBody(req.body, ['key', 'seconds']);
    if (!body || !Object.prototype.hasOwnProperty.call(body, 'key')) return bad(res);
    const now = Date.now();
    if (body.key === null) {
      if (body.seconds !== undefined) return bad(res);
      db.prepare('UPDATE chat_room_state SET status = NULL, status_until = NULL, updated_at = ? WHERE id = 1 AND status IS NOT NULL')
        .run(new Date(now).toISOString());
      return res.json({ ok: true });
    }
    const seconds = body.seconds;
    if (typeof body.key !== 'string' || !STATUS_KEYS.includes(body.key)) return bad(res);
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > STATUS_MAX_SECONDS) return bad(res);
    db.prepare('UPDATE chat_room_state SET status = ?, status_until = ?, updated_at = ? WHERE id = 1')
      .run(body.key, new Date(now + seconds * 1000).toISOString(), new Date(now).toISOString());
    res.json({ ok: true });
  });

  router.post('/typing', (req, res) => {
    const body = exactBody(req.body, ['seconds']);
    const seconds = body?.seconds;
    if (!Number.isInteger(seconds) || seconds < 0 || seconds > TYPING_MAX_SECONDS) return bad(res);
    const now = Date.now();
    db.prepare('UPDATE chat_room_state SET typing_until = ?, updated_at = ? WHERE id = 1')
      .run(seconds ? new Date(now + seconds * 1000).toISOString() : null, new Date(now).toISOString());
    res.json({ ok: true });
  });

  // GET /media/<id>   a file's bytes for the relay (S7, AC-26). Only a file of an ADDRESSED, still-pending member row for everyone: the
  //                    rows the relay forwards. A file of an overheard row, of an organizers-only row, of a delivered or expired row,
  //                    an unclaimed upload and anything that is not an id are the same 404, and the relay asks only when it forwards.
  //                    S4b: a file of a PRIVATE row is served on the same terms and one more: the row is `SERVABLE` (the switch is on, its conversation has the
  //                    companion, its author is a party and still on the trip), so a conversation without the companion, a switch that went off and a
  //                    writer who left each give the same 404. The id names the file; the bytes carry no position (viewer null, below).
  router.get('/media/:id', (req, res) => {
    if (!attachmentsReady()) return res.status(503).json({ error: 'attachments_unavailable' });
    if (!ATTACHMENT_ID.test(req.params.id)) return res.status(404).json({ error: 'not_found' });
    sweepExpired();
    const row = db.prepare(`SELECT a.id, a.filename, a.mime, a.owner, m.conversation_id FROM chat_attachments a JOIN chat_messages m ON m.seq = a.message_seq
      WHERE a.id = @id AND m.author_kind = 'member' AND m.addressed = 1 AND m.relay_state = 'pending'
        AND ((m.audience = 'all' AND m.conversation_id IS NULL) OR ${SERVABLE('m')})`).get({ id: req.params.id, priv: featureOn(PRIVATE_SWITCH) ? 1 : 0 });
    if (!row) return res.status(404).json({ error: 'not_found' });
    // The relay carries it on to the companion: nobody is identified, so a private member's photo goes without its position. A PRIVATE row's photo
    // goes without it whatever its owner's setting (`strip`): a private message carries no location at all (S1), and its photo none either
    // (boundary review of S4b, F4).
    const strip = row.conversation_id !== null && row.conversation_id !== undefined;
    sendAttachment(res, attachmentsDir, row, servedImage && ((r, read) => servedImage({ row: r, viewer: null, read, strip })));
  });

  router.use((_req, res) => res.status(404).json({ error: 'not_found' }));
  app.use('/api/internal/control-plane/chat', refusingWithoutBody(internal), router);
}

// ── The organizer layer (S9, decision D4) ────────────────────────────────────────────────────────────────────────────────
// What needs an organizer, DERIVED on each request from rows that already exist. Nothing here is written into chat_messages: an
// organizer-only row in the room would give a member the room-wide `seq`/`change_seq` and the `chat` revision to count it by
// (S3 boundary review F2) and would need a tombstone to be withdrawn (F4). A derived list has neither, and a member's routes are
// not touched. The list is served by one route on the member router, so it inherits the session, the `web_chat` switch and the
// agent refusal, and then checks `isOrganizer` itself: `authRequired` alone is not an organizer check.
//
//   GET /api/chat/organizer ->
//     { items: [
//         { kind: 'draft_booking', id, name, type, phase },                      Approve = POST /api/bookings/:id/approve
//         { kind: 'plan_change', target: 'item', id, phase_id, label, fields },  Approve = POST /api/phases/:phase_id/plan/:id/accept-seed
//         { kind: 'plan_change', target: 'booking', id, label, fields },         Approve = POST /api/bookings/:id/accept-seed
//         { kind: 'unanswered', seq, author, text, state, created_at } ],        an addressed question the companion did not answer
//       companion: { status: 'connected' | 'disconnected' | 'unknown', last_pull_at } }
// The Approve routes are the organizer routes that already exist; the browser builds each path from kind, target and id, and the
// server serves no URL. `fields` are NAMES of what the trip file changed, never its values (a pin or a note is not repeated).
const ORGANIZER_LIST_MAX = 20;
const UNANSWERED_WINDOW_MS = 24 * 60 * 60_000;
const LABEL_MAX = 160;
const TEXT_PREVIEW_MAX = 200;
// The relay holds a poll up to 25 s and asks again at once, so a pull in the last minute means it is there. A site that has just
// started has not been asked yet: that is `unknown`, not `disconnected`, for a minute and a half.
const COMPANION_FRESH_MS = 60_000;
const COMPANION_GRACE_MS = 90_000;

// Per database, in memory: a poll must not write to the room (a write wakes the `chat` revision for every member's browser).
const pulses = new WeakMap();
function pulseOf(db) {
  let pulse = pulses.get(db);
  if (!pulse) { pulse = { bootAt: Date.now(), lastPullAt: 0 }; pulses.set(db, pulse); }
  return pulse;
}
function notePull(db) { pulseOf(db).lastPullAt = Date.now(); }
// Fails toward "not connected": only a recent pull is `connected`, and only a site that is still new says `unknown`.
function companionStatus(pulse, now) {
  if (!pulse) return { status: 'disconnected', last_pull_at: null };
  const last = pulse.lastPullAt ? new Date(pulse.lastPullAt).toISOString() : null;
  if (pulse.lastPullAt && now - pulse.lastPullAt < COMPANION_FRESH_MS) return { status: 'connected', last_pull_at: last };
  if (!pulse.lastPullAt && now - pulse.bootAt < COMPANION_GRACE_MS) return { status: 'unknown', last_pull_at: null };
  return { status: 'disconnected', last_pull_at: last };
}

const clip = (value, max) => {
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

function registerOrganizerRoute(router, { db, isOrganizer }) {
  const seedReconcile = require('./seed-reconcile');
  pulseOf(db); // the site's start is stamped HERE, at registration, not at the first organizer request: the grace period counts from boot
  const only = (fields, allowed) => Object.keys(fields || {}).filter((f) => allowed.includes(f)).sort();

  router.get('/organizer', (req, res) => {
    if (!isOrganizer(req)) return res.status(403).json({ error: 'organizer_only' });
    const items = [];

    for (const b of db.prepare(`SELECT id, phase, type, name FROM bookings WHERE review_status = 'draft' AND retired_at IS NULL
      ORDER BY id LIMIT ${ORGANIZER_LIST_MAX}`).all()) {
      items.push({ kind: 'draft_booking', id: b.id, name: clip(b.name, LABEL_MAX), type: b.type, phase: b.phase });
    }

    // The trip file changed something a person edited (#382). A row the file DROPPED has no Approve (the plan route answers 409
    // for it and the booking one retires the row), so it stays on the Plan and Bookings pages.
    for (const r of db.prepare(`SELECT id, phase_id, text_en, text_he, seed_pending FROM phase_plan_items
      WHERE config_ref IS NOT NULL AND seed_pending IS NOT NULL AND COALESCE(seed_removed, 0) = 0 ORDER BY id LIMIT ${ORGANIZER_LIST_MAX}`).all()) {
      const fields = only(seedReconcile.flagView(r.seed_pending), seedReconcile.PLAN_FIELDS);
      if (fields.length) items.push({ kind: 'plan_change', target: 'item', id: r.id, phase_id: r.phase_id, label: clip(r.text_en || r.text_he, LABEL_MAX), fields });
    }
    for (const r of db.prepare(`SELECT id, name, seed_pending FROM bookings
      WHERE seed_key IS NOT NULL AND retired_at IS NULL AND seed_pending IS NOT NULL AND COALESCE(seed_removed, 0) = 0
      ORDER BY id LIMIT ${ORGANIZER_LIST_MAX}`).all()) {
      const fields = only(seedReconcile.flagView(r.seed_pending), seedReconcile.BOOKING_FIELDS);
      if (fields.length) items.push({ kind: 'plan_change', target: 'booking', id: r.id, label: clip(r.name, LABEL_MAX), fields });
    }

    // Addressed questions for the whole room, from the last 24 h, that the companion did not answer. An unaddressed row (Ask companion off) counts
    // only once the relay FORWARDED it (judge YES, quiet named: `local -> delivered`, D11) and nothing answered it: `unanswered` is a state only the
    // relay's moves can give such a row, so a message nobody forwarded (`local`) is never listed. A pending row past ten minutes
    // is read as `expired` here: the relay's sweep only runs when it calls in, which is exactly when it is not there.
    // Read-only: a GET never updates a row (an update would move the `chat` revision).
    const now = Date.now();
    const stale = new Date(now - PENDING_EXPIRES_MS).toISOString();
    const since = new Date(now - UNANSWERED_WINDOW_MS).toISOString();
    for (const m of db.prepare(`SELECT seq, author, text, relay_state, created_at FROM chat_messages
      WHERE author_kind = 'member' AND audience = 'all' AND conversation_id IS NULL AND created_at >= @since
        AND ((addressed = 1 AND (relay_state IN ('unanswered', 'expired') OR (relay_state = 'pending' AND created_at < @stale)))
          OR (addressed = 0 AND relay_state = 'unanswered'))
      ORDER BY seq DESC LIMIT ${ORGANIZER_LIST_MAX}`).all({ since, stale })) {
      items.push({ kind: 'unanswered', seq: m.seq, author: m.author, text: clip(m.text, TEXT_PREVIEW_MAX),
        state: m.relay_state === 'unanswered' ? 'unanswered' : 'expired', created_at: m.created_at });
    }

    res.json({ items, companion: companionStatus(pulseOf(db), now) });
  });
}

module.exports = {
  cleanMap, BOT_BEHAVIORS, resolveBotBehavior, registerOrganizerRoute, pulseOf, COMPANION_FRESH_MS, COMPANION_GRACE_MS, companionStatus, CHAT_MIGRATIONS, createSchema, registerRoutes, TEXT_MAX, COMPANION_TEXT_MAX, PENDING_MAX_BYTES, PENDING_MAX_HELD, PAGE_MAX, CHANGES_MAX, POST_LIMIT, inflightGate, UPLOAD_INFLIGHT_PER_MEMBER, UPLOAD_INFLIGHT_PER_SITE, sweepChat, sweepLocations, sweepUploads, sniffAttachment, cleanFilename, readLocation, ATTACHMENT_MAX_BYTES, ATTACHMENT_CLAIM_WINDOW_MS, ATTACHMENT_ORPHAN_AGE_MS, UPLOAD_UNCLAIMED_MAX, LOCATION_KEEP_MS,
};
