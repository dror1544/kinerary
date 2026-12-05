// ── The site's half of "a photo library per user" (docs/specs/sprint-9/699-user-photo-library.md, S2) ───────────────────
// This module never calls a photo library and never holds a library credential. It keeps a QUEUE of what should reach the
// owner's library (a job per saved photo, per description change, per "best" mark), hands the oldest job to the control plane
// when the control plane asks through the runtime gateway, and records the answer. The control plane holds the credential,
// talks to Immich or Google Photos, and reports the true result back here (control-plane/api/src/photo-library-poller.ts).
//
//   POST .../control-plane/photo-library/claim    the control plane takes the oldest pending job (+ the photo's own bytes).
//   POST .../control-plane/photo-library/result   the control plane says how it ended.
//   PUT  /api/photos/:id/best                     a person's "best" mark (P3); organizer or the agent key.
//   GET  /api/photo-album                         the trip's photos in order with their stories, from this site's data alone.
//
// Everything is behind the trip's feature switch `photo_library`. With it off nothing here creates a job or hands one out, and the
// site's own IMMICH_* path runs exactly as before (AC-8); with it on, that path does not run (one upload, never two).
//
// A job: pending -> sending -> done | failed | skipped. sending older than 10 min -> pending again (the answer was lost), at most
// three attempts, then failed. A failed attempt with attempts left goes back to pending after a short, growing wait. Nothing
// loops: every transition is a bounded one. P1: no job ever asks for a delete; a photo deleted on the site only marks its job rows
// `removed_from_trip`.

const fs = require('node:fs');
const path = require('node:path');
const { randomBytes, createHash } = require('node:crypto');

const SWITCH = 'photo_library';
const MAX_PHOTO_BYTES = 20 * 1024 * 1024; // AC-22 sends the stored original; a larger one is recorded failed `too_large`
const SENDING_TIMEOUT = '-10 minutes';
const MAX_ATTEMPTS = 3;
const MAX_DESCRIPTION = 4000;
const MAX_NAME = 200;
const MAX_REF = 128;
const MAX_SHARE_URL = 500;
const CLAIM_TOKEN = /^[0-9a-f]{24}$/;
const REASON = /^[A-Za-z0-9_.:-]{1,64}$/;
const REPORTABLE = new Set(['done', 'failed', 'skipped']);
const OPS = new Set(['upload', 'update', 'best']);
const CONTENT_TYPES = Object.freeze({
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp',
  '.heic': 'image/heic', '.heif': 'image/heif',
});
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

function schema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS photo_library_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      photo_id TEXT NOT NULL,
      photo_seq INTEGER NOT NULL,
      op TEXT NOT NULL CHECK (op IN ('upload','update','best')),
      phase_id TEXT,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sending','done','failed','skipped')),
      attempt INTEGER NOT NULL DEFAULT 0,
      claim_token TEXT,
      claimed_at TEXT,
      retry_after TEXT,
      library_ref TEXT,
      detail TEXT,
      removed_from_trip INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      finished_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_photo_library_jobs_status ON photo_library_jobs(status, id);
    CREATE INDEX IF NOT EXISTS idx_photo_library_jobs_photo ON photo_library_jobs(photo_id);
    CREATE TABLE IF NOT EXISTS photo_library_albums (
      phase_id TEXT PRIMARY KEY,
      album_ref TEXT,
      share_url TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
}

// A line of text for a library's description or file name: one line, no control character, no secret this process holds. A newline in
// a caption or a moment would otherwise let its writer start a line of their own, such as a forged "Photo by", so every field is
// collapsed to a single line. Bidirectional controls and C1 controls go too, the same set control-plane/api/src/relay/photo-copy.ts
// strips from chat text (that module is TypeScript in another package, so the set is copied here, not imported). Raw markup stays as
// text: the library renders it and escaping is its job.
const CONTROLS = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
function cleaner(secrets) {
  const known = (secrets || []).filter((value) => typeof value === 'string' && value.length >= 8);
  return (value) => {
    if (typeof value !== 'string') return '';
    let text = value.replace(CONTROLS, ' ').replace(/\s+/g, ' ');
    for (const secret of known) text = text.split(secret).join('[removed]');
    return text.trim();
  };
}

// slice() by UTF-16 units can leave half a surrogate pair at the cut.
function cut(text, max) {
  if (text.length <= max) return text;
  let out = text.slice(0, max);
  const last = out.charCodeAt(out.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) out = out.slice(0, -1);
  return out;
}

function dateText(day) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(typeof day === 'string' ? day : '');
  if (!match || Number(match[2]) < 1 || Number(match[2]) > 12) return null;
  return `${Number(match[3])} ${MONTHS[Number(match[2]) - 1]} ${match[1]}`;
}

/**
 * @param {object} o
 * @param {import('better-sqlite3').Database} o.db
 * @param {(name: string) => boolean} o.featureOn  server.js's `featureOn`
 * @param {string} o.uploadsDir                    where the stored originals are
 * @param {Function} [o.photoBytes]                ({ owner, bytes }) -> the bytes to send, or null when they cannot be sent safely
 * @param {() => object} o.getConfig               the trip as it is now (phases, for the place name and the order)
 * @param {(phaseId: string) => string|null} o.albumName   the site's own phase album name (`sectionName`)
 * @param {() => string} o.tripName
 * @param {(date: Date) => string} o.dayAt         the trip's own calendar day for an instant
 * @param {(username: string) => string|null} o.authorName
 * @param {string[]} [o.secrets]                   values that must never reach a description
 */
function create({ db, featureOn, uploadsDir, getConfig, albumName, tripName, dayAt, authorName, secrets = [], photoBytes = ({ bytes }) => bytes }) {
  schema(db);
  const clean = cleaner(secrets);
  const on = () => featureOn(SWITCH) === true;

  // ── The queue ─────────────────────────────────────────────────────────────────────────────────────────────────────────
  const seqOf = db.prepare('SELECT photo_seq AS seq FROM photo_library_jobs WHERE photo_id = ? ORDER BY id LIMIT 1');
  const nextSeq = db.prepare('SELECT COALESCE(MAX(photo_seq), 0) + 1 AS seq FROM photo_library_jobs');
  const insertJob = db.prepare('INSERT INTO photo_library_jobs (photo_id, photo_seq, op, phase_id) VALUES (?, ?, ?, ?)');
  const latestUpload = db.prepare("SELECT status FROM photo_library_jobs WHERE photo_id = ? AND op = 'upload' ORDER BY id DESC LIMIT 1");
  const pendingSame = db.prepare("SELECT 1 FROM photo_library_jobs WHERE photo_id = ? AND op = ? AND status = 'pending'");

  // The control plane's `photo_id` is an integer and the site's photo ids are strings. The integer is the site's own, fixed
  // when the photo's first job is written and kept on every job for it, so it survives the photo's deletion.
  const photoSeq = (photoId) => seqOf.get(photoId)?.seq ?? nextSeq.get().seq;

  /**
   * AC-11: ONE `upload` job for a photo just saved. Call it inside the transaction that inserts the photo, so a photo with no job
   * and a job with no photo cannot both exist. Returns the job id, or null with the switch off (no job is created: AC-8).
   */
  function enqueueUpload(photoId, phase) {
    if (!on()) return null;
    return insertJob.run(photoId, photoSeq(photoId), 'upload', phase || 'general').lastInsertRowid;
  }

  /**
   * A description change (`update`) or a "best" mark change (`best`) for a photo the library already has, or is about to have.
   * A photo whose upload never reached the library (it predates the switch, was too large, failed for good or was removed)
   * gets no follow-up: there is no asset to change. A pending upload already composes the description fresh, so an `update`
   * adds nothing; a pending job of the same kind is the one that will run, so none is added next to it.
   */
  function enqueueFollowUp(photoId, op, phase) {
    if (!on() || !OPS.has(op) || op === 'upload') return false;
    const upload = latestUpload.get(photoId);
    if (!upload || !['pending', 'sending', 'done'].includes(upload.status)) return false;
    if (op === 'update' && upload.status === 'pending') return false;
    if (pendingSame.get(photoId, op)) return false;
    insertJob.run(photoId, photoSeq(photoId), op, phase || 'general');
    return true;
  }

  /** A moment was written, changed or deleted: the photos it names (before and after) get their description rewritten. */
  function momentChanged(photoIds) {
    if (!on()) return;
    for (const id of new Set((Array.isArray(photoIds) ? photoIds : []).filter((value) => typeof value === 'string'))) {
      const photo = db.prepare('SELECT phase FROM photos WHERE id = ?').get(id);
      if (photo) enqueueFollowUp(id, 'update', photo.phase);
    }
  }

  /**
   * P1 / AC-13: the photo is deleted on the site. Its library copy stays; the job rows say so. A job that never ran has nothing
   * to send any more (the file goes with the photo) and is skipped; one in flight finishes as it will. No job is ever added.
   */
  function photoRemoved(photoId) {
    db.prepare('UPDATE photo_library_jobs SET removed_from_trip = 1 WHERE photo_id = ?').run(photoId);
    db.prepare(
      "UPDATE photo_library_jobs SET status = 'skipped', detail = 'removed_from_trip', claim_token = NULL, finished_at = datetime('now') WHERE photo_id = ? AND status = 'pending'",
    ).run(photoId);
  }

  /** The time-based transitions, run before every read or write so no timer is needed and none can be missed. */
  const sweep = db.transaction(() => {
    db.prepare(
      `UPDATE photo_library_jobs SET status = 'failed', detail = 'no_result', claim_token = NULL, finished_at = datetime('now')
       WHERE status = 'sending' AND claimed_at < datetime('now', ?) AND attempt >= ?`,
    ).run(SENDING_TIMEOUT, MAX_ATTEMPTS);
    db.prepare(
      `UPDATE photo_library_jobs SET status = 'pending', claim_token = NULL
       WHERE status = 'sending' AND claimed_at < datetime('now', ?)`,
    ).run(SENDING_TIMEOUT);
  });

  // ── The story of a photo (P2, AC-21) ──────────────────────────────────────────────────────────────────────────────────
  const momentsFor = (photoId) => {
    let rows = [];
    try {
      rows = db.prepare("SELECT * FROM trip_moments WHERE visibility = 'published' AND (photo_id = ? OR photo_ids LIKE ?) ORDER BY updated_at DESC, created_at DESC")
        .all(photoId, `%"${photoId}"%`);
    } catch { return []; } // a trip file from before photo_ids: no story to add, never a failed claim
    return rows.filter((row) => {
      if (row.photo_id === photoId) return true;
      try { const ids = JSON.parse(row.photo_ids); return Array.isArray(ids) && ids.includes(photoId); } catch { return false; }
    });
  };

  const phaseTitle = (phaseId) => {
    const phase = (getConfig().phases || []).find((item) => item && item.id === phaseId);
    return phase ? clean(phase.title?.en || phase.title?.he || phase.tabLabel || '') : '';
  };

  const dayOf = (photo) => {
    const at = new Date(photo.uploaded_at);
    if (Number.isNaN(at.getTime())) return null;
    try { return dayAt(at) || at.toISOString().slice(0, 10); } catch { return at.toISOString().slice(0, 10); }
  };

  /**
   * What is written on the library copy: the photo's caption, the PUBLISHED moment it belongs to (caption and body), who took it,
   * the place and the date. Never a draft moment, never a booking, never a key (cleaner()): nothing here reads those tables.
   */
  function describe(photo) {
    const lines = [];
    const caption = clean(photo.caption || '');
    if (caption) lines.push(caption);
    const moment = momentsFor(photo.id)[0];
    if (moment) {
      const heading = clean(moment.caption || '');
      const body = clean(moment.body || '');
      if (heading) lines.push(`Moment: ${heading}`);
      if (body) lines.push(body);
    }
    const who = clean(authorName(photo.username) || '');
    const where = phaseTitle(photo.phase);
    const when = dateText(dayOf(photo));
    const origin = [who ? `Photo by ${who}` : '', where, when].filter(Boolean).join(' · ');
    if (origin) lines.push(origin);
    return cut(lines.join('\n'), MAX_DESCRIPTION);
  }

  const fileNameOf = (photo) => {
    const base = path.basename(clean(photo.original_name || '')) || path.basename(String(photo.filename || '')) || 'photo';
    return cut(base, MAX_NAME);
  };

  const albumFor = (phase) => cut(clean(albumName(phase) || tripName() || 'Trip'), MAX_NAME);
  const bestAlbum = () => cut(`Best of ${clean(tripName() || 'the trip')}`, MAX_NAME);

  // The library's idempotency key for THIS photo, the same on every job for it. Includes the trip so two trips in one library
  // cannot meet; a long id is hashed rather than cut, which could make two keys the same.
  const deviceAssetId = (tripId, photoId) => {
    const key = `kinerary:${tripId}:${photoId}`;
    return key.length <= MAX_REF ? key : `kinerary:${createHash('sha256').update(key).digest('hex')}`;
  };

  // ── Claim and result ──────────────────────────────────────────────────────────────────────────────────────────────────
  const finish = (id, status, detail) => db.prepare(
    "UPDATE photo_library_jobs SET status = ?, detail = ?, claim_token = NULL, finished_at = datetime('now') WHERE id = ? AND status = 'pending'",
  ).run(status, detail, id);

  const queuedAt = (value) => {
    const at = new Date(`${String(value || '').replace(' ', 'T')}Z`);
    return Number.isNaN(at.getTime()) ? null : at.toISOString();
  };

  /** What a library must know about one job, or { end: [status, code] } when the job cannot be sent at all. */
  function build(row, tripId) {
    const photo = db.prepare('SELECT * FROM photos WHERE id = ?').get(row.photo_id);
    if (!photo) return { end: ['skipped', 'removed_from_trip'] };
    if (row.op !== 'upload' && !(latestUpload.get(row.photo_id)?.status === 'done' || latestUpload.get(row.photo_id)?.status === 'sending')) {
      return { end: ['skipped', 'no_library_copy'] }; // no orphan follow-ups: the upload never reached the library
    }
    const stored = String(photo.filename || '');
    const taken = new Date(photo.uploaded_at);
    const job = {
      id: row.id,
      attempt: row.attempt + 1,
      claim_token: null,
      op: row.op,
      photo_id: row.photo_seq,
      device_asset_id: deviceAssetId(tripId, photo.id),
      album_name: albumFor(photo.phase),
      best_album_name: bestAlbum(),
      description: describe(photo),
      filename: fileNameOf(photo),
      taken_at: Number.isNaN(taken.getTime()) ? null : taken.toISOString(),
      best: photo.best === 1,
      // When the job was queued (SQLite stores UTC without a zone): the control plane skips what was queued before sync was last turned on (AC-9).
      created_at: queuedAt(row.created_at),
    };
    if (row.op !== 'upload') return { job };
    // AC-22: the stored file as it was uploaded, never a resized or re-encoded copy. The name in the row is never trusted as a path.
    if (!stored || stored !== path.basename(stored)) return { end: ['failed', 'file_missing'] };
    const file = path.join(uploadsDir, stored);
    let size;
    try { size = fs.statSync(file).size; } catch { return { end: ['failed', 'file_missing'] }; }
    if (size > MAX_PHOTO_BYTES) return { end: ['failed', 'too_large'] };
    let bytes;
    try { bytes = fs.readFileSync(file); } catch { return { end: ['failed', 'file_missing'] }; }
    // AC-22 sends the file as stored; the one exception is a member who keeps photo places private, whose position is cut out first.
    bytes = photoBytes({ owner: photo.privacy_owner || photo.username, bytes });
    if (!bytes) return { end: ['failed', 'location_not_removable'] };
    return { job, photo: { content_type: CONTENT_TYPES[path.extname(stored).toLowerCase()] || 'application/octet-stream', base64: bytes.toString('base64') } };
  }

  /** The oldest pending job, once, with the photo's own bytes for an upload; or null. One job is out at a time, in order. */
  function claim(tripId) {
    if (!on()) return null;
    sweep();
    if (db.prepare("SELECT 1 FROM photo_library_jobs WHERE status = 'sending'").get()) return null;
    // A job that cannot be sent at all is ended here and the next one is looked at; the loop is bounded by the queue itself.
    for (let looked = 0; looked < 1000; looked += 1) {
      const row = db.prepare("SELECT * FROM photo_library_jobs WHERE status = 'pending' ORDER BY id LIMIT 1").get();
      if (!row) return null;
      if (row.retry_after && db.prepare("SELECT datetime('now') < ? AS wait").get(row.retry_after).wait === 1) return null;
      const built = build(row, tripId);
      if (built.end) { finish(row.id, built.end[0], built.end[1]); continue; }
      const claimToken = randomBytes(12).toString('hex');
      const taken = db.prepare(
        "UPDATE photo_library_jobs SET status = 'sending', claimed_at = datetime('now'), attempt = attempt + 1, claim_token = ?, retry_after = NULL WHERE id = ? AND status = 'pending'",
      ).run(claimToken, row.id);
      if (taken.changes !== 1) return null;
      built.job.claim_token = claimToken;
      return built.photo ? { job: built.job, photo: built.photo } : { job: built.job };
    }
    return null;
  }

  const shareUrlOk = (value) => {
    if (typeof value !== 'string' || value.length === 0 || value.length > MAX_SHARE_URL) return false;
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && Boolean(url.hostname) && !url.username && !url.password;
    } catch { return false; }
  };
  const refOk = (value) => value === null || value === undefined || (typeof value === 'string' && value.length >= 1 && value.length <= MAX_REF);

  /**
   * The control plane's answer. Returns { http, body }. Taken only for the claim that is out NOW: the job must be `sending` and the
   * token the one the claim handed out. Anything else is 409 STALE_CLAIM and changes nothing.
   */
  function report(body) {
    const id = body && body.job_id;
    const status = body && body.status;
    const token = body && body.claim_token;
    const reason = body && body.reason;
    const shareUrl = body && body.share_url;
    if (!Number.isInteger(id) || id < 1 || !REPORTABLE.has(status) || typeof token !== 'string' || !CLAIM_TOKEN.test(token)
      || !refOk(body.library_ref) || !refOk(body.album_ref)
      || (shareUrl !== undefined && shareUrl !== null && !shareUrlOk(shareUrl))
      || (reason !== undefined && reason !== null && !(typeof reason === 'string' && REASON.test(reason)))) {
      return { http: 400, body: { error: 'INVALID_REQUEST' } };
    }
    sweep();
    const row = db.prepare('SELECT * FROM photo_library_jobs WHERE id = ?').get(id);
    if (!row || row.claim_token !== token) {
      return { http: 409, body: { error: 'STALE_CLAIM' } };
    }
    if (row.status !== 'sending') {
      return row.status === status ? { http: 200, body: { ok: true } } : { http: 409, body: { error: 'STALE_CLAIM' } };
    }
    const code = reason || null;
    const retry = status === 'failed' && row.attempt < MAX_ATTEMPTS;
    const applied = db.transaction(() => {
      const update = retry
        // Attempts left: back to pending after a growing wait (2, 4 minutes). The token is spent.
        ? db.prepare(
          `UPDATE photo_library_jobs SET status = 'pending', detail = ?, claim_token = NULL, retry_after = datetime('now', ?)
           WHERE id = ? AND status = 'sending' AND claim_token = ?`,
        ).run(code, `+${row.attempt * 2} minutes`, id, token)
        : db.prepare(
          `UPDATE photo_library_jobs SET status = ?, detail = ?, library_ref = ?, finished_at = datetime('now')
           WHERE id = ? AND status = 'sending' AND claim_token = ?`,
        ).run(status, code, status === 'done' ? (body.library_ref || null) : null, id, token);
      if (update.changes !== 1) return false;
      // The phase's album and its share link, kept so the album button needs no call to any library (AC-15). The best-of album
      // belongs to no phase, so a `best` job never writes here.
      if (status === 'done' && row.op !== 'best' && (body.album_ref || shareUrl)) {
        db.prepare(
          `INSERT INTO photo_library_albums (phase_id, album_ref, share_url, updated_at) VALUES (?, ?, ?, datetime('now'))
           ON CONFLICT(phase_id) DO UPDATE SET album_ref = COALESCE(excluded.album_ref, album_ref),
             share_url = COALESCE(excluded.share_url, share_url), updated_at = datetime('now')`,
        ).run(row.phase_id || 'general', body.album_ref || null, shareUrl || null);
      }
      return true;
    })();
    return applied ? { http: 200, body: { ok: true } } : { http: 409, body: { error: 'STALE_CLAIM' } };
  }

  // ── What the rest of the site reads ───────────────────────────────────────────────────────────────────────────────────
  /** AC-15: the share link the library gave for this phase, or null. No call to any library. */
  const shareUrl = (phaseId) => (typeof phaseId === 'string'
    ? db.prepare('SELECT share_url AS url FROM photo_library_albums WHERE phase_id = ? AND share_url IS NOT NULL').get(phaseId)?.url ?? null
    : null);
  const hasAlbumLink = () => Boolean(db.prepare('SELECT 1 FROM photo_library_albums WHERE share_url IS NOT NULL LIMIT 1').get());

  /** P3: a person's mark. Returns false when the photo does not exist. */
  function setBest(photoId, best, username) {
    const photo = db.prepare('SELECT id, phase, best FROM photos WHERE id = ?').get(photoId);
    if (!photo) return false;
    const value = best ? 1 : 0;
    db.transaction(() => {
      db.prepare("UPDATE photos SET best = ?, best_by = ?, best_at = CASE WHEN ? = 1 THEN datetime('now') ELSE NULL END WHERE id = ?")
        .run(value, value ? username : null, value, photoId);
      if (photo.best !== value) enqueueFollowUp(photoId, 'best', photo.phase);
    })();
    return true;
  }

  /**
   * AC-24: the trip's photos in order (calendar day, then the trip's own phase order, then time), each with its caption, who took
   * it, the place and the PUBLISHED moment it belongs to. From this site's own rows only; no library is involved.
   */
  function orderedAlbum({ photoUrl }) {
    const phases = getConfig().phases || [];
    const order = new Map(phases.map((phase, index) => [phase && phase.id, index]));
    const rows = db.prepare('SELECT * FROM photos').all().map((photo) => ({ photo, day: dayOf(photo) }));
    rows.sort((a, b) => (a.day || '').localeCompare(b.day || '')
      || (order.has(a.photo.phase) ? order.get(a.photo.phase) : 1e9) - (order.has(b.photo.phase) ? order.get(b.photo.phase) : 1e9)
      || String(a.photo.uploaded_at).localeCompare(String(b.photo.uploaded_at))
      || String(a.photo.id).localeCompare(String(b.photo.id)));
    return rows.map(({ photo, day }) => {
      const moment = momentsFor(photo.id)[0];
      return {
        id: photo.id,
        date: day,
        phase: photo.phase,
        place: phaseTitle(photo.phase) || null,
        caption: photo.caption || '',
        author: authorName(photo.username) || null,
        best: photo.best === 1,
        moment: moment ? { caption: moment.caption, body: moment.body || '' } : null,
        url: photoUrl(photo.filename),
      };
    });
  }

  /**
   * @param {import('express').Express} app
   * @param {{internal?: Function, authRequired: Function, organizerOrAgentRequired: Function, photoUrl: (filename: string) => string}} gates
   */
  function registerRoutes(app, { internal, authRequired, organizerOrAgentRequired, photoUrl }) {
    app.put('/api/photos/:id/best', organizerOrAgentRequired, (req, res) => {
      if (!on()) return res.status(409).json({ error: 'feature_off' });
      if (typeof req.body?.best !== 'boolean') return res.status(400).json({ error: 'best must be true or false' });
      const who = (req.user && typeof req.user.username === 'string' && req.user.username) || 'agent';
      if (!setBest(req.params.id, req.body.best, who)) return res.status(404).json({ error: 'not_found' });
      res.json({ ok: true, best: req.body.best });
    });

    app.get('/api/photo-album', authRequired, (_req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.json({ trip: clean(tripName() || ''), photos: orderedAlbum({ photoUrl }) });
    });

    // Mounted only behind the exchange-key gate; a caller that passes none gets no route, never an open one.
    if (typeof internal === 'function') {
      app.post('/api/internal/control-plane/photo-library/claim', internal, (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        try {
          res.json(claim(req.body.tripId) || { job: null });
        } catch (error) {
          console.error(`photo library: claim failed (${error?.code || error?.name || 'error'})`);
          res.status(500).json({ error: 'CLAIM_FAILED' });
        }
      });
      app.post('/api/internal/control-plane/photo-library/result', internal, (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        const answer = report(req.body || {});
        res.status(answer.http).json(answer.body);
      });
    }
  }

  return { registerRoutes, enqueueUpload, enqueueFollowUp, momentChanged, photoRemoved, claim, report, sweep, shareUrl, hasAlbumLink, setBest, orderedAlbum, describe, on };
}

module.exports = { create, SWITCH, MAX_PHOTO_BYTES, MAX_ATTEMPTS, dateText };
