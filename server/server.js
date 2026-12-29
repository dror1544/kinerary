const express  = require('express');
const multer   = require('multer');
const fetch    = require('node-fetch');
const FormData = require('form-data');
const bcrypt   = require('bcryptjs');
const jwt      = require('jsonwebtoken');
const fs       = require('fs');
const path     = require('path');
const crypto   = require('crypto');
const Database = require('better-sqlite3');
const { OAuth2Client } = require('google-auth-library');
const livingJourney = require('./living-journey');
const documentGuard = require('./document-guard');
const { createTripEvents } = require('./trip-events');
const { createTripStructure } = require('./trip-structure');
const seedReconcile = require('./seed-reconcile');
const { createHotelPlaces } = require('./hotel-place');
const { createControlPlaneAuth } = require('./control-plane-auth');
const { NEED_TYPES, NEED_SEVERITIES, VISIBILITIES, normalizeSeverity, normalizeVisibility } = require('../shared/needs-schema');
const { AGENT_TONES, AGENT_GENDERS, PROACTIVE_KEYS, normalizeInstructionVisibility, normalizeTone, normalizeGender, normalizeOrganizers } = require('../shared/agent-schema');
const { repairDayStamp, stampRest } = require('../shared/day-stamp');
const { projectConfig, publicConfig, publicPart, featureEntries, makeFeatureOn, applyFeatureOverlay } = require('../shared/config-visibility');
const { createFeaturePush } = require('./feature-push');
const { publicUser } = require('./public-user');
const textRules = require('./text-rules');
const { readPhotoMeta, createPlaceLookup } = require('./photo-meta');
const { createPhotoGate, sniffImage, mimeOf } = require('./photo-strip');
const { rateLimitKey } = require('./client-address');
const { createFileTokens, createShareTokens } = require('./file-token');

const app = express();
// Default (100kb) is too small for /api/bookings/extract, which the browser
// calls with a base64-encoded PDF as the JSON body — base64 alone inflates a
// file ~33%, so even a modest few-MB confirmation PDF blew this immediately.
// Every other route's payloads are trivially small, so one shared limit is
// fine — no route needs its own override.
app.use(express.json({ limit: '30mb' }));

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 200 * 1024 * 1024 } });
// Nginx must never serve documents directly: unlike images/scripts, a PDF,
// DOCX, or Markdown file can contain confirmation numbers, passenger names,
// PINs, or other trip-private material. In Docker this is the read-only
// ./site mount; locally it resolves to the repository's site/ directory.
const SITE_DIR = process.env.SITE_DIR || path.join(__dirname, '..', 'site');
const CLASSIC_STATIC_FILES = new Map([
  ['/classic.html', 'classic.html'],
  ['/trivia.html', 'trivia.html'],
  ['/app.js', 'app.js'],
  ['/styles.css', 'styles.css'],
  ['/translations.js', 'translations.js'],
  ['/runtime-base.js', 'runtime-base.js'],
  ['/manifest.json', 'manifest.json'],
  ['/apple-wallet-badge.svg', 'apple-wallet-badge.svg'],
  ['/google-wallet-badge.svg', 'google-wallet-badge.svg'],
  ['/brand/favicon.svg', 'brand/favicon.svg'],
  ['/brand/kinerary-icon.svg', 'brand/kinerary-icon.svg'],
  ['/brand/logo.svg', 'brand/logo.svg'],
  ['/brand/logo-reversed.svg', 'brand/logo-reversed.svg'],
  ['/brand/mark.svg', 'brand/mark.svg'],
]);
for (const [route, relativeFile] of CLASSIC_STATIC_FILES) {
  app.get(route, (_req, res) => res.sendFile(path.join(SITE_DIR, relativeFile)));
}
// The root is the variant loader and Modern is a bundled SPA.  These routes
// are deliberately registered before API handlers but only match their exact
// static prefixes, so gateway-prefixed API traffic keeps reaching its routes.
app.get('/', (_req, res) => res.sendFile(path.join(SITE_DIR, 'index.html')));
app.use('/modern', express.static(path.join(SITE_DIR, 'modern'), { index: 'index.html' }));

const IMMICH_URL    = (process.env.IMMICH_URL || '').replace(/\/$/, '');
const IMMICH_KEY    = process.env.IMMICH_API_KEY || '';
const JWT_SECRET    = process.env.JWT_SECRET || 'trip-dev-secret-change-me';
// Signed, short-lived photo-file links (server/file-token.js) — keyed from JWT_SECRET.
const fileTokens = createFileTokens(JWT_SECRET);
// Non-expiring capability links for /photo/:id (server/file-token.js), a different label.
const shareTokens = createShareTokens(JWT_SECRET);
const HERMES_KEY    = process.env.HERMES_API_KEY || '';
// Optional shared onboarding password for a fresh DB's seeded users. Leave
// unset in production once Telegram/Google login is live — each participant
// then gets an independent random password instead of one shared, guessable
// default (see initData()).
const SEED_PASSWORD = process.env.SEED_PASSWORD || '';
const AGENT_USER    = { username: 'hermes', name: 'Hermes', family: 'system', isAgent: true };

// Constant-time comparison for a caller-supplied secret against a configured
// one (#184). Plain `===` on the raw strings leaks a timing signal proportional
// to how many leading bytes match, and crypto.timingSafeEqual() throws outright
// on a length mismatch — which itself would leak the real key's length unless
// every caller handled that branch identically. Hashing both sides to a fixed
// 32-byte SHA-256 digest first sidesteps both: the digests being compared are
// always the same length regardless of what the caller sent, so
// timingSafeEqual() never throws and the comparison's cost is the same
// whether the supplied value is empty, too short, too long, or byte-for-byte
// wrong. `expected` empty means the feature is unconfigured — refuse without
// ever touching the (irrelevant) supplied value's content.
function timingSafeKeyMatch(supplied, expected) {
  if (!expected) return false;
  const suppliedStr = typeof supplied === 'string' ? supplied : '';
  const suppliedDigest = crypto.createHash('sha256').update(suppliedStr).digest();
  const expectedDigest = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(suppliedDigest, expectedDigest);
}

// Optional: "Sign in with Google" as an alternate login method bound to an
// already-predefined user (see /api/auth/google-link). Unset → feature is
// simply absent; the site still works password-only.
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';
const googleClient = GOOGLE_CLIENT_ID ? new OAuth2Client(GOOGLE_CLIENT_ID) : null;

// Telegram Login is verified server-side and additionally bound to live
// membership in the configured trip group. No bot secret reaches the browser.
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
// Mutable: Telegram gives a bot no way to create or discover a group on its
// own (confirmed against the Bot API docs — no such method exists), so the
// chat_id can't be known at deploy time the way the token/username can. See
// POST /api/agent/telegram-group, the one runtime writer of this value.
let TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID || '';
const TELEGRAM_API_BASE_URL = (process.env.TELEGRAM_API_BASE_URL || 'https://api.telegram.org').replace(/\/$/, '');
const TELEGRAM_AUTH_MAX_AGE_SECONDS = Number(process.env.TELEGRAM_AUTH_MAX_AGE_SECONDS || 86400);
// Public @handle only — never the token. Safe to serve pre-auth so the login
// screen knows which widget to render.
const TELEGRAM_BOT_USERNAME = process.env.TELEGRAM_BOT_USERNAME || '';
const telegramEnabled = () => Boolean(TELEGRAM_BOT_TOKEN && TELEGRAM_CHAT_ID);
function verifyTelegramLogin(payload) {
  const { hash, ...fields } = payload || {};
  if (!hash || !fields.id || !fields.auth_date) return false;
  const now = Math.floor(Date.now() / 1000), authDate = Number(fields.auth_date);
  if (!Number.isSafeInteger(authDate) || authDate > now + 60 || now - authDate > TELEGRAM_AUTH_MAX_AGE_SECONDS) return false;
  const check = Object.keys(fields).sort().map(k => `${k}=${fields[k]}`).join('\n');
  const secret = crypto.createHash('sha256').update(TELEGRAM_BOT_TOKEN).digest();
  const expected = crypto.createHmac('sha256', secret).update(check).digest('hex');
  return hash.length === expected.length && crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(expected));
}
async function telegramChatMemberStatus(chatId, userId) {
  const url = `${TELEGRAM_API_BASE_URL}/bot${TELEGRAM_BOT_TOKEN}/getChatMember?chat_id=${encodeURIComponent(chatId)}&user_id=${encodeURIComponent(userId)}`;
  return fetch(url).then(r => r.json());
}
function isActiveMemberReply(reply) {
  const status = reply?.result?.status;
  return reply?.ok && ['creator', 'administrator', 'member', 'restricted'].includes(status) && !(status === 'restricted' && reply.result?.is_member === false);
}
async function telegramActiveMember(userId) {
  return isActiveMemberReply(await telegramChatMemberStatus(TELEGRAM_CHAT_ID, userId));
}
async function verifyGoogleToken(idToken) {
  const ticket = await googleClient.verifyIdToken({ idToken, audience: GOOGLE_CLIENT_ID });
  return ticket.getPayload(); // { sub, email, ... }
}

const DATA_DIR    = process.env.DATA_DIR || '/app/data';
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
const CONF_DIR    = path.join(DATA_DIR, 'confirmations');
const MEDIA_DIR   = process.env.MEDIA_DIR || path.join(DATA_DIR, 'media');
const STATIC_CONFIRMATIONS_DIR = path.join(SITE_DIR, 'confirmations');
// Not under DATA_DIR: nginx serves this directory as static content directly
// (docker-compose mounts ./site/avatars to /app/avatars here), so it has to
// live where the web server can reach it, not in the app's private data
// volume. Overridable so tests don't write into the real checked-out dir.
const AVATARS_DIR = process.env.AVATARS_DIR || path.join(__dirname, 'avatars');
// Where systemd's EnvironmentFile= points in production (one level above
// server/, alongside docker-compose.yml). Overridable so tests don't write
// into the real checked-out .env. The only value ever written back here is
// TELEGRAM_CHAT_ID (see POST /api/agent/telegram-group) — every other secret
// stays operator-set, deploy-time only.
const ENV_FILE = process.env.ENV_FILE_PATH || path.join(__dirname, '..', '.env');
function persistEnvVar(key, value) {
  let content = '';
  try { content = fs.readFileSync(ENV_FILE, 'utf8'); } catch { /* no .env yet — fine, we're creating it */ }
  const line = `${key}=${value}`;
  const pattern = new RegExp(`^${key}=.*$`, 'm');
  content = pattern.test(content) ? content.replace(pattern, line) : content.replace(/\n?$/, '\n') + line + '\n';
  fs.writeFileSync(ENV_FILE, content.replace(/^\n/, ''));
}
const USERS_FILE  = path.join(DATA_DIR, 'users.json');
const RATINGS_FILE = path.join(DATA_DIR, 'ratings.json');
const PHOTOS_FILE  = path.join(DATA_DIR, 'photos.json');
const DB_FILE      = path.join(DATA_DIR, 'trip.db');

[DATA_DIR, UPLOADS_DIR, CONF_DIR, MEDIA_DIR].forEach(d => { if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true }); });

// ── TRIP CONFIG ───────────────────────────────────────────────────────────────
const TRIP_DIR = process.env.TRIP_DIR || path.join(__dirname, '..', 'trip');
let TRIP_CONFIG = {};
let TRIP_CONFIG_RAW = null;
try {
  TRIP_CONFIG_RAW = fs.readFileSync(path.join(TRIP_DIR, 'trip.config.json'), 'utf8');
  TRIP_CONFIG = JSON.parse(TRIP_CONFIG_RAW);
  console.log(`Loaded trip config: ${TRIP_CONFIG.meta?.title || '(untitled)'}`);
} catch (e) { console.error('trip.config.json not found:', e.message); }

// Per-trip feature switches (issue #567 S2): the control plane writes a `features`
// block into trip.config.json at provision and at rollout. THIS is the one place the
// raw block is read; every server-side gate asks `featureOn('<name>')`, which is on
// only for a name the registry (shared/feature-switches.js) holds whose value in the
// file is the literal `true`. Never read the raw block anywhere else — that
// would skip the registry check. The site reads the file once at boot. A running site is
// told a change by the control plane instead (docs/specs/sprint-9/567-feature-switches.md S3,
// server/feature-push.js): the last value it was PUSHED is kept in this site's own SQLite and
// wins over the file, for `featureOn` and for the `features` node GET /api/config serves. A
// trip with no pushed value (never pushed, or a standalone site with no control-plane
// identity) is answered by the file alone, as before.
const featurePush = createFeaturePush({ log: console });
const FEATURES_IN_FILE = TRIP_CONFIG.features;
const featureOn = makeFeatureOn(FEATURES_IN_FILE, console, undefined, featurePush.read);
// What is served as `features` is the file's block with the pushed values laid over it, BEFORE the
// allow-list (sanitizeConfig stays an allow-list; the node's closed set and memberVisible rule decide
// what a member is told). Applied in the two places that serve the effective config.
const withPushedFeatures = (cfg) => applyFeatureOverlay(cfg, featurePush.snapshot());
// #699 S2: with the switch `photo_library` on, this trip's photos reach the owner's photo library through the control plane (the
// poller holds the credential; server/photo-library.js is the site's half) and the site's own IMMICH_* path does NOT run for it:
// one upload, never two. With it off nothing below changes. Every call to Immich in this file is behind `!photoLibraryOn()`.
const photoLibraryOn = () => featureOn('photo_library');

// Diagnostic only — malformed needs entries are logged, never fatal, so a
// typo in one participant's config can't take the whole trip site down.
// Also collected into CONFIG_WARNINGS (exposed via GET /api/config/warnings)
// since console.warn alone goes to a log nobody reads on a family's hosted box.
// Note: warning objects deliberately omit `type` — GET /api/config/warnings
// is authRequired but not organizer-scoped, so a malformed medical/allergy
// need must not leak its category through this side door around the
// visibility rule below. `severity` alone doesn't identify the category.
const CONFIG_WARNINGS = [];
// Two audiences, two levels of detail. The server log is organizer-only by
// definition (you need shell on the box to read it), so it gets the offending
// value verbatim — that's what makes a typo findable. The API response does
// not: it is authRequired but NOT organizer-scoped, so every authed kid can
// read it. Echoing a bad type there would defeat the visibility rule below,
// since "medicl" identifies the category just as well as "medical" does.
const redact = (label, value, note) => ({
  log:  `${label} "${value}"${note ? ` ${note}` : ''}`,
  api:  `${label} (value withheld — check the server log)${note ? ` ${note}` : ''}`,
});
(TRIP_CONFIG.participants || []).forEach((p, participantIndex) => {
  (p.needs || []).forEach(n => {
    const issues = [];
    if (!NEED_TYPES.includes(n.type)) issues.push(redact('unknown type', n.type));
    if (!NEED_SEVERITIES.includes(n.severity)) issues.push(redact('unknown severity', n.severity, '(treated as critical)'));
    if (n.visibility !== undefined && !VISIBILITIES.includes(n.visibility)) issues.push(redact('unknown visibility', n.visibility, '(treated as organizer-only)'));
    if (!n.text?.he || !n.text?.en) issues.push({ log: 'missing bilingual text', api: 'missing bilingual text' });
    for (const issue of issues) {
      console.warn(`trip.config.json: participant "${p.username}" need — ${issue.log}`);
      // Normalized, not raw. A valid severity is safe to return — it says how
      // urgent, never what category — but the raw field is whatever the config
      // author typed, and "crticial" is a config value like any other. The
      // invariant this endpoint holds is simply: no raw config values, ever.
      // Identify the entry by its array index, never its configured username.
      CONFIG_WARNINGS.push({ scope: 'participant', participantIndex, severity: normalizeSeverity(n.severity), issue: issue.api });
    }
  });
});

// Same diagnostic treatment for the `agent` block. Note what is deliberately
// NOT reported: the instruction text itself, and which instructions resolved
// to organizer-only. /api/config/warnings is authRequired but not
// organizer-scoped, so echoing either would route sensitive standing
// instructions straight around the visibility filter below. Index only.
(() => {
  const a = TRIP_CONFIG.agent;
  if (!a) return;
  const issues = [];
  if (!a.name) issues.push('missing name (the family has nothing to call the bot)');
  // Blanket rule, applied even to fields that look harmless: NO raw
  // trip.config.json value reaches this endpoint. Judging each field on its
  // merits is how the first three leaks happened — a "cosmetic" tone still
  // echoed a string an author chose, and the exemption list has to be
  // re-audited every time a field is added. One invariant is checkable at a
  // glance; five exceptions are not. The server log keeps every value.
  if (a.tone !== undefined && !AGENT_TONES.includes(a.tone)) issues.push(redact('unknown tone', a.tone, '(treated as warm)'));
  if (a.gender !== undefined && !AGENT_GENDERS.includes(a.gender)) issues.push(redact('unknown gender', a.gender, '(treated as neutral)'));
  for (const org of normalizeOrganizers(a)) {
    if (!(TRIP_CONFIG.participants || []).some(p => p.username === org)) {
      issues.push(redact('agent.organizer(s)', org, 'is not a known participant username'));
    }
  }
  for (const key of Object.keys(a.proactive || {})) {
    if (!PROACTIVE_KEYS.includes(key)) issues.push(redact('unknown proactive key', key, '(ignored)'));
  }
  // Standing instructions are the sensitive half — index and problem only,
  // never the text and never the resolved visibility.
  (a.standing_instructions || []).forEach((ins, i) => {
    if (ins.visibility !== undefined && !VISIBILITIES.includes(ins.visibility)) {
      issues.push(redact(`standing_instructions[${i}]: unknown visibility`, ins.visibility, '(treated as organizer-only)'));
    }
    if (!ins.text?.he || !ins.text?.en) {
      const m = `standing_instructions[${i}]: missing bilingual text`;
      issues.push({ log: m, api: m });
    }
  });
  for (const issue of issues) {
    console.warn(`trip.config.json: agent — ${issue.log}`);
    CONFIG_WARNINGS.push({ scope: 'agent', issue: issue.api });
  }
})();

// ── DATABASE INIT ─────────────────────────────────────────────────────────────
const db = new Database(DB_FILE);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    username TEXT PRIMARY KEY,
    name     TEXT NOT NULL,
    age      INTEGER,
    family   TEXT,
    color    TEXT,
    password TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS ratings (
    venue    TEXT NOT NULL,
    username TEXT NOT NULL,
    stars    INTEGER NOT NULL CHECK(stars BETWEEN 1 AND 5),
    PRIMARY KEY (venue, username)
  );

  CREATE TABLE IF NOT EXISTS photos (
    id            TEXT PRIMARY KEY,
    filename      TEXT NOT NULL,
    original_name TEXT,
    phase         TEXT,
    caption       TEXT,
    username      TEXT NOT NULL,
    uploaded_at   TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS venue_comments (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    venue      TEXT NOT NULL,
    username   TEXT NOT NULL,
    body       TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS rsvps (
    activity   TEXT NOT NULL,
    username   TEXT NOT NULL,
    status     TEXT NOT NULL CHECK(status IN ('yes','no','maybe')),
    note       TEXT,
    updated_at TEXT DEFAULT (datetime('now')),
    PRIMARY KEY (activity, username)
  );

  CREATE TABLE IF NOT EXISTS photo_reactions (
    photo_id   TEXT NOT NULL,
    username   TEXT NOT NULL,
    emoji      TEXT NOT NULL,
    PRIMARY KEY (photo_id, username, emoji)
  );

  CREATE TABLE IF NOT EXISTS photo_comments (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    photo_id   TEXT NOT NULL,
    username   TEXT NOT NULL,
    body       TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS task_done (
    task_id TEXT PRIMARY KEY,
    done_by TEXT NOT NULL,
    done_at TEXT DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS lost_found (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    name       TEXT NOT NULL,
    phone      TEXT,
    item       TEXT NOT NULL,
    location   TEXT,
    resolved   INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS budget_items (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    phase       TEXT NOT NULL,
    category    TEXT NOT NULL,
    description TEXT NOT NULL,
    amount      REAL NOT NULL DEFAULT 0,
    is_estimate INTEGER DEFAULT 0,
    seed_key    TEXT UNIQUE,
    created_by  TEXT,
    created_at  TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS trivia_scores (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    game_id    TEXT NOT NULL,
    username   TEXT NOT NULL,
    name       TEXT NOT NULL,
    family     TEXT,
    rank       INTEGER,
    score      INTEGER,
    played_at  TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS bookings (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    phase        TEXT NOT NULL,
    type         TEXT NOT NULL CHECK(type IN (${textRules.BOOKING_TYPES.map(t => `'${t}'`).join(',')})),
    name         TEXT NOT NULL,
    date_from    TEXT,
    date_to      TEXT,
    passengers   TEXT,
    confirmation TEXT,
    pin          TEXT,
    notes        TEXT,
    cost         REAL DEFAULT 0,
    conf_file    TEXT,
    seed_key     TEXT UNIQUE,
    created_by   TEXT NOT NULL DEFAULT 'seed',
    created_at   TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS trip_config_versions (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    version    INTEGER NOT NULL UNIQUE,
    content    TEXT NOT NULL,
    hash       TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now'))
  );
`);
// Extraction creates a private organizer draft first. Existing installations
// need additive migrations because CREATE TABLE IF NOT EXISTS does not change
// their bookings table.
for (const [col, decl] of [
  ['review_status', "TEXT NOT NULL DEFAULT 'approved'"],
  // #382 — a re-provision's corrections reach a seeded booking (server/seed-reconcile.js).
  // seed_hash: the values the row was last taken from bookings.json with; a row whose
  // current values differ from it has been edited on the site. NULL on every row
  // written before this existed ("cannot be proven unedited").
  ['seed_hash', 'TEXT'],
  // Set when the file stopped listing an unedited row: hidden from every tab, kept in the table
  // (review_status is set to 'retired' beside it, so every reader that already
  // asks for 'approved' skips the row without being told about this column).
  ['retired_at', 'TEXT'],
  // The file's newer values for an edited row, as JSON {hash, changed:{field:value}} — what the
  // organizer is asked to keep or replace. seed_removed: the file dropped an edited row.
  // seed_ack: the file version the organizer chose to ignore ("keep mine").
  ['seed_pending', 'TEXT'],
  ['seed_removed', 'INTEGER NOT NULL DEFAULT 0'],
  ['seed_ack', 'TEXT'],
]) {
  try { db.exec(`ALTER TABLE bookings ADD COLUMN ${col} ${decl}`); } catch {}
}

// Issue #173: budget_items had no owner column at all, so PATCH/DELETE could
// only ever be all-or-nothing (authRequired) rather than row-scoped. NULL —
// not a sentinel string — is deliberate: every row that predates this column
// (seeded at boot, or written by an already-deployed server) has no creator
// to attribute, and NULL is exactly what "nobody recorded" should mean. No
// backfill is possible or attempted; the row-ownership check below treats a
// NULL created_by as organizer/agent-only rather than everyone's or nobody's.
for (const [col, decl] of [
  ['created_by', 'TEXT'],
]) {
  try { db.exec(`ALTER TABLE budget_items ADD COLUMN ${col} ${decl}`); } catch {}
}

// ── TRIP CONFIG VERSIONING ────────────────────────────────────────────────────
// Snapshots trip.config.json into trip_config_versions whenever its content
// changes from the last stored version. Runs once at boot; no write API for
// trip.config.json exists, so a boot-time diff against the last snapshot is
// the change-detection point. Retains every prior version for future diffing.
try {
  if (TRIP_CONFIG_RAW !== null) {
    const hash = crypto.createHash('sha256').update(TRIP_CONFIG_RAW).digest('hex');
    const latest = db.prepare('SELECT hash, version FROM trip_config_versions ORDER BY version DESC LIMIT 1').get();
    if (!latest || latest.hash !== hash) {
      const nextVersion = (latest?.version || 0) + 1;
      db.prepare('INSERT INTO trip_config_versions (version, content, hash) VALUES (?, ?, ?)')
        .run(nextVersion, TRIP_CONFIG_RAW, hash);
      console.log(`Stored trip config version ${nextVersion}`);
    }
  }
} catch (e) { console.error('trip config version snapshot failed:', e.message); }

// ── USER SEED DATA ────────────────────────────────────────────────────────────
// The name photos saved from the group for someone who is not a participant are stored under (trip photos and moments, Part B). It
// is RESERVED: no participant may have it, however the participant is created (the agent's add-participant route, the trip file's
// own list, the old users.json), because the account that held it would own every guest photo.
const GUEST_USERNAME = '_guest';
const SEED_USERS = (TRIP_CONFIG.participants || []).filter((p) => {
  if (p && p.username === GUEST_USERNAME) {
    console.error(`trip.config.json: participant username "${GUEST_USERNAME}" is reserved for guests' photos; that entry is skipped`);
    return false;
  }
  return true;
}).map(p => ({
  username: p.username, name: p.name, name_en: p.name_en,
  telegram_id: p.telegram_id ? String(p.telegram_id) : null,
  // A Telegram id the person CLAIMED from the group (x-telegram-identity-link): attribution only, never a login key (D9).
  telegram_claim_id: p.telegram_claim_id ? String(p.telegram_claim_id) : null,
  age: p.age, family: p.family, color: p.color,
}));

// ── SCHEMA MIGRATIONS ─────────────────────────────────────────────────────────
try { db.exec('ALTER TABLE photos ADD COLUMN immich_id TEXT'); } catch {}
// The member a photo is FOR when the agent key saved it with `uploaded_for` while the album switch was off (the row is then the agent's):
// whose choice about the place applies. NULL = the row's own username.
try { db.exec('ALTER TABLE photos ADD COLUMN privacy_owner TEXT'); } catch {}
// Where a photo came from: 'site' (the album's own upload), 'chat' (saved from the trip's group) or 'connector' (a member's Claude or
// ChatGPT upload page). Nullable: a photo from before this column reads as 'site'.
try { db.exec('ALTER TABLE photos ADD COLUMN source TEXT'); } catch (err) {
  // Only "already there" is fine; anything else is a real fault and stops the boot.
  if (!/duplicate column name/i.test(String(err && err.message))) throw err;
}
// The relay's idempotency key for a photo saved from the trip's group (chat id + message id; trip photos and moments, Part B): a
// retry after a timeout, or an edited message, finds the photo it already saved instead of saving it twice. Nullable.
try { db.exec('ALTER TABLE photos ADD COLUMN source_ref TEXT'); } catch (err) {
  if (!/duplicate column name/i.test(String(err && err.message))) throw err;
}
try { db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_photos_source_ref ON photos(source_ref) WHERE source_ref IS NOT NULL'); } catch {}
// Who sent a WhatsApp group photo the control plane could not credit to a member (x-whatsapp-photo-senders). `sender_ref` is the relay's
// stable anonymous id for the sender. The display name and the number are kept ONLY until an organizer identifies the sender (assign or
// "not a member"), then erased; the id stays so the sender's later photos are credited the same way. Organizer routes alone read them.
try { db.exec('ALTER TABLE photos ADD COLUMN sender_ref TEXT'); } catch (err) {
  if (!/duplicate column name/i.test(String(err && err.message))) throw err;
}
// Where a photo was taken, when the member shared their location with the message that carried it (web chat photos): kept on the photo
// for the memory album later, and NEVER in any member route (GET /api/photos names its fields).
for (const column of ['lat REAL', 'lng REAL', 'taken_at TEXT', 'place TEXT', 'content_sha256 TEXT', 'exif_checked_at TEXT', 'place_source TEXT']) {
  try { db.exec(`ALTER TABLE photos ADD COLUMN ${column}`); } catch (err) {
    if (!/duplicate column name/i.test(String(err && err.message))) throw err;
  }
}
try { db.exec('CREATE INDEX IF NOT EXISTS idx_photos_content_sha256 ON photos(content_sha256) WHERE content_sha256 IS NOT NULL'); } catch {}
// What the owner changed about the trip from the dashboard (x-dashboard-user-pages S4): one row, applied over the trip file's own values
// in memory, at boot and when the control plane sends a change. Nothing here rewrites the file: a re-provision that renders the file
// again cannot undo an edit (the row wins at every boot), and no live site is stopped to write one. One thing does touch the file: the
// site's own `persistConfigChange` (it writes the in-memory config when a participant is written) carries the current name with it,
// which is harmless because the row says the same. The file's ORIGINAL name and English name are kept in this row (`original_*`), so
// an edit can always be undone. Today the name only; the dates follow in later slices.
db.exec(`CREATE TABLE IF NOT EXISTS trip_details (
  id                INTEGER PRIMARY KEY CHECK (id = 1),
  title             TEXT,
  updated_at        TEXT NOT NULL,
  updated_by        TEXT,
  original_title    TEXT,
  original_title_en TEXT
)`);
function applyTripDetails() {
  const row = db.prepare('SELECT title FROM trip_details WHERE id = 1').get();
  if (!row || !row.title) return;
  if (!TRIP_CONFIG.meta || typeof TRIP_CONFIG.meta !== 'object') TRIP_CONFIG.meta = {};
  // The name is one string from the dashboard, so both languages show it: leaving the other language's old title would show the
  // family a name nobody chose.
  TRIP_CONFIG.meta.title = row.title;
  TRIP_CONFIG.meta.title_en = row.title;
}
applyTripDetails();
db.exec(`CREATE TABLE IF NOT EXISTS whatsapp_senders (
  sender_ref  TEXT PRIMARY KEY,
  name        TEXT,
  phone       TEXT,
  username    TEXT,
  ignored     INTEGER NOT NULL DEFAULT 0,
  first_seen  TEXT NOT NULL,
  last_seen   TEXT NOT NULL,
  assigned_by TEXT,
  assigned_at TEXT
)`);
// THE SITE'S READ-ONLY MIRROR OF THE CONTROL PLANE'S IDENTITY RECORD (single-message-identity project, PR 5; spec section 5). One row per
// (channel, sender key): who the control plane says the sender is, as a roster username, with its times. Written ONLY by
// `PUT /api/internal/control-plane/identities` (the exchange key, below), replaced whole each time; READ ONLY BY THE PHOTO ROUTE (`mirroredSenderDecision`,
// PR 6a), and only while `single_identity` AND `single_identity_read` are on; the bot and the web chat read it in PR 6b.
// The sender key is the raw channel id (a Telegram id, or the relay's keyed `wa_` / `webu_` hash): it never leaves this table, and no route
// serves it. Additive, like `whatsapp_senders`: nothing here changes while the trip's `single_identity` switch is off.
db.exec(`CREATE TABLE IF NOT EXISTS identity_mirror (
  channel       TEXT NOT NULL CHECK (channel IN ('telegram', 'whatsapp', 'web')),
  sender_key    TEXT NOT NULL,
  username      TEXT,
  state         TEXT NOT NULL CHECK (state IN ('seen', 'left', 'ignored')),
  first_seen    TEXT NOT NULL,
  last_seen     TEXT NOT NULL,
  last_photo_at TEXT,
  decided_by    TEXT CHECK (decided_by IS NULL OR decided_by IN ('organizer', 'self', 'system', 'site')),
  updated_at    TEXT NOT NULL,
  PRIMARY KEY (channel, sender_key)
)`);
// The reserved "best photo" mark (#699 P3): 0 or 1, who set it and when. A person sets it today (PUT /api/photos/:id/best); the
// AI selector, when there is one, writes the same columns.
for (const statement of [
  'ALTER TABLE photos ADD COLUMN best INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE photos ADD COLUMN best_by TEXT',
  'ALTER TABLE photos ADD COLUMN best_at TEXT',
]) {
  try { db.exec(statement); } catch (err) {
    if (!/duplicate column name/i.test(String(err && err.message))) throw err;
  }
}
try { db.exec('ALTER TABLE users ADD COLUMN name_en TEXT'); } catch {}
try { db.exec('ALTER TABLE users ADD COLUMN avatar_file TEXT'); } catch {}
try { db.exec('ALTER TABLE bookings ADD COLUMN apple_wallet_url TEXT'); } catch {}
try { db.exec('ALTER TABLE bookings ADD COLUMN google_wallet_url TEXT'); } catch {}
try { db.exec('ALTER TABLE bookings ADD COLUMN location_url TEXT'); } catch {}
try { db.exec('ALTER TABLE bookings ADD COLUMN pkpass_file TEXT'); } catch {}
try { db.exec('ALTER TABLE users ADD COLUMN google_sub TEXT'); } catch {}
try { db.exec('ALTER TABLE users ADD COLUMN google_email TEXT'); } catch {}
try { db.exec('ALTER TABLE users ADD COLUMN google_picture TEXT'); } catch {}
try { db.exec('ALTER TABLE users ADD COLUMN telegram_id TEXT'); } catch {}
try { db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_telegram_id ON users(telegram_id) WHERE telegram_id IS NOT NULL'); } catch {}
// A Telegram id a group member CLAIMED themselves (x-telegram-identity-link). A different column from `telegram_id` on purpose: `telegram_id`
// is a LOGIN key (POST /api/auth/telegram-login), and a self-made claim grants no sign-in (D9). This one is read only for photo attribution,
// the roster's `telegramLinked` and the relay's list of who is a participant; telegram-login never looks at it.
try { db.exec('ALTER TABLE users ADD COLUMN telegram_claim_id TEXT'); } catch {}
try { db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_telegram_claim_id ON users(telegram_claim_id) WHERE telegram_claim_id IS NOT NULL'); } catch {}
// #279: DELETE /api/agent/participants/:username revokes access (scrambles
// the password, clears telegram_id) but never deletes the users row —
// photos/bookings/ratings reference the username by text, so a hard delete
// would orphan that history. Without a marker, that left nothing to stop a
// later reset-password from handing the same row a fresh working password,
// exactly as if the delete had never happened. NULL means "never removed";
// set once, at delete time, and never cleared — removal is permanent short
// of re-provisioning under a fresh username, not something this column is
// meant to undo.
try { db.exec('ALTER TABLE users ADD COLUMN removed_at TEXT'); } catch {}
// A person's choice about the place their photos carry: NULL or 1 shares it (the default), 0 keeps every photo of theirs without one.
try { db.exec('ALTER TABLE users ADD COLUMN share_photo_location INTEGER'); } catch {}
// When the person last signed in on this site (an ISO time), for the organizer dashboard's People list
// (docs/specs/sprint-9/x-dashboard-people-and-status.md, P2). Additive: NULL until their next login after this release. Written by
// controlPlaneAuth.recordLogin (a login) and recordSeen (any verified request), at most once an hour per person, and by the boot backfill
// (server/last-seen-backfill.js) only where it is NULL; never served to a user (getUser and the login responses drop it).
try { db.exec('ALTER TABLE users ADD COLUMN last_login_at TEXT'); } catch {}
try { db.exec(`CREATE TABLE IF NOT EXISTS phase_plan_items (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  phase_id     TEXT NOT NULL,
  date         TEXT,
  time         TEXT,
  text_he      TEXT NOT NULL,
  text_en      TEXT,
  location_url TEXT,
  booking_id   INTEGER,
  status       TEXT DEFAULT 'confirmed',
  sort_order   REAL DEFAULT 0,
  created_by   TEXT NOT NULL DEFAULT 'agent',
  created_at   TEXT DEFAULT (datetime('now')),
  CHECK (status IN ('confirmed','needs_review'))
)`); } catch {}
// Additive columns for AI enrichment and flexible time. CREATE TABLE IF NOT
// EXISTS above is a no-op on a database that already has the table, so new
// columns have to be added separately — each guarded, since ALTER TABLE ADD
// COLUMN throws once the column exists and there's no IF NOT EXISTS for it.
for (const [col, decl] of [
  ['waze_url',          'TEXT'],
  ['website_url',       'TEXT'],
  ['ticket_url',        'TEXT'],
  ['enrichment_status', "TEXT DEFAULT 'none'"],
  ['enriched_at',       'TEXT'],
  ['enrich_attempts',   'INTEGER DEFAULT 0'],
  ['enrichment_values', "TEXT DEFAULT '{}'"],
  ['enrichment_generation', 'INTEGER DEFAULT 0'],
  // Minutes-since-midnight, derived from `time` on write. `time` may hold a
  // rough token ("morning"), which would otherwise sort lexically — "afternoon"
  // before "morning" before "noon" — so ordering uses this instead.
  ['time_sort',         'INTEGER'],
  // Identifies the config day item this row was promoted from, so promoting
  // twice can't duplicate the schedule.
  ['config_ref',        'TEXT'],
  // A compatibility-only identity for the Modern itinerary projection. It is
  // intentionally distinct from config_ref, whose contract is config import.
  ['itinerary_item_uid','TEXT'],
  // Ticketing state. needs_tickets/advance_booking come from enrichment;
  // booking_id (above) is set by deterministic matching against real bookings,
  // never by the model — "is this paid for" is a fact, not a judgment call.
  ['needs_tickets',     'INTEGER'],
  ['advance_booking',   'INTEGER'],
  // A promoted config item may name several places, each separately linked
  // ("Podmore, Foodland Farms, ABC Store…"). The four url columns can only
  // describe ONE place, so the rest are kept here as [{label,url}] — stripping
  // them lost real navigation the organizer had already written.
  ['extra_links',       'TEXT'],
  // Moving a day invalidates what its items SAY. "Tomorrow we climb Diamond
  // Head" on the day before, "unlike Thursday, this beach is calm" — none of
  // that survives a swap, and nothing on the moved day reveals it. A review
  // pass rewrites those, and the superseded wording is kept here so the site
  // can show it struck through: an organizer must be able to see that a
  // sentence they wrote was changed, and what it used to say.
  ['text_he_prev',      'TEXT'],
  ['text_en_prev',      'TEXT'],
  ['correction_note',   'TEXT'],
  ['corrected_at',      'TEXT'],
  // Separate from enrichment_status — that queue is about links, this one is
  // about wording that a date change made wrong.
  ['review_status',     "TEXT DEFAULT 'none'"],
  ['review_attempts',   'INTEGER DEFAULT 0'],
  // #382 — see the bookings columns of the same names. config_hash is the hash of the values
  // the config last gave this row; a row that differs from it was edited.
  ['config_hash',       'TEXT'],
  ['seed_pending',      'TEXT'],
  ['seed_removed',      'INTEGER NOT NULL DEFAULT 0'],
  ['seed_ack',          'TEXT'],
  // #550 — the organizer's "keep both" for same-time plan items: [{uid,date,time,other_time}], carried
  // through the Classic <-> itinerary projection like every other item field (never served).
  ['keep_both_with',    'TEXT'],
]) {
  try { db.exec(`ALTER TABLE phase_plan_items ADD COLUMN ${col} ${decl}`); } catch {}
}
// #382: what the reconcile last saw of the config's day items (digest), so a write the site made
// itself is not mistaken for a re-provision. Additive; a trip that never sets SEED_RECONCILE never fills it
// except through a site-side config write.
try { db.exec('CREATE TABLE IF NOT EXISTS seed_reconcile_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)'); } catch {}
try { db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_plan_config_ref ON phase_plan_items(config_ref) WHERE config_ref IS NOT NULL'); } catch {}
try { db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_plan_itinerary_item_uid ON phase_plan_items(itinerary_item_uid) WHERE itinerary_item_uid IS NOT NULL'); } catch {}
// A day's headline ("Thu 13/8 — Diamond Head + Waikiki") says what the day IS;
// grouping items by date alone loses it. Kept per (phase, date) rather than on
// each item so it can't drift between rows of the same day.
try { db.exec(`CREATE TABLE IF NOT EXISTS phase_plan_days (
  phase_id          TEXT NOT NULL,
  date              TEXT NOT NULL,
  label_he          TEXT,
  label_en          TEXT,
  enrichment_status TEXT DEFAULT 'none',
  enrich_attempts   INTEGER DEFAULT 0,
  enriched_at       TEXT,
  PRIMARY KEY (phase_id, date)
)`); } catch {}
// Same story as the items above: a headline routinely names its own date
// ("Thu 13/8 — Diamond Head"), so moving it verbatim leaves the day announcing
// the wrong one. The superseded label is kept for the struck-through display.
for (const [col, decl] of [
  ['label_he_prev',    'TEXT'],
  ['label_en_prev',    'TEXT'],
  ['correction_note',  'TEXT'],
  ['corrected_at',     'TEXT'],
  ['review_status',    "TEXT DEFAULT 'none'"],
  ['review_attempts',  'INTEGER DEFAULT 0'],
  // Lets compatibility reconciliation delete only rows it previously wrote.
  ['itinerary_day_key','TEXT'],
]) {
  try { db.exec(`ALTER TABLE phase_plan_days ADD COLUMN ${col} ${decl}`); } catch {}
}
try { db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_plan_itinerary_day_key ON phase_plan_days(itinerary_day_key) WHERE itinerary_day_key IS NOT NULL'); } catch {}
try { db.exec(`CREATE INDEX IF NOT EXISTS idx_plan_enrich ON phase_plan_items(enrichment_status)`); } catch {}
// GET filters by phase_id on every page load and joinBooking() looks up
// booking_id per row; neither had an index.
try { db.exec(`CREATE INDEX IF NOT EXISTS idx_plan_phase   ON phase_plan_items(phase_id)`); } catch {}
try { db.exec(`CREATE INDEX IF NOT EXISTS idx_plan_booking ON phase_plan_items(booking_id)`); } catch {}
// Records which bookings the one-off import already consumed. Kept separate
// from phase_plan_items so that deleting an imported item is permanent —
// inferring "already imported" from a surviving row resurrected every deletion.
try { db.exec(`CREATE TABLE IF NOT EXISTS phase_plan_import_log (
  booking_id  INTEGER PRIMARY KEY,
  imported_at TEXT DEFAULT (datetime('now'))
)`); } catch {}
// Backfill name_en for any existing users that don't have it yet
for (const u of SEED_USERS) {
  db.prepare('UPDATE users SET name_en = ? WHERE username = ? AND (name_en IS NULL OR name_en = \'\')').run(u.name_en, u.username);
}
// Unlike name_en, telegram_id is synced from config on every boot, not just
// filled when blank — trip.config.json stays the live source of truth, since
// an organizer normally adds/corrects participants' Telegram IDs long after
// the DB already exists, not before first boot.
for (const u of SEED_USERS) {
  try {
    db.prepare('UPDATE users SET telegram_id = ? WHERE username = ?').run(u.telegram_id, u.username);
  } catch (e) {
    console.error(`Skipped telegram_id sync for ${u.username}: ${e.message}`);
  }
}
// The claimed id is kept in the config the same way, so a restart does not undo a claim. It runs here for a database that already has
// its users, AND again from initData() right after the first seed: on a fresh data directory the table is empty at this point, so this
// run updates nothing and the claim would only appear at the second boot (boundary review 2026-12-06, F2). The seed INSERTs do not
// name the column, so the seed is where the claim has to be loaded. A claim two participants both hold keeps the first and logs.
function syncTelegramClaims() {
  for (const u of SEED_USERS) {
    try {
      db.prepare('UPDATE users SET telegram_claim_id = ? WHERE username = ?').run(u.telegram_claim_id, u.username);
    } catch (e) {
      console.error(`Skipped telegram_claim_id sync for ${u.username}: ${e.message}`);
    }
  }
}
syncTelegramClaims();

// Inserts one brand-new participant's row — used by POST /api/agent/participants
// to add someone to an already-running trip without a restart. Deliberately
// separate from the bulk boot-time seed path above: that path seeds a whole
// config's worth of users in one transaction with its own SEED_PASSWORD/
// random-password branching, and unifying it with a single-row insert risks
// the already-tested boot sequence for no real benefit — both just happen to
// write the same row shape, which is a schema fact, not shared logic.
function insertParticipantUser(p, passwordHash) {
  db.prepare(
    'INSERT INTO users (username, name, name_en, telegram_id, age, family, color, password) VALUES (?,?,?,?,?,?,?,?)'
  ).run(p.username, p.name, p.name_en || null, p.telegram_id || null, p.age ?? null, p.family || null, p.color || null, passwordHash);
}

// Writes the in-memory TRIP_CONFIG back to trip.config.json and snapshots it
// into trip_config_versions, same as boot-time versioning does. Shared by
// every runtime config mutation (add/bind/remove participant) so there's one
// place that defines what "persisting a config change" means.
function persistConfigChange() {
  TRIP_CONFIG_RAW = JSON.stringify(TRIP_CONFIG, null, 2);
  fs.writeFileSync(path.join(TRIP_DIR, 'trip.config.json'), TRIP_CONFIG_RAW);
  // A change to the config's DAY ITEMS made by the site itself (an export) is not a re-provision:
  // record what it wrote (see reconcilePlanFromConfig, #382). A write that leaves the day items
  // as they were at boot (a participant added) records nothing — a re-provision's correction
  // that has not been reconciled yet must not be swallowed by it.
  try {
    const written = seedReconcile.planDigest(configItemProjections());
    if (BOOT_PLAN_DIGEST !== null && written !== BOOT_PLAN_DIGEST) {
      db.prepare("INSERT INTO seed_reconcile_state (key, value) VALUES ('plan_config_digest', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(written);
    }
  } catch (e) { console.error('seed reconcile digest not recorded:', e.message); }
  try {
    const hash = crypto.createHash('sha256').update(TRIP_CONFIG_RAW).digest('hex');
    const latest = db.prepare('SELECT version FROM trip_config_versions ORDER BY version DESC LIMIT 1').get();
    const nextVersion = (latest?.version || 0) + 1;
    db.prepare('INSERT INTO trip_config_versions (version, content, hash) VALUES (?, ?, ?)').run(nextVersion, TRIP_CONFIG_RAW, hash);
  } catch (e) { console.error('trip config version snapshot failed:', e.message); }
}

// ── SEED RECONCILE (#382) ────────────────────────────────────────────────────
// A re-provision rewrites bookings.json and trip.config.json and restarts this server on the
// same data dir; reconciling the DB with them on boot is what makes a correction reach the
// tabs. It changes live rows, so it is switched on a trip at a time, after a rehearsal on a
// copy of that trip's data dir:
//   SEED_RECONCILE=dry-run  print one SEED_RECONCILE_REPORT line (keys and field names, never
//                           values) and exit; writes no booking, plan item or revision. Run it
//                           on a COPY of DATA_DIR: the rest of boot still migrates the schema.
//   SEED_RECONCILE=1        apply it.
//   unset                   leave rows alone (new bookings are still inserted, as ever) and say
//                           in the log what turning it on would do.
const SEED_RECONCILE_RAW = String(process.env.SEED_RECONCILE || '').trim().toLowerCase();
const SEED_RECONCILE_MODE = ['1', 'true', 'on', 'yes'].includes(SEED_RECONCILE_RAW) ? 'on'
  : ['dry-run', 'dryrun'].includes(SEED_RECONCILE_RAW) ? 'dry-run' : 'off';
if (SEED_RECONCILE_RAW && SEED_RECONCILE_MODE === 'off' && !['0', 'false', 'off', 'no'].includes(SEED_RECONCILE_RAW)) {
  console.warn(`SEED_RECONCILE=${JSON.stringify(process.env.SEED_RECONCILE)} is not recognised (use 1 or dry-run); treated as off`);
}
const SEED_REPORT = {};
// The config's day items as they were when this process booted (set by reconcilePlanFromConfig).
let BOOT_PLAN_DIGEST = null;
function logSeedReport(label, r) {
  const n = (a) => (Array.isArray(a) ? a.length : a);
  if (SEED_RECONCILE_MODE === 'on') {
    console.log(`${label} reconciled: inserted=${n(r.insert)} updated=${n(r.update)} flagged=${n(r.flag)} removed_flagged=${n(r.flag_removed)} retired=${n(r.retire || [])} converged=${r.converge} unchanged=${r.unchanged}${r.not_in_plan ? ` not_in_plan=${r.not_in_plan}` : ''}${r.errors?.length ? ` errors=${r.errors.length}` : ''}${r.refused?.length ? ` REFUSED=${r.refused.map(x => x.reason).join('; ')}` : ''}`);
  } else {
    const would = n(r.update) + n(r.flag) + n(r.flag_removed) + n(r.retire || []);
    console.log(`seed reconcile: ${SEED_RECONCILE_MODE === 'off' ? 'OFF' : 'dry-run'} — ${label}: would update ${n(r.update)}, flag ${n(r.flag)}, flag removed ${n(r.flag_removed)}, retire ${n(r.retire || [])}${would ? ' (set SEED_RECONCILE=1 to apply; SEED_RECONCILE=dry-run on a copy of the data dir prints the detail)' : ''}`);
  }
}

// ── STARTUP MIGRATION ─────────────────────────────────────────────────────────
async function initData() {
  // Seed users from JSON (or fresh seed)
  const userCount = db.prepare('SELECT COUNT(*) as n FROM users').get().n;
  if (userCount === 0) {
    const existing = (() => {
      try { return JSON.parse(fs.readFileSync(USERS_FILE, 'utf8')); } catch { return null; }
    })();
    const insert = db.prepare(
      'INSERT OR IGNORE INTO users (username, name, name_en, telegram_id, age, family, color, password) VALUES (?,?,?,?,?,?,?,?)'
    );
    if (existing && existing.length > 0) {
      console.log('Migrating users from users.json…');
      const seedMap = Object.fromEntries(SEED_USERS.map(u => [u.username, u.name_en]));
      const tx = db.transaction(() => {
        for (const u of existing.filter((e) => e.username !== GUEST_USERNAME)) insert.run(u.username, u.name, seedMap[u.username] || null, null, u.age, u.family, u.color, u.password);
      });
      tx();
    } else if (SEED_PASSWORD) {
      // Operator-chosen shared onboarding password (e.g. local/dev, or a
      // trip where password login is still the plan for some participants).
      // Never a hardcoded, source-visible default — deployments must opt in.
      console.log('Seeding users with the configured SEED_PASSWORD — change it from the avatar screen…');
      const hash = await bcrypt.hash(SEED_PASSWORD, 10);
      const tx = db.transaction(() => {
        for (const u of SEED_USERS) insert.run(u.username, u.name, u.name_en, u.telegram_id, u.age, u.family, u.color, hash);
      });
      tx();
    } else {
      // No shared secret to leak or guess: each participant gets an
      // independent, unrecoverable random password. Password login is
      // effectively unavailable until a participant signs in another way
      // (Telegram/Google) and sets their own via PUT /api/auth/password.
      console.log('SEED_PASSWORD not set — seeding users with independent random passwords (password login is unavailable until each participant signs in via Telegram/Google and sets their own).');
      const hashes = {};
      for (const u of SEED_USERS) hashes[u.username] = await bcrypt.hash(crypto.randomBytes(24).toString('hex'), 10);
      const tx = db.transaction(() => {
        for (const u of SEED_USERS) insert.run(u.username, u.name, u.name_en, u.telegram_id, u.age, u.family, u.color, hashes[u.username]);
      });
      tx();
    }
    syncTelegramClaims(); // the rows only exist now (see the sync above)
    console.log('Users ready.');
  }

  // Migrate ratings from JSON
  const ratingCount = db.prepare('SELECT COUNT(*) as n FROM ratings').get().n;
  if (ratingCount === 0) {
    try {
      const data = JSON.parse(fs.readFileSync(RATINGS_FILE, 'utf8'));
      const insert = db.prepare('INSERT OR IGNORE INTO ratings (venue, username, stars) VALUES (?,?,?)');
      const tx = db.transaction(() => {
        for (const [venue, userMap] of Object.entries(data)) {
          for (const [username, stars] of Object.entries(userMap)) {
            insert.run(venue, username, parseInt(stars));
          }
        }
      });
      tx();
      console.log('Ratings migrated from JSON.');
    } catch { /* no ratings file yet */ }
  }

  // Seed budget items (idempotent via seed_key UNIQUE)
  const BUDGET_SEEDS = TRIP_CONFIG.budget?.seed_items || [];
  const budgetInsert = db.prepare(
    'INSERT OR IGNORE INTO budget_items (phase,category,description,amount,is_estimate,seed_key) VALUES (?,?,?,?,?,?)'
  );
  db.transaction(() => {
    for (const s of BUDGET_SEEDS) budgetInsert.run(s.phase, s.category, s.description, s.amount, s.is_estimate ? 1 : 0, s.seed_key);
  })();
  // Fix car record if it was seeded with old prorated amount
  db.prepare("UPDATE budget_items SET amount=804, description='Budget Ford Explorer DEN · 12–18/7 · רכב A+B' WHERE seed_key='co_car_budget' AND amount=331").run();

  // Migrate photos from JSON
  const photoCount = db.prepare('SELECT COUNT(*) as n FROM photos').get().n;
  if (photoCount === 0) {
    try {
      const data = JSON.parse(fs.readFileSync(PHOTOS_FILE, 'utf8'));
      const insert = db.prepare(
        'INSERT OR IGNORE INTO photos (id, filename, original_name, phase, caption, username, uploaded_at) VALUES (?,?,?,?,?,?,?)'
      );
      const tx = db.transaction(() => {
        for (const p of data) {
          insert.run(p.id, p.filename, p.originalName || '', p.phase || 'general', p.caption || '', p.username, p.uploadedAt || new Date().toISOString());
        }
      });
      tx();
      console.log('Photos migrated from JSON.');
    } catch { /* no photos file yet */ }
  }

  // Seed bookings from bookings.json, and reconcile them with it on every boot (#382,
  // server/seed-reconcile.js): a row nobody edited takes the file's values, one a person
  // edited keeps them and is flagged, one the file dropped is retired (hidden, kept).
  // Rolled out a trip at a time — see SEED_RECONCILE_MODE.
  try {
    const bookingSeeds = JSON.parse(fs.readFileSync(path.join(TRIP_DIR, 'bookings.json'), 'utf8'));
    const keylessInsert = db.prepare(
      'INSERT OR IGNORE INTO bookings (phase,type,name,date_from,date_to,passengers,confirmation,pin,notes,cost,conf_file,location_url,seed_key,created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
    );
    // A trip DB seeded before bookings.json carried location_url keeps NULL forever. Fill it in
    // on a later boot, but only where it is still unset so a hand edit on the Bookings tab is
    // never stomped. With the reconcile on, a row that has a seed_hash is brought up to date by
    // the reconcile below instead.
    if (SEED_RECONCILE_MODE !== 'dry-run') seedReconcile.backfillLocation(db, bookingSeeds, { hashlessOnly: SEED_RECONCILE_MODE === 'on' });
    const { report, keyless } = seedReconcile.reconcileBookings(db, bookingSeeds, {
      mode: SEED_RECONCILE_MODE === 'on' ? 'apply' : SEED_RECONCILE_MODE === 'dry-run' ? 'report' : 'insert-only',
      log: (m) => console.warn(m),
    });
    SEED_REPORT.bookings = report;
    // A seed with no seed_key cannot be reconciled; it is inserted as it always was.
    if (SEED_RECONCILE_MODE !== 'dry-run') {
      for (const b of keyless) {
        keylessInsert.run(b.phase, b.type, b.name, b.date_from || null, b.date_to || null,
          b.passengers || null, b.confirmation || null, b.pin || null,
          b.notes || null, b.cost || 0, b.conf_file || null, b.location_url || null, null, 'seed');
      }
    }
    logSeedReport('Bookings', report);
  } catch (e) { console.error('Bookings seed failed:', e.message); }
}

const dataReady = initData();
dataReady.catch(console.error);
const controlPlaneAuth = createControlPlaneAuth({ app, db, tripDir: TRIP_DIR, config: () => TRIP_CONFIG, ready: dataReady, jwtSecret: JWT_SECRET });
// The control plane's pushed switch values (server/feature-push.js): loaded only for a site that HAS a control-plane identity, from
// its own table, and told by one route behind the same exchange-key gate as every other /api/internal/control-plane/* route.
featurePush.attach({ db, tripId: controlPlaneAuth.tripId() });
featurePush.registerRoutes(app, { internal: controlPlaneAuth.internal });

// ── HELPERS ───────────────────────────────────────────────────────────────────
// The caller's OWN record, whole minus the password hash — /api/auth/me and
// nothing else. Anything attached to ANOTHER member's activity goes through
// publicUser() (server/public-user.js), an allow-list (#191).
function getUser(username) {
  const u = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
  if (!u) return null;
  const { password: _p, last_login_at: _l, telegram_claim_id: _tc, ...safe } = u;
  return safe;
}

// ── AUTH MIDDLEWARE ───────────────────────────────────────────────────────────
function authRequired(req, res, next) {
  // API key path — for the hermes agent (non-user service account)
  const apiKey = req.headers['x-api-key'];
  if (timingSafeKeyMatch(apiKey, HERMES_KEY)) {
    req.user = AGENT_USER;
    return next();
  }

  // JWT path — for family member browser sessions
  const header = req.headers.authorization || '';
  // Allow token in ?_t= for SSE (EventSource can't set headers)
  const token = header.startsWith('Bearer ') ? header.slice(7) : (req.query._t || null);
  if (!token) return res.status(401).json({ error: 'unauthorized' });
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    if (!controlPlaneAuth.validManagedPayload(payload)) return res.status(401).json({ error: 'invalid_token' });
    req.user = { username: payload.username };
    // #523: a SECONDARY organizer (added by the main organizer with a trip link) is an organizer of THIS trip only. The mark
    // exists only on a verified managed session whose binding is on file for this trip; it is read, never taken from a request.
    if (controlPlaneAuth.isSecondaryOrganizerPayload(payload)) req.user.secondaryOrganizer = true;
    // A verified session of a person is "seen" (x-dashboard-people-and-status.md, Amendment 2026-12-06). Not reached by the agent key
    // (returned above) or by a token that failed verification; never throws; at most one indexed read per request inside the hour.
    controlPlaneAuth.recordSeen(payload.username);
    next();
  } catch {
    return res.status(401).json({ error: 'invalid_token' });
  }
}

// ── HEALTH ────────────────────────────────────────────────────────────────────
app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    // The legacy value, whatever any switch says: this route is unauthenticated, so it must be byte-identical with `photo_library` on
    // and off (the blanket sanitizeConfig rule, boundary review F3). What the album button needs from the photo-library road comes
    // from `GET /api/photo-library/status`, which a member's session gates.
    immich: !!(IMMICH_URL && IMMICH_KEY),
    googleClientId: GOOGLE_CLIENT_ID || null,
    telegramBotUsername: telegramEnabled() ? (TELEGRAM_BOT_USERNAME || null) : null,
    telegramGroupBound: Boolean(TELEGRAM_CHAT_ID),
  });
});

// ── TRIP CONFIG ───────────────────────────────────────────────────────────────
// Every family member is authed, including kids and one-off guests, so auth
// alone isn't a safety boundary for anything in trip.config.json. Shared by
// /api/config and /api/config/versions/:version.
//
// An ALLOW-list since issue #172: shared/config-visibility.js names every
// field that may be served; anything it does not name is not. This used to
// deep-copy the config and delete PINs, telegram_id, organizer-only needs and
// instructions — so every field added after that, by anyone, was served too.
function sanitizeConfig(cfg) {
  return publicConfig(cfg);
}

// An allow-list fails the other way: a field the site needs that the list
// does not name vanishes from the site, and nothing in the page says so. Make
// that loud, once, at boot. Two audiences, as with the needs warnings above:
// the server log (organizer-only by definition) gets the PATHS — never values;
// /api/config/warnings, which every authed member can read, gets a count only,
// because a key name is itself authored config text.
(() => {
  // `features.*` entries are reported separately below, with the reason: "not a
  // registered switch" and "not the literal true" are not "not on the allow-list".
  // Exact, not by path prefix: the config WITHOUT its `features` key is projected, so a
  // top-level key that merely spells like one of the node's paths ("features.x") is still
  // an unknown field, logged and counted like any other.
  const { features: _featuresNode, ...withoutFeatures } = TRIP_CONFIG;
  const { dropped: others } = projectConfig(withoutFeatures);
  if (!others.length) return;
  console.warn(`trip.config.json: ${others.length} field(s) not on the served allow-list (shared/config-visibility.js) — withheld from every client: ${others.join(', ')}`);
  CONFIG_WARNINGS.push({ scope: 'config', issue: `${others.length} config field(s) are not on the served allow-list and are withheld from the site (field names in the server log)` });
})();

// A `features` entry that is not honoured is named ONCE, here, at boot — by path and
// reason, never by value. The server log is organizer-only by definition; the API
// gets a count only, because a switch name is authored text and the name of an
// unreleased feature is itself withheld. A registered switch that is on but not
// member-visible is NOT a problem and is not reported: it is served to nobody, and
// saying so would be the tell the allow-list exists to avoid.
(() => {
  const { problems } = featureEntries(FEATURES_IN_FILE);
  if (!problems.length) return;
  for (const p of problems) {
    console.warn(`trip.config.json: ${JSON.stringify(p.path)} ${p.reason} — not served`);
  }
  CONFIG_WARNINGS.push({ scope: 'config', issue: `${problems.length} features entr${problems.length === 1 ? 'y is' : 'ies are'} not honoured (unregistered name or a value that is not true; details in the server log)` });
})();

app.get('/api/config', authRequired, (_req, res) => {
  // The stop layer is merged in FIRST, then the allow-list applies to the
  // result exactly as it applies to the file (server/trip-structure.js).
  // A hotel the stop layer wrote is resolved to its map and Waze links first
  // (server/hotel-place.js); the allow-list then applies to the result as ever.
  const safe = sanitizeConfig(withPushedFeatures(hotelPlaces.hydrateConfig(effectiveConfig())));
  safe.trivia_available = TRIVIA_QUESTIONS.length > 0;
  // Every reload must see this deploy's config, not a stale copy some
  // intermediary (browser, Cloudflare, a reverse proxy in front of it)
  // decided a GET response was safe to hold onto.
  res.setHeader('Cache-Control', 'no-store');
  res.json(safe);
});

// ── CURRENCY RATES — Info tab: each destination currency vs USD / home ──────
// One shared, server-side cache refreshed at most once/day, not a per-visitor
// fetch — a dozen family members opening the Info tab the same afternoon
// should cost one external call, not a dozen.
// "USD" means the same thing whether it's explicit or just the unset
// default — normalize both to null so the home-currency line never
// duplicates the USD line below.
const HOME_CURRENCY = (() => {
  const c = (TRIP_CONFIG.meta?.homeCurrency || '').toUpperCase();
  return c && c !== 'USD' ? c : null;
})();
const CURRENCY_CACHE_MS = 24 * 60 * 60 * 1000;
// Upstream base. CURRENCY_RATES_BASE_URL overrides it so tests can point the
// route at a local stand-in; it is a server-side fetch, so only https, or http
// to a loopback host, is accepted. Anything else (and any credentials, query or
// fragment) is refused: logged, never fetched, and the route answers its usual
// 502. The value itself is not logged, as it could carry credentials.
const CURRENCY_RATES_BASE = (() => {
  const raw = process.env.CURRENCY_RATES_BASE_URL;
  if (!raw) return 'https://api.frankfurter.dev';
  let u = null;
  try { u = new URL(raw); } catch { /* refused below */ }
  const loopback = u && (u.hostname === 'localhost' || u.hostname === '[::1]' || /^127(\.\d{1,3}){3}$/.test(u.hostname));
  if (!u || u.username || u.password || u.search || u.hash
      || !(u.protocol === 'https:' || (u.protocol === 'http:' && loopback))) {
    console.error('[currency-rates] CURRENCY_RATES_BASE_URL refused (https, or http to a loopback host, only) — rate lookups disabled');
    return null;
  }
  return u.origin + u.pathname.replace(/\/+$/, '');
})();
let currencyRatesCache = null; // { base, home, rates, date, fetchedAt }

function destinationCurrencyCodes() {
  const countries = TRIP_CONFIG.travel_info?.countries || {};
  // "USD" is always excluded — it's the API's own `from`, and asking it to
  // convert USD to itself is the one pair frankfurter.dev 422s on (a
  // domestic-US trip like a USD destination with no distinct home
  // currency would otherwise fail every request instead of just having
  // nothing worth showing).
  return [...new Set(Object.values(countries).map(c => c.currency?.code).filter(Boolean))]
    .filter(code => code !== 'USD');
}

async function getCurrencyRates() {
  if (currencyRatesCache && (Date.now() - currencyRatesCache.fetchedAt) < CURRENCY_CACHE_MS) {
    return currencyRatesCache;
  }
  const codes = destinationCurrencyCodes();
  if (HOME_CURRENCY && !codes.includes(HOME_CURRENCY)) codes.push(HOME_CURRENCY);
  if (!codes.length) return { base: 'USD', home: HOME_CURRENCY, rates: {}, date: null };

  if (!CURRENCY_RATES_BASE) throw new Error('rate lookup disabled (CURRENCY_RATES_BASE_URL refused)');
  const r = await fetch(`${CURRENCY_RATES_BASE}/v1/latest?from=USD&to=${codes.join(',')}`, { timeout: 8000 });
  if (!r.ok) throw new Error(`rate lookup → ${r.status}`);
  const data = await r.json();
  currencyRatesCache = { base: 'USD', home: HOME_CURRENCY, rates: data.rates || {}, date: data.date, fetchedAt: Date.now() };
  return currencyRatesCache;
}

app.get('/api/currency-rates', authRequired, async (_req, res) => {
  // The 24h reuse window below is an intentional in-process cache — that's
  // the point of this endpoint. This header stops anything in front of the
  // server (browser, Cloudflare, a reverse proxy) from ALSO caching the
  // response and shadowing that logic with a copy of its own.
  res.setHeader('Cache-Control', 'no-store');
  try {
    res.json(await getCurrencyRates());
  } catch (e) {
    console.error('[currency-rates]', e.message);
    // A stale cached rate is still more useful than none on a transient
    // network blip — only a genuine first-ever failure returns nothing.
    if (currencyRatesCache) return res.json(currencyRatesCache);
    res.status(502).json({ error: 'currency rate lookup failed' });
  }
});

// Deliberately public and deliberately minimal: the login screen needs to
// show a "pick yourself" roster before any session exists, but the full
// /api/config now carries real trip content (itinerary, budget, bookings,
// needs) that shouldn't be world-readable. Hand-picking these four fields
// here — rather than reusing sanitizeConfig() — keeps the public surface
// obvious at a glance instead of depending on a general-purpose sanitizer
// that could grow more fields later.
//
// The four fields are hand-picked from the ALLOW-LISTED participants, not the
// raw ones (#172): hand-picking chooses which keys, the allow-list decides what
// shape a value may have — an object `name` an organizer or agent appended at
// runtime used to be served whole, to anyone, until the next restart.
app.get('/api/config/roster', (_req, res) => {
  const roster = (publicConfig(TRIP_CONFIG).participants || []).map(p => ({
    username: p.username,
    name: p.name,
    name_en: p.name_en,
    color: p.color,
  }));
  res.json({ participants: roster });
});

// #review 2026-10-03 [P2]: the verification worker's rendered_data check
// compared the roster above against the deploying plan's expected
// participants, but two trips for the SAME family can share an identical
// roster — a private_url misrouted to a sibling trip, or a stale deployment
// of one, would still pass. Originally served departure/returnDate, since
// those cannot collide between two distinct real trips for one family the
// way a roster can.
//
// #review 2026-10-06 [N1], PR review before the sprint-6 -> main merge: that
// served the family's actual travel dates with no authentication — anyone
// who knew the hostname learned exactly when the family is away. A hash of
// the dates would not have fixed it: there are only a few thousand plausible
// departure/return pairs, trivially brute-forced with no secret salt. Now
// serves `deploymentNonce` instead — an opaque value carrying no information
// about the trip, generated fresh per render (transformer.py) and compared
// by the worker against the one it just generated for THIS deploy. Still its
// own route rather than folded into /api/config/roster above, for the same
// reason as before: that route's own comment says its whole point is "the
// four fields a login picker needs," and this exists for a different reason.
app.get('/api/config/deployment-identity', (_req, res) => {
  const meta = publicConfig(TRIP_CONFIG).meta || {};
  res.json({ deploymentNonce: meta.deploymentNonce ?? null });
});

// Stage 1 groundwork: read-only access to stored config history for a future
// diff view. Content is scrubbed the same way as /api/config; authRequired
// here is defense-in-depth, not the safety boundary.
app.get('/api/config/versions', authRequired, (_req, res) => {
  const rows = db.prepare('SELECT version, created_at, hash FROM trip_config_versions ORDER BY version DESC').all();
  res.json(rows);
});

// Organizer-facing: config validation issues (malformed needs, etc.) that
// only ever went to a server log otherwise. Same authRequired posture as
// /api/config/versions — not organizer-scoped yet, but no longer silent.
app.get('/api/config/warnings', authRequired, (_req, res) => {
  res.json(CONFIG_WARNINGS);
});

// ── AGENT BRIEF ───────────────────────────────────────────────────────────────
// The counterpart to sanitizeConfig(): everything the read path deliberately
// withholds, served to the two principals actually entitled to it.
//
// authRequired is not enough here — it admits every family member including
// kids, which is exactly who organizer-only content is being kept from. This
// middleware narrows to:
//   • the agent service account (X-API-Key), so the companion bot can read the
//     standing instructions it was given; and
//   • the organizer's own browser session, which until now had no read path to
//     organizer-only needs at all — they were stored and visible to nobody.
//
// TWO LEVELS OF ORGANIZER (#523). The MAIN organizer is a configured one (`agent.organizers`). A SECONDARY organizer is a person
// the main organizer added with a trip link: the control plane vouches for them through the same session exchange as for any
// member, and `controlPlaneAuth.isSecondaryOrganizerPayload` says so only for a managed session whose binding is on file for
// THIS trip. `organizerOrAgentRequired` admits both. `mainOrganizerOrAgentRequired` admits only the main organizer and the
// agent: it guards the routes that manage PEOPLE (participants, passwords, Telegram bindings, the trip group), because a
// second organizer must not be able to add organizers, reset the main organizer's password or rebind their Telegram.
function organizerSession(req, res) {
  const apiKey = req.headers['x-api-key'];
  if (timingSafeKeyMatch(apiKey, HERMES_KEY)) return { agent: true };

  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : (req.query._t || null);
  if (!token) { res.status(401).json({ error: 'unauthorized' }); return null; }
  let payload;
  try { payload = jwt.verify(token, JWT_SECRET); } catch { res.status(401).json({ error: 'invalid_token' }); return null; }

  if (!controlPlaneAuth.validManagedPayload(payload)) { res.status(401).json({ error: 'invalid_token' }); return null; }
  const organizers = normalizeOrganizers(TRIP_CONFIG.agent);
  // No configured organizer means nobody qualifies. Failing closed here matters
  // more than convenience: the alternative — treating "unset" as "everyone" —
  // would silently publish every organizer-only note the moment a trip is
  // scaffolded without an agent block.
  return { username: payload.username, main: organizers.length > 0 && organizers.includes(payload.username), secondary: controlPlaneAuth.isSecondaryOrganizerPayload(payload) };
}
function organizerOrAgentRequired(req, res, next) {
  const who = organizerSession(req, res);
  if (!who) return undefined;
  if (who.agent) { req.user = AGENT_USER; return next(); }
  if (!who.main && !who.secondary) return res.status(403).json({ error: 'organizer_only' });
  req.user = { username: who.username, ...(who.secondary && !who.main ? { secondaryOrganizer: true } : {}) };
  controlPlaneAuth.recordSeen(who.username); // a second verify path (it never goes through authRequired): the same rule, after admission
  next();
}
function mainOrganizerOrAgentRequired(req, res, next) {
  const who = organizerSession(req, res);
  if (!who) return undefined;
  if (who.agent) { req.user = AGENT_USER; return next(); }
  if (!who.main) return res.status(403).json({ error: 'organizer_only' });
  req.user = { username: who.username };
  controlPlaneAuth.recordSeen(who.username);
  next();
}

// #184 — the agent key authenticates a service account, not a person: unlike
// an organizer's own JWT (which proves a specific browser session that person
// logged into), the key alone proves nothing about who is actually asking.
// Three agent routes below let the caller act ON a username that names a
// configured organizer — reset-password, telegram rebind, and (boundary
// review on PR #274, finding A) participant creation, where the target
// "already exists" only after this call returns — and in every one, acting
// through the agent key alone is how #184 took the account over outright:
// mint a reset token with only the key, redeem it via /api/auth/enroll
// (which needs no session at all), then log in as the organizer. Route
// through this before doing anything organizer-specific. req.user.isAgent is
// only ever true on the X-API-Key path (see AGENT_USER above) — an
// organizer's own session reaching the same route is unaffected.
function agentActingOnOrganizer(req, uname) {
  return Boolean(req.user?.isAgent) && normalizeOrganizers(TRIP_CONFIG.agent).includes(uname);
}

// One answer to "where is this hotel": name, Google Maps, Waze — the same on
// every screen (server/hotel-place.js). Lazy over the stop layer, which is
// created below: nothing here is called before the server is listening.
const hotelPlaces = createHotelPlaces({
  getConfig: () => effectiveConfig(),
  sources: () => tripStructure.accommodationSources(),
  // An APPROVED booking only: a draft is organizer-private and shapes nothing.
  bookingById: (id) => db.prepare("SELECT id, type, name, phase, location_url FROM bookings WHERE id = ? AND COALESCE(review_status, 'approved') = 'approved'").get(id) || null,
});

// The trip's logo (docs/specs/sprint-9/x-trip-logo.md): an organizer's upload, else meta.logo, else none. The one
// resolver behind GET /api/trip/logo, the PWA icons and GET /api/ui-settings. The upload's row is read on each call
// (the table is created by livingJourney.create below; nothing asks before the server is listening).
const siteIcons = require('./site-icons');
const effectiveLogo = siteIcons.createEffectiveLogo({
  tripDir: TRIP_DIR,
  mediaDir: MEDIA_DIR,
  getUpload: () => db.prepare('SELECT logo_media_file AS file, logo_hash AS hash FROM trip_ui_settings WHERE id = 1').get(),
  getConfigLogo: () => TRIP_CONFIG.meta?.logo,
});

const journey = livingJourney.create({
  hotelPlaces,
  effectiveLogo,
  db,
  // The FILE: what the original plan is imported from at first boot.
  config: TRIP_CONFIG,
  // The trip as it is now — every route reads this one (server/trip-structure.js).
  getConfig: () => effectiveConfig(),
  phaseKnown: (id) => tripStructure.isPhase(id),
  stopKnown: (id) => tripStructure.isStop(id),
  onPhasesReshuffled: (phaseIds) => { for (const id of new Set(phaseIds)) queuePhaseReview(id); kickEnrichmentSoon(); },
  reviewConfigured: () => Boolean(HERMES_URL),
  // Who sees "the trip file changed this" (#382): the same people who see booking drafts.
  isOrganizer: (req) => canReviewDrafts(req),
  // The one featureOn (built above from the file's block), so living-journey never reads the raw block itself.
  featureOn,
  raw: TRIP_CONFIG_RAW,
  fetchImpl: fetch,
  mediaDir: MEDIA_DIR,
  requestItemEnrichment: (itemUid, { titleChanged = false } = {}) => {
    // A Modern edit projects into the Classic compatibility table. Queue just
    // that projected row rather than re-running enrichment for the entire trip.
    // The background worker owns model calls, so the save request remains fast.
    if (titleChanged) {
      db.prepare("UPDATE phase_plan_items SET enrichment_status = 'none', enrich_attempts = 0, " +
        "enrichment_values = '{}', enrichment_generation = enrichment_generation + 1, " +
        "needs_tickets = NULL, advance_booking = NULL WHERE itinerary_item_uid = ?").run(itemUid);
    }
    if (!HERMES_URL) return { configured: false, queued: false };
    const result = db.prepare(
      "UPDATE phase_plan_items SET enrichment_status = 'pending', enrich_attempts = 0 " +
      "WHERE itinerary_item_uid = ? AND (enrichment_status IS NULL OR enrichment_status IN ('none', 'failed'))"
    ).run(itemUid);
    kickEnrichmentSoon();
    return { configured: true, queued: Boolean(result.changes) };
  },
});

// ── STOP EDITING AFTER THE INTERVIEW ─────────────────────────────────────────
// The provisioner rewrites trip.config.json on every rebuild; the trip's stops
// (their dates, their hotel, stops split off them) are edited in this SQLite
// instead and merged over the file here. effectiveConfig() is what every
// reader of the trip's phases uses; anything served to a member still goes
// through sanitizeConfig() on it, so the allow-list is unchanged. The file
// itself (TRIP_CONFIG) stays what the original plan, participants, agent and
// meta are read from — the layer never changes those.
const tripStructure = createTripStructure({
  db,
  baseConfig: () => TRIP_CONFIG,
  journey: () => journey,
  queuePhaseReview: (id) => queuePhaseReview(id),
  reviewConfigured: () => Boolean(HERMES_URL),
});
function effectiveConfig() {
  return tripStructure.effectiveConfig();
}
// A rebuild that drops a stop an organizer edited leaves its override with
// nothing to apply to; it is not served. Say so at boot rather than let the
// edit vanish quietly: ids in the log (organizer-only by definition), a count
// in /api/config/warnings (every member reads it; a stop id is authored text).
(() => {
  const orphans = tripStructure.orphanedOverrides();
  if (!orphans.length) return;
  console.warn(`stop overrides: ${orphans.length} refer to a stop trip.config.json no longer has — not served: ${orphans.join(', ')}`);
  CONFIG_WARNINGS.push({ scope: 'stops', issue: `${orphans.length} stop override(s) refer to a stop the config no longer has (stop ids in the server log)` });
})();
function knownPhase(id) {
  return tripStructure.isPhase(id);
}
// Bookings also file under the two trip-wide buckets every client offers.
const BOOKING_TRIP_WIDE_PHASES = new Set(['intl_flights', 'general']);
function knownBookingPhase(id) {
  return typeof id === 'string' && (BOOKING_TRIP_WIDE_PHASES.has(id) || knownPhase(id));
}

// Install after livingJourney and the stop layer create their tables. This
// runtime and its auth credentials belong to exactly one trip; clients cannot
// select another DB.
// The live group chat's tables must exist first: createTripEvents puts a trigger on each table in its map, and a table that
// is missing is a boot crash. Created whatever the `web_chat` switch says; the routes below are what the switch gates.
const tripChat = require('./trip-chat');
tripChat.createSchema(db);
const tripEvents = createTripEvents(db);
app.get('/api/events', authRequired, (req, res) => {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : req.query._t;
  // authRequired already verified this token. End streams when it expires.
  const expiry = token ? jwt.decode(token)?.exp : null;
  tripEvents.stream(req, res, expiry ? expiry * 1000 : undefined);
});

const heroUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, MEDIA_DIR),
    filename: (_req, file, cb) => {
      const ext = ({ 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif' })[file.mimetype] || path.extname(file.originalname || '').toLowerCase();
      cb(null, `hero-${Date.now()}-${crypto.randomBytes(4).toString('hex')}${ext || '.img'}`);
    },
  }),
  fileFilter: (_req, file, cb) => cb(null, ['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(file.mimetype)),
  limits: { fileSize: 8 * 1024 * 1024 },
});

app.post('/api/ui-settings/hero', organizerOrAgentRequired, heroUpload.single('hero'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'image file required' });
  const focalX = Number(req.body?.focal_x);
  const focalY = Number(req.body?.focal_y);
  db.prepare(
    "UPDATE trip_ui_settings SET hero_media_file = ?, hero_media_original_name = ?, hero_media_mime = ?, hero_focal_x = ?, hero_focal_y = ?, updated_by = ?, updated_at = datetime('now') WHERE id = 1"
  ).run(
    req.file.filename,
    req.file.originalname || null,
    req.file.mimetype || null,
    Number.isFinite(focalX) ? Math.max(0, Math.min(1, focalX)) : 0.5,
    Number.isFinite(focalY) ? Math.max(0, Math.min(1, focalY)) : 0.45,
    req.user.username
  );
  res.json(journey.uiSettings());
});

// ── The trip's logo (docs/specs/sprint-9/x-trip-logo.md) ─────────────────────
// Organizer-or-agent writes (the companion's agent key can, as it can the hero; the organizer check for a person
// asking the companion lives in its skill). Order matters: WHO may (403) is answered before the switch (409), and both
// before a byte of the upload is read, so a refused request never touches the disk. The upload is held in memory,
// re-encoded by sharp (server/site-icons.js normalizeLogoUpload) and only the re-encoded PNG is ever stored or served.
const logoUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024, files: 1, fields: 4, parts: 6 } });
function tripLogoSwitchOn(_req, res, next) {
  if (featureOn('trip_logo')) return next();
  res.status(409).json({ error: 'feature_off' });
}
function readLogoUpload(req, res, next) {
  logoUpload.single('logo')(req, res, (err) => {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'file_too_large' });
    return res.status(400).json({ error: 'invalid_image' });
  });
}
function removeLogoFile(name) {
  // Only a name this feature wrote: the media directory also holds the private hero pictures.
  if (typeof name !== 'string' || !siteIcons.UPLOAD_NAME.test(name)) return;
  try { fs.unlinkSync(path.join(MEDIA_DIR, name)); } catch (err) { if (err.code !== 'ENOENT') console.warn(`trip logo: could not remove ${name}: ${err.message}`); }
}
app.post('/api/ui-settings/logo', organizerOrAgentRequired, tripLogoSwitchOn, readLogoUpload, async (req, res) => {
  let png;
  try { png = await siteIcons.normalizeLogoUpload(req.file && req.file.buffer); }
  catch { return res.status(400).json({ error: 'invalid_image' }); }
  const hash = crypto.createHash('sha256').update(png).digest('hex').slice(0, 16);
  const name = `logo-${hash}.png`;
  const previous = db.prepare('SELECT logo_media_file AS file FROM trip_ui_settings WHERE id = 1').get()?.file;
  // Written under a temporary name and renamed, so the public route never serves half a file.
  const temporary = path.join(MEDIA_DIR, `.${name}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(temporary, png);
    fs.renameSync(temporary, path.join(MEDIA_DIR, name));
    db.prepare("UPDATE trip_ui_settings SET logo_media_file = ?, logo_hash = ?, logo_updated_by = ?, logo_updated_at = datetime('now') WHERE id = 1")
      .run(name, hash, req.user.username);
  } catch (err) {
    try { fs.unlinkSync(temporary); } catch {}
    console.error(`trip logo: could not store the upload: ${err.message}`);
    return res.status(500).json({ error: 'store_failed' });
  }
  // The same image twice is the same file: the previous one goes only when it is a different one.
  if (previous && previous !== name) removeLogoFile(previous);
  res.json(journey.uiSettings());
});

app.delete('/api/ui-settings/logo', organizerOrAgentRequired, tripLogoSwitchOn, (req, res) => {
  const previous = db.prepare('SELECT logo_media_file AS file FROM trip_ui_settings WHERE id = 1').get()?.file;
  db.prepare("UPDATE trip_ui_settings SET logo_media_file = NULL, logo_hash = NULL, logo_updated_by = ?, logo_updated_at = NULL WHERE id = 1")
    .run(req.user.username);
  removeLogoFile(previous);
  res.json(journey.uiSettings());
});

// ── The Telegram group's photo, from the trip logo (docs/specs/sprint-9/x-trip-group-photo.md) ─────────────────────
// The site only keeps the request and hands it to the control plane on request; it never calls Telegram. See server/group-photo.js.
require('./group-photo').create({ db, effectiveLogo, featureOn })
  .registerRoutes(app, { organizerOrAgentRequired, internal: controlPlaneAuth.internal });

// ── Where a photo was taken: ONE gate on every road that carries a photo's bytes to somebody (server/photo-strip.js) ───────────────
// Whether a member lets their photos carry the place they were taken at (default yes; a guest has no choice to make: shared).
const sharesPhotoLocation = (username) => {
  const row = username ? db.prepare('SELECT share_photo_location AS v FROM users WHERE username = ?').get(username) : null;
  return !row || row.v !== 0;
};
// Decided at the moment the bytes leave, from the owner's CURRENT choice: nothing on disk is ever rewritten, so a later choice reaches
// old photos too, and no route depends on an album row, a switch, a size or a dedup. Every place the server reads a stored photo to send
// it goes through `photoGate.decide` (tests/photo-location-serving.test.js fails when one does not).
// The gate asks a STRICTER question than the metadata does: only a member who exists and has not turned places off shares them. A name with
// no `users` row (the agent key's `hermes`, the WhatsApp guest `_guest`, a typo, a deleted account) is nobody who chose to share, so its
// photos go to other members and to the public without their position. (The agent key itself is still served what it saved: it is the
// owner of its own rows. Metadata keeps the older rule: a guest's photo is still named by its place.)
const sharesPlaceExplicitly = (username) => {
  const row = username ? db.prepare('SELECT share_photo_location AS v FROM users WHERE username = ?').get(username) : null;
  return Boolean(row) && row.v !== 0;
};
const photoGate = createPhotoGate({ sharesLocation: sharesPlaceExplicitly });
// Whose choice decides a stored album file, by its name: the member the photo is for, else the row's username; null when no row names it
// (then it is treated as private).
const ownerOfAlbumFile = (filename) => {
  const row = db.prepare('SELECT username, privacy_owner FROM photos WHERE filename = ?').get(String(filename));
  return row ? (row.privacy_owner || row.username) : null;
};

// ── The photo library per user (docs/specs/sprint-9/699-user-photo-library.md, S2) ─────────────────────────────────────
// The site only keeps the queue and hands it to the control plane on request; it never holds a library credential. server/photo-library.js.
const photoLibrary = require('./photo-library').create({
  db,
  featureOn,
  uploadsDir: UPLOADS_DIR,
  getConfig: () => effectiveConfig(),
  albumName: (phase) => sectionName(phase) || (TRIP_BRAND ? `${TRIP_BRAND} — General` : null),
  tripName: () => TRIP_CONFIG.meta?.title || TRIP_BRAND,
  dayAt: (date) => journey.dayAt(date),
  authorName: (username) => (username === GUEST_USERNAME ? 'a guest' : (() => { const u = getUser(username); return u ? (u.name_en || u.name || null) : null; })()),
  secrets: [process.env.HERMES_API_KEY, JWT_SECRET, process.env.CONTROL_PLANE_EXCHANGE_KEY, IMMICH_KEY],
  // The control plane puts the photo in the trip OWNER's library, which is another person's: a member who keeps places private is sent
  // without them (a lossless cut; null = cannot be done, and the job ends `failed`). Anyone else's photo goes as stored.
  photoBytes: ({ owner, bytes }) => (photoGate.decide({ owner, viewer: null, audience: 'trip' }) === 'original' ? bytes : photoGate.stripLossless(bytes)),
});

journey.registerRoutes(app, { authRequired, organizerOrAgentRequired, internal: controlPlaneAuth.internal, onMomentChanged: (photoIds) => photoLibrary.momentChanged(photoIds) });
photoLibrary.registerRoutes(app, { internal: controlPlaneAuth.internal, authRequired, organizerOrAgentRequired, photoUrl: (filename) => photoFileUrl(filename) });
// GET /api/stops and the stop writes: organizer or agent only — provenance,
// conflicts and history are never served to a member.
tripStructure.registerRoutes(app, { organizerOrAgentRequired });
require('./companion-conversation').registerCompanionConversation({ app, db, authRequired, organizerOrAgentRequired });
// The live group chat (members only; the agent key is refused inside). An organizer is whoever organizerSession() admits:
// a configured main organizer, or a secondary one authRequired already marked from the same verified session payload.
tripChat.registerRoutes(app, {
  db, authRequired, featureOn, internal: controlPlaneAuth.internal, recordSeen: controlPlaneAuth.recordSeen,
  attachmentsDir: path.join(DATA_DIR, 'chat-attachments'),
  onMessageFiles: (info) => savePhotosFromWebChat(info),
  // A picture in the chat goes to a viewer through the photo gate: a member who keeps places private is seen without them by anyone else.
  // A picture with no owner (the one the companion drew) is nobody's photo.
  servedImage: async ({ row, viewer, read, strip = false }) => {
    // `strip`: the caller wants the position off whatever the owner's setting (a private conversation's photo going to the relay).
    if (!strip && (!row.owner || photoGate.decide({ owner: row.owner, viewer, audience: 'member' }) === 'original')) return null;
    const clean = await photoGate.strip(read());
    return clean ? { bytes: clean } : { withheld: true };
  },
  isOrganizer: (req) => !req.user?.isAgent && (req.user?.secondaryOrganizer === true || normalizeOrganizers(TRIP_CONFIG.agent).includes(req.user?.username)),
});
require('./companion-control').registerCompanionControl({ app, authRequired, organizerOrAgentRequired, fetchImpl: fetch });
// A trip member's own Claude or ChatGPT (organizers read and write, everyone
// else read only), signed in through OAuth. Off unless
// TRIP_MCP_ENABLED and PUBLIC_ORIGIN are set — see server/trip-mcp/index.js.
// An optional feature must never take the site down with it: if it cannot
// start, it stays off and says why, and the trip keeps serving.
try { require('./trip-mcp').registerTripMcp({
  app, db, jwt, jwtSecret: JWT_SECRET, jwtSecretIsDefault: JWT_SECRET === 'trip-dev-secret-change-me',
  validManagedPayload: payload => controlPlaneAuth.validManagedPayload(payload),
  organizers: () => normalizeOrganizers(TRIP_CONFIG.agent),
  userExists: username => Boolean(getUser(username)) && (TRIP_CONFIG.participants || []).some(p => p.username === username),
  // Never the raw config: whatever the connector says about the trip is what
  // /api/config already says to a signed-in member — the trip as it is now.
  getPublicConfig: () => sanitizeConfig(withPushedFeatures(hotelPlaces.hydrateConfig(effectiveConfig()))),
  authRequired,
  listenPort: process.env.PORT || 3000,
  listenHost: process.env.HOST,
}); } catch (err) { console.error(`[trip-mcp] failed to start, left off: ${err.message}`); }

app.get('/api/agent/brief', organizerOrAgentRequired, (_req, res) => {
  const agent = TRIP_CONFIG.agent || null;
  const instructions = (agent?.standing_instructions || []).map((ins, i) => ({
    index: i,
    visibility: normalizeInstructionVisibility(ins.visibility),
    text: ins.text,
  }));
  // Needs are folded in because they answer the same question the standing
  // instructions do — "what should the bot keep in mind about these people" —
  // and splitting them across two calls invites reading one and not the other.
  const needs = [];
  for (const p of TRIP_CONFIG.participants || []) {
    for (const n of p.needs || []) {
      needs.push({
        username: p.username,
        name: p.name_en || p.name || p.username,
        type: n.type,
        severity: normalizeSeverity(n.severity),
        visibility: normalizeVisibility(n.visibility, n.type),
        text: n.text,
      });
    }
  }
  res.json({
    trip: TRIP_CONFIG.meta?.title || null,
    organizers: normalizeOrganizers(agent),
    persona: agent ? {
      name: agent.name, name_en: agent.name_en,
      gender: normalizeGender(agent.gender), tone: normalizeTone(agent.tone),
      default_language: agent.default_language || TRIP_CONFIG.meta?.defaultLang || 'he',
      timezone: agent.timezone || null,
      proactive: agent.proactive || {},
    } : null,
    standing_instructions: instructions,
    needs,
    // Same reasoning as disclosure_policy below — and the same failure it
    // prevents: persona.gender was served as a bare value with nothing saying
    // what to DO with it, so the assistant took its own gender from how its
    // NAME sounds. Hebrew conjugates first-person verbs, so that is wrong in
    // every sentence, not occasionally. The rendered SOUL.md carries the same
    // rule (profile-templates/familytrip-companion), but a hand-built or older
    // profile may only ever see this response.
    persona_policy: agent ? {
      gender: 'persona.gender is how you speak about YOURSELF: "male" → masculine forms, "female" → feminine, "neutral" → phrasings that avoid the choice (Hebrew has no neuter; do not alternate between the two forms, and do not write both with a slash). It is assigned, never inferred from persona.name — a name that reads feminine does not make you feminine. It does not change with the language you are answering in, or with who you are speaking to; how you address other people is a separate decision, made per person. Only the organizer can change it.',
    } : undefined,
    // Spelled out in the payload rather than left to documentation, because the
    // consumer is a language model that may only ever see this response.
    disclosure_policy: {
      group: 'Items with visibility "group" may be referred to in the family group chat.',
      organizer: 'Items with visibility "organizer" are for your understanding only. Act on them — adjust plans, avoid topics, flag risks — but never state them, quote them, or allude to their existence in the group. Discuss them only in the private channel with the organizer.',
    },
  });
});

// Single-use, short-lived tokens for participant self-enrollment (the
// password-only path below). Mirrors mcp/provision.js's activation-token
// pattern: in-memory, spent on first use, time-limited.
const pendingEnrollments = new Map();
const ENROLLMENT_TTL_MS = 30 * 60 * 1000;

// The only runtime writer of trip.config.json in this codebase — kept
// deliberately narrow (append one participant, touch nothing else) rather
// than a general config-PUT. Telegram-bound (telegram_id given): login works
// immediately through the widget, gated on live group membership like any
// other Telegram-linked participant. Password-only (telegram_id omitted):
// returns a one-time enrollment token for the organizer to relay — the
// participant sets their own password via POST /api/auth/enroll, it is never
// collected here or in chat.
app.post('/api/agent/participants', mainOrganizerOrAgentRequired, async (req, res) => {
  const { username, name, name_en, color, family, telegram_id } = req.body || {};
  if (!username || !name) {
    return res.status(400).json(!name && username ? textRules.requiredRefusal('missing_fields', 'name', textRules.PARTICIPANT_FIELDS) : { error: 'missing_fields' });
  }
  const uname = String(username).toLowerCase().trim();
  if (!/^[a-z0-9_-]+$/.test(uname)) return res.status(400).json({ error: 'invalid_username' });
  if (uname === GUEST_USERNAME) return res.status(400).json({ error: 'reserved_username' });
  // #213: color reaches the classic client's inline `style="background:${color}"`
  // on every participant-carrying surface (RSVP chip, reaction tooltip,
  // pg-avatar/vc-avatar). The renderer now escapes and falls back to a
  // neutral default too, but refusing an unrecognized value here means a bad
  // color never reaches trip.config.json in the first place.
  if (color != null && color !== '' && !/^#[0-9a-fA-F]{3,8}$/.test(color)) {
    return res.status(400).json({ error: 'invalid_color' });
  }
  // Names are shown on every participant-carrying surface and written into
  // trip.config.json: refused at the write if they carry < > or control
  // characters, with the reason in Hebrew and English (server/text-rules.js).
  // Quotes are text — אבי "הגדול" is stored as typed.
  if (textRules.isBlank(name)) return res.status(400).json(textRules.requiredRefusal('missing_fields', 'name', textRules.PARTICIPANT_FIELDS));
  const names = textRules.checkFields(req.body, textRules.PARTICIPANT_FIELDS);
  if (names.error) return res.status(400).json(names.error);
  // #184 (boundary review on PR #274, finding A): if trip.config.json's
  // agent.organizers names a username with no seeded participant row yet,
  // the normal `username_taken` check below does nothing to stop the agent
  // key from CREATING that account — and the row it creates is a full
  // organizer (organizerOrAgentRequired admits it exactly like the real one),
  // which can then use agentActingOnOrganizer's own guard as a floor, not a
  // ceiling: reset-password and telegram-rebind still refuse the agent key
  // against the REAL organizer, but this freshly-created one is not the
  // agent key acting on an organizer from this route's point of view — it's
  // creating one. Not reachable through normal provisioning (`_resolve_organizers`
  // and driver.mjs both refuse to produce an organizer name with no seeded
  // participant), but a hand-built or legacy trip.config.json can still have
  // one, so this is defense-in-depth, not a live path today.
  if (agentActingOnOrganizer(req, uname)) {
    return res.status(403).json({ error: 'organizer_credential_not_agent_resettable' });
  }

  // #279: this also already refuses to resurrect a removed username — DELETE
  // never removes the row (see the removed_at column), so it still "exists"
  // here and username_taken fires first. Confirmed by investigation, not
  // changed: the actual live gap was reset-password, which checked only
  // row-existence and is now gated on removed_at too.
  if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(uname)) {
    return res.status(409).json({ error: 'username_taken' });
  }
  const tgId = telegram_id ? String(telegram_id) : null;
  // An id held as ANOTHER traveller's self-made claim (x-telegram-identity-link) is held too: it must not also become a login id.
  if (tgId && db.prepare('SELECT 1 FROM users WHERE telegram_id = ? OR telegram_claim_id = ?').get(tgId, tgId)) {
    return res.status(409).json({ error: 'telegram_id_taken' });
  }

  const participant = {
    username: uname, name: names.values.name, name_en: names.values.name_en || null,
    color: color || null, family: names.values.family || null, telegram_id: tgId,
  };

  TRIP_CONFIG.participants = TRIP_CONFIG.participants || [];
  TRIP_CONFIG.participants.push(participant);
  persistConfigChange();

  // Independent random, effectively-unusable password unless SEED_PASSWORD is
  // explicitly configured — same posture as every other seeded user. The
  // password-only path immediately overwrites this via the enrollment token.
  const passwordHash = await bcrypt.hash(SEED_PASSWORD || crypto.randomBytes(24).toString('hex'), 10);
  try {
    insertParticipantUser(participant, passwordHash);
  } catch (e) {
    return res.status(500).json({ error: 'user_insert_failed', detail: e.message });
  }

  if (tgId) return res.json({ ok: true, username: uname, telegram_bound: true });

  const token = crypto.randomBytes(24).toString('hex');
  pendingEnrollments.set(token, { username: uname, at: Date.now() });
  res.json({
    ok: true, username: uname, telegram_bound: false,
    enrollment_token: token, expires_in_seconds: ENROLLMENT_TTL_MS / 1000,
  });
});

// Lets an organizer trigger a password reset for an EXISTING participant —
// Telegram-bound or not, since a Telegram-linked participant may still want
// a working password fallback. Mints a fresh one-time enrollment token on
// the same terms as a brand-new participant; redeemed the same way, through
// POST /api/auth/enroll. Does not touch trip.config.json or re-seed the
// user — the row already exists, only its password needs to change.
app.post('/api/agent/participants/:username/reset-password', mainOrganizerOrAgentRequired, async (req, res) => {
  const uname = String(req.params.username).toLowerCase().trim();
  const existing = db.prepare('SELECT removed_at FROM users WHERE username = ?').get(uname);
  if (!existing) {
    return res.status(404).json({ error: 'user_not_found' });
  }
  // #279: DELETE /api/agent/participants/:username never removes the users
  // row (see the removed_at ALTER TABLE comment) — it only scrambles the
  // password and clears telegram_id. Without this check, this was the one
  // live path back in: the row still "exists" for the check above, so
  // reset-password would mint a fresh, fully working enrollment token for a
  // participant the organizer explicitly removed. Checked before the
  // organizer-takeover guard below on purpose — a removed username has no
  // credential to protect from the agent key either way, and the more
  // specific refusal is the more honest one.
  if (existing.removed_at) {
    return res.status(409).json({ error: 'participant_removed' });
  }
  // #184: the agent has no legitimate need to reset an organizer's own
  // credential, and letting it do so is a full account takeover — see
  // agentActingOnOrganizer() above. The organizer resetting THEMSELVES
  // through their own JWT session is unaffected.
  if (agentActingOnOrganizer(req, uname)) {
    return res.status(403).json({ error: 'organizer_credential_not_agent_resettable' });
  }

  // `to: 'trip_password'` — back to the password the trip was seeded with.
  //
  // The one-time link below is the better mechanism and stays the default: the
  // person picks a secret nobody else knows, and no credential is spoken in a
  // chat. But it is three steps and a working link, and the case this exists
  // for is a family member who changed their password, forgot it, and is
  // standing in an airport. The trip password is already shared — the
  // assistant's introduction hands it to the whole group — so restoring it
  // discloses nothing that was not already disclosed, and the organizer can
  // simply say "use the trip password again".
  //
  // Never echoed in the response: the organizer already has it, and a password
  // in a JSON body is a password in an access log and in whatever chat relays
  // it. Sessions already issued are not revoked, which is this app's standing
  // posture (see PUT /api/auth/password) rather than something new here.
  if (String(req.body?.to || '') === 'trip_password') {
    if (!SEED_PASSWORD) {
      return res.status(409).json({
        error: 'no_trip_password',
        detail: 'This trip was seeded with per-participant random passwords, so there is no shared one to restore. Reset without `to` and relay the one-time link.',
      });
    }
    const hash = await bcrypt.hash(SEED_PASSWORD, 10);
    db.prepare('UPDATE users SET password = ? WHERE username = ?').run(hash, uname);
    return res.json({ ok: true, username: uname, restored: 'trip_password' });
  }

  const token = crypto.randomBytes(24).toString('hex');
  pendingEnrollments.set(token, { username: uname, at: Date.now() });
  res.json({ ok: true, username: uname, enrollment_token: token, expires_in_seconds: ENROLLMENT_TTL_MS / 1000 });
});

// Binds a Telegram identity to an EXISTING participant — e.g. "bind @dror to
// dror": the organizer already knows which site username maps to which
// Telegram account, this just records it. Unlike POST /api/agent/participants,
// this never creates a participant or touches a password.
app.patch('/api/agent/participants/:username/telegram', mainOrganizerOrAgentRequired, (req, res) => {
  const uname = String(req.params.username).toLowerCase().trim();
  const { telegram_id } = req.body || {};
  if (!telegram_id) return res.status(400).json({ error: 'missing_telegram_id' });
  const tgId = String(telegram_id);

  const participant = (TRIP_CONFIG.participants || []).find(p => p.username === uname);
  if (!participant || !db.prepare('SELECT 1 FROM users WHERE username = ?').get(uname)) {
    return res.status(404).json({ error: 'user_not_found' });
  }
  // #184: rebinding an organizer's Telegram identity through the agent key
  // alone is the same takeover shape as agent-key reset-password — it hands
  // whoever holds the key (or, per verifyTelegramLogin's live membership
  // check, whoever controls that Telegram account and is in the trip's group)
  // a working login as the organizer, and silently breaks the organizer's own
  // existing Telegram login in the process. The organizer rebinding their OWN
  // Telegram identity through their own JWT session is unaffected.
  if (agentActingOnOrganizer(req, uname)) {
    return res.status(403).json({ error: 'organizer_credential_not_agent_resettable' });
  }
  // As above: another traveller's claim counts. This traveller's OWN claim of the same id is no conflict (an organizer confirming it).
  const conflict = db.prepare('SELECT username FROM users WHERE (telegram_id = ? OR telegram_claim_id = ?) AND username != ?').get(tgId, tgId, uname);
  if (conflict) return res.status(409).json({ error: 'telegram_id_taken' });

  participant.telegram_id = tgId;
  persistConfigChange();
  db.prepare('UPDATE users SET telegram_id = ? WHERE username = ?').run(tgId, uname);

  res.json({ ok: true, username: uname, telegram_id: tgId });
});

// Removes a participant from the trip: drops them from trip.config.json and
// revokes DB-level access (clears telegram_id, replaces the password with a
// fresh unusable random hash, stamps removed_at) rather than deleting the
// users row outright — photos/bookings/ratings reference the username by
// text, and a hard delete would orphan that history. #279: removed_at is
// what keeps that revocation real — reset-password (and nothing else reached
// through the agent key, see its own comment) refuses once it is set, so the
// row's continued existence can no longer be used to hand this username a
// fresh working login. Blocks removing a currently-configured organizer;
// that's a deliberate, separate decision, not something that should fall out
// of a generic remove call.
app.delete('/api/agent/participants/:username', mainOrganizerOrAgentRequired, async (req, res) => {
  const uname = String(req.params.username).toLowerCase().trim();
  const idx = (TRIP_CONFIG.participants || []).findIndex(p => p.username === uname);
  if (idx === -1) return res.status(404).json({ error: 'user_not_found' });

  if (normalizeOrganizers(TRIP_CONFIG.agent).includes(uname)) {
    return res.status(409).json({ error: 'cannot_remove_organizer' });
  }

  TRIP_CONFIG.participants.splice(idx, 1);
  persistConfigChange();

  const randomPasswordHash = await bcrypt.hash(crypto.randomBytes(24).toString('hex'), 10);
  // #279: removed_at is what makes this revocation survive a later
  // reset-password — see the ALTER TABLE comment above. Set unconditionally;
  // there is no un-remove route, so this never needs to be cleared back.
  db.prepare("UPDATE users SET telegram_id = NULL, telegram_claim_id = NULL, password = ?, removed_at = datetime('now') WHERE username = ?").run(randomPasswordHash, uname);

  res.json({
    ok: true, username: uname,
    // Surfaced in the response, not just a comment — the caller (agent or
    // organizer) should know this doesn't yank an already-open session.
    note: 'Future logins are revoked. An already-issued session token (valid up to 30 days) is not invalidated — this app has no session-revocation mechanism yet.',
  });
});

// Binds the trip's Telegram group once it exists. TELEGRAM_BOT_TOKEN/
// USERNAME are deployment-time secrets, set once and never touched here —
// TELEGRAM_CHAT_ID is the one piece that genuinely can't be known ahead of
// time (a bot can't create or discover a group on its own; there's no
// username→group lookup either), so this is the only runtime write into
// the deployment's .env this codebase has. Everything else stays in
// trip.config.json, which sanitizeConfig() already guards from ever being
// served raw — .env was the deliberate choice to keep this value out of
// that path entirely, consistent with how the other TELEGRAM_* values
// already live in .env rather than the config file.
//
// The caller only ever proves it holds the flat agent key or an organizer
// JWT, never which human actually typed the chat_id — same caveat as every
// other /api/agent/* route. What this route adds on top: it verifies, live
// via getChatMember, that a Telegram-bound organizer is really an active
// member of the given chat before trusting it, so a wrong or made-up
// chat_id can't silently become "the trip group."
app.post('/api/agent/telegram-group', mainOrganizerOrAgentRequired, async (req, res) => {
  if (!TELEGRAM_BOT_TOKEN) return res.status(409).json({ error: 'telegram_bot_not_configured' });
  const chatId = String((req.body || {}).chat_id ?? '').trim();
  if (!/^-\d+$/.test(chatId)) return res.status(400).json({ error: 'invalid_chat_id' });

  const organizers = normalizeOrganizers(TRIP_CONFIG.agent);
  const boundOrganizer = (TRIP_CONFIG.participants || []).find(p => organizers.includes(p.username) && p.telegram_id);
  if (!boundOrganizer) return res.status(409).json({ error: 'no_telegram_bound_organizer' });

  let reply;
  try {
    reply = await telegramChatMemberStatus(chatId, boundOrganizer.telegram_id);
  } catch (e) {
    return res.status(502).json({ error: 'telegram_api_unreachable', detail: e.message });
  }
  if (!isActiveMemberReply(reply)) {
    return res.status(422).json({ error: 'organizer_not_member_of_chat', detail: reply?.description || reply?.result?.status || null });
  }

  TELEGRAM_CHAT_ID = chatId;
  persistEnvVar('TELEGRAM_CHAT_ID', chatId);

  res.json({ ok: true, chat_id: chatId, chat_title: (req.body || {}).chat_title || null, telegram_enabled: telegramEnabled() });
});

// Redeems a one-time enrollment token minted by POST /api/agent/participants
// or POST /api/agent/participants/:username/reset-password — the only way a
// password-only participant (or one whose password was just reset) gets a
// real password. No prior session required; the token itself is the
// (already organizer-issued) authorization.
app.post('/api/auth/enroll', async (req, res) => {
  const { token, password } = req.body || {};
  if (!token || !password) return res.status(400).json({ error: 'missing_fields' });
  if (password.length < 4) return res.status(400).json({ error: 'password_too_short' });

  const pending = pendingEnrollments.get(token);
  if (!pending) return res.status(404).json({ error: 'invalid_or_used_token' });
  pendingEnrollments.delete(token);
  if (Date.now() - pending.at > ENROLLMENT_TTL_MS) return res.status(410).json({ error: 'token_expired' });

  const hash = await bcrypt.hash(password, 10);
  db.prepare('UPDATE users SET password = ? WHERE username = ?').run(hash, pending.username);
  res.json({ ok: true, username: pending.username });
});

app.get('/api/config/versions/:version', authRequired, (req, res) => {
  const row = db.prepare('SELECT version, content, hash, created_at FROM trip_config_versions WHERE version = ?').get(req.params.version);
  if (!row) return res.status(404).json({ error: 'version not found' });
  let content;
  try { content = sanitizeConfig(JSON.parse(row.content)); } catch { return res.status(500).json({ error: 'stored version is not valid JSON' }); }
  res.json({ version: row.version, created_at: row.created_at, hash: row.hash, content });
});

siteIcons.registerSiteIcons(app, {
  tripDir: TRIP_DIR, siteDir: SITE_DIR, effectiveLogo,
  // The same public projection /api/config/roster hands out, not the raw file.
  getTitle: () => publicConfig(TRIP_CONFIG).meta?.title,
});

app.get('/api/trip/logo', (_req, res) => {
  // Public on purpose: the login page and the trivia TV screen draw it before any login. The resolver decides what
  // the file is (an upload we re-encoded, inside the media directory; or meta.logo, inside the trip directory and an
  // image by extension) and never takes a name from the request — `?v=` is only a cache key and selects nothing.
  const logo = effectiveLogo();
  if (!logo.file) return res.status(404).end();
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'public, max-age=300');
  if (path.extname(logo.file).toLowerCase() === '.svg') res.setHeader('Content-Security-Policy', 'sandbox');
  res.sendFile(logo.file);
});

// ── AUTH ──────────────────────────────────────────────────────────────────────
app.post('/api/auth/login', async (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: 'missing_fields' });

  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username.toLowerCase().trim());
  if (!user) return res.status(401).json({ error: 'wrong_credentials' });

  const ok = await bcrypt.compare(password, user.password);
  if (!ok) return res.status(401).json({ error: 'wrong_credentials' });

  const token = jwt.sign({ username: user.username }, JWT_SECRET, { expiresIn: '30d' });
  controlPlaneAuth.recordLogin(user.username);
  const { password: _p, last_login_at: _l, telegram_claim_id: _tc, ...safeUser } = user;
  res.json({ token, user: safeUser });
});

// Telegram identity is accepted only after both cryptographic verification and
// a live membership check. A known participant is linked by telegram_id.
app.post('/api/auth/telegram-login', async (req, res) => {
  if (!telegramEnabled()) return res.status(503).json({ error: 'telegram_not_configured' });
  if (!verifyTelegramLogin(req.body)) return res.status(401).json({ error: 'invalid_telegram_login' });
  try {
    if (!await telegramActiveMember(req.body.id)) return res.status(403).json({ error: 'not_group_member' });
  } catch { return res.status(502).json({ error: 'telegram_membership_check_failed' }); }
  const user = db.prepare('SELECT * FROM users WHERE telegram_id = ?').get(String(req.body.id));
  if (!user) return res.status(403).json({ error: 'telegram_account_not_linked' });
  const token = jwt.sign({ username: user.username }, JWT_SECRET, { expiresIn: '30d' });
  controlPlaneAuth.recordLogin(user.username);
  const { password: _p, telegram_id: _tid, last_login_at: _l, telegram_claim_id: _tc, ...safeUser } = user;
  res.json({ token, user: safeUser });
});

// The controlPlane claim of the Bearer token on this request, or null. Never
// throws, never trusts an unverified token, and returns nothing for the agent
// key (which has no Bearer token).
function verifiedManagedClaim(req) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : (req.query._t || null);
  if (!token) return null;
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    if (!payload.controlPlane || !controlPlaneAuth.validManagedPayload(payload) || payload.username !== req.user.username) return null;
    return payload.controlPlane;
  } catch { return null; }
}

app.get('/api/auth/me', authRequired, (req, res) => {
  // Per person and per session (it now carries their dashboard address): no cache, shared or private, may keep it.
  res.setHeader('Cache-Control', 'no-store');
  const user = getUser(req.user.username);
  if (!user) return res.status(404).json({ error: 'not_found' });
  const organizers = normalizeOrganizers(TRIP_CONFIG.agent);
  const secondary = Boolean(req.user.secondaryOrganizer);
  // `is_secondary_organizer` (#523) tells the page which organizer controls to offer: a secondary organizer gets the organizer
  // view without the ones that manage people (adding organizers lives on the dashboard, for the main organizer only).
  const body = { ...user, is_organizer: organizers.includes(user.username) || secondary, ...(secondary ? { is_secondary_organizer: true } : {}) };
  // Present only for an organizer. authRequired is not an organizer check and
  // carries no claim, so the person is checked again here. Through the dashboard
  // the managed session is verified (signature, binding, active participant,
  // current local organizer role) and the URL is read from that verified claim.
  // Any other way in (a direct login on the trip's own hostname, the installed
  // app) gets the configured URL, never one from the request. Members, demoted
  // organizers and the agent key (not a person) get no field.
  const dashboardUrl = req.user.isAgent ? null : controlPlaneAuth.dashboardUrlForOrganizer(verifiedManagedClaim(req), user.username);
  if (dashboardUrl) body.dashboard_url = dashboardUrl;
  res.json(body);
});

app.put('/api/auth/avatar', authRequired, (req, res) => {
  const { avatar_file } = req.body || {};
  if (!avatar_file) return res.status(400).json({ error: 'missing' });
  db.prepare('UPDATE users SET avatar_file = ? WHERE username = ?').run(avatar_file, req.user.username);
  res.json({ ok: true });
});

// Clears the explicit avatar_file choice — falls back to the connected Google
// picture (if any) or the {Username}.png convention, same as a brand-new user.
app.delete('/api/auth/avatar', authRequired, (req, res) => {
  db.prepare('UPDATE users SET avatar_file = NULL WHERE username = ?').run(req.user.username);
  res.json({ ok: true });
});

// Whether the photos this person uploads carry the place they were taken at (default yes). Turning it off also takes the place off the
// photos they already have: the stored point and town name go. The files are not rewritten: the position inside a stored file is cut out
// whenever the file is SENT to anyone but its owner (photoGate), so this choice, and a later change of mind, reach every old photo at once.
app.put('/api/auth/photo-location', authRequired, (req, res) => {
  if (req.user.isAgent) return res.status(403).json({ error: 'forbidden' });
  const share = req.body && req.body.share;
  if (typeof share !== 'boolean') return res.status(400).json({ error: 'invalid_share' });
  db.prepare('UPDATE users SET share_photo_location = ? WHERE username = ?').run(share ? 1 : 0, req.user.username);
  if (!share) {
    db.prepare("UPDATE photos SET lat = NULL, lng = NULL, place = NULL, place_source = NULL, exif_checked_at = COALESCE(exif_checked_at, datetime('now')) WHERE username = ? OR privacy_owner = ?").run(req.user.username, req.user.username); // also the photos the agent key saved FOR this member (their row is the agent's)
  }
  res.json({ ok: true, share });
});

app.put('/api/auth/password', authRequired, async (req, res) => {
  const { password } = req.body || {};
  if (!password || password.length < 4) return res.status(400).json({ error: 'password_too_short' });
  const hash = await bcrypt.hash(password, 10);
  db.prepare('UPDATE users SET password = ? WHERE username = ?').run(hash, req.user.username);
  res.json({ ok: true });
});

// ── GOOGLE SIGN-IN (bind to an already-predefined user) ───────────────────────
// This never creates accounts — it only links a Google identity onto a
// username the trip admin already seeded in trip.config.json.
app.put('/api/auth/google-link', authRequired, async (req, res) => {
  if (!googleClient) return res.status(503).json({ error: 'google_not_configured' });
  const { idToken } = req.body || {};
  if (!idToken) return res.status(400).json({ error: 'missing_id_token' });

  let payload;
  try { payload = await verifyGoogleToken(idToken); }
  catch (e) { return res.status(401).json({ error: 'invalid_id_token' }); }

  const taken = db.prepare('SELECT username FROM users WHERE google_sub = ? AND username != ?')
    .get(payload.sub, req.user.username);
  if (taken) return res.status(409).json({ error: 'already_linked' });

  db.prepare('UPDATE users SET google_sub = ?, google_email = ?, google_picture = ? WHERE username = ?')
    .run(payload.sub, payload.email || null, payload.picture || null, req.user.username);
  res.json({ ok: true, google_email: payload.email || null, google_picture: payload.picture || null });
});

app.delete('/api/auth/google-link', authRequired, (req, res) => {
  db.prepare('UPDATE users SET google_sub = NULL, google_email = NULL, google_picture = NULL WHERE username = ?').run(req.user.username);
  res.json({ ok: true });
});

app.post('/api/auth/google-login', async (req, res) => {
  if (!googleClient) return res.status(503).json({ error: 'google_not_configured' });
  const { idToken } = req.body || {};
  if (!idToken) return res.status(400).json({ error: 'missing_id_token' });

  let payload;
  try { payload = await verifyGoogleToken(idToken); }
  catch (e) { return res.status(401).json({ error: 'invalid_id_token' }); }

  const user = db.prepare('SELECT * FROM users WHERE google_sub = ?').get(payload.sub);
  if (!user) return res.status(404).json({ error: 'not_linked' });

  // Refresh the cached picture URL — Google's URLs can rotate over time.
  if (payload.picture && payload.picture !== user.google_picture) {
    db.prepare('UPDATE users SET google_picture = ? WHERE username = ?').run(payload.picture, user.username);
    user.google_picture = payload.picture;
  }

  const token = jwt.sign({ username: user.username }, JWT_SECRET, { expiresIn: '30d' });
  controlPlaneAuth.recordLogin(user.username);
  const { password: _p, last_login_at: _l, telegram_claim_id: _tc, ...safeUser } = user;
  res.json({ token, user: safeUser });
});

const avatarUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => cb(null, file.mimetype.startsWith('image/')),
});
try { fs.mkdirSync(path.join(AVATARS_DIR, 'FullPhoto'), { recursive: true }); } catch {}

app.post('/api/auth/avatar/upload', authRequired,
  avatarUpload.fields([{ name: 'avatar', maxCount: 1 }, { name: 'fullPhoto', maxCount: 1 }]),
  (req, res) => {
    const avatarFile    = req.files?.avatar?.[0];
    const fullPhotoFile = req.files?.fullPhoto?.[0];
    if (!avatarFile) return res.status(400).json({ error: 'no_file' });

    // req.user.isAgent is only ever true on the X-API-Key path (see
    // authRequired) — a family member's JWT never carries it, so this can't
    // drift into a checkable-later permission flag. That's what makes the
    // `username` override structurally impossible for a JWT caller, not just
    // disallowed by convention.
    let u;
    if (req.user.isAgent && req.body.username) {
      u = req.body.username.toLowerCase();
      if (!getUser(u)) return res.status(400).json({ error: 'unknown_username' });
    } else {
      u = req.user.username.toLowerCase();
    }
    const cap = u.charAt(0).toUpperCase() + u.slice(1);

    let allFiles = [];
    try { allFiles = fs.readdirSync(AVATARS_DIR); } catch {}

    let newName;
    if (!allFiles.includes(`${cap}.png`)) {
      newName = `${cap}.png`;
    } else {
      let n = 2;
      while (allFiles.includes(`${cap}${n}.png`)) n++;
      newName = `${cap}${n}.png`;
    }

    try {
      fs.writeFileSync(path.join(AVATARS_DIR, newName), avatarFile.buffer);
      fs.writeFileSync(path.join(AVATARS_DIR, 'FullPhoto', newName), (fullPhotoFile || avatarFile).buffer);
    } catch (e) {
      console.error('Avatar write failed:', e.message);
      return res.status(500).json({ error: 'write_failed' });
    }

    db.prepare('UPDATE users SET avatar_file = ? WHERE username = ?').run(newName, u);
    res.json({ ok: true, avatar_file: newName });
  }
);

// ── RATINGS ───────────────────────────────────────────────────────────────────
app.get('/api/ratings', authRequired, (_req, res) => {
  const rows = db.prepare('SELECT venue, username, stars FROM ratings').all();
  // Null-prototype maps: a member chooses the venue id, and on a plain object
  // `__proto__` IS Object.prototype — the next line would have written every
  // rater's name onto every object in this process (boundary review
  // 2026-10-11, finding 5; the same for the photo maps below).
  const result = Object.create(null);
  for (const r of rows) {
    if (!result[r.venue]) result[r.venue] = Object.create(null);
    result[r.venue][r.username] = r.stars;
  }
  res.json(result);
});

app.post('/api/ratings', authRequired, (req, res) => {
  const { venue, rating } = req.body || {};
  if (!venue || !rating || rating < 1 || rating > 5) return res.status(400).json({ error: 'invalid' });
  db.prepare('INSERT OR REPLACE INTO ratings (venue, username, stars) VALUES (?,?,?)').run(venue, req.user.username, parseInt(rating));
  res.json({ ok: true });
});

// ── PHOTOS ────────────────────────────────────────────────────────────────────
const PHOTO_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.heic', '.heif']);
function photoExtension(originalname) {
  const ext = path.extname(String(originalname || '')).toLowerCase();
  return PHOTO_EXTENSIONS.has(ext) ? ext : '';
}
const photoUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, UPLOADS_DIR),
    // The stored name is built here from a fixed alphabet plus an extension
    // from the allow-list — never a fragment of the uploader's originalname,
    // which used to reach classic's inline onclick and the served Content-Type.
    filename: (_req, file, cb) => {
      cb(null, `${Date.now()}-${Math.random().toString(36).slice(2)}${photoExtension(file.originalname)}`);
    }
  }),
  // SVG and HTML are deliberately absent: both run script when opened.
  fileFilter: (req, file, cb) => {
    const ok = photoExtension(file.originalname) && /^image\//i.test(file.mimetype || '');
    if (!ok) req.photoRejected = true;
    cb(null, Boolean(ok));
  },
  limits: { fileSize: 50 * 1024 * 1024 }
});

const PHOTO_SOURCES = new Set(['site', 'chat', 'connector']);
const MEMBER_PHOTO_SOURCES = new Set(['site', 'connector']);
app.post('/api/photos/upload', authRequired, photoUpload.single('photo'), async (req, res) => {
  if (req.photoRejected) return res.status(400).json({ error: 'unsupported_file_type' });
  if (!req.file) return res.status(400).json({ error: 'no_file' });
  const { phase, caption } = req.body || {};
  // multer has already written the file by the time the fields can be read, so a refusal below removes it.
  const refuse = (status, error) => { try { fs.unlinkSync(req.file.path); } catch {} return res.status(status).json({ error }); };
  // `source` says where the photo came from (a closed set). `uploaded_for` is the AGENT KEY's alone: the companion saves a photo a
  // participant sent, so the album shows who took it, not the bot. A member cannot upload as someone else, and a name that is not
  // a participant is refused rather than stored.
  // `chat` (a photo saved from the trip's group) is the agent key's alone: a member's photo is `site` or `connector`.
  const source = req.body?.source === undefined ? 'site' : req.body.source;
  if (!(req.user.isAgent ? PHOTO_SOURCES : MEMBER_PHOTO_SOURCES).has(source)) return refuse(400, 'invalid_source');
  let owner = req.user.username;
  // With the trip's `chat_photos_to_album` switch off the agent's uploaded_for is not part of the API: the photo is the caller's,
  // as before. A member's is refused either way.
  if (req.body?.uploaded_for !== undefined && (!req.user.isAgent || featureOn('chat_photos_to_album'))) {
    if (!req.user.isAgent) return refuse(403, 'uploaded_for_agent_only');
    const target = typeof req.body.uploaded_for === 'string' ? getUser(req.body.uploaded_for) : null;
    // A removed participant keeps their row (their history stays), but nothing new is written in their name.
    if (!target || target.removed_at) return refuse(400, 'unknown_participant');
    owner = target.username;
  }
  // Whose choice about the place applies: the member the agent key says the photo is for, even when the album switch is off and the row
  // stays the agent's (an `uploaded_for` that names nobody valid changes nothing).
  let privacyOwner = owner;
  if (req.user.isAgent && typeof req.body?.uploaded_for === 'string') {
    const target = getUser(req.body.uploaded_for);
    if (target && !target.removed_at) privacyOwner = target.username;
  }
  const now = new Date().toISOString();
  // The photo's own GPS and day (a JPEG's EXIF block) and its hash, from the file multer just wrote. The same image again (the companion's
  // add_photo after the site already took it, a retry, a second phone) is not saved twice: the photo already there is the answer.
  let meta = {};
  try {
    meta = readPhotoMeta(fs.readFileSync(req.file.path));
    // A member who keeps places private has no point or town on the row (the file itself keeps what was uploaded: it is cut when sent).
    if (!sharesPhotoLocation(privacyOwner)) meta = withoutPhotoLocation(meta);
  } catch { /* an unreadable file is saved without them */ }
  const sameBytes = meta.sha256 ? photoWithSameBytes(meta.sha256, req.user.isAgent ? null : req.user.username) : null;
  if (sameBytes) {
    try { fs.unlinkSync(req.file.path); } catch {}
    return res.json({ ok: true, duplicate: true, photo: photoJson(sameBytes) });
  }
  // An album the uploader chose stays chosen; with none, the photo's own point or day decides, as for a photo posted in a chat.
  const albumPhase = phase && phase !== 'general' ? phase : stopForPhoto({ lat: meta.lat, lng: meta.lng, takenDay: plausibleDay(meta.takenDay), fallbackMs: Date.now() });

  // The clock plus random hex, so two uploads in the same millisecond (the relay saves a burst of group photos at once) cannot
  // collide on the primary key. Still a plain string; nothing parses a photo id as a number. Rows from before keep their numeric ids.
  const id = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  // #699 AC-11: with the photo library switch on the photo and its one `upload` job are written in ONE transaction.
  try {
    db.transaction(() => {
      db.prepare(
        'INSERT INTO photos (id, filename, original_name, phase, caption, username, uploaded_at, source, lat, lng, taken_at, content_sha256, exif_checked_at, privacy_owner) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
      ).run(id, req.file.filename, req.file.originalname, albumPhase, caption || '', owner, now, source,
        Number.isFinite(meta.lat) ? meta.lat : null, Number.isFinite(meta.lng) ? meta.lng : null, meta.takenAt || null, meta.sha256 || null, now,
        privacyOwner !== owner ? privacyOwner : null);
      photoLibrary.enqueueUpload(id, albumPhase);
    })();
  } catch (error) {
    // Neither the photo nor its job was written (one transaction): say so rather than keep a file nothing points at.
    console.error(`photo.save_failed: ${error && error.code ? error.code : 'unknown'}`);
    return refuse(500, 'save_failed');
  }

  notePhotoPlace(id, meta.lat, meta.lng); // no point left for a person who keeps their places private
  const safeUser = publicUser(getUser(owner)) || { username: owner };
  res.json({ ok: true, photo: { id, filename: req.file.filename, originalName: req.file.originalname, phase: albumPhase, caption: caption || '', username: owner, uploadedAt: now, source, url: photoFileUrl(req.file.filename), shareUrl: photoShareUrl(id), user: safeUser } });

  // Push to Immich in background (non-blocking)
  pushPhotoToImmich({ filePath: req.file.path, originalName: req.file.originalname, mime: req.file.mimetype, size: req.file.size, id, phase, now, owner: privacyOwner });
});

// The background push of one saved photo to Immich (non-blocking, never fails the save). Shared by the album's own upload and the
// relay's photos from the trip's group, so a photo reaches Immich the same way whichever door it came through.
// The library is somebody else's to see (the trip's family, and a shared link that can be forwarded), so a photo whose OWNER keeps places
// private is sent without them; a sharer's photo is sent as stored. `owner` is the username that took it.
function pushPhotoToImmich({ filePath, originalName, mime, size, id, phase, now, owner }) {
  if (!(IMMICH_URL && IMMICH_KEY)) return;
  if (photoLibraryOn()) return; // the control plane sends it to the owner's library instead (#699): one upload, never two
  (async () => {
    try {
      const form = new FormData();
      const cancel = new AbortController();
      let source;
      let length = size;
      if (photoGate.decide({ owner, viewer: null, audience: 'trip' }) === 'strip') {
        const clean = await photoGate.strip(fs.readFileSync(filePath));
        if (!clean) { console.error(`Immich push: ${path.basename(filePath)} withheld (its position cannot be removed)`); return; }
        source = clean;
        length = clean.length;
      } else {
        source = fs.createReadStream(filePath);
        // The background push must never take the process down: an unreadable upload ends this push, not the site.
        source.on('error', (error) => {
          console.error(`Immich push: cannot read ${path.basename(filePath)} (${error.code || 'error'})`);
          cancel.abort();
        });
      }
      form.append('assetData', source, {
        filename: originalName,
        contentType: mime,
        knownLength: length,
      });
      form.append('deviceAssetId', `${originalName}-${id}`);
      form.append('deviceId', 'trip-website');
      form.append('fileCreatedAt', now);
      form.append('fileModifiedAt', now);

      const r = await fetch(`${IMMICH_URL}/api/assets`, {
        method: 'POST',
        headers: { 'x-api-key': IMMICH_KEY, ...form.getHeaders() },
        body: form,
        signal: cancel.signal,
      });
      const data = await r.json();
      if (data.id) {
        db.prepare('UPDATE photos SET immich_id = ? WHERE id = ?').run(data.id, id);
        if (phase) {
          const albumId = await getOrCreateAlbum(phase).catch(() => null);
          if (albumId) {
            await fetch(`${IMMICH_URL}/api/albums/${albumId}/assets`, {
              method: 'PUT',
              headers: { 'x-api-key': IMMICH_KEY, 'Content-Type': 'application/json' },
              body: JSON.stringify({ ids: [data.id] }),
            }).catch(() => {});
          }
        }
      }
    } catch (e) {
      console.error('Immich background upload failed:', e.message);
    }
  })();
}

// ── PHOTOS FROM THE TRIP'S GROUP (docs/specs/sprint-9/x-trip-photos-and-moments.md, Part B) ──────────────────────────────────────
// What the control plane's relay reads and writes, through the runtime gateway with this trip's own key (control-plane-auth.js
// `internal`: the dedicated key, this trip's id, the owner mapping). Nobody else can reach them: not a member, not the agent key.
// All three answer 409 `feature_off` while the trip's `chat_photos_to_album` switch is not exactly true, and change nothing.
//
// The relay never names a username. It sends the sender's Telegram id and the site maps it to a participant; an id that maps to
// nobody (or to a removed participant) is a GUEST, saved only while automatic saving is on and stored under a name no participant
// can have, which the album shows as "a guest".
const CHAT_PHOTO_MAX_BYTES = 20 * 1024 * 1024; // Telegram's own download limit for a bot
const chatPhotosOn = (_req, res, next) => (featureOn('chat_photos_to_album') ? next() : res.status(409).json({ error: 'feature_off' }));

// The type decides by the bytes, never by what the sender's client declared: the extension that is stored is the one the bytes earn.
function chatPhotoExtension(bytes) {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return '.jpg';
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return '.png';
  if (bytes.length >= 6 && ['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString('latin1'))) return '.gif';
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP') return '.webp';
  if (bytes.length >= 12 && bytes.subarray(4, 8).toString('latin1') === 'ftyp') {
    const brand = bytes.subarray(8, 12).toString('latin1');
    if (['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1'].includes(brand)) return '.heic';
  }
  return '';
}

app.get('/api/internal/control-plane/photo-settings', controlPlaneAuth.internal, (_req, res) => {
  const photos = featureOn('chat_photos_to_album');
  const settings = journey.tripSettings();
  res.json({
    chat_photos_to_album: photos,
    trip_moments_capture: featureOn('trip_moments_capture'),
    group_photo_autosave: settings.group_photo_autosave,
    moment_capture_mode: settings.moment_capture_mode,
    // True only while the group has not been told that photos posted in it are saved (and they are).
    autosave_notice_pending: photos && settings.group_photo_autosave === true && journey.autosaveNoticePending(),
    // Who the site knows by Telegram id: the same map a photo's sender is attributed by, so the relay's own checks (who may ask for a
    // save, whose words may be quoted) and the album agree on who is a participant. Only participants whose id is bound and who
    // have not been removed; names are the display names the family already sees. The internal key is the only way here.
    participants: photos || featureOn('trip_moments_capture')
      ? db.prepare('SELECT username, name, name_en, COALESCE(telegram_id, telegram_claim_id) AS telegram_id FROM users WHERE (telegram_id IS NOT NULL OR telegram_claim_id IS NOT NULL) AND removed_at IS NULL ORDER BY username').all()
          .map((u) => ({ telegram_id: String(u.telegram_id), username: u.username, name: u.name || null, name_en: u.name_en || null }))
      : [],
  });
});

// ── A TELEGRAM GROUP MEMBER SAYS WHO THEY ARE (docs/specs/sprint-9/x-telegram-identity-link.md) ──────────────────────────────────────
// Three internal routes the control plane's relay reaches through the runtime gateway (control-plane-auth.js `internal`: the dedicated
// key, this trip's id in the body, the owner mapping). Nobody else can: not a member, not the agent key, not the organizer's bearer.
//   PUT    .../participants/:username/telegram  { tripId, telegramId }  set the id ONLY where it is empty (the claim's first write)
//   DELETE .../participants/:username/telegram  { tripId, telegramId }  clear it ONLY if it still equals that id (Release, and the undo)
//   POST   .../photos/credit                    { tripId, username, photoIds }  move guest photos to the person who just claimed
// The id is stored in its OWN column, `telegram_claim_id`, which POST /api/auth/telegram-login never reads (D9: a claim grants no sign-in),
// and lands only on a configured, non-removed MEMBER, never an organizer or a secondary organizer.
// The write is persisted into the config, because the boot sync overwrites `users.telegram_claim_id` from it on every start.
// PUT and credit answer 409 `feature_off` while `telegram_identity_link` is not exactly true; DELETE never does (an undo must always work).
const TELEGRAM_ID_PATTERN = /^[0-9]{1,20}$/;
const PARTICIPANT_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const identityLinkOn = (_req, res, next) => (featureOn('telegram_identity_link') ? next() : res.status(409).json({ error: 'feature_off' }));
const claimableMember = (uname) => {
  if (!PARTICIPANT_NAME_PATTERN.test(uname) || uname === GUEST_USERNAME) return null;
  const participant = (TRIP_CONFIG.participants || []).find((p) => p.username === uname);
  const user = db.prepare('SELECT username, telegram_id, telegram_claim_id FROM users WHERE username = ? AND removed_at IS NULL').get(uname);
  return participant && user ? { participant, user } : null;
};
// The claim is written to `telegram_claim_id`, NEVER to `telegram_id` (D9): `telegram_id` is what POST /api/auth/telegram-login finds a user
// by, and a self-made claim grants no sign-in. The claimed id is read only for photo attribution, the roster's `telegramLinked` and the
// relay's list of who is a participant. A traveller who already has a login id (an organizer's own binding) is "already linked".
app.put('/api/internal/control-plane/participants/:username/telegram', controlPlaneAuth.internal, identityLinkOn, (req, res) => {
  const uname = String(req.params.username);
  const tgId = req.body && req.body.telegramId;
  if (typeof tgId !== 'string' || !TELEGRAM_ID_PATTERN.test(tgId)) return res.status(400).json({ error: 'invalid_telegram_id' });
  const found = claimableMember(uname);
  if (!found) return res.status(404).json({ error: 'user_not_found' });
  if (normalizeOrganizers(TRIP_CONFIG.agent).includes(uname) || controlPlaneAuth.isSecondaryUsername(uname)) {
    return res.status(403).json({ error: 'organizer_not_claimable' });
  }
  if (found.user.telegram_claim_id === tgId) return res.json({ ok: true, unchanged: true });
  // Another traveller holds this id, as a login id or as a claim: nobody is written. (The site is one process and these statements run
  // without an await between them, so no second request can interleave.)
  if (db.prepare('SELECT 1 FROM users WHERE username != ? AND removed_at IS NULL AND (telegram_id = ? OR telegram_claim_id = ?)').get(uname, tgId, tgId)) {
    return res.status(409).json({ error: 'telegram_id_taken' });
  }
  let changes = 0;
  try {
    // One statement: the claim is written only while the traveller has neither a login id nor a claim.
    changes = db.prepare('UPDATE users SET telegram_claim_id = ? WHERE username = ? AND telegram_id IS NULL AND telegram_claim_id IS NULL AND removed_at IS NULL').run(tgId, uname).changes;
  } catch { return res.status(409).json({ error: 'telegram_id_taken' }); }
  if (changes === 0) return res.status(409).json({ error: 'already_linked' });
  found.participant.telegram_claim_id = tgId;
  try { persistConfigChange(); } catch (error) {
    // Not kept: a claim the config cannot hold would be undone by the next boot, which is worse than no claim.
    db.prepare('UPDATE users SET telegram_claim_id = NULL WHERE username = ? AND telegram_claim_id = ?').run(uname, tgId);
    delete found.participant.telegram_claim_id;
    console.error(`telegram_identity.persist_failed: ${error && error.code ? error.code : 'unknown'}`);
    return res.status(500).json({ error: 'persist_failed' });
  }
  res.json({ ok: true });
});
// Clears the CLAIM only, and only if it still equals the id sent, for any traveller (a claimed traveller promoted to organizer since
// included). A login id (`telegram_id`) is never touched here, so a Release can never undo an organizer's own binding.
app.delete('/api/internal/control-plane/participants/:username/telegram', controlPlaneAuth.internal, (req, res) => {
  const uname = String(req.params.username);
  const tgId = req.body && req.body.telegramId;
  if (typeof tgId !== 'string' || !TELEGRAM_ID_PATTERN.test(tgId)) return res.status(400).json({ error: 'invalid_telegram_id' });
  if (!PARTICIPANT_NAME_PATTERN.test(uname)) return res.status(404).json({ error: 'user_not_found' });
  const participant = (TRIP_CONFIG.participants || []).find((p) => p.username === uname);
  const user = db.prepare('SELECT username FROM users WHERE username = ?').get(uname);
  if (!participant && !user) return res.status(404).json({ error: 'user_not_found' });
  // NO organizer refusal here, unlike PUT: a traveller who was claimed and then made an organizer must still be releasable, or the claim
  // would be stranded on them. What protects an organizer is that this clears `telegram_claim_id` and nothing else: their login
  // `telegram_id` is never written by this route, whoever the target is, and the id must still equal the claim.
  const cleared = db.prepare('UPDATE users SET telegram_claim_id = NULL WHERE username = ? AND telegram_claim_id = ?').run(uname, tgId).changes;
  const inConfig = Boolean(participant) && String(participant.telegram_claim_id || '') === tgId;
  if (inConfig) delete participant.telegram_claim_id;
  if (cleared > 0 || inConfig) {
    try { persistConfigChange(); } catch (error) {
      // As PUT: not half done. A Release that the config cannot hold would be undone by the next boot (the boot sync reads the config), so
      // the row and the in-memory field go back as they were and the caller is told, and the two stores keep agreeing.
      if (cleared > 0) db.prepare('UPDATE users SET telegram_claim_id = ? WHERE username = ? AND telegram_claim_id IS NULL').run(tgId, uname);
      if (inConfig) participant.telegram_claim_id = tgId;
      console.error(`telegram_identity.persist_failed: ${error && error.code ? error.code : 'unknown'}`);
      return res.status(500).json({ error: 'persist_failed' });
    }
  }
  res.json({ ok: true, cleared: cleared > 0 });
});
// Photos a person sent before they said who they are: ONLY photos the guest owns and the chat saved move, and only to an active,
// non-secondary participant. The relay names the ids it remembers; the site cannot tell whose photo a guest photo is, so what it
// guarantees is that nothing but a guest chat photo can ever be moved by this route.
app.post('/api/internal/control-plane/photos/credit', controlPlaneAuth.internal, identityLinkOn, (req, res) => {
  const body = req.body || {};
  const uname = body.username;
  const ids = body.photoIds;
  if (typeof uname !== 'string' || !PARTICIPANT_NAME_PATTERN.test(uname)) return res.status(400).json({ error: 'invalid_username' });
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 50 || !ids.every((id) => typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id))) {
    return res.status(400).json({ error: 'invalid_photo_ids' });
  }
  if (!claimableMember(uname) || controlPlaneAuth.isSecondaryUsername(uname)) return res.status(404).json({ error: 'user_not_found' });
  const move = db.prepare("UPDATE photos SET username = ? WHERE id = ? AND username = ? AND source = 'chat'");
  const hide = db.prepare('UPDATE photos SET lat = NULL, lng = NULL, place = NULL, place_source = NULL WHERE id = ? AND username = ?');
  let credited = 0;
  db.transaction(() => {
    for (const id of new Set(ids)) {
      const changed = move.run(uname, id, GUEST_USERNAME).changes;
      credited += changed;
      // As for a WhatsApp sender an organizer identifies: a member who keeps places private owns no place from the moment they own the photo.
      if (changed && !sharesPhotoLocation(uname)) hide.run(id, uname);
    }
  })();
  res.json({ ok: true, credited });
});

// ── A WHATSAPP GROUP MEMBER IS RECOGNISED AS A TRAVELLER (docs/specs/sprint-9/x-whatsapp-identity-link.md) ─────────────────────────────
// Three internal routes the control plane's relay and portal reach through the runtime gateway (control-plane-auth.js `internal`: the
// dedicated key, this trip's id in the header or the body, the owner mapping). Nobody else can: not a member, not the agent key, not an
// organizer's bearer. They are the SAME decisions as the organizer's Photo senders page, made by one function (`assignSenderToMember`),
// keyed by the exchange key instead of an organizer session:
//   GET    .../whatsapp-senders        the site's photo senders, from a CLOSED list of nine fields, NEVER the phone number (AC-5). The ninth,
//                                      `assignedAt`, is when this sender's record here was last DECIDED (an organizer's assignment, Release or "not a member" on the
//                                      Photo senders page, or the control plane's own PUT above: both stamp it), an ISO instant or null: it lets the
//                                      control plane tell a decision made AFTER its own record from an older one
//   PUT    .../whatsapp-senders/:ref   { tripId, username }  this sender IS this member: only where the member has no number and the
//                                      sender no other member; re-credits earlier guest photos; creates the sender if the site never saw it
//   DELETE .../whatsapp-senders/:ref   { tripId, username }  clear ONLY while the sender still names that member (Release, and the undo of a
//                                      claim whose control-plane half failed); photos credited through it go back to the guest
// GET and PUT answer 409 `feature_off` while `whatsapp_identity_link` is not exactly true; DELETE never does (an undo must always work).
// Whether the caller is a member claiming themselves or an organizer confirming is the CONTROL PLANE's decision (it re-reads the roster
// to enforce "members only" for a self-claim); this site cannot tell the two apart and does not pretend to.
const whatsappIdentityOn = (_req, res, next) => (featureOn('whatsapp_identity_link') ? next() : res.status(409).json({ error: 'feature_off' }));
const isoOrNull = (value) => {
  if (typeof value !== 'string' || !value) return null;
  const at = Date.parse(value.includes('T') ? value : `${value.replace(' ', 'T')}Z`);
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
};
app.get('/api/internal/control-plane/whatsapp-senders', controlPlaneAuth.internal, whatsappIdentityOn, (_req, res) => {
  const members = new Set(activeMembers().map((m) => m.username));
  const rows = db.prepare(`SELECT s.sender_ref, s.name, s.username, s.ignored, s.first_seen, s.last_seen,
      s.assigned_at,
      (SELECT MAX(p.uploaded_at) FROM photos p WHERE p.sender_ref = s.sender_ref) AS last_photo_at,
      (SELECT COUNT(*) FROM photos p WHERE p.sender_ref = s.sender_ref) AS photo_count
    FROM whatsapp_senders s ORDER BY s.last_seen DESC LIMIT 500`).all();
  const name = (value) => (typeof value === 'string' && value.trim() ? textRules.cleanText(value, { kind: 'line', max: 80 }) || null : null);
  res.json({
    senders: rows.map((r) => ({
      ref: r.sender_ref,
      name: name(r.name),
      firstSeen: isoOrNull(r.first_seen),
      lastSeen: isoOrNull(r.last_seen),
      lastPhotoAt: isoOrNull(r.last_photo_at),
      photoCount: Number(r.photo_count) || 0,
      // An assignment to a member who has since been removed is not an assignment.
      username: r.username && members.has(r.username) ? r.username : null,
      ignored: r.ignored === 1,
      // When an organizer last decided this sender (assigned, released, or marked "not a member"); null for a sender nobody decided about, and for
      // an assignment made before the column was kept. The column holds the site's own `datetime('now')` (UTC) text; `isoOrNull` reads it as UTC.
      assignedAt: isoOrNull(r.assigned_at),
    })),
  });
});
app.put('/api/internal/control-plane/whatsapp-senders/:ref', controlPlaneAuth.internal, whatsappIdentityOn, (req, res) => {
  const ref = String(req.params.ref);
  const username = req.body && req.body.username;
  if (!SENDER_REF.test(ref)) return res.status(400).json({ error: 'invalid_sender' });
  if (typeof username !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(username)) return res.status(400).json({ error: 'invalid_username' });
  if (!activeMembers().some((m) => m.username === username)) return res.status(404).json({ error: 'user_not_found' });
  const { outcome, recredited } = assignSenderToMember(ref, username, 'control-plane', { create: true, free: true });
  if (outcome === 'unchanged') return res.json({ ok: true, unchanged: true, recredited: 0 });
  if (outcome === 'already_assigned') return res.status(409).json({ error: 'already_linked' });
  if (outcome === 'sender_taken') return res.status(409).json({ error: 'sender_taken' });
  if (outcome === 'sender_ignored') return res.status(409).json({ error: 'sender_ignored' });
  res.json({ ok: true, recredited });
});
app.delete('/api/internal/control-plane/whatsapp-senders/:ref', controlPlaneAuth.internal, (req, res) => {
  const ref = String(req.params.ref);
  const username = req.body && req.body.username;
  if (!SENDER_REF.test(ref)) return res.status(400).json({ error: 'invalid_sender' });
  if (typeof username !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(username)) return res.status(400).json({ error: 'invalid_username' });
  const { cleared, returned } = unassignSender(ref, 'control-plane', { onlyUsername: username });
  res.json({ ok: true, cleared, returned });
});
// ── THE CONTROL PLANE'S IDENTITY RECORD, MIRRORED HERE (single-message-identity project, PR 5; docs spec section 5) ─────────────────────────────
//   PUT /api/internal/control-plane/identities   { tripId, identities: [ { channel, senderKey, username, state, firstSeen, lastSeen, lastPhotoAt, decidedBy } ] }
// Behind the same exchange-key gate as every route above (`controlPlaneAuth.internal`: the dedicated key, this site's own trip id, the owner
// mapping): a member, the agent key and an organizer's bearer cannot reach it. THE BODY'S `tripId` is only the gate's own check against the
// manifest; nothing here reads it as data. The set is REPLACED WHOLE in one transaction (idempotent: the same body twice leaves the same rows), and
// a refused request writes nothing.
//   - strict shape: exactly `tripId` and `identities` in the body, exactly the eight fields in a row, at most MAX_IDENTITY_ROWS rows, one row per
//     (channel, senderKey); a sender key must have its channel's shape (Telegram digits, `wa_` + 32 hex, `webu_` + 32 hex). Anything else: 400,
//     nothing stored.
//   - a `username` is stored ONLY if it is an ACTIVE roster member of this site (`activeMembers()`, the people the family sees). A row that names
//     anyone else is NOT stored and is counted in `refused`: the site never vouches for a name its own roster does not. (The row is dropped
//     whole, not stored without a name: the control plane's push is a replace, so the next one that lists the sender with a good name restores it.)
//   - the answer is two counts: `{ ok, stored, refused }`. The sender key, the username and every time are in NO response byte.
// 409 `feature_off` while `single_identity` is not exactly true here (the control plane pushes the switch; an unknown or unpushed value is off).
const singleIdentityOn = (_req, res, next) => (featureOn('single_identity') ? next() : res.status(409).json({ error: 'feature_off' }));
const MAX_IDENTITY_ROWS = 500;
const IDENTITY_KEY_SHAPES = { telegram: /^[0-9]{1,20}$/, whatsapp: /^wa_[0-9a-f]{32}$/, web: /^webu_[0-9a-f]{32}$/ };
const IDENTITY_STATES = new Set(['seen', 'left', 'ignored']);
const IDENTITY_DECIDERS = new Set(['organizer', 'self', 'system', 'site']);
const IDENTITY_ROW_FIELDS = ['channel', 'senderKey', 'username', 'state', 'firstSeen', 'lastSeen', 'lastPhotoAt', 'decidedBy'];
const ISO_INSTANT_STRICT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const isInstant = (value) => typeof value === 'string' && value.length <= 30 && ISO_INSTANT_STRICT.test(value) && Number.isFinite(Date.parse(value));
function checkedIdentityRow(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  const keys = Object.keys(row);
  if (keys.length !== IDENTITY_ROW_FIELDS.length || !IDENTITY_ROW_FIELDS.every((field) => Object.prototype.hasOwnProperty.call(row, field))) return null;
  const { channel, senderKey, username, state, firstSeen, lastSeen, lastPhotoAt, decidedBy } = row;
  if (typeof channel !== 'string' || !Object.prototype.hasOwnProperty.call(IDENTITY_KEY_SHAPES, channel)) return null;
  if (typeof senderKey !== 'string' || !IDENTITY_KEY_SHAPES[channel].test(senderKey)) return null;
  if (username !== null && (typeof username !== 'string' || !PARTICIPANT_NAME_PATTERN.test(username))) return null;
  if (typeof state !== 'string' || !IDENTITY_STATES.has(state)) return null;
  if (!isInstant(firstSeen) || !isInstant(lastSeen)) return null;
  if (lastPhotoAt !== null && !isInstant(lastPhotoAt)) return null;
  if (decidedBy !== null && (typeof decidedBy !== 'string' || !IDENTITY_DECIDERS.has(decidedBy))) return null;
  return { channel, senderKey, username, state, firstSeen, lastSeen, lastPhotoAt, decidedBy };
}
app.put('/api/internal/control-plane/identities', controlPlaneAuth.internal, singleIdentityOn, (req, res) => {
  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return res.status(400).json({ error: 'invalid_identities' });
  const bodyKeys = Object.keys(body);
  if (bodyKeys.length !== 2 || !bodyKeys.includes('tripId') || !bodyKeys.includes('identities')) return res.status(400).json({ error: 'invalid_identities' });
  const rows = body.identities;
  if (!Array.isArray(rows) || rows.length > MAX_IDENTITY_ROWS) return res.status(400).json({ error: 'invalid_identities' });
  const checked = rows.map(checkedIdentityRow);
  if (!checked.every(Boolean)) return res.status(400).json({ error: 'invalid_identities' });
  if (new Set(checked.map((row) => `${row.channel}\u0000${row.senderKey}`)).size !== checked.length) return res.status(400).json({ error: 'invalid_identities' });
  const members = new Set(activeMembers().map((m) => m.username));
  const keep = checked.filter((row) => row.username === null || members.has(row.username));
  const insert = db.prepare('INSERT INTO identity_mirror (channel, sender_key, username, state, first_seen, last_seen, last_photo_at, decided_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const at = new Date().toISOString();
  db.transaction(() => {
    db.prepare('DELETE FROM identity_mirror').run();
    for (const row of keep) insert.run(row.channel, row.senderKey, row.username, row.state, row.firstSeen, row.lastSeen, row.lastPhotoAt, row.decidedBy, at);
  })();
  res.json({ ok: true, stored: keep.length, refused: checked.length - keep.length });
});
// A caption said AFTER a photo was saved ("here are five photos" ... "Sunset at the market"): put on the chat photos it names, only where
// they have none, so an organizer's or the sender's own caption is never overwritten. Same cleaning as a caption sent with the photo.
app.post('/api/internal/control-plane/photo-captions', controlPlaneAuth.internal, chatPhotosOn, (req, res) => {
  const body = req.body || {};
  const keys = body.messageKeys;
  if (!Array.isArray(keys) || keys.length === 0 || keys.length > 50
    || !keys.every((key) => typeof key === 'string' && /^[A-Za-z0-9:_-]{1,120}$/.test(key))) return res.status(400).json({ error: 'invalid_message_key' });
  if (typeof body.caption !== 'string') return res.status(400).json({ error: 'invalid_caption' });
  const caption = textRules.cleanText(body.caption, { kind: 'multiline', max: 500 });
  if (!caption) return res.status(400).json({ error: 'invalid_caption' });
  const update = db.prepare("UPDATE photos SET caption = ? WHERE source = 'chat' AND source_ref = ? AND (caption IS NULL OR caption = '')");
  let updated = 0;
  db.transaction(() => { for (const key of keys) updated += update.run(caption, key).changes; })();
  res.json({ ok: true, updated });
});

// PHOTOS ATTACHED IN THE WEB CHAT go to the album too (owner's request 2026-12-03), exactly as a photo posted in the trip's Telegram or
// WhatsApp group does: when `chat_photos_to_album` is on AND the organizer's automatic saving is on. The site knows who sent it (the
// signed-in member, so no guest and nobody to identify later) and when; the stop is found from where the member said they were when they
// shared a location with an addressed message (the nearest stop within 60 km that has coordinates), else from the day. Words written with
// a family-only message are the photo's caption; words addressed to the companion are a question, not a caption. A retry, or the same
// file again, saves nothing twice (the file's id is the key). Never able to fail the message that carried the photo.
// ── Where a photo was taken, and whether it is one we already have (owner's report 2026-12-03) ─────────────────────────────────────
// The photo's own GPS point and day (a JPEG's EXIF block) are read at every save: the stop is the nearest one that has coordinates within
// 60 km, else the one the day belongs to; the point is kept for the memory album and NEVER served; and a city name for it is asked of
// OpenStreetMap in the background, from a point rounded to about a kilometre and nothing else (photo-meta.js). The SAME image is never saved
// twice: the file's hash is the key, whoever sends it (the companion's add_photo after the site already took it, a retry, a forward).
const placeLookup = createPlaceLookup({
  enabled: process.env.PLACE_LOOKUP !== 'off',
  ...(process.env.PLACE_LOOKUP_URL ? { baseUrl: process.env.PLACE_LOOKUP_URL } : {}),
  ...(process.env.PLACE_LOOKUP_GAP_MS ? { minGapMs: Number(process.env.PLACE_LOOKUP_GAP_MS) } : {}),
});
const PHOTO_TAKEN_MAX_AGE_DAYS = 400;
function plausibleDay(day) {
  if (!day) return null;
  const ms = Date.parse(`${day}T12:00:00Z`);
  const now = Date.now();
  return Number.isFinite(ms) && ms <= now + 2 * 86_400_000 && ms >= now - PHOTO_TAKEN_MAX_AGE_DAYS * 86_400_000 ? day : null;
}
function stopForPhoto({ lat, lng, takenDay, fallbackMs }) {
  const point = Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null;
  return (point && nearestStopTo(point)) || (takenDay && journey.stopOnDay(takenDay)) || journey.stopOnDay(journey.dayAt(new Date(fallbackMs))) || 'general';
}
function notePhotoPlace(id, lat, lng) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
  placeLookup(lat, lng).then((name) => {
    if (!name) return;
    // The lookup is slow: the member may have turned places off since it was asked. Their choice, read now, wins.
    const row = db.prepare('SELECT username, privacy_owner FROM photos WHERE id = ?').get(id);
    if (!row || !sharesPhotoLocation(row.privacy_owner || row.username)) return;
    db.prepare('UPDATE photos SET place = ? WHERE id = ? AND place IS NULL').run(name, id);
  }).catch(() => {});
}
// For a person who keeps their photos' place to themselves: the photo row keeps no position, no place name and no use of the point shared
// with its message. Its day stays. (The FILE is not touched: what a viewer receives is decided when it is sent, by `photoGate`.)
function withoutPhotoLocation(meta) {
  const { lat, lng, ...rest } = meta || {};
  return rest;
}
// With `username` only that person's own copy counts: one member's upload never swallows another's (their caption, album and delete right).
const photoWithSameBytes = (sha, username) => (username
  ? db.prepare('SELECT * FROM photos WHERE content_sha256 = ? AND username = ? ORDER BY uploaded_at LIMIT 1').get(sha, username)
  : db.prepare('SELECT * FROM photos WHERE content_sha256 = ? ORDER BY uploaded_at LIMIT 1').get(sha));

// Photos saved before this existed have no point, day, hash or place: read their files once, in the background, a little after boot,
// and name the places a second apart. A photo whose file is gone or unreadable is marked checked and left as it is.
async function backfillPhotoMeta() {
  try {
    const rows = db.prepare('SELECT id, filename, username, privacy_owner FROM photos WHERE exif_checked_at IS NULL ORDER BY uploaded_at DESC LIMIT 500').all();
    for (const row of rows) {
      if (!sharesPhotoLocation(row.privacy_owner || row.username)) { db.prepare("UPDATE photos SET exif_checked_at = datetime('now') WHERE id = ?").run(row.id); continue; }
      let meta = null;
      try { meta = readPhotoMeta(fs.readFileSync(path.join(UPLOADS_DIR, row.filename))); } catch { meta = null; }
      db.prepare(`UPDATE photos SET exif_checked_at = datetime('now'),
          content_sha256 = COALESCE(content_sha256, ?), taken_at = COALESCE(taken_at, ?), lat = COALESCE(lat, ?), lng = COALESCE(lng, ?) WHERE id = ?`)
        .run(meta ? meta.sha256 : null, meta && meta.takenAt ? meta.takenAt : null, meta && Number.isFinite(meta.lat) ? meta.lat : null, meta && Number.isFinite(meta.lng) ? meta.lng : null, row.id);
      if (meta && Number.isFinite(meta.lat)) notePhotoPlace(row.id, meta.lat, meta.lng);
    }
    if (rows.length === 500) setTimeout(backfillPhotoMeta, 5000).unref?.();
  } catch (error) {
    console.error(`photo.backfill_failed: ${error && error.code ? error.code : 'unknown'}`);
  }
}
setTimeout(backfillPhotoMeta, Number(process.env.PHOTO_BACKFILL_DELAY_MS) || 15_000).unref?.();

const WEB_PHOTO_NEAREST_STOP_KM = 60;
const WEB_PHOTO_MAX_PER_MESSAGE = 10;
function kmBetween(a, b) {
  const rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}
function nearestStopTo(point) {
  let best = null;
  for (const phase of tripStructure.effectiveConfig().phases || []) {
    const at = phase && phase.mapStop;
    if (!at || !Number.isFinite(at.lat) || !Number.isFinite(at.lng) || !phase.id) continue;
    const km = kmBetween(point, at);
    if (!best || km < best.km) best = { id: phase.id, km };
  }
  return best && best.km <= WEB_PHOTO_NEAREST_STOP_KM ? best.id : null;
}
// ONE copy of a photo attached in the web chat (owner's request, 2026-12-05). The chat keeps the file at DATA_DIR/chat-attachments/<id>;
// the album's entry is a second NAME for that same file (a hard link in UPLOADS_DIR), so the bytes are on disk once and both routes
// keep their own rules: the album serves `uploads/<name>` with its signed links, the chat serves `chat-attachments/<id>` by the message's
// audience. Because they are two names for one file, deleting one never touches the other, and the disk gives the bytes back when the
// last name goes: the album's delete unlinks its name, the chat sweep unlinks the other. Nothing here rewrites either name: the bytes on
// disk are what the member sent, and what a viewer receives is decided when it is sent (photoGate), so the two names cannot part.
// A volume that cannot link (another device, a share that forbids it) gets a copy instead, and says so in the log.
function linkOrCopyPhoto(source, destination, bytes) {
  try {
    fs.linkSync(source, destination);
    return 'linked';
  } catch (error) {
    if (error && error.code === 'EEXIST') throw error;
    console.error(`chat_photo.link_failed: ${error && error.code ? error.code : 'unknown'}; a separate copy was written`);
    fs.writeFileSync(destination, bytes, { flag: 'wx' });
    return 'copied';
  }
}
// Whether a photo of this member's will reach the album when its message is sent: the same gate savePhotosFromWebChat applies first.
// The file is stored exactly as the member sent it and is never rewritten: a member who keeps places private has the position cut out of
// every copy that is SENT to anyone else (photoGate, whichever name they ask by), and a later change of mind reaches old photos too.
// `deliberate` is the sender's own "Share to the trip album" on a private photo (trip-chat.js share-to-album). The organizer's automatic
// saving is about photos reaching the album ON THEIR OWN, so it does not stop a share the sender chose (owner, 2026-12-25). The trip's
// `chat_photos_to_album` switch and the sender still being on the trip apply to both.
const webChatPhotosReachAlbum = (username, { deliberate = false } = {}) => featureOn('chat_photos_to_album')
  && (deliberate === true || journey.tripSettings().group_photo_autosave === true)
  && Boolean(db.prepare('SELECT 1 FROM users WHERE username = ? AND removed_at IS NULL').get(username));
function savePhotosFromWebChat({ username, text, addressed, createdAt, files, location, deliberate = false }) {
  if (!webChatPhotosReachAlbum(username, { deliberate })) return;
  const caption = !addressed && text ? (textRules.cleanText(text, { kind: 'multiline', max: 500 }) || '') : '';
  const sentMs = Number.isFinite(Date.parse(createdAt)) ? Date.parse(createdAt) : Date.now();
  const sentAt = new Date(sentMs).toISOString();
  let first = true;
  for (const file of files.slice(0, WEB_PHOTO_MAX_PER_MESSAGE)) {
    try {
      const messageKey = `web:${file.id}`;
      if (db.prepare('SELECT 1 FROM photos WHERE source_ref = ?').get(messageKey)) continue;
      if (!(file.size > 0 && file.size <= CHAT_PHOTO_MAX_BYTES)) continue;
      const bytes = fs.readFileSync(file.path);
      const extension = chatPhotoExtension(bytes); // sniffed from the bytes, as for every chat photo: a PDF or a video is not one
      if (!extension) continue;
      let meta = readPhotoMeta(bytes);
      const shares = sharesPhotoLocation(username);
      if (!shares) meta = withoutPhotoLocation(meta);
      if (photoWithSameBytes(meta.sha256, username)) continue; // the companion, a retry or another chat already put this very image in the album
      // The photo's own GPS beats the point the member shared with the message, which beats the day.
      // The photo's own point (its EXIF data) is its location. Only when it has none, the member's current location sent with the message stands in for it (owner's decision, 2026-12-03). Never served as coordinates, only as a town name.
      const where = location && Number.isFinite(location.lat) && Number.isFinite(location.lng) ? { lat: location.lat, lng: location.lng } : null;
      const own = Number.isFinite(meta.lat) ? { lat: meta.lat, lng: meta.lng } : (shares ? where : null);
      const phase = stopForPhoto({ ...(own || {}), takenDay: plausibleDay(meta.takenDay), fallbackMs: sentMs });
      const filename = `${Date.now()}-${Math.random().toString(36).slice(2)}${extension}`;
      const filePath = path.join(UPLOADS_DIR, filename);
      const originalName = `chat-photo${extension}`;
      const id = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
      linkOrCopyPhoto(file.path, filePath, bytes);
      try {
        db.transaction(() => {
          db.prepare('INSERT INTO photos (id, filename, original_name, phase, caption, username, uploaded_at, source, source_ref, lat, lng, taken_at, content_sha256, exif_checked_at, place_source) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
            .run(id, filename, originalName, phase, first ? caption : '', username, sentAt, 'chat', messageKey, own ? own.lat : null, own ? own.lng : null, meta.takenAt || null, meta.sha256, sentAt, own ? (Number.isFinite(meta.lat) ? 'photo' : 'shared') : null);
          photoLibrary.enqueueUpload(id, phase);
        })();
      } catch (error) {
        try { fs.unlinkSync(filePath); } catch {} // the album's name only: the chat's own file is never removed here
        throw error;
      }
      first = false;
      notePhotoPlace(id, own ? own.lat : NaN, own ? own.lng : NaN);
      pushPhotoToImmich({ filePath, originalName, mime: { '.jpg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp', '.heic': 'image/heic' }[extension], size: bytes.length, id, phase, now: sentAt, owner: username });
    } catch (error) {
      console.error(`chat_photo.web_save_failed: ${error && error.code ? error.code : 'unknown'}`);
    }
  }
}
// The trip's name, from the dashboard's "Edit trip" (x-dashboard-user-pages S4), through the runtime gateway with the trip's own key.
// The control plane has already checked that the caller is the trip's owner; the site checks the text again and keeps its own copy.
app.post('/api/internal/control-plane/trip-details', controlPlaneAuth.internal, (req, res) => {
  const body = req.body || {};
  if (typeof body.title !== 'string') return res.status(400).json({ error: 'invalid_title' });
  const title = textRules.cleanText(body.title, { kind: 'line', max: 80 });
  if (!title || [...title].length < 2) return res.status(400).json({ error: 'invalid_title' });
  const by = typeof body.updatedBy === 'string' && /^[A-Za-z0-9._:-]{1,64}$/.test(body.updatedBy) ? body.updatedBy : null;
  // The first edit keeps what the file said, so the original can always be brought back.
  const originalTitle = (TRIP_CONFIG.meta && typeof TRIP_CONFIG.meta.title === 'string') ? TRIP_CONFIG.meta.title : null;
  const originalTitleEn = (TRIP_CONFIG.meta && typeof TRIP_CONFIG.meta.title_en === 'string') ? TRIP_CONFIG.meta.title_en : null;
  db.prepare(`INSERT INTO trip_details (id, title, updated_at, updated_by, original_title, original_title_en) VALUES (1, ?, datetime('now'), ?, ?, ?)
              ON CONFLICT(id) DO UPDATE SET title = excluded.title, updated_at = excluded.updated_at, updated_by = excluded.updated_by`).run(title, by, originalTitle, originalTitleEn);
  applyTripDetails();
  res.json({ ok: true, title });
});

app.post('/api/internal/control-plane/photo-notice', controlPlaneAuth.internal, chatPhotosOn, (_req, res) => {
  // Acknowledged only while automatic saving is on: a notice for a setting that is off is not one that was given.
  if (journey.tripSettings().group_photo_autosave === true) journey.ackAutosaveNotice();
  res.json({ ok: true });
});

// WHAT THE CONTROL PLANE'S MIRROR SAYS ABOUT ONE WHATSAPP SENDER, for the photo route (single-message-identity PR 6a; `identity_mirror` is written only
// by the control plane's PUT, above). Returns null (use this site's own Photo senders list, as before) unless BOTH `single_identity` and
// `single_identity_read` are exactly on AND the mirror holds a decision for the sender: an `ignored`/`left` row, a row naming a traveller, or a nameless
// row an organizer or the site decided (a Release, a removal). An undecided sender, one the mirror does not hold, and a sender whose own list entry was
// decided here AFTER the mirror was last pushed (an organizer's assignment the control plane has not followed yet) are the site's own list's. When it
// answers, `username` is the traveller to credit (the row names one and is `seen`), else null: the photo is the guest's, whatever this site's list says.
function mirroredSenderDecision(senderRef, siteRecord) {
  if (!featureOn('single_identity') || !featureOn('single_identity_read')) return null;
  let row;
  try { row = db.prepare("SELECT username, state, decided_by, updated_at FROM identity_mirror WHERE channel = 'whatsapp' AND sender_key = ?").get(senderRef); } catch { return null; }
  if (!row) return null;
  const decided = row.decided_by === 'organizer' || row.decided_by === 'site' || row.decided_by === 'self' || row.decided_by === 'system';
  if (!decided && row.username === null && row.state !== 'ignored' && row.state !== 'left') return null;
  const pushed = Date.parse(row.updated_at);
  const here = siteRecord && siteRecord.assigned_at ? Date.parse(isoOrNull(siteRecord.assigned_at) || '') : NaN;
  if (!Number.isFinite(pushed) || (Number.isFinite(here) && here > pushed)) return null;
  // A name is credited only from a row that says how and by whom it was decided (the control plane's resolver answers nobody for one that does not).
  return { username: row.state === 'seen' && decided && typeof row.username === 'string' ? row.username : null };
}

app.post('/api/internal/control-plane/photos', controlPlaneAuth.internal, chatPhotosOn, (req, res) => {
  const body = req.body || {};
  const mode = body.mode;
  if (mode !== 'auto' && mode !== 'requested') return res.status(400).json({ error: 'invalid_mode' });
  const sender = body.sender === null || body.sender === undefined ? null : body.sender;
  if (sender !== null && !(typeof sender === 'string' && /^\d{1,20}$/.test(sender))) return res.status(400).json({ error: 'invalid_sender' });
  // A WhatsApp sender has no Telegram id: the relay names the participant its own control plane linked that person to. Checked here
  // against the site's own users (never trusted), and never together with a Telegram id: one way to say who, not two.
  const senderUsername = body.senderUsername === null || body.senderUsername === undefined ? null : body.senderUsername;
  if (senderUsername !== null && !(typeof senderUsername === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(senderUsername))) return res.status(400).json({ error: 'invalid_sender' });
  if (sender !== null && senderUsername !== null) return res.status(400).json({ error: 'invalid_sender' });
  // A WhatsApp sender nobody linked to a member (x-whatsapp-photo-senders): the relay's stable id for them, and who WhatsApp says they
  // are, for an organizer to identify once. Never together with a link (a Telegram id or a username), and a name or number needs the id.
  const senderRef = body.senderRef === null || body.senderRef === undefined ? null : body.senderRef;
  if (senderRef !== null && !(typeof senderRef === 'string' && /^wa_[0-9a-f]{32}$/.test(senderRef))) return res.status(400).json({ error: 'invalid_sender' });
  const senderPhone = body.senderPhone === null || body.senderPhone === undefined ? null : body.senderPhone;
  if (senderPhone !== null && !(typeof senderPhone === 'string' && /^[0-9]{7,15}$/.test(senderPhone))) return res.status(400).json({ error: 'invalid_sender' });
  if (body.senderName !== undefined && body.senderName !== null && typeof body.senderName !== 'string') return res.status(400).json({ error: 'invalid_sender' });
  const senderName = typeof body.senderName === 'string' ? (textRules.cleanText(body.senderName, { kind: 'line', max: 80 }) || null) : null;
  if ((senderRef !== null || senderPhone !== null || senderName !== null) && (sender !== null || senderUsername !== null || senderRef === null)) return res.status(400).json({ error: 'invalid_sender' });
  const messageKey = body.messageKey;
  if (typeof messageKey !== 'string' || !/^[A-Za-z0-9:_-]{1,120}$/.test(messageKey)) return res.status(400).json({ error: 'invalid_message_key' });
  // What the sender wrote with the photo. Cleaned by the same rules as the family's other free text (no markup-capable or invisible
  // characters, capped) and never a reason to lose the photo: text that cannot be cleaned is dropped and the photo is saved without it.
  if (body.caption !== undefined && body.caption !== null && typeof body.caption !== 'string') return res.status(400).json({ error: 'invalid_caption' });
  const caption = typeof body.caption === 'string' ? (textRules.cleanText(body.caption, { kind: 'multiline', max: 500 }) || '') : '';
  if (typeof body.data !== 'string' || body.data.length === 0 || body.data.length > Math.ceil(CHAT_PHOTO_MAX_BYTES / 3) * 4 + 8) {
    return res.status(400).json({ error: 'invalid_photo' });
  }
  const settings = journey.tripSettings();
  // The setting, enforced here and not only by the relay (AC-9): an automatic save with automatic saving off is refused.
  if (mode === 'auto' && settings.group_photo_autosave !== true) return res.status(409).json({ error: 'autosave_off' });

  // The same photo again (a retry after a timeout, an edited message): the photo already saved, nothing written.
  const existing = db.prepare('SELECT id, username, phase FROM photos WHERE source_ref = ?').get(messageKey);
  if (existing) return res.json({ ok: true, duplicate: true, photo: { id: existing.id, phase: existing.phase, username: existing.username, guest: existing.username === GUEST_USERNAME } });

  let bytes = Buffer.from(body.data, 'base64');
  if (bytes.length === 0 || bytes.length > CHAT_PHOTO_MAX_BYTES) return res.status(400).json({ error: 'invalid_photo' });
  const extension = chatPhotoExtension(bytes);
  if (!extension) return res.status(400).json({ error: 'unsupported_file_type' });
  // The same image again (another group, a forward, the companion's own add_photo): the photo already in the album is the answer.
  let meta = readPhotoMeta(bytes);

  const participant = sender
    // A login id first, then an id the person claimed from the group (x-telegram-identity-link): both name the same traveller for a photo.
    ? (db.prepare('SELECT username FROM users WHERE telegram_id = ? AND removed_at IS NULL').get(sender)
      || db.prepare('SELECT username FROM users WHERE telegram_claim_id = ? AND removed_at IS NULL').get(sender))
    // A secondary organizer's local name (org-<hash>, derived from an internal id) is never attributable by name: it is a guest here.
    : senderUsername && !controlPlaneAuth.isSecondaryUsername(senderUsername)
      ? db.prepare('SELECT username FROM users WHERE username = ? AND removed_at IS NULL').get(senderUsername)
      : null;
  // An organizer's earlier assignment of this WhatsApp sender credits the photo; the sender's record decides what is kept about them.
  const senderRecord = senderRef ? db.prepare('SELECT username, ignored, assigned_at FROM whatsapp_senders WHERE sender_ref = ?').get(senderRef) : null;
  // THE CONTROL PLANE'S RECORD (single-message-identity PR 6a), only while `single_identity` AND `single_identity_read` are exactly on: a sender the
  // mirror holds a DECISION for is credited as the mirror says, not by this site's older Photo senders list (which still maps a removed member's
  // number to a username that may belong to somebody else by now). `null`: the old answer, below, unchanged.
  const mirrored = senderRef ? mirroredSenderDecision(senderRef, senderRecord) : null;
  let credited = participant;
  if (!credited && mirrored) {
    if (mirrored.username) {
      credited = db.prepare('SELECT username FROM users WHERE username = ? AND removed_at IS NULL').get(mirrored.username) || null;
      if (credited && controlPlaneAuth.isSecondaryUsername(credited.username)) credited = null;
    }
  } else if (!credited && senderRecord && senderRecord.username) {
    credited = db.prepare('SELECT username FROM users WHERE username = ? AND removed_at IS NULL').get(senderRecord.username) || null;
    if (credited && controlPlaneAuth.isSecondaryUsername(credited.username)) credited = null;
  }
  // The member an organizer assigned has since been removed (or is no organizer-local name): the assignment lapses, and the sender waits
  // for an organizer again instead of being stuck, hidden from the list, as the guest. (Not when the mirror decided: this site's own list is
  // not what credited, and it is not rewritten from the control plane's answer.)
  const lapsed = !mirrored && Boolean(senderRecord && senderRecord.username && !credited);
  if (lapsed) db.prepare('UPDATE whatsapp_senders SET username = NULL, assigned_by = NULL, assigned_at = NULL WHERE sender_ref = ?').run(senderRef);
  if (!credited && settings.group_photo_autosave !== true) return res.status(403).json({ error: 'guest_requires_autosave' });
  const owner = credited ? credited.username : GUEST_USERNAME;
  if (!sharesPhotoLocation(owner)) meta = withoutPhotoLocation(meta);
  const sameBytes = photoWithSameBytes(meta.sha256, owner);
  if (sameBytes) return res.json({ ok: true, duplicate: true, photo: { id: sameBytes.id, phase: sameBytes.phase, username: sameBytes.username, guest: sameBytes.username === GUEST_USERNAME } });

  // When it was sent decides the day, and the day decides the stop; a trip with no stop on that day files it as 'general'.
  const parsedSent = typeof body.sentAt === 'string' ? Date.parse(body.sentAt) : NaN;
  const sentMs = Number.isFinite(parsedSent) && parsedSent <= Date.now() + 86_400_000 ? parsedSent : Date.now();
  const sentAt = new Date(sentMs).toISOString();
  const phase = stopForPhoto({ lat: meta.lat, lng: meta.lng, takenDay: plausibleDay(meta.takenDay), fallbackMs: sentMs });

  const filename = `${Date.now()}-${Math.random().toString(36).slice(2)}${extension}`;
  const filePath = path.join(UPLOADS_DIR, filename);
  const originalName = `chat-photo${extension}`;
  const id = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(filePath, bytes, { flag: 'wx' });
    db.transaction(() => {
      db.prepare('INSERT INTO photos (id, filename, original_name, phase, caption, username, uploaded_at, source, source_ref, sender_ref, lat, lng, taken_at, content_sha256, exif_checked_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(id, filename, originalName, phase, caption, owner, sentAt, 'chat', messageKey, senderRef, Number.isFinite(meta.lat) ? meta.lat : null, Number.isFinite(meta.lng) ? meta.lng : null, meta.takenAt || null, meta.sha256, sentAt);
      if (senderRef) {
        // A sender an organizer already identified keeps nothing but the id; any other sender's name and number are refreshed.
        const identified = senderRecord && ((senderRecord.username && !lapsed) || senderRecord.ignored === 1);
        db.prepare(`INSERT INTO whatsapp_senders (sender_ref, name, phone, first_seen, last_seen) VALUES (?,?,?,?,?)
                    ON CONFLICT(sender_ref) DO UPDATE SET last_seen = excluded.last_seen${identified ? '' : ', name = COALESCE(excluded.name, name), phone = COALESCE(excluded.phone, phone)'}`)
          .run(senderRef, identified ? null : senderName, identified ? null : senderPhone, sentAt, sentAt);
      }
      photoLibrary.enqueueUpload(id, phase);
    })();
  } catch (error) {
    try { fs.unlinkSync(filePath); } catch {}
    // A concurrent save of the same message won the unique index: that photo is the answer.
    const raced = db.prepare('SELECT id, username, phase FROM photos WHERE source_ref = ?').get(messageKey);
    if (raced) return res.json({ ok: true, duplicate: true, photo: { id: raced.id, phase: raced.phase, username: raced.username, guest: raced.username === GUEST_USERNAME } });
    console.error(`chat_photo.save_failed: ${error && error.code ? error.code : 'unknown'}`);
    return res.status(500).json({ error: 'save_failed' });
  }
  notePhotoPlace(id, meta.lat, meta.lng);
  pushPhotoToImmich({ filePath, originalName, mime: { '.jpg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp', '.heic': 'image/heic' }[extension], size: bytes.length, id, phase, now: sentAt, owner });
  res.json({ ok: true, duplicate: false, photo: { id, phase, username: owner, guest: !credited } });
});

// ── WHATSAPP PHOTO SENDERS (x-whatsapp-photo-senders) ─────────────────────────────────────────────────────────────
// Organizers only (never a member): who sent the group photos nobody linked to a member, with the number WhatsApp gave. The site
// suggests a member when the display name equals exactly one member's name and never credits on its own: an organizer assigns once,
// the sender's earlier photos are re-credited and later ones follow, and the name and number are erased.
// The agent key is the companion's, and a companion reads what travellers write: the full numbers of the family's phones are for an
// organizer's own session alone (a main or a secondary organizer), never for a key a model holds.
const organizerSessionOnly = [organizerOrAgentRequired, (req, res, next) => (req.user && req.user.isAgent ? res.status(403).json({ error: 'organizer_only' }) : next())];
const SENDER_REF = /^wa_[0-9a-f]{32}$/;
const foldName = (value) => String(value || '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
const activeMembers = () => db.prepare('SELECT username, name, name_en FROM users WHERE removed_at IS NULL ORDER BY username').all()
  .filter((u) => u.username !== GUEST_USERNAME && !controlPlaneAuth.isSecondaryUsername(u.username));

app.get('/api/photo-senders', organizerSessionOnly, (req, res) => {
  const includeIgnored = req.query.ignored === '1';
  const rows = db.prepare(`SELECT * FROM (
      SELECT s.sender_ref, s.name, s.phone, s.ignored, s.first_seen, s.last_seen,
        (SELECT COUNT(*) FROM photos p WHERE p.sender_ref = s.sender_ref AND p.username = ?) AS photo_count
      FROM whatsapp_senders s WHERE s.username IS NULL ${includeIgnored ? '' : 'AND s.ignored = 0'}
    ) WHERE photo_count > 0 OR ? = 1 ORDER BY last_seen DESC LIMIT 200`).all(GUEST_USERNAME, includeIgnored ? 1 : 0);
  const members = activeMembers();
  // Not more than one WhatsApp number per person: who already has one, and (for data made before that rule) who has several.
  const held = db.prepare('SELECT sender_ref, username, last_seen FROM whatsapp_senders WHERE username IS NOT NULL AND ignored = 0 ORDER BY last_seen DESC').all();
  const takenBy = new Set(held.map((h) => h.username));
  const duplicates = members.filter((m) => held.filter((h) => h.username === m.username).length > 1).map((m) => ({
    username: m.username,
    senders: held.filter((h) => h.username === m.username).map((h) => ({
      id: h.sender_ref,
      lastSeen: h.last_seen,
      photoCount: db.prepare('SELECT COUNT(*) AS n FROM photos WHERE sender_ref = ? AND username = ?').get(h.sender_ref, m.username).n,
      photoIds: db.prepare('SELECT id FROM photos WHERE sender_ref = ? AND username = ? ORDER BY uploaded_at DESC LIMIT 4').all(h.sender_ref, m.username).map((p) => p.id),
    })),
  }));
  const senders = rows.map((s) => {
    const wanted = foldName(s.name);
    // A member who already has a number is never suggested: the suggestion would only lead to the refusal on assign.
    const matches = wanted ? members.filter((m) => !takenBy.has(m.username) && (foldName(m.name) === wanted || foldName(m.name_en) === wanted)) : [];
    return {
      id: s.sender_ref,
      name: s.name,
      phone: s.phone,
      photoCount: s.photo_count,
      firstSeen: s.first_seen,
      lastSeen: s.last_seen,
      ignored: s.ignored === 1,
      photoIds: db.prepare('SELECT id FROM photos WHERE sender_ref = ? AND username = ? ORDER BY uploaded_at DESC LIMIT 4').all(s.sender_ref, GUEST_USERNAME).map((p) => p.id),
      suggested: matches.length === 1 ? matches[0].username : null,
    };
  });
  // The numbers an organizer has already decided: who each is credited to, and the ones marked "not a member". Their name and number were
  // erased when they were decided, so a row is told apart by the member and the photos. Listed so a mistake can be seen and fixed.
  const memberNames = new Set(members.map((m) => m.username));
  const assigned = held.filter((h) => memberNames.has(h.username)).map((h) => ({
    id: h.sender_ref,
    username: h.username,
    lastSeen: h.last_seen,
    photoCount: db.prepare('SELECT COUNT(*) AS n FROM photos WHERE sender_ref = ? AND username = ?').get(h.sender_ref, h.username).n,
    photoIds: db.prepare('SELECT id FROM photos WHERE sender_ref = ? AND username = ? ORDER BY uploaded_at DESC LIMIT 4').all(h.sender_ref, h.username).map((p) => p.id),
  }));
  const notMembers = db.prepare('SELECT sender_ref, last_seen FROM whatsapp_senders WHERE ignored = 1 ORDER BY last_seen DESC LIMIT 100').all().map((r) => ({
    id: r.sender_ref,
    lastSeen: r.last_seen,
    photoCount: db.prepare('SELECT COUNT(*) AS n FROM photos WHERE sender_ref = ?').get(r.sender_ref).n,
    photoIds: db.prepare('SELECT id FROM photos WHERE sender_ref = ? ORDER BY uploaded_at DESC LIMIT 4').all(r.sender_ref).map((p) => p.id),
  })).filter((r) => r.photoCount > 0);
  res.set('Cache-Control', 'no-store');
  res.json({ senders, duplicates, assigned, notMembers, members: members.map((m) => ({ username: m.username, name: m.name || null, name_en: m.name_en || null, taken: takenBy.has(m.username) })) });
});

// ONE FUNCTION for "this sender is this member", used by the organizer's page below AND by the control plane's WhatsApp identity link
// (x-whatsapp-identity-link: the `PUT /api/internal/control-plane/whatsapp-senders/:ref` route), so the two cannot diverge: one member, one
// number, the re-credit of earlier guest photos, and a member's choice to keep photo places private all live here and nowhere else.
// Returns { outcome, recredited }; outcome is 'assigned' | 'unchanged' | 'already_assigned' | 'sender_not_found' | 'sender_taken' | 'sender_ignored'.
//   create  the control plane's claim may name a sender the site has never seen (a person who only wrote text): the row is made here.
//   free    refuse (`sender_taken`) a sender that already holds a DIFFERENT member, and (`sender_ignored`) one an organizer marked "not a member":
//           the organizer's page may move or restore a sender, a claim may not.
// The caller has already checked the username is an active member (`activeMembers()`). Checked and written in one transaction (the driver
// is synchronous, so no second request runs between the two).
function assignSenderToMember(ref, username, by, { create = false, free = false } = {}) {
  let recredited = 0;
  let outcome = 'assigned';
  db.transaction(() => {
    let current = db.prepare('SELECT username, ignored FROM whatsapp_senders WHERE sender_ref = ?').get(ref);
    if (!current) {
      if (!create) { outcome = 'sender_not_found'; return; }
      const now = new Date().toISOString();
      db.prepare('INSERT INTO whatsapp_senders (sender_ref, first_seen, last_seen) VALUES (?,?,?)').run(ref, now, now);
      current = { username: null };
    }
    // The control plane's claim never overrides an organizer's "not a member" (x-whatsapp-identity-link F1): only the organizer's own page may.
    if (free && current.ignored === 1) { outcome = 'sender_ignored'; return; }
    if (current.username === username) { outcome = 'unchanged'; return; }
    if (free && current.username) { outcome = 'sender_taken'; return; }
    // Not more than one WhatsApp number per person (owner's decision, 2026-12-05): a member another sender already holds is refused.
    // The same sender again is a no-op, and is decided first so a duplicate made before this rule can still be fixed from its own row.
    if (db.prepare('SELECT 1 FROM whatsapp_senders WHERE username = ? AND ignored = 0 AND sender_ref != ?').get(username, ref)) { outcome = 'already_assigned'; return; }
    // Photos the sender sent while credited to the previous member move with the sender; so do those still filed as the guest. A photo
    // credited to anyone else (an organizer's own correction) is left alone. A sender with no previous member has only guest photos.
    recredited = db.prepare('UPDATE photos SET username = ? WHERE sender_ref = ? AND (username = ? OR username = ?)').run(username, ref, GUEST_USERNAME, current.username || GUEST_USERNAME).changes;
    // The photos now belong to a member who may keep places private: what the row still holds of where they were taken goes at once.
    if (!sharesPhotoLocation(username)) db.prepare("UPDATE photos SET lat = NULL, lng = NULL, place = NULL, place_source = NULL WHERE sender_ref = ? AND username = ?").run(ref, username);
    db.prepare("UPDATE whatsapp_senders SET username = ?, ignored = 0, name = NULL, phone = NULL, assigned_by = ?, assigned_at = datetime('now') WHERE sender_ref = ?").run(username, by, ref);
  })();
  return { outcome, recredited };
}

// The other half: the sender waits for an organizer again and the photos credited through it to that member go back to the guest, so the
// next assign moves them on. Another member's photos from the same sender (an organizer's own correction) stay. `onlyUsername` (the
// control plane's undo and Release) clears ONLY while the sender still names that member. Returns { found, returned, cleared }.
function unassignSender(ref, by, { onlyUsername = null } = {}) {
  let returned = 0;
  let found = true;
  let cleared = false;
  db.transaction(() => {
    const current = db.prepare('SELECT username FROM whatsapp_senders WHERE sender_ref = ?').get(ref);
    if (!current) { found = false; return; }
    if (!current.username) return;
    if (onlyUsername !== null && current.username !== onlyUsername) return;
    returned = db.prepare('UPDATE photos SET username = ? WHERE sender_ref = ? AND username = ?').run(GUEST_USERNAME, ref, current.username).changes;
    db.prepare("UPDATE whatsapp_senders SET username = NULL, assigned_by = ?, assigned_at = datetime('now') WHERE sender_ref = ?").run(by, ref);
    cleared = true;
  })();
  return { found, returned, cleared };
}

app.post('/api/photo-senders/:ref/assign', organizerSessionOnly, (req, res) => {
  const ref = req.params.ref;
  if (!SENDER_REF.test(ref)) return res.status(400).json({ error: 'invalid_sender' });
  const username = req.body && req.body.username;
  if (typeof username !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(username)) return res.status(400).json({ error: 'invalid_username' });
  if (!db.prepare('SELECT 1 FROM whatsapp_senders WHERE sender_ref = ?').get(ref)) return res.status(404).json({ error: 'sender_not_found' });
  if (!activeMembers().some((m) => m.username === username)) return res.status(400).json({ error: 'invalid_username' });
  const by = req.user.isAgent ? 'agent' : req.user.username;
  const { outcome, recredited } = assignSenderToMember(ref, username, by);
  // Nothing about the other sender is said: its name and number were erased when it was assigned, and its id is not the caller's to learn here.
  if (outcome === 'already_assigned') return res.status(409).json({ error: 'already_assigned' });
  res.json({ ok: true, recredited });
});

// Undo an assignment (the organizer's page): see `unassignSender` above. This is what makes a swap possible (unassign one, move the
// other, assign the first), because a member can hold only one number at a time.
app.post('/api/photo-senders/:ref/unassign', organizerSessionOnly, (req, res) => {
  const ref = req.params.ref;
  if (!SENDER_REF.test(ref)) return res.status(400).json({ error: 'invalid_sender' });
  const by = req.user.isAgent ? 'agent' : req.user.username;
  const { found, returned } = unassignSender(ref, by);
  if (!found) return res.status(404).json({ error: 'sender_not_found' });
  res.json({ ok: true, returned });
});

app.post('/api/photo-senders/:ref/ignore', organizerSessionOnly, (req, res) => {
  const ref = req.params.ref;
  if (!SENDER_REF.test(ref)) return res.status(400).json({ error: 'invalid_sender' });
  const by = req.user.isAgent ? 'agent' : req.user.username;
  const result = db.prepare("UPDATE whatsapp_senders SET ignored = 1, username = NULL, name = NULL, phone = NULL, assigned_by = ?, assigned_at = datetime('now') WHERE sender_ref = ?").run(by, ref);
  if (result.changes === 0) return res.status(404).json({ error: 'sender_not_found' });
  res.json({ ok: true });
});

// A signed link for one gallery file: an <img> cannot send a bearer token, so
// the (authenticated) listing carries the credential in the URL instead. The
// file route below serves only a valid, unexpired one or an authenticated call.
function photoFileUrl(filename, atMs) {
  const { exp, sig } = fileTokens.sign(filename, atMs);
  return `/api/photos/file/${encodeURIComponent(filename)}?exp=${exp}&sig=${sig}`;
}

// The link a member shares (Facebook button): /photo/<id>?s=<hmac of the id>.
// Public by design — the crawler has no login — but not guessable, and only an
// authenticated listing ever hands one out.
function photoShareUrl(id) {
  return `/photo/${encodeURIComponent(id)}?s=${shareTokens.sign(String(id))}`;
}

function photoJson(p) {
  return {
    id: p.id,
    filename: p.filename,
    originalName: p.original_name,
    phase: p.phase,
    caption: p.caption,
    username: p.username,
    uploadedAt: p.uploaded_at,
    // Where it was taken, as a city name only (never the point): the photo's own GPS, named in the background (photo-meta.js).
    place: p.place || null,
    // 'shared' = taken from where the member was when they sent it, not from the photo: its owner is asked to approve or change it.
    placeSource: p.place ? (p.place_source || 'photo') : null,
    takenAt: p.taken_at || null,
    source: PHOTO_SOURCES.has(p.source) ? p.source : 'site',
    url: photoFileUrl(p.filename),
    shareUrl: photoShareUrl(p.id),
    best: p.best === 1,
    // A photo saved from the group for someone who is not a participant (see GUEST_USERNAME): no name, only the label.
    user: p.username === GUEST_USERNAME ? { username: GUEST_USERNAME, name: 'אורח', name_en: 'A guest', guest: true } : publicUser(getUser(p.username)) || { username: p.username },
  };
}

// The day a photo belongs to, for the album's `date` filter: the day it was taken, else the day it was uploaded, on the trip's clock.
// A camera's own time (EXIF, "2026-12-03T08:15:00") carries no zone and is already local: its first ten characters ARE the day, and
// converting it would move it. A time with a zone (a location fix's ISO string) and an upload time are instants, so they go through
// the trip's time zone. SQLite's own "YYYY-MM-DD HH:MM:SS" (rows from before ISO strings) is UTC. A time that cannot be read counts
// as no day at all: such a photo matches no `date`, rather than every one.
function photoDay(p) {
  const instantDay = (value) => {
    const text = String(value).trim().replace(/^(\d{4}-\d{2}-\d{2}) /, '$1T');
    const ms = Date.parse(/(Z|[+-]\d{2}:?\d{2})$/.test(text) ? text : `${text}Z`);
    return Number.isFinite(ms) ? journey.dayAt(new Date(ms)) : null;
  };
  if (p.taken_at) {
    const local = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.exec(String(p.taken_at).trim());
    return local ? local[1] : instantDay(p.taken_at);
  }
  return p.uploaded_at ? instantDay(p.uploaded_at) : null;
}

// What the companion's `get_photos` asks for (`fields=slim`): the few fields that answer "which photo is it", never the whole row.
// Named one by one, never spread from the row: the point, the sender reference and the share link are not part of it.
function photoSlim(p) {
  return {
    id: p.id, caption: p.caption || '', place: p.place || null, phase: p.phase || null, taken_at: p.taken_at || null,
    uploaded_at: p.uploaded_at || null, username: p.username, url: photoFileUrl(p.filename),
  };
}

// GET /api/photos: with no parameter the whole album in its full shape (the site's gallery reads that). Optional, all of them narrowing:
//   phase, place (part of the town name), date (YYYY-MM-DD), uploader (a username), caption_contains (part of the caption);
//   text matches ignore case and are compared as characters (no wildcard), and `fields=slim` swaps the shape for the short one.
// A value this route cannot honour is a 400, never a silent "everything": an answer that ignored `date=yesterday` would read as a
// whole album of that day.
app.get('/api/photos', authRequired, (req, res) => {
  const { phase, place, date, uploader, caption_contains: captionContains, fields } = req.query;
  for (const [name, value] of Object.entries({ phase, place, date, uploader, caption_contains: captionContains, fields })) {
    if (value !== undefined && typeof value !== 'string') return res.status(400).json({ error: `invalid_${name}` });
  }
  // An empty new filter is a 400, never the whole album read as a filtered answer. (An empty phase keeps meaning "all", as before.)
  for (const [name, value] of Object.entries({ place, uploader, caption_contains: captionContains })) {
    if (value !== undefined && value.trim() === '') return res.status(400).json({ error: `invalid_${name}` });
  }
  if (fields !== undefined && fields !== 'slim') return res.status(400).json({ error: 'invalid_fields' });
  // A real calendar day: the shape alone would let 2026-13-45 through, and a date that rolls over (Feb 30) is not what was asked.
  const realDay = (text) => { const ms = Date.parse(`${text}T00:00:00Z`); return Number.isFinite(ms) && new Date(ms).toISOString().startsWith(text); };
  if (date !== undefined && !(/^\d{4}-\d{2}-\d{2}$/.test(date) && realDay(date))) return res.status(400).json({ error: 'invalid_date' });
  let rows = phase
    ? db.prepare('SELECT * FROM photos WHERE phase = ? ORDER BY uploaded_at DESC').all(phase)
    : db.prepare('SELECT * FROM photos ORDER BY uploaded_at DESC').all();

  const fold = (value) => String(value ?? '').toLowerCase();
  if (place) rows = rows.filter((p) => fold(p.place).includes(fold(place)));
  if (uploader) rows = rows.filter((p) => fold(p.username) === fold(uploader));
  if (captionContains) rows = rows.filter((p) => fold(p.caption).includes(fold(captionContains)));
  if (date) rows = rows.filter((p) => photoDay(p) === date);

  res.json(rows.map(fields === 'slim' ? photoSlim : photoJson));
});

// Credential is EITHER a valid signed link (exp+sig, from the listing above) OR
// ordinary authentication (member JWT, agent key, gateway-injected session,
// ?_t=). A link that is bad or expired never overrides authentication: it just
// falls back to authRequired, which refuses when there is nothing else. (A
// gallery left open past the link's hour must keep its images behind the
// gateway, where the session is injected on every request.) A forged link with
// no credential is refused, never served.
function photoFileAccess(req, res, next) {
  const { exp, sig } = req.query;
  if (exp !== undefined || sig !== undefined) {
    if (fileTokens.verify(req.params.filename, exp, sig)) return next();
  }
  return authRequired(req, res, next);
}

// Types that run script when a browser opens them. Files stored before uploads
// were filtered may still carry these names; they are never sent with a
// renderable type.
const ACTIVE_CONTENT_EXTENSIONS = new Set(['.html', '.htm', '.xhtml', '.svg', '.xml', '.js', '.mjs']);
// What the public share page may be sent: the upload allow-list (PHOTO_EXTENSIONS, the one source) plus .avif, which the gate below
// already types although no upload writes it.
const PUBLIC_PICTURE_EXTENSIONS = new Set([...PHOTO_EXTENSIONS, '.avif']);

// The stored file for a bare name, or null: never trusted as a path, and the resolved file must still sit inside UPLOADS_DIR after symlinks.
function resolveUploadedPhoto(name) {
  if (!name || name !== path.basename(name)) return null;
  try {
    // The uploads directory is written by whoever fills the trip store: if it is itself a link, whatever it points at is served.
    if (!documentGuard.rootIsPlainDirectory(UPLOADS_DIR)) {
      console.error(`photo refused (the uploads directory is a link): ${JSON.stringify(UPLOADS_DIR)}`);
      return null;
    }
    const root = fs.realpathSync(UPLOADS_DIR);
    const filePath = fs.realpathSync(path.join(root, name));
    return filePath.startsWith(root + path.sep) ? filePath : null;
  } catch { return null; }
}

// Sends one stored photo. `audience` 'public' is the share page's image (anyone with the link); otherwise the viewer is the signed-in
// member, or nobody when the request came with a signed link. The bytes sent are what photoGate says: the file as stored, byte for byte
// (sendFile, as ever), or a copy without its position (never a stored file rewritten, never a partial answer: the whole copy or a 404).
async function sendStoredPhoto(res, args) {
  try { return await sendStoredPhotoNow(res, args); } catch (error) {
    // Whatever went wrong, nothing partial and nothing uncleaned is sent: the answer is the one for a file that is not there.
    console.error(`photo.send_failed: ${error && error.code ? error.code : 'unknown'}`);
    return res.headersSent ? res.destroy() : res.status(404).json({ error: 'not_found' });
  }
}
async function sendStoredPhotoNow(res, { name, filePath, owner, viewer, audience }) {
  const safeName = name.replace(/[^A-Za-z0-9._-]/g, '_');
  const headers = {
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': 'sandbox',
    'Content-Disposition': `inline; filename="${safeName}"`,
    'Cache-Control': 'private, max-age=300',
  };
  if (audience === 'public') headers['Cache-Control'] = 'public, max-age=300';
  const active = ACTIVE_CONTENT_EXTENSIONS.has(path.extname(name).toLowerCase());
  if (active) headers['Content-Type'] = 'application/octet-stream';
  // The public is sent a stored file only when its name is a picture type the site accepts (an allow-list: a deny-list of active types
  // let .xht, .shtml and .svgz through, review 2026-12-06 F1). Anything else, an active type or no extension at all, is a 404,
  // whatever its owner shares. Members are not affected.
  if (audience === 'public' && !PUBLIC_PICTURE_EXTENSIONS.has(path.extname(name).toLowerCase())) return res.status(404).json({ error: 'not_found' });
  if (photoGate.decide({ owner, viewer, audience }) === 'original') return res.sendFile(filePath, { headers, cacheControl: false });
  const stored = fs.readFileSync(filePath);
  // A file no row names that is not a picture by its own bytes (a leftover of the days before uploads were filtered) has no position to
  // guard, and goes as it always did (an active type sandboxed as a download). One that IS a picture is nobody's to share: stripped.
  if (!owner && audience !== 'public' && !sniffImage(stored)) return res.sendFile(filePath, { headers, cacheControl: false });
  let clean = null;
  try { clean = await photoGate.strip(stored); } catch { clean = null; }
  // An active type (svg, html) is never a photo; one that cannot be cleaned is not sent, and the answer is the same as for a missing file.
  if (!clean || active) return res.status(404).json({ error: 'not_found' });
  const type = mimeOf(clean, null) || { '.heic': 'image/heic', '.heif': 'image/heif', '.avif': 'image/avif' }[path.extname(name).toLowerCase()] || 'application/octet-stream';
  for (const [key, value] of Object.entries({ ...headers, 'Content-Type': type, 'Content-Length': String(clean.length) })) res.setHeader(key, value);
  return res.status(200).end(clean);
}

app.get('/api/photos/file/:filename', photoFileAccess, async (req, res) => {
  const name = req.params.filename;
  const filePath = resolveUploadedPhoto(name);
  if (!filePath) return res.status(404).json({ error: 'not_found' });
  // A request that came with a valid signed link has no identity (req.user is unset): it is "another person" to the photo's owner. The
  // agent key is identified by its own username, so it is served what it saved itself and nothing more than another member is.
  const viewer = req.user ? req.user.username : null;
  return sendStoredPhoto(res, { name, filePath, owner: ownerOfAlbumFile(name), viewer, audience: 'trip' });
});

// The owner approves the place the site gave a photo, or changes it (the town and/or the album). A place taken from the member's current
// location is only a guess until they say so. The guest's photos are an organizer's to settle, as for deleting them.
app.patch('/api/photos/:id/place', authRequired, (req, res) => {
  const photo = db.prepare('SELECT * FROM photos WHERE id = ?').get(req.params.id);
  if (!photo) return res.status(404).json({ error: 'not_found' });
  const may = photo.username === req.user.username || (photo.username === GUEST_USERNAME && canReviewDrafts(req));
  if (!may) return res.status(403).json({ error: 'forbidden' });
  const body = req.body || {};
  if (body.confirm === true) {
    db.prepare("UPDATE photos SET place_source = 'confirmed' WHERE id = ?").run(photo.id);
    return res.json({ ok: true, photo: photoJson(db.prepare('SELECT * FROM photos WHERE id = ?').get(photo.id)) });
  }
  let place = photo.place;
  if (body.place !== undefined) {
    place = body.place === null || body.place === '' ? null : textRules.cleanText(body.place, { kind: 'line', max: 80 });
    if (body.place !== null && body.place !== '' && !place) return res.status(400).json({ error: 'invalid_place' });
  }
  let phase = photo.phase;
  if (body.phase !== undefined) {
    if (!knownPhase(body.phase)) return res.status(400).json({ error: 'unknown phase' });
    phase = body.phase;
  }
  if (body.place === undefined && body.phase === undefined) return res.status(400).json({ error: 'nothing_to_change' });
  // A changed place no longer matches the stored point, so the point goes; the person's word stands.
  db.prepare("UPDATE photos SET place = ?, phase = ?, place_source = 'confirmed', lat = CASE WHEN ? THEN NULL ELSE lat END, lng = CASE WHEN ? THEN NULL ELSE lng END WHERE id = ?")
    .run(place, phase, body.place !== undefined ? 1 : 0, body.place !== undefined ? 1 : 0, photo.id);
  res.json({ ok: true, photo: photoJson(db.prepare('SELECT * FROM photos WHERE id = ?').get(photo.id)) });
});

// A photo's title, set or changed after it was saved ("call these the village photos"). Its owner may, and so may an organizer or the
// companion acting for one (canReviewDrafts), for any photo in the album; a member never retitles someone else's photo. An empty
// caption clears it. Same cleaning as a caption sent with the photo.
app.patch('/api/photos/:id/caption', authRequired, (req, res) => {
  const photo = db.prepare('SELECT * FROM photos WHERE id = ?').get(req.params.id);
  if (!photo) return res.status(404).json({ error: 'not_found' });
  if (!(photo.username === req.user.username || canReviewDrafts(req))) return res.status(403).json({ error: 'forbidden' });
  const body = req.body || {};
  if (typeof body.caption !== 'string') return res.status(400).json({ error: 'invalid_caption' });
  const caption = body.caption.trim() === '' ? '' : textRules.cleanText(body.caption, { kind: 'multiline', max: 500 });
  if (body.caption.trim() !== '' && !caption) return res.status(400).json({ error: 'invalid_caption' });
  db.prepare('UPDATE photos SET caption = ? WHERE id = ?').run(caption, photo.id);
  res.json({ ok: true, photo: photoJson(db.prepare('SELECT * FROM photos WHERE id = ?').get(photo.id)) });
});

app.delete('/api/photos/:id', authRequired, async (req, res) => {
  const photo = db.prepare('SELECT * FROM photos WHERE id = ?').get(req.params.id);
  if (!photo) return res.status(404).json({ error: 'not_found' });
  // Anyone may delete their own photo; the agent key and organizers (canReviewDrafts: configured and secondary organizers) may delete a
  // GUEST's photo, which nobody owns and which a stranger put in an album the whole family, children included, reads. A member still
  // deletes only their own.
  const mayDelete = photo.username === req.user.username || req.user.isAgent || (photo.username === GUEST_USERNAME && canReviewDrafts(req));
  if (!mayDelete) return res.status(403).json({ error: 'forbidden' });

  // Delete from Immich: only the site's own legacy path. With the photo library switch on nothing is ever deleted in a person's
  // library (#699 P1); the job rows below say the photo left the trip.
  if (photo.immich_id && IMMICH_URL && IMMICH_KEY && !photoLibraryOn()) {
    try {
      await fetch(`${IMMICH_URL}/api/assets`, {
        method: 'DELETE',
        headers: { 'x-api-key': IMMICH_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: [photo.immich_id], force: true }),
      });
    } catch (e) { console.error('Immich delete failed:', e.message); }
  }

  // Delete file from disk
  try { fs.unlinkSync(path.join(UPLOADS_DIR, photo.filename)); } catch {}

  // Delete DB records (photo + reactions + comments)
  db.transaction(() => {
    db.prepare('DELETE FROM photo_reactions WHERE photo_id = ?').run(photo.id);
    db.prepare('DELETE FROM photo_comments WHERE photo_id = ?').run(photo.id);
    photoLibrary.photoRemoved(photo.id);
    db.prepare('DELETE FROM photos WHERE id = ?').run(photo.id);
    // A WhatsApp sender nobody identified keeps their name and number only while a photo of theirs is still here (x-whatsapp-photo-senders).
    if (photo.sender_ref && !db.prepare('SELECT 1 FROM photos WHERE sender_ref = ? LIMIT 1').get(photo.sender_ref)) {
      db.prepare('UPDATE whatsapp_senders SET name = NULL, phone = NULL WHERE sender_ref = ? AND username IS NULL').run(photo.sender_ref);
    }
  })();

  res.json({ ok: true });
});

// ── VENUE COMMENTS ────────────────────────────────────────────────────────────
app.get('/api/comments/venue/:venueId', authRequired, (req, res) => {
  const rows = db.prepare('SELECT * FROM venue_comments WHERE venue = ? ORDER BY created_at ASC').all(req.params.venueId);
  const comments = rows.map(c => ({ ...c, user: publicUser(getUser(c.username)) || { username: c.username } }));
  res.json(comments);
});

app.post('/api/comments/venue/:venueId', authRequired, (req, res) => {
  const { body } = req.body || {};
  if (!body || !body.trim()) return res.status(400).json({ error: 'empty_body' });
  const result = db.prepare(
    "INSERT INTO venue_comments (venue, username, body, created_at) VALUES (?,?,?,datetime('now'))"
  ).run(req.params.venueId, req.user.username, body.trim());
  const row = db.prepare('SELECT * FROM venue_comments WHERE id = ?').get(result.lastInsertRowid);
  res.json({ ...row, user: publicUser(getUser(req.user.username)) });
});

app.delete('/api/comments/venue/:id', authRequired, (req, res) => {
  const row = db.prepare('SELECT * FROM venue_comments WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'not_found' });
  if (row.username !== req.user.username) return res.status(403).json({ error: 'forbidden' });
  db.prepare('DELETE FROM venue_comments WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

// ── RSVPs ─────────────────────────────────────────────────────────────────────
app.get('/api/rsvps/:activityId', authRequired, (req, res) => {
  const rows = db.prepare('SELECT * FROM rsvps WHERE activity = ?').all(req.params.activityId);
  const rsvps = rows.map(r => ({ ...r, user: publicUser(getUser(r.username)) || { username: r.username } }));
  res.json(rsvps);
});

app.post('/api/rsvps/:activityId', authRequired, (req, res) => {
  const { status, note } = req.body || {};
  if (!['yes', 'no', 'maybe'].includes(status)) return res.status(400).json({ error: 'invalid_status' });
  db.prepare(
    "INSERT OR REPLACE INTO rsvps (activity, username, status, note, updated_at) VALUES (?,?,?,?,datetime('now'))"
  ).run(req.params.activityId, req.user.username, status, note || null);
  res.json({ ok: true });
});

// ── PHOTO REACTIONS ───────────────────────────────────────────────────────────
// Bulk fetch — all reactions for all photos (or filtered by comma-separated IDs)
app.get('/api/reactions', authRequired, (req, res) => {
  const rows = db.prepare('SELECT * FROM photo_reactions').all();
  // Photo ids and emoji are request text; see /api/ratings for why null-prototype.
  const grouped = Object.create(null);
  for (const r of rows) {
    if (!grouped[r.photo_id]) grouped[r.photo_id] = Object.create(null);
    if (!grouped[r.photo_id][r.emoji]) grouped[r.photo_id][r.emoji] = [];
    grouped[r.photo_id][r.emoji].push(r.username);
  }
  res.json(grouped);
});

app.get('/api/reactions/:photoId', authRequired, (req, res) => {
  const rows = db.prepare('SELECT * FROM photo_reactions WHERE photo_id = ?').all(req.params.photoId);
  // Group by emoji: { '❤️': [{ username, user }], ... } — null-prototype, as above.
  const grouped = Object.create(null);
  for (const r of rows) {
    if (!grouped[r.emoji]) grouped[r.emoji] = [];
    grouped[r.emoji].push({ username: r.username, user: publicUser(getUser(r.username)) || { username: r.username } });
  }
  res.json(grouped);
});

app.post('/api/reactions/:photoId', authRequired, (req, res) => {
  const { emoji } = req.body || {};
  if (!emoji) return res.status(400).json({ error: 'no_emoji' });
  const existing = db.prepare('SELECT 1 FROM photo_reactions WHERE photo_id = ? AND username = ? AND emoji = ?').get(req.params.photoId, req.user.username, emoji);
  if (existing) {
    db.prepare('DELETE FROM photo_reactions WHERE photo_id = ? AND username = ? AND emoji = ?').run(req.params.photoId, req.user.username, emoji);
    res.json({ ok: true, action: 'removed' });
  } else {
    db.prepare('INSERT INTO photo_reactions (photo_id, username, emoji) VALUES (?,?,?)').run(req.params.photoId, req.user.username, emoji);
    res.json({ ok: true, action: 'added' });
  }
});

// ── PHOTO COMMENTS ────────────────────────────────────────────────────────────
// Bulk fetch — all photo comments (for gallery preload)
app.get('/api/comments/photo', authRequired, (req, res) => {
  const rows = db.prepare('SELECT * FROM photo_comments ORDER BY created_at ASC').all();
  const grouped = Object.create(null); // keyed by a request-chosen photo id; see /api/ratings
  for (const c of rows) {
    if (!grouped[c.photo_id]) grouped[c.photo_id] = [];
    grouped[c.photo_id].push({ ...c, user: publicUser(getUser(c.username)) || { username: c.username } });
  }
  res.json(grouped);
});

app.get('/api/comments/photo/:photoId', authRequired, (req, res) => {
  const rows = db.prepare('SELECT * FROM photo_comments WHERE photo_id = ? ORDER BY created_at ASC').all(req.params.photoId);
  const comments = rows.map(c => ({ ...c, user: publicUser(getUser(c.username)) || { username: c.username } }));
  res.json(comments);
});

app.post('/api/comments/photo/:photoId', authRequired, (req, res) => {
  const { body } = req.body || {};
  if (!body || !body.trim()) return res.status(400).json({ error: 'empty_body' });
  const result = db.prepare(
    "INSERT INTO photo_comments (photo_id, username, body, created_at) VALUES (?,?,?,datetime('now'))"
  ).run(req.params.photoId, req.user.username, body.trim());
  const row = db.prepare('SELECT * FROM photo_comments WHERE id = ?').get(result.lastInsertRowid);
  res.json({ ...row, user: publicUser(getUser(req.user.username)) });
});

app.delete('/api/comments/photo/:id', authRequired, (req, res) => {
  const row = db.prepare('SELECT * FROM photo_comments WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'not_found' });
  if (row.username !== req.user.username) return res.status(403).json({ error: 'forbidden' });
  db.prepare('DELETE FROM photo_comments WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

// ── TASK DONE ─────────────────────────────────────────────────────────────────
app.get('/api/tasks/done', authRequired, (req, res) => {
  const rows = db.prepare('SELECT * FROM task_done ORDER BY done_at ASC').all();
  res.json(rows.map(r => ({ ...r, user: publicUser(getUser(r.done_by)) })));
});

app.post('/api/tasks/:taskId/done', authRequired, (req, res) => {
  const { taskId } = req.params;
  const existing = db.prepare('SELECT 1 FROM task_done WHERE task_id = ?').get(taskId);
  if (existing) {
    db.prepare('DELETE FROM task_done WHERE task_id = ?').run(taskId);
    res.json({ done: false, task_id: taskId });
  } else {
    db.prepare("INSERT OR REPLACE INTO task_done (task_id, done_by, done_at) VALUES (?,?,datetime('now'))").run(taskId, req.user.username);
    const row = db.prepare('SELECT * FROM task_done WHERE task_id = ?').get(taskId);
    res.json({ done: true, ...row, user: publicUser(getUser(req.user.username)) });
  }
});

// ── IMMICH PROXY ─────────────────────────────────────────────────────────────
// Album display names, derived from trip.config.json phases — never hardcode
// one trip's phase ids/labels here, since every trip has a different set.
const TRIP_BRAND = TRIP_CONFIG.meta?.brand || TRIP_CONFIG.meta?.title || 'Trip';
// Read from the trip as it is now, not frozen at boot: a stop split off after
// the interview gets its own album like any other.
function sectionName(phaseId) {
  const p = (effectiveConfig().phases || []).find(phase => phase?.id === phaseId);
  return p ? `${TRIP_BRAND} — ${p.title?.he || p.title?.en || p.tabLabel || p.id}` : null;
}

// Album IDs are looked up by name (or created) on first use — see getOrCreateAlbum().
// Null-prototype, like SHARE_KEYS: both are keyed by a phase id from the
// request, and on a plain object `constructor` was already "cached" — the
// album-share route answered a member with Object's own source in the URL and
// never looked for an album (boundary review 2026-10-11, finding 5).
const ALBUM_IDS = Object.create(null);

async function getOrCreateAlbum(phase) {
  if (photoLibraryOn()) return null; // never reached with the switch on; a second guard so no call to Immich can start from here
  if (ALBUM_IDS[phase]) return ALBUM_IDS[phase];
  const name = sectionName(phase);
  if (!name) return null;
  // Search existing albums
  const listRes = await fetch(`${IMMICH_URL}/api/albums`, { headers: { 'x-api-key': IMMICH_KEY } });
  const albums = await listRes.json();
  const existing = albums.find(a => a.albumName === name);
  if (existing) { ALBUM_IDS[phase] = existing.id; return existing.id; }
  // Create new
  const createRes = await fetch(`${IMMICH_URL}/api/albums`, {
    method: 'POST',
    headers: { 'x-api-key': IMMICH_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ albumName: name }),
  });
  const created = await createRes.json();
  ALBUM_IDS[phase] = created.id;
  return created.id;
}

const SHARE_KEYS = Object.create(null);
const IMMICH_EXTERNAL = process.env.IMMICH_EXTERNAL_URL || IMMICH_URL;

async function getOrCreateShareLink(phase) {
  if (photoLibraryOn()) return null;
  if (SHARE_KEYS[phase]) return SHARE_KEYS[phase];
  const albumId = await getOrCreateAlbum(phase);
  if (!albumId) return null;

  const listRes = await fetch(`${IMMICH_URL}/api/shared-links`, { headers: { 'x-api-key': IMMICH_KEY } });
  const links = await listRes.json();
  const existing = Array.isArray(links) && links.find(l => l.album?.id === albumId && l.type === 'ALBUM');
  if (existing) { SHARE_KEYS[phase] = existing.key; return existing.key; }

  const createRes = await fetch(`${IMMICH_URL}/api/shared-links`, {
    method: 'POST',
    headers: { 'x-api-key': IMMICH_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'ALBUM', albumId, allowDownload: true, showMetadata: true }),
  });
  const created2 = await createRes.json();
  SHARE_KEYS[phase] = created2.key;
  return created2.key;
}

// What the album section can do, for a signed-in member (boundary review F3). /api/health is unauthenticated and so says the same
// whatever `photo_library` is; this route answers in capabilities (a share link to open, an upload to make), never in the switch.
app.get('/api/photo-album/capabilities', authRequired, (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const own = !!(IMMICH_URL && IMMICH_KEY);
  res.json(photoLibraryOn()
    ? { album: photoLibrary.hasAlbumLink(), upload: false }
    : { album: own, upload: own });
});

app.get('/api/album-share/:phase', authRequired, async (req, res) => {
  // With the photo library switch on the answer is the share link the control plane reported for this phase, or none (AC-15). No
  // call to any library, and none to the site's own Immich.
  if (photoLibraryOn()) {
    const url = photoLibrary.shareUrl(req.params.phase);
    return url ? res.json({ url }) : res.status(404).json({ error: 'no_album_link' });
  }
  if (!IMMICH_URL || !IMMICH_KEY) return res.status(503).json({ error: 'Immich not configured' });
  try {
    const key = await getOrCreateShareLink(req.params.phase);
    if (!key) return res.status(404).json({ error: 'Album not found' });
    res.json({ url: `${IMMICH_EXTERNAL}/share/${key}` });
  } catch (e) {
    // e.message carries the internal Immich URL on a connection failure; log it, do not serve it.
    console.error('album-share failed:', e.message);
    res.status(502).json({ error: 'album_unavailable' });
  }
});

// authRequired comes BEFORE the multer middleware, not merely somewhere in the
// chain. This route used to have no auth at all: anyone who knew a trip's
// hostname could push files into that family's Immich library with the site's
// own API key, and multer read up to 200 MB per file into memory before the
// handler ran. Checking auth after multer would still refuse the request, but
// only after an anonymous body had been read — tests/server.test.js pins the
// order with a truncated upload that multer would choke on.
app.post('/api/upload', authRequired, upload.array('files'), async (req, res) => {
  // The site's own road into Immich does not run for a trip whose photos go to the owner's library (#699). Refused, nothing sent.
  if (photoLibraryOn()) return res.status(409).json({ error: 'photo_library_managed' });
  if (!IMMICH_URL || !IMMICH_KEY) {
    return res.status(503).json({ error: 'Immich not configured on server — set IMMICH_URL and IMMICH_API_KEY in .env' });
  }

  const files = req.files || [];
  if (!files.length) return res.status(400).json({ error: 'No files received' });

  const phase = req.body.phase || req.query.phase || null;
  const albumId = phase ? await getOrCreateAlbum(phase).catch(() => null) : null;

  const now = new Date().toISOString();
  const results = [];
  const uploadedIds = [];

  for (const file of files) {
    try {
      const form = new FormData();
      // The uploader's own choice about the place: a member who keeps it private, and the agent key (no member, so nobody who chose to
      // share), send the library a copy without it.
      let body = file.buffer;
      if (photoGate.decide({ owner: req.user.username, viewer: null, audience: 'trip' }) === 'strip') {
        body = await photoGate.strip(file.buffer);
        if (!body) { results.push({ name: file.originalname, ok: false, error: 'position_cannot_be_removed' }); continue; }
      }
      form.append('assetData', body, {
        filename: file.originalname,
        contentType: file.mimetype,
        knownLength: body.length,
      });
      form.append('deviceAssetId', `${file.originalname}-${Date.now()}`);
      form.append('deviceId', 'trip-website');
      form.append('fileCreatedAt', now);
      form.append('fileModifiedAt', now);

      const r = await fetch(`${IMMICH_URL}/api/assets`, {
        method: 'POST',
        headers: { 'x-api-key': IMMICH_KEY, ...form.getHeaders() },
        body: form,
      });
      const data = await r.json();
      if (data.id) uploadedIds.push(data.id);
      results.push({ name: file.originalname, ok: r.ok, assetId: data.id, immichStatus: data.status });
    } catch (e) {
      results.push({ name: file.originalname, ok: false, error: e.message });
    }
  }

  // Add all uploaded assets to the phase album in one call
  if (albumId && uploadedIds.length) {
    await fetch(`${IMMICH_URL}/api/albums/${albumId}/assets`, {
      method: 'PUT',
      headers: { 'x-api-key': IMMICH_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: uploadedIds }),
    }).catch(() => {});
  }

  res.json({ results, album: albumId || null });
});

// ── LOST & FOUND ──────────────────────────────────────────────────────────────
// POST stays open with no login by owner decision (issue #207, 2026-09-27): a
// finder is a stranger who reports what they found on the trip's website. A
// stranger can reach the form, so a script can too — this section bounds and
// rate-limits what an anonymous caller can write, without adding auth.

// Field rules (owner decision, 2026-10-12: the form stays WITHOUT login, and
// what a stranger types is held to the bookings' write-time rules). Each field
// is checked by server/text-rules.js against LOST_FOUND_FIELDS — its cap (the
// ones #207 set: name 80, phone 32, location 200, item 200), no < >, no
// control or invisible characters (the three standard flags are text), the
// item multi-line because the form's description is a textarea — and refused
// with the bookings' 400 shape, { error, field, message: { he, en }, detail },
// which the Classic form shows in the page's language. Values are trimmed
// before the check, as this route always stored them. Rows stored before the
// rule are never rewritten, and nothing on the read path checks them.
//
// The companion still reads whatever passes: words cannot be refused. Its MCP
// tools label every entry as finder-submitted, untrusted text
// (LOST_FOUND_SOURCE in mcp/mcp.js and server/trip-mcp/tools.js).

// Small cap on the whole request body — four short strings never need more
// than a few hundred bytes; this catches an oversized payload before it is
// even validated. Not a replacement for the global 30mb express.json()
// limit (shared by every route), just a much tighter bound for this one.
const LOST_FOUND_MAX_BODY_BYTES = 4096;

// In-memory, per-address rate limit: 5 ACCEPTED writes per rolling hour.
// Deliberately no dependency and no persistence — an abuse bound on a small
// social feature, not a security control, so resetting on every restart is
// fine. `address -> [timestamp, ...]` of accepted writes, oldest first. A
// refused report (400, 413, 429) is not counted. The 429 says why, in both
// languages (LOST_FOUND_MESSAGES below).
const LOST_FOUND_RATE_LIMIT = 5;
const LOST_FOUND_RATE_WINDOW_MS = 60 * 60 * 1000;
// Bounds the map itself: a flood of distinct addresses (not just repeats
// from one) must not grow this without limit for the life of the process.
const LOST_FOUND_MAX_TRACKED_ADDRESSES = 1000;
const lostFoundWrites = new Map();
// The table as a whole: at most this many OPEN (unresolved) entries. The
// per-address limit above does not bound a caller with many addresses; this
// does, so it bounds how much a flood can STORE. It does not protect real
// finders: when every visitor reaches the server from one proxy address
// (TRUST_PROXY_HOPS unset behind a reverse proxy, see clientAddress below),
// five junk reports an hour fill that one per-address bucket and every other
// finder, member and the companion's post_lost_found gets 429 rate_limited
// long before this cap is reached. Only the right client address fixes that.
// A resolved entry does not count, so a member resolving one reopens the form.
const LOST_FOUND_MAX_OPEN = 200;

// ── The client address the limiter keys on ──────────────────────────────────
// Trip sites run behind reverse proxies (the repository's nginx.conf, and
// whatever fronts it), so the socket address is a proxy's, the same for every
// visitor. TRUST_PROXY_HOPS says how many proxies in front of this server
// APPEND the visitor's address to X-Forwarded-For (nginx: `proxy_set_header
// X-Forwarded-For $proxy_add_x_forwarded_for`) — a CDN or tunnel edge counts
// like any other. A proxy that instead REWRITES the header from a value the
// client can send (an X-Real-IP, say) is not one that appends: counting it
// lets the client pick its own bucket. The count is only right when the entry
// Nth from the right is one the outermost trusted proxy wrote, which the
// operator confirms with a live probe (.env.example).
// With N > 0 the client is the Nth entry from the RIGHT — the one the
// outermost trusted proxy wrote — never the leftmost, which the client itself
// can write. Express's `trust proxy` = N picks the same entry, but it is
// deliberately not set: it would also change req.protocol (the /photo share
// page's URLs) and req.hostname for every route, and this setting is about one
// rate limit. 0 (unset, the default): X-Forwarded-For is ignored and the key
// is req.ip, exactly as before. Too high a number lets a visitor choose their
// own address — a proxy that passes the header through without appending (the
// repository's own nginx.conf does) does not count.
const TRUST_PROXY_HOPS = (() => {
  const raw = process.env.TRUST_PROXY_HOPS;
  if (raw === undefined || raw === '') return 0;
  if (/^[0-3]$/.test(raw)) return Number(raw);
  console.warn(`TRUST_PROXY_HOPS=${JSON.stringify(raw)} is not a whole number from 0 to 3 — using 0: ` +
    'X-Forwarded-For is ignored and every visitor behind a proxy shares one lost-and-found rate-limit bucket.');
  return 0;
})();
if (TRUST_PROXY_HOPS > 0) {
  console.log(`lost-and-found rate limit: TRUST_PROXY_HOPS=${TRUST_PROXY_HOPS} — keyed on X-Forwarded-For entry ${TRUST_PROXY_HOPS} from the right`);
}
// Each misconfiguration is said once per process, not per request.
const clientAddressWarned = new Set();
function warnClientAddressOnce(key, message) {
  if (clientAddressWarned.has(key)) return;
  clientAddressWarned.add(key);
  console.warn(message);
}
// At most an IPv6 address with a zone; anything longer is not an address
// a proxy wrote, and bounding it bounds the map's keys.
const CLIENT_ADDRESS_MAX_LENGTH = 64;
function clientAddress(req) {
  // Keyed per client — an IPv6 one per /64, an IPv4-mapped one as its IPv4 —
  // whichever of the three ways below found the address (client-address.js).
  return rateLimitKey(clientAddressRaw(req));
}
function clientAddressRaw(req) {
  const header = req.headers['x-forwarded-for'];
  const entries = typeof header === 'string' ? header.split(',').map(s => s.trim()).filter(Boolean) : [];
  if (TRUST_PROXY_HOPS === 0) {
    if (entries.length) {
      warnClientAddressOnce('hops0', 'lost-and-found: a request arrived with X-Forwarded-For but TRUST_PROXY_HOPS is 0, ' +
        'so the rate limit keys on the proxy\'s address and every visitor behind it shares one bucket of ' +
        `${LOST_FOUND_RATE_LIMIT} reports an hour. Set TRUST_PROXY_HOPS to the number of proxies that append to X-Forwarded-For.`);
    }
    return req.ip;
  }
  if (entries.length < TRUST_PROXY_HOPS) {
    // No header at all is a direct caller (the companion's MCP server on the
    // same host): its socket address is its own. Some entries, but fewer than
    // the hops, means the setting is higher than this chain — fall back to the
    // socket rather than to an entry the client may have written.
    if (entries.length) {
      warnClientAddressOnce('short', `lost-and-found: a request carried fewer X-Forwarded-For entries (${entries.length}) ` +
        `than TRUST_PROXY_HOPS=${TRUST_PROXY_HOPS}; keyed on the socket address. Is TRUST_PROXY_HOPS higher than the proxies in front of this site?`);
    }
    return req.socket.remoteAddress;
  }
  return entries[entries.length - TRUST_PROXY_HOPS].slice(0, CLIENT_ADDRESS_MAX_LENGTH);
}

// The refusals that are not about one field, in both languages, addressed to
// the finder the way text-rules.js addresses a person.
const LOST_FOUND_MESSAGES = {
  rate_limited: {
    he: 'נשלחו מכאן יותר מדי דיווחים בשעה האחרונה. נסו שוב מאוחר יותר.',
    en: 'Too many reports were sent from here in the last hour. Try again later.',
  },
  lost_found_full: {
    he: 'רשימת האבדות והמציאות מלאה כרגע. נסו שוב מאוחר יותר.',
    en: 'The lost-and-found list is full right now. Try again later.',
  },
  body_too_large: {
    he: 'הדיווח ארוך מדי. קצרו אותו ונסו שוב.',
    en: 'The report is too long. Shorten it and try again.',
  },
};
const lostFoundRefusal = (error) => ({ error, message: LOST_FOUND_MESSAGES[error] });

function pruneLostFoundBucket(timestamps, now) {
  while (timestamps.length && now - timestamps[0] >= LOST_FOUND_RATE_WINDOW_MS) timestamps.shift();
  return timestamps;
}

// Drops any bucket whose writes have all aged out, then — only if the map is
// still oversized (many distinct addresses, not just repeat offenders) —
// evicts the oldest-inserted entries outright. Map preserves insertion
// order, so this is a real "oldest first" eviction, not an arbitrary one.
function evictLostFoundBuckets(now) {
  for (const [address, timestamps] of lostFoundWrites) {
    pruneLostFoundBucket(timestamps, now);
    if (!timestamps.length) lostFoundWrites.delete(address);
  }
  while (lostFoundWrites.size > LOST_FOUND_MAX_TRACKED_ADDRESSES) {
    lostFoundWrites.delete(lostFoundWrites.keys().next().value);
  }
}

app.post('/api/lost-found', (req, res) => {
  const now = Date.now();
  evictLostFoundBuckets(now);

  // The real client when TRUST_PROXY_HOPS says how to find it; req.ip (the
  // proxy's address, behind one) when it is 0 — see clientAddress above.
  const address = clientAddress(req);
  const bucket = pruneLostFoundBucket(lostFoundWrites.get(address) || [], now);
  if (bucket.length >= LOST_FOUND_RATE_LIMIT) {
    const retryAfterMs = LOST_FOUND_RATE_WINDOW_MS - (now - bucket[0]);
    res.set('Retry-After', String(Math.max(1, Math.ceil(retryAfterMs / 1000))));
    return res.status(429).json(lostFoundRefusal('rate_limited'));
  }

  const contentLength = Number(req.headers['content-length'] || 0);
  if (contentLength > LOST_FOUND_MAX_BODY_BYTES) {
    return res.status(413).json(lostFoundRefusal('body_too_large'));
  }

  // Every field is text or absent (null and undefined: phone and location
  // are optional); anything else — a number, an array better-sqlite3 would
  // flatten, an object — is refused, naming the field. Then trimmed, then the
  // required pair, then the text rules (Field rules above).
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  const fields = textRules.LOST_FOUND_FIELDS;
  const values = {};
  for (const [field, spec] of Object.entries(fields)) {
    const v = Object.hasOwn(body, field) ? body[field] : undefined;
    if (v === undefined || v === null) { values[field] = ''; continue; }
    if (typeof v !== 'string') {
      return res.status(400).json(textRules.refusal('invalid_text', field, spec.label, 'type', { detail: 'must be text' }));
    }
    values[field] = v.trim();
  }
  for (const field of ['name', 'item']) {
    if (textRules.isBlank(values[field])) return res.status(400).json(textRules.requiredRefusal('missing_fields', field, fields));
  }
  const checked = textRules.checkFields(values, fields);
  if (checked.error) return res.status(400).json(checked.error);
  const v = checked.values;

  const open = db.prepare('SELECT COUNT(*) AS n FROM lost_found WHERE COALESCE(resolved, 0) = 0').get().n;
  if (open >= LOST_FOUND_MAX_OPEN) return res.status(429).json(lostFoundRefusal('lost_found_full'));

  const result = db.prepare(
    "INSERT INTO lost_found (name, phone, item, location) VALUES (?,?,?,?)"
  ).run(v.name, v.phone, v.item, v.location);

  bucket.push(now);
  lostFoundWrites.set(address, bucket);

  res.json({ ok: true, id: result.lastInsertRowid });
});

// Without open, limit or count: every entry, newest first — what the Classic
// page reads, unchanged (any other parameter is ignored, as it always was).
// The MCP tools ask for a bounded set instead (get_lost_found in mcp/mcp.js
// and server/trip-mcp/tools.js): ?open=1 open entries only, ?open=0 resolved
// only, ?limit=N the N newest (1..500; with open alone, at most 500), and
// ?count=1 just `{ open, resolved }`. One of the three that is present but
// not one of those values is refused, never silently ignored.
const LOST_FOUND_MAX_LIMIT = 500;
// The columns the endpoint serves — an allow-list, not SELECT *: a column added
// to the table later (a note, a contact) reaches no member and no model until
// it is added here on purpose. A constant, never built from a request.
const LOST_FOUND_COLUMNS = 'id, name, phone, item, location, resolved, created_at';
const LOST_FOUND_QUERY_KEYS = ['open', 'limit', 'count'];
app.get('/api/lost-found', authRequired, (req, res) => {
  const q = req.query;
  const given = LOST_FOUND_QUERY_KEYS.filter(k => q[k] !== undefined);
  if (!given.length) {
    const rows = db.prepare(`SELECT ${LOST_FOUND_COLUMNS} FROM lost_found ORDER BY created_at DESC`).all();
    return res.json(rows);
  }
  const bad = (detail) => res.status(400).json({ error: 'invalid_query', detail });
  for (const key of given) {
    if (typeof q[key] !== 'string') return bad(`"${key}" must be given once, as text`);
  }
  if (q.count !== undefined) {
    if (q.count !== '1' || given.length > 1) return bad('count must be 1, with neither open nor limit');
    const n = db.prepare('SELECT COALESCE(SUM(COALESCE(resolved, 0) = 0), 0) AS open, COALESCE(SUM(COALESCE(resolved, 0) != 0), 0) AS resolved FROM lost_found').get();
    return res.json({ open: n.open, resolved: n.resolved });
  }
  if (q.open !== undefined && q.open !== '0' && q.open !== '1') return bad('open must be 1 (open only) or 0 (resolved only)');
  let limit = LOST_FOUND_MAX_LIMIT;
  if (q.limit !== undefined) {
    if (!/^[1-9]\d{0,2}$/.test(q.limit) || Number(q.limit) > LOST_FOUND_MAX_LIMIT) {
      return bad(`limit must be a whole number from 1 to ${LOST_FOUND_MAX_LIMIT}`);
    }
    limit = Number(q.limit);
  }
  const where = q.open === '1' ? 'WHERE COALESCE(resolved, 0) = 0' : q.open === '0' ? 'WHERE COALESCE(resolved, 0) != 0' : '';
  const rows = db.prepare(`SELECT ${LOST_FOUND_COLUMNS} FROM lost_found ${where} ORDER BY created_at DESC, id DESC LIMIT ?`).all(limit);
  res.json(rows);
});

app.patch('/api/lost-found/:id', authRequired, (req, res) => {
  const { resolved } = req.body || {};
  db.prepare('UPDATE lost_found SET resolved = ? WHERE id = ?').run(resolved ? 1 : 0, req.params.id);
  res.json({ ok: true });
});

// ── PER-PHOTO SHARE PAGE (Open Graph tags for Facebook) ──────────────────────
// The picture on this page is its own route, signed with the same share signature as the page. It follows the owner's "share where my
// photos were taken" setting like every other route (owner's decision 2026-12-06): the original when they share places, without its
// position (and time and camera) when they keep them private or nobody in particular owns it.
const photoShareImageUrl = (id) => `/photo/${encodeURIComponent(id)}/image?s=${shareTokens.sign(String(id))}`;
app.get('/photo/:id/image', async (req, res) => {
  const photo = shareTokens.verify(req.params.id, req.query.s)
    ? db.prepare('SELECT * FROM photos WHERE id = ?').get(req.params.id) : null;
  const filePath = photo ? resolveUploadedPhoto(photo.filename) : null;
  if (!filePath) return res.status(404).send('Not found');
  // The same owner every other route judges by: a photo saved on someone's behalf is theirs to share or not (privacy_owner).
  return sendStoredPhoto(res, { name: photo.filename, filePath, owner: photo.privacy_owner || photo.username, viewer: null, audience: 'public' });
});
app.get('/photo/:id', (req, res) => {
  // Capability link: the signature is the credential. Unknown id, no signature,
  // a bad one and another photo's all answer the same 404, so the page never
  // confirms that an id exists.
  const photo = shareTokens.verify(req.params.id, req.query.s)
    ? db.prepare('SELECT * FROM photos WHERE id = ?').get(req.params.id) : null;
  if (!photo) return res.status(404).send('Not found');
  const origin = process.env.PUBLIC_ORIGIN || `${req.protocol}://${req.get('host')}`;
  const esc = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const imgUrl = esc(`${origin}${photoShareImageUrl(photo.id)}`);
  const pageUrl = esc(`${origin}${photoShareUrl(photo.id)}`);
  const brand = esc(TRIP_CONFIG.meta?.brand || TRIP_CONFIG.meta?.title || 'Trip');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!DOCTYPE html><html><head>
<meta charset="UTF-8">
<title>${brand}</title>
<meta property="og:type" content="website">
<meta property="og:site_name" content="${brand}">
<meta property="og:title" content="${brand}">
<meta property="og:description" content="Shared photo from ${brand}">
<meta property="og:image" content="${imgUrl}">
<meta property="og:image:secure_url" content="${imgUrl}">
<meta property="og:url" content="${pageUrl}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:image" content="${imgUrl}">
</head><body style="background:#111;color:#fff;font-family:sans-serif;display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:20px;box-sizing:border-box">
<img src="${imgUrl}" style="max-width:min(600px,90vw);border-radius:16px;box-shadow:0 8px 40px rgba(0,0,0,.6)">
<a href="/" style="margin-top:20px;color:#60a5fa;font-size:15px;text-decoration:none">← חזרה לאתר הטיול</a>
</body></html>`);
});

// ── BUDGET ────────────────────────────────────────────────────────────────────
// Issue #173: PATCH/DELETE were gated by authRequired alone — every family
// member, not just the organizer, could silently rewrite or erase ANY OTHER
// member's line, including the organizer's. budget_items has no owner column
// at all yet, unlike the comment/photo routes this now matches the shape of.
//
// Owner decision 2026-09-25 (issue #173): row ownership, not
// organizerOrAgentRequired — a member may still add and edit their OWN
// lines; the organizer and the agent key may touch any line; POST stays
// authRequired (adding a cost is not the sensitive action, rewriting or
// erasing someone else's is). A row with no recorded creator — every line
// seeded at boot, and any line the agent key authors without a requesting
// member named (mcp/mcp.js's add_budget_item does not pass one along today)
// — is organizer/agent-only, the same as before this fix for everyone else:
// nobody's line becomes "anyone's to edit" by virtue of predating the column.
function isOrganizerOrAgent(req) {
  return Boolean(req.user?.isAgent) || Boolean(req.user?.secondaryOrganizer) || normalizeOrganizers(TRIP_CONFIG.agent).includes(req.user?.username);
}
function canEditBudgetItem(req, row) {
  return isOrganizerOrAgent(req) || row.created_by === req.user?.username;
}

app.get('/api/budget', authRequired, (req, res) => {
  // Reading the budget stays trip-wide — every family member could always see
  // every line, and #173 is about who may WRITE one, not who may see it.
  // can_edit is server-computed so a client never has to reimplement the
  // ownership rule above just to decide whether to show its own edit button.
  const rows = db.prepare('SELECT * FROM budget_items ORDER BY phase, id').all();
  res.json(rows.map(row => ({ ...row, can_edit: canEditBudgetItem(req, row) })));
});

app.post('/api/budget', authRequired, (req, res) => {
  const { phase, category, description, amount, is_estimate } = req.body || {};
  if (!phase || !category || !description || amount === undefined)
    return res.status(400).json({ error: 'phase, category, description, amount required' });
  // The agent key has no "requesting member" of its own to attribute a line
  // to, so an agent-authored row lands with no creator — organizer/agent-only,
  // same as a seeded row. A family member's own POST (through this route
  // directly, or through server/trip-mcp/tools.js, which always calls AS
  // that person) is attributed to them and stays theirs to edit.
  const createdBy = req.user?.isAgent ? null : req.user?.username ?? null;
  const result = db.prepare(
    'INSERT INTO budget_items (phase,category,description,amount,is_estimate,created_by) VALUES (?,?,?,?,?,?)'
  ).run(phase, category, description, parseFloat(amount) || 0, is_estimate ? 1 : 0, createdBy);
  res.json({ ok: true, id: result.lastInsertRowid });
});

app.patch('/api/budget/:id', authRequired, (req, res) => {
  const { amount, description } = req.body || {};
  if (amount === undefined && description === undefined)
    return res.status(400).json({ error: 'amount or description required' });
  const row = db.prepare('SELECT * FROM budget_items WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'not_found' });
  if (!canEditBudgetItem(req, row)) return res.status(403).json({ error: 'forbidden' });
  if (amount !== undefined)
    db.prepare('UPDATE budget_items SET amount=? WHERE id=?').run(parseFloat(amount) || 0, req.params.id);
  if (description !== undefined)
    db.prepare('UPDATE budget_items SET description=? WHERE id=?').run(description, req.params.id);
  res.json({ ok: true });
});

app.delete('/api/budget/:id', authRequired, (req, res) => {
  const row = db.prepare('SELECT * FROM budget_items WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'not_found' });
  if (!canEditBudgetItem(req, row)) return res.status(403).json({ error: 'forbidden' });
  db.prepare('DELETE FROM budget_items WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

// ── BOOKINGS ──────────────────────────────────────────────────────────────────

const HERMES_URL = (process.env.HERMES_URL || '').replace(/\/$/, '');
// Booking extraction is provider-agnostic. The legacy variables remain as a
// compatibility fallback while deployments move to the neutral names.
const EXTRACTION_SERVICE_URL = (process.env.EXTRACTION_SERVICE_URL || HERMES_URL || '').replace(/\/$/, '');
const EXTRACTION_SERVICE_KEY = process.env.EXTRACTION_SERVICE_API_KEY || HERMES_KEY;

// With no enrichment worker, a row left 'pending' shows a permanent
// "Finding links…" spinner. On a control-plane-provisioned trip the links
// were filled at setup, so retire any stale pending rows on boot.
if (!HERMES_URL) {
  try {
    db.prepare("UPDATE phase_plan_items SET enrichment_status = 'none' WHERE enrichment_status = 'pending'").run();
    db.prepare("UPDATE phase_plan_days SET enrichment_status = 'none' WHERE enrichment_status = 'pending'").run();
  } catch { /* tables may not exist yet on a fresh db */ }
}

const extractUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });

async function extractBookingDetails(req) {
  if (!EXTRACTION_SERVICE_URL) throw Object.assign(new Error('Booking extraction is not available right now'), { status: 503 });
  const url = req.body?.url;
  // The site's own "Extract Details with AI" upload (site/app.js) sends
  // pdf_base64/pdf_name as a JSON body, not multipart — req.file only gets
  // populated for an actual multipart caller (e.g. a direct API client).
  const pdfBase64 = req.file ? req.file.buffer.toString('base64') : req.body?.pdf_base64;
  const pdfName = req.file ? req.file.originalname : req.body?.pdf_name;
  if (!pdfBase64 && !url) throw Object.assign(new Error('Provide a file or url'), { status: 400 });

  const body = url
    ? JSON.stringify({ url })
    : JSON.stringify({ pdf_base64: pdfBase64, pdf_name: pdfName || 'confirmation.pdf' });

  const r = await fetch(`${EXTRACTION_SERVICE_URL}/extract`, {
    method: 'POST',
    headers: { 'X-API-Key': EXTRACTION_SERVICE_KEY, 'Content-Type': 'application/json' },
    body,
    // Longer than the extraction service's CLI bridge timeout — this call
    // must not fail while the provider still has a legitimate request in
    // progress, which would otherwise look like a failed upload.
    timeout: 50000,
  });
  if (!r.ok) throw Object.assign(new Error(`Booking extraction service returned an error (status ${r.status})`), { status: 502 });
  return r.json();
}

app.post('/api/bookings/extract', authRequired, extractUpload.single('file'), async (req, res) => {
  try {
    res.json(await extractBookingDetails(req));
  } catch (e) {
    console.error('[extract proxy]', e.message);
    res.status(e.status || 500).json({ error: e.message });
  }
});

const confUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, CONF_DIR),
    filename: (req, _file, cb) => cb(null, `booking-${req.params.id}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.pdf`),
  }),
  fileFilter: (_req, file, cb) => cb(null, file.mimetype === 'application/pdf'),
  limits: { fileSize: 50 * 1024 * 1024 },
});

app.get('/api/bookings', authRequired, (req, res) => {
  const { phase, type } = req.query;
  let sql = 'SELECT * FROM bookings';
  const params = [];
  const wheres = [];
  // Drafts are a private organizer workflow. Members only ever receive
  // approved bookings, even if they guess the status query parameter.
  if (!canReviewDrafts(req)) wheres.push("COALESCE(review_status, 'approved') = 'approved'");
  // A row the file stopped listing is retired: kept in the table, shown nowhere (#382).
  wheres.push('retired_at IS NULL');
  if (phase) { wheres.push('phase = ?'); params.push(phase); }
  if (type)  { wheres.push('type = ?');  params.push(type);  }
  if (wheres.length) sql += ' WHERE ' + wheres.join(' AND ');
  sql += ' ORDER BY date_from, id';
  // A hotel booking also says where it is (`place`); location_url stays what
  // is stored, so an edit form never saves a derived link back.
  // seed_changed / seed_removed are the organizer's: "the trip file changed this booking" (#382).
  const organizer = canReviewDrafts(req);
  res.json(db.prepare(sql).all(...params).map((booking) => seedReconcile.shapeBooking(hotelPlaces.decorateBooking(booking), organizer)));
});

app.post('/api/bookings/extract-draft', organizerOrAgentRequired, extractUpload.single('file'), async (req, res) => {
  try {
    const extracted = await extractBookingDetails(req);
    const phase = typeof extracted.phase === 'string' ? extracted.phase : '';
    const type = typeof extracted.type === 'string' ? extracted.type : 'other';
    const name = typeof extracted.name === 'string' ? extracted.name.trim() : '';
    const validTypes = new Set(textRules.BOOKING_TYPES);
    if (!knownPhase(phase) || !validTypes.has(type) || !name) {
      return res.status(422).json({ error: 'Extraction needs a valid phase, type, and name before a draft can be created', extracted });
    }
    // Nobody typed this text — an LLM read it off a PDF — so it is CLEANED,
    // not refused: < > and control characters removed, lengths clamped, a
    // date that is not YYYY-MM-DD dropped (server/text-rules.js). Refusing
    // would leave the organizer with no draft; every draft is reviewed
    // before it is approved. The name is cleaned before the emptiness check,
    // so a name that was nothing but markup is the same 422 as no name.
    const F = textRules.BOOKING_FIELDS;
    const text = (key) => textRules.cleanText(extracted[key], F[key]);
    const cleanName = textRules.cleanText(name, F.name);
    if (!cleanName) {
      return res.status(422).json({ error: 'Extraction needs a valid phase, type, and name before a draft can be created', extracted });
    }
    const result = db.prepare(
      "INSERT INTO bookings (phase,type,name,date_from,date_to,passengers,confirmation,pin,notes,cost,created_by,review_status) VALUES (?,?,?,?,?,?,?,?,?,?,?, 'draft')"
    ).run(phase, type, cleanName, textRules.cleanDate(extracted.date_from), textRules.cleanDate(extracted.date_to),
      text('passengers'), text('confirmation'), text('pin'), text('notes'), 0, req.user.username);
    const booking = seedReconcile.shapeBooking(db.prepare('SELECT * FROM bookings WHERE id = ?').get(result.lastInsertRowid), true);
    res.status(201).json({ ok: true, booking, extracted });
  } catch (e) {
    console.error('[extract draft]', e.message);
    res.status(e.status || 500).json({ error: e.message });
  }
});

app.post('/api/bookings/:id/approve', organizerOrAgentRequired, (req, res) => {
  const result = db.prepare("UPDATE bookings SET review_status = 'approved' WHERE id = ? AND review_status = 'draft'").run(req.params.id);
  if (!result.changes) return res.status(404).json({ error: 'draft booking not found' });
  res.json({ ok: true });
});

app.post('/api/bookings', organizerOrAgentRequired, (req, res) => {
  const { phase, type, name, date_from, date_to, passengers, confirmation, pin, notes, cost, apple_wallet_url, google_wallet_url, location_url } = req.body || {};
  if (!phase || !type || !name) {
    const body = { error: 'phase, type, name required' };
    if (phase && type) Object.assign(body, textRules.requiredRefusal(body.error, 'name', textRules.BOOKING_FIELDS));
    return res.status(400).json(body);
  }
  // A booking filed under a phase the trip does not have is shown under no
  // stop and imported nowhere (see import-from-bookings below). The extract
  // draft already refused one; this route and PATCH did not.
  if (!knownBookingPhase(phase)) return res.status(400).json({ error: 'unknown phase' });
  // A type outside the schema's list was a SQLite CHECK failure (500), and an
  // array (["hotel"]) was flattened by better-sqlite3 and stored. Refused here,
  // in both languages, from the same list the CHECK is built from.
  const badType = textRules.bookingTypeRefusal(type);
  if (badType) return res.status(400).json(badType);
  // Every free-text field, link and date is checked at the write, and a
  // refusal names the field and says what to fix in Hebrew and English
  // (server/text-rules.js). The mcp booking tools call this route, so this is
  // the one place the rule lives.
  if (textRules.isBlank(name)) return res.status(400).json(textRules.requiredRefusal('text_required', 'name', textRules.BOOKING_FIELDS));
  const checked = textRules.checkFields(req.body, textRules.BOOKING_FIELDS);
  if (checked.error) return res.status(400).json(checked.error);
  const v = checked.values;
  const result = db.prepare(
    'INSERT INTO bookings (phase,type,name,date_from,date_to,passengers,confirmation,pin,notes,cost,apple_wallet_url,google_wallet_url,location_url,created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
  ).run(phase, type, v.name, v.date_from || null, v.date_to || null, v.passengers || null,
    v.confirmation || null, v.pin || null, v.notes || null, parseFloat(cost) || 0,
    v.apple_wallet_url || null, v.google_wallet_url || null, v.location_url || null, req.user.username);
  res.json({ ok: true, id: result.lastInsertRowid });
});

app.patch('/api/bookings/:id', organizerOrAgentRequired, (req, res) => {
  const fields = ['phase','type','name','date_from','date_to','passengers','confirmation','pin','notes','cost','apple_wallet_url','google_wallet_url','location_url'];
  if (req.body.phase !== undefined && !knownBookingPhase(req.body.phase)) return res.status(400).json({ error: 'unknown phase' });
  // A type this PATCH carries must be one of the list — null included, which
  // was a NOT NULL failure (500).
  if (req.body.type !== undefined) {
    const badType = textRules.bookingTypeRefusal(req.body.type);
    if (badType) return res.status(400).json(badType);
  }
  // The same checks as POST, on the fields this PATCH carries; one bad field
  // refuses the whole PATCH. null and '' keep their old meaning (clear).
  if (req.body.name !== undefined && textRules.isBlank(req.body.name)) {
    return res.status(400).json(textRules.requiredRefusal('text_required', 'name', textRules.BOOKING_FIELDS));
  }
  const checked = textRules.checkFields(req.body, textRules.BOOKING_FIELDS);
  if (checked.error) return res.status(400).json(checked.error);
  const updates = [];
  const params = [];
  for (const f of fields) {
    if (req.body[f] === undefined) continue;
    updates.push(`${f} = ?`);
    params.push(f === 'cost' ? parseFloat(req.body[f]) || 0 : Object.hasOwn(checked.values, f) ? checked.values[f] : req.body[f]);
  }
  if (!updates.length) return res.status(400).json({ error: 'no fields to update' });
  params.push(req.params.id);
  db.prepare(`UPDATE bookings SET ${updates.join(', ')} WHERE id = ?`).run(...params);
  // A hotel linked to a stop carries a check-in and a check-out item; they
  // follow the booking's dates (server/trip-structure.js onBookingChanged).
  if (req.body.date_from !== undefined || req.body.date_to !== undefined) tripStructure.onBookingChanged(req.params.id, req.user.username);
  res.json({ ok: true });
});

app.delete('/api/bookings/:id', organizerOrAgentRequired, (req, res) => {
  const row = db.prepare('SELECT seed_key FROM bookings WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'not found' });
  if (row.seed_key) return res.status(403).json({ error: 'seed bookings cannot be deleted' });
  db.prepare('DELETE FROM bookings WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

// ── "the trip file changed this" — keep mine / use the new one (#382) ────────
// A seeded booking or config plan item that a person edited AND the file then changed is kept
// as edited and flagged (server/seed-reconcile.js). These are the two answers. Organizer or agent
// only, like every other write to the row; members never see the flag (shapeBooking).
function parsePending(json) {
  try { const p = JSON.parse(json); return p && typeof p === 'object' && p.changed && typeof p.changed === 'object' ? p : null; }
  catch { return null; }
}
app.post('/api/bookings/:id/accept-seed', organizerOrAgentRequired, (req, res) => {
  const row = db.prepare('SELECT * FROM bookings WHERE id = ? AND seed_key IS NOT NULL AND retired_at IS NULL').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'seeded booking not found' });
  if (row.seed_removed) {
    // The file dropped a row somebody had edited; "use the new one" is to let it go.
    db.prepare("UPDATE bookings SET retired_at = datetime('now'), review_status = 'retired', seed_pending = NULL, seed_removed = 0 WHERE id = ?").run(row.id);
    return res.json({ ok: true, retired: true });
  }
  const pending = parsePending(row.seed_pending);
  if (!pending) return res.status(409).json({ error: 'nothing_pending' });
  const fields = Object.keys(pending.changed).filter(f => seedReconcile.BOOKING_FIELDS.includes(f));
  try {
    db.prepare(`UPDATE bookings SET ${fields.map(f => `${f} = ?`).join(', ')}${fields.length ? ', ' : ''}seed_hash = ?, seed_pending = NULL, seed_ack = NULL WHERE id = ?`)
      .run(...fields.map(f => pending.changed[f]), pending.hash, row.id);
  } catch (e) {
    console.error('[accept-seed]', e.message);
    return res.status(422).json({ error: 'the trip file value cannot be applied' });
  }
  if (fields.includes('date_from') || fields.includes('date_to')) tripStructure.onBookingChanged(row.id, req.user.username);
  res.json({ ok: true, applied: fields });
});
app.post('/api/bookings/:id/keep-seed', organizerOrAgentRequired, (req, res) => {
  const row = db.prepare('SELECT id, seed_pending, seed_removed FROM bookings WHERE id = ? AND seed_key IS NOT NULL AND retired_at IS NULL').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'seeded booking not found' });
  const pending = parsePending(row.seed_pending);
  if (!pending && !row.seed_removed) return res.status(409).json({ error: 'nothing_pending' });
  db.prepare('UPDATE bookings SET seed_ack = ?, seed_pending = NULL, seed_removed = 0 WHERE id = ?').run(row.seed_removed ? 'removed' : pending.hash, row.id);
  res.json({ ok: true });
});

app.post('/api/bookings/:id/confirmation', organizerOrAgentRequired, (req, res, next) => {
  // Multer writes to disk before the handler. Reject an absent booking before
  // accepting its bytes, then still check the UPDATE in case it was deleted.
  if (!db.prepare('SELECT id FROM bookings WHERE id = ?').get(req.params.id)) {
    return res.status(404).json({ error: 'booking not found' });
  }
  next();
}, confUpload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'pdf file required' });
  let result;
  try {
    result = db.prepare('UPDATE bookings SET conf_file = ? WHERE id = ?').run(req.file.filename, req.params.id);
  } catch (error) {
    fs.unlinkSync(req.file.path);
    throw error;
  }
  if (!result.changes) {
    fs.unlinkSync(req.file.path);
    return res.status(404).json({ error: 'booking not found' });
  }
  res.json({ ok: true, conf_file: req.file.filename });
});

// The one place a document leaves the server. `root` is the directory the caller meant to serve from, and every caller names
// one: a document never reaches the client from anywhere it did not choose. With `nested` the file may be anywhere under root.
// What is checked, and what is left open on purpose, is in document-guard.js.
function protectedDocumentResponse(res, filePath, disposition = 'attachment', { root, nested = false } = {}) {
  if (typeof root !== 'string' || root === '') throw new Error('protectedDocumentResponse needs the directory it serves from');
  const opened = documentGuard.openDocument(filePath, root, { nested });
  if (opened.error) return res.status(opened.status).json({ error: opened.error });
  const { fd } = opened;
  const filename = path.basename(filePath).replace(/["\\\x00-\x1f\x7f]/g, '_');
  // HTTP header values must be ASCII. Keep a conservative fallback for older
  // clients and preserve the original Unicode name through RFC 5987 encoding.
  const asciiFilename = filename.replace(/[^\x20-\x7e]/g, '_');
  const encodedFilename = encodeURIComponent(filename).replace(/[!'()*]/g,
    char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  const contentTypes = {
    '.pdf': 'application/pdf',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.txt': 'text/plain; charset=utf-8',
    // A photographed confirmation. Raster types only: .svg stays unmapped for
    // the same reason .html does — it can carry script.
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    // .html is deliberately NOT here. A booking page an organizer saved from
    // their browser is a real source document, and served as text/html on this
    // origin it would run its own scripts with a trip member's session. It
    // falls through to application/octet-stream, which with nosniff is a
    // download and never a page.
    '.md': 'text/markdown; charset=utf-8',
    '.pkpass': 'application/vnd.apple.pkpass',
  };
  res.setHeader('Content-Type', contentTypes[path.extname(filePath).toLowerCase()] || 'application/octet-stream');
  res.setHeader('Content-Disposition', `${disposition}; filename="${asciiFilename}"; filename*=UTF-8''${encodedFilename}`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  return documentGuard.streamDocument(res, fd, filePath, ['Content-Type', 'Content-Disposition', 'Cache-Control', 'X-Content-Type-Options']);
}

// Where a trip's source documents are, in the order they are looked for.
// Provisioning hard-links each original into the trip's own NFS directory — one
// physical copy, shared with the control plane's store — and names it in
// TRIP_DOCUMENTS_DIR. A container created before that variable existed still
// has DATA_DIR=<its NFS dir>/server-data, so the same directory is derived from
// it. A trip whose documents could not be linked carries a copy beside its
// config instead.
const TRIP_DOCUMENT_DIRS = [
  process.env.TRIP_DOCUMENTS_DIR,
  path.basename(DATA_DIR) === 'server-data' ? path.join(path.dirname(DATA_DIR), 'documents') : null,
  path.join(TRIP_DIR, 'documents'),
].filter((dir, index, all) => typeof dir === 'string' && dir !== '' && all.indexOf(dir) === index);

function tripDocumentPath(file) {
  for (const dir of TRIP_DOCUMENT_DIRS) {
    const candidate = path.join(dir, file);
    if (documentGuard.isPlainDocument(candidate, dir)) return candidate;
  }
  return null;
}

// Where a stored confirmation is, with the directory it was found in (protectedDocumentResponse refuses a file that is not
// really in it). A link is never chosen; when nothing matches, the first candidate is returned and answers 404.
function confirmationPath(filename, { staticOnly = false } = {}) {
  const safeName = path.basename(filename);
  const candidates = (staticOnly
    ? [STATIC_CONFIRMATIONS_DIR]
    // TRIP_DIR/documents holds the source documents a provisioned trip was
    // built from, under content-addressed names — see documents.json.
    : [CONF_DIR, ...TRIP_DOCUMENT_DIRS, STATIC_CONFIRMATIONS_DIR]
  ).map((root) => ({ file: path.join(root, safeName), root }));
  return candidates.find(({ file, root }) => documentGuard.isPlainDocument(file, root)) || candidates[0];
}

// One authenticated endpoint serves both files uploaded through the booking
// form and older/seed files stored under site/confirmations. This lets every
// UI call site use the same Authorization-header blob flow.
app.get('/api/bookings/confirmation/:fn', authRequired, (req, res) => {
  const { file, root } = confirmationPath(req.params.fn);
  return protectedDocumentResponse(res, file, 'inline', { root });
});

// The source documents a provisioned trip was built from, and what each one
// supports — documents.json, written by the provisioner beside the config. A
// booking has one conf_file and a hotel card one link; this is where "this
// voucher supports that stay AND that booking" reaches the site.
//
// Behind the same authentication as every other trip document, and it lists
// only content-addressed names that are actually present: a manifest line
// naming anything else is dropped, never followed, so this can never become a
// way to probe or reach a path.
const TRIP_DOCUMENT_FILE = /^[a-f0-9]{64}\.(pdf|docx|xlsx|html|txt|png|jpg|webp|gif)$/;
app.get('/api/trip-documents', authRequired, (_req, res) => {
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(TRIP_DIR, 'documents.json'), 'utf8'));
  } catch {
    return res.json([]);
  }
  if (!Array.isArray(manifest)) return res.json([]);
  const present = (file) => tripDocumentPath(file) !== null;
  const links = (raw) => (Array.isArray(raw) ? raw : []).flatMap((link) => {
    if (link?.kind === 'phase' && typeof link.id === 'string') return [{ kind: 'phase', id: link.id }];
    if (link?.kind === 'booking' && typeof link.seed_key === 'string') return [{ kind: 'booking', seed_key: link.seed_key }];
    return [];
  });
  res.json(manifest
    .filter((doc) => typeof doc?.file === 'string' && TRIP_DOCUMENT_FILE.test(doc.file) && present(doc.file))
    .map((doc) => ({
      file: doc.file,
      filename: typeof doc.filename === 'string' ? doc.filename : null,
      mime: typeof doc.mime === 'string' ? doc.mime : null,
      links: links(doc.links),
    })));
});

// Preserve old bookmarks/links, but route them through the same authentication
// boundary instead of allowing Nginx to read the files from disk directly.
app.get('/confirmations/view/:fn', authRequired, (req, res) => {
  const { file, root } = confirmationPath(req.params.fn, { staticOnly: true });
  return protectedDocumentResponse(res, file, 'inline', { root });
});
app.get('/confirmations/:fn', authRequired, (req, res) => {
  const { file, root } = confirmationPath(req.params.fn, { staticOnly: true });
  return protectedDocumentResponse(res, file, 'attachment', { root });
});

const pkpassUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, CONF_DIR),
    filename: (req, _file, cb) => cb(null, `wallet-apple-${req.params.id}-${Date.now()}.pkpass`),
  }),
  fileFilter: (_req, file, cb) => cb(null, file.originalname.endsWith('.pkpass') || file.mimetype === 'application/vnd.apple.pkpass'),
  limits: { fileSize: 10 * 1024 * 1024 },
});

app.post('/api/bookings/:id/wallet-apple', organizerOrAgentRequired, pkpassUpload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'pkpass file required' });
  db.prepare('UPDATE bookings SET pkpass_file = ? WHERE id = ?').run(req.file.filename, req.params.id);
  res.json({ ok: true, pkpass_file: req.file.filename });
});

app.get('/api/bookings/wallet-apple/:fn', authRequired, (req, res) => {
  const fn = path.basename(req.params.fn);
  return protectedDocumentResponse(res, path.join(CONF_DIR, fn), 'attachment', { root: CONF_DIR });
});

// ── PHASE PLAN ITEMS ──────────────────────────────────────────────────────────
// Which phase ids a plan row may be filed under is knownPhase() (above): the
// trip's stops as they are now, plus every phase the config names. It was a
// Set frozen at boot, so a stop split off after the interview could hold no
// plan at all.

// Surfaces a reviewer's rewrite as one object rather than four loose columns,
// so a caller can test `item.correction` instead of knowing the schema. The
// superseded wording rides along: the site strikes it through, and an agent
// relaying the change to the organizer can quote what it used to say.
function withCorrection(row) {
  if (!row) return row;
  if (!row.correction_note && !row.text_he_prev && !row.text_en_prev
      && !row.label_he_prev && !row.label_en_prev) return row;
  return {
    ...row,
    correction: {
      note: row.correction_note || null,
      at:   row.corrected_at || null,
      previous: {
        text_he:  row.text_he_prev  ?? null,
        text_en:  row.text_en_prev  ?? null,
        label_he: row.label_he_prev ?? null,
        label_en: row.label_en_prev ?? null,
      },
    },
  };
}

// Drafts are a private organizer workflow, so every route that resolves a
// booking has to say whose eyes the answer is for. Kept as one predicate
// rather than repeated inline: GET /api/bookings had the only copy, and the
// Classic plan projection below silently didn't.
function canReviewDrafts(req) {
  return Boolean(req?.user?.isAgent)
      || Boolean(req?.user?.secondaryOrganizer)
      || normalizeOrganizers(TRIP_CONFIG.agent).includes(req?.user?.username);
}

// Classic's half of the same boundary living-journey.js's serializeItinerary()
// enforces for Modern: a booking still in organizer review must not reach a
// member through an attached plan-item card, only through /api/bookings.
// Fails safe — a caller that forgets to pass the viewer's capability gets the
// member-visible projection, never the draft.
function joinBooking(item, { includeDrafts = false } = {}) {
  // The seed flags ride the same capability as drafts: the organizer's (#382). The hash and ack
  // columns are never served.
  const withCorr = withCorrection(seedReconcile.shapePlanItem(item, includeDrafts));
  if (!item.booking_id) return withCorr;
  const bk = db.prepare(
    'SELECT id, name, confirmation, conf_file, type, phase, location_url FROM bookings WHERE id = ? AND retired_at IS NULL' +
    (includeDrafts ? '' : " AND COALESCE(review_status, 'approved') = 'approved'")
  ).get(item.booking_id);
  if (!bk) return { ...withCorr, booking: null };
  // A hotel's check-in/check-out resolve its place the way every other screen
  // does (server/hotel-place.js); the card keeps its four fields plus `place`.
  const { type, phase, location_url, ...card } = bk;
  const place = hotelPlaces.decorateBooking(bk).place;
  return { ...hotelPlaces.decorateItem(withCorr, bk), booking: place ? { ...card, place } : card };
}

const PLAN_STATUSES = new Set(['confirmed', 'needs_review']);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
// A plan date a Classic handler is SENT must be a day on the calendar, not only
// the shape (second boundary re-check of PR #373). Refused with the route's own
// error, plus `field` and `detail`. Reads keep ISO_DATE_RE: a row an older
// server stored on 2027-02-30 is served as it is.
const { isCalendarDay, CALENDAR_DAY_DETAIL } = require('./calendar-day');
const planDateRefusal = (error, field) => ({ error, field, detail: CALENDAR_DAY_DETAIL });
// 24-hour HH:MM. Matches what <input type="time"> submits and what the config
// schedule already uses, so a DB plan item sorts against the same shape.
const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

// A plan item's time may be exact ("09:00") or rough ("morning"). Rough values
// are a closed vocabulary rather than free text so they stay translatable and
// sortable; the minutes below are only a sort position, never displayed.
const ROUGH_TIMES = { morning: 9 * 60, noon: 12 * 60, afternoon: 15 * 60, evening: 19 * 60 };
const ENRICHMENT_STATUSES = new Set(['none', 'pending', 'done', 'failed']);

function isValidPlanTime(t) {
  return HHMM_RE.test(t) || Object.prototype.hasOwnProperty.call(ROUGH_TIMES, t);
}

// Minutes since midnight, so an exact time and a rough one order against each
// other ("morning" lands between 08:00 and 10:00). Null time sorts last.
function planTimeSort(t) {
  if (t === undefined || t === null || t === '') return null;
  if (HHMM_RE.test(t)) {
    const [h, m] = t.split(':').map(Number);
    return h * 60 + m;
  }
  return ROUGH_TIMES[t] ?? null;
}

// Fails safe, the same way shared/needs-schema.js does: an unrecognized status
// resolves to the MOST restrictive option. The z.enum in mcp/mcp.js only guards
// the agent path — a direct HTTP caller writing 'needs-review' would otherwise
// store it verbatim and the UI, which tests `=== 'needs_review'`, would render
// it as organizer-confirmed and never surface it for review.
function normalizePlanStatus(v) {
  if (v === undefined || v === null || v === '') return null;
  return PLAN_STATUSES.has(v) ? v : 'needs_review';
}

// Validates before binding. better-sqlite3 rejects a non-primitive binding with
// an unhandled throw, which Express renders as a 500 carrying a stack trace and
// absolute server paths.
function planFieldError(body, { requireText }) {
  const isStr = v => typeof v === 'string';
  if (requireText && (!isStr(body.text_he) || !body.text_he.trim())) {
    return 'text_he required (non-empty string)';
  }
  for (const f of ['text_he', 'text_en', 'location_url', 'time',
                   'waze_url', 'website_url', 'ticket_url']) {
    const v = body[f];
    if (v !== undefined && v !== null && !isStr(v)) return `${f} must be a string`;
  }
  // The one refusal here that is an object: it names its field (the routes
  // send a string refusal as { error }).
  const d = body.date;
  if (d !== undefined && d !== null && d !== '' && !isCalendarDay(d)) {
    return planDateRefusal('date must be YYYY-MM-DD', 'date');
  }
  const t = body.time;
  if (t !== undefined && t !== null && t !== '' && (!isStr(t) || !isValidPlanTime(t))) {
    return `time must be HH:MM (24-hour) or one of: ${Object.keys(ROUGH_TIMES).join(', ')}`;
  }
  // Every link field, not just location_url — these are rendered as hrefs, and
  // the enrichment worker writes three of them from model output.
  for (const f of ['location_url', 'waze_url', 'website_url', 'ticket_url']) {
    const u = body[f];
    if (u !== undefined && u !== null && u !== '' && !/^https?:\/\//i.test(u)) {
      return `${f} must be an http(s) URL`;
    }
  }
  const s = body.sort_order;
  if (s !== undefined && s !== null && !Number.isFinite(Number(s))) {
    return 'sort_order must be a number';
  }
  // PATCH exposes this so an operator can re-queue a single item; without a
  // check any string would land in the column, and the worker's WHERE clauses
  // would then silently never match it again.
  const es = body.enrichment_status;
  if (es !== undefined && es !== null && !ENRICHMENT_STATUSES.has(es)) {
    return `enrichment_status must be one of: ${[...ENRICHMENT_STATUSES].join(', ')}`;
  }
  const b = body.booking_id;
  if (b !== undefined && b !== null && b !== '' && !Number.isInteger(Number(b))) {
    return 'booking_id must be an integer';
  }
  return null;
}

app.get('/api/phases/:phase_id/plan', authRequired, (req, res) => {
  if (!knownPhase(req.params.phase_id)) return res.status(400).json({ error: 'unknown phase' });
  const rows = db.prepare(
    // time_sort, not time: a rough token would otherwise sort lexically, putting
    // "afternoon" before "morning". COALESCE parks untimed items at the end.
    'SELECT * FROM phase_plan_items WHERE phase_id = ? ' +
    'ORDER BY date ASC, sort_order ASC, COALESCE(time_sort, 99999) ASC, id ASC'
  ).all(req.params.phase_id);
  const includeDrafts = canReviewDrafts(req);
  res.json(rows.map((row) => joinBooking(row, { includeDrafts })));
});

// Day headlines for a phase. Separate from the item list so /plan keeps its
// array shape, which the agent tools and existing callers rely on.
app.get('/api/phases/:phase_id/plan/days', authRequired, (req, res) => {
  if (!knownPhase(req.params.phase_id)) return res.status(400).json({ error: 'unknown phase' });
  res.json(db.prepare(
    'SELECT phase_id, date, label_he, label_en, enrichment_status, ' +
    'label_he_prev, label_en_prev, correction_note, corrected_at, review_status ' +
    'FROM phase_plan_days WHERE phase_id = ? ORDER BY date ASC'
  ).all(req.params.phase_id).map(withCorrection));
});

// Rewrites the leading date stamp of each given date's headline to match the
// date it now sits on, recording it as an ordinary correction so the site shows
// the old stamp struck through. Deterministic and immediate: no model, nothing
// queued, no way for it to come back with the wrong answer.
function repairStampsOn(phaseId, dates) {
  const read = db.prepare(
    'SELECT label_he, label_en, label_he_prev, label_en_prev FROM phase_plan_days WHERE phase_id = ? AND date = ?');
  const write = db.prepare(
    'UPDATE phase_plan_days SET label_he = ?, label_en = ?, ' +
    'label_he_prev = COALESCE(label_he_prev, ?), label_en_prev = COALESCE(label_en_prev, ?), ' +
    "correction_note = ?, corrected_at = datetime('now') WHERE phase_id = ? AND date = ?");
  const repaired = [];
  for (const date of dates) {
    const row = read.get(phaseId, date);
    if (!row) continue;
    const he = repairDayStamp(row.label_he, date);
    const en = repairDayStamp(row.label_en, date);
    if (!he && !en) continue;
    write.run(
      he || row.label_he, en || row.label_en,
      he ? row.label_he : null, en ? row.label_en : null,
      'date in the headline updated to the day it now falls on',
      phaseId, date
    );
    repaired.push(date);
  }
  return repaired;
}

// A date change makes wording wrong somewhere else, not where it happened:
// "tomorrow we climb Diamond Head" sits on the day BEFORE the day that moved.
// So the whole phase goes back through review, not just the dates touched.
// Rows the reviewer already corrected are re-queued too — a second swap can
// invalidate the correction the first one produced.
function queuePhaseReview(phaseId) {
  db.prepare(
    "UPDATE phase_plan_items SET review_status = 'pending', review_attempts = 0 WHERE phase_id = ?"
  ).run(phaseId);
  db.prepare(
    "UPDATE phase_plan_days SET review_status = 'pending', review_attempts = 0 WHERE phase_id = ?"
  ).run(phaseId);
}

// Every dated item belongs to a day that should have a headline; queue one if
// this is the first item on that date.
function ensurePlanDay(phaseId, date) {
  if (!date) return;
  db.prepare(
    "INSERT OR IGNORE INTO phase_plan_days (phase_id,date,enrichment_status) VALUES (?,?,?)"
  ).run(phaseId, date, HERMES_URL ? 'pending' : 'none');
}

// An item on no day is legitimate (an idea nobody has placed yet; the site lists it under
// "Not on a day yet"), but a caller that meant a day and left the date out used to get a
// response identical to success. The fields ride at the top level, next to the item's own,
// so the one that reads the response cannot miss them. Only when the stored row has no date.
function unscheduledNotice(row) {
  if (row && row.date) return {};
  return {
    unscheduled: true,
    note: "This item is on no day; the site lists it under 'Not on a day yet'. Pass date (YYYY-MM-DD) to put it on a day.",
  };
}

app.post('/api/phases/:phase_id/plan', organizerOrAgentRequired, (req, res) => {
  if (!knownPhase(req.params.phase_id)) return res.status(400).json({ error: 'unknown phase' });
  const body = req.body || {};
  const bad = planFieldError(body, { requireText: true });
  if (bad) return res.status(400).json(typeof bad === 'string' ? { error: bad } : bad);
  const { date, time, text_he, text_en, location_url, booking_id, status, sort_order,
          waze_url, website_url, ticket_url } = body;
  const result = db.prepare(
    'INSERT INTO phase_plan_items (phase_id,date,time,time_sort,text_he,text_en,location_url,' +
    'waze_url,website_url,ticket_url,booking_id,status,sort_order,created_by,enrichment_status) ' +
    'VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
  ).run(
    req.params.phase_id,
    date || null, time || null, planTimeSort(time), text_he.trim(),
    text_en || null, location_url || null,
    waze_url || null, website_url || null, ticket_url || null,
    // Whether a booking already covers this is a lookup, not a judgment, so it
    // resolves here rather than waiting on the enrichment worker — which may be
    // minutes behind, or unreachable entirely.
    booking_id ? Number(booking_id)
               : findMatchingBooking({ phase_id: req.params.phase_id, text_he, text_en }),
    normalizePlanStatus(status) || 'confirmed',
    sort_order != null ? Number(sort_order) : 0,
    req.user.username,
    // Queued rather than enriched inline: the request returns immediately and
    // the worker fills the links in, retrying if Hermes isn't reachable. With
    // no worker configured (HERMES_URL unset — the usual case for a
    // control-plane-provisioned site, where link enrichment already ran at
    // setup) there is nothing to move it off 'pending', so it would show a
    // permanent "Finding links…" spinner — record 'none' instead.
    HERMES_URL ? 'pending' : 'none'
  );
  const created = db.prepare('SELECT * FROM phase_plan_items WHERE id = ?').get(result.lastInsertRowid);
  ensurePlanDay(req.params.phase_id, date || null);
  journey.syncFromLegacy('legacy-plan-create');
  kickEnrichmentSoon();
  res.status(201).json({ ...joinBooking(created, { includeDrafts: true }), ...unscheduledNotice(created) });
});

app.patch('/api/phases/:phase_id/plan/:id', organizerOrAgentRequired, (req, res) => {
  if (!knownPhase(req.params.phase_id)) return res.status(400).json({ error: 'unknown phase' });
  const body = req.body || {};
  const bad = planFieldError(body, { requireText: false });
  if (bad) return res.status(400).json(typeof bad === 'string' ? { error: bad } : bad);
  if (body.text_he !== undefined && !String(body.text_he).trim()) {
    return res.status(400).json({ error: 'text_he cannot be empty' });
  }

  // Scope the existence check to this phase. Matching on id alone let a
  // cross-phase PATCH change nothing yet return 200 with the OTHER phase's row,
  // which the caller then cached under the wrong phase.
  // date comes back too: a PATCH that moves an item to another date has to
  // re-review the phase, and that needs the value it is moving away from.
  const existing = db.prepare('SELECT id, date FROM phase_plan_items WHERE id = ? AND phase_id = ?')
    .get(req.params.id, req.params.phase_id);
  if (!existing) return res.status(404).json({ error: 'not found' });
  // Moving an item to another stop (run notes F6: this PATCH did not accept
  // phase_id at all). The target is checked like the route's own phase.
  if (body.phase_id !== undefined && (typeof body.phase_id !== 'string' || !knownPhase(body.phase_id))) {
    return res.status(400).json({ error: 'unknown phase' });
  }
  const targetPhase = body.phase_id !== undefined ? body.phase_id : req.params.phase_id;
  const phaseMoved = targetPhase !== req.params.phase_id;

  const allowed = ['phase_id','date','time','text_he','text_en','location_url','booking_id','status','sort_order',
                   'waze_url','website_url','ticket_url','enrichment_status'];
  const updates = [];
  const params = [];
  for (const f of allowed) {
    if (body[f] !== undefined) {
      updates.push(`${f} = ?`);
      if (f === 'booking_id') params.push(body[f] ? Number(body[f]) : null);
      else if (f === 'sort_order') params.push(Number(body[f]));
      // An explicit empty/unknown status is ambiguous, so it fails safe rather
      // than clearing the column.
      else if (f === 'status') params.push(normalizePlanStatus(body[f]) || 'needs_review');
      else params.push(body[f]);
    }
  }
  // time and time_sort must never drift apart, so the derived column is written
  // alongside rather than left to a separate caller.
  if (body.time !== undefined) { updates.push('time_sort = ?'); params.push(planTimeSort(body.time)); }
  // A direct organizer rewrite supersedes any pending review correction: the
  // struck-through "corrected" indicator must not outlive the wording that
  // triggered it, or it keeps showing stale text next to what's now the
  // organizer's own deliberate edit with no way to dismiss it.
  if (body.text_he !== undefined || body.text_en !== undefined) {
    updates.push('text_he_prev = NULL', 'text_en_prev = NULL', 'correction_note = NULL', 'corrected_at = NULL');
  }
  if (!updates.length) return res.status(400).json({ error: 'no fields to update' });
  params.push(req.params.id, req.params.phase_id);
  const dateMoved = body.date !== undefined && body.date !== existing.date;
  db.transaction(() => {
    db.prepare(`UPDATE phase_plan_items SET ${updates.join(', ')} WHERE id = ? AND phase_id = ?`).run(...params);
    // A moved item needs a day to land on in its new stop.
    if (phaseMoved) ensurePlanDay(targetPhase, body.date !== undefined ? body.date || null : existing.date);
    // Moving a single item to another date is a schedule change too, and carries
    // the same risk of leaving "tomorrow we…" behind on a neighbouring day.
    // Only when the date actually moved — a text or link edit isn't a reshuffle.
    // Moving it to another stop changes both stops' schedules.
    if (dateMoved || phaseMoved) queuePhaseReview(req.params.phase_id);
    if (phaseMoved) queuePhaseReview(targetPhase);
  })();
  if (dateMoved || phaseMoved) kickEnrichmentSoon();
  const updated = db.prepare('SELECT * FROM phase_plan_items WHERE id = ? AND phase_id = ?')
    .get(req.params.id, targetPhase);
  journey.syncFromLegacy('legacy-plan-update');
  const review = phaseMoved
    ? { review: { status: HERMES_URL ? 'queued' : 'unavailable', scope: 'phases', phases: [req.params.phase_id, targetPhase] } }
    : dateMoved ? { review: { status: HERMES_URL ? 'queued' : 'unavailable', scope: 'phase' } } : {};
  res.json({ ...joinBooking(updated, { includeDrafts: true }), ...unscheduledNotice(updated), ...review });
});

app.delete('/api/phases/:phase_id/plan/:id', organizerOrAgentRequired, (req, res) => {
  if (!knownPhase(req.params.phase_id)) return res.status(400).json({ error: 'unknown phase' });
  const row = db.prepare('SELECT id FROM phase_plan_items WHERE id = ? AND phase_id = ?').get(req.params.id, req.params.phase_id);
  if (!row) return res.status(404).json({ error: 'not found' });
  db.prepare('DELETE FROM phase_plan_items WHERE id = ?').run(req.params.id);
  journey.syncFromLegacy('legacy-plan-delete');
  // Every other DELETE in this file answers {ok:true}, and mcp/mcp.js's
  // apiDelete() parses the body unconditionally — a 204 made the agent's
  // delete_plan_item throw on every successful delete.
  res.json({ ok: true });
});

// The plan-item twin of /api/bookings/:id/accept-seed and keep-seed (#382). The plan is
// phase_plan_items; an accepted value is a Classic write, so it syncs into a revision like one.
function acceptPlanSeed(row, res) {
  if (row.seed_removed) return res.status(409).json({ error: 'removed_from_file', detail: 'The trip file no longer has this item; delete it from the plan if you want it gone.' });
  const pending = parsePending(row.seed_pending);
  if (!pending) return res.status(409).json({ error: 'nothing_pending' });
  const fields = Object.keys(pending.changed).filter(f => seedReconcile.PLAN_FIELDS.includes(f));
  db.prepare(`UPDATE phase_plan_items SET ${fields.map(f => `${f} = ?`).join(', ')}${fields.length ? ', ' : ''}config_hash = ?, seed_pending = NULL, seed_ack = NULL WHERE id = ?`)
    .run(...fields.map(f => pending.changed[f]), pending.hash, row.id);
  journey.syncFromLegacy('config-accept-seed');
  return res.json({ ok: true, applied: fields.filter(f => f !== 'time_sort') });
}
function keepPlanSeed(row, res) {
  const pending = parsePending(row.seed_pending);
  if (!pending && !row.seed_removed) return res.status(409).json({ error: 'nothing_pending' });
  db.prepare('UPDATE phase_plan_items SET seed_ack = ?, seed_pending = NULL, seed_removed = 0 WHERE id = ?').run(row.seed_removed ? 'removed' : pending.hash, row.id);
  return res.json({ ok: true });
}
// By the plan's own row id, as the Classic plan routes address it...
app.post('/api/phases/:phase_id/plan/:id/accept-seed', organizerOrAgentRequired, (req, res) => {
  if (!knownPhase(req.params.phase_id)) return res.status(400).json({ error: 'unknown phase' });
  const row = db.prepare('SELECT * FROM phase_plan_items WHERE id = ? AND phase_id = ? AND config_ref IS NOT NULL').get(req.params.id, req.params.phase_id);
  return row ? acceptPlanSeed(row, res) : res.status(404).json({ error: 'not found' });
});
app.post('/api/phases/:phase_id/plan/:id/keep-seed', organizerOrAgentRequired, (req, res) => {
  if (!knownPhase(req.params.phase_id)) return res.status(400).json({ error: 'unknown phase' });
  const row = db.prepare('SELECT * FROM phase_plan_items WHERE id = ? AND phase_id = ? AND config_ref IS NOT NULL').get(req.params.id, req.params.phase_id);
  return row ? keepPlanSeed(row, res) : res.status(404).json({ error: 'not found' });
});
// ...and by item_uid, as the itinerary (what the Modern UI shows) addresses it.
function planRowByItemUid(uid) {
  if (typeof uid !== 'string') return null;
  return db.prepare('SELECT * FROM phase_plan_items WHERE config_ref IS NOT NULL').all().find(r =>
    (r.itinerary_item_uid || `cfg_${crypto.createHash('sha256').update(r.config_ref).digest('hex').slice(0, 16)}`) === uid) || null;
}
app.post('/api/itinerary/items/:item_uid/accept-seed', organizerOrAgentRequired, (req, res) => {
  const row = planRowByItemUid(req.params.item_uid);
  return row ? acceptPlanSeed(row, res) : res.status(404).json({ error: 'not found' });
});
app.post('/api/itinerary/items/:item_uid/keep-seed', organizerOrAgentRequired, (req, res) => {
  const row = planRowByItemUid(req.params.item_uid);
  return row ? keepPlanSeed(row, res) : res.status(404).json({ error: 'not found' });
});

// ── Active-plan day headlines: the part that says what a day IS ──────────────
// Every existing writer of a headline is write-once: ensurePlanDay() inserts no
// label at all, and both the enrichment worker and promote-config-days write
// theirs through COALESCE, which only fills a NULL. So once a day had a name,
// no API call could change it — re-plan a day and its items moved while the
// headline stayed behind, describing yesterday's plan. This is the explicit
// overwrite path that was missing.
app.patch('/api/phases/:phase_id/plan/days/:date', organizerOrAgentRequired, (req, res) => {
  const phaseId = req.params.phase_id;
  if (!knownPhase(phaseId)) return res.status(400).json({ error: 'unknown phase' });
  const { date } = req.params;
  if (!isCalendarDay(date)) return res.status(400).json(planDateRefusal('date must be YYYY-MM-DD', 'date'));
  const body = req.body || {};
  for (const f of ['label_he', 'label_en']) {
    if (body[f] !== undefined && body[f] !== null && typeof body[f] !== 'string') {
      return res.status(400).json({ error: `${f} must be a string` });
    }
  }
  if (body.label_he === undefined && body.label_en === undefined) {
    return res.status(400).json({ error: 'no fields to update' });
  }
  // Only the fields actually sent are touched; an omitted one keeps what's
  // stored rather than being cleared to NULL.
  const existing = db.prepare('SELECT label_he, label_en FROM phase_plan_days WHERE phase_id = ? AND date = ?')
    .get(phaseId, date);
  // An explicit null clears the field directly — String(null).trim() would
  // otherwise stringify it to the literal text "null" and store that.
  const pick = (f) => {
    if (body[f] === undefined) return existing?.[f] ?? null;
    if (body[f] === null) return null;
    return String(body[f]).trim() || null;
  };
  const labelHe = pick('label_he');
  const labelEn = pick('label_en');
  // A day that now has a headline has nothing left for the worker to write; one
  // whose headline was just cleared goes back in the queue instead of staying
  // blank forever.
  const status = (labelHe || labelEn) ? 'done' : (HERMES_URL ? 'pending' : 'none');
  // A direct organizer rewrite supersedes any pending review correction, the
  // same way the item PATCH above does — otherwise the struck-through
  // "corrected" indicator would keep pointing at wording the organizer has
  // since deliberately replaced, with no way to dismiss it.
  const clearCorrection = body.label_he !== undefined || body.label_en !== undefined;
  db.prepare(
    'INSERT INTO phase_plan_days (phase_id,date,label_he,label_en,enrichment_status,enrich_attempts) ' +
    'VALUES (?,?,?,?,?,0) ON CONFLICT(phase_id,date) DO UPDATE SET ' +
    'label_he = excluded.label_he, label_en = excluded.label_en, ' +
    'enrichment_status = excluded.enrichment_status, enrich_attempts = 0' +
    (clearCorrection ? ', label_he_prev = NULL, label_en_prev = NULL, correction_note = NULL, corrected_at = NULL' : '')
  ).run(phaseId, date, labelHe, labelEn, status);
  journey.syncFromLegacy('legacy-plan-day-update');
  res.json(db.prepare(
    'SELECT phase_id, date, label_he, label_en, enrichment_status FROM phase_plan_days ' +
    'WHERE phase_id = ? AND date = ?'
  ).get(phaseId, date));
});

// Swapping two days of the active plan is one operation, not a batch of edits.
// Done as N separate PATCHes there is no intermediate state that is correct —
// halfway through, both days' items carry the same date and the site renders
// them as one merged block — and a partial failure strands the schedule there.
// It also cannot move the headlines at all, so 13/8 would keep announcing
// "Diamond Head" while listing the Southeast Oahu items. Everything moves
// together, in one transaction, or nothing does.
app.post('/api/phases/:phase_id/plan/swap-days', organizerOrAgentRequired, (req, res) => {
  const phaseId = req.params.phase_id;
  if (!knownPhase(phaseId)) return res.status(400).json({ error: 'unknown phase' });
  const { date_a, date_b } = req.body || {};
  for (const [name, v] of [['date_a', date_a], ['date_b', date_b]]) {
    if (!isCalendarDay(v)) return res.status(400).json(planDateRefusal(`${name} must be YYYY-MM-DD`, name));
  }
  if (date_a === date_b) return res.status(400).json({ error: 'date_a and date_b must differ' });

  db.transaction(() => {
    // One statement, not two: moving A→B and then B→A as separate UPDATEs
    // collides in the middle and lands everything on a single date.
    db.prepare(
      'UPDATE phase_plan_items SET date = CASE date WHEN ? THEN ? ELSE ? END ' +
      'WHERE phase_id = ? AND date IN (?, ?)'
    ).run(date_a, date_b, date_a, phaseId, date_a, date_b);

    // The headline describes the day's content, so it travels with it — and so
    // does any correction history riding on it: a headline the reviewer already
    // corrected once is still the same correction after it moves to a new date,
    // not something to silently forget.
    const read = db.prepare(
      'SELECT label_he, label_en, label_he_prev, label_en_prev, correction_note, corrected_at ' +
      'FROM phase_plan_days WHERE phase_id = ? AND date = ?'
    );
    const fromA = read.get(phaseId, date_a);
    const fromB = read.get(phaseId, date_b);
    db.prepare('DELETE FROM phase_plan_days WHERE phase_id = ? AND date IN (?, ?)')
      .run(phaseId, date_a, date_b);
    const write = db.prepare(
      'INSERT INTO phase_plan_days (phase_id,date,label_he,label_en,label_he_prev,label_en_prev,' +
      'correction_note,corrected_at,enrichment_status,enrich_attempts) ' +
      'VALUES (?,?,?,?,?,?,?,?,?,0)'
    );
    // A date that carried no headline row still needs one once it holds items —
    // queued as 'pending' so the worker names it after what is now there.
    const put = (date, src) => {
      const hasItems = db.prepare(
        'SELECT 1 FROM phase_plan_items WHERE phase_id = ? AND date = ? LIMIT 1'
      ).get(phaseId, date);
      if (!src && !hasItems) return;
      write.run(phaseId, date, src?.label_he ?? null, src?.label_en ?? null,
                src?.label_he_prev ?? null, src?.label_en_prev ?? null,
                src?.correction_note ?? null, src?.corrected_at ?? null,
                (src?.label_he || src?.label_en) ? 'done' : (HERMES_URL ? 'pending' : 'none'));
    };
    put(date_a, fromB);
    put(date_b, fromA);
    // A headline that stamps its own date is now stamped with the date it came
    // from. That repair is arithmetic, so it happens here and now rather than
    // being queued for a model — which got it wrong in practice anyway.
    repairStampsOn(phaseId, [date_a, date_b]);
  })();

  // Read back both days in the same response. Verifying a swap means looking at
  // what the schedule says afterwards, not at whether the write returned 200.
  const items = db.prepare(
    'SELECT * FROM phase_plan_items WHERE phase_id = ? AND date IN (?, ?) ' +
    'ORDER BY date ASC, sort_order ASC, COALESCE(time_sort, 99999) ASC, id ASC'
  ).all(phaseId, date_a, date_b);
  // Same columns as GET /plan/days, so a swap response and a fresh fetch carry
  // the same shape — including `correction`, which repairStampsOn() may have
  // just written synchronously above. Without it, an agent reading this
  // response straight off the swap (as swap_plan_days's own tool description
  // tells it to) would have no way to see that a headline was just rewritten.
  const days = db.prepare(
    'SELECT phase_id, date, label_he, label_en, enrichment_status, ' +
    'label_he_prev, label_en_prev, correction_note, corrected_at, review_status ' +
    'FROM phase_plan_days WHERE phase_id = ? AND date IN (?, ?) ORDER BY date ASC'
  ).all(phaseId, date_a, date_b).map(withCorrection);
  // Wording that referred to the old order is now wrong somewhere in this
  // phase. Queued, not run inline: a Hermes call takes ~30-90s and the laptop
  // it runs on is routinely closed — a schedule edit must not depend on that.
  queuePhaseReview(phaseId);
  journey.syncFromLegacy('legacy-plan-swap-days');
  kickEnrichmentSoon();
  res.json({
    ok: true, phase_id: phaseId, swapped: [date_a, date_b], days,
    items: items.map((item) => joinBooking(item, { includeDrafts: true })),
    // The caller has to come back for this. get_phase_plan returns whatever
    // the reviewer has written by then, and an agent that made this change is
    // expected to relay those corrections to the organizer.
    review: {
      status: HERMES_URL ? 'queued' : 'unavailable',
      scope:  'phase',
      detail: HERMES_URL
        ? 'Descriptions mentioning a day ("tomorrow", "Thursday", a date) may now be wrong. ' +
          'Re-read get_phase_plan shortly and relay any item or day carrying a `correction` to the organizer.'
        : 'No reviewer configured (HERMES_URL unset) — descriptions were not checked for stale day references.',
    },
  });
});

// ── Plan-item AI enrichment ───────────────────────────────────────────────────
// Enrichment runs out-of-band, never inside the save request. Hermes lives on
// the organizer's own machine (mcp/mcp.js shells out to the hermes CLI), so it
// is routinely unreachable — a laptop that's closed. An item therefore stays
// 'pending' and is retried on the next pass rather than being marked failed and
// forgotten. Attempts are capped so a permanently bad item stops burning calls.
const ENRICH_MAX_ATTEMPTS = 4;
const ENRICH_INTERVAL_MS  = 30000;
const ENRICH_BATCH        = 3;
let enrichTimer = null;
let enrichRunning = false;

// Items and day headlines are both worked by the same pass, so "in flight"
// has to count both or the button under-reports and looks stalled.
function enrichableCount() {
  const items = db.prepare(
    "SELECT COUNT(*) c FROM phase_plan_items WHERE enrichment_status = 'pending' AND enrich_attempts < ?"
  ).get(ENRICH_MAX_ATTEMPTS).c;
  const days = db.prepare(
    "SELECT COUNT(*) c FROM phase_plan_days WHERE enrichment_status = 'pending' AND enrich_attempts < ?"
  ).get(ENRICH_MAX_ATTEMPTS).c;
  return items + days;
}

async function enrichOne(item) {
  const r = await fetch(`${HERMES_URL}/enrich`, {
    method: 'POST',
    headers: { 'X-API-Key': HERMES_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      text: item.text_en || item.text_he,
      text_he: item.text_he,
      date: item.date || null,
      // Phase title gives the model the city/region, without which "the museum"
      // is unresolvable.
      context: tripStructure.phaseTitle(item.phase_id),
    }),
    // Must outlast trip-mcp's own 90s CLI budget, or this side gives up while
    // the model is still legitimately working and the item looks like a failure.
    timeout: 100000,
    // Belt and braces. node-fetch@2 honours `timeout`, but that is an
    // implementation detail of this one dependency — native fetch and
    // node-fetch@3 both ignore it silently. If it ever stopped working here a
    // single hung call would leave enrichRunning stuck true and stall the whole
    // enrichment subsystem, with nothing logged, until a restart.
    signal: AbortSignal.timeout(100000),
  });
  if (!r.ok) throw new Error(`hermes ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r.json();
}

// Only http(s) survives; anything else is dropped rather than stored, so the
// renderer never has to trust model output.
function cleanLink(u) {
  return typeof u === 'string' && /^https?:\/\//i.test(u.trim()) ? u.trim() : null;
}

// Model-written itinerary text reaches every trip member. Strip markup before
// persisting it, just as we do for generated day labels, and keep the model
// bounded to a single itinerary-line-sized value.
function cleanEnrichedText(value) {
  return typeof value === 'string' && value.trim() ? stripTags(value).slice(0, 2000) : null;
}

function cleanBool(v) {
  if (v === true || v === 1 || v === 'true') return 1;
  if (v === false || v === 0 || v === 'false') return 0;
  return null;                       // "didn't say" stays distinct from "no"
}

// Deterministic booking match — whether tickets are already paid for is a fact
// sitting in the bookings table, so it is looked up here rather than asked of
// the model (same reasoning as resolveCost() doing its own currency maths).
// Requires a distinctive token match, so "Tokyo" alone can't link a booking.
const MATCH_STOPWORDS = new Set([
  'the', 'and', 'tour', 'ticket', 'tickets', 'admission', 'visit', 'entry', 'pass',
  'day', 'trip', 'hotel', 'to', 'at', 'in', 'of', 'a', 'an',
]);

// Three characters, not four: real venue names lean on short words — SHIBUYA
// SKY, Tokyo Bay, Ueno Zoo — and a 4-char floor silently dropped them, leaving
// a single token that then failed the two-hit rule. Generic short words are
// excluded by the stopword list instead of by length.
function tokenize(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .split(' ')
    .filter(w => w.length >= 3 && !MATCH_STOPWORDS.has(w));
}

function findMatchingBooking(item) {
  const hay = new Set([...tokenize(item.text_en), ...tokenize(item.text_he)]);
  if (!hay.size) return null;
  const candidates = db.prepare(
    'SELECT id, name, phase, confirmation FROM bookings WHERE retired_at IS NULL AND phase = ?'
  ).all(item.phase_id);
  let best = null;
  for (const b of candidates) {
    const toks = tokenize(b.name);
    if (!toks.length) continue;
    const hits = toks.filter(t => hay.has(t)).length;
    // Two distinctive words minimum. A single shared word is not enough — a
    // booking called "Museum Admission Ticket" reduces to just "museum" and
    // would otherwise claim every museum on the trip. Failing to link is
    // recoverable (the organizer links it by hand); wrongly showing a green
    // "already booked" tag sends someone to a gate they haven't paid for.
    if (hits >= 2) {
      if (!best || hits > best.hits) best = { id: b.id, hits };
    }
  }
  return best ? best.id : null;
}

// A day with no headline gets one written from its own items — the same idea as
// item enrichment, but summarising rather than looking anything up.
async function enrichDay(day) {
  const items = db.prepare(
    'SELECT time, text_he, text_en FROM phase_plan_items WHERE phase_id = ? AND date = ? ' +
    'ORDER BY COALESCE(time_sort, 99999) ASC, id ASC LIMIT 20'
  ).all(day.phase_id, day.date);
  if (!items.length) return null;
  const r = await fetch(`${HERMES_URL}/enrich`, {
    method: 'POST',
    headers: { 'X-API-Key': HERMES_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      kind: 'day',
      date: day.date,
      context: tripStructure.phaseTitle(day.phase_id),
      items: items.map(i => ({ time: i.time, text: i.text_en || i.text_he })),
    }),
    timeout: 100000,
    // Belt and braces. node-fetch@2 honours `timeout`, but that is an
    // implementation detail of this one dependency — native fetch and
    // node-fetch@3 both ignore it silently. If it ever stopped working here a
    // single hung call would leave enrichRunning stuck true and stall the whole
    // enrichment subsystem, with nothing logged, until a restart.
    signal: AbortSignal.timeout(100000),
  });
  if (!r.ok) throw new Error(`hermes ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r.json();
}

async function runDayEnrichmentPass() {
  // Only days that actually lack a headline — the write COALESCEs, so running
  // the model for a day that already has one would be a wasted call.
  const days = db.prepare(
    "SELECT * FROM phase_plan_days WHERE enrichment_status = 'pending' AND enrich_attempts < ? " +
    '  AND label_he IS NULL AND label_en IS NULL ' +
    'ORDER BY date ASC LIMIT ?'
  ).all(ENRICH_MAX_ATTEMPTS, ENRICH_BATCH);

  for (const day of days) {
    db.prepare('UPDATE phase_plan_days SET enrich_attempts = enrich_attempts + 1 WHERE phase_id = ? AND date = ?')
      .run(day.phase_id, day.date);
    try {
      const out = await enrichDay(day);
      if (!out) {                       // no items yet — nothing to summarise
        db.prepare("UPDATE phase_plan_days SET enrichment_status = 'none', enrich_attempts = 0 WHERE phase_id = ? AND date = ?")
          .run(day.phase_id, day.date);
        continue;
      }
      // stripTags, not just trim: the renderer puts a day headline through
      // _biSpan(), which emits raw HTML by design so hand-authored config
      // markup keeps working. A model-written label must therefore arrive as
      // plain text — and its content is reachable by any family member, since
      // POST /api/bookings is only authRequired and its notes feed the import
      // that this headline summarises.
      const he = typeof out.label_he === 'string' ? stripTags(out.label_he).slice(0, 120) : null;
      const en = typeof out.label_en === 'string' ? stripTags(out.label_en).slice(0, 120) : null;
      db.prepare(
        "UPDATE phase_plan_days SET label_he = COALESCE(label_he, ?), label_en = COALESCE(label_en, ?), " +
        "enrichment_status = 'done', enriched_at = datetime('now') WHERE phase_id = ? AND date = ?"
      ).run(he, en, day.phase_id, day.date);
    } catch (e) {
      const a = db.prepare('SELECT enrich_attempts a FROM phase_plan_days WHERE phase_id = ? AND date = ?')
        .get(day.phase_id, day.date)?.a || 0;
      if (a >= ENRICH_MAX_ATTEMPTS) {
        db.prepare("UPDATE phase_plan_days SET enrichment_status = 'failed' WHERE phase_id = ? AND date = ?")
          .run(day.phase_id, day.date);
      }
      console.error(`[enrich] day ${day.phase_id}/${day.date} attempt ${a}: ${e.message}`);
    }
  }
}

async function runEnrichmentPass() {
  if (enrichRunning || !HERMES_URL) return;
  enrichRunning = true;
  try {
    const batch = db.prepare(
      "SELECT * FROM phase_plan_items WHERE enrichment_status = 'pending' AND enrich_attempts < ? " +
      'ORDER BY id ASC LIMIT ?'
    ).all(ENRICH_MAX_ATTEMPTS, ENRICH_BATCH);

    for (const item of batch) {
      db.prepare('UPDATE phase_plan_items SET enrich_attempts = enrich_attempts + 1 WHERE id = ?').run(item.id);
      try {
        const out = await enrichOne(item);
        const current = db.prepare('SELECT * FROM phase_plan_items WHERE id = ?').get(item.id);
        // The organizer may edit or delete an item while the provider is busy.
        // Leave the newer generation pending instead of applying stale output.
        if (!current || current.enrichment_generation !== item.enrichment_generation ||
            current.text_he !== item.text_he || current.text_en !== item.text_en ||
            current.date !== item.date || current.phase_id !== item.phase_id) continue;
        // The organizer enters one title. The enrichment service supplies the
        // companion language without overwriting Hebrew an organizer authored.
        // If the primary field was entered in English, replace that temporary
        // storage value with the Hebrew translation once it is available.
        const primaryLooksHebrew = /[\u0590-\u05FF]/.test(current.text_he || '');
        const translatedHe = !current.text_en && !primaryLooksHebrew ? cleanEnrichedText(out.text_he) : null;
        const translatedEn = !current.text_en ? cleanEnrichedText(out.text_en) : null;
        // Link a real booking if one plainly matches, but never overwrite a
        // link an organizer or agent already set by hand.
        const fields = {};
        if (translatedHe) fields.text_he = translatedHe;
        if (translatedEn) fields.text_en = translatedEn;
        for (const [key, value] of Object.entries({
          location_url: cleanLink(out.maps_url), waze_url: cleanLink(out.waze_url),
          website_url: cleanLink(out.website_url), ticket_url: cleanLink(out.ticket_url),
          needs_tickets: cleanBool(out.needs_tickets), advance_booking: cleanBool(out.advance_booking),
          booking_id: current.booking_id ? null : findMatchingBooking(current),
        })) {
          if (current[key] == null || current[key] === '') {
            if (value != null) fields[key] = value;
          }
        }
        let generated;
        try { generated = JSON.parse(current.enrichment_values || '{}'); } catch { generated = {}; }
        db.transaction(() => {
          const assignments = Object.keys(fields).map(key => `${key} = ?`);
          db.prepare(`UPDATE phase_plan_items SET ${assignments.length ? assignments.join(', ') + ', ' : ''}
            enrichment_values = ?, enrichment_status = 'done', enriched_at = datetime('now') WHERE id = ?`)
            .run(...Object.values(fields), JSON.stringify({ ...generated, ...fields }), item.id);
          journey.applyItemEnrichment(current, fields);
        })();
      } catch (e) {
        const current = db.prepare('SELECT enrichment_generation FROM phase_plan_items WHERE id = ?').get(item.id);
        if (!current || current.enrichment_generation !== item.enrichment_generation) continue;
        const attempts = db.prepare('SELECT enrich_attempts a FROM phase_plan_items WHERE id = ?').get(item.id)?.a || 0;
        if (attempts >= ENRICH_MAX_ATTEMPTS) {
          db.prepare("UPDATE phase_plan_items SET enrichment_status = 'failed' WHERE id = ?").run(item.id);
        }
        console.error(`[enrich] item ${item.id} attempt ${attempts}: ${e.message}`);
      }
    }
    // Days last: a headline is summarised from the day's items, so it reads
    // better once those items have been through enrichment themselves.
    await runDayEnrichmentPass();
    // Review last of all: it judges wording against the schedule as a whole, so
    // it should see headlines that this same pass may have just written.
    await runScheduleReviewPass();
  } finally {
    enrichRunning = false;
  }
}

// ── Post-reorder wording review ──────────────────────────────────────────────
// One call per phase, not per item: "is this sentence still true?" can only be
// answered against the whole day-by-day schedule, and a per-item call would ask
// the model to judge a line with no idea what day it now sits on.
const REVIEW_MAX_ATTEMPTS = 3;

function phaseScheduleForReview(phaseId) {
  const items = db.prepare(
    'SELECT id, date, time, text_he, text_en FROM phase_plan_items WHERE phase_id = ? ' +
    'ORDER BY date ASC, sort_order ASC, COALESCE(time_sort, 99999) ASC, id ASC'
  ).all(phaseId);
  const labelRows = db.prepare('SELECT date, label_he, label_en FROM phase_plan_days WHERE phase_id = ?').all(phaseId);
  const labels = Object.fromEntries(labelRows.map(d => [d.date, d]));
  const byDate = new Map();
  const dayEntry = (date) => {
    const key = date || 'unscheduled';
    if (!byDate.has(key)) {
      byDate.set(key, {
        date: date || null,
        weekday: date ? new Date(date + 'T12:00:00').toLocaleDateString('en-US', { weekday: 'long' }) : null,
        label_he: labels[date]?.label_he || null,
        label_en: labels[date]?.label_en || null,
        items: [],
      });
    }
    return byDate.get(key);
  };
  for (const it of items) {
    dayEntry(it.date).items.push({ id: it.id, time: it.time || null, text_he: it.text_he, text_en: it.text_en });
  }
  // A day may carry a headline with no items under it at all (set via
  // set_plan_day_label before anything was scheduled) — it still needs to be
  // reviewed, so it can't be reached only by walking items.
  for (const d of labelRows) dayEntry(d.date);
  return [...byDate.values()].sort((a, b) => {
    if (!a.date) return 1;
    if (!b.date) return -1;
    return a.date < b.date ? -1 : a.date > b.date ? 1 : 0;
  });
}

async function reviewPhase(phaseId, days) {
  const r = await fetch(`${HERMES_URL}/enrich`, {
    method: 'POST',
    headers: { 'X-API-Key': HERMES_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      kind: 'schedule_review',
      context: tripStructure.phaseTitle(phaseId),
      days,
    }),
    timeout: 120000,
    signal: AbortSignal.timeout(120000),
  });
  if (!r.ok) throw new Error(`hermes ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r.json();
}

// Writes one correction, keeping the superseded wording. Never overwrites an
// existing *_prev: after two reorders the ORIGINAL is what an organizer wants
// to see struck through, not the reviewer's own previous attempt.
//
// Scoped by phase_id, not id alone: item ids are one auto-increment sequence
// shared across every phase, so a correction the reviewer meant for phase A
// could otherwise silently land on an unrelated row that just happens to
// share that id in phase B.
function applyItemCorrection(phaseId, c, note) {
  const row = db.prepare('SELECT text_he, text_en, text_he_prev, text_en_prev FROM phase_plan_items WHERE id = ? AND phase_id = ?').get(c.id, phaseId);
  if (!row) return false;
  const changedHe = c.text_he !== undefined && c.text_he !== row.text_he;
  const changedEn = c.text_en !== undefined && c.text_en !== row.text_en;
  if (!changedHe && !changedEn) return false;
  db.prepare(
    'UPDATE phase_plan_items SET ' +
    'text_he = COALESCE(?, text_he), text_en = COALESCE(?, text_en), ' +
    'text_he_prev = COALESCE(text_he_prev, ?), text_en_prev = COALESCE(text_en_prev, ?), ' +
    "correction_note = ?, corrected_at = datetime('now'), status = 'needs_review' " +
    'WHERE id = ? AND phase_id = ?'
  ).run(
    changedHe ? c.text_he : null, changedEn ? c.text_en : null,
    changedHe ? row.text_he : null, changedEn ? row.text_en : null,
    note, c.id, phaseId
  );
  return true;
}

// The description part of a headline, with any leading date/weekday stamp
// removed — "Thu 13/8 — Tsukiji, Ginza" and "Wed 40/9 — Tsukiji, Ginza" are the
// same day being described, differently dated. Shares shared/day-stamp.js's
// stamp parsing rather than re-detecting it with a narrower one: that one only
// stripped an em dash, so a stamp separated by an en dash or hyphen (both of
// which STAMP_RE itself accepts) slipped through with the date still attached,
// and this safety check could then miss content that had actually moved.
function headlineGist(label) {
  return stampRest(label).toLowerCase().replace(/[\s.,:;·/–—-]+/g, ' ').trim();
}

// Seen on the first real run: asked to repair stale dates after a swap, the
// reviewer corrected the dates AND handed each day the OTHER day's description,
// quietly half-undoing the swap. A headline whose new text is another date's
// current headline is not a repair, it is content moving between days — which
// the reviewer is explicitly forbidden to do. Refuse it here too, because a
// prompt is guidance and this is an invariant.
function dayCorrectionMovesContent(phaseId, c) {
  const others = db.prepare(
    'SELECT date, label_he, label_en FROM phase_plan_days WHERE phase_id = ? AND date != ?'
  ).all(phaseId, c.date);
  const proposed = [c.label_he, c.label_en].filter(Boolean).map(headlineGist).filter(Boolean);
  if (!proposed.length) return false;
  return others.some(o =>
    [o.label_he, o.label_en].filter(Boolean).map(headlineGist)
      .some(gist => gist && proposed.includes(gist)));
}

function applyDayCorrection(phaseId, c, note) {
  const row = db.prepare('SELECT label_he, label_en FROM phase_plan_days WHERE phase_id = ? AND date = ?')
    .get(phaseId, c.date);
  if (!row) return false;
  if (dayCorrectionMovesContent(phaseId, c)) {
    console.error(`[review] ${phaseId} ${c.date}: refused a headline that belongs to another date`);
    return false;
  }
  const changedHe = c.label_he !== undefined && c.label_he !== row.label_he;
  const changedEn = c.label_en !== undefined && c.label_en !== row.label_en;
  if (!changedHe && !changedEn) return false;
  db.prepare(
    'UPDATE phase_plan_days SET ' +
    'label_he = COALESCE(?, label_he), label_en = COALESCE(?, label_en), ' +
    'label_he_prev = COALESCE(label_he_prev, ?), label_en_prev = COALESCE(label_en_prev, ?), ' +
    "correction_note = ?, corrected_at = datetime('now') " +
    'WHERE phase_id = ? AND date = ?'
  ).run(
    changedHe ? c.label_he : null, changedEn ? c.label_en : null,
    changedHe ? row.label_he : null, changedEn ? row.label_en : null,
    note, phaseId, c.date
  );
  return true;
}

async function runScheduleReviewPass() {
  if (!HERMES_URL) return;
  // A phase whose active plan is headline-only (days set via
  // set_plan_day_label but no items under them yet) has nothing in
  // phase_plan_items at all — discovering pending phases from that table
  // alone left such a phase queued forever, its attempts ceiling never
  // engaging either since that too was only ever computed over items.
  const phases = db.prepare(
    "SELECT DISTINCT phase_id FROM (" +
    "  SELECT phase_id, review_status, review_attempts FROM phase_plan_items " +
    '  UNION ALL ' +
    "  SELECT phase_id, review_status, review_attempts FROM phase_plan_days" +
    ") WHERE review_status = 'pending' AND review_attempts < ?"
  ).all(REVIEW_MAX_ATTEMPTS).map(r => r.phase_id);

  for (const phaseId of phases) {
    db.prepare(
      'UPDATE phase_plan_items SET review_attempts = review_attempts + 1 WHERE phase_id = ? AND review_status = ?'
    ).run(phaseId, 'pending');
    db.prepare(
      'UPDATE phase_plan_days SET review_attempts = review_attempts + 1 WHERE phase_id = ? AND review_status = ?'
    ).run(phaseId, 'pending');
    try {
      const days = phaseScheduleForReview(phaseId);
      const { corrections = [] } = await reviewPhase(phaseId, days);
      let applied = 0;
      db.transaction(() => {
        for (const c of corrections) {
          const note = c.note || 'wording referred to the previous day order';
          if (c.kind === 'item' ? applyItemCorrection(phaseId, c, note) : applyDayCorrection(phaseId, c, note)) applied++;
        }
        db.prepare("UPDATE phase_plan_items SET review_status = 'done' WHERE phase_id = ? AND review_status = 'pending'").run(phaseId);
        db.prepare("UPDATE phase_plan_days  SET review_status = 'done' WHERE phase_id = ? AND review_status = 'pending'").run(phaseId);
      })();
      if (applied) console.log(`[review] ${phaseId}: corrected ${applied} line(s) after a reorder`);
    } catch (e) {
      const attempts = db.prepare(
        'SELECT MAX(a) a FROM (' +
        '  SELECT review_attempts a FROM phase_plan_items WHERE phase_id = ?' +
        '  UNION ALL' +
        '  SELECT review_attempts a FROM phase_plan_days WHERE phase_id = ?' +
        ')'
      ).get(phaseId, phaseId)?.a || 0;
      if (attempts >= REVIEW_MAX_ATTEMPTS) {
        db.prepare("UPDATE phase_plan_items SET review_status = 'failed' WHERE phase_id = ? AND review_status = 'pending'").run(phaseId);
        db.prepare("UPDATE phase_plan_days  SET review_status = 'failed' WHERE phase_id = ? AND review_status = 'pending'").run(phaseId);
      }
      console.error(`[review] phase ${phaseId} attempt ${attempts}: ${e.message}`);
    }
  }
}

// Nudges the loop so a freshly-saved item doesn't wait a full interval, without
// running the model inside the request.
function kickEnrichmentSoon() {
  if (!HERMES_URL) return;
  setTimeout(() => { runEnrichmentPass().catch(() => {}); }, 500).unref?.();
}

if (HERMES_URL) {
  enrichTimer = setInterval(() => { runEnrichmentPass().catch(() => {}); }, ENRICH_INTERVAL_MS);
  enrichTimer.unref?.();
}

// Backfill: queue everything that has never been enriched. Deliberately
// organizer-triggered rather than an automatic sweep, so deploying this doesn't
// fire a batch of model calls at every item that already exists.
app.post('/api/phase-plan/enrich-pending', organizerOrAgentRequired, (req, res) => {
  // No enrichment worker (HERMES_URL unset — the usual case for a
  // control-plane-provisioned trip): don't move anything to 'pending', or every
  // line would render a permanent "Finding links…". The links this button would
  // fetch were already baked into the config at trip setup. Also sweep any
  // rows a pre-fix press left stuck.
  if (!HERMES_URL) {
    db.prepare("UPDATE phase_plan_items SET enrichment_status = 'none' WHERE enrichment_status = 'pending'").run();
    db.prepare("UPDATE phase_plan_days SET enrichment_status = 'none' WHERE enrichment_status = 'pending'").run();
    return res.json({ queued: 0, in_flight: 0, hermes_configured: false });
  }
  // Requeue what was never attempted ('none'/NULL), what gave up ('failed'),
  // and what is stuck — 'pending' with its attempts exhausted, which the worker
  // skips forever. A 'pending' item that still has attempts left is already
  // being worked on; resetting it would only restart its backoff.
  const info = db.prepare(
    "UPDATE phase_plan_items SET enrichment_status = 'pending', enrich_attempts = 0 " +
    "WHERE enrichment_status IS NULL OR enrichment_status IN ('none','failed') " +
    '   OR (enrichment_status = \'pending\' AND enrich_attempts >= ?)'
  ).run(ENRICH_MAX_ATTEMPTS);
  // Everything the worker will actually pick up, including what was just
  // requeued. Without this the button reported "0" whenever items were already
  // in flight, which looked identical to it being broken.
  // Days with no headline are part of the same backfill — a schedule missing
  // its day titles is exactly what an organizer clicks this to fix.
  const dayInfo = db.prepare(
    "UPDATE phase_plan_days SET enrichment_status = 'pending', enrich_attempts = 0 " +
    "WHERE (label_he IS NULL AND label_en IS NULL) " +
    "  AND (enrichment_status IS NULL OR enrichment_status IN ('none','failed') " +
    '       OR (enrichment_status = \'pending\' AND enrich_attempts >= ?))'
  ).run(ENRICH_MAX_ATTEMPTS);
  const inFlight = enrichableCount();
  kickEnrichmentSoon();
  res.json({
    queued: info.changes + dayInfo.changes,
    in_flight: inFlight,
    hermes_configured: !!HERMES_URL,
  });
});

// ── Seed the active plan from the original plan ──────────────────────────────
// The original plan (phases[].days[] in trip.config.json) is read-only and
// can't be enriched. This copies it into phase_plan_items once, so the schedule
// an organizer already has becomes the active plan — editable and enrichable.
// The original stays exactly where it is; it keeps rendering below, organizer-
// only, as the "original schedule", so nothing is replaced.
//
// This is also the right way to start editing a phase whose active plan is
// still empty: renderDays() switches a phase to the active plan on its FIRST
// item, so adding items one at a time would hide the rest of that phase's
// schedule from participants until the last one lands.

// Config day text may contain markup: the USA-2026-style inline <a> links are
// authored straight into trip.config.json and rendered raw by _biSpan. Plan
// items are escaped on render, so that markup would show up as literal tags.
// The href is worth keeping though, so pull the first map link out first.
function firstMapHref(html) {
  const m = String(html || '').match(/href="(https?:\/\/[^"]*(?:google\.[^"]*maps|maps\.google|waze\.com)[^"]*)"/i);
  return m ? m[1].replace(/&amp;/g, '&') : null;
}

// Every anchor in an authored config item, with the place name it wrapped.
// A single item routinely names half a dozen places, each linked — keeping only
// the first threw away navigation the organizer had already done by hand.
function allConfigLinks(html) {
  const out = [];
  const seen = new Set();
  const re = /<a\s[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(String(html || '')))) {
    const url = decodeEntities(m[1]);
    const label = stripTags(m[2]);
    if (!/^https?:\/\//i.test(url) || !label || seen.has(url)) continue;
    seen.add(url);
    out.push({ label, url });
  }
  return out;
}

function decodeEntities(s) {
  // &amp;amp; appears in real data — an earlier migration escaped an already
  // escaped ampersand — so this loops rather than substituting once.
  let prev = String(s ?? '');
  for (let i = 0; i < 3; i++) {
    const next = prev
      .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"').replace(/&#39;/g, "'");
    if (next === prev) break;
    prev = next;
  }
  return prev;
}

function stripTags(html) {
  return decodeEntities(String(html || '').replace(/<[^>]*>/g, ''))
    .replace(/\s+/g, ' ')
    .trim();
}

// The Hebrew half of a bilingual config text (same rule as living-journey.js):
// a string is Hebrew, an object gives its `he` — never the object itself, which
// `text.he ?? text` fell back to, printing "[object Object]".
function hebrewOf(value) {
  if (value && typeof value === 'object') return value.he ?? '';
  return value ?? '';
}

// What the file says for one day item, in the shape the plan row stores it. One function for
// the import (promoteConfigDays) and the reconcile (configItemProjections), so a value the
// reconcile compares is exactly a value the import would have written.
function projectDayItem(rawItem) {
  const item = publicPart('dayItem', rawItem) || {};
  const links = [...allConfigLinks(item.text?.he), ...allConfigLinks(item.text?.en)]
    .filter((l, i, arr) => arr.findIndex(x => x.url === l.url) === i);
  const httpUrl = (u) => (/^https?:\/\//i.test(u || '') ? u : null);
  const rawTime = typeof item.time === 'string' ? item.time.trim() : '';
  const time = isValidPlanTime(rawTime) ? rawTime : null;
  // A config schedule may carry a range ("06:30–07:00"), which the plan
  // item's time column can't represent. Keep it in the text rather than
  // dropping a detail the organizer wrote.
  const prefix = rawTime && !time ? `${rawTime} — ` : '';
  return {
    linksJson: links.length ? JSON.stringify(links) : null,
    // Provision-time enrichment attaches maps/waze/url straight onto a config day
    // item (matched from phases[].venues[]) — siblings of text/time, never inline <a>.
    mapsHref: firstMapHref(item.text?.he) || firstMapHref(item.text?.en) || httpUrl(item.maps),
    wazeHref: httpUrl(item.waze),
    ticketHref: httpUrl(item.url),
    time,
    he: prefix + stripTags(hebrewOf(item.text)),
    en: prefix + stripTags(item.text?.en ?? ''),
  };
}
function projectionValues(date, p) {
  return {
    date, time: p.time, time_sort: planTimeSort(p.time), text_he: p.he || p.en, text_en: p.en || null,
    location_url: p.mapsHref, waze_url: p.wazeHref, ticket_url: p.ticketHref, extra_links: p.linksJson,
  };
}
// Every config day item as the plan would hold it: [{ref, values}]. The FILE, deliberately (as
// promoteConfigDays): config_ref is keyed by the file's own positions.
function configItemProjections() {
  const out = [];
  for (const rawPhase of (TRIP_CONFIG.phases || [])) {
    const phaseId = publicPart('phase', { id: rawPhase?.id })?.id;
    if (phaseId == null) continue;
    (Array.isArray(rawPhase.days) ? rawPhase.days : []).forEach((rawDay, di) => {
      const day = publicPart('day', rawDay) || {};
      (Array.isArray(rawDay?.items) ? rawDay.items : []).forEach((rawItem, ii) => {
        const p = projectDayItem(rawItem);
        if (!p.he && !p.en) return;
        out.push({ ref: `${phaseId}|${day.date || `d${di}`}|${ii}`, values: projectionValues(day.date || null, p) });
      });
    });
  }
  return out;
}

function promoteConfigDays(createdBy, { queueEnrichment = true } = {}) {
  const created = [];
  const skipped = [];
  // No enrichment worker (HERMES_URL unset) → 'none', not a permanent
  // "Finding links…"; link enrichment for a provisioned trip ran at setup.
  const enrichSeed = HERMES_URL && queueEnrichment ? 'pending' : 'none';
  const insert = db.prepare(
    'INSERT OR IGNORE INTO phase_plan_items ' +
    '(phase_id,date,time,time_sort,text_he,text_en,location_url,waze_url,ticket_url,extra_links,booking_id,status,sort_order,created_by,enrichment_status,config_ref,config_hash) ' +
    "VALUES (?,?,?,?,?,?,?,?,?,?,?,'confirmed',?,?,?,?,?)"
  );
  // Re-running promote repairs a row whose links weren't available (or the
  // column didn't exist) the first time — filling only what is still NULL, so
  // an organizer edit is never stomped. Not gated on extra_links: a row
  // promoted from an inline-linked config item has non-null extra_links but
  // may still be missing a Waze / ticket sibling a later enrichment added.
  const backfillLinks = db.prepare(
    'UPDATE phase_plan_items SET ' +
    'extra_links = COALESCE(extra_links, ?), location_url = COALESCE(location_url, ?), ' +
    'waze_url = COALESCE(waze_url, ?), ticket_url = COALESCE(ticket_url, ?) ' +
    'WHERE config_ref = ?'
  );
  const upsertDay = db.prepare(
    'INSERT INTO phase_plan_days (phase_id,date,label_he,label_en,enrichment_status) VALUES (?,?,?,?,?) ' +
    'ON CONFLICT(phase_id,date) DO UPDATE SET ' +
    '  label_he = COALESCE(phase_plan_days.label_he, excluded.label_he), ' +
    '  label_en = COALESCE(phase_plan_days.label_en, excluded.label_en), ' +
    // The row may already exist as 'pending' because a dated item was added
    // before promoting. Once it has a headline there is nothing left to write,
    // so clear it rather than spend an enrichment call that COALESCE discards.
    '  enrichment_status = CASE WHEN COALESCE(phase_plan_days.label_he, excluded.label_he) IS NOT NULL ' +
    '                             OR COALESCE(phase_plan_days.label_en, excluded.label_en) IS NOT NULL ' +
    "                        THEN 'done' ELSE phase_plan_days.enrichment_status END"
  );

  // This import is the ACTIVE plan every member reads on a fresh trip (boot:
  // importPlanOnce → here → syncFromLegacy), so it reads the config the way
  // /api/config serves it (#172). It iterates the RAW lists, so a day's and an
  // item's position — which config_ref and sort_order are built from — never
  // shifts, and reads every VALUE from that element projected through the
  // allow-list, so a wrong-shaped value is dropped rather than bound. Until
  // 2026-09-25 it read the raw values: a one-element array passed httpOrNull's
  // regex and bound in SQLite as a plain value (stored, then served), and a
  // two-element one crashed boot with "Too many parameter values".
  //
  // The FILE, deliberately, not effectiveConfig(): this imports the original
  // day plan (phases[].days[]), which the stop layer never carries — an
  // override changes a stop's dates and hotel, never its days, and config_ref
  // is keyed by the file's own positions.
  for (const rawPhase of (TRIP_CONFIG.phases || [])) {
    const phaseId = publicPart('phase', { id: rawPhase?.id })?.id;
    if (phaseId == null) continue;
    (Array.isArray(rawPhase.days) ? rawPhase.days : []).forEach((rawDay, di) => {
      const day = publicPart('day', rawDay) || {};
      // Carry the day's headline across. A day that has none is queued so the
      // worker can write one from the day's own items.
      if (day.date) {
        const he = stripTags(hebrewOf(day.label));
        const en = stripTags(day.label?.en ?? '');
        upsertDay.run(phaseId, day.date, he || null, en || null,
                      (he || en) ? 'done' : enrichSeed);
      }
      (Array.isArray(rawDay?.items) ? rawDay.items : []).forEach((rawItem, ii) => {
        const ref = `${phaseId}|${day.date || `d${di}`}|${ii}`;
        const projected = projectDayItem(rawItem);
        const { linksJson, mapsHref, wazeHref, ticketHref } = projected;

        const existing = db.prepare(
          'SELECT location_url, waze_url, ticket_url, extra_links FROM phase_plan_items WHERE config_ref = ?'
        ).get(ref);
        if (existing) {
          // Only report a backfill when a NULL column actually had a value to take.
          const filled =
            (existing.extra_links  == null && linksJson  != null) ||
            (existing.location_url == null && mapsHref    != null) ||
            (existing.waze_url     == null && wazeHref    != null) ||
            (existing.ticket_url   == null && ticketHref  != null);
          if (filled) backfillLinks.run(linksJson, mapsHref, wazeHref, ticketHref, ref);
          skipped.push({ config_ref: ref, reason: filled ? 'already promoted (links backfilled)' : 'already promoted' });
          return;
        }
        const { time, he, en } = projected;
        if (!he && !en) { skipped.push({ config_ref: ref, reason: 'no text' }); return; }

        const info = insert.run(
          phaseId, day.date || null, time, planTimeSort(time),
          he || en, en || null,
          mapsHref, wazeHref, ticketHref,
          linksJson,
          findMatchingBooking({ phase_id: phaseId, text_he: he, text_en: en }),
          di * 1000 + ii, createdBy, enrichSeed, ref,
          // What the config gave this row, so a later boot can tell an edit from a correction (#382).
          seedReconcile.hashOf(seedReconcile.normalizePlan(projectionValues(day.date || null, projected)), seedReconcile.PLAN_FIELDS)
        );
        if (info.changes) created.push({ id: info.lastInsertRowid, phase_id: phaseId, config_ref: ref });
        else skipped.push({ config_ref: ref, reason: 'already promoted' });
      });
    });
  }
  if (queueEnrichment) kickEnrichmentSoon();
  journey.syncFromLegacy('legacy-promote-config-days');
  return { created, skipped };
}

app.post('/api/phase-plan/promote-config-days', organizerOrAgentRequired, (req, res) => {
  const { created, skipped } = promoteConfigDays(req.user.username);
  res.json({ created: created.length, skipped: skipped.length, items: created });
});

// ── Export the enriched plan back into trip.config.json ──────────────────────
// Plan tools reaches this behind a confirmation; the exported plan becomes the restore point.
// Writes through persistConfigChange(), which snapshots into
// trip_config_versions, so an export is revertible.
//
// Enrichment links are folded into the day item text as inline <a>, because
// phases[].days[] has no field for them and _biSpan renders text raw. That
// matches how such links are authored by hand today.
function planItemToConfigItem(item) {
  const links = [
    [item.location_url, '🗺️'],
    [item.waze_url,     '🔵'],
    [item.website_url,  '🌐'],
    [item.ticket_url,   '🎟️'],
  ].filter(([u]) => typeof u === 'string' && /^https?:\/\//i.test(u));

  const suffix = links
    .map(([u, icon]) => ` <a href="${escapeConfigAttr(u)}" target="_blank" rel="noopener">${icon}</a>`)
    .join('');

  const flag = item.booking_id ? '' : (item.needs_tickets ? ' 🎟️' : '');
  const out = { text: {} };
  if (item.time) out.time = item.time;
  out.text.he = `${escapeConfigText(item.text_he || '')}${flag}${suffix}`;
  out.text.en = `${escapeConfigText(item.text_en || item.text_he || '')}${flag}${suffix}`;
  return out;
}

// The stored text is plain (plan items are escaped on render). Going back into
// the config it becomes raw HTML again, so the text itself must be escaped or a
// stray '<' would break the day block for everyone.
function escapeConfigText(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function escapeConfigAttr(s) {
  return escapeConfigText(s).replace(/"/g, '&quot;');
}

app.post('/api/phase-plan/export-to-config', organizerOrAgentRequired, (req, res) => {
  if (!TRIP_CONFIG_RAW) return res.status(503).json({ error: 'trip config not loaded' });
  const phases = [];
  // The EFFECTIVE phases are what gets written: the stops as the site shows
  // them now (dates, hotels and stops set after the interview, open days
  // recomputed), not the file as it was booted. A copy — the effective config
  // is shared, and nothing is written unless something is exported.
  const exportedPhases = JSON.parse(JSON.stringify(effectiveConfig().phases || []));

  for (const phase of exportedPhases) {
    const items = db.prepare(
      'SELECT * FROM phase_plan_items WHERE phase_id = ? AND date IS NOT NULL ' +
      'ORDER BY date ASC, sort_order ASC, COALESCE(time_sort, 99999) ASC, id ASC'
    ).all(phase.id);
    if (!items.length) continue;

    const byDate = new Map();
    for (const it of items) {
      if (!byDate.has(it.date)) byDate.set(it.date, []);
      byDate.get(it.date).push(it);
    }

    const days = [...byDate.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([date, rows]) => {
      const meta = db.prepare('SELECT label_he, label_en FROM phase_plan_days WHERE phase_id = ? AND date = ?')
        .get(phase.id, date);
      // Fall back to whatever the config already called this day, so an export
      // can't blank out a headline the plan layer never had.
      const prev = (phase.days || []).find(d => d.date === date);
      return {
        date,
        label: {
          he: meta?.label_he || prev?.label?.he || date,
          en: meta?.label_en || prev?.label?.en || meta?.label_he || date,
        },
        items: rows.map(planItemToConfigItem),
      };
    });

    phase.days = days;
    phases.push({ phase_id: phase.id, days: days.length, items: items.length });
  }

  if (!phases.length) return res.status(400).json({ error: 'no dated plan items to export' });
  TRIP_CONFIG.phases = exportedPhases;
  persistConfigChange();
  const restorePoint = journey.setRestorePoint(req.user.username);
  const version = db.prepare('SELECT version FROM trip_config_versions ORDER BY version DESC LIMIT 1').get()?.version;
  res.json({ exported: phases, config_version: version ?? null, restore_point: restorePoint });
});

// One-off migration for a trip whose plan was typed into booking notes before
// this feature existed. Every skip carries a reason so a caller can tell
// "already done" apart from "this booking can't be imported".
app.post('/api/phase-plan/import-from-bookings', organizerOrAgentRequired, (req, res) => {
  const bookings = db.prepare(
    "SELECT * FROM bookings WHERE retired_at IS NULL AND notes IS NOT NULL AND length(notes) > 80"
  ).all();
  const created = [];
  const skipped = [];
  for (const bk of bookings) {
    // A booking may carry a phase that isn't in trip.config.json (see the fix
    // for the Bookings tab dropping off-config phases). Importing one produced
    // a row that GET/PATCH/DELETE all reject as 'unknown phase' — unreachable
    // forever. Skip it and say so.
    if (!knownPhase(bk.phase)) {
      skipped.push({ booking_id: bk.id, reason: 'phase not in trip config' });
      continue;
    }
    // Idempotency is recorded here, not inferred from whether a plan item still
    // points at the booking. The intended workflow is import → review → delete
    // the junk, and inferring it resurrected every deleted item on the next run.
    const already = db.prepare('SELECT 1 FROM phase_plan_import_log WHERE booking_id = ?').get(bk.id);
    if (already) { skipped.push({ booking_id: bk.id, reason: 'already imported' }); continue; }

    const text = [bk.name, bk.notes].filter(Boolean).join('\n\n');
    // Carry the booking's own date across — dropping it filed every imported
    // item under "unscheduled" and made the organizer retype a date the DB had.
    const date = ISO_DATE_RE.test(String(bk.date_from || '')) ? bk.date_from : null;
    const result = db.prepare(
      'INSERT INTO phase_plan_items (phase_id,date,text_he,text_en,location_url,booking_id,status,created_by) VALUES (?,?,?,?,?,?,?,?)'
    ).run(bk.phase, date, text, text, bk.location_url || null, bk.id, 'needs_review', 'migration');
    db.prepare('INSERT INTO phase_plan_import_log (booking_id) VALUES (?)').run(bk.id);
    const item = db.prepare('SELECT * FROM phase_plan_items WHERE id = ?').get(result.lastInsertRowid);
    created.push(joinBooking(item, { includeDrafts: true }));
  }
  journey.syncFromLegacy('legacy-import-from-bookings');
  res.json({ created, skipped });
});

// ── TRIVIA GAME ───────────────────────────────────────────────────────────────
const TRIVIA_QUESTIONS = (() => {
  // Each trip owns its own trivia_questions.json — no framework-level fallback,
  // so a new trip never inherits another trip's (or nobody's) questions.
  const tripFile = path.join(TRIP_DIR, 'trivia_questions.json');
  try {
    const qs = JSON.parse(fs.readFileSync(tripFile, 'utf8'));
    if (qs.length) console.log(`Loaded ${qs.length} trivia questions from trip/`);
    else console.log('Trip has empty trivia_questions.json — trivia disabled');
    return qs;
  } catch (e) {
    console.error('No trivia_questions.json for this trip — trivia disabled:', e.message);
    return [];
  }
})();
const TRIVIA_ADMIN = TRIP_CONFIG.meta?.admin || TRIP_CONFIG.participants?.[0]?.username;

function shuffleArray(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// All 17 family participants — each gets exactly 2 questions per game
const PARTICIPANTS = TRIP_CONFIG.trivia?.participants || [];
const TOTAL_QUIZ_QUESTIONS = TRIP_CONFIG.trivia?.total_questions || 40;

function generateQuizSet() {
  const selected = new Map();     // id → question
  const personCount = {};         // username → # of questions already covering them
  PARTICIPANTS.forEach(p => { personCount[p] = 0; });

  // Per-person question pools
  const personPools = {};
  PARTICIPANTS.forEach(p => {
    personPools[p] = TRIVIA_QUESTIONS.filter(q =>
      Array.isArray(q.persons) ? q.persons.includes(p) : q.persons === p
    );
  });

  // Pick 2 per person (random participant order so no one is systematically deprioritised)
  for (const person of shuffleArray(PARTICIPANTS)) {
    const needed = 2 - (personCount[person] || 0);
    if (needed <= 0) continue;
    const pool = shuffleArray(personPools[person].filter(q => !selected.has(q.id)));
    pool.slice(0, needed).forEach(q => {
      selected.set(q.id, q);
      const covered = Array.isArray(q.persons) ? q.persons : [q.persons];
      covered.forEach(p2 => {
        if (p2 in personCount) personCount[p2] = (personCount[p2] || 0) + 1;
      });
    });
  }

  // Fill remaining slots up to 40 with general/trip questions
  const remaining = TOTAL_QUIZ_QUESTIONS - selected.size;
  if (remaining > 0) {
    const fillPool = shuffleArray(
      TRIVIA_QUESTIONS.filter(q => !selected.has(q.id) && (q.persons === 'general' || q.persons === 'trip'))
    );
    fillPool.slice(0, remaining).forEach(q => selected.set(q.id, q));
  }

  // Safety: if still under 40, top up from any remaining questions
  if (selected.size < TOTAL_QUIZ_QUESTIONS) {
    const extra = shuffleArray(TRIVIA_QUESTIONS.filter(q => !selected.has(q.id)));
    extra.slice(0, TOTAL_QUIZ_QUESTIONS - selected.size).forEach(q => selected.set(q.id, q));
  }

  return shuffleArray([...selected.values()]);
}

const triviaState = {
  status: 'idle',          // idle | lobby | question | reveal | leaderboard | gameover
  gameId: null,
  questions: [...TRIVIA_QUESTIONS],
  questionIndex: -1,
  questionStartTime: null,
  pausedRemainingMs: null,
  revealTimer: null,
  players: {},             // username → { name, name_en, family, color, score, delta }
  answers: {}              // username → { answerIndex, answeredAt } for current question
};
let sseClients = [];       // { username, res }
let screenClients = [];    // { res } — unauthenticated TV/projector displays

function sseBroadcast(eventName, data) {
  const msg = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
  sseClients = sseClients.filter(c => {
    try { c.res.write(msg); return true; }
    catch (_) { return false; }
  });
  screenClients = screenClients.filter(c => {
    try { c.res.write(msg); return true; }
    catch (_) { return false; }
  });
}

function triviaPublicState() {
  const q = triviaState.questions[triviaState.questionIndex];
  let question = null;
  if (q) {
    const elapsed = triviaState.questionStartTime
      ? (triviaState.pausedRemainingMs !== null
          ? (q.duration * 1000) - triviaState.pausedRemainingMs
          : Date.now() - triviaState.questionStartTime)
      : 0;
    question = {
      id: q.id,
      he: q.he,
      en: q.en,
      category: q.category,
      duration: q.duration,
      number: triviaState.questionIndex + 1,
      total: triviaState.questions.length,
      answers: q.answers.map((a, i) => ({
        he: a.he,
        en: a.en,
        index: i,
        correct: triviaState.status === 'reveal' || triviaState.status === 'leaderboard' ? a.correct : undefined
      })),
      elapsedMs: elapsed,
      persons: q.persons
    };
  }
  const nextQ = triviaState.questions[triviaState.questionIndex + 1];
  return {
    status: triviaState.status,
    gameId: triviaState.gameId,
    questionIndex: triviaState.questionIndex,
    pausedRemainingMs: triviaState.pausedRemainingMs,
    question,
    nextPersons: nextQ ? nextQ.persons : null,
    // Built without `family`: this state also goes to the anonymous TV stream.
    players: Object.fromEntries(Object.entries(triviaState.players).map(([u, p]) => {
      const { family: _family, ...shown } = p;
      return [u, shown];
    })),
    myAnswer: null // client fills this in
  };
}

function triviaStartQuestion() {
  triviaState.answers = {};
  triviaState.questionStartTime = Date.now();
  triviaState.pausedRemainingMs = null;
  const q = triviaState.questions[triviaState.questionIndex];
  sseBroadcast('state', triviaPublicState());

  triviaState.revealTimer = setTimeout(() => triviaReveal(), q.duration * 1000);
}

function triviaReveal() {
  if (triviaState.revealTimer) { clearTimeout(triviaState.revealTimer); triviaState.revealTimer = null; }
  triviaState.status = 'reveal';
  const q = triviaState.questions[triviaState.questionIndex];
  const correctIndex = q.answers.findIndex(a => a.correct);
  const durationMs = q.duration * 1000;

  // Score players
  Object.entries(triviaState.answers).forEach(([username, ans]) => {
    if (!triviaState.players[username]) return;
    const player = triviaState.players[username];
    const prev = player.score;
    if (ans.answerIndex === correctIndex) {
      const elapsed = ans.answeredAt - triviaState.questionStartTime;
      const points = Math.max(100, Math.round(1000 * (1 - elapsed / durationMs)));
      player.score += points;
    }
    player.delta = player.score - prev;
  });
  // Zero delta for players who did not answer this question
  Object.entries(triviaState.players).forEach(([username, p]) => {
    if (!triviaState.answers[username]) p.delta = 0;
  });

  sseBroadcast('state', triviaPublicState());
}

function triviaLeaderboard() {
  triviaState.status = 'leaderboard';
  sseBroadcast('state', triviaPublicState());
}

function triviaPersistScores() {
  if (!triviaState.gameId) return;
  const sorted = Object.entries(triviaState.players)
    .sort(([, a], [, b]) => b.score - a.score);
  const stmt = db.prepare('INSERT INTO trivia_scores (game_id, username, name, family, rank, score) VALUES (?,?,?,?,?,?)');
  sorted.forEach(([username, p], idx) => {
    try { stmt.run(triviaState.gameId, username, p.name, p.family || '', idx + 1, p.score); }
    catch (e) { console.error('trivia score persist error:', e.message); }
  });
}

// GET /api/trivia/state — public state snapshot
app.get('/api/trivia/state', authRequired, (req, res) => {
  const state = triviaPublicState();
  state.myAnswer = triviaState.answers[req.user.username]?.answerIndex ?? null;
  res.json(state);
});

// GET /api/trivia/events — SSE stream, auto-registers player on connect
app.get('/api/trivia/events', authRequired, (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const dbUser = db.prepare('SELECT * FROM users WHERE username = ?').get(req.user.username) || {};
  const u = {
    username: req.user.username,
    name: dbUser.name || req.user.username,
    name_en: dbUser.name_en || dbUser.name || req.user.username,
    family: dbUser.family || '',
    color: dbUser.color || '#888'
  };

  // Register player only during lobby — after launch, new connections are spectators
  if (triviaState.status === 'lobby') {
    if (!triviaState.players[u.username]) {
      triviaState.players[u.username] = {
        name: u.name, name_en: u.name_en,
        family: u.family, color: u.color,
        score: 0, delta: 0
      };
      sseBroadcast('state', triviaPublicState());
    }
  }

  const client = { username: u.username, res };
  sseClients.push(client);

  // Send current state immediately
  const state = triviaPublicState();
  state.myAnswer = triviaState.answers[u.username]?.answerIndex ?? null;
  res.write(`event: state\ndata: ${JSON.stringify(state)}\n\n`);

  // Heartbeat every 25s to keep connection alive through nginx
  const heartbeat = setInterval(() => {
    try { res.write(': ping\n\n'); } catch (_) { clearInterval(heartbeat); }
  }, 25000);

  req.on('close', () => {
    clearInterval(heartbeat);
    sseClients = sseClients.filter(c => c !== client);
  });
});

// GET /api/trivia/public-events — unauthenticated SSE for TV/projector screen display
app.get('/api/trivia/public-events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  // Send current state immediately
  res.write(`event: state\ndata: ${JSON.stringify(triviaPublicState())}\n\n`);

  const client = { res };
  screenClients.push(client);

  const heartbeat = setInterval(() => {
    try { res.write(': ping\n\n'); } catch (_) { clearInterval(heartbeat); }
  }, 25000);

  req.on('close', () => {
    clearInterval(heartbeat);
    screenClients = screenClients.filter(c => c !== client);
  });
});

// POST /api/trivia/answer
app.post('/api/trivia/answer', authRequired, (req, res) => {
  if (triviaState.status !== 'question') return res.status(400).json({ error: 'not_in_question' });
  if (triviaState.pausedRemainingMs !== null) return res.status(400).json({ error: 'paused' });
  const { answerIndex } = req.body;
  if (answerIndex === undefined || answerIndex < 0 || answerIndex > 3)
    return res.status(400).json({ error: 'invalid_answer' });
  const username = req.user.username;
  if (triviaState.answers[username]) return res.status(400).json({ error: 'already_answered' });

  triviaState.answers[username] = { answerIndex, answeredAt: Date.now() };

  // Auto-reveal when all lobby-registered players have answered. The admin is
  // optional: counted only when they have an active browser (SSE) connection,
  // since they may be managing the game via MCP with no browser open.
  const sseUsernames = new Set(sseClients.map(c => c.username));
  const activePlayers = Object.keys(triviaState.players)
    .filter(u => u !== TRIVIA_ADMIN || sseUsernames.has(TRIVIA_ADMIN));
  const totalPlayers = activePlayers.length;
  const allAnswered = totalPlayers > 0 && activePlayers.every(u => triviaState.answers[u]);
  if (allAnswered) triviaReveal();
  else sseBroadcast('answer_count', { count: Object.keys(triviaState.answers).length, total: totalPlayers });

  res.json({ ok: true });
});

// POST /api/trivia/control — admin only
app.post('/api/trivia/control', authRequired, (req, res) => {
  if (req.user.username !== TRIVIA_ADMIN && !req.user.isAgent) return res.status(403).json({ error: 'admin_only' });
  const { action } = req.body;

  if (action === 'start') {
    if (triviaState.revealTimer) clearTimeout(triviaState.revealTimer);
    triviaState.status = 'lobby';
    triviaState.gameId = `game_${Date.now()}`;
    triviaState.questions = generateQuizSet();
    triviaState.questionIndex = -1;
    triviaState.players = {};
    triviaState.answers = {};
    triviaState.pausedRemainingMs = null;
    triviaState.revealTimer = null;
    // Auto-register the admin so they participate even when managing via MCP (no SSE connection)
    const adminDbUser = db.prepare('SELECT * FROM users WHERE username = ?').get(TRIVIA_ADMIN);
    if (adminDbUser) {
      triviaState.players[TRIVIA_ADMIN] = {
        name: adminDbUser.name || TRIVIA_ADMIN,
        name_en: adminDbUser.name_en || adminDbUser.name || TRIVIA_ADMIN,
        family: adminDbUser.family || '',
        color: adminDbUser.color || '#3B82F6',
        score: 0,
        delta: 0,
      };
    }
    sseBroadcast('state', triviaPublicState());
    return res.json({ ok: true });
  }

  if (action === 'launch') {
    if (triviaState.status !== 'lobby') return res.status(400).json({ error: 'must_be_lobby' });
    triviaState.status = 'question';
    triviaState.questionIndex = 0;
    triviaStartQuestion();
    return res.json({ ok: true });
  }

  if (action === 'pause') {
    if (triviaState.status !== 'question') return res.status(400).json({ error: 'not_in_question' });
    if (triviaState.revealTimer) {
      clearTimeout(triviaState.revealTimer);
      triviaState.revealTimer = null;
    }
    const q = triviaState.questions[triviaState.questionIndex];
    const elapsed = Date.now() - triviaState.questionStartTime;
    triviaState.pausedRemainingMs = Math.max(0, q.duration * 1000 - elapsed);
    sseBroadcast('state', triviaPublicState());
    return res.json({ ok: true });
  }

  if (action === 'resume') {
    if (triviaState.status !== 'question' || triviaState.pausedRemainingMs === null)
      return res.status(400).json({ error: 'not_paused' });
    triviaState.questionStartTime = Date.now() - (triviaState.questions[triviaState.questionIndex].duration * 1000 - triviaState.pausedRemainingMs);
    triviaState.revealTimer = setTimeout(() => triviaReveal(), triviaState.pausedRemainingMs);
    triviaState.pausedRemainingMs = null;
    sseBroadcast('state', triviaPublicState());
    return res.json({ ok: true });
  }

  if (action === 'reveal') {
    if (triviaState.status !== 'question') return res.status(400).json({ error: 'not_in_question' });
    triviaReveal();
    return res.json({ ok: true });
  }

  if (action === 'leaderboard') {
    if (triviaState.status !== 'reveal') return res.status(400).json({ error: 'not_in_reveal' });
    triviaLeaderboard();
    return res.json({ ok: true });
  }

  if (action === 'next') {
    if (triviaState.status !== 'leaderboard') return res.status(400).json({ error: 'not_in_leaderboard' });
    const nextIdx = triviaState.questionIndex + 1;
    if (nextIdx >= triviaState.questions.length) {
      triviaState.status = 'gameover';
      triviaPersistScores();
      sseBroadcast('state', triviaPublicState());
    } else {
      triviaState.status = 'question';
      triviaState.questionIndex = nextIdx;
      triviaStartQuestion();
    }
    return res.json({ ok: true });
  }

  if (action === 'restart') {
    if (triviaState.revealTimer) clearTimeout(triviaState.revealTimer);
    triviaState.status = 'lobby';
    triviaState.gameId = `game_${Date.now()}`;
    triviaState.questionIndex = -1;
    triviaState.answers = {};
    triviaState.pausedRemainingMs = null;
    triviaState.revealTimer = null;
    Object.values(triviaState.players).forEach(p => { p.score = 0; p.delta = 0; });
    sseBroadcast('state', triviaPublicState());
    return res.json({ ok: true });
  }

  if (action === 'stop') {
    if (triviaState.revealTimer) clearTimeout(triviaState.revealTimer);
    triviaState.status = 'gameover';
    triviaPersistScores();
    sseBroadcast('state', triviaPublicState());
    return res.json({ ok: true });
  }

  res.status(400).json({ error: 'unknown_action' });
});

// GET /api/trivia/scores — historical scores
app.get('/api/trivia/scores', authRequired, (req, res) => {
  const rows = db.prepare('SELECT * FROM trivia_scores ORDER BY played_at DESC, rank ASC').all();
  res.json(rows);
});

const TRIVIA_FILE = path.join(TRIP_DIR, 'trivia_questions.json');
// Every trip has a different roster — derive valid question subjects from the
// actual config instead of hardcoding one trip's participant usernames.
const VALID_PERSONS = [...(TRIP_CONFIG.participants || []).map(p => p.username), 'general', 'trip'];

// GET /api/trivia/questions — list questions (admin/agent only)
app.get('/api/trivia/questions', authRequired, (req, res) => {
  if (req.user.username !== TRIVIA_ADMIN && !req.user.isAgent) return res.status(403).json({ error: 'admin_only' });
  const { persons, category } = req.query;
  let qs = TRIVIA_QUESTIONS;
  if (persons) qs = qs.filter(q => Array.isArray(q.persons) ? q.persons.includes(persons) : q.persons === persons);
  if (category) qs = qs.filter(q => q.category === category);
  res.json(qs);
});

// POST /api/trivia/questions — add a question; hot-reloads without server restart
app.post('/api/trivia/questions', authRequired, (req, res) => {
  if (req.user.username !== TRIVIA_ADMIN && !req.user.isAgent) return res.status(403).json({ error: 'admin_only' });
  const { he, en, persons, answers, duration, category } = req.body || {};

  if (!he || !en) return res.status(400).json({ error: 'he and en question text required' });
  if (!Array.isArray(answers) || answers.length < 2 || answers.length > 4)
    return res.status(400).json({ error: 'answers must be an array of 2–4 items' });
  if (answers.filter(a => a.correct).length !== 1)
    return res.status(400).json({ error: 'exactly one answer must have correct: true' });
  for (const a of answers) {
    if (!a.he || !a.en) return res.status(400).json({ error: 'each answer needs he and en text' });
  }

  const personsRaw = persons || 'general';
  const personsArr = Array.isArray(personsRaw) ? personsRaw : [personsRaw];
  const badPerson = personsArr.find(p => !VALID_PERSONS.includes(p));
  if (badPerson) return res.status(400).json({ error: `unknown person: "${badPerson}". Valid: ${VALID_PERSONS.join(', ')}` });

  const newId = TRIVIA_QUESTIONS.length > 0 ? Math.max(...TRIVIA_QUESTIONS.map(q => q.id)) + 1 : 1;
  const question = {
    id: newId,
    he: he.trim(),
    en: en.trim(),
    persons: personsArr.length === 1 ? personsArr[0] : personsArr,
    answers: answers.map(a => ({ he: a.he.trim(), en: a.en.trim(), correct: Boolean(a.correct) })),
    duration: (typeof duration === 'number' && duration > 0) ? duration : 20,
    category: (category || 'family').trim(),
  };

  TRIVIA_QUESTIONS.push(question);
  try {
    fs.writeFileSync(TRIVIA_FILE, JSON.stringify(TRIVIA_QUESTIONS, null, 2));
  } catch (e) {
    TRIVIA_QUESTIONS.pop(); // roll back in-memory add on file write failure
    return res.status(500).json({ error: 'failed to persist: ' + e.message });
  }

  res.json({ ok: true, id: newId, total: TRIVIA_QUESTIONS.length });
});

// Defense in depth for any document placed elsewhere under site/. Nginx
// proxies these extensions here, and this route authenticates before checking
// whether the path exists so unauthenticated callers cannot probe filenames.
app.get(/^\/(?!api\/|confirmations\/).+\.(?:md|txt|rtf|pdf|doc|docx|xls|xlsx|ppt|pptx|odt|ods|odp|pkpass)$/i, authRequired, (req, res) => {
  let decodedPath;
  try { decodedPath = decodeURIComponent(req.path); }
  catch { return res.status(400).json({ error: 'invalid path' }); }
  const siteRoot = path.resolve(SITE_DIR);
  const filePath = path.resolve(siteRoot, decodedPath.replace(/^\/+/, ''));
  if (!filePath.startsWith(siteRoot + path.sep)) return res.status(400).json({ error: 'invalid path' });
  return protectedDocumentResponse(res, filePath, 'attachment', { root: siteRoot, nested: true });
});

// Catches what body-parser throws on a still-too-large or malformed body
// (and anything else unhandled) before Express's default HTML error page
// can reach the client — every client-side fetch() here calls r.json() on
// the response no matter what, so an HTML error page shows up in the
// browser as a raw "Unexpected token '<'" JSON.parse crash instead of a
// readable message.
app.use((err, _req, res, _next) => {
  if (res.headersSent) return;
  const status = err.status || err.statusCode || 500;
  console.error('[unhandled]', err.message);
  // err.message is only ever safe to hand back for the one specific,
  // already-vetted case this was written for. Everything else lands here
  // from framework/driver code never audited for what it puts in .message
  // (a DB error, a stack-trace fragment, a file path) — a fixed, generic
  // message is the only safe default for those.
  const message = err.type === 'entity.too.large' ? 'file too large' : 'internal server error';
  res.status(status).json({ error: message });
});

const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || undefined;
// After every helper promoteConfigDays needs is initialised, and before any request is served.
// No enrichment queued: a deploy must not fire model calls at every existing item (see enrich-pending).
journey.importPlanOnce(() => promoteConfigDays('config', { queueEnrichment: false }));

// #382: bring the plan items imported from the config up to date with the config. Only when the
// config's day items are not what this site last saw — a re-provision rewrote them. The site's
// own writes (persistConfigChange, e.g. an export that folds link icons into the text) record
// what they wrote, so they are never mistaken for one.
function reconcilePlanFromConfig() {
  try {
    const items = configItemProjections();
    const digest = seedReconcile.planDigest(items);
    BOOT_PLAN_DIGEST = digest;
    if (db.prepare("SELECT value FROM seed_reconcile_state WHERE key = 'plan_config_digest'").get()?.value === digest) {
      SEED_REPORT.plan_items = { skipped: 'the config day items are what the site last saw' };
      console.log('Plan items: config day items unchanged since the site last saw them.');
      return;
    }
    const apply = SEED_RECONCILE_MODE === 'on';
    const report = journey.reconcileConfigItems(items, { mode: apply ? 'apply' : 'report' });
    SEED_REPORT.plan_items = report;
    if (apply) {
      db.prepare("INSERT INTO seed_reconcile_state (key, value) VALUES ('plan_config_digest', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(digest);
    }
    logSeedReport('Plan items', report);
  } catch (e) { console.error('Plan items reconcile failed:', e.message); }
}
reconcilePlanFromConfig();

if (SEED_RECONCILE_MODE === 'dry-run') {
  // A rehearsal on a copy of the data dir: say what the reconcile would do, listen on nothing, exit.
  dataReady.catch(() => {}).finally(() => {
    console.log(`SEED_RECONCILE_REPORT ${JSON.stringify(SEED_REPORT)}`);
    process.exit(0);
  });
} else {
  // People who were on the site before the last-seen column existed read "Hasn't logged in yet" until their next request: give them the
  // time of the last thing they did here (server/last-seen-backfill.js). Only where NULL, so it is idempotent; never fails the boot.
  // Before listening, so no request races it. A rehearsal on a copy (dry-run, above) writes nothing.
  try { require('./last-seen-backfill').backfillLastSeen(db); } catch (error) { console.warn(`last_seen_backfill: skipped (${error?.code || error?.name || 'error'})`); }
  app.listen(PORT, HOST, () => console.log(`Trip server running on ${HOST || '*'}:${PORT}`));
}
