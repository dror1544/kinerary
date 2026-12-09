// The site's half of "the dashboard's feature switch is the one control" (docs/specs/sprint-9/567-feature-switches.md, slice S3).
//
// The control plane resolves a trip's switches (control_plane.feature_enabled) and PUSHES the resolved value of the ones whose code
// runs on the site, through the runtime gateway, to
//
//   POST /api/internal/control-plane/features   { tripId, switches: { <registered name>: true | false, ... } }
//
// behind the same `internal` gate as every other /api/internal/control-plane/* route (the trip's exchange key, and this trip's id in
// the body: 401 / 403 TRIP_MISMATCH / 503 before anything here runs). This module keeps the LAST value it was given in the site's own
// SQLite (never in trip.config.json, which the site process does not write) and answers `read(name)` for `featureOn`
// (shared/config-visibility.js) and `snapshot()` for the `features` node of GET /api/config. A pushed value wins over the boot block;
// a name with no pushed value is answered by the file, exactly as before.
//
// Fails safe, in every direction:
//   * a site with no control-plane identity loads nothing and answers nothing: the file is its control, and the route is a 503 there;
//   * a stored row counts only if it is THIS trip's, its name is registered, and its value is exactly 0 or 1 — anything else is
//     ignored (the file answers), never read as "on";
//   * a push is all or nothing: one unregistered name, one registered name that is not a site-surface switch, one value that is not a boolean, a map that is not a plain non-empty object of
//     at most MAX_SWITCHES entries refuses the whole request and writes nothing;
//   * the answer carries counts only (`{ ok, changed }`), never a switch name or a trip id, and nothing is logged with either.
const registry = require('../shared/feature-switches');

const MAX_SWITCHES = 100;
const NAME_PATTERN = /^[a-z][a-z0-9_]{2,40}$/;

function createFeaturePush({ log = console } = {}) {
  /** name -> boolean, this trip's last pushed values. Empty until attach() and always empty on a site with no identity. */
  const pushed = new Map();
  let store = null;

  function accepted(name) {
    if (typeof name !== 'string' || !NAME_PATTERN.test(name)) return false;
    // Registered AND a switch whose code runs on a site: the control plane pushes only those, so a name for the relay or the control
    // plane alone is not this route's to store.
    const entry = registry.findSwitch(name);
    return Boolean(entry) && Array.isArray(entry.surfaces) && entry.surfaces.includes('site');
  }

  /**
   * Opens the store. Called once, after the database is ready, with the trip id of the site's control-plane identity (null when it
   * has none: the table is not even created and `read` answers undefined for everything).
   */
  function attach({ db, tripId }) {
    if (typeof tripId !== 'string' || !tripId) return;
    db.exec(`CREATE TABLE IF NOT EXISTS feature_switches_pushed (
      trip_id TEXT NOT NULL, name TEXT NOT NULL, enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)), pushed_at TEXT NOT NULL,
      PRIMARY KEY (trip_id, name)
    )`);
    store = {
      tripId,
      upsert: db.prepare(`INSERT INTO feature_switches_pushed (trip_id, name, enabled, pushed_at) VALUES (?, ?, ?, ?)
        ON CONFLICT (trip_id, name) DO UPDATE SET enabled = excluded.enabled, pushed_at = excluded.pushed_at`),
      transaction: (fn) => db.transaction(fn)(),
    };
    pushed.clear();
    let ignored = 0;
    for (const row of db.prepare('SELECT trip_id, name, enabled FROM feature_switches_pushed').all()) {
      if (row.trip_id !== tripId || !accepted(row.name) || (row.enabled !== 0 && row.enabled !== 1)) { ignored += 1; continue; }
      pushed.set(row.name, row.enabled === 1);
    }
    // A count, never a name: the name of an unreleased feature is itself something the log keeps to organizers, and this line is read
    // by whoever tails the site.
    if (ignored) log.warn(`feature_push.stored_rows_ignored: ${ignored} stored pushed value(s) are not this trip's, not registered or not 0/1; the trip file answers for them`);
    if (pushed.size) log.log(`feature_push.loaded: ${pushed.size} pushed switch value(s) from the control plane override the trip file`);
  }

  /** true | false | undefined — undefined means "nothing was pushed for this name", and the file answers. */
  const read = (name) => pushed.get(name);

  /** A plain { name: boolean } of the pushed values, for applyFeatureOverlay. */
  const snapshot = () => Object.fromEntries(pushed);

  /**
   * Validates a request's `switches` and, only if every entry is good, stores them in one transaction. Returns
   * { ok: true, changed } (changed = entries whose value differs from the one held, an idempotent repeat is 0) or { ok: false }.
   */
  function apply(switches) {
    if (!store) return { ok: false, reason: 'no_identity' };
    if (switches === null || typeof switches !== 'object' || Array.isArray(switches)) return { ok: false, reason: 'shape' };
    const names = Object.keys(switches);
    if (names.length === 0 || names.length > MAX_SWITCHES) return { ok: false, reason: 'shape' };
    for (const name of names) {
      if (!accepted(name) || typeof switches[name] !== 'boolean') return { ok: false, reason: 'entry' };
    }
    const now = new Date().toISOString();
    let changed = 0;
    store.transaction(() => {
      for (const name of names) {
        store.upsert.run(store.tripId, name, switches[name] ? 1 : 0, now);
      }
    });
    // Memory follows the committed rows only, so a failed write above (it throws) leaves both as they were.
    for (const name of names) {
      if (pushed.get(name) !== switches[name]) changed += 1;
      pushed.set(name, switches[name]);
    }
    if (changed) log.log(`feature_push.applied: ${changed} switch value(s) changed by the control plane`);
    return { ok: true, changed };
  }

  /** Mounts the one route behind the exchange-key gate. */
  function registerRoutes(app, { internal }) {
    app.post('/api/internal/control-plane/features', internal, (req, res) => {
      let result;
      try { result = apply(req.body?.switches); }
      catch { return res.status(500).json({ error: 'INTERNAL' }); }
      if (!result.ok) return res.status(400).json({ error: 'INVALID_REQUEST' });
      return res.json({ ok: true, changed: result.changed });
    });
  }

  return { attach, read, snapshot, apply, registerRoutes };
}

module.exports = { createFeaturePush, MAX_SWITCHES };
