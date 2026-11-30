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
// The relay's half (slice S5) is a second router, `/api/internal/control-plane/chat/*`, behind `controlPlaneAuth.internal` (the
// dedicated exchange key and this trip's own id: never a member's session, never the agent key) and then the same switch. It is
// reached only through the runtime gateway. A caller that fails the key or the trip id is refused with no body. See
// `registerInternalRoutes` below for the contract of each route.
//
// Blocks (S8): the companion's id-only tokens (shared/chat-blocks.js) become `blocks` when the relay stores or edits a companion row, and
// only then. The tokens leave the text; what is stored is the text without them and the blocks beside it. A member's text is never
// parsed, so a member cannot make a card, and a block is read back through the registry again before it is served.
//
// The author of a message is `req.user.username`. Nothing else in a request body is trusted: not the author, the kind,
// the audience, the delivery state or the blocks. Text is stored exactly as written and served as JSON; a client must
// render it as text.

const express = require('express');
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
const REQUEST_ID_MAX = 64;
// relay_state moves the relay may make. Anything else is refused, in particular unanswered -> pending: that row sits below the
// relay's cursor (it would never be pulled again) and its age would expire it at the next sweep.
const STATE_MOVES = { delivered: ['answered', 'unanswered'], pending: ['expired'] };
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
]);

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

// deps: db, authRequired, internal (controlPlaneAuth.internal), featureOn, isOrganizer(req) -> boolean (server.js builds it from
// the logic organizerSession uses).
function registerRoutes(app, { db, authRequired, internal, featureOn, isOrganizer }) {
  if (typeof internal !== 'function') throw new Error('trip-chat: the relay routes need controlPlaneAuth.internal');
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

  // What a caller may read. `organizer` is 1 or 0 and is bound as a parameter; the member side is the allow-list of one.
  const VISIBLE = "(@organizer = 1 OR audience = 'all')";

  function toRow(row, organizer) {
    // Blocks belong to the companion's rows. Each is checked against the closed registry again on the way out, so a value that
    // got into the column some other way is dropped here, not drawn.
    let blocks = null;
    if (row.blocks && row.author_kind === 'companion') {
      try {
        // Rebuilt, not passed through: only the registry's keys, each block once, at most MAX_BLOCKS (boundary review of S8, L1).
        const valid = canonicalBlocks(JSON.parse(row.blocks));
        blocks = valid.length ? valid : null;
      } catch { blocks = null; }
    }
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
    wake();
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

  registerOrganizerRoute(router, { db, isOrganizer });
  app.use('/api/chat', authRequired, router);
  registerInternalRoutes(app, { db, internal, featureOn, waiters });
}

// The relay's routes (S5). `req.user` does not exist here: the caller is the control plane, proved by the exchange key.
//   GET   /pending?after&wait   member rows with seq > after (addressed or not: an unaddressed one is overheard context), oldest
//                               first, at most 50 rows and PENDING_MAX_BYTES, as {messages, cursor, has_more}. Only audience
//                               'all' rows: a row for organizers is never handed to the companion's shared session. A row
//                               pending past ten minutes is expired first and served as relay_state 'expired' (so the relay can
//                               move its cursor past it and knows not to deliver it). cursor is the highest seq returned, or
//                               `after` when there is none. Holds up to `wait` (0..25) seconds for a new row.
//   POST  /ack {seq}            addressed pending -> delivered. Idempotent; any other state is left as it is and reported.
//   POST  /state {seq, relay_state}   delivered -> answered|unanswered, pending -> expired; the same state again is a no-op; 409 else.
//   POST  /messages {text, request_id, reply_to_seq?}   the companion's message: audience 'all' (said here, the column's default
//                               is the restrictive one), relay_state 'local' (never pulled back). request_id is idempotent.
//                               Recognised tokens ([[item:<uid>]] ...) are lifted into `blocks` and leave the stored text (S8).
//   PATCH /messages/<seq> {text}   edit a companion row (its blocks are re-read from the new text); any other row is 404.
//   POST  /typing {seconds}     0..10; the room's typing_until moves (the `chat` live resource wakes); 0 clears.
function registerInternalRoutes(app, { db, internal, featureOn, waiters }) {
  const router = express.Router();
  router.use((req, res, next) => {
    if (!featureOn('web_chat')) return res.status(409).json({ error: 'feature_off' });
    next();
  });

  const sweepExpired = () => db.prepare(`UPDATE chat_messages SET relay_state = 'expired'
    WHERE author_kind = 'member' AND audience = 'all' AND addressed = 1 AND relay_state = 'pending' AND created_at < ?`)
    .run(new Date(Date.now() - PENDING_EXPIRES_MS).toISOString());
  // Only rows `pending` could have served: a member row for everyone. An organizers-only row does not exist for the relay
  // (boundary review of S5, F2: ack, state and reply_to_seq must not touch it or confirm that it exists).
  const memberRow = (seq) => db.prepare("SELECT * FROM chat_messages WHERE seq = ? AND author_kind = 'member' AND audience = 'all'").get(seq);
  const bad = (res, error = 'invalid_request') => res.status(400).json({ error });

  function page(after) {
    sweepExpired();
    const rows = db.prepare(`SELECT m.seq, m.author, m.text, m.addressed, m.relay_state, m.created_at, u.name, u.name_en
      FROM chat_messages m LEFT JOIN users u ON u.username = m.author
      WHERE m.author_kind = 'member' AND m.audience = 'all' AND m.seq > ? ORDER BY m.seq LIMIT ${PENDING_MAX_ROWS + 1}`).all(after);
    const messages = [];
    let bytes = 0;
    let truncated = rows.length > PENDING_MAX_ROWS;
    for (const r of rows.slice(0, PENDING_MAX_ROWS)) {
      const out = {
        seq: r.seq, author: r.author, display_name: r.name_en || r.name || r.author, text: r.text,
        addressed: r.addressed, relay_state: r.relay_state, created_at: r.created_at,
      };
      const size = Buffer.byteLength(JSON.stringify(out)) + 1;
      if (messages.length && bytes + size > PENDING_MAX_BYTES) { truncated = true; break; }
      bytes += size;
      messages.push(out);
    }
    return { messages, cursor: messages.length ? messages[messages.length - 1].seq : after, has_more: truncated };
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
    const body = exactBody(req.body, ['seq']);
    const seq = body && positiveInt(body.seq);
    if (!seq) return bad(res);
    const out = db.transaction(() => {
      sweepExpired();
      const row = memberRow(seq);
      if (!row) return null;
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
      const row = memberRow(seq);
      if (!row) return { status: 404, body: { error: 'not_found' } };
      if (row.relay_state === target) return { status: 200, body: { seq, relay_state: target } };
      if (!(STATE_MOVES[row.relay_state] || []).includes(target)) {
        return { status: 409, body: { error: 'transition_not_allowed', relay_state: row.relay_state } };
      }
      db.prepare('UPDATE chat_messages SET relay_state = ? WHERE seq = ? AND relay_state = ?').run(target, seq, row.relay_state);
      return { status: 200, body: { seq, relay_state: target } };
    })();
    res.status(out.status).json(out.body);
  });

  router.post('/messages', (req, res) => {
    const body = exactBody(req.body, ['text', 'request_id', 'reply_to_seq']);
    const text = body && companionText(body.text);
    const id = body?.request_id;
    if (!text || typeof id !== 'string' || id.length < 1 || id.length > REQUEST_ID_MAX || !NONCE_PATTERN.test(id)) return bad(res);
    let replyTo = null;
    if (body.reply_to_seq !== undefined) { replyTo = positiveInt(body.reply_to_seq); if (!replyTo) return bad(res); }
    const stored = () => db.prepare("SELECT seq FROM chat_messages WHERE author_kind = 'companion' AND client_nonce = ?").get(id);
    const replay = (row) => res.status(200).json({ seq: row.seq });
    const again = stored();
    if (again) return replay(again);
    // The text was checked whole above; the tokens come out of what is stored. A message of nothing but tokens stores '' and its blocks.
    const parsed = parseBlocks(text);
    const blocksJson = parsed.blocks.length ? JSON.stringify(parsed.blocks) : null;
    let result;
    try {
      result = db.transaction(() => {
        const target = replyTo === null ? null : memberRow(replyTo);
        if (replyTo !== null && !target) return null;
        // audience is named here on purpose: the column's default is organizers-only, and this row is for the whole room.
        const seq = db.prepare(`INSERT INTO chat_messages (author_kind, author, text, blocks, addressed, audience, client_nonce, relay_state, created_at)
          VALUES ('companion', NULL, @text, @blocks, 1, 'all', @id, 'local', @createdAt)`)
          .run({ text: parsed.text, blocks: blocksJson, id, createdAt: new Date().toISOString() }).lastInsertRowid;
        if (target && target.relay_state === 'delivered') {
          db.prepare("UPDATE chat_messages SET relay_state = 'answered' WHERE seq = ? AND relay_state = 'delivered'").run(replyTo);
        }
        return { seq: Number(seq) };
      })();
    } catch (err) {
      if (err && String(err.code).startsWith('SQLITE_CONSTRAINT')) { const raced = stored(); if (raced) return replay(raced); }
      throw err;
    }
    if (!result) return res.status(404).json({ error: 'reply_to_not_found' });
    res.status(201).json(result);
  });

  router.patch('/messages/:seq', (req, res) => {
    const seq = /^\d{1,15}$/.test(req.params.seq) ? Number(req.params.seq) : 0;
    const body = exactBody(req.body, ['text']);
    const text = body && companionText(body.text);
    if (!seq || !text) return bad(res);
    // An edit is parsed like the first write: a streamed answer is a send and then edits, and the last edit is what the room keeps.
    const parsed = parseBlocks(text);
    const changed = db.prepare("UPDATE chat_messages SET text = ?, blocks = ? WHERE seq = ? AND author_kind = 'companion'")
      .run(parsed.text, parsed.blocks.length ? JSON.stringify(parsed.blocks) : null, seq).changes;
    if (!changed) return res.status(404).json({ error: 'not_found' });
    res.json({ seq });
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

    // Addressed questions for the whole room, from the last 24 h, that the companion did not answer. A pending row past ten minutes
    // is read as `expired` here: the relay's sweep only runs when it calls in, which is exactly when it is not there.
    // Read-only: a GET never updates a row (an update would move the `chat` revision).
    const now = Date.now();
    const stale = new Date(now - PENDING_EXPIRES_MS).toISOString();
    const since = new Date(now - UNANSWERED_WINDOW_MS).toISOString();
    for (const m of db.prepare(`SELECT seq, author, text, relay_state, created_at FROM chat_messages
      WHERE author_kind = 'member' AND audience = 'all' AND addressed = 1 AND created_at >= @since
        AND (relay_state IN ('unanswered', 'expired') OR (relay_state = 'pending' AND created_at < @stale))
      ORDER BY seq DESC LIMIT ${ORGANIZER_LIST_MAX}`).all({ since, stale })) {
      items.push({ kind: 'unanswered', seq: m.seq, author: m.author, text: clip(m.text, TEXT_PREVIEW_MAX),
        state: m.relay_state === 'unanswered' ? 'unanswered' : 'expired', created_at: m.created_at });
    }

    res.json({ items, companion: companionStatus(pulseOf(db), now) });
  });
}

module.exports = { registerOrganizerRoute, pulseOf, COMPANION_FRESH_MS, COMPANION_GRACE_MS, companionStatus, CHAT_MIGRATIONS, createSchema, registerRoutes, TEXT_MAX, COMPANION_TEXT_MAX, PENDING_MAX_BYTES, PENDING_MAX_HELD, PAGE_MAX, CHANGES_MAX, POST_LIMIT };
