/**
 * telegram-claim-first-boot.test.js: a participant's telegram claim that is already in trip.config.json reaches the database on the
 * FIRST boot of a fresh data directory (boundary review 2026-12-06, F2 of #831). The boot sync used to run before initData() seeded the
 * users, so on an empty table it updated nothing and the claim appeared only at the second boot; until then the roster, the photo
 * attribution and the "a claimed id cannot become a login id" check did not see it.
 *
 * A claim that two participants both hold (a hand-edited config) keeps the first and logs `Skipped telegram_claim_id sync for <name>`,
 * on the first boot as on every later one, and the server still comes up.
 */
import { test } from 'node:test';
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
const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '..');
const FIXTURE = JSON.parse(readFileSync(join(HERE, 'fixtures', 'trip.config.json'), 'utf8'));

/** Boots the real server on `dataDir` (fresh, or the one a previous boot left) and stops it once `fn` has run. */
async function boot(dataDir, fn, { fresh = true } = {}) {
  const port = await freePort();
  const proc = spawn('node', [join(REPO, 'server', 'server.js')], {
    cwd: join(REPO, 'server'),
    env: { ...process.env, PORT: String(port), TRIP_DIR: join(dataDir, 'trip'), DATA_DIR: dataDir, SITE_DIR: join(dataDir, 'site'),
      AVATARS_DIR: join(dataDir, 'avatars'), JWT_SECRET: 'test-secret-000', IMMICH_URL: '', IMMICH_API_KEY: '', HERMES_API_KEY: 'test-hermes-key',
      SEED_PASSWORD: '1234', PLACE_LOOKUP: 'off' },
  });
  let log = '';
  proc.stderr.on('data', (c) => { log += c; });
  proc.stdout.on('data', (c) => { log += c; });
  try {
    await new Promise((resolve, reject) => {
      const timer = setInterval(() => { if (log.includes('Trip server running on')) { clearInterval(timer); resolve(); } }, 20);
      proc.on('exit', (code) => { clearInterval(timer); reject(new Error(`server exited ${code}: ${log}`)); });
      setTimeout(() => { clearInterval(timer); reject(new Error(`boot timeout: ${log}`)); }, 15_000);
    });
    // The users are seeded after the port opens (bcrypt); "Users ready." is printed after the claim sync, so read only then.
    const claims = async () => {
      if (fresh) { // a later boot finds its users already there and prints nothing
        for (let i = 0; i < 100 && !log.includes('Users ready.'); i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
        assert.ok(log.includes('Users ready.'), `users were never seeded: ${log}`);
      }
      const db = new Database(join(dataDir, 'trip.db'), { readonly: true });
      try { return Object.fromEntries(db.prepare('SELECT username, telegram_claim_id AS c FROM users').all().map((r) => [r.username, r.c])); } finally { db.close(); }
    };
    // stdout and stderr are separate pipes, so a line on one may arrive after a line on the other: wait for it.
    const logged = async (pattern) => {
      for (let i = 0; i < 40 && !pattern.test(log); i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
      return pattern.test(log);
    };
    return await fn({ claims, logged });
  } finally {
    proc.kill();
    await new Promise((resolve) => { proc.on('exit', resolve); setTimeout(resolve, 2000); });
  }
}

function freshDataDir(claims) {
  const dataDir = mkdtempSync(join(tmpdir(), 'claim-first-boot-'));
  const tripDir = join(dataDir, 'trip');
  cpSync(join(HERE, 'fixtures'), tripDir, { recursive: true });
  mkdirSync(join(dataDir, 'site'), { recursive: true });
  const cfg = JSON.parse(JSON.stringify(FIXTURE));
  for (const [username, claim] of Object.entries(claims)) cfg.participants.find((p) => p.username === username).telegram_claim_id = claim;
  writeFileSync(join(tripDir, 'trip.config.json'), JSON.stringify(cfg, null, 2));
  return dataDir;
}

test('a claim already in the config is in the database after the FIRST boot of a fresh data directory', async () => {
  const dataDir = freshDataDir({ bob: '900123' });
  try {
    await boot(dataDir, async ({ claims }) => {
      assert.deepEqual(await claims(), { alice: null, bob: '900123', eve: null });
    });
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

test('two participants holding the same claim: the first keeps it, the second is skipped and logged, on the first boot and on the second, and the server comes up', async () => {
  const dataDir = freshDataDir({ bob: '900123', eve: '900123' });
  try {
    await boot(dataDir, async ({ claims, logged }) => {
      assert.deepEqual(await claims(), { alice: null, bob: '900123', eve: null });
      assert.ok(await logged(/Skipped telegram_claim_id sync for eve: UNIQUE constraint failed/), 'the skipped claim is logged');
    });
    await boot(dataDir, async ({ claims, logged }) => {
      assert.deepEqual(await claims(), { alice: null, bob: '900123', eve: null });
      assert.ok(await logged(/Skipped telegram_claim_id sync for eve: UNIQUE constraint failed/), 'the skipped claim is logged');
    }, { fresh: false });
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});
