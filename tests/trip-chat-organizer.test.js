/**
 * trip-chat-organizer.test.js — what an organizer sees in the web chat and a member never does
 * (docs/specs/sprint-9/x-web-group-chat.md, slice S9, decision D4).
 *
 *   GET /api/chat/organizer     DERIVED, not stored: draft bookings, plan/booking changes the trip file made to something an
 *                               organizer edited, addressed questions the companion did not answer (and, D11/AC-53, a switch-off message the relay forwarded and nothing
 *                               answered), and whether the relay is pulling.
 *
 * Criteria pinned here:
 *   AC-33  a member's /changes and /messages responses hold no row whose audience is not `all`
 *   AC-34  a row whose audience is unknown is served to organizers only (main AND secondary organizer)
 *   AC-35  Approve calls the existing organizer routes, and the item disappears for every organizer
 * and the S3 boundary review's carry-forward: F2 and F4 do not arise for this layer because nothing organizer-only is stored in
 * chat_messages, so the `chat` revision, `seq` and `change_seq` a member can see do not move when an organizer item appears.
 *
 * One server, booted with a control-plane identity manifest and an exchange key (a SECONDARY organizer exists only that way), and
 * the same `--require` preload trip-chat.test.js uses for the `web_chat` switch until the registry names it.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, cpSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { freePort } from './helpers/port-guard.js';

const require = createRequire(import.meta.url);
const Database = require('../server/node_modules/better-sqlite3');
const { companionStatus, COMPANION_FRESH_MS, COMPANION_GRACE_MS } = require('../server/trip-chat.js');
const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '..');
const FIXTURE = JSON.parse(readFileSync(join(HERE, 'fixtures', 'trip.config.json'), 'utf8'));
const AGENT_KEY = 'test-hermes-key';
const EXCHANGE_KEY = 'test-dedicated-exchange-key-s9';
const TRIP_ID = 'trip_chatorganizer1';
const SECONDARY_ID = 'user_chatsecondary1';

const preloadDir = mkdtempSync(join(tmpdir(), 'chat-organizer-switch-'));
const preload = join(preloadDir, 'web-chat-switch.cjs');
writeFileSync(preload, `
const registry = require(${JSON.stringify(join(REPO, 'shared', 'feature-switches.js'))});
if (!registry.findSwitch('web_chat')) {
  const original = registry.findSwitch;
  registry.findSwitch = (name) => (name === 'web_chat'
    ? { name: 'web_chat', summary: 'test stand-in', surfaces: ['site'], memberVisible: true }
    : original(name));
}
`);
after(() => rmSync(preloadDir, { recursive: true, force: true }));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function boot(features) {
  const port = await freePort();
  const base = `http://localhost:${port}`;
  const dataDir = mkdtempSync(join(tmpdir(), 'trip-chat-organizer-'));
  const tripDir = join(dataDir, 'trip');
  cpSync(join(HERE, 'fixtures'), tripDir, { recursive: true });
  const cfg = JSON.parse(JSON.stringify(FIXTURE));
  if (features !== undefined) cfg.features = features;
  writeFileSync(join(tripDir, 'trip.config.json'), JSON.stringify(cfg, null, 2));
  mkdirSync(join(dataDir, 'site'), { recursive: true });
  const manifest = join(dataDir, 'identity.json');
  writeFileSync(manifest, JSON.stringify({ version: 1, tripId: TRIP_ID, owner: { userId: 'user_chatowner0001', username: 'alice' } }));
  const proc = spawn('node', [join(REPO, 'server', 'server.js')], {
    cwd: join(REPO, 'server'),
    env: { ...process.env, PORT: String(port), TRIP_DIR: tripDir, DATA_DIR: dataDir, NODE_OPTIONS: `--require ${preload}`,
      SITE_DIR: join(dataDir, 'site'), AVATARS_DIR: join(dataDir, 'avatars'),
      JWT_SECRET: 'test-secret-000', IMMICH_URL: '', IMMICH_API_KEY: '', HERMES_API_KEY: AGENT_KEY, SEED_PASSWORD: '1234',
      CONTROL_PLANE_EXCHANGE_KEY: EXCHANGE_KEY, CONTROL_PLANE_IDENTITY_FILE: manifest },
  });
  let log = '';
  proc.stderr.on('data', (c) => { log += c; });
  proc.stdout.on('data', (c) => { log += c; });
  await new Promise((resolve, reject) => {
    const t = setInterval(() => { if (log.includes('Trip server running on')) { clearInterval(t); resolve(); } }, 20);
    proc.on('exit', (code) => { clearInterval(t); reject(new Error(`server exited ${code}: ${log}`)); });
    setTimeout(() => { clearInterval(t); reject(new Error(`boot timeout: ${log}`)); }, 15_000);
  });
  const db = () => { const d = new Database(join(dataDir, 'trip.db')); d.pragma('busy_timeout = 3000'); return d; };
  const call = async (headers, path, init = {}) => {
    const res = await fetch(`${base}${path}`, { ...init, headers: { ...headers, ...(init.body ? { 'Content-Type': 'application/json' } : {}) } });
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, text, body };
  };
  const loginToken = async (username) => {
    for (let i = 0; i < 30; i++) {
      const r = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password: '1234' }) });
      if (r.ok) return (await r.json()).token;
      await sleep(100);
    }
    throw new Error(`${username} could not log in`);
  };
  const tokens = { alice: await loginToken('alice'), bob: await loginToken('bob'), eve: await loginToken('eve') };
  const exchange = await call({ 'x-api-key': EXCHANGE_KEY }, '/api/internal/control-plane/session',
    { method: 'POST', body: JSON.stringify({ tripId: TRIP_ID, userId: SECONDARY_ID, role: 'organizer', runtimeUsername: null }) });
  assert.equal(exchange.status, 200, exchange.text);
  tokens.second = exchange.body.token;
  const as = (who) => ({ Authorization: `Bearer ${tokens[who]}` });
  const stop = async () => { proc.kill(); await new Promise((resolve) => { proc.on('exit', resolve); setTimeout(resolve, 2000); }); rmSync(dataDir, { recursive: true, force: true }); };
  return { base, call, as, db, tokens, stop };
}

const insertMember = (d, author, text, { addressed = 1, state = 'pending', createdAt = new Date().toISOString(), audience = 'all' } = {}) =>
  Number(d.prepare(`INSERT INTO chat_messages (author_kind, author, text, addressed, audience, relay_state, created_at)
    VALUES ('member', ?, ?, ?, ?, ?, ?)`).run(author, text, addressed, audience, state, createdAt).lastInsertRowid);
const minutesAgo = (n) => new Date(Date.now() - n * 60_000).toISOString();
const revisions = (d) => Object.fromEntries(d.prepare('SELECT resource, revision FROM trip_resource_revisions').all().map((r) => [r.resource, r.revision]));

describe('web_chat OFF', () => {
  test('GET /api/chat/organizer answers 409 to every signed-in caller and 401 to nobody', async () => {
    const t = await boot(undefined);
    try {
      for (const who of ['alice', 'bob', 'second']) {
        const res = await t.call(t.as(who), '/api/chat/organizer');
        assert.equal(res.status, 409, who);
        assert.deepEqual(res.body, { error: 'feature_off' });
      }
      assert.equal((await t.call({}, '/api/chat/organizer')).status, 401);
    } finally { await t.stop(); }
  });
});

describe('web_chat ON: the organizer layer', () => {
  let t;
  let draftId; let planItemId; let bookingChangeId; let removedItemId;
  before(async () => {
    t = await boot({ web_chat: true });
    const d = t.db();
    try {
      // A draft booking an organizer has to approve (pin and notes must never be served by the strip).
      draftId = Number(d.prepare("INSERT INTO bookings (phase, type, name, pin, notes, review_status, created_by) VALUES ('ny', 'hotel', 'Hotel Draft', '9999-PIN', 'SECRET-NOTE', 'draft', 'alice')").run().lastInsertRowid);
      // A plan item a person edited and the trip file then changed.
      planItemId = Number(d.prepare(`INSERT INTO phase_plan_items (phase_id, date, text_he, text_en, config_ref, seed_pending, seed_removed, created_by)
        VALUES ('ny', '2026-07-01', 'ישן', 'Old title', 'cfg:s9-a', '{"changed":{"text_en":"New title"},"hash":"H-A"}', 0, 'seed')`).run().lastInsertRowid);
      // The file dropped an item somebody edited: only "keep" exists for it, so there is nothing to approve.
      removedItemId = Number(d.prepare(`INSERT INTO phase_plan_items (phase_id, date, text_he, text_en, config_ref, seed_pending, seed_removed, created_by)
        VALUES ('ny', '2026-07-02', 'הוסר', 'Removed by file', 'cfg:s9-b', NULL, 1, 'seed')`).run().lastInsertRowid);
      // A seeded booking whose file value changed (its pin changed too: named, never shown).
      bookingChangeId = Number(d.prepare(`INSERT INTO bookings (phase, type, name, pin, seed_key, seed_hash, seed_pending, review_status, created_by)
        VALUES ('ny', 'flight', 'Flight X', 'OLD-PIN', 'seed:s9', 'h0', '{"changed":{"name":"Flight Y","pin":"NEW-PIN"},"hash":"H-B"}', 'approved', 'seed')`).run().lastInsertRowid);
    } finally { d.close(); }
  });
  after(async () => { await t.stop(); });

  const organizerView = (who) => t.call(t.as(who), '/api/chat/organizer');

  test('the route matrix: main and secondary organizer 200; member 403; agent key 403; anonymous 401', async () => {
    for (const who of ['alice', 'second']) {
      const res = await organizerView(who);
      assert.equal(res.status, 200, who);
      assert.equal(res.body.items.length >= 3, true, `${who} sees the pending items`);
    }
    for (const who of ['bob', 'eve']) {
      const res = await organizerView(who);
      assert.equal(res.status, 403, who);
      assert.deepEqual(res.body, { error: 'organizer_only' });
      assert.ok(!res.text.includes('Hotel Draft'), 'a refused member learns nothing');
    }
    const agent = await t.call({ 'x-api-key': AGENT_KEY }, '/api/chat/organizer');
    assert.equal(agent.status, 403);
    assert.deepEqual(agent.body, { error: 'agent_not_allowed' });
    const anonymous = await t.call({}, '/api/chat/organizer');
    assert.equal(anonymous.status, 401);
    assert.equal((await t.call({ Authorization: 'Bearer not-a-token' }, '/api/chat/organizer')).status, 401);
  });

  // D11 (Bot behavior): the write is an organizer's, and a secondary organizer is one.
  test('the Bot behavior setting: the main and a secondary organizer may write it; a member, the agent key and no session may not; the member read is one key', async () => {
    const put = (headers, body) => t.call(headers, '/api/chat/settings', { method: 'PUT', body: JSON.stringify(body) });
    const refused = [[t.as('bob'), 403], [t.as('eve'), 403], [{ 'x-api-key': AGENT_KEY }, 403], [{}, 401]];
    for (const [headers, status] of refused) assert.equal((await put(headers, { bot_behavior: 'judge' })).status, status, JSON.stringify(Object.keys(headers)));
    assert.deepEqual((await t.call(t.as('bob'), '/api/chat/settings')).body, { bot_behavior: 'default' }, 'nothing was stored by the refused writes');
    const second = await put(t.as('second'), { bot_behavior: 'quiet' });
    assert.equal(second.status, 200); assert.deepEqual(second.body, { bot_behavior: 'quiet' });
    assert.deepEqual((await t.call(t.as('bob'), '/api/chat/settings')).body, { bot_behavior: 'quiet' });
    const main = await put(t.as('alice'), { bot_behavior: 'default' });
    assert.equal(main.status, 200); assert.deepEqual(main.body, { bot_behavior: 'default' });
    assert.deepEqual((await t.call(t.as('second'), '/api/chat/settings')).body, { bot_behavior: 'default' });
  });

  test('the main and the secondary organizer are served the same items', async () => {
    const a = await organizerView('alice');
    const b = await organizerView('second');
    assert.deepEqual(b.body.items, a.body.items);
    assert.deepEqual(Object.keys(b.body.companion).sort(), Object.keys(a.body.companion).sort());
  });

  test('items: a draft booking, a plan change, a booking change; a removed item has no Approve; nothing private is served', async () => {
    const res = await organizerView('alice');
    const kinds = res.body.items.map((i) => `${i.kind}:${i.target ?? ''}:${i.id ?? i.seq}`);
    assert.ok(kinds.includes(`draft_booking::${draftId}`), kinds.join());
    assert.ok(kinds.includes(`plan_change:item:${planItemId}`), kinds.join());
    assert.ok(kinds.includes(`plan_change:booking:${bookingChangeId}`), kinds.join());
    assert.ok(!res.body.items.some((i) => i.id === removedItemId), 'a row the file dropped has nothing to approve');
    const plan = res.body.items.find((i) => i.kind === 'plan_change' && i.target === 'item');
    assert.equal(plan.phase_id, 'ny');
    assert.deepEqual(plan.fields, ['text_en']);
    assert.equal(plan.label, 'Old title');
    const booking = res.body.items.find((i) => i.kind === 'plan_change' && i.target === 'booking');
    assert.deepEqual([...booking.fields].sort(), ['name', 'pin']);
    for (const secret of ['9999-PIN', 'SECRET-NOTE', 'OLD-PIN', 'NEW-PIN', 'New title', 'H-A', 'H-B', 'seed_pending']) {
      assert.ok(!res.text.includes(secret), `the strip does not serve ${secret}`);
    }
  });

  test('unanswered questions: addressed (or forwarded unaddressed), for everyone, in the last 24 h, unanswered/expired/pending past ten minutes', async () => {
    const d = t.db();
    let ids;
    try {
      ids = {
        unanswered: insertMember(d, 'bob', 'Q-UNANSWERED', { state: 'unanswered', createdAt: minutesAgo(30) }),
        expired: insertMember(d, 'bob', 'Q-EXPIRED', { state: 'expired', createdAt: minutesAgo(40) }),
        stale: insertMember(d, 'eve', 'Q-STALE-PENDING', { state: 'pending', createdAt: minutesAgo(11) }),
        fresh: insertMember(d, 'eve', 'Q-FRESH-PENDING', { state: 'pending', createdAt: minutesAgo(2) }),
        answered: insertMember(d, 'bob', 'Q-ANSWERED', { state: 'answered', createdAt: minutesAgo(30) }),
        family: insertMember(d, 'bob', 'Q-FAMILY-ONLY', { addressed: 0, state: 'local', createdAt: minutesAgo(30) }),
        old: insertMember(d, 'bob', 'Q-OLD', { state: 'unanswered', createdAt: minutesAgo(25 * 60) }),
        // D11 / AC-53: a switch-off row the relay FORWARDED (judge YES, quiet named) and nothing answered is as unanswered as a turn; one still
        // being worked on, one answered and one nobody forwarded are not listed, and neither is an expired or pending row nobody addressed.
        judged: insertMember(d, 'bob', 'Q-JUDGED-UNANSWERED', { addressed: 0, state: 'unanswered', createdAt: minutesAgo(30) }),
        judgedWorking: insertMember(d, 'bob', 'Q-JUDGED-WORKING', { addressed: 0, state: 'delivered', createdAt: minutesAgo(1) }),
        judgedAnswered: insertMember(d, 'bob', 'Q-JUDGED-ANSWERED', { addressed: 0, state: 'answered', createdAt: minutesAgo(30) }),
        judgedStale: insertMember(d, 'bob', 'Q-JUDGED-STALE', { addressed: 0, state: 'unanswered', createdAt: minutesAgo(25 * 60) }),
        judgedHidden: insertMember(d, 'bob', 'Q-JUDGED-ORG-ONLY', { addressed: 0, state: 'unanswered', createdAt: minutesAgo(30), audience: 'organizers' }),
        hidden: insertMember(d, 'bob', 'Q-ORG-ONLY-ROW', { state: 'unanswered', createdAt: minutesAgo(30), audience: 'organizers' }),
      };
    } finally { d.close(); }
    const res = await organizerView('alice');
    const seqs = res.body.items.filter((i) => i.kind === 'unanswered').map((i) => i.seq);
    for (const key of ['unanswered', 'expired', 'stale', 'judged']) assert.ok(seqs.includes(ids[key]), `${key} is listed`);
    for (const key of ['fresh', 'answered', 'family', 'old', 'hidden', 'judgedWorking', 'judgedAnswered', 'judgedStale', 'judgedHidden']) assert.ok(!seqs.includes(ids[key]), `${key} is not listed`);
    assert.equal(res.body.items.find((i) => i.seq === ids.judged).state, 'unanswered');
    const stale = res.body.items.find((i) => i.seq === ids.stale);
    assert.equal(stale.state, 'expired', 'a pending row past ten minutes is read as expired, with no write from a GET');
    assert.equal(stale.author, 'eve');
    // Reading it changed nothing in the room.
    const d2 = t.db();
    try { assert.equal(d2.prepare('SELECT relay_state FROM chat_messages WHERE seq = ?').get(ids.stale).relay_state, 'pending'); } finally { d2.close(); }
  });

  test('companion status: unknown until the site has been up a while, connected once the relay pulls', async () => {
    const before = await organizerView('alice');
    assert.equal(before.body.companion.status, 'unknown');
    assert.equal(before.body.companion.last_pull_at, null);
    const pull = await t.call({ 'x-api-key': EXCHANGE_KEY, 'x-control-plane-trip-id': TRIP_ID }, '/api/internal/control-plane/chat/pending?after=0');
    assert.equal(pull.status, 200);
    const after = await organizerView('second');
    assert.equal(after.body.companion.status, 'connected');
    assert.match(after.body.companion.last_pull_at, /^\d{4}-\d{2}-\d{2}T/);
    // A refused pull is not a pull.
    const fresh = await t.call({ 'x-api-key': AGENT_KEY, 'x-control-plane-trip-id': TRIP_ID }, '/api/internal/control-plane/chat/pending?after=0');
    assert.equal(fresh.status, 401);
  });

  test('the grace period counts from registration (boot), not from the first organizer request', () => {
    const { registerOrganizerRoute, pulseOf } = require('../server/trip-chat.js');
    const db = new Database(':memory:');
    try {
      const t0 = Date.now();
      registerOrganizerRoute({ get() {} }, { db, isOrganizer: () => true });
      const bootAt = pulseOf(db).bootAt;
      assert.ok(bootAt >= t0 && bootAt <= Date.now(), 'stamped at registration');
      // Hours later with no pull and no organizer request in between: the answer is "not connected", never "checking".
      assert.equal(companionStatus(pulseOf(db), bootAt + 3 * 60 * 60_000).status, 'disconnected');
    } finally { db.close(); }
  });

  test('companionStatus() is three-valued and fails toward "not connected"', () => {
    const boot = 1_000_000;
    assert.equal(companionStatus({ bootAt: boot, lastPullAt: 0 }, boot + 1000).status, 'unknown');
    assert.equal(companionStatus({ bootAt: boot, lastPullAt: 0 }, boot + COMPANION_GRACE_MS + 1).status, 'disconnected');
    assert.equal(companionStatus({ bootAt: boot, lastPullAt: boot + 5000 }, boot + 5000 + COMPANION_FRESH_MS - 1).status, 'connected');
    assert.equal(companionStatus({ bootAt: boot, lastPullAt: boot + 5000 }, boot + 5000 + COMPANION_FRESH_MS + 1).status, 'disconnected');
    assert.equal(companionStatus(undefined, boot).status, 'disconnected');
  });

  test('AC-33 / AC-34 / F2 / F4: members see no hidden row, and an organizer item moves nothing a member can count', async () => {
    const d = t.db();
    const ins = d.prepare("INSERT INTO chat_messages (author_kind, author, text, audience, created_at) VALUES ('system', NULL, ?, ?, ?)");
    const now = new Date().toISOString();
    try {
      ins.run('PUBLIC-ROW', 'all', now);
      ins.run('SECRET-ORG-ONLY', 'organizers', now);
      ins.run('SECRET-TYPO', 'organisers', now);
      ins.run('SECRET-UPPER', 'ALL', now);
      ins.run('SECRET-EMPTY', '', now);
    } finally { d.close(); }
    const room = async (who) => ({
      changes: (await t.call(t.as(who), '/api/chat/changes?after=0')).body,
      messages: (await t.call(t.as(who), '/api/chat/messages?limit=50')).body,
    });
    const bobBefore = await room('bob');
    for (const part of [bobBefore.changes, bobBefore.messages]) {
      assert.ok(!JSON.stringify(part).includes('SECRET'), 'AC-33: no hidden row text');
      const audiences = JSON.stringify(part);
      assert.ok(!audiences.includes('"audience"'), 'a member is never told a row has an audience');
    }
    assert.ok(JSON.stringify(bobBefore.messages).includes('PUBLIC-ROW'));
    // AC-34: an unknown audience is organizers-only, for the main and for the secondary organizer alike.
    for (const who of ['alice', 'second']) {
      const view = await room(who);
      const byText = new Map(view.messages.messages.map((m) => [m.text, m]));
      for (const text of ['SECRET-ORG-ONLY', 'SECRET-TYPO', 'SECRET-UPPER', 'SECRET-EMPTY', 'PUBLIC-ROW']) assert.ok(byText.has(text), `${who} sees ${text}`);
      assert.equal(byText.get('SECRET-TYPO').audience, 'organisers');
      assert.ok(view.changes.changes.some((m) => m.text === 'SECRET-EMPTY'), `${who} sees it in changes too`);
    }
    // A new organizer item appears (a draft booking, a plan change, an unanswered question): the member's view and the revision do not move.
    const dr = t.db();
    const revBefore = revisions(dr);
    try {
      dr.prepare("INSERT INTO bookings (phase, type, name, review_status, created_by) VALUES ('ny', 'car', 'Second Draft', 'draft', 'alice')").run();
      dr.prepare(`INSERT INTO phase_plan_items (phase_id, date, text_he, text_en, config_ref, seed_pending, seed_removed, created_by)
        VALUES ('ny', '2026-07-03', 'x', 'Another', 'cfg:s9-c', '{"changed":{"text_en":"Z"},"hash":"H-C"}', 0, 'seed')`).run();
    } finally { /* keep open for the revision read below */ }
    const bobAfter = await room('bob');
    const revAfter = revisions(dr);
    dr.close();
    assert.deepEqual(bobAfter, bobBefore, 'a member\'s changes and history are byte-identical');
    assert.equal(revAfter.chat, revBefore.chat, 'the `chat` live revision did not move (F2: nothing to count)');
    assert.equal(bobAfter.changes.cursor, bobBefore.changes.cursor);
    // What a member CAN observe, as before this slice: the bookings and itinerary revisions move when a booking or a plan row changes.
    assert.ok(revAfter.bookings > revBefore.bookings, 'bookings revision moves on a draft insert (pre-existing, not new)');
    // And the organizer sees the new items.
    const orgNow = await organizerView('alice');
    assert.ok(orgNow.body.items.some((i) => i.name === 'Second Draft'));
    assert.ok(orgNow.body.items.some((i) => i.kind === 'plan_change' && i.label === 'Another'));
  });

  test('AC-35: Approve calls the existing organizer routes and the item leaves every organizer\'s list', async () => {
    const d0 = t.db();
    const revBefore = revisions(d0);
    d0.close();
    // A member cannot approve: the routes are the existing organizer routes.
    assert.equal((await t.call(t.as('bob'), `/api/bookings/${draftId}/approve`, { method: 'POST' })).status, 403);
    // The main organizer approves the draft; the secondary organizer's list no longer has it.
    assert.ok((await organizerView('second')).body.items.some((i) => i.kind === 'draft_booking' && i.id === draftId));
    const approved = await t.call(t.as('alice'), `/api/bookings/${draftId}/approve`, { method: 'POST' });
    assert.equal(approved.status, 200);
    assert.ok(!(await organizerView('second')).body.items.some((i) => i.kind === 'draft_booking' && i.id === draftId));
    assert.ok(!(await organizerView('alice')).body.items.some((i) => i.kind === 'draft_booking' && i.id === draftId));
    // The secondary organizer approves the plan change and the booking change; the main organizer's list drops them.
    const plan = await t.call(t.as('second'), `/api/phases/ny/plan/${planItemId}/accept-seed`, { method: 'POST' });
    assert.equal(plan.status, 200, plan.text);
    const booking = await t.call(t.as('second'), `/api/bookings/${bookingChangeId}/accept-seed`, { method: 'POST' });
    assert.equal(booking.status, 200, booking.text);
    const left = (await organizerView('alice')).body.items;
    assert.ok(!left.some((i) => i.kind === 'plan_change' && (i.id === planItemId || i.id === bookingChangeId) && i.target), 'both changes are gone');
    // The row updates through the resources that already exist: every organizer's open page hears `bookings` and `itinerary`.
    const d1 = t.db();
    const revAfter = revisions(d1);
    d1.close();
    assert.ok(revAfter.bookings > revBefore.bookings);
    assert.ok(revAfter.itinerary > revBefore.itinerary);
    // An approved item the list no longer holds answers 404/409 again: Approve twice is not a second write.
    assert.equal((await t.call(t.as('alice'), `/api/bookings/${draftId}/approve`, { method: 'POST' })).status, 404);
  });

  test('the response is no-store and carries no seq, change_seq or audience a member could line up', async () => {
    const res = await fetch(`${t.base}/api/chat/organizer`, { headers: t.as('alice') });
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const text = await res.text();
    assert.ok(!text.includes('change_seq'));
    assert.ok(!text.includes('audience'));
  });
});
