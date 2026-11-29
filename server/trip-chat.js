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
//   4. the audience filter     a member is served `audience = 'all'` rows and nothing else (an unknown value is
//                              organizers-only: the filter is an allow-list of one, never a deny-list)
//
// The author of a message is `req.user.username`. Nothing else in a request body is trusted: not the author, the kind,
// the audience, the delivery state or the blocks. Text is stored exactly as written and served as JSON; a client must
// render it as text.

const express = require('express');

const TEXT_MAX = 4000;
const NONCE_MAX = 64;
const NONCE_PATTERN = /^[A-Za-z0-9_.:-]+$/;
const PAGE_MAX = 50;
const CHANGES_MAX = 200;
// Per member: messages accepted in any 60 seconds. A family chat does not need more, and a stuck client retrying
// (with fresh nonces) cannot fill the room or the relay's queue.
const POST_LIMIT = 30;
const POST_WINDOW_MS = 60_000;

// The chat's own schema version. Every object below is `IF NOT EXISTS`, so editing a default, a CHECK or a trigger
// in place would silently never reach a trip that already booted an older version (measured in the S3 regression plan:
// the audience default stayed 'all' on a database first created before the fail-safe fix). So the statements below are
// version 1 and FROZEN. A later change is a new entry in CHAT_MIGRATIONS: { version, up(db) }, applied once, in order,
// in one transaction, and recorded in chat_schema_version.
const CHAT_MIGRATIONS = Object.freeze([]);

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

// A non-negative integer from a query string; anything else (an array from `a=1&a=2`, an object from `a[b]=1`, a float,
// a sign, an exponent) is not a number.
function queryInt(value, { min = 0 } = {}) {
  if (typeof value !== 'string' || !/^\d{1,15}$/.test(value)) return null;
  const n = Number(value);
  return n >= min ? n : null;
}

// deps: db, authRequired, featureOn, isOrganizer(req) -> boolean (server.js builds it from the logic organizerSession uses).
function registerRoutes(app, { db, authRequired, featureOn, isOrganizer }) {
  const recent = new Map(); // username -> timestamps of accepted messages in the window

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

  // What a caller may read. `organizer` is 1 or 0 and is bound as a parameter; the member side is the allow-list of one.
  const VISIBLE = "(@organizer = 1 OR audience = 'all')";

  function toRow(row, organizer) {
    let blocks = null;
    if (row.blocks) { try { blocks = JSON.parse(row.blocks); } catch { blocks = null; } }
    const out = {
      seq: row.seq, change_seq: row.change_seq, author_kind: row.author_kind, author: row.author, text: row.text,
      blocks, addressed: row.addressed, relay_state: row.relay_state, created_at: row.created_at,
    };
    if (organizer) out.audience = row.audience;
    return out;
  }

  const unreadStmt = db.prepare(`SELECT count(*) AS n FROM chat_messages
    WHERE seq > COALESCE((SELECT last_seq FROM chat_read_state WHERE username = @username), 0)
      AND ${VISIBLE} AND NOT (author_kind = 'member' AND author = @username)`);
  const unread = (username, organizer) => unreadStmt.get({ username, organizer }).n;

  const router = express.Router();
  router.use((req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!featureOn('web_chat')) return res.status(409).json({ error: 'feature_off' });
    if (req.user?.isAgent) return res.status(403).json({ error: 'agent_not_allowed' });
    next();
  });

  router.get('/changes', (req, res) => {
    const after = req.query.after === undefined ? 0 : queryInt(req.query.after);
    if (after === null) return res.status(400).json({ error: 'invalid_after' });
    const organizer = isOrganizer(req) ? 1 : 0;
    const rows = db.prepare(`SELECT * FROM chat_messages WHERE change_seq > @after AND ${VISIBLE}
      ORDER BY change_seq LIMIT ${CHANGES_MAX + 1}`).all({ after, organizer });
    const hasMore = rows.length > CHANGES_MAX;
    const page = hasMore ? rows.slice(0, CHANGES_MAX) : rows;
    res.json({
      changes: page.map((r) => toRow(r, organizer)), has_more: hasMore,
      cursor: page.length ? page[page.length - 1].change_seq : after,
      unread: unread(req.user.username, organizer),
    });
  });

  router.get('/messages', (req, res) => {
    const before = req.query.before === undefined ? null : queryInt(req.query.before, { min: 1 });
    let limit = req.query.limit === undefined ? PAGE_MAX : queryInt(req.query.limit, { min: 1 });
    if ((req.query.before !== undefined && before === null) || limit === null) return res.status(400).json({ error: 'invalid_query' });
    limit = Math.min(limit, PAGE_MAX);
    const organizer = isOrganizer(req) ? 1 : 0;
    const rows = db.prepare(`SELECT * FROM chat_messages WHERE ${VISIBLE} AND (@before IS NULL OR seq < @before)
      ORDER BY seq DESC LIMIT ${limit + 1}`).all({ before, organizer });
    const hasMore = rows.length > limit;
    const page = (hasMore ? rows.slice(0, limit) : rows).reverse(); // oldest first, for drawing
    const cursor = db.prepare(`SELECT COALESCE(MAX(change_seq), 0) AS c FROM chat_messages WHERE ${VISIBLE}`).get({ organizer }).c;
    res.json({ messages: page.map((r) => toRow(r, organizer)), has_more: hasMore, cursor, unread: unread(req.user.username, organizer) });
  });

  router.post('/messages', (req, res) => {
    const body = req.body;
    if (body === null || typeof body !== 'object' || Array.isArray(body)) return res.status(400).json({ error: 'invalid_message' });
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!text || text.length > TEXT_MAX || text.includes('\u0000')) return res.status(400).json({ error: 'invalid_message' });
    if (body.addressed !== undefined && typeof body.addressed !== 'boolean') return res.status(400).json({ error: 'invalid_addressed' });
    const addressed = body.addressed === false ? 0 : 1;
    const nonce = body.client_nonce;
    if (nonce !== undefined && (typeof nonce !== 'string' || nonce.length < 1 || nonce.length > NONCE_MAX || !NONCE_PATTERN.test(nonce))) {
      return res.status(400).json({ error: 'invalid_client_nonce' });
    }
    const username = req.user.username;
    const organizer = isOrganizer(req) ? 1 : 0;
    const findByNonce = () => (nonce === undefined ? null
      : db.prepare("SELECT * FROM chat_messages WHERE author_kind = 'member' AND author = ? AND client_nonce = ?").get(username, nonce));
    // A retry of a stored message is answered with the stored row, before the limiter: the retry is not a new message. A row
    // the caller may not see (its audience is not 'all' and the caller is no organizer) is never returned: the nonce is taken.
    const replay = (row) => (organizer || row.audience === 'all'
      ? res.status(200).json(toRow(row, organizer))
      : res.status(409).json({ error: 'client_nonce_in_use' }));
    const existing = findByNonce();
    if (existing) return replay(existing);
    const wait = rateLimited(username, Date.now());
    if (wait) { res.setHeader('Retry-After', String(wait)); return res.status(429).json({ error: 'rate_limited' }); }
    let seq;
    try {
      seq = db.prepare(`INSERT INTO chat_messages (author_kind, author, text, addressed, audience, client_nonce, relay_state, created_at)
        VALUES ('member', @author, @text, @addressed, 'all', @nonce, @state, @createdAt)`).run({
        author: username, text, addressed, nonce: nonce === undefined ? null : nonce,
        state: addressed ? 'pending' : 'local', createdAt: new Date().toISOString(),
      }).lastInsertRowid;
    } catch (err) {
      if (err && String(err.code).startsWith('SQLITE_CONSTRAINT')) { // a concurrent retry won the unique index
        const raced = findByNonce();
        if (raced) return replay(raced);
      }
      throw err;
    }
    res.status(201).json(toRow(db.prepare('SELECT * FROM chat_messages WHERE seq = ?').get(seq), organizer));
  });

  router.post('/read', (req, res) => {
    const seq = req.body && typeof req.body === 'object' && !Array.isArray(req.body) && Number.isSafeInteger(req.body.seq) && req.body.seq >= 0 ? req.body.seq : null;
    if (seq === null) return res.status(400).json({ error: 'invalid_seq' });
    const organizer = isOrganizer(req) ? 1 : 0;
    const username = req.user.username;
    // Clamped to the newest row this member can see: reading cannot mark a message that does not exist yet as read.
    const newest = db.prepare(`SELECT COALESCE(MAX(seq), 0) AS s FROM chat_messages WHERE ${VISIBLE}`).get({ organizer }).s;
    const upTo = Math.min(seq, newest);
    db.prepare(`INSERT INTO chat_read_state (username, last_seq) VALUES (?, ?)
      ON CONFLICT (username) DO UPDATE SET last_seq = MAX(last_seq, excluded.last_seq)`).run(username, upTo);
    res.json({ ok: true, unread: unread(username, organizer) });
  });

  app.use('/api/chat', authRequired, router);
}

module.exports = {
  CHAT_MIGRATIONS, createSchema, registerRoutes, TEXT_MAX, PAGE_MAX, CHANGES_MAX, POST_LIMIT };
