const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { publicPart, publicConfig, makeFeatureOn } = require('../shared/config-visibility');
const { projectAgent } = require('../shared/agent-schema');
const seedReconcile = require('./seed-reconcile');
const documentGuard = require('./document-guard');
const planConflicts = require('./plan-conflicts');
const { createFlightWatch, serviceActive, flightIdentifier: watchFlightIdentifier } = require('./flight-watch');
const { recentChanges, diffPlanVersions, revisionCreatedAt, withRecentChange } = require('./recent-changes');
// Every plan date a route below is SENT must be a day on the calendar, not
// only the shape (second boundary re-check of PR #373); reads keep ISO_DATE_RE.
const { isCalendarDay, CALENDAR_DAY_DETAIL } = require('./calendar-day');

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
// "<phase>|<YYYY-MM-DD>|<index>" — the identity a config-imported item keeps
// across revisions, and the key the compatibility tables adopt it by.
const CONFIG_REF_RE = /^[^|]+\|\d{4}-\d{2}-\d{2}\|\d+$/;
const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const ROUGH_TIMES = { morning: 9 * 60, noon: 12 * 60, afternoon: 15 * 60, evening: 19 * 60 };
const VALID_ITEM_TYPES = new Set(['travel', 'activity', 'meal', 'lodging', 'free_time', 'booking', 'task', 'note']);
const VALID_CONFIRMATION = new Set(['verified', 'missing', 'needs_review']);
const FLIGHTAWARE_API_BASE = (process.env.FLIGHTAWARE_API_BASE_URL || 'https://aeroapi.flightaware.com/aeroapi').replace(/\/$/, '');
const WEATHER_CACHE_MS = 30 * 60 * 1000;
const FLIGHT_CACHE_MS = 10 * 60 * 1000;

function nowIso() {
  return new Date().toISOString();
}

function digest(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex');
}

function revisionId(prefix = 'rev') {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(6).toString('hex')}`;
}

function readJson(value, fallback = null) {
  if (!value) return fallback;
  try { return JSON.parse(value); } catch { return fallback; }
}

function writeJson(value) {
  return value == null ? null : JSON.stringify(value);
}

// The stored form of an item's keep_both_with (#550): JSON text, or null when there is nothing.
// Accepts the text or the parsed list, so every path (legacy rows, revision rows, a write) compares
// and stores the same thing.
function keepBothText(value) {
  const list = typeof value === 'string' ? readJson(value, null) : value;
  return Array.isArray(list) && list.length ? JSON.stringify(list) : null;
}

// What no reader of a plan item is ever served: the organizer's accepted conflicts (#550), and — unless
// the caller says it is an organizer or the agent key — who added it (`created_by`, a username; video
// Release 1B, decision 12). Fail safe: a caller that passes nothing is a member and is not told who.
function publicItem(item, { author = false } = {}) {
  if (!item) return item;
  const dropConflicts = Object.hasOwn(item, 'keep_both_with');
  const dropAuthor = !author && Object.hasOwn(item, 'created_by');
  if (!dropConflicts && !dropAuthor) return item;
  // A copy with the same key order the caller always saw, minus what it may not.
  const out = { ...item };
  if (dropConflicts) delete out.keep_both_with;
  if (dropAuthor) delete out.created_by;
  return out;
}

function stripTags(html) {
  return String(html || '')
    .replace(/<[^>]*>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function allConfigLinks(html) {
  const out = [];
  const seen = new Set();
  const re = /<a\s[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let match;
  while ((match = re.exec(String(html || '')))) {
    const url = match[1].replace(/&amp;/g, '&');
    const label = stripTags(match[2]);
    if (!/^https?:\/\//i.test(url) || !label || seen.has(url)) continue;
    seen.add(url);
    out.push({ label, url });
  }
  return out;
}

function firstMapHref(html) {
  const m = String(html || '').match(/href="(https?:\/\/[^"]*(?:google\.[^"]*maps|maps\.google|waze\.com)[^"]*)"/i);
  return m ? m[1].replace(/&amp;/g, '&') : null;
}

function planTimeSort(value) {
  if (value === undefined || value === null || value === '') return null;
  const t = String(value).trim();
  if (HHMM_RE.test(t)) {
    const [h, m] = t.split(':').map(Number);
    return h * 60 + m;
  }
  return ROUGH_TIMES[t] ?? null;
}

function normalizeTime(value) {
  if (value === undefined || value === null || value === '') return null;
  const t = String(value).trim();
  if (HHMM_RE.test(t) || Object.prototype.hasOwnProperty.call(ROUGH_TIMES, t)) return t;
  return null;
}

function normalizeType(value) {
  return VALID_ITEM_TYPES.has(value) ? value : 'activity';
}

function normalizeConfirmation(value) {
  return VALID_CONFIRMATION.has(value) ? value : 'needs_review';
}

function normalizeUiVariant(value) {
  return value === 'modern' ? 'modern' : 'classic';
}

function configVersion(db, raw) {
  const latest = db.prepare('SELECT version, hash FROM trip_config_versions ORDER BY version DESC LIMIT 1').get();
  return {
    version: latest?.version ?? null,
    digest: latest?.hash || digest(raw || ''),
  };
}

// An additive column for the photos-and-moments feature. SQLite has no "ADD COLUMN IF NOT EXISTS", so the statement runs every boot and
// the only failure that means "already done" is the duplicate column. Anything else (a missing table, a read-only file, a typo in the
// statement) is a real fault and stops the boot with its message, not a column the site silently goes without.
function addColumn(db, sql) {
  try { db.exec(sql); } catch (err) {
    if (!/duplicate column name/i.test(String(err && err.message))) throw err;
  }
}

function schema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS trip_ui_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      design_variant TEXT NOT NULL DEFAULT 'classic' CHECK(design_variant IN ('classic','modern')),
      hero_media_file TEXT,
      hero_media_original_name TEXT,
      hero_media_mime TEXT,
      hero_focal_x REAL NOT NULL DEFAULT 0.5,
      hero_focal_y REAL NOT NULL DEFAULT 0.45,
      presentation_prefs TEXT,
      updated_by TEXT,
      updated_at TEXT DEFAULT (datetime('now'))
    );

    -- A dedicated single-row table, matching trip_ui_settings's own shape
    -- ("one site-wide setting, DB-backed, PATCH to change it, no redeploy
    -- needed"), rather than folding into trip_ui_settings itself — that table
    -- is UI-specific by name and by the code that reads it elsewhere (see
    -- uiSettings()). This gives future non-UI, trip-wide settings a home too.
    CREATE TABLE IF NOT EXISTS trip_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      timezone TEXT,
      updated_by TEXT,
      updated_at TEXT
    );

    CREATE TABLE IF NOT EXISTS itinerary_plan_versions (
      revision_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK(kind IN ('original','active')),
      source_config_version INTEGER,
      source_config_digest TEXT NOT NULL,
      parent_revision_id TEXT,
      author TEXT NOT NULL,
      note TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY(parent_revision_id) REFERENCES itinerary_plan_versions(revision_id)
    );

    CREATE TABLE IF NOT EXISTS itinerary_plan_days (
      revision_id TEXT NOT NULL REFERENCES itinerary_plan_versions(revision_id),
      phase_id TEXT NOT NULL,
      date TEXT NOT NULL,
      label_he TEXT,
      label_en TEXT,
      lodging_context TEXT,
      pickup_context TEXT,
      sort_order REAL DEFAULT 0,
      PRIMARY KEY(revision_id, phase_id, date)
    );

    CREATE TABLE IF NOT EXISTS itinerary_plan_items (
      revision_id TEXT NOT NULL REFERENCES itinerary_plan_versions(revision_id),
      item_uid TEXT NOT NULL,
      phase_id TEXT NOT NULL,
      date TEXT,
      time TEXT,
      time_sort INTEGER,
      item_type TEXT NOT NULL DEFAULT 'activity',
      text_he TEXT NOT NULL,
      text_en TEXT,
      location_url TEXT,
      waze_url TEXT,
      website_url TEXT,
      ticket_url TEXT,
      booking_id INTEGER,
      confirmation_state TEXT NOT NULL DEFAULT 'needs_review',
      duration_minutes INTEGER,
      sort_order REAL DEFAULT 0,
      source_ref TEXT,
      created_by TEXT NOT NULL DEFAULT 'system',
      extra_links TEXT,
      PRIMARY KEY(revision_id, item_uid)
    );

    CREATE TABLE IF NOT EXISTS trip_itinerary_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      original_version_id TEXT NOT NULL REFERENCES itinerary_plan_versions(revision_id),
      active_version_id TEXT NOT NULL REFERENCES itinerary_plan_versions(revision_id),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS trip_moments (
      id TEXT PRIMARY KEY,
      date TEXT,
      phase_id TEXT,
      item_uid TEXT,
      author TEXT NOT NULL,
      caption TEXT NOT NULL,
      body TEXT,
      photo_id TEXT,
      visibility TEXT NOT NULL DEFAULT 'draft' CHECK(visibility IN ('draft','published')),
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS trip_quality_issues (
      id TEXT PRIMARY KEY,
      fingerprint TEXT NOT NULL UNIQUE,
      source TEXT NOT NULL CHECK(source IN ('engine','user','hermes')),
      severity TEXT NOT NULL CHECK(severity IN ('info','warning','critical')),
      status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','resolved','ignored')),
      phase_id TEXT,
      date TEXT,
      item_uid TEXT,
      title TEXT NOT NULL,
      detail TEXT,
      created_by TEXT,
      resolved_by TEXT,
      resolved_at TEXT,
      resolution_note TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS trip_daily_messages (
      date TEXT PRIMARY KEY,
      he TEXT NOT NULL,
      en TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS provider_observations (
      provider TEXT NOT NULL,
      cache_key TEXT NOT NULL,
      normalized TEXT NOT NULL,
      fetched_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      PRIMARY KEY(provider, cache_key)
    );

    CREATE TRIGGER IF NOT EXISTS itinerary_versions_no_update
      BEFORE UPDATE ON itinerary_plan_versions
      BEGIN SELECT RAISE(ABORT, 'itinerary plan versions are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS itinerary_versions_no_delete
      BEFORE DELETE ON itinerary_plan_versions
      BEGIN SELECT RAISE(ABORT, 'itinerary plan versions are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS itinerary_days_no_update
      BEFORE UPDATE ON itinerary_plan_days
      BEGIN SELECT RAISE(ABORT, 'itinerary plan days are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS itinerary_days_no_delete
      BEFORE DELETE ON itinerary_plan_days
      BEGIN SELECT RAISE(ABORT, 'itinerary plan days are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS itinerary_items_no_update
      BEFORE UPDATE ON itinerary_plan_items
      BEGIN SELECT RAISE(ABORT, 'itinerary plan items are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS itinerary_items_no_delete
      BEFORE DELETE ON itinerary_plan_items
      BEGIN SELECT RAISE(ABORT, 'itinerary plan items are immutable'); END;
  `);
  // Set once importPlanOnce() has made phase_plan_* the plan; never cleared.
  try { db.exec('ALTER TABLE trip_itinerary_state ADD COLUMN legacy_owns_config INTEGER NOT NULL DEFAULT 0'); } catch {}
  // #550: the organizer's "keep both" for same-time plan items, on the item like its other fields
  // (JSON [{uid,date,time,other_time}], see server/plan-conflicts.js). Additive, nullable.
  try { db.exec('ALTER TABLE itinerary_plan_items ADD COLUMN keep_both_with TEXT'); } catch {}
  // Video Release 1C: "tell the group when the plan changes" is on until an organizer turns it off. A trip
  // setting like the timezone, so it lives here and not in the trip file. Additive, defaulted, idempotent.
  try { db.exec('ALTER TABLE trip_settings ADD COLUMN group_change_line INTEGER NOT NULL DEFAULT 1 CHECK (group_change_line IN (0,1))'); } catch {}
  // The organizer's navigation app for every Go chip: Google Maps (the default) or Waze. A trip setting like the
  // two above. Additive, defaulted, idempotent.
  try { db.exec("ALTER TABLE trip_settings ADD COLUMN nav_app TEXT NOT NULL DEFAULT 'google' CHECK (nav_app IN ('google','waze'))"); } catch {}
  // The trip's own logo (docs/specs/sprint-9/x-trip-logo.md). The file sits in the media directory, named
  // logo-<sha256[0..16]>.png; the provisioner rewrites trip.config.json on every rebuild, which is why the choice
  // lives here and not in the file. Additive, nullable, idempotent.
  for (const column of ['logo_media_file', 'logo_hash', 'logo_updated_by', 'logo_updated_at']) {
    try { db.exec(`ALTER TABLE trip_ui_settings ADD COLUMN ${column} TEXT`); } catch {}
  }
  // Trip photos and moments from the chats (docs/specs/sprint-9/x-trip-photos-and-moments.md, Part A). Two trip settings, like the
  // ones above: whether photos posted in the trip's group are saved to the album (on by default), and what happens to a moment the
  // companion drafts. Moments gain several photos (photo_ids, a JSON array; photo_id stays as the first, for old readers) and a
  // source. Additive, defaulted, idempotent.
  addColumn(db, 'ALTER TABLE trip_settings ADD COLUMN group_photo_autosave INTEGER NOT NULL DEFAULT 1 CHECK (group_photo_autosave IN (0,1))');
  addColumn(db, "ALTER TABLE trip_settings ADD COLUMN moment_capture_mode TEXT NOT NULL DEFAULT 'ask_in_chat' CHECK (moment_capture_mode IN ('ask_in_chat','organizer_draft','publish'))");
  // Flight status watch (docs/specs/sprint-9/x-flight-status-watch.md): the organizer's two switches, on by default, read as off when unreadable.
  addColumn(db, 'ALTER TABLE trip_settings ADD COLUMN flight_status_check INTEGER NOT NULL DEFAULT 1 CHECK (flight_status_check IN (0,1))');
  addColumn(db, 'ALTER TABLE trip_settings ADD COLUMN flight_group_report INTEGER NOT NULL DEFAULT 1 CHECK (flight_group_report IN (0,1))');
  // Gate, terminal and baggage changes always update the site; they reach the group only when the organizer also turns this on (off by default).
  addColumn(db, 'ALTER TABLE trip_settings ADD COLUMN flight_gate_report INTEGER NOT NULL DEFAULT 0 CHECK (flight_gate_report IN (0,1))');
  createFlightWatch({ db, fetchImpl: null, featureOn: () => false }).schema();
  addColumn(db, 'ALTER TABLE trip_moments ADD COLUMN source TEXT');
  addColumn(db, 'ALTER TABLE trip_moments ADD COLUMN photo_ids TEXT');
  // Part B (the relay): whether the group has been told, once, that photos posted in it are saved (the relay owns the wording, the
  // site owns whether it was said, so a relay restart does not say it twice). Cleared whenever an organizer turns automatic saving
  // off, so turning it back on says it again. Additive, defaulted, idempotent.
  addColumn(db, 'ALTER TABLE trip_settings ADD COLUMN photo_autosave_notified INTEGER NOT NULL DEFAULT 0');
  db.prepare('INSERT OR IGNORE INTO trip_ui_settings (id, design_variant) VALUES (1, ?)').run(normalizeUiVariant(process.env.TRIP_DESIGN_VARIANT));
  db.prepare('INSERT OR IGNORE INTO trip_settings (id, timezone) VALUES (1, NULL)').run();
}

// What a day row says about where the family sleeps. These rows reach every
// member through GET /api/itinerary/active (an organizer titling a new day,
// restore-original, or a trip whose active plan is still the imported one), so
// the phase is read through the same allow-list as GET /api/config (#172): the
// raw phase used to be copied here — `pickup` whole, and the lodging name as
// whatever object the config held.
//
// CHOOSE on the raw config, SERVE the projection. Which lodging applies to a
// night is decided exactly as it was before the allow-list — on the raw
// `accommodation` and the raw hotel date ranges — and only the chosen one is
// then projected. Choosing among PROJECTED hotels changed the answer: a hotel
// whose dates are wrong-shaped loses them to the allow-list and then matches
// every night (the second boundary review measured it picking that hotel over
// the right one).
//
// Inside a legacy multi-hotel stop the night rule is the one nightStop() uses
// across stops: on a changeover date (one hotel's check-out is the next one's
// check-in) the night is the hotel checked INTO. Only when no hotel runs past
// the date does one that ends on it count. Before 2026-10-11 the first
// inclusive match won, which put the changeover night in the hotel just left.
function dayContextForPhase(rawPhase, date) {
  const rawAccommodation = rawPhase?.accommodation;
  const rawHotels = rawPhase?.hotels;
  let chosen = null;
  if (rawAccommodation) chosen = { accommodation: rawAccommodation };
  else if (Array.isArray(rawHotels)) {
    const bounds = (h) => ({ from: h?.date_from || h?.check_in || h?.from, to: h?.date_to || h?.check_out || h?.to });
    let index = rawHotels.findIndex((h) => {
      const { from, to } = bounds(h);
      return (!from || from <= date) && (!to || date < to || from === to);
    });
    if (index < 0) {
      index = rawHotels.findIndex((h) => {
        const { from, to } = bounds(h);
        return (!from || from <= date) && (!to || date <= to);
      });
    }
    if (index >= 0) chosen = { hotels: [rawHotels[index]] };
  }
  const projected = chosen ? publicPart('phase', chosen) : undefined;
  const accommodation = projected?.accommodation || projected?.hotels?.[0] || null;
  return {
    lodging_context: accommodation ? JSON.stringify({
      name: accommodation.name || accommodation.hotel || accommodation.title || null,
      address: accommodation.address || null,
      location_url: accommodation.location_url || accommodation.url || null,
      // Only when the hotel has one (the stop layer's hotel resolves it, see
      // server/hotel-place.js) — a stored context stays the three fields it was.
      ...(accommodation.waze ? { waze_url: accommodation.waze } : {}),
    }) : null,
    // phases[].pickup is not on the allow-list: no producer writes it, nothing
    // renders it, and it has no shape to allow. The column stays for rows
    // already stored; nothing new is written to it.
    pickup_context: null,
  };
}

// A stop's dated range, or null — the same test as trip-web/src/stops.ts
// stopDatesOf: both ends ISO dates, start <= end.
function stopRange(phase) {
  const start = phase?.dates?.start || phase?.start;
  const end = phase?.dates?.end || phase?.end;
  return typeof start === 'string' && typeof end === 'string' && ISO_DATE_RE.test(start) && ISO_DATE_RE.test(end) && start <= end
    ? { start, end } : null;
}

// The stop whose night `date` is, in a list of RAW phases — the rule
// trip-web/src/stops.ts tonightLodging applies, so the server and the Modern
// client name the same stop. A night belongs to the stop that starts on or
// before it and ends after it: on a transfer day (A ends where B starts, as
// configs and splits write it) the night is B's. Only when no stop runs past
// the date does a stop that ends on it count (a config that writes the last
// night as the end date). The day's own stop wins a tie; otherwise the first
// in config order. Null when no dated stop covers the date.
function nightStop(phases, date, ownPhaseId) {
  if (typeof date !== 'string' || !ISO_DATE_RE.test(date)) return null;
  const dated = (Array.isArray(phases) ? phases : [])
    .map((phase) => ({ phase, range: stopRange(phase) }))
    .filter((p) => p.range);
  const prefer = (list) => list.find((p) => p.phase?.id === ownPhaseId) || list[0];
  const night = prefer(dated.filter((p) => p.range.start <= date && (date < p.range.end || p.range.start === p.range.end)))
    || prefer(dated.filter((p) => p.range.start <= date && date <= p.range.end));
  return night ? night.phase : null;
}

// A day row with its lodging computed NOW, from the effective config, rather
// than the copy stored when the row was written. That copy is null after any
// Classic/MCP plan write (rowsFromLegacyPlan re-derives the rows without it,
// and importPlanOnce does that at every boot) and stale after a stop edit — a
// hotel set, a split. The stop covering the night decides, even when it has no
// hotel: a stop with none never inherits another stop's stored hotel. The
// stored copy is kept only when no dated stop covers the date (a trip whose
// stops have no dates yet). The value comes from dayContextForPhase on the raw
// stop — choose on raw, serve the projection — and publicDayContext projects
// it again on the way out, so nothing reaches the payload but the three public
// fields it carried before.
function withServedLodging(day, phases) {
  const stop = nightStop(phases, day.date, day.phase_id);
  if (!stop) return day;
  return { ...day, lodging_context: readJson(dayContextForPhase(stop, day.date).lodging_context, null) };
}

// The member-facing view of a stored day's context. Rows written before the
// import read the allow-list are still in the database (and restore-original
// copies them forward), so the served shape is enforced here too.
function publicDayContext(day) {
  const lodging = day.lodging_context && typeof day.lodging_context === 'object' ? day.lodging_context : null;
  const accommodation = lodging ? publicPart('phase', { accommodation: {
    name: lodging.name, address: lodging.address, location_url: lodging.location_url, waze: lodging.waze_url,
  } })?.accommodation : null;
  return {
    ...day,
    lodging_context: accommodation && Object.keys(accommodation).length ? {
      name: accommodation.name ?? null,
      address: accommodation.address ?? null,
      location_url: accommodation.location_url ?? null,
      // A Waze link rides along only when the hotel has one.
      ...(accommodation.waze ? { waze_url: accommodation.waze } : {}),
    } : null,
    pickup_context: null,
  };
}

// The Hebrew half of a bilingual config text: a plain string is Hebrew (the
// site's default language), an object gives its `he`. `text.he ?? text` used to
// fall back to the whole OBJECT when `he` was missing — and the allow-list now
// removes a wrong-shaped `he` — which printed "[object Object]" where the
// English should have been used.
function hebrewOf(value) {
  if (value && typeof value === 'object') return value.he ?? '';
  return value ?? '';
}

// A link worth rendering as an href, or nothing.
function httpOrNull(u) {
  return typeof u === 'string' && /^https?:\/\//i.test(u.trim()) ? u.trim() : null;
}

function rowsFromConfig(config) {
  const days = [];
  const items = [];
  // Iterate the RAW lists, so a day's and an item's index — which item_uid and
  // source_ref are derived from — never shift; read every VALUE from the same
  // element projected through the /api/config allow-list (#172), so nothing
  // reaches an itinerary row that /api/config would not serve.
  for (const phase of config.phases || []) {
    // The phase id is bound into every row and served; a wrong-shaped one is
    // skipped rather than bound (a one-element array binds as a plain value).
    const phaseId = publicPart('phase', { id: phase?.id })?.id;
    if (phaseId == null) continue;
    for (const [dayIndex, rawDay] of (Array.isArray(phase?.days) ? phase.days : []).entries()) {
      const day = publicPart('day', rawDay) || {};
      const date = day.date || null;
      if (!date || !ISO_DATE_RE.test(date)) continue;
      const labelHe = stripTags(hebrewOf(day.label));
      const labelEn = stripTags(day.label?.en ?? '');
      const context = dayContextForPhase(phase, date);
      days.push({
        phase_id: phaseId,
        date,
        label_he: labelHe || null,
        label_en: labelEn || null,
        lodging_context: context.lodging_context,
        pickup_context: context.pickup_context,
        sort_order: dayIndex,
      });
      for (const [itemIndex, rawItem] of (Array.isArray(rawDay?.items) ? rawDay.items : []).entries()) {
        const item = publicPart('dayItem', rawItem) || {};
        const rawTime = typeof item.time === 'string' ? item.time.trim() : '';
        const time = normalizeTime(rawTime);
        const heText = stripTags(hebrewOf(item.text));
        const enText = stripTags(item.text?.en ?? '');
        const prefix = rawTime && !time ? `${rawTime} - ` : '';
        const text = prefix + (heText || enText);
        if (!text) continue;
        const links = [...allConfigLinks(item.text?.he), ...allConfigLinks(item.text?.en)]
          .filter((link, i, arr) => arr.findIndex((other) => other.url === link.url) === i);
        const ref = `${phaseId}|${date}|${itemIndex}`;
        items.push({
          item_uid: `cfg_${digest(ref).slice(0, 16)}`,
          phase_id: phaseId,
          date,
          time,
          time_sort: planTimeSort(time),
          item_type: normalizeType(item.type),
          text_he: text,
          text_en: enText || null,
          // The links enrichment attaches BESIDE the text first — `maps`,
          // `waze`, `url`/`tickets`, matched from the phase's venues at
          // provisioning — then any written inline. This read only the inline
          // form, so every interview-built trip (whose links are always
          // siblings) reached the site with no location on any day: on
          // 2026-09-13 Skytree, teamLab, Sagano and the Sumo Hall all carried
          // maps and Waze links in the config and none in the itinerary.
          location_url: httpOrNull(item.maps) || firstMapHref(item.text?.he) || firstMapHref(item.text?.en) || null,
          waze_url: httpOrNull(item.waze),
          website_url: null,
          ticket_url: httpOrNull(item.tickets) || httpOrNull(item.url),
          booking_id: null,
          confirmation_state: normalizeConfirmation(item.confirmation_state || 'verified'),
          duration_minutes: Number.isFinite(Number(item.duration_minutes)) ? Number(item.duration_minutes) : null,
          sort_order: dayIndex * 1000 + itemIndex,
          source_ref: ref,
          created_by: 'config',
          extra_links: links.length ? JSON.stringify(links) : null,
        });
      }
    }
  }
  return { days, items };
}

function rowsFromLegacyPlan(db) {
  const days = db.prepare(
    'SELECT phase_id, date, label_he, label_en FROM phase_plan_days ORDER BY date ASC'
  ).all().map((row, index) => ({
    phase_id: row.phase_id,
    date: row.date,
    label_he: row.label_he || null,
    label_en: row.label_en || null,
    lodging_context: null,
    pickup_context: null,
    sort_order: index,
  }));
  const items = db.prepare(
    // Time is the primary schedule order. sort_order is only the stable
    // tie-breaker for entries with the same clock position or no time.
    'SELECT * FROM phase_plan_items ORDER BY date ASC, COALESCE(time_sort, 99999) ASC, sort_order ASC, id ASC'
  ).all().map((row, index) => ({
    item_uid: row.itinerary_item_uid || (row.config_ref ? `cfg_${digest(row.config_ref).slice(0, 16)}` : `legacy_${row.id}`),
    phase_id: row.phase_id,
    date: row.date || null,
    time: row.time || null,
    time_sort: row.time_sort ?? planTimeSort(row.time),
    item_type: row.booking_id ? 'booking' : 'activity',
    text_he: row.text_he || row.text_en || '',
    text_en: row.text_en || null,
    location_url: row.location_url || null,
    waze_url: row.waze_url || null,
    website_url: row.website_url || null,
    ticket_url: row.ticket_url || null,
    booking_id: row.booking_id || null,
    confirmation_state: row.status === 'confirmed' ? 'verified' : 'needs_review',
    duration_minutes: null,
    sort_order: Number.isFinite(Number(row.sort_order)) ? Number(row.sort_order) : index,
    source_ref: row.itinerary_item_uid ? `modern:${row.itinerary_item_uid}` : row.config_ref || `legacy:${row.id}`,
    created_by: row.created_by || 'legacy',
    extra_links: row.extra_links || null,
    keep_both_with: keepBothText(row.keep_both_with),
  })).filter((row) => row.text_he);
  const hasDay = new Set(days.map((day) => `${day.phase_id}|${day.date}`));
  for (const item of items) {
    if (!item.date || hasDay.has(`${item.phase_id}|${item.date}`)) continue;
    days.push({
      phase_id: item.phase_id,
      date: item.date,
      label_he: null,
      label_en: null,
      lodging_context: null,
      pickup_context: null,
      sort_order: days.length,
    });
    hasDay.add(`${item.phase_id}|${item.date}`);
  }
  return { days, items };
}

function insertVersionRows(db, versionId, rows) {
  const insertDay = db.prepare(
    'INSERT INTO itinerary_plan_days (revision_id, phase_id, date, label_he, label_en, lodging_context, pickup_context, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  );
  const insertItem = db.prepare(
    'INSERT INTO itinerary_plan_items (revision_id,item_uid,phase_id,date,time,time_sort,item_type,text_he,text_en,location_url,waze_url,website_url,ticket_url,booking_id,confirmation_state,duration_minutes,sort_order,source_ref,created_by,extra_links,keep_both_with) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
  );
  for (const day of rows.days) {
    insertDay.run(versionId, day.phase_id, day.date, day.label_he, day.label_en, day.lodging_context, day.pickup_context, day.sort_order || 0);
  }
  for (const item of rows.items) {
    insertItem.run(
      versionId, item.item_uid, item.phase_id, item.date, item.time, item.time_sort, normalizeType(item.item_type),
      item.text_he, item.text_en, item.location_url, item.waze_url, item.website_url, item.ticket_url,
      item.booking_id, normalizeConfirmation(item.confirmation_state), item.duration_minutes, item.sort_order || 0,
      item.source_ref, item.created_by || 'system', item.extra_links || null, keepBothText(item.keep_both_with)
    );
  }
}

function createVersion(db, { kind, parent, author, note, configVersionInfo, rows }) {
  const id = revisionId(kind);
  db.prepare(
    'INSERT INTO itinerary_plan_versions (revision_id, kind, source_config_version, source_config_digest, parent_revision_id, author, note) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(id, kind, configVersionInfo.version, configVersionInfo.digest, parent || null, author || 'system', note || null);
  insertVersionRows(db, id, rows);
  return id;
}

function seedState(db, config, raw) {
  const current = db.prepare('SELECT * FROM trip_itinerary_state WHERE id = 1').get();
  if (current) return current;
  const cfg = configVersion(db, raw);
  let state;
  db.transaction(() => {
    const originalId = createVersion(db, {
      kind: 'original',
      author: 'config',
      note: 'Imported immutable plan from trip.config.json',
      configVersionInfo: cfg,
      rows: rowsFromConfig(config),
    });
    const legacyRows = rowsFromLegacyPlan(db);
    const activeRows = legacyRows.items.length || legacyRows.days.length ? legacyRows : rowsFromConfig(config);
    const activeId = createVersion(db, {
      kind: 'active',
      parent: originalId,
      author: legacyRows.items.length || legacyRows.days.length ? 'legacy-plan' : 'config',
      note: legacyRows.items.length || legacyRows.days.length ? 'Imported active plan from phase_plan_* compatibility tables' : 'Active plan cloned from original',
      configVersionInfo: cfg,
      rows: activeRows,
    });
    db.prepare('INSERT INTO trip_itinerary_state (id, original_version_id, active_version_id) VALUES (1, ?, ?)').run(originalId, activeId);
    state = { id: 1, original_version_id: originalId, active_version_id: activeId };
  })();
  return state;
}

function getState(db) {
  return db.prepare('SELECT * FROM trip_itinerary_state WHERE id = 1').get();
}

function getVersionRows(db, revisionIdValue) {
  const version = db.prepare('SELECT * FROM itinerary_plan_versions WHERE revision_id = ?').get(revisionIdValue);
  if (!version) return null;
  const days = db.prepare(
    'SELECT * FROM itinerary_plan_days WHERE revision_id = ? ORDER BY date ASC, sort_order ASC'
  ).all(revisionIdValue).map((day) => ({
    ...day,
    lodging_context: readJson(day.lodging_context, null),
    pickup_context: readJson(day.pickup_context, null),
  }));
  const items = db.prepare(
    // Exact and rough times share time_sort, so they must sort ahead of the
    // manual insertion order. Untimed entries intentionally fall to the end.
    'SELECT * FROM itinerary_plan_items WHERE revision_id = ? ORDER BY date ASC, COALESCE(time_sort, 99999) ASC, sort_order ASC, item_uid ASC'
  ).all(revisionIdValue).map((item) => ({
    ...item,
    extra_links: readJson(item.extra_links, []),
    keep_both_with: readJson(item.keep_both_with, []),
  }));
  return { version, days, items };
}

function activeRows(db) {
  const state = getState(db);
  return state ? getVersionRows(db, state.active_version_id) : null;
}

function markProvenance(db, payload) {
  const state = getState(db);
  if (!state) return payload;
  const original = getVersionRows(db, state.original_version_id);
  const byRef = new Map((original?.items || []).map((item) => [item.source_ref || item.item_uid, item]));
  const byUid = new Map((original?.items || []).map((item) => [item.item_uid, item]));
  return {
    ...payload,
    items: payload.items.map((item) => {
      const originalItem = byRef.get(item.source_ref || item.item_uid) || byUid.get(item.item_uid);
      if (!originalItem) return { ...item, provenance: { status: 'added' } };
      const changed = ['date', 'time', 'text_he', 'text_en', 'location_url', 'item_type'].some((field) => (originalItem[field] || null) !== (item[field] || null));
      return changed ? { ...item, provenance: { status: 'updated_from_original' } } : { ...item, provenance: { status: 'original' } };
    }),
  };
}

// `config` is the effective (raw-shaped) config the participant view computes
// each night's lodging from; /api/itinerary/original (includeOriginal) serves
// the immutable snapshot as stored and takes none.
function serializeItinerary(db, rows, { includeOriginal = false, config = null, hotelPlaces = null, includeAuthor = false } = {}) {
  // A booking imported for organizer review is not participant-visible yet.
  // Every participant-facing itinerary projection must enforce that boundary;
  // filtering only /api/bookings leaked draft details through attached cards.
  const bookingsById = new Map(db.prepare("SELECT id, type, name, phase, date_from, date_to, confirmation, conf_file, location_url, google_wallet_url, apple_wallet_url, pkpass_file FROM bookings WHERE COALESCE(review_status, 'approved') = 'approved'").all().map((booking) => [booking.id, booking]));
  const payload = {
    revision: rows.version.revision_id,
    kind: rows.version.kind,
    created_at: rows.version.created_at,
    source_config_version: rows.version.source_config_version,
    // The participant-facing projection enforces the day-context shape on
    // stored rows too; /api/itinerary/original (organizer-or-agent) is left as
    // it was. Lodging is computed from the trip as it is now (withServedLodging).
    days: includeOriginal ? rows.days : rows.days.map((day) => publicDayContext(config ? withServedLodging(day, config.phases) : day)),
    items: rows.items.map((item) => ({
      ...publicItem(item, { author: includeAuthor }),
      booking: item.booking_id ? bookingsById.get(item.booking_id) || null : null,
    })),
  };
  if (includeOriginal) return payload;
  const marked = markProvenance(db, payload);
  if (!hotelPlaces) return marked;
  // After provenance, which compares an item's link with the original's: a link
  // resolved at serve time is not an edit. A hotel's items (check-in, check-out,
  // anything attached to the booking) get the hotel's links where they have none,
  // and the booking card says where the hotel is — server/hotel-place.js.
  return {
    ...marked,
    items: marked.items.map((item) => {
      if (!item.booking) return item;
      const place = hotelPlaces.decorateBooking(item.booking).place;
      return { ...hotelPlaces.decorateItem(item, item.booking), booking: place ? { ...item.booking, place } : item.booking };
    }),
  };
}

// Organizer view only: the plan items the trip file changed under an edit (server/seed-reconcile.js).
function withSeedFlags(db, payload) {
  const flagged = db.prepare('SELECT itinerary_item_uid, config_ref, seed_pending, seed_removed FROM phase_plan_items WHERE seed_pending IS NOT NULL OR seed_removed = 1').all();
  if (!flagged.length) return payload;
  const byUid = new Map(flagged.map((row) => [row.itinerary_item_uid || `cfg_${digest(row.config_ref).slice(0, 16)}`, row]));
  return {
    ...payload,
    items: payload.items.map((item) => {
      const row = byUid.get(item.item_uid);
      return row ? { ...item, ...seedReconcile.shapePlanItem({ seed_pending: row.seed_pending, seed_removed: row.seed_removed }, true) } : item;
    }),
  };
}

// Organizer view only (#550): items that claim the same time as another and whose conflict the
// organizer has not accepted. A member's payload never passes through here, so the key is absent
// for them, not empty.
// The same-flight rule needs each item's booking type, and both callers (the served payload, which
// only carries approved bookings, and the accept route, which reads raw rows) must decide alike, so
// the type is looked up here for both. Only the type is read; it is never served.
function conflictsFor(db, items) {
  const types = new Map(db.prepare('SELECT id, type FROM bookings').all().map((row) => [row.id, row.type]));
  return planConflicts.findPlanConflicts(items.map((item) => (
    item.booking_id != null && types.has(item.booking_id) ? { ...item, booking: { type: types.get(item.booking_id) } } : item
  )));
}

// `rows` are the active revision's raw rows (they carry keep_both_with; the served payload does not).
function withPlanConflicts(db, payload, rows) {
  const open = new Map();
  for (const [uid, others] of conflictsFor(db, rows.items)) {
    const unaccepted = others.filter((other) => !other.accepted);
    if (unaccepted.length) open.set(uid, unaccepted);
  }
  if (!open.size) return payload;
  return {
    ...payload,
    items: payload.items.map((item) => {
      const others = open.get(item.item_uid);
      return others ? { ...item, plan_conflicts: others.map(({ accepted, ...other }) => other) } : item;
    }),
  };
}

function issueFingerprint(issue) {
  return digest([issue.source, issue.severity, issue.phase_id || '', issue.date || '', issue.item_uid || '', issue.title].join('|'));
}

function upsertIssue(db, issue) {
  const fingerprint = issueFingerprint(issue);
  const existing = db.prepare('SELECT id FROM trip_quality_issues WHERE fingerprint = ?').get(fingerprint);
  if (existing) {
    db.prepare(
      "UPDATE trip_quality_issues SET status = CASE WHEN status IN ('resolved', 'ignored') THEN status ELSE 'open' END, detail = ?, updated_at = datetime('now') WHERE id = ?"
    ).run(issue.detail || null, existing.id);
    return existing.id;
  }
  const id = revisionId('issue');
  db.prepare(
    'INSERT INTO trip_quality_issues (id,fingerprint,source,severity,phase_id,date,item_uid,title,detail,created_by) VALUES (?,?,?,?,?,?,?,?,?,?)'
  ).run(id, fingerprint, issue.source || 'engine', issue.severity || 'warning', issue.phase_id || null, issue.date || null, issue.item_uid || null, issue.title, issue.detail || null, issue.created_by || null);
  return id;
}

function recomputeQualityIssues(db) {
  const rows = activeRows(db);
  if (!rows) return;
  const issues = [];
  const byDate = new Map();
  for (const item of rows.items) {
    if (!item.date) issues.push({ severity: 'warning', item_uid: item.item_uid, phase_id: item.phase_id, title: 'Missing day', detail: item.text_he });
    if (!item.time) issues.push({ severity: 'info', item_uid: item.item_uid, phase_id: item.phase_id, date: item.date, title: 'Missing time', detail: item.text_he });
    if (!item.location_url && ['travel', 'activity', 'meal', 'lodging'].includes(item.item_type)) {
      issues.push({ severity: 'info', item_uid: item.item_uid, phase_id: item.phase_id, date: item.date, title: 'Missing location', detail: item.text_he });
    }
    if (item.confirmation_state !== 'verified' && ['travel', 'booking', 'lodging'].includes(item.item_type)) {
      issues.push({ severity: 'warning', item_uid: item.item_uid, phase_id: item.phase_id, date: item.date, title: 'Confirmation needs review', detail: item.text_he });
    }
    if (item.date && item.time_sort != null) {
      const key = `${item.phase_id}|${item.date}`;
      if (!byDate.has(key)) byDate.set(key, []);
      byDate.get(key).push(item);
    }
  }
  for (const items of byDate.values()) {
    items.sort((a, b) => a.time_sort - b.time_sort);
    for (let i = 1; i < items.length; i++) {
      const previous = items[i - 1];
      const current = items[i];
      const previousEnd = previous.duration_minutes ? previous.time_sort + previous.duration_minutes : previous.time_sort;
      if (previousEnd > current.time_sort) {
        issues.push({
          severity: 'warning',
          phase_id: current.phase_id,
          date: current.date,
          item_uid: current.item_uid,
          title: 'Overlapping events',
          detail: `${previous.text_he} overlaps ${current.text_he}`,
        });
      }
    }
  }
  // One transaction: a plan with thousands of issues is thousands of upserts,
  // and each is its own fsync outside one. No caller reads a return value, and
  // the old `SELECT ... WHERE id IN (?,?,...)` over every id threw past
  // SQLite's variable limit (~32766) — at boot, so the server would not start
  // (issue #374). Readers query trip_quality_issues themselves (/api/issues).
  db.transaction(() => {
    for (const issue of issues) upsertIssue(db, { source: 'engine', ...issue });
  })();
}

function etagForPayload(payload) {
  return `"${digest(JSON.stringify(payload)).slice(0, 24)}"`;
}

function requireFields(body, fields) {
  for (const field of fields) {
    if (typeof body?.[field] !== 'string' || !body[field].trim()) return `${field} is required`;
  }
  return null;
}

function toWritableRows(rows) {
  return {
    days: rows.days.map((day) => ({
      ...day,
      lodging_context: writeJson(day.lodging_context),
      pickup_context: writeJson(day.pickup_context),
    })),
    items: rows.items.map((item) => ({ ...item, extra_links: writeJson(item.extra_links), keep_both_with: keepBothText(item.keep_both_with) })),
  };
}

function cloneWith(db, author, note, transform) {
  const state = getState(db);
  const rows = getVersionRows(db, state.active_version_id);
  const nextRows = toWritableRows(rows);
  transform(nextRows);
  const cfg = {
    version: rows.version.source_config_version,
    digest: rows.version.source_config_digest,
  };
  let nextId;
  db.transaction(() => {
    nextId = createVersion(db, {
      kind: 'active',
      parent: state.active_version_id,
      author,
      note,
      configVersionInfo: cfg,
      rows: nextRows,
    });
    db.prepare("UPDATE trip_itinerary_state SET active_version_id = ?, updated_at = datetime('now') WHERE id = 1").run(nextId);
  })();
  recomputeQualityIssues(db);
  return nextId;
}

function updateLegacyFromActive(db) {
  const rows = activeRows(db);
  if (!rows) return;
  db.transaction(() => {
    // Existing compatibility rows are the source of the initial active
    // revision. Adopt only rows identified by that active revision, then all
    // later deletes are scoped to explicit Modern ownership keys.
    const adoptByConfigRef = db.prepare('UPDATE phase_plan_items SET itinerary_item_uid = ? WHERE itinerary_item_uid IS NULL AND config_ref = ?');
    const adoptByLegacyId = db.prepare('UPDATE phase_plan_items SET itinerary_item_uid = ? WHERE itinerary_item_uid IS NULL AND id = ?');
    for (const item of rows.items) {
      if (typeof item.source_ref === 'string' && CONFIG_REF_RE.test(item.source_ref)) adoptByConfigRef.run(item.item_uid, item.source_ref);
      const legacyId = /^legacy_(\d+)$/.exec(item.item_uid || '')?.[1];
      if (legacyId) adoptByLegacyId.run(item.item_uid, Number(legacyId));
    }
    const dayInsert = db.prepare(
      `INSERT INTO phase_plan_days (phase_id,date,label_he,label_en,enrichment_status,itinerary_day_key) VALUES (?,?,?,?, 'done', ?)
       ON CONFLICT(phase_id,date) DO UPDATE SET label_he = excluded.label_he, label_en = excluded.label_en, itinerary_day_key = excluded.itinerary_day_key`
    );
    for (const day of rows.days) {
      dayInsert.run(day.phase_id, day.date, day.label_he, day.label_en, `${day.phase_id}\u001f${day.date}`);
    }
    const itemInsert = db.prepare(
      `INSERT INTO phase_plan_items (phase_id,date,time,time_sort,text_he,text_en,location_url,waze_url,website_url,ticket_url,booking_id,status,sort_order,created_by,enrichment_status,config_ref,itinerary_item_uid,extra_links,keep_both_with)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(itinerary_item_uid) WHERE itinerary_item_uid IS NOT NULL DO UPDATE SET
         phase_id=excluded.phase_id, date=excluded.date, time=excluded.time, time_sort=excluded.time_sort,
         text_he=excluded.text_he, text_en=excluded.text_en, location_url=excluded.location_url,
         waze_url=excluded.waze_url, website_url=excluded.website_url, ticket_url=excluded.ticket_url,
         booking_id=excluded.booking_id, status=excluded.status, sort_order=excluded.sort_order,
         extra_links=excluded.extra_links, keep_both_with=excluded.keep_both_with`
    );
    for (const item of rows.items) {
      const configRef = typeof item.source_ref === 'string' && CONFIG_REF_RE.test(item.source_ref) ? item.source_ref : null;
      itemInsert.run(
        item.phase_id, item.date, item.time, item.time_sort, item.text_he, item.text_en,
        item.location_url, item.waze_url, item.website_url, item.ticket_url, item.booking_id,
        item.confirmation_state === 'verified' ? 'confirmed' : 'needs_review',
        item.sort_order || 0, item.created_by || 'modern', 'none', configRef, item.item_uid, writeJson(item.extra_links), keepBothText(item.keep_both_with)
      );
    }
    const dayKeys = rows.days.map((day) => `${day.phase_id}\u001f${day.date}`);
    if (dayKeys.length) db.prepare(`DELETE FROM phase_plan_days WHERE itinerary_day_key IS NOT NULL AND itinerary_day_key NOT IN (${dayKeys.map(() => '?').join(',')})`).run(...dayKeys);
    else db.prepare('DELETE FROM phase_plan_days WHERE itinerary_day_key IS NOT NULL').run();
    const itemUids = rows.items.map((item) => item.item_uid);
    if (itemUids.length) db.prepare(`DELETE FROM phase_plan_items WHERE itinerary_item_uid IS NOT NULL AND itinerary_item_uid NOT IN (${itemUids.map(() => '?').join(',')})`).run(...itemUids);
    else db.prepare('DELETE FROM phase_plan_items WHERE itinerary_item_uid IS NOT NULL').run();
  })();
}

// Enrichment changes only a few fields on one item. The compatibility table
// cannot round-trip Modern types, durations or day context.
function applyItemEnrichment(db, legacy, fields) {
  const uid = legacy.itinerary_item_uid || (legacy.config_ref ? `cfg_${digest(legacy.config_ref).slice(0, 16)}` : `legacy_${legacy.id}`);
  if (!activeRows(db)?.items.some(item => item.item_uid === uid)) return;
  const allowed = ['text_he', 'text_en', 'location_url', 'waze_url', 'website_url', 'ticket_url', 'booking_id'];
  const patch = Object.fromEntries(allowed.filter(key => Object.hasOwn(fields, key)).map(key => [key, fields[key]]));
  if (!Object.keys(patch).length) return;
  return cloneWith(db, 'enrichment', 'Enriched itinerary item', rows => {
    rows.items = rows.items.map(item => item.item_uid === uid ? { ...item, ...patch } : item);
  });
}

// Imports the schedule into phase_plan_* once, so those tables are the plan's only source.
function importPlanOnce(db, promoteFromConfig) {
  const state = getState(db);
  if (!state || state.legacy_owns_config) return false;
  const promoted = db.prepare(
    "SELECT 1 FROM phase_plan_items WHERE config_ref IS NOT NULL AND config_ref <> '' LIMIT 1"
  ).get();
  if (!promoted) {
    // A trip that already has writes keeps what it shows now, not a re-read of a config it drifted from.
    if (db.prepare('SELECT 1 FROM phase_plan_items LIMIT 1').get()) updateLegacyFromActive(db);
    else promoteFromConfig();
  }
  db.prepare('UPDATE trip_itinerary_state SET legacy_owns_config = 1 WHERE id = 1').run();
  return true;
}

// The saved plan is what Compare shows and what Restore brings back.
function setRestorePoint(db, author) {
  const state = getState(db);
  const rows = getVersionRows(db, state.active_version_id);
  let id;
  db.transaction(() => {
    id = createVersion(db, {
      kind: 'original',
      parent: state.original_version_id,
      author,
      note: 'Saved plan to trip.config.json',
      configVersionInfo: configVersion(db, null),
      rows: toWritableRows(rows),
    });
    db.prepare("UPDATE trip_itinerary_state SET original_version_id = ?, updated_at = datetime('now') WHERE id = 1").run(id);
  })();
  return id;
}

function syncFromLegacy(db, raw, author = 'legacy-api') {
  const state = getState(db);
  if (!state) return null;
  const rows = rowsFromLegacyPlan(db);
  const current = getVersionRows(db, state.active_version_id);
  if (!rows.items.length && !rows.days.length) return state.active_version_id;
  const comparable = (value) => ({
    days: value.days.map(({ phase_id, date, label_he, label_en, lodging_context, pickup_context, sort_order }) => ({
      phase_id, date, label_he, label_en, lodging_context: writeJson(lodging_context), pickup_context: writeJson(pickup_context), sort_order,
    })),
    items: value.items.map(({ item_uid, phase_id, date, time, time_sort, item_type, text_he, text_en, location_url, waze_url, website_url, ticket_url, booking_id, confirmation_state, duration_minutes, sort_order, source_ref, created_by, extra_links, keep_both_with }) => ({
      item_uid, phase_id, date, time, time_sort, item_type, text_he, text_en, location_url, waze_url, website_url, ticket_url, booking_id, confirmation_state, duration_minutes, sort_order, source_ref, created_by, extra_links: writeJson(extra_links), keep_both_with: keepBothText(keep_both_with),
    })),
  });
  const nextDigest = digest(JSON.stringify(comparable(rows)));
  const currentDigest = digest(JSON.stringify(comparable(current)));
  if (nextDigest === currentDigest) return state.active_version_id;
  const cfg = configVersion(db, raw);
  let nextId;
  db.transaction(() => {
    nextId = createVersion(db, {
      kind: 'active',
      parent: state.active_version_id,
      author,
      note: 'Synchronized from compatibility phase_plan_* write',
      configVersionInfo: cfg,
      rows,
    });
    db.prepare("UPDATE trip_itinerary_state SET active_version_id = ?, updated_at = datetime('now') WHERE id = 1").run(nextId);
  })();
  recomputeQualityIssues(db);
  return nextId;
}

function heroPublicUrl(file) {
  return file ? `/api/ui/hero/${encodeURIComponent(file)}` : null;
}

// `effectiveLogo` is server/site-icons.js createEffectiveLogo(): the one answer to "which file is the logo".
// A caller without one (a test of this module alone) reports no logo.
function uiSettings(db, effectiveLogo) {
  const row = db.prepare('SELECT * FROM trip_ui_settings WHERE id = 1').get();
  const logo = effectiveLogo ? effectiveLogo() : { file: null, hash: null, source: 'none' };
  return {
    design_variant: normalizeUiVariant(row?.design_variant),
    hero: {
      url: heroPublicUrl(row?.hero_media_file),
      original_name: row?.hero_media_original_name || null,
      mime: row?.hero_media_mime || null,
      focal_x: Number(row?.hero_focal_x ?? 0.5),
      focal_y: Number(row?.hero_focal_y ?? 0.45),
    },
    // The version in the URL is what makes a new logo a new address for every cache between here and the screen.
    logo: {
      url: logo.file ? `/api/trip/logo?v=${logo.hash}` : null,
      source: logo.source,
      updated_at: logo.source === 'upload' ? row?.logo_updated_at || null : null,
    },
    presentation_prefs: readJson(row?.presentation_prefs, {}),
    updated_at: row?.updated_at || null,
  };
}

// Name only, as the flight watch reads it (server/flight-watch.js): a confirmation such as AB1234 or a note such as "PIN 4421" fits
// the old pattern and was being sent to the provider in the URL.
function flightIdentifier(booking) {
  return watchFlightIdentifier(booking);
}

function withinFlightWindow(booking, clock = new Date()) {
  if (!booking.date_from || !ISO_DATE_RE.test(String(booking.date_from).slice(0, 10))) return false;
  const start = new Date(`${String(booking.date_from).slice(0, 10)}T00:00:00Z`).getTime() - 24 * 60 * 60 * 1000;
  const end = new Date(`${String(booking.date_to || booking.date_from).slice(0, 10)}T23:59:59Z`).getTime() + 4 * 60 * 60 * 1000;
  const t = clock.getTime();
  return t >= start && t <= end;
}

// Node's equivalent of the worker's Python `_is_iana_timezone`: construct a
// formatter for the candidate zone and let Intl itself be the validator.
// Intl.DateTimeFormat throws a RangeError for an unrecognized `timeZone`; any
// other failure (a non-string, for instance) is treated the same way — not a
// valid zone — rather than propagating and turning a bad PATCH body into a 500.
function isValidTimeZone(value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    new Intl.DateTimeFormat(undefined, { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

let warnedGroupLineUnreadable = false;
function groupChangeLine(row) {
  if (row && row.group_change_line === 1) return true;
  if (row && row.group_change_line === 0) return false;
  if (!warnedGroupLineUnreadable) {
    warnedGroupLineUnreadable = true;
    console.warn('trip_settings.group_change_line_unreadable: the setting has no value here; it reads as off');
  }
  return false;
}

// Only the exact string "waze" is Waze. A missing row, a missing column or any other value is the default, Google
// Maps: unlike the group line, nobody is messaged by this, and "open the map as before" is the safe reading.
const NAV_APPS = new Set(['google', 'waze']);
function navApp(row) {
  return row && row.nav_app === 'waze' ? 'waze' : 'google';
}

// Saving the group's photos is on only when the row says 1, like the group line: the default (on) lives in the column's DEFAULT,
// and a read that finds no value is a setting nobody can read, so it reads as off (and says so once) rather than keeping
// photos nobody chose to keep.
let warnedAutosaveUnreadable = false;
function groupPhotoAutosave(row) {
  if (row && row.group_photo_autosave === 1) return true;
  if (row && row.group_photo_autosave === 0) return false;
  if (!warnedAutosaveUnreadable) {
    warnedAutosaveUnreadable = true;
    console.warn('trip_settings.group_photo_autosave_unreadable: the setting has no value here; it reads as off');
  }
  return false;
}

// What happens to a moment the companion drafts. FAIL SAFE: only the three exact strings are modes; a missing row, a missing
// column or any other value is organizer_draft, the most restrictive one (nothing reaches the chat or the site without an
// organizer), and says so once. An unknown value never falls through to publish.
const MOMENT_CAPTURE_MODES = new Set(['ask_in_chat', 'organizer_draft', 'publish']);
let warnedModeUnreadable = false;
function momentCaptureMode(row) {
  if (row && MOMENT_CAPTURE_MODES.has(row.moment_capture_mode)) return row.moment_capture_mode;
  if (!warnedModeUnreadable) {
    warnedModeUnreadable = true;
    console.warn('trip_settings.moment_capture_mode_unreadable: the setting has no known value here; it reads as organizer_draft');
  }
  return 'organizer_draft';
}

const warnedFlightFlag = new Set();
function flightFlag(row, column) {
  if (row && row[column] === 1) return true;
  if (row && row[column] === 0) return false;
  if (!warnedFlightFlag.has(column)) {
    warnedFlightFlag.add(column);
    console.warn(`trip_settings.${column}_unreadable: the setting has no value here; it reads as off`);
  }
  return false;
}

function tripSettings(db) {
  const row = db.prepare('SELECT * FROM trip_settings WHERE id = 1').get();
  return {
    timezone: row?.timezone || null,
    // On only when the row says 1. The default (on) lives in the column's DEFAULT, so every new row and every row an
    // older site had gets it there; a read that finds no row, no column or no value is NOT the default, it is a setting
    // nobody can read, and it reads as off (and says so once) rather than sending a trip's group a line nobody chose.
    group_change_line: groupChangeLine(row),
    nav_app: navApp(row),
    group_photo_autosave: groupPhotoAutosave(row),
    moment_capture_mode: momentCaptureMode(row),
    // Both on only when the row says 1 (the default lives in the column); anything unreadable is off, and says so once.
    flight_status_check: flightFlag(row, 'flight_status_check'),
    flight_group_report: flightFlag(row, 'flight_group_report'),
    flight_gate_report: flightFlag(row, 'flight_gate_report'),
    flight_status_provider: process.env.FLIGHTAWARE_API_KEY ? 'flightaware' : serviceActive() ? 'control_plane' : null,
    updated_by: row?.updated_by || null,
    updated_at: row?.updated_at || null,
  };
}

// The DB-backed override (set through PATCH /api/settings, live-mutable, no
// redeploy needed) wins first; only when it is unset does this fall back to
// the config's own timezone chain exactly as before #(this change) — a trip
// provisioned before the override existed, or one nobody has ever corrected,
// still resolves the same way it always did.
function tripTimeZone(db, config) {
  const override = db.prepare('SELECT timezone FROM trip_settings WHERE id = 1').get()?.timezone;
  return override || config.meta?.timezone || config.timezone || config.phases?.find((phase) => phase.timezone)?.timezone || 'UTC';
}

function minutesToHHMM(minutes) {
  const normalized = ((minutes % 1440) + 1440) % 1440;
  const hh = String(Math.floor(normalized / 60)).padStart(2, '0');
  const mm = String(normalized % 60).padStart(2, '0');
  return `${hh}:${mm}`;
}

function localClock(db, config, date = new Date()) {
  const timeZone = tripTimeZone(db, config);
  try {
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    const parts = formatter.formatToParts(date);
    const pick = (type) => parts.find((part) => part.type === type)?.value;
    return {
      date: `${pick('year')}-${pick('month')}-${pick('day')}`,
      minutes: Number(pick('hour')) * 60 + Number(pick('minute')),
      // GET /api/today serves this to every member. The config's timezone keys
      // are not on the /api/config allow-list (#172), so serve Intl's canonical
      // name for the zone it accepted, never the config's own spelling.
      time_zone: formatter.resolvedOptions().timeZone,
    };
  } catch {
    return {
      date: date.toISOString().slice(0, 10),
      minutes: date.getUTCHours() * 60 + date.getUTCMinutes(),
      time_zone: 'UTC',
    };
  }
}

function cachedObservation(db, provider, cacheKey) {
  const row = db.prepare('SELECT * FROM provider_observations WHERE provider = ? AND cache_key = ?').get(provider, cacheKey);
  if (!row) return null;
  const payload = readJson(row.normalized, null);
  return payload ? { ...payload, fetched_at: row.fetched_at, stale: new Date(row.expires_at).getTime() <= Date.now() } : null;
}

function writeObservation(db, provider, cacheKey, normalized, ttlMs) {
  const fetched = nowIso();
  const expires = new Date(Date.now() + ttlMs).toISOString();
  db.prepare(
    'INSERT INTO provider_observations (provider, cache_key, normalized, fetched_at, expires_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(provider, cache_key) DO UPDATE SET normalized = excluded.normalized, fetched_at = excluded.fetched_at, expires_at = excluded.expires_at'
  ).run(provider, cacheKey, JSON.stringify(normalized), fetched, expires);
  return { ...normalized, fetched_at: fetched, stale: false };
}

async function flightStatus(db, fetchImpl, booking) {
  const ident = flightIdentifier(booking);
  const facts = {
    id: booking.id,
    name: booking.name,
    date_from: booking.date_from,
    date_to: booking.date_to,
    confirmation: booking.confirmation || null,
    conf_file: booking.conf_file || null,
    identifier: ident,
  };
  if (!ident) return { facts, source: 'stored_booking', status: null, stale: false };
  const cacheKey = `${ident}|${booking.date_from || ''}`;
  const cached = cachedObservation(db, 'flightaware', cacheKey);
  if (cached && !cached.stale) return { facts, ...cached };
  if (!process.env.FLIGHTAWARE_API_KEY || !withinFlightWindow(booking)) {
    return { facts, ...(cached || { source: 'stored_booking', status: null, stale: false }) };
  }
  try {
    const response = await fetchImpl(`${FLIGHTAWARE_API_BASE}/flights/${encodeURIComponent(ident)}`, {
      headers: { 'x-apikey': process.env.FLIGHTAWARE_API_KEY, accept: 'application/json' },
      timeout: 8000,
    });
    if (!response.ok) throw new Error(`FlightAware ${response.status}`);
    const raw = await response.json();
    const flight = Array.isArray(raw.flights) ? raw.flights[0] : raw;
    const normalized = {
      source: 'flightaware',
      status: flight?.status || flight?.progress_percent != null ? {
        status: flight?.status || null,
        gate_origin: flight?.gate_origin || null,
        gate_destination: flight?.gate_destination || null,
        terminal_origin: flight?.terminal_origin || null,
        terminal_destination: flight?.terminal_destination || null,
        scheduled_out: flight?.scheduled_out || null,
        estimated_out: flight?.estimated_out || null,
        scheduled_in: flight?.scheduled_in || null,
        estimated_in: flight?.estimated_in || null,
      } : null,
    };
    return { facts, ...writeObservation(db, 'flightaware', cacheKey, normalized, FLIGHT_CACHE_MS) };
  } catch {
    return { facts, ...(cached || { source: 'stored_booking', status: null, stale: false }) };
  }
}

async function weatherObservation(db, fetchImpl, query) {
  const latitude = Number(query.lat);
  const longitude = Number(query.lon);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
    return { error: 'lat and lon are required' };
  }
  const date = ISO_DATE_RE.test(String(query.date || '')) ? String(query.date) : new Date().toISOString().slice(0, 10);
  const cacheKey = `${latitude.toFixed(3)},${longitude.toFixed(3)}|${date}`;
  const cached = cachedObservation(db, 'weather', cacheKey);
  if (cached && !cached.stale && (cached.temperature_max != null || cached.temperature_min != null)) return cached;
  // The trip clock can still be on yesterday in the destination timezone.
  // Include that boundary day instead of hiding its weather.
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${encodeURIComponent(latitude)}&longitude=${encodeURIComponent(longitude)}&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max&forecast_days=14&past_days=1&timezone=auto`;
  try {
    const response = await fetchImpl(url, { timeout: 8000 });
    if (!response.ok) throw new Error(`weather ${response.status}`);
    const raw = await response.json();
    const index = raw?.daily?.time?.indexOf(date) ?? -1;
    const normalized = {
      source: 'open-meteo',
      date,
      forecast_dates: (raw?.daily?.time || []).filter((day) => ISO_DATE_RE.test(day)),
      temperature_max: index >= 0 ? raw.daily.temperature_2m_max?.[index] ?? null : null,
      temperature_min: index >= 0 ? raw.daily.temperature_2m_min?.[index] ?? null : null,
      precipitation_probability: index >= 0 ? raw.daily.precipitation_probability_max?.[index] ?? null : null,
    };
    return writeObservation(db, 'weather', cacheKey, normalized, WEATHER_CACHE_MS);
  } catch {
    return cached || { source: 'unavailable', date, stale: true, fetched_at: null };
  }
}

// An item with its hotel's links, for the routes that serve raw plan rows
// (/api/today): the same decoration the active itinerary applies.
function withHotelPlace(db, rawItem, hotelPlaces, { includeAuthor = false } = {}) {
  const item = publicItem(rawItem, { author: includeAuthor });
  if (!hotelPlaces || !item?.booking_id) return item;
  const booking = db.prepare("SELECT id, type, name, phase, location_url FROM bookings WHERE id = ? AND COALESCE(review_status, 'approved') = 'approved'").get(item.booking_id);
  return hotelPlaces.decorateItem(item, booking);
}

function buildTodayContext(db, config, { hotelPlaces = null, includeAuthor = false } = {}) {
  const rows = activeRows(db);
  const clock = localClock(db, config);
  const today = clock.date;
  const datedItems = rows?.items.filter((item) => item.date).sort((a, b) => String(a.date).localeCompare(String(b.date)) || (a.time_sort ?? 99999) - (b.time_sort ?? 99999)) || [];
  // Empty itinerary days still belong to the trip. Include phase boundaries
  // for destinations whose day-by-day schedule has not been filled in yet.
  const tripDates = [
    ...(rows?.days || []).map(day => day.date),
    ...datedItems.map(item => item.date),
    ...(config.phases || []).flatMap(phase => [phase.dates?.start || phase.start, phase.dates?.end || phase.end]),
    config.meta?.departure,
  ].filter(date => typeof date === 'string' && ISO_DATE_RE.test(date)).sort();
  const firstDate = tripDates[0] || null;
  const lastDate = tripDates.at(-1) || null;
  let phase = 'pre_trip';
  if (firstDate && today < firstDate) phase = 'pre_trip';
  else if (lastDate && today > lastDate) phase = 'post_trip';
  else phase = 'active_day';
  const todayItems = datedItems.filter((item) => item.date === today);
  const nextItem = todayItems.find((item) => item.time_sort == null || item.time_sort >= clock.minutes) || datedItems.find((item) => item.date >= today) || null;
  const flightToday = db.prepare("SELECT id, type, name, date_from, date_to, confirmation, conf_file, notes FROM bookings WHERE type = 'flight' AND COALESCE(review_status, 'approved') = 'approved' AND (date_from = ? OR date_to = ?) ORDER BY date_from ASC").all(today, today);
  if (flightToday.length) phase = 'flight_day';
  return {
    today,
    time_zone: clock.time_zone,
    // "What time is it" as a direct answer — the same `clock` object today's
    // date and phase already came from, not a second computation, so the two
    // can never disagree with each other. Before this, get_today had no
    // current-time field at all, and a companion asked the time fell back to
    // a general web search that came back stale.
    time: minutesToHHMM(clock.minutes),
    companion_message: db.prepare('SELECT date, he, en FROM trip_daily_messages WHERE date = ?').get(today) || null,
    phase,
    first_date: firstDate,
    last_date: lastDate,
    countdown_days: firstDate ? Math.ceil((new Date(`${firstDate}T00:00:00Z`) - new Date(`${today}T00:00:00Z`)) / 86400000) : null,
    current: todayItems[0] ? withHotelPlace(db, todayItems[0], hotelPlaces, { includeAuthor }) : null,
    next: nextItem ? withHotelPlace(db, nextItem, hotelPlaces, { includeAuthor }) : null,
    events: todayItems.map((item) => withHotelPlace(db, item, hotelPlaces, { includeAuthor })),
    flights: flightToday,
  };
}

function confirmationSummary(db) {
  const bookings = db.prepare("SELECT id, type, name, confirmation, conf_file, date_from, date_to FROM bookings WHERE COALESCE(review_status, 'approved') = 'approved' ORDER BY date_from ASC, id ASC").all();
  return bookings.map((booking) => {
    const hasConfirmation = Boolean(booking.confirmation || booking.conf_file);
    return {
      id: booking.id,
      type: booking.type,
      name: booking.name,
      date_from: booking.date_from,
      date_to: booking.date_to,
      state: hasConfirmation ? 'verified' : 'missing',
      document_present: Boolean(booking.conf_file),
      last_verification: null,
      next_action: hasConfirmation ? null : `Add confirmation for ${booking.name}`,
    };
  });
}

// Moves every item and the headline of one day from one phase to another, in
// a writable copy of the active rows. A headline already on the target day is
// a conflict the caller resolves: `headline` is 'keep_target' or
// 'take_source'; anything else with two headlines throws a 409-shaped error.
function moveDayRows(rows, { from, to, date, lodging, headline }) {
  const moved = [];
  for (const item of rows.items) {
    if (item.phase_id === from && item.date === date) { item.phase_id = to; moved.push(item.item_uid); }
  }
  const src = rows.days.find(day => day.phase_id === from && day.date === date);
  const dst = rows.days.find(day => day.phase_id === to && day.date === date);
  let headlineMoved = false;
  if (src && dst) {
    const srcHas = Boolean(src.label_he || src.label_en);
    const dstHas = Boolean(dst.label_he || dst.label_en);
    if (srcHas && (!dstHas || headline === 'take_source')) {
      dst.label_he = src.label_he; dst.label_en = src.label_en; headlineMoved = true;
    }
    rows.days = rows.days.filter(day => day !== src);
  } else if (src) {
    src.phase_id = to;
    Object.assign(src, lodging || {});
    headlineMoved = Boolean(src.label_he || src.label_en);
  } else if (moved.length && !dst) {
    rows.days.push({ phase_id: to, date, label_he: null, label_en: null, lodging_context: null, pickup_context: null, ...(lodging || {}), sort_order: rows.days.length });
  }
  return { items: moved, headline: headlineMoved };
}

// ── The dashboard's external hero photo (S2b): which address may be handed on at all ─────────────────────────────────────────────
// The SAME rule is applied at every hop (this route, the runtime gateway, the control-plane portal, the web page), each with its own
// copy: a plain public https address (no credentials, no port, no IP literal, no name reserved for a private network, at most 2048
// characters, no control character, space or backslash). The raw string is checked BEFORE it is parsed, because the URL parser
// silently drops tabs and newlines, hides an explicit `:443`, reads `2130706433` and `0x7f.1` as addresses and treats `\` as `/`.
// With `canonicalise` the parsed form is returned (this route emits it); without, the string must already BE that form.
const HERO_URL_MAX = 2048;
const HERO_HOST_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const HERO_PRIVATE_SUFFIXES = ['lan', 'local', 'localhost', 'internal', 'intranet', 'home', 'corp', 'private', 'arpa'];
function isPublicHeroHost(host) {
  if (host.length > 253 || !HERO_HOST_PATTERN.test(host)) return false;
  const last = host.slice(host.lastIndexOf('.') + 1);
  return /^[a-z]{2,63}$/.test(last) && !HERO_PRIVATE_SUFFIXES.includes(last);
}
function publicHeroUrl(value, canonicalise = false) {
  if (typeof value !== 'string' || value.length > HERO_URL_MAX) return null;
  if (/[\u0000- \u007f-\u009f\\]/.test(value)) return null;
  const match = /^https:\/\/([A-Za-z0-9.-]+)(?:[/?#]|$)/.exec(value);
  if (!match || !isPublicHeroHost(match[1].toLowerCase())) return null;
  let parsed;
  try { parsed = new URL(value); } catch { return null; }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port || parsed.hostname !== match[1].toLowerCase()) return null;
  if (parsed.href.length > HERO_URL_MAX) return null;
  return canonicalise || parsed.href === value ? parsed.href : null;
}

function registerRoutes({ app, db, config, getConfig, hotelPlaces, raw, fetchImpl, mediaDir, effectiveLogo, authRequired, organizerOrAgentRequired, internal, requestItemEnrichment, phaseKnown, stopKnown, onPhasesReshuffled, reviewConfigured, isOrganizer, featureOn, onMomentChanged }) {
  // The trip as it is now. server.js passes the effective config (the file
  // with the stop layer merged over it, server/trip-structure.js); a caller
  // that passes only `config` gets exactly that object, as before.
  const cfg = () => (getConfig ? getConfig() : config);
  // Per-trip feature switches (#567 S2). server.js passes its own `featureOn`; a caller that does not
  // (a test, a stand-in) gets one built from the same file block with the same literal-true rule, so
  // a switch nobody recognises is off either way.
  const switchOn = featureOn || makeFeatureOn(config?.features, console);
  // Who may be told who added a plan item: the organizers and the agent key — the same people
  // who see booking drafts. Anything else, including a missing predicate, is a member.
  const mayKnowAuthor = (req) => Boolean(isOrganizer && isOrganizer(req));
  // The last day's "what changed" markers (video Release 1B), or null — switch off, or the version
  // walk failed. A failure must never fail the route: the page just has no markers, and the log
  // names the event with nothing about the trip in it.
  const recentChangeMarks = () => {
    if (!switchOn('plan_change_marks')) return null;
    try {
      return recentChanges(db);
    } catch (error) {
      console.error(`recent_changes.failed ${error?.code || error?.name || 'error'}`);
      return null;
    }
  };
  // A phase id a plan row may be filed under. Without the stop layer: any
  // phase the config names.
  const isKnownPhase = (id) => typeof id === 'string' && (phaseKnown ? phaseKnown(id) : (cfg().phases || []).some(p => p?.id === id));
  const isKnownStop = (id) => typeof id === 'string' && (stopKnown ? stopKnown(id) : (cfg().phases || []).some(p => p?.id === id && p?.unplanned !== true));
  app.get('/api/ui-bootstrap', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ok: true,
      design_variant: uiSettings(db).design_variant,
      routes: {
        classic: '/classic.html',
        modern: '/modern/',
      },
    });
  });

  app.get('/api/ui-settings', authRequired, (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(uiSettings(db, effectiveLogo));
  });

  // Trip-wide, DB-backed, live-mutable settings that are not UI presentation —
  // follows trip_ui_settings's own established shape (one row, PATCH to
  // change it, no redeploy needed). Today this is only the timezone override;
  // a future non-UI setting belongs here too rather than growing a new table.
  // With the flight switch off the flight settings are not served at all (as if the code were absent; the provider field would also tell
  // any member whether the deployment holds a key).
  const settingsOut = () => {
    const out = tripSettings(db);
    if (typeof featureOn === 'function' && featureOn('flight_status_watch') === true) return out;
    const { flight_status_check, flight_group_report, flight_gate_report, flight_status_provider, ...rest } = out;
    return rest;
  };
  app.get('/api/settings', authRequired, (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(settingsOut());
  });

  app.patch('/api/settings', organizerOrAgentRequired, (req, res) => {
    const body = req.body || {};
    // A partial update (video Release 1C): each setting is validated only when the body carries it,
    // and one the body does not carry is left as it is. A body with neither is still the timezone's 400.
    const hasLine = body.group_change_line !== undefined;
    if (hasLine && typeof body.group_change_line !== 'boolean') {
      return res.status(400).json({ error: 'group_change_line must be true or false' });
    }
    const hasNav = body.nav_app !== undefined;
    if (hasNav && !NAV_APPS.has(body.nav_app)) {
      return res.status(400).json({ error: 'nav_app must be "google" or "waze"' });
    }
    const hasCheck = body.flight_status_check !== undefined;
    const hasReport = body.flight_group_report !== undefined;
    const hasGate = body.flight_gate_report !== undefined;
    // The flight switches are the organizer's: the agent key may not change them. Refused whole.
    if (req.user?.isAgent && (hasCheck || hasReport || hasGate)) return res.status(403).json({ error: 'organizer_only_setting' });
    if (hasCheck && typeof body.flight_status_check !== 'boolean') return res.status(400).json({ error: 'flight_status_check must be true or false' });
    if (hasReport && typeof body.flight_group_report !== 'boolean') return res.status(400).json({ error: 'flight_group_report must be true or false' });
    if (hasGate && typeof body.flight_gate_report !== 'boolean') return res.status(400).json({ error: 'flight_gate_report must be true or false' });
    const hasAutosave = body.group_photo_autosave !== undefined;
    // The photo and moment choices are the organizer's: the agent key (the companion, which a chat can talk to) may not change them.
    // It keeps the settings it changes today (the timezone and the group line). Refused whole: nothing of a mixed body is applied.
    if (req.user?.isAgent && (hasAutosave || body.moment_capture_mode !== undefined)) return res.status(403).json({ error: 'organizer_only_setting' });
    if (hasAutosave && typeof body.group_photo_autosave !== 'boolean') {
      return res.status(400).json({ error: 'group_photo_autosave must be true or false' });
    }
    const hasMode = body.moment_capture_mode !== undefined;
    if (hasMode && !MOMENT_CAPTURE_MODES.has(body.moment_capture_mode)) {
      return res.status(400).json({ error: 'moment_capture_mode must be "ask_in_chat", "organizer_draft" or "publish"' });
    }
    if ((body.timezone !== undefined || !(hasLine || hasNav || hasAutosave || hasMode || hasCheck || hasReport || hasGate)) && !isValidTimeZone(body.timezone)) {
      return res.status(400).json({ error: 'timezone must be a valid IANA time zone identifier, e.g. "America/New_York"' });
    }
    // Store Intl's canonical spelling, never the caller's own — the same rule
    // localClock already follows for what it serves (a config's timezone keys
    // are not on the /api/config allow-list, so it serves Intl's resolved
    // name, never the config's own spelling). "america/new_york" must not be
    // stored verbatim just because a companion or a PATCH body happened to
    // type it that way.
    const canonical = body.timezone !== undefined
      ? new Intl.DateTimeFormat(undefined, { timeZone: body.timezone }).resolvedOptions().timeZone
      : null;
    // Turning automatic saving OFF forgets that the group was told it was on, so turning it back on tells the group again.
    const clearsNotice = hasAutosave && body.group_photo_autosave === false;
    db.prepare(
      "UPDATE trip_settings SET timezone = COALESCE(?, timezone), group_change_line = COALESCE(?, group_change_line), nav_app = COALESCE(?, nav_app), group_photo_autosave = COALESCE(?, group_photo_autosave), moment_capture_mode = COALESCE(?, moment_capture_mode), flight_status_check = COALESCE(?, flight_status_check), flight_group_report = COALESCE(?, flight_group_report), flight_gate_report = COALESCE(?, flight_gate_report), photo_autosave_notified = CASE WHEN ? THEN 0 ELSE photo_autosave_notified END, updated_by = ?, updated_at = datetime('now') WHERE id = 1"
    ).run(canonical, hasLine ? (body.group_change_line ? 1 : 0) : null, hasNav ? body.nav_app : null, hasAutosave ? (body.group_photo_autosave ? 1 : 0) : null, hasMode ? body.moment_capture_mode : null, hasCheck ? (body.flight_status_check ? 1 : 0) : null, hasReport ? (body.flight_group_report ? 1 : 0) : null, hasGate ? (body.flight_gate_report ? 1 : 0) : null, clearsNotice ? 1 : 0, req.user.username);
    res.json(settingsOut());
  });

  // Video Release 1C (docs/specs/sprint-9/x-video-r1-group-line.md): what the control plane reads, about
  // once a minute, to decide whether the group has news. The control plane is the only caller: the route
  // sits behind internal() (the dedicated exchange key, this trip's own id, the owner mapping), and when
  // the caller did not pass that middleware the route is simply not mounted, never mounted open.
  //
  // It answers from diffPlanVersions, the function the site's "Updated" marks come from (AC-21), through
  // an allow-list of keys: a future column on a plan item does not ride along (AC-27). It is a read: it
  // makes no version and moves nothing.
  if (typeof internal === 'function') {
    const REVISION_ID_RE = /^[A-Za-z0-9_-]{1,100}$/;
    const CHANGE_KEYS = ['kind', 'fields', 'date', 'time', 'previous_date', 'previous_time', 'text_he', 'text_en', 'previous_text_he', 'previous_text_en'];
    // The control plane's poller refuses a body that does not fit its schema (control-plane/api/src/plan-change-poller.ts,
    // planChangesSchema), and a refused body means no line for the trip until the plan changes again, so one long title
    // would wedge a trip silently. This route therefore answers inside those limits however the plan was written: free
    // text is cut to MAX_TEXT, a day or time not in the shape the schema takes is left out, and at most MAX_CHANGES
    // changes are sent (the nearest days first), the rest counted in `changes_omitted`. The numbers are pinned to the
    // schema by tests/plan-changes-limits.test.js (it writes the fixture control-plane/api/test/plan-changes-contract.test.ts parses).
    const MAX_TEXT = 400;
    const MAX_CHANGES = 200;
    const TEXT_KEYS = new Set(['text_he', 'text_en', 'previous_text_he', 'previous_text_en']);
    const clip = (value) => {
      if (typeof value !== 'string' || value.length <= MAX_TEXT) return value;
      let cut = value.slice(0, MAX_TEXT - 1);
      if (/[\ud800-\udbff]$/.test(cut)) cut = cut.slice(0, -1); // never half of a surrogate pair
      return `${cut.trimEnd()}…`;
    };
    const validDay = (value) => typeof value === 'string' && ISO_DATE_RE.test(value);
    const validTime = (value) => value === null || (typeof value === 'string' && (HHMM_RE.test(value) || Object.prototype.hasOwnProperty.call(ROUGH_TIMES, value)));
    app.get('/api/internal/control-plane/plan-changes', internal, (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const activeId = getState(db)?.active_version_id;
      const createdAt = activeId ? revisionCreatedAt(db, activeId) : null;
      if (!activeId || !createdAt) return res.status(409).json({ error: 'NO_ACTIVE_PLAN' });
      const config = cfg();
      const clock = localClock(db, config);
      const since = typeof req.query.since === 'string' && REVISION_ID_RE.test(req.query.since) ? req.query.since : null;
      // An unknown, malformed or missing since describes nothing: the caller then moves its cursor
      // and sends nothing, rather than a description of an unrelated plan.
      const diff = since ? diffPlanVersions(db, since, activeId) : { known: false, updated: [], added: [], removed: [] };
      const all = [];
      for (const [kind, list] of [['updated', diff.updated], ['added', diff.added], ['removed', diff.removed]]) {
        for (const item of list) {
          if (!validDay(item.date) || item.date < clock.date) continue; // a day already past is not news
          const out = {};
          for (const key of CHANGE_KEYS) {
            let value = key === 'kind' ? kind : item[key];
            if (value === undefined) continue;
            if (key === 'previous_date' && value !== null && !validDay(value)) value = null;
            if ((key === 'time' || key === 'previous_time') && !validTime(value)) value = null;
            out[key] = TEXT_KEYS.has(key) ? clip(value) : value;
          }
          all.push(out);
        }
      }
      // Nearest day first, then by time; the cap drops the furthest, and says how many.
      all.sort((a, b) => a.date.localeCompare(b.date) || (planTimeSort(a.time) ?? 1e9) - (planTimeSort(b.time) ?? 1e9));
      const changes = all.slice(0, MAX_CHANGES);
      const language = config.agent?.default_language || config.meta?.defaultLang || 'he';
      res.json({
        active_revision_id: activeId,
        active_created_at: createdAt,
        since_known: Boolean(since && diff.known),
        group_change_line: tripSettings(db).group_change_line,
        time_zone: clock.time_zone,
        // The two languages the line has wording for; anything else reads as English.
        language: language === 'he' ? 'he' : 'en',
        today: clock.date,
        now_local: minutesToHHMM(clock.minutes),
        changes,
        changes_omitted: all.length - changes.length,
      });
    });
  }

  app.patch('/api/ui-settings', organizerOrAgentRequired, (req, res) => {
    const body = req.body || {};
    if (body.design_variant !== undefined && !['classic', 'modern'].includes(body.design_variant)) {
      return res.status(400).json({ error: 'design_variant must be classic or modern' });
    }
    const prefs = body.presentation_prefs !== undefined ? JSON.stringify(body.presentation_prefs || {}) : undefined;
    db.prepare(
      "UPDATE trip_ui_settings SET design_variant = COALESCE(?, design_variant), hero_focal_x = COALESCE(?, hero_focal_x), hero_focal_y = COALESCE(?, hero_focal_y), presentation_prefs = COALESCE(?, presentation_prefs), updated_by = ?, updated_at = datetime('now') WHERE id = 1"
    ).run(
      body.design_variant ?? null,
      Number.isFinite(Number(body.hero_focal_x)) ? Math.max(0, Math.min(1, Number(body.hero_focal_x))) : null,
      Number.isFinite(Number(body.hero_focal_y)) ? Math.max(0, Math.min(1, Number(body.hero_focal_y))) : null,
      prefs,
      req.user.username
    );
    res.json(uiSettings(db, effectiveLogo));
  });

  app.post('/api/ui-settings/hero/revert', organizerOrAgentRequired, (_req, res) => {
    db.prepare("UPDATE trip_ui_settings SET hero_media_file = NULL, hero_media_original_name = NULL, hero_media_mime = NULL, hero_focal_x = 0.5, hero_focal_y = 0.45, updated_at = datetime('now') WHERE id = 1").run();
    res.json(uiSettings(db, effectiveLogo));
  });

  app.get('/api/ui/hero/:filename', authRequired, (req, res) => {
    // The media directory is written by whoever fills the trip store, and existsSync + sendFile follow a link: `h.jpg -> <the
    // site's secrets file>` was served to any member. The same refusal as every stored document (document-guard.js): a regular
    // file, not a link, opened O_NOFOLLOW, really in mediaDir, and mediaDir not itself a link.
    const filename = path.basename(req.params.filename);
    const file = path.join(mediaDir, filename);
    const opened = documentGuard.openDocument(file, mediaDir);
    if (opened.error) return res.status(opened.status).json({ error: opened.error });
    // What sendFile gave: a type from the extension, and no caching beyond a revalidation. nosniff is new, and cannot cost an
    // image anything.
    const headers = ['Content-Type', 'Cache-Control', 'X-Content-Type-Options', 'Last-Modified'];
    // Not carried over from sendFile: Range, ETag and 304. The hero is an image of at most 8 MB (the upload filter), shown in an
    // <img> or a CSS background, which need none of them; the cost is a full body on every revalidation.
    try {
      try { res.setHeader('Last-Modified', fs.fstatSync(opened.fd).mtime.toUTCString()); } catch { /* the type and caching still stand */ }
      res.type(path.extname(filename) || 'application/octet-stream');
      res.setHeader('Cache-Control', 'public, max-age=0');
      res.setHeader('X-Content-Type-Options', 'nosniff');
    } catch (error) {
      try { fs.closeSync(opened.fd); } catch { /* already closed */ }
      throw error;
    }
    return documentGuard.streamDocument(res, opened.fd, file, headers);
  });

  // The hero for the organizer dashboard (docs/specs/sprint-9/x-dashboard-user-pages.md, S2): the control plane holds the exchange
  // key and no member session, so it cannot use the route above. Same gate as the other internal reads (exchange key + this trip's
  // id header, 401 / 403 before anything is read); no filename is taken, the file is the one the settings row names. The file goes
  // through the same document guard (a regular file, not a link, opened O_NOFOLLOW, really in mediaDir). Only the four types the
  // dashboard shows are served: a GIF (which the upload accepts) or anything else is a plain 404, as is "no hero". The body of a
  // refusal never names the file, the directory or an errno. The focal point travels as headers so the image stays bytes.
  const HERO_DASHBOARD_TYPES = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.avif': 'image/avif' };
  app.get('/api/internal/control-plane/hero', internal, (_req, res) => {
    const notFound = () => res.status(404).json({ error: 'NOT_FOUND' });
    const row = db.prepare('SELECT hero_media_file AS file, hero_focal_x AS fx, hero_focal_y AS fy FROM trip_ui_settings WHERE id = 1').get();
    if (!row?.file) return notFound();
    const filename = path.basename(String(row.file));
    const type = HERO_DASHBOARD_TYPES[path.extname(filename).toLowerCase()];
    if (!type) return notFound();
    const file = path.join(mediaDir, filename);
    const opened = documentGuard.openDocument(file, mediaDir);
    if (opened.error) return opened.status === 404 ? notFound() : res.status(500).json({ error: 'UNAVAILABLE' });
    // Four decimals, as plain digits: the stored value is whatever the organizer dragged to (0.4583333333333333), and the gateway and
    // the control plane accept at most six decimals and no exponent, so an unrounded number would be dropped on the way, silently.
    const focal = (value, fallback) => (Number.isFinite(Number(value)) ? Number(Math.max(0, Math.min(1, Number(value))).toFixed(4)) : fallback);
    const headers = ['Content-Type', 'Cache-Control', 'X-Content-Type-Options', 'X-Hero-Focal-X', 'X-Hero-Focal-Y'];
    try {
      res.setHeader('Content-Type', type);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('X-Hero-Focal-X', String(focal(row.fx, 0.5)));
      res.setHeader('X-Hero-Focal-Y', String(focal(row.fy, 0.45)));
    } catch (error) {
      try { fs.closeSync(opened.fd); } catch { /* already closed */ }
      throw error;
    }
    return documentGuard.streamDocument(res, opened.fd, file, headers);
  });

  // The photo the trip site itself shows as its hero, for the dashboard's header when no hero was UPLOADED
  // (docs/specs/sprint-9/x-dashboard-user-pages.md, S2b, AC-6b). The photo is named in the trip's own config (an https address that
  // provisioning picked from an open source); this route says WHICH one, as a string, and nothing else: neither this site nor the
  // control plane nor the gateway fetches it, the organizer's browser does. The config read is the one the site serves from (cfg()),
  // and only these fields: meta.homePhoto, phases[0].hero.photo, meta.mapPhoto, then the other phases' hero.photo, in the order the
  // site's own hero picks them. A candidate that is not a plain public https address is SKIPPED (a site-relative path included: this
  // slice does not serve one), and the next is tried. The same exchange-key gate as the hero route above.
  app.get('/api/internal/control-plane/hero-source', internal, (_req, res) => {
    // Read through the allow-list (shared/config-visibility.js), never the raw config: a photo field that /api/config would not
    // serve to a member is not a candidate here either, today or after the list changes (boundary review of #754, F2).
    const config = publicConfig(cfg());
    const phases = Array.isArray(config?.phases) ? config.phases : [];
    const candidates = [config?.meta?.homePhoto, phases[0]?.hero?.photo, config?.meta?.mapPhoto, ...phases.slice(1).map((phase) => phase?.hero?.photo)];
    for (const candidate of candidates) {
      const url = publicHeroUrl(typeof candidate === 'string' ? candidate.trim() : candidate, true);
      if (url) { res.setHeader('Cache-Control', 'no-store'); return res.json({ url }); }
    }
    return res.status(404).json({ error: 'NOT_FOUND' });
  });

  app.get('/api/itinerary/active', authRequired, (req, res) => {
    const rows = activeRows(db);
    if (!rows) return res.status(404).json({ error: 'itinerary_not_ready' });
    // The ETag is over the payload, so a stop edit — which changes the lodging
    // served, not the plan revision — is a new ETag, never a 304.
    let payload = serializeItinerary(db, rows, { config: hotelPlaces ? hotelPlaces.hydrateConfig(cfg()) : cfg(), hotelPlaces, includeAuthor: mayKnowAuthor(req) });
    const marks = recentChangeMarks();
    if (marks) payload = { ...payload, items: payload.items.map((item) => withRecentChange(item, marks)) };
    // "The trip file changed this item" (#382) is the organizer's to see; a member's payload is byte-for-byte what it was.
    if (isOrganizer && isOrganizer(req)) payload = withPlanConflicts(db, withSeedFlags(db, payload), rows);
    const etag = etagForPayload(payload);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('ETag', etag);
    if (req.headers['if-none-match'] === etag) return res.status(304).end();
    res.json(payload);
  });

  // "Keep both" (#550): the organizer accepts a same-time conflict between two plan items, e.g. a
  // different family staying at that place. The pair is recomputed here; the client names only the
  // other item, never the key. Organizer or agent only; not a revision.
  app.post('/api/itinerary/items/:item_uid/keep-both', organizerOrAgentRequired, (req, res) => {
    const withUid = req.body?.with;
    if (typeof withUid !== 'string' || !withUid) return res.status(400).json({ error: 'with is required (the other item uid)' });
    const rows = activeRows(db);
    if (!rows) return res.status(404).json({ error: 'itinerary_not_ready' });
    const uid = req.params.item_uid;
    if (!rows.items.some((item) => item.item_uid === uid) || !rows.items.some((item) => item.item_uid === withUid)) {
      return res.status(404).json({ error: 'not found' });
    }
    const conflict = (conflictsFor(db, rows.items).get(uid) || []).find((other) => other.item_uid === withUid);
    if (!conflict) return res.status(409).json({ error: 'no_conflict' });
    if (!conflict.accepted) {
      // A normal item update: the acceptance is written on BOTH items (keyed by the other's uid, with
      // the date and times it was accepted at) as a new revision, then projected into the Classic
      // rows, whose own rewrites carry it forward like any other item field.
      const mine = rows.items.find((item) => item.item_uid === uid);
      const theirs = rows.items.find((item) => item.item_uid === withUid);
      cloneWith(db, req.user.username, 'Organizer kept two same-time plan items', (next) => {
        next.items = next.items.map((item) => {
          const other = item.item_uid === uid ? theirs : item.item_uid === withUid ? mine : null;
          if (!other) return item;
          const kept = planConflicts.acknowledgements(item).filter((entry) => entry.uid !== other.item_uid);
          return { ...item, keep_both_with: keepBothText([...kept, planConflicts.acknowledgement(item, other)]) };
        });
      });
      updateLegacyFromActive(db);
    }
    res.json({ ok: true });
  });

  app.get('/api/itinerary/original', organizerOrAgentRequired, (_req, res) => {
    const state = getState(db);
    const rows = state ? getVersionRows(db, state.original_version_id) : null;
    if (!rows) return res.status(404).json({ error: 'itinerary_not_ready' });
    res.json(serializeItinerary(db, rows, { includeOriginal: true, includeAuthor: true }));
  });

  app.get('/api/itinerary/revisions', organizerOrAgentRequired, (_req, res) => {
    res.json(db.prepare('SELECT revision_id, kind, source_config_version, parent_revision_id, author, note, created_at FROM itinerary_plan_versions ORDER BY created_at DESC').all());
  });

  app.get('/api/itinerary/diff', organizerOrAgentRequired, (_req, res) => {
    const state = getState(db);
    const original = getVersionRows(db, state.original_version_id);
    const active = getVersionRows(db, state.active_version_id);
    res.json({
      original_revision: state.original_version_id,
      active_revision: state.active_version_id,
      changed_items: markProvenance(db, { items: active.items }).items.filter((item) => item.provenance.status !== 'original'),
      day_count_delta: active.days.length - original.days.length,
      item_count_delta: active.items.length - original.items.length,
    });
  });

  // Optional optimistic concurrency for Modern editors. Legacy callers keep
  // their existing contract. The check and synchronous SQLite write execute
  // in the same request turn, with no asynchronous gap.
  function itineraryRevisionMatches(req, res, next) {
    const expected = req.headers['if-match'];
    if (expected && expected !== getState(db)?.active_version_id) {
      return res.status(409).json({ error: 'itinerary_changed_reload_before_retry' });
    }
    next();
  }

  app.patch('/api/itinerary/days', organizerOrAgentRequired, itineraryRevisionMatches, (req, res) => {
    const { phase_id, date, label_he, label_en } = req.body || {};
    if (phase_id && !isCalendarDay(date)) return res.status(400).json({ error: 'invalid_day', field: 'date', detail: CALENDAR_DAY_DETAIL });
    if (!phase_id || typeof label_he !== 'string' || typeof label_en !== 'string') return res.status(400).json({ error: 'invalid_day' });
    const phase = cfg().phases?.find(phase => phase.id === phase_id);
    const start = phase?.dates?.start || phase?.start;
    const end = phase?.dates?.end || phase?.end || start;
    const existing = activeRows(db)?.days.some(day => day.phase_id === phase_id && day.date === date);
    // Calendar-only days become persisted only when the organizer gives them a title.
    if (!existing && !(start && end && date >= start && date <= end)) return res.status(404).json({ error: 'day_not_found' });
    const revision = cloneWith(db, req.user.username, 'Organizer changed day title', rows => {
      let day = rows.days.find(day => day.phase_id === phase_id && day.date === date);
      if (!day) {
        day = { phase_id, date, label_he: null, label_en: null, ...dayContextForPhase(phase, date), sort_order: rows.days.length };
        rows.days.push(day);
      }
      day.label_he = label_he.trim() || null;
      day.label_en = label_en.trim() || null;
    });
    updateLegacyFromActive(db);
    res.json({ revision });
  });

  app.post('/api/itinerary/items', organizerOrAgentRequired, itineraryRevisionMatches, (req, res) => {
    const body = req.body || {};
    const bad = requireFields(body, ['phase_id', 'date', 'text_he']);
    if (bad) return res.status(400).json({ error: bad });
    if (!isCalendarDay(body.date)) return res.status(400).json({ error: 'date must be YYYY-MM-DD', field: 'date', detail: CALENDAR_DAY_DETAIL });
    // A phase id no route can reach would file the item where nothing shows it.
    if (!isKnownPhase(body.phase_id)) return res.status(400).json({ error: 'unknown phase' });
    const uid = revisionId('item');
    const nextId = cloneWith(db, req.user.username, 'Organizer added itinerary item', (rows) => {
      if (!rows.days.some((day) => day.phase_id === body.phase_id && day.date === body.date)) {
        rows.days.push({ phase_id: body.phase_id, date: body.date, label_he: null, label_en: null, lodging_context: null, pickup_context: null, sort_order: rows.days.length });
      }
      rows.items.push({
        item_uid: uid,
        phase_id: body.phase_id,
        date: body.date,
        time: normalizeTime(body.time),
        time_sort: planTimeSort(body.time),
        item_type: normalizeType(body.item_type),
        text_he: body.text_he.trim(),
        text_en: typeof body.text_en === 'string' ? body.text_en.trim() || null : null,
        location_url: typeof body.location_url === 'string' ? body.location_url || null : null,
        waze_url: null,
        website_url: null,
        ticket_url: null,
        booking_id: body.booking_id == null || (typeof body.booking_id === 'string' && body.booking_id.trim() === '') ? null : Number.isInteger(Number(body.booking_id)) ? Number(body.booking_id) : null,
        confirmation_state: normalizeConfirmation(body.confirmation_state),
        duration_minutes: Number.isFinite(Number(body.duration_minutes)) ? Number(body.duration_minutes) : null,
        sort_order: rows.items.length + 1,
        source_ref: uid,
        created_by: req.user.username,
        extra_links: null,
      });
    });
    updateLegacyFromActive(db);
    const enrichment = requestItemEnrichment?.(uid) || { configured: false, queued: false };
    res.status(201).json({ revision: nextId, item_uid: uid, enrichment });
  });

  app.patch('/api/itinerary/items/:item_uid', organizerOrAgentRequired, itineraryRevisionMatches, (req, res) => {
    const uid = req.params.item_uid;
    const body = req.body || {};
    for (const field of ['phase_id', 'date', 'text_he']) {
      if (body[field] !== undefined && (typeof body[field] !== 'string' || !body[field].trim())) {
        return res.status(400).json({ error: `${field} must not be empty` });
      }
    }
    if (body.date !== undefined && !isCalendarDay(body.date)) return res.status(400).json({ error: 'date must be YYYY-MM-DD', field: 'date', detail: CALENDAR_DAY_DETAIL });
    // Accepted since the PATCH existed, never checked: a typo moved the item to
    // a phase no route can reach (run notes F6). Checked against the trip as it
    // is now — an added stop is a valid target, an unknown string is not.
    if (body.phase_id !== undefined && !isKnownPhase(body.phase_id.trim())) return res.status(400).json({ error: 'unknown phase' });
    let touched = false;
    let titleChanged = false;
    const nextId = cloneWith(db, req.user.username, 'Organizer edited itinerary item', (rows) => {
      // A move needs somewhere to land. rows.days is what drives Modern's day
      // picker, so changing an item's date or phase without creating the
      // destination day returned 200 and then hid the item entirely.
      const landed = [];
      rows.items = rows.items.map((item) => {
        if (item.item_uid !== uid) return item;
        touched = true;
        const next = { ...item };
        for (const field of ['phase_id', 'date', 'text_he', 'text_en', 'location_url']) {
          if (body[field] !== undefined) next[field] = typeof body[field] === 'string' ? body[field].trim() || null : null;
        }
        if (body.time !== undefined) {
          next.time = normalizeTime(body.time);
          next.time_sort = planTimeSort(body.time);
        }
        if (body.item_type !== undefined) next.item_type = normalizeType(body.item_type);
        if (body.confirmation_state !== undefined) next.confirmation_state = normalizeConfirmation(body.confirmation_state);
        if (body.duration_minutes !== undefined) next.duration_minutes = Number.isFinite(Number(body.duration_minutes)) ? Number(body.duration_minutes) : null;
        titleChanged = body.text_he !== undefined && next.text_he !== item.text_he;
        if (titleChanged) {
          const legacy = db.prepare('SELECT enrichment_values FROM phase_plan_items WHERE itinerary_item_uid = ?').get(uid);
          const generated = readJson(legacy?.enrichment_values, {});
          // The form submits unchanged companion fields too. Clear only values
          // still equal to our generated output; preserve deliberate edits.
          for (const key of ['text_en', 'location_url', 'waze_url', 'website_url', 'ticket_url', 'booking_id']) {
            if (Object.hasOwn(generated, key) && next[key] === generated[key]) next[key] = null;
          }
        }
        if (next.phase_id !== item.phase_id || next.date !== item.date) landed.push(next);
        return next;
      });
      for (const item of landed) {
        if (!item.date || rows.days.some((day) => day.phase_id === item.phase_id && day.date === item.date)) continue;
        rows.days.push({ phase_id: item.phase_id, date: item.date, label_he: null, label_en: null, lodging_context: null, pickup_context: null, sort_order: rows.days.length });
      }
    });
    if (!touched) return res.status(404).json({ error: 'not found' });
    updateLegacyFromActive(db);
    const enrichment = body.text_he !== undefined
      ? requestItemEnrichment?.(uid, { titleChanged }) || { configured: false, queued: false }
      : undefined;
    res.json({ revision: nextId, item_uid: uid, ...(enrichment ? { enrichment } : {}) });
  });

  app.delete('/api/itinerary/items/:item_uid', organizerOrAgentRequired, itineraryRevisionMatches, (req, res) => {
    const uid = req.params.item_uid;
    let touched = false;
    const nextId = cloneWith(db, req.user.username, 'Organizer removed itinerary item', (rows) => {
      const before = rows.items.length;
      rows.items = rows.items.filter((item) => item.item_uid !== uid);
      touched = rows.items.length !== before;
    });
    if (!touched) return res.status(404).json({ error: 'not found' });
    updateLegacyFromActive(db);
    res.json({ ok: true, revision: nextId });
  });

  app.post('/api/itinerary/swap-days', organizerOrAgentRequired, itineraryRevisionMatches, (req, res) => {
    const { phase_id, date_a, date_b } = req.body || {};
    if (phase_id) {
      for (const [field, value] of [['date_a', date_a], ['date_b', date_b]]) {
        if (!isCalendarDay(value)) return res.status(400).json({ error: 'phase_id, date_a and date_b are required', field, detail: CALENDAR_DAY_DETAIL });
      }
    }
    if (!phase_id || date_a === date_b) {
      return res.status(400).json({ error: 'phase_id, date_a and date_b are required' });
    }
    const nextId = cloneWith(db, req.user.username, 'Organizer swapped itinerary days', (rows) => {
      for (const item of rows.items) {
        if (item.phase_id !== phase_id) continue;
        if (item.date === date_a) item.date = date_b;
        else if (item.date === date_b) item.date = date_a;
      }
      for (const day of rows.days) {
        if (day.phase_id !== phase_id) continue;
        if (day.date === date_a) day.date = date_b;
        else if (day.date === date_b) day.date = date_a;
      }
    });
    updateLegacyFromActive(db);
    res.json({ revision: nextId });
  });

  // A whole day — its items and its headline — moves to another stop, in one
  // revision. swap-days swaps two dates inside ONE phase; this is the move
  // across stops that did not exist (run notes F6). Both stops are queued for
  // wording review in the same transaction: "tomorrow we drive to Colmar" is
  // wrong once the day belongs to another stop.
  app.post('/api/itinerary/move-day', organizerOrAgentRequired, itineraryRevisionMatches, (req, res) => {
    const body = req.body || {};
    const { from_phase_id: from, to_phase_id: to, date } = body;
    if (!isCalendarDay(date)) return res.status(400).json({ error: 'invalid_date', field: 'date', detail: CALENDAR_DAY_DETAIL });
    if (!isKnownPhase(from)) return res.status(400).json({ error: 'unknown_phase', field: 'from_phase_id' });
    // The target must be a real stop: a computed open-days phase is not a
    // place a day can be assigned to.
    if (!isKnownStop(to)) return res.status(400).json({ error: 'unknown_stop', field: 'to_phase_id' });
    if (from === to) return res.status(400).json({ error: 'same_phase' });
    if (body.headline !== undefined && !['keep_target', 'take_source'].includes(body.headline)) {
      return res.status(400).json({ error: 'invalid_headline', detail: 'headline is "keep_target" or "take_source"' });
    }
    const rows = activeRows(db);
    const hasItems = rows.items.some(item => item.phase_id === from && item.date === date);
    const src = rows.days.find(day => day.phase_id === from && day.date === date);
    if (!hasItems && !src) return res.status(404).json({ error: 'day_not_found' });
    const dst = rows.days.find(day => day.phase_id === to && day.date === date);
    if ((src?.label_he || src?.label_en) && (dst?.label_he || dst?.label_en) && !body.headline) {
      return res.status(409).json({
        error: 'target_day_has_headline',
        source: { label_he: src.label_he, label_en: src.label_en },
        target: { label_he: dst.label_he, label_en: dst.label_en },
        detail: 'resend with headline: "keep_target" or "take_source"',
      });
    }
    const target = (cfg().phases || []).find(phase => phase?.id === to);
    let moved;
    let revision;
    db.transaction(() => {
      // Adopt Classic-written rows first, as restore-original does: the
      // projection below only re-files rows it can identify.
      updateLegacyFromActive(db);
      revision = cloneWith(db, req.user.username, `Moved ${date} from ${from} to ${to}`, (next) => {
        moved = moveDayRows(next, { from, to, date, lodging: dayContextForPhase(target, date), headline: body.headline });
      });
      updateLegacyFromActive(db);
      onPhasesReshuffled?.([from, to]);
    })();
    const configured = Boolean(reviewConfigured?.());
    res.json({
      revision, phase_id: to, date, moved,
      review: {
        status: configured ? 'queued' : 'unavailable', scope: 'phases', phases: [from, to],
        detail: configured
          ? 'Descriptions mentioning a day may now be wrong. Re-read both stops\' plans shortly.'
          : 'No reviewer configured — descriptions were not checked for stale day references.',
      },
    });
  });

  app.post('/api/itinerary/restore-original', organizerOrAgentRequired, itineraryRevisionMatches, (req, res) => {
    const saved = getVersionRows(db, getState(db).original_version_id);
    // Adopt Classic-written rows first: the projection below only deletes rows it can identify.
    updateLegacyFromActive(db);
    const nextId = cloneWith(db, req.user.username, 'Restored the saved plan', (rows) => {
      Object.assign(rows, toWritableRows(saved));
    });
    updateLegacyFromActive(db);
    res.json({ revision: nextId });
  });

  app.post('/api/agent/daily-message', organizerOrAgentRequired, (req, res) => {
    const { date, he, en } = req.body || {};
    if (date !== localClock(db, cfg()).date) return res.status(409).json({ error: 'message_date_must_match_today' });
    if (![he, en].every(value => typeof value === 'string' && value.trim().length > 0 && value.trim().length <= 280)) {
      return res.status(400).json({ error: 'he_and_en_required_max_280_characters' });
    }
    db.prepare('INSERT INTO trip_daily_messages (date, he, en) VALUES (?, ?, ?) ON CONFLICT(date) DO UPDATE SET he = excluded.he, en = excluded.en')
      .run(date, he.trim(), en.trim());
    res.json(db.prepare('SELECT date, he, en FROM trip_daily_messages WHERE date = ?').get(date));
  });

  app.get('/api/today', authRequired, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const context = buildTodayContext(db, cfg(), { hotelPlaces, includeAuthor: mayKnowAuthor(req) });
    const marks = recentChangeMarks();
    if (!marks) return res.json(context);
    res.json({
      ...context,
      current: withRecentChange(context.current, marks),
      next: withRecentChange(context.next, marks),
      events: context.events.map((item) => withRecentChange(item, marks)),
    });
  });

  app.get('/api/confirmations/summary', authRequired, (_req, res) => {
    res.json({ items: confirmationSummary(db) });
  });

  // Flight status watch (docs/specs/sprint-9/x-flight-status-watch.md). With the switch off every line below is inert and the
  // route answers as it always did. With it on, ONE function observes (the watcher's and this route's), so a page open never
  // swallows a change.
  const flightWatch = createFlightWatch({ db, fetchImpl, featureOn: (name) => (typeof featureOn === 'function' ? featureOn(name) : false) });
  if (flightWatch.on()) {
    const timer = setInterval(() => { flightWatch.tick().catch(() => {}); }, 60_000);
    timer.unref();
  }

  app.get('/api/operations/flights', authRequired, async (_req, res) => {
    const flights = flightWatch.approvedFlights();
    const statuses = [];
    if (!flightWatch.on()) {
      for (const booking of flights) statuses.push(await flightStatus(db, fetchImpl, booking));
      return res.json({ provider: 'flightaware', statuses });
    }
    const groups = flightWatch.groups(flights);
    await Promise.all([...groups.values()].map((g) => flightWatch.observe(g)));
    const served = flightWatch.served(flights);
    for (const booking of flights) {
      const facts = { id: booking.id, name: booking.name, date_from: booking.date_from, date_to: booking.date_to, confirmation: booking.confirmation || null, conf_file: booking.conf_file || null, identifier: null };
      const hit = [...served.values()].find((v) => v.group.bookings.some((b) => b.id === booking.id));
      if (!hit) { statuses.push({ facts, source: 'stored_booking', status: null, stale: false, changes: [] }); continue; }
      statuses.push({ facts: { ...facts, identifier: hit.group.ident }, ...hit.entry });
    }
    res.json({ provider: 'flightaware', statuses });
  });

  // What the control plane reads, once a minute, to decide whether the group has flight news (behind internal(), like plan-changes).
  if (typeof internal === 'function') {
    app.get('/api/internal/control-plane/flight-changes', internal, (req, res) => {
      const raw = typeof req.query.since === 'string' ? req.query.since : null;
      if (raw !== null && !/^\d{1,12}$/.test(raw)) return res.status(400).json({ error: 'INVALID_SINCE' });
      const config = getConfig ? getConfig() : cfg();
      const clock = localClock(db, config);
      const language = config.agent?.default_language || config.meta?.defaultLang || 'he';
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        ...flightWatch.changesSince(raw === null ? null : Number(raw)),
        flight_status_check: flightWatch.readFlag('flight_status_check'),
        flight_group_report: flightWatch.readFlag('flight_group_report'),
        flight_gate_report: flightWatch.readFlag('flight_gate_report'),
        time_zone: clock.time_zone,
        language: language === 'he' ? 'he' : 'en',
        today: clock.date,
        now_local: minutesToHHMM(clock.minutes),
      });
    });

    // The shared flight service (docs/specs/sprint-9/x-flight-status-service.md): what it is to look up, and what it found.
    app.get('/api/internal/control-plane/flight-watch/wanted', internal, (_req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.json({ flights: flightWatch.wanted() });
    });
    app.post('/api/internal/control-plane/flight-watch/observations', internal, (req, res) => {
      const body = req.body;
      if (!body || typeof body !== 'object' || Array.isArray(body)
        || typeof body.identifier !== 'string' || !/^[A-Z0-9]{2,3}\d{1,4}$/.test(body.identifier)
        || typeof body.date_from !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(body.date_from)
        || (body.flights !== undefined && !Array.isArray(body.flights))) return res.status(400).json({ error: 'INVALID_REQUEST' });
      const result = flightWatch.ingest(body);
      if (!result.ok) return res.status(404).json({ error: result.code });
      res.setHeader('Cache-Control', 'no-store');
      res.json({ ok: true, recorded: result.recorded });
    });
  }

  app.get('/api/operations/weather', authRequired, async (req, res) => {
    const result = await weatherObservation(db, fetchImpl, req.query || {});
    if (result.error) return res.status(400).json({ error: result.error });
    res.json(result);
  });

  app.get('/api/hermes/status', authRequired, (_req, res) => {
    const issues = db.prepare("SELECT COUNT(*) AS count FROM trip_quality_issues WHERE status = 'open'").get().count;
    res.json({
      // authRequired: every member reads this. The name comes through the same
      // allow-list as GET /api/config (#172); `profile` is not served at all —
      // it is an internal Hermes identifier (the `hermes:<profile>` shape #156
      // was about), no client reads it, and no producer writes it.
      identity: {
        name: projectAgent(cfg().agent)?.name || 'Hermes',
      },
      available: Boolean(process.env.HERMES_URL || process.env.HERMES_API_KEY),
      ask_in_telegram: Boolean(process.env.TELEGRAM_BOT_USERNAME),
      telegram_username: process.env.TELEGRAM_BOT_USERNAME || null,
      verification_freshness: {
        open_issues: issues,
        checked_at: nowIso(),
      },
    });
  });

  app.get('/api/issues', organizerOrAgentRequired, (_req, res) => {
    recomputeQualityIssues(db);
    res.json(db.prepare('SELECT * FROM trip_quality_issues ORDER BY status ASC, created_at DESC').all());
  });

  app.post('/api/issues/report', authRequired, (req, res) => {
    const body = req.body || {};
    if (typeof body.title !== 'string' || !body.title.trim()) return res.status(400).json({ error: 'title required' });
    const id = upsertIssue(db, {
      source: 'user',
      severity: ['info', 'warning', 'critical'].includes(body.severity) ? body.severity : 'warning',
      phase_id: body.phase_id,
      date: body.date,
      item_uid: body.item_uid,
      title: body.title.trim(),
      detail: typeof body.detail === 'string' ? body.detail.slice(0, 1000) : null,
      created_by: req.user.username,
    });
    res.status(201).json({ id });
  });

  app.patch('/api/issues/:id', organizerOrAgentRequired, (req, res) => {
    const status = ['open', 'resolved', 'ignored'].includes(req.body?.status) ? req.body.status : null;
    if (!status) return res.status(400).json({ error: 'status must be open, resolved or ignored' });
    db.prepare("UPDATE trip_quality_issues SET status = ?, resolved_by = ?, resolved_at = CASE WHEN ? IN ('resolved','ignored') THEN datetime('now') ELSE NULL END, resolution_note = ?, updated_at = datetime('now') WHERE id = ?")
      .run(status, req.user.username, status, req.body?.resolution_note || null, req.params.id);
    res.json({ ok: true });
  });

  // ── Trip moments ────────────────────────────────────────────────────────────
  // A moment carries one or more photos (photo_ids, in order; photo_id stays the first, for old readers) and says where it came
  // from (source). Who sees what is unchanged: everyone sees published moments, and a person sees their own drafts.
  // Where a moment came from. `chat` is the companion's (the agent key's) alone: it writes in the name of a participant, and what
  // it writes may quote other people. A member's own moment is `site` (the site's composer) or `connector` (their own Claude or
  // ChatGPT, their own words). Provenance is what the publishing rule below turns on, so a member cannot claim `chat`.
  const MOMENT_SOURCES = new Set(['site', 'chat', 'connector']);
  const MEMBER_MOMENT_SOURCES = new Set(['site', 'connector']);
  const AGENT_MOMENT_SOURCES = new Set(['chat']);
  const MAX_MOMENT_PHOTOS = 20;
  const PHOTO_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
  const momentOut = (row) => {
    if (!row) return row;
    let ids = [];
    try { const parsed = JSON.parse(row.photo_ids); if (Array.isArray(parsed)) ids = parsed.filter((id) => typeof id === 'string'); } catch { /* none stored */ }
    // A moment from before photo_ids has only photo_id: it is one photo.
    if (!ids.length && row.photo_id) ids = [row.photo_id];
    return { ...row, photo_ids: ids, photo_id: ids[0] || null, source: MOMENT_SOURCES.has(row.source) ? row.source : 'site' };
  };
  // Returns { ids } (possibly empty), or { error } for a shape the site does not store.
  const readPhotoIds = (value) => {
    if (value === undefined || value === null) return { ids: [] };
    if (!Array.isArray(value) || value.length > MAX_MOMENT_PHOTOS) return { error: `photo_ids must be a list of at most ${MAX_MOMENT_PHOTOS} photo ids` };
    if (!value.every((id) => typeof id === 'string' && PHOTO_ID_RE.test(id))) return { error: 'photo_ids must be photo ids (letters, digits, - and _)' };
    return { ids: [...new Set(value)] };
  };
  const isParticipantUser = (username) => {
    try { return Boolean(db.prepare('SELECT 1 FROM users WHERE username = ? AND removed_at IS NULL').get(username)); } catch { return false; }
  };
  // An organizer or the agent key: who may publish what the companion wrote, and edit it once it is out.
  const isStaff = (req) => {
    const { agent } = cfg();
    const organizers = Array.isArray(agent?.organizers) ? agent.organizers : [agent?.organizer].filter(Boolean);
    return organizers.includes(req.user.username) || Boolean(req.user.secondaryOrganizer) || Boolean(req.user.isAgent);
  };
  // #699 P2: a moment that is written, changed or deleted changes the story of the photos it names, so the photo library's copy of
  // each gets its description rewritten (server/photo-library.js). The callback never fails a moment write.
  const momentChanged = (...rows) => {
    if (typeof onMomentChanged !== 'function') return;
    // Only a PUBLISHED moment is ever part of a description, so a change that neither starts nor ends in `published` changes none.
    try { onMomentChanged([...new Set(rows.flatMap((row) => (row && row.visibility === 'published' ? momentOut(row).photo_ids : [])))]); } catch (error) {
      console.error(`moment -> photo library: ${error && error.code ? error.code : 'failed'}`);
    }
  };
  const mayChangeMoment = (req, row) => row.author === req.user.username || isStaff(req);
  // A moment the companion wrote (source `chat`) reaches the family only through an organizer (or the agent): its author, who
  // may be the member it was attributed to, cannot publish it, and cannot change it once it is published (it may quote others).
  // A member's own moment (site, connector, or from before sources existed) the author may still publish, as the site always allowed.
  const isChatMoment = (row) => row.source === 'chat';
  // The organizer's choice of what happens to a drafted moment, enforced for the agent key too (the companion obeys it, and the site
  // does not rely on that): in `organizer_draft` mode the agent cannot make a chat moment public, only an organizer can. In
  // `ask_in_chat` (the agent publishes after the chat says yes) and `publish` it may. Organizers are never limited by the mode. Only while
  // the trip has trip_moments_capture on: with it off there are no modes, and the agent behaves as before. An unreadable mode is
  // organizer_draft (tripSettings fails safe), so a damaged setting never lets the agent publish.
  // Keyed on the CALLER, not on a label the row carries: with the mode organizer_draft the agent key is refused any publish, a POST
  // or a PATCH, whatever source the moment has.
  const agentMayPublish = (req) => !req.user?.isAgent || !switchOn('trip_moments_capture') || tripSettings(db).moment_capture_mode !== 'organizer_draft';

  app.get('/api/moments', authRequired, (req, res) => {
    // Everyone sees published moments and their own drafts. An organizer or the agent key also sees the drafts that came from the
    // chat or a member's connector (the trip's `organizer_draft` mode is useless if no organizer can find them), and only while the
    // trip has `trip_moments_capture` on: a draft a member wrote on the site, or any draft on a trip without the feature, stays
    // theirs alone, exactly as before. The predicate is the one that lets organizers see booking drafts (`isOrganizer`); a caller
    // that passes none gets the member view.
    const staff = Boolean(isOrganizer && isOrganizer(req)) && switchOn('trip_moments_capture');
    const rows = db.prepare(
      "SELECT * FROM trip_moments WHERE visibility = 'published' OR author = ? OR (? = 1 AND source IN ('chat','connector')) ORDER BY COALESCE(date, created_at) DESC, created_at DESC"
    ).all(req.user.username, staff ? 1 : 0);
    res.json(rows.map(momentOut));
  });

  app.post('/api/moments', authRequired, (req, res) => {
    const body = req.body || {};
    if (typeof body.caption !== 'string' || !body.caption.trim()) return res.status(400).json({ error: 'caption required' });
    const photos = readPhotoIds(body.photo_ids);
    if (photos.error) return res.status(400).json({ error: photos.error });
    // Provenance is fixed by WHO writes: the agent key's moments are `chat`, always (it cannot relabel itself `site` or `connector` to
    // dodge the organizer review that `chat` carries), and a member's are `site` or `connector`, never `chat`.
    const allowedSources = req.user.isAgent ? AGENT_MOMENT_SOURCES : MEMBER_MOMENT_SOURCES;
    if (body.source !== undefined && !allowedSources.has(body.source)) return res.status(400).json({ error: req.user.isAgent ? 'source must be "chat"' : 'source must be "site" or "connector"' });
    // `author` is the agent key's alone: the companion writes a moment in the name of the participant who said or sent it. A member
    // cannot write one in anyone's name (nor their own: the route already knows who they are), and a name that is not a participant
    // is refused, so the field can never mint an author the site has no person for.
    // Only while the trip has trip_moments_capture on; with it off the field is not part of the API and the moment is the caller's, as before.
    let author = req.user.username;
    if (body.author !== undefined && (!req.user.isAgent || switchOn('trip_moments_capture'))) {
      if (!req.user.isAgent) return res.status(403).json({ error: 'author_agent_only' });
      if (typeof body.author !== 'string' || !isParticipantUser(body.author)) return res.status(400).json({ error: 'author must be a participant username' });
      author = body.author;
    }
    // photo_id (the old single photo) still works; it becomes the only entry when photo_ids is not given.
    let ids = photos.ids;
    if (!ids.length && typeof body.photo_id === 'string' && body.photo_id) {
      const one = readPhotoIds([body.photo_id]);
      if (one.error) return res.status(400).json({ error: 'photo_id must be a photo id' });
      ids = one.ids;
    }
    const id = revisionId('moment');
    const visibility = body.visibility === 'published' ? 'published' : 'draft';
    const sourceOut = body.source || (req.user.isAgent ? 'chat' : 'site');
    if (visibility === 'published' && !agentMayPublish(req)) return res.status(403).json({ error: 'organizer_review_required' });
    db.prepare(
      'INSERT INTO trip_moments (id,date,phase_id,item_uid,author,caption,body,photo_id,photo_ids,source,visibility) VALUES (?,?,?,?,?,?,?,?,?,?,?)'
    ).run(id, body.date || null, body.phase_id || null, body.item_uid || null, author, body.caption.trim(), body.body || null, ids[0] || null, JSON.stringify(ids), sourceOut, visibility);
    const created = db.prepare('SELECT * FROM trip_moments WHERE id = ?').get(id);
    momentChanged(created);
    res.status(201).json(momentOut(created));
  });

  app.patch('/api/moments/:id', authRequired, (req, res) => {
    const row = db.prepare('SELECT * FROM trip_moments WHERE id = ?').get(req.params.id);
    if (!row) return res.status(404).json({ error: 'not found' });
    if (!mayChangeMoment(req, row)) return res.status(403).json({ error: 'forbidden' });
    // The organizer review of what the companion wrote: its author may neither publish it nor change it once it is out.
    if (isChatMoment(row) && !isStaff(req) && (req.body?.visibility === 'published' || row.visibility === 'published')) {
      return res.status(403).json({ error: 'organizer_review_required' });
    }
    if (row.visibility !== 'published' && req.body?.visibility === 'published' && !agentMayPublish(req)) {
      return res.status(403).json({ error: 'organizer_review_required' });
    }
    const photos = req.body?.photo_ids !== undefined ? readPhotoIds(req.body.photo_ids) : null;
    if (photos?.error) return res.status(400).json({ error: photos.error });
    db.prepare("UPDATE trip_moments SET caption = COALESCE(?, caption), body = COALESCE(?, body), visibility = COALESCE(?, visibility), photo_ids = COALESCE(?, photo_ids), photo_id = CASE WHEN ? THEN ? ELSE photo_id END, updated_at = datetime('now') WHERE id = ?")
      .run(req.body?.caption ?? null, req.body?.body ?? null, ['draft', 'published'].includes(req.body?.visibility) ? req.body.visibility : null,
        photos ? JSON.stringify(photos.ids) : null, photos ? 1 : 0, photos ? (photos.ids[0] || null) : null, req.params.id);
    const changed = db.prepare('SELECT * FROM trip_moments WHERE id = ?').get(req.params.id);
    momentChanged(row, changed);
    res.json(momentOut(changed));
  });

  app.delete('/api/moments/:id', authRequired, (req, res) => {
    const row = db.prepare('SELECT * FROM trip_moments WHERE id = ?').get(req.params.id);
    if (!row) return res.status(404).json({ error: 'not found' });
    if (!mayChangeMoment(req, row)) return res.status(403).json({ error: 'forbidden' });
    db.prepare('DELETE FROM trip_moments WHERE id = ?').run(req.params.id);
    momentChanged(row);
    res.json({ ok: true });
  });
}

function create(options) {
  const { db, config, raw, mediaDir } = options;
  if (!fs.existsSync(mediaDir)) fs.mkdirSync(mediaDir, { recursive: true });
  schema(db);
  seedState(db, config, raw);
  recomputeQualityIssues(db);
  return {
    registerRoutes: (app, middlewares) => registerRoutes({ ...options, app, ...middlewares }),
    syncFromLegacy: (author) => syncFromLegacy(db, raw, author),
    applyItemEnrichment: (legacy, fields) => applyItemEnrichment(db, legacy, fields),
    updateLegacyFromActive: () => updateLegacyFromActive(db),
    importPlanOnce: (promoteFromConfig) => importPlanOnce(db, promoteFromConfig),
    // #382: update the config-imported plan items nobody edited to what the config now says, in ONE
    // new revision, and flag the ones a person edited. importPlanOnce keeps its latch for ADDING
    // items (a deleted item stays deleted); this never adds and never deletes.
    reconcileConfigItems: (items, { mode = 'apply' } = {}) => {
      const result = seedReconcile.reconcilePlanItems(db, items, { mode });
      if (mode === 'apply' && result.changed) syncFromLegacy(db, raw, 'config-reconcile');
      return result.report;
    },
    setRestorePoint: (author) => setRestorePoint(db, author),
    uiSettings: () => uiSettings(db, options.effectiveLogo),
    // For server/trip-structure.js: read the active plan, and change it the
    // way every Modern write does — a new immutable revision, projected into
    // the Classic tables (adopting Classic-written rows first). Callers run
    // it inside their own transaction when it is one half of a larger write.
    activeRows: () => activeRows(db),
    activeRevision: () => getState(db)?.active_version_id ?? null,
    applyChange: (author, note, transform) => {
      let id;
      db.transaction(() => {
        updateLegacyFromActive(db);
        id = cloneWith(db, author, note, transform);
        updateLegacyFromActive(db);
      })();
      return id;
    },
    dayContext: (rawPhase, date) => dayContextForPhase(rawPhase, date),
    // Part B of trip photos and moments (the relay's internal photo routes, server/server.js). The settings as stored, the day a
    // moment in time falls on in the trip's own zone, the stop whose dated range holds that day, and the once-only group notice.
    tripSettings: () => tripSettings(db),
    dayAt: (date) => localClock(db, options.getConfig ? options.getConfig() : config, date).date,
    stopOnDay: (day) => {
      const phases = (options.getConfig ? options.getConfig() : config).phases;
      const hit = (Array.isArray(phases) ? phases : []).find((phase) => { const r = stopRange(phase); return r && r.start <= day && day <= r.end; });
      return hit && typeof hit.id === 'string' ? hit.id : null;
    },
    autosaveNoticePending: () => db.prepare('SELECT photo_autosave_notified AS n FROM trip_settings WHERE id = 1').get()?.n === 0,
    ackAutosaveNotice: () => db.prepare('UPDATE trip_settings SET photo_autosave_notified = 1 WHERE id = 1').run(),
  };
}

module.exports = { create, isValidTimeZone, moveDayRows };
