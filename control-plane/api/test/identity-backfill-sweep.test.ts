/**
 * The relay's standing identity backfill (`identity/backfill-sweep.ts`) and the operator's command (`identity/backfill-run.ts`).
 *
 * The sweep: due once when the switch is first seen on, then hourly; a trip that is off is never listed or touched; bounded concurrency; an
 * error is one fixed-word line and a short retry. The command: dry run by default, refuses unknown trips and unknown flags.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, test } from "node:test";
import type pg from "pg";
import { setFeatureSwitch } from "../src/feature-switches.js";
import { backfillTripIdentities, type BackfillReport } from "../src/identity/backfill.js";
import { BACKFILL_EVERY_MS, BACKFILL_MAX_CONCURRENT, BACKFILL_RETRY_AFTER_MS, startIdentityBackfillSweep, sweepIdentityBackfill, type BackfillSweepState } from "../src/identity/backfill-sweep.js";
import { parseBackfillArgs, runBackfillCli, siteReaderFromEnv } from "../src/identity/backfill-run.js";
import { testDatabaseUrl } from "./support/test-database.js";
import { freshDatabase, mkMember, mkTrip, mkUser } from "./support/whatsapp-fixture.js";

const SKIP = !testDatabaseUrl();
const hex = (n = 16) => randomBytes(n).toString("hex");

const done: BackfillReport = {
  kind: "done", dryRun: false, switchOn: true, conflicts: 0,
  steps: Object.fromEntries(["telegramLinks", "whatsappLinks", "presence", "site"].map((s) => [s, { read: 0, created: 0, updated: 0, unchanged: 0, conflicts: 0, skipped: 0, cleared: 0, failed: 0 }])) as never,
  site: { roster: "no_reader", senders: "no_reader", telegram: "no_reader" },
};

describe("the schedule (no database)", () => {
  test("starting it sets one delayed run and one repeat, both unref'd; stopping clears them; a round still running is not started twice", async () => {
    const timers: Array<{ kind: string; fn: () => void; ms: number; cleared: boolean; unref: boolean }> = [];
    const scheduler = {
      setTimeout: (fn: () => void, ms: number) => { const t = { kind: "timeout", fn, ms, cleared: false, unref: false }; timers.push(t); return { unref: () => { t.unref = true; } }; },
      setInterval: (fn: () => void, ms: number) => { const t = { kind: "interval", fn, ms, cleared: false, unref: false }; timers.push(t); return { unref: () => { t.unref = true; } }; },
      clearTimeout: () => { timers[0]!.cleared = true; }, clearInterval: () => { timers[1]!.cleared = true; },
    };
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const db = { query: async () => { calls += 1; await gate; return { rows: [] }; } } as unknown as pg.Pool;
    const lines: string[] = [];
    const stop = startIdentityBackfillSweep({ db, log: (l) => lines.push(l) }, { scheduler, startDelayMs: 7, tickMs: 11 });
    assert.equal(lines.filter((l) => l.includes("identity.backfill_site_inactive")).length, 1, "no site reader: said once, in fixed words");
    assert.deepEqual(timers.map((t) => [t.kind, t.ms, t.unref]), [["timeout", 7, true], ["interval", 11, true]]);
    timers[0]!.fn(); timers[1]!.fn(); timers[1]!.fn();
    assert.equal(calls, 1, "the second and third tick found a round running");
    release();
    stop();
    assert.deepEqual(timers.map((t) => t.cleared), [true, true]);
    timers[1]!.fn();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls, 1, "a stopped sweep does nothing");
  });
});

describe("the sweep (database)", { skip: SKIP }, () => {
  let pool: pg.Pool;
  before(async () => { pool = await freshDatabase(); });
  after(async () => { await pool?.end(); });

  const trip = async (on: boolean) => {
    const tripId = await mkTrip(pool);
    await mkMember(pool, tripId, await mkUser(pool, "Dana"), "owner");
    if (on) assert.ok((await setFeatureSwitch(pool, { switch: "single_identity", enabled: true, scope: "trip", trip: tripId, live: true, by: "test" })).ok);
    return tripId;
  };
  const toggle = async (tripId: string, enabled: boolean) => assert.ok((await setFeatureSwitch(pool, { switch: "single_identity", enabled, scope: "trip", trip: tripId, live: true, by: "test" })).ok);

  test("a trip is run once when its switch is first seen on, not again within the hour, and again after it; a trip that is off is never run", async () => {
    const on = await trip(true), off = await trip(false);
    const ran: string[] = [];
    let at = 1_000_000;
    const state: BackfillSweepState = new Map();
    const deps = { db: pool, now: () => at, backfill: (async (_db: unknown, tripId: string) => { ran.push(tripId); return done; }) as typeof backfillTripIdentities };
    const first = await sweepIdentityBackfill(deps, state);
    assert.ok(ran.includes(on) && !ran.includes(off), "only the trip with the switch on");
    assert.equal(first.failed, 0);
    const count = ran.filter((t) => t === on).length;
    at += BACKFILL_EVERY_MS - 1;
    await sweepIdentityBackfill(deps, state);
    assert.equal(ran.filter((t) => t === on).length, count, "inside the hour: not again");
    at += 2;
    await sweepIdentityBackfill(deps, state);
    assert.equal(ran.filter((t) => t === on).length, count + 1, "after the hour: again");
  });
  test("switching off and on again runs the trip at once (it was forgotten while off)", async () => {
    const tripId = await trip(true);
    const ran: string[] = [];
    let at = 5_000_000;
    const state: BackfillSweepState = new Map();
    const deps = { db: pool, now: () => at, backfill: (async (_db: unknown, id: string) => { ran.push(id); return done; }) as typeof backfillTripIdentities };
    await sweepIdentityBackfill(deps, state);
    const first = ran.filter((t) => t === tripId).length;
    assert.equal(first, 1);
    await toggle(tripId, false);
    at += 60_000;
    await sweepIdentityBackfill(deps, state);
    assert.ok(!state.has(tripId), "forgotten while off");
    assert.equal(ran.filter((t) => t === tripId).length, 1, "and not run while off");
    await toggle(tripId, true);
    at += 60_000;
    await sweepIdentityBackfill(deps, state);
    assert.equal(ran.filter((t) => t === tripId).length, 2, "run again as soon as the switch was seen on");
  });
  test("concurrency is bounded; a failure is one fixed-word line with no trip, the others still run, and the failed trip is retried soon, not in an hour", async () => {
    const trips = await Promise.all([trip(true), trip(true), trip(true), trip(true), trip(true)]);
    let active = 0, peak = 0;
    const lines: string[] = [];
    let at = 9_000_000;
    const ran: string[] = [];
    const state: BackfillSweepState = new Map();
    const failing = trips[2]!;
    const deps = {
      db: pool, now: () => at, log: (line: string) => lines.push(line),
      backfill: (async (_db: unknown, id: string) => {
        active += 1; peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 20));
        active -= 1; ran.push(id);
        if (id === failing) throw Object.assign(new Error(`lock timeout for ${id} postgres://u:secret@h/db`), { code: "55P03" });
        return done;
      }) as typeof backfillTripIdentities,
    };
    const round = await sweepIdentityBackfill(deps, state);
    assert.ok(peak <= BACKFILL_MAX_CONCURRENT && peak >= 1, `peak ${peak}`);
    for (const t of trips) assert.ok(ran.includes(t));
    assert.equal(round.failed, 1);
    const failed = lines.filter((l) => l.includes("identity.backfill_failed"));
    assert.equal(failed.length, 1);
    assert.match(failed[0]!, /55P03/);
    assert.ok(!failed[0]!.includes(failing) && !failed[0]!.includes("secret") && !failed[0]!.includes("lock timeout"));
    at += BACKFILL_RETRY_AFTER_MS + 1;
    const before = ran.filter((t) => t === failing).length;
    await sweepIdentityBackfill(deps, state);
    assert.equal(ran.filter((t) => t === failing).length, before + 1, "retried after the short back-off");
    assert.equal(ran.filter((t) => t === trips[0]).length, 1, "the others wait their hour");
  });
  test("a database that cannot list the trips is one fixed line and nothing else", async () => {
    const lines: string[] = [];
    const db = { query: async () => { throw Object.assign(new Error("boom postgres://x:y@z/w"), { code: "08006" }); } } as unknown as pg.Pool;
    const round = await sweepIdentityBackfill({ db, log: (l) => lines.push(l) }, new Map());
    assert.deepEqual(round, { listed: 0, ran: 0, failed: 1 });
    assert.ok(lines.length === 1 && lines[0]!.includes("08006") && !lines[0]!.includes("postgres"));
  });
  test("end to end with the real backfill: the switch seen on copies the old links; a sweep with the switch off writes and reads nothing of the new table", async () => {
    const off = await trip(false), on = await trip(true);
    for (const tripId of [off, on]) {
      await pool.query(
        `INSERT INTO control_plane.trip_person_links (id, trip_id, telegram_user_id, participant_username, display_name, role, verified_via, platform)
         VALUES ($1, $2, $3, 'zack', 'Zack', 'participant', 'group_chat_claim', 'telegram')`, [`tpl_${hex()}`, tripId, String(Math.floor(Math.random() * 1e9) + 1e9)]);
    }
    await sweepIdentityBackfill({ db: pool }, new Map());
    const count = async (tripId: string) => Number((await pool.query("SELECT count(*) FROM control_plane.trip_identities WHERE trip_id = $1", [tripId])).rows[0].count);
    assert.equal(await count(on), 1);
    assert.equal(await count(off), 0);
  });
});

describe("the command", () => {
  test("flags: --trip, --execute, --database-url; anything else is unknown", () => {
    assert.deepEqual(parseBackfillArgs(["--trip", "abc"]), { trip: "abc", execute: false, databaseUrl: null, unknown: [] });
    assert.deepEqual(parseBackfillArgs(["--trip=abc", "--execute", "--database-url=x"]), { trip: "abc", execute: true, databaseUrl: "x", unknown: [] });
    assert.deepEqual(parseBackfillArgs(["--trip", "abc", "--force", "positional"]).unknown, ["--force", "<argument>"]);
  });
  test("the site reader comes from the environment, only with an origin AND a key, and the key file is read", () => {
    assert.equal(siteReaderFromEnv({}, () => ""), null);
    assert.equal(siteReaderFromEnv({ IDENTITY_BACKFILL_RUNTIME_ORIGIN: "http://x" }, () => ""), null);
    assert.ok(siteReaderFromEnv({ IDENTITY_BACKFILL_RUNTIME_ORIGIN: "http://x", IDENTITY_BACKFILL_EXCHANGE_KEY: "k" }, () => ""));
    assert.ok(siteReaderFromEnv({ IDENTITY_BACKFILL_RUNTIME_ORIGIN: "http://x", IDENTITY_BACKFILL_EXCHANGE_KEY_FILE: "/f" }, (path) => (path === "/f" ? "k\n" : "")));
  });
  test("a call without --trip, or with an unknown flag, is refused with the usage and never touches the database", async () => {
    const out: string[] = [], err: string[] = [];
    const db = { query: () => { throw new Error("must not be called"); }, connect: () => { throw new Error("must not be called"); } } as unknown as pg.Pool;
    assert.equal(await runBackfillCli([], { db, siteReader: null, io: { out: (t) => out.push(t), err: (t) => err.push(t) } }), 2);
    assert.equal(await runBackfillCli(["--trip", "x", "--force"], { db, siteReader: null, io: { out: (t) => out.push(t), err: (t) => err.push(t) } }), 2);
    assert.match(err.join(""), /usage: identity-backfill/);
    assert.equal(out.length, 0);
  });
});

describe("the command (database)", { skip: SKIP }, () => {
  let pool: pg.Pool;
  before(async () => { pool = await freshDatabase(); });
  after(async () => { await pool?.end(); });
  const io = () => { const out: string[] = [], err: string[] = []; return { out, err, io: { out: (t: string) => out.push(t), err: (t: string) => err.push(t) } }; };

  test("an unknown trip is refused (exit 2) and nothing is written", async () => {
    const { err, io: sink } = io();
    assert.equal(await runBackfillCli(["--trip", "no-such-trip"], { db: pool, siteReader: null, io: sink }), 2);
    assert.match(err.join(""), /no such trip/);
  });
  test("the default is a dry run (counts, nothing written); --execute with the switch off is refused and writes nothing; --execute with it on writes", async () => {
    const tripId = await mkTrip(pool);
    await mkMember(pool, tripId, await mkUser(pool, "Dana"), "owner");
    await pool.query(
      `INSERT INTO control_plane.trip_person_links (id, trip_id, telegram_user_id, participant_username, display_name, role, verified_via, platform)
       VALUES ($1, $2, '4440001', 'dana', 'Dana', 'organizer', 'interview_chat', 'telegram')`, [`tpl_${hex()}`, tripId]);
    const count = async () => Number((await pool.query("SELECT count(*) FROM control_plane.trip_identities WHERE trip_id = $1", [tripId])).rows[0].count);
    const slug = (await pool.query("SELECT slug FROM control_plane.trips WHERE id = $1", [tripId])).rows[0].slug as string;

    const dry = io();
    assert.equal(await runBackfillCli(["--trip", slug], { db: pool, siteReader: null, io: dry.io }), 0);
    assert.match(dry.err.join(""), /single_identity is off.*never touches the new table/s, "a dry run of an off trip reads nothing and says so");
    assert.equal(dry.out.join(""), "");
    assert.equal(await count(), 0);

    const refused = io();
    assert.equal(await runBackfillCli(["--trip", slug, "--execute"], { db: pool, siteReader: null, io: refused.io }), 1);
    assert.match(refused.err.join(""), /single_identity is off/);
    assert.equal(await count(), 0);

    assert.ok((await setFeatureSwitch(pool, { switch: "single_identity", enabled: true, scope: "trip", trip: tripId, live: true, by: "test" })).ok);
    const preview = io();
    assert.equal(await runBackfillCli(["--trip", slug], { db: pool, siteReader: null, io: preview.io }), 0);
    assert.match(preview.out.join(""), /DRY RUN, nothing written/); assert.match(preview.out.join(""), /telegramLinks\s+read 1\s+created 1/);
    assert.match(preview.out.join(""), /single_identity is on/);
    assert.equal(await count(), 0, "the dry run of an ON trip writes nothing");
    const run = io();
    assert.equal(await runBackfillCli(["--trip", tripId, "--execute"], { db: pool, siteReader: null, io: run.io }), 0);
    assert.ok(!/DRY RUN/.test(run.out.join("")));
    assert.equal(await count(), 1);
    assert.ok(!run.out.join("").includes("dana") && !run.out.join("").includes("4440001"), "counts only");
  });
});
