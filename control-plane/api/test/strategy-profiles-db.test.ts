/**
 * Owner dashboard F4 (docs/specs/sprint-10/x-owner-f4-strategy-profiles.md): the store for strategy profiles and limits.
 * Profiles, the default, assignments, an account's own limits, what applies to a call, what was used, and the limits reached.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { applyMigrations } from "../src/migrations.js";
import {
  accountStrategy, checkLimits, claimLimitNotice, deleteProfile, DuplicateProfileNameError, InvalidLimitsError, listLimitEvents, listProfiles,
  loadStrategy, MAX_PROFILES, NO_STRATEGY, periodStart, ProfileNotFoundError, readEnforcement, recordLimitEvent, resolveFor, saveProfile,
  setAccountLimits, setAccountProfile, TooManyProfilesError, usageTotals, usedOf, writeEnforcementState,
  type ProfileDocument, type StrategyLimit,
} from "../src/strategy-profiles.js";
import { testDatabaseUrl, testPool } from "./support/test-database.js";

const skip = !testDatabaseUrl();
const migrationsDir = fileURLToPath(new URL("../../db/migrations/", import.meta.url));
const suffix = randomBytes(4).toString("hex");
const id = (prefix: string) => `${prefix}_${suffix}${randomBytes(6).toString("hex")}`;
const WHO = `sha256:${"a".repeat(64)}`;
const NOW = new Date("2026-12-15T12:00:00Z");

let pool: pg.Pool;
async function user(status = "active"): Promise<string> {
  const userId = id("user");
  await pool.query("INSERT INTO control_plane.users(id, status, display_name) VALUES ($1, $2, 'n')", [userId, status]);
  return userId;
}
async function trip(ownerId?: string, slug = `f4-${randomBytes(5).toString("hex")}`): Promise<string> {
  const tripId = id("trip");
  await pool.query("INSERT INTO control_plane.trips(id, slug, lifecycle_state, title) VALUES ($1, $2, 'active', 't')", [tripId, slug]);
  if (ownerId) await pool.query("INSERT INTO control_plane.trip_memberships(id,trip_id,user_id,role,status) VALUES ($1,$2,$3,'owner','active')", [id("memb"), tripId, ownerId]);
  return tripId;
}
const stop = (over: Partial<StrategyLimit> = {}): StrategyLimit => ({ service: "all", subject: "user", unit: "tokens", period: "day", amount: 1000, atLimit: "stop", ...over });
const doc = (over: Partial<ProfileDocument> = {}): ProfileDocument => ({ name: `P ${randomBytes(3).toString("hex")}`, isDefault: false, unpricedUsdPerMillion: null, chains: {}, limits: [], ...over });
interface Use { at: string; service?: string; trip?: string | null; user?: string | null; provider?: string; model?: string; in?: number | null; out?: number | null; total?: number | null; cost?: number | null; source?: string | null; calls?: number }
async function used(row: Use): Promise<void> {
  await pool.query(
    `INSERT INTO control_plane.model_usage_events (id, occurred_at, trip_id, user_id, service, provider, model, input_tokens, output_tokens, total_tokens, outcome, calls, reported_cost_usd, cost_source)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'ok', $11, $12, $13)`,
    [`usg_${randomBytes(12).toString("hex")}`, row.at, row.trip ?? null, row.user ?? null, row.service ?? "relay.interpret", row.provider ?? "nobody", row.model ?? "unpriced-model",
      row.in ?? null, row.out ?? null, row.total ?? null, row.calls ?? 1, row.cost ?? null, row.source === undefined ? (row.cost != null ? "reported" : null) : row.source],
  );
}

describe("strategy profiles store", { skip: skip ? "no CONTROL_PLANE_TEST_DATABASE_URL" : false }, () => {
  before(async () => {
    pool = testPool();
    const client = await pool.connect();
    try {
      await client.query("DROP SCHEMA IF EXISTS control_plane CASCADE");
      await client.query("DROP TABLE IF EXISTS public.control_plane_schema_migrations");
      await applyMigrations(client, migrationsDir);
    } finally { client.release(); }
  });
  after(async () => { await pool.end(); });
  beforeEach(async () => {
    await pool.query("DELETE FROM control_plane.account_strategy");
    await pool.query("DELETE FROM control_plane.strategy_limits");
    await pool.query("DELETE FROM control_plane.strategy_profiles");
    await pool.query("DELETE FROM control_plane.limit_events");
    await pool.query("DELETE FROM control_plane.limit_enforcement_state");
    await pool.query("DELETE FROM control_plane.model_usage_events");
  });

  test("nothing saved is NO_STRATEGY, and resolves to nothing", async () => {
    const strategy = await loadStrategy(pool);
    assert.equal(strategy, NO_STRATEGY);
    assert.deepEqual(resolveFor(strategy, { userId: "user_aaaaaaaa", tripId: "trip_aaaaaaaa" }), { profile: null, profileSource: "none", chains: {}, limits: [] });
  });

  test("a profile is saved whole and read back: chains, limits, the ceiling", async () => {
    const saved = doc({
      name: "Free", unpricedUsdPerMillion: 15,
      chains: { interpret: { runner: "claude", model: "claude-haiku-5-5", fallbacks: [{ runner: "openrouter", model: "x/y" }] } },
      limits: [stop(), { service: "relay.extract", subject: "trip", unit: "cost", period: "month", amount: 2.5, atLimit: "switch", switchChain: { runner: "openrouter", model: "cheap/one" }, stopAmount: 5 }],
    });
    const profileId = await saveProfile(pool, null, saved, WHO);
    const [read] = await listProfiles(pool);
    assert.equal(read!.id, profileId);
    assert.equal(read!.name, "Free");
    assert.equal(read!.unpricedUsdPerMillion, 15);
    assert.deepEqual(read!.chains, saved.chains);
    assert.deepEqual(read!.limits, saved.limits);
    // Replacing it replaces everything: the old chain and limits are gone.
    await saveProfile(pool, profileId, doc({ name: "Free", limits: [stop({ amount: 7 })] }), WHO);
    const [again] = await listProfiles(pool);
    assert.deepEqual(again!.chains, {});
    assert.deepEqual(again!.limits, [stop({ amount: 7 })]);
    const history = await pool.query("SELECT what, subject_id FROM control_plane.strategy_history WHERE subject_id = $1", [profileId]);
    assert.equal(history.rowCount, 2);
  });

  test("the history cannot be changed or removed", async () => {
    const profileId = await saveProfile(pool, null, doc(), WHO);
    await assert.rejects(pool.query("UPDATE control_plane.strategy_history SET changed_by = $2 WHERE subject_id = $1", [profileId, `sha256:${"b".repeat(64)}`]), /append-only/);
    await assert.rejects(pool.query("DELETE FROM control_plane.strategy_history WHERE subject_id = $1", [profileId]), /append-only/);
  });

  test("one default: making a second profile the default takes it from the first", async () => {
    const first = await saveProfile(pool, null, doc({ name: "A", isDefault: true }), WHO);
    const second = await saveProfile(pool, null, doc({ name: "B", isDefault: true }), WHO);
    const strategy = await loadStrategy(pool);
    assert.equal(strategy.defaultProfileId, second);
    assert.equal(strategy.profiles.get(first)!.isDefault, false);
  });

  test("refusals: a duplicate name, an unknown id, a bad shape, the twenty-first profile", async () => {
    await saveProfile(pool, null, doc({ name: "Paid" }), WHO);
    await assert.rejects(saveProfile(pool, null, doc({ name: "paid" }), WHO), DuplicateProfileNameError);
    await assert.rejects(saveProfile(pool, `prof_${"0".repeat(24)}`, doc(), WHO), ProfileNotFoundError);
    await assert.rejects(saveProfile(pool, null, doc({ name: "bad/name" }), WHO), InvalidLimitsError);
    await assert.rejects(saveProfile(pool, null, doc({ limits: [stop(), stop()] }), WHO), InvalidLimitsError);
    for (let i = 1; i < MAX_PROFILES; i += 1) await saveProfile(pool, null, doc({ name: `N${i}` }), WHO);
    await assert.rejects(saveProfile(pool, null, doc({ name: "one too many" }), WHO), TooManyProfilesError);
    assert.equal((await listProfiles(pool)).length, MAX_PROFILES);
  });

  test("checkLimits names what is wrong", () => {
    assert.equal(checkLimits([stop()], "profile"), null);
    assert.equal(checkLimits([stop({ amount: null })], "profile"), "bad_amount");
    assert.equal(checkLimits([stop({ amount: null })], "user"), null);
    assert.equal(checkLimits([stop({ amount: 1.5 })], "profile"), "bad_amount");
    assert.equal(checkLimits([stop({ unit: "cost", amount: 1.5 })], "profile"), null);
    assert.equal(checkLimits([stop({ service: "companion" })], "profile"), "service_has_no_person");
    assert.equal(checkLimits([stop({ service: "relay.judge" })], "profile"), "service_has_no_person");
    assert.equal(checkLimits([stop({ service: "companion", subject: "trip", atLimit: "switch", switchChain: { runner: "claude", model: "m" } })], "profile"), "companion_cannot_switch");
    assert.equal(checkLimits([stop({ service: "relay.judge", subject: "trip", atLimit: "switch", switchChain: { runner: "claude", model: "m" } })], "profile"), "judge_cannot_switch");
    assert.equal(checkLimits([stop({ atLimit: "switch" })], "profile"), "switch_needs_chain");
    assert.equal(checkLimits([stop({ atLimit: "switch", switchChain: { runner: "claude", model: "m" }, stopAmount: 1000 })], "profile"), "bad_stop_amount");
    assert.equal(checkLimits([stop({ stopAmount: 2000 })], "profile"), "bad_stop_limit");
    assert.equal(checkLimits([stop({ service: "nope" as never })], "profile"), "bad_service");
  });

  test("an account has its assigned profile, else the default, else none; a deleted profile cannot be one that is assigned", async () => {
    const free = await saveProfile(pool, null, doc({ name: "Free", isDefault: true, limits: [stop({ amount: 100 })] }), WHO);
    const paid = await saveProfile(pool, null, doc({ name: "Paid", limits: [stop({ amount: 9000 })] }), WHO);
    const a = await user();
    const b = await user();
    assert.equal(await setAccountProfile(pool, a, paid, WHO), true);
    assert.equal(await setAccountProfile(pool, a, paid, WHO), false);
    let strategy = await loadStrategy(pool);
    assert.equal(resolveFor(strategy, { userId: a }).profile!.id, paid);
    assert.equal(resolveFor(strategy, { userId: a }).profileSource, "assigned");
    assert.equal(resolveFor(strategy, { userId: b }).profile!.id, free);
    assert.equal(resolveFor(strategy, { userId: b }).profileSource, "default");
    assert.equal(resolveFor(strategy, { userId: b }).limits[0]!.limit.amount, 100);
    assert.equal(await deleteProfile(pool, paid, WHO), "in_use");
    assert.equal(await setAccountProfile(pool, a, null, WHO), true);
    assert.equal(await setAccountProfile(pool, a, null, WHO), false);
    assert.equal(await deleteProfile(pool, paid, WHO), "deleted");
    assert.equal(await deleteProfile(pool, paid, WHO), "not_found");
    strategy = await loadStrategy(pool);
    assert.equal(resolveFor(strategy, { userId: a }).profile!.id, free);
  });

  test("an account's own limit replaces its profile's for that key, or switches it off; the source says which", async () => {
    const profileId = await saveProfile(pool, null, doc({ name: "Free", isDefault: true, unpricedUsdPerMillion: 20, limits: [stop({ amount: 100 }), stop({ period: "month", amount: 500 }), stop({ unit: "cost", amount: 1 })] }), WHO);
    const a = await user();
    await setAccountLimits(pool, a, [stop({ amount: 250 }), stop({ period: "month", amount: null })], WHO);
    const resolved = resolveFor(await loadStrategy(pool), { userId: a });
    const byKey = new Map(resolved.limits.map((entry) => [`${entry.limit.unit}/${entry.limit.period}`, entry]));
    assert.equal(byKey.size, 2);
    assert.equal(byKey.get("tokens/day")!.limit.amount, 250);
    assert.equal(byKey.get("tokens/day")!.source, "account");
    assert.equal(byKey.get("cost/day")!.source, "profile");
    assert.equal(byKey.get("cost/day")!.unpricedUsdPerMillion, 20);
    assert.equal(byKey.get("cost/day")!.profileId, profileId);
    assert.deepEqual((await accountStrategy(pool, a)).limits.map((limit) => limit.amount).sort(), [250, null].sort());
    await setAccountLimits(pool, a, [], WHO);
    assert.equal(resolveFor(await loadStrategy(pool), { userId: a }).limits.length, 3);
  });

  test("a trip's limits and, with no person, its chains come from its owner's profile; another trip's do not", async () => {
    const owner = await user();
    const other = await user();
    const member = await user();
    const mine = await trip(owner);
    const theirs = await trip(other);
    const nobody = await trip();
    const paid = await saveProfile(pool, null, doc({ name: "Paid", chains: { group_judge: { runner: "claude", model: "judge-model" } }, limits: [stop({ subject: "trip", service: "companion", amount: 50 }), stop({ amount: 10 })] }), WHO);
    await setAccountProfile(pool, owner, paid, WHO);
    const strategy = await loadStrategy(pool);
    const judged = resolveFor(strategy, { tripId: mine });
    assert.equal(judged.chains.group_judge!.model, "judge-model");
    assert.deepEqual(judged.limits.map((entry) => [entry.limit.subject, entry.subjectId, entry.accountId]), [["trip", mine, owner]]);
    // A member writing in the owner's trip: the member's own profile (none) for chains and per-person limits, the owner's for the trip.
    const asMember = resolveFor(strategy, { tripId: mine, userId: member });
    assert.equal(asMember.profile, null);
    assert.deepEqual(asMember.limits.map((entry) => entry.limit.subject), ["trip"]);
    assert.deepEqual(resolveFor(strategy, { tripId: theirs }).limits, []);
    assert.deepEqual(resolveFor(strategy, { tripId: nobody }).limits, []);
  });

  test("the relay is not served a deleted account's assignment and limits, or a retired trip", async () => {
    const profileId = await saveProfile(pool, null, doc({ name: "Paid", limits: [stop({ subject: "trip" })] }), WHO);
    const gone = await user();
    const owner = await user();
    const retired = await trip(owner, `retired-${randomBytes(5).toString("hex")}`);
    await setAccountProfile(pool, gone, profileId, WHO);
    await setAccountProfile(pool, owner, profileId, WHO);
    await setAccountLimits(pool, gone, [stop({ amount: 5 })], WHO);
    await pool.query("UPDATE control_plane.users SET status = 'deleted' WHERE id = $1", [gone]);
    // A deleted account does not hold its profile in place (boundary review L-2): it is not counted, and does not block a delete.
    assert.equal((await listProfiles(pool))[0]!.assignedAccounts, 1);
    const spare = await saveProfile(pool, null, doc({ name: "Spare" }), WHO);
    await pool.query("INSERT INTO control_plane.account_strategy (user_id, profile_id, changed_by) VALUES ($1, $2, $3) ON CONFLICT (user_id) DO UPDATE SET profile_id = EXCLUDED.profile_id", [gone, spare, WHO]);
    assert.equal(await deleteProfile(pool, spare, WHO), "deleted");
    const strategy = await loadStrategy(pool);
    assert.equal(strategy.assigned.has(gone), false);
    assert.equal(strategy.accountLimits.has(gone), false);
    assert.equal(strategy.tripOwner.has(retired), false);
    // Removing the account's row removes what it carried.
    await pool.query("DELETE FROM control_plane.users WHERE id = $1", [gone]);
    assert.deepEqual(await accountStrategy(pool, gone), { profileId: null, limits: [] });
  });

  test("usage is counted per person and per trip, for the UTC day and month, and never across", async () => {
    const a = await user();
    const b = await user();
    const t = await trip();
    await used({ at: "2026-12-15T00:00:00Z", user: a, trip: t, in: 100, out: 50, cost: 0.2 });
    await used({ at: "2026-12-14T23:59:59Z", user: a, trip: t, in: 1000, out: 0, cost: 1 });
    await used({ at: "2026-11-30T23:59:59Z", user: a, trip: t, in: 5000, out: 5000, cost: 9 });
    await used({ at: "2026-12-15T09:00:00Z", user: a, service: "relay.extract", in: 10, out: 5, cost: 0.05, calls: 1 });
    await used({ at: "2026-12-15T09:00:00Z", user: b, trip: t, in: 7, out: 3, cost: 0.01 });
    const forA = await usageTotals(pool, "user", a, NOW);
    assert.equal(forA.day.get("relay.interpret")!.tokens, 150);
    assert.equal(forA.month.get("relay.interpret")!.tokens, 1150);
    assert.equal(forA.day.get("all")!.tokens, 165);
    assert.ok(Math.abs(forA.day.get("all")!.costUsd - 0.25) < 1e-9);
    assert.ok(Math.abs(forA.month.get("all")!.costUsd - 1.25) < 1e-9);
    const forTrip = await usageTotals(pool, "trip", t, NOW);
    assert.equal(forTrip.day.get("all")!.tokens, 160);
    assert.equal((await usageTotals(pool, "user", b, NOW)).month.get("all")!.tokens, 10);
    assert.equal((await usageTotals(pool, "user", await user(), NOW)).day.size, 0);
    assert.equal(periodStart("month", NOW).toISOString(), "2026-12-01T00:00:00.000Z");
    assert.equal(periodStart("day", NOW).toISOString(), "2026-12-15T00:00:00.000Z");
  });

  test("a cost limit counts unpriced calls at the ceiling, or reports how many it left out (N4)", async () => {
    const a = await user();
    await used({ at: "2026-12-15T01:00:00Z", user: a, in: 100, out: 100, cost: 0.5 });
    await used({ at: "2026-12-15T02:00:00Z", user: a, in: 600_000, out: 400_000, calls: 3 });          // tokens, no cost, no price
    await used({ at: "2026-12-15T03:00:00Z", user: a, total: 2000 });                                  // a total only, no cost
    await used({ at: "2026-12-15T04:00:00Z", user: a, calls: 2 });                                     // nothing to count
    await used({ at: "2026-12-15T05:00:00Z", user: a, service: "companion", in: 9, out: 1, source: "deferred" }); // booked by a later reading
    const totals = await usageTotals(pool, "user", a, NOW);
    const key = { service: "all", subject: "user", unit: "cost", period: "day" } as const;
    assert.deepEqual(usedOf(totals, key, null), { used: 0.5, estimated: false, leftOutCalls: 6 });
    const atCeiling = usedOf(totals, key, 10);
    assert.ok(Math.abs(atCeiling.used - (0.5 + 1_002_000 * 10 / 1_000_000)) < 1e-9);
    assert.equal(atCeiling.estimated, true);
    assert.equal(atCeiling.leftOutCalls, 2);
    assert.deepEqual(usedOf(totals, { ...key, unit: "tokens" }, null), { used: 200 + 1_000_000 + 2000 + 10, estimated: false, leftOutCalls: 2 });
  });

  test("a call priced from the price table counts at that price, as the Cost page does", async () => {
    const a = await user();
    await pool.query(
      "INSERT INTO control_plane.model_prices (provider, model, effective_from, input_usd_per_million, output_usd_per_million, set_by) VALUES ('acme', 'priced', '2026-01-01', 2, 10, $1)",
      [WHO],
    );
    await used({ at: "2026-12-15T01:00:00Z", user: a, provider: "acme", model: "priced", in: 1_000_000, out: 100_000 });
    const totals = await usageTotals(pool, "user", a, NOW);
    assert.ok(Math.abs(totals.day.get("all")!.costUsd - 3) < 1e-9);
    assert.equal(totals.day.get("all")!.unpricedCalls, 0);
  });

  test("a limit reached is one record per limit and period, and exactly one caller gets to tell the person", async () => {
    const a = await user();
    const key = { service: "all", subject: "user", unit: "tokens", period: "day" } as const;
    const base = { key, subjectId: a, now: NOW, amount: 100, estimated: false, userId: a };
    const first = await recordLimitEvent(pool, { ...base, action: "switch", used: 120, refused: false });
    const second = await recordLimitEvent(pool, { ...base, action: "stop", used: 310, refused: true });
    const third = await recordLimitEvent(pool, { ...base, action: "switch", used: 300, refused: true });
    assert.equal(first.id, second.id);
    assert.equal(third.id, first.id);
    assert.equal(first.told, false);
    const claims = await Promise.all(Array.from({ length: 8 }, () => claimLimitNotice(pool, first.id)));
    assert.equal(claims.filter(Boolean).length, 1);
    assert.equal((await recordLimitEvent(pool, { ...base, action: "stop", used: 400, refused: true })).told, true);
    // The next day is a new record, and so is another person.
    const tomorrow = await recordLimitEvent(pool, { ...base, now: new Date("2026-12-16T00:00:01Z"), action: "stop", used: 100, refused: true });
    assert.notEqual(tomorrow.id, first.id);
    const b = await user();
    await recordLimitEvent(pool, { ...base, subjectId: b, userId: b, action: "stop", used: 100, refused: true });
    const mine = await listLimitEvents(pool, { userId: a });
    assert.equal(mine.length, 2);
    const today = mine.find((event) => event.id === first.id)!;
    assert.equal(today.action, "stop");
    assert.equal(today.used, 400);
    assert.equal(today.callsRefused, 3);
    assert.equal(today.periodStart, "2026-12-15");
    assert.ok(today.toldAt);
    assert.equal((await listLimitEvents(pool)).length, 3);
  });

  test("enforcement is off with no report or a stale one, on when the relay says so, and not enforced when the ledger is off or a read failed", async () => {
    const now = new Date();
    assert.deepEqual(await readEnforcement(pool, now), { state: "off", reason: "no_report" });
    await writeEnforcementState(pool, "relay", { enabled: false, ledgerOn: true });
    assert.deepEqual(await readEnforcement(pool, now), { state: "off", reason: "switch_off" });
    await writeEnforcementState(pool, "relay", { enabled: true, ledgerOn: false });
    assert.deepEqual(await readEnforcement(pool, new Date()), { state: "not_enforced", reason: "ledger_off" });
    await writeEnforcementState(pool, "relay", { enabled: true, ledgerOn: true });
    assert.deepEqual(await readEnforcement(pool, new Date()), { state: "on" });
    await writeEnforcementState(pool, "relay", { enabled: true, ledgerOn: true, error: "usage_read_failed" });
    assert.deepEqual(await readEnforcement(pool, new Date()), { state: "not_enforced", reason: "usage_read_failed" });
    await writeEnforcementState(pool, "relay", { enabled: true, ledgerOn: true, error: "password=hunter2 at 10.0.0.1" });
    assert.deepEqual(await readEnforcement(pool, new Date()), { state: "not_enforced", reason: "unknown" });
    assert.deepEqual(await readEnforcement(pool, new Date(Date.now() + 10 * 60_000)), { state: "off", reason: "no_report" });
  });
});
