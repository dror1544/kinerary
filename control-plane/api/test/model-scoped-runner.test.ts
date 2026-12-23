/**
 * Owner dashboard F3 part A (docs/specs/sprint-10/x-owner-f3-scoped-bindings.md, sections 3 and 5): a call resolves its model
 * chain per account, then per trip, then global, then the environment — the first that exists AND builds serves.
 *
 * The first describe is AC-F3-1: with no scoped chain applied, every answer is the one `main` gave.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { withUsageLedger, type UsageLedger } from "../src/usage-ledger.js";
import { applyMigrations } from "../src/migrations.js";
import { NO_SCOPED_BINDINGS, setScopedBinding, type ScopedBindings } from "../src/model-bindings.js";
import type { RunnerResult, StructuredModelRequest, StructuredModelRunner } from "../src/model-runner.js";
import {
  handleModelCommand, resetCodexProbeMemo, startTaskOverrideRefresh, switchableRunner, type ChainEntry, type TaskBinding,
} from "../src/model-task-settings.js";
import { testDatabaseUrl, testPool } from "./support/test-database.js";

function named(provider: string, model: string): StructuredModelRunner {
  return {
    describe: () => ({ provider, model }),
    async run<T>(req: StructuredModelRequest<T>): Promise<RunnerResult<T>> {
      return { ok: true, value: req.parse({ served: `${provider}:${model}` }) as T, attempts: 1, ms: 0 };
    },
  };
}
const identity = (raw: unknown) => raw;
const servedBy = async (runner: StructuredModelRunner, task: string, attribution?: { tripId?: string; userId?: string }) => {
  const result = await runner.run({ task, prompt: "p", parse: identity, ...(attribution ? { attribution } : {}) });
  return result.ok ? (result.value as { served: string }).served : `failed:${result.reason}`;
};
const scoped = (parts: { trip?: Record<string, Record<string, TaskBinding>>; user?: Record<string, Record<string, TaskBinding>> }): ScopedBindings => {
  const toMap = (input: Record<string, Record<string, TaskBinding>> = {}) =>
    new Map(Object.entries(input).map(([id, tasks]) => [id, new Map(Object.entries(tasks))]));
  return { trip: toMap(parts.trip), user: toMap(parts.user) };
};
/** Builds every runner except the providers named in `cannot`. */
const builder = (builds: string[] = [], cannot: readonly string[] = []) => (_task: string, entry: ChainEntry) => {
  builds.push(`${entry.runner}:${entry.model}`);
  return cannot.includes(entry.runner) ? undefined : named(entry.runner, entry.model);
};
const ENV = () => named("claude", "env-model");
const GLOBAL: TaskBinding = { runner: "codex", model: "global-model" };

describe("AC-F3-1: no scoped chain, nothing changes", () => {
  test("a call with or without attribution is served by the global override, then the environment, exactly as before", async () => {
    const runner = switchableRunner(ENV(), builder());
    const who = { tripId: "t1", userId: "u1" };
    assert.equal(await servedBy(runner, "interpret"), "claude:env-model");
    assert.equal(await servedBy(runner, "interpret", who), "claude:env-model", "attribution alone routes nothing");

    runner.apply(new Map([["interpret", GLOBAL]]));
    assert.equal(await servedBy(runner, "interpret"), "codex:global-model");
    assert.equal(await servedBy(runner, "interpret", who), "codex:global-model");
    assert.equal(await servedBy(runner, "extract_intake", who), "claude:env-model", "another task is untouched");
  });

  test("applyScoped with nothing, and never calling it, answer the same", async () => {
    const never = switchableRunner(ENV(), builder());
    const empty = switchableRunner(ENV(), builder());
    empty.applyScoped(NO_SCOPED_BINDINGS);
    for (const runner of [never, empty]) {
      runner.apply(new Map([["interpret", GLOBAL]]));
      assert.deepEqual(runner.effective("interpret"), { binding: GLOBAL, source: "override" });
      assert.deepEqual(runner.effective("interpret", { tripId: "t1", userId: "u1" }), { binding: GLOBAL, source: "override" });
      assert.deepEqual(runner.effective("extract_intake"), { binding: { runner: "claude", model: "env-model" }, source: "environment" });
      assert.deepEqual(runner.describe?.("interpret"), { provider: "codex", model: "global-model" });
    }
  });

  test("a scoped chain for a task with no override leaves the other tasks and the other people on the environment", async () => {
    const runner = switchableRunner(ENV(), builder());
    runner.applyScoped(scoped({ trip: { t1: { interpret: { runner: "openrouter", model: "x/trip" } } } }));
    assert.equal(await servedBy(runner, "extract_intake", { tripId: "t1" }), "claude:env-model");
    assert.equal(await servedBy(runner, "interpret", { tripId: "t2" }), "claude:env-model");
    assert.equal(await servedBy(runner, "interpret"), "claude:env-model");
  });
});

describe("resolution order", () => {
  const trip: TaskBinding = { runner: "openrouter", model: "x/trip" };
  const user: TaskBinding = { runner: "claude", model: "user-model" };
  const setup = () => {
    const runner = switchableRunner(ENV(), builder());
    runner.apply(new Map([["interpret", GLOBAL]]));
    runner.applyScoped(scoped({ trip: { t1: { interpret: trip } }, user: { u1: { interpret: user } } }));
    return runner;
  };

  test("the account's chain wins over the trip's, the trip's over the global, the global over the environment", async () => {
    const runner = setup();
    assert.equal(await servedBy(runner, "interpret", { tripId: "t1", userId: "u1" }), "claude:user-model");
    assert.equal(await servedBy(runner, "interpret", { tripId: "t1" }), "openrouter:x/trip");
    assert.equal(await servedBy(runner, "interpret", { tripId: "t1", userId: "someone-else" }), "openrouter:x/trip");
    assert.equal(await servedBy(runner, "interpret", { tripId: "t2", userId: "u1" }), "claude:user-model", "the account follows the person to any trip");
    assert.equal(await servedBy(runner, "interpret", { tripId: "t2" }), "codex:global-model");
    assert.equal(await servedBy(runner, "interpret"), "codex:global-model");
    assert.equal(await servedBy(runner, "extract_intake", { tripId: "t1", userId: "u1" }), "claude:env-model");
  });

  test("removing a scoped chain returns the call to the next scope down, between calls", async () => {
    const runner = setup();
    runner.applyScoped(scoped({ trip: { t1: { interpret: trip } } }));
    assert.equal(await servedBy(runner, "interpret", { tripId: "t1", userId: "u1" }), "openrouter:x/trip");
    runner.applyScoped(NO_SCOPED_BINDINGS);
    assert.equal(await servedBy(runner, "interpret", { tripId: "t1", userId: "u1" }), "codex:global-model");
  });

  test("effective names the account or trip as the source, and only when asked with who", () => {
    const runner = setup();
    assert.deepEqual(runner.effective("interpret", { tripId: "t1", userId: "u1" }), { binding: user, source: "account" });
    assert.deepEqual(runner.effective("interpret", { tripId: "t1" }), { binding: trip, source: "trip" });
    assert.deepEqual(runner.effective("interpret", { tripId: "t2", userId: "nobody" }), { binding: GLOBAL, source: "override" });
    assert.deepEqual(runner.effective("interpret"), { binding: GLOBAL, source: "override" });
    assert.deepEqual(runner.effective("extract_intake", { tripId: "t1", userId: "u1" }), {
      binding: { runner: "claude", model: "env-model" }, source: "environment",
    });
  });

  test("describe and describeFallback stay global: the runtime report is per functionality", () => {
    const runner = setup();
    assert.deepEqual(runner.describe?.("interpret"), { provider: "codex", model: "global-model" });
  });

  test("a chain with fallbacks at a scope is a chain: the quota fallback is behind its first entry", async () => {
    const runner = switchableRunner(ENV(), builder());
    runner.applyScoped(scoped({ trip: { t1: { interpret: { runner: "claude", model: "a", fallbacks: [{ runner: "openrouter", model: "x/b" }] } } } }));
    assert.deepEqual(runner.effective("interpret", { tripId: "t1" }).binding, { runner: "claude", model: "a", fallbacks: [{ runner: "openrouter", model: "x/b" }] });
    assert.equal(await servedBy(runner, "interpret", { tripId: "t1" }), "claude:a");
  });

  test("a call in flight finishes on the chain it started with", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const slow: StructuredModelRunner = {
      async run<T>(req: StructuredModelRequest<T>): Promise<RunnerResult<T>> {
        await gate;
        return { ok: true, value: req.parse({ served: "env" }) as T, attempts: 1, ms: 0 };
      },
    };
    const runner = switchableRunner(slow, builder());
    const inFlight = runner.run({ task: "interpret", prompt: "p", parse: identity, attribution: { tripId: "t1" } });
    runner.applyScoped(scoped({ trip: { t1: { interpret: trip } } }));
    release();
    const result = await inFlight;
    assert.deepEqual(result.ok && result.value, { served: "env" });
  });
});

describe("the usage ledger names the model that served a scoped call", () => {
  test("a call served by a trip's or an account's chain is recorded under that chain's model, not the global one", async () => {
    const rows: Array<{ tripId?: string | null; userId?: string | null; provider?: string | null; model?: string | null }> = [];
    const ledger = { record: (row: (typeof rows)[number]) => { rows.push(row); } } as unknown as UsageLedger;
    const switchable = switchableRunner(ENV(), builder());
    switchable.apply(new Map([["interpret", GLOBAL]]));
    switchable.applyScoped(scoped({ trip: { t1: { interpret: { runner: "openrouter", model: "x/trip" } } }, user: { u1: { interpret: { runner: "claude", model: "user-model" } } } }));
    const runner = withUsageLedger(switchable, ledger);

    await servedBy(runner, "interpret", { tripId: "t1", userId: "u1" });
    await servedBy(runner, "interpret", { tripId: "t1" });
    await servedBy(runner, "interpret", { tripId: "t2" });
    await servedBy(runner, "extract_intake", { tripId: "t1" });
    assert.deepEqual(rows.map((r) => [r.userId, r.provider, r.model]), [
      ["u1", "claude", "user-model"],
      [null, "openrouter", "x/trip"],
      [null, "codex", "global-model"],
      [null, "claude", "env-model"],
    ]);
  });
});

describe("AC-F3-2: a scoped chain that cannot be built does not serve", () => {
  test("an account chain with no key is skipped for the trip's; a trip chain with one is skipped for the global", async () => {
    const runner = switchableRunner(ENV(), builder([], ["openrouter"]));
    runner.apply(new Map([["interpret", GLOBAL]]));
    runner.applyScoped(scoped({
      trip: { t1: { interpret: { runner: "claude", model: "trip-ok" } }, t2: { interpret: { runner: "openrouter", model: "x/trip" } } },
      user: { u1: { interpret: { runner: "openrouter", model: "x/user" } } },
    }));
    assert.equal(await servedBy(runner, "interpret", { tripId: "t1", userId: "u1" }), "claude:trip-ok", "the account's chain cannot build");
    assert.equal(await servedBy(runner, "interpret", { tripId: "t2", userId: "u1" }), "codex:global-model", "both cannot build");
    assert.deepEqual(runner.effective("interpret", { tripId: "t2", userId: "u1" }), { binding: GLOBAL, source: "override" });
    assert.deepEqual(runner.effective("interpret", { tripId: "t1", userId: "u1" }).source, "trip");
  });

  test("a chain whose FALLBACK cannot build is no chain at all, as for a global one", async () => {
    const runner = switchableRunner(ENV(), builder([], ["openrouter"]));
    runner.applyScoped(scoped({ trip: { t1: { interpret: { runner: "claude", model: "a", fallbacks: [{ runner: "openrouter", model: "x/b" }] } } } }));
    assert.equal(await servedBy(runner, "interpret", { tripId: "t1" }), "claude:env-model");
    assert.equal(runner.effective("interpret", { tripId: "t1" }).source, "environment");
  });

  test("nothing at any scope builds: the environment serves", async () => {
    const runner = switchableRunner(ENV(), builder([], ["openrouter"]));
    runner.applyScoped(scoped({ user: { u1: { interpret: { runner: "openrouter", model: "x/user" } } } }));
    assert.equal(await servedBy(runner, "interpret", { userId: "u1" }), "claude:env-model");
  });
});

describe("the built-runner memo", () => {
  test("a scoped chain equal to the global one shares its runner; a different one is built on its own", async () => {
    const builds: string[] = [];
    const runner = switchableRunner(ENV(), builder(builds));
    runner.apply(new Map([["interpret", GLOBAL]]));
    runner.applyScoped(scoped({
      trip: { t1: { interpret: { ...GLOBAL } }, t2: { interpret: { runner: "codex", model: "other" } } },
      user: { u1: { interpret: { runner: "codex", model: "other" } } },
    }));
    await servedBy(runner, "interpret");
    await servedBy(runner, "interpret", { tripId: "t1" });
    assert.deepEqual(builds, ["codex:global-model"], "the equal chain is one runner");
    assert.equal(await servedBy(runner, "interpret", { tripId: "t2" }), "codex:other");
    assert.equal(await servedBy(runner, "interpret", { userId: "u1" }), "codex:other");
    assert.deepEqual(builds, ["codex:global-model", "codex:other"], "two scopes with the same chain share one");
  });

  test("the same chain under another task is its own runner", async () => {
    const builds: string[] = [];
    const runner = switchableRunner(ENV(), builder(builds));
    runner.applyScoped(scoped({ trip: { t1: { interpret: GLOBAL, extract_intake: GLOBAL } } }));
    await servedBy(runner, "interpret", { tripId: "t1" });
    await servedBy(runner, "extract_intake", { tripId: "t1" });
    assert.equal(builds.length, 2);
  });

  test("rebase forgets scoped runners too, so a changed credential builds again", async () => {
    const builds: string[] = [];
    const runner = switchableRunner(ENV(), builder(builds));
    runner.applyScoped(scoped({ trip: { t1: { interpret: GLOBAL } } }));
    await servedBy(runner, "interpret", { tripId: "t1" });
    runner.rebase(named("claude", "env-2"));
    await servedBy(runner, "interpret", { tripId: "t1" });
    assert.equal(builds.length, 2);
  });
});

// ── The refresh loop ─────────────────────────────────────────────────────────

/** A database that answers the two reads the refresh makes, and can fail either. */
function fakeDb(state: { globals: Array<Record<string, unknown>>; scoped: Array<Record<string, unknown>>; failGlobal?: boolean; failScoped?: boolean }) {
  return {
    async query(sql: string) {
      if (sql.includes("model_task_settings")) {
        if (state.failGlobal) throw new Error("global read failed");
        return { rows: state.globals };
      }
      if (sql.includes("model_bindings")) {
        if (state.failScoped) throw new Error("scoped read failed");
        return { rows: state.scoped };
      }
      throw new Error(`unexpected query: ${sql.slice(0, 60)}`);
    },
  } as unknown as pg.Pool;
}
const globalRow = { task: "interpret", runner: "codex", model: "global-model", fallbacks: [] };
const tripRow = { scope: "trip", scope_id: "t1", task: "interpret", runner: "claude", model: "trip-model", fallbacks: [], changed_at: new Date() };
const ticked = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms));
const allow = async () => null;

describe("the 30-second refresh loads the scoped chains with the global ones", () => {
  beforeEach(() => resetCodexProbeMemo());

  test("both are applied; a failed read of either keeps what is in force", async () => {
    const state = { globals: [globalRow], scoped: [tripRow], failGlobal: false, failScoped: false };
    const runner = switchableRunner(ENV(), builder());
    const logs: string[] = [];
    const stop = startTaskOverrideRefresh(fakeDb(state), runner, (line) => logs.push(line), 10, allow);
    try {
      await ticked();
      assert.equal(await servedBy(runner, "interpret", { tripId: "t1" }), "claude:trip-model");
      assert.equal(await servedBy(runner, "interpret", { tripId: "t2" }), "codex:global-model");

      state.globals = []; state.scoped = []; state.failScoped = true;
      await ticked();
      assert.equal(await servedBy(runner, "interpret", { tripId: "t1" }), "claude:trip-model", "scoped read failed: nothing changed");
      assert.equal(await servedBy(runner, "interpret", { tripId: "t2" }), "codex:global-model", "the global read must not apply alone");

      state.failScoped = false; state.failGlobal = true; state.scoped = [];
      await ticked();
      assert.equal(await servedBy(runner, "interpret", { tripId: "t1" }), "claude:trip-model", "global read failed: the scoped read must not apply alone");

      state.failGlobal = false;
      await ticked();
      assert.equal(await servedBy(runner, "interpret", { tripId: "t1" }), "claude:env-model", "both read: both removed");
      assert.ok(logs.some((l) => l.includes("relay.model_overrides_refresh_failed")), "a failed read is logged");
    } finally { stop(); }
  });

  test("a scoped codex entry goes through the same isolation probe, and a failed probe latches the flag", async () => {
    const env: NodeJS.ProcessEnv = process.env;
    const before = env.KINERARY_CODEX_ISOLATION_UNVERIFIED;
    delete env.KINERARY_CODEX_ISOLATION_UNVERIFIED;
    const probed: string[] = [];
    const probe = async (bin: string) => { probed.push(bin); return "a feature is missing"; };
    const state = { globals: [], scoped: [{ ...tripRow, runner: "codex", model: "m" }] };
    const runner = switchableRunner(ENV(), builder());
    const stop = startTaskOverrideRefresh(fakeDb(state), runner, () => {}, 10_000, probe);
    try {
      await ticked();
      assert.equal(probed.length, 1, "a scoped codex entry is probed");
      assert.equal(env.KINERARY_CODEX_ISOLATION_UNVERIFIED, "1");
    } finally {
      stop();
      if (before === undefined) delete env.KINERARY_CODEX_ISOLATION_UNVERIFIED; else env.KINERARY_CODEX_ISOLATION_UNVERIFIED = before;
    }
  });

  test("a scoped chain with no codex in it is not probed", async () => {
    const probed: string[] = [];
    const state = { globals: [], scoped: [tripRow] };
    const stop = startTaskOverrideRefresh(fakeDb(state), switchableRunner(ENV(), builder()), () => {}, 10_000, async (bin) => { probed.push(bin); return null; });
    try {
      await ticked();
      assert.deepEqual(probed, []);
    } finally { stop(); }
  });
});

// ── /model leaves scoped chains alone ────────────────────────────────────────

const skipDb = !testDatabaseUrl();
const migrationsDir = fileURLToPath(new URL("../../db/migrations/", import.meta.url));

describe("/model writes the global scope only", { skip: skipDb ? "no CONTROL_PLANE_TEST_DATABASE_URL" : false }, () => {
  let pool: pg.Pool;
  const suffix = randomBytes(4).toString("hex");
  const WHO = `sha256:${"b".repeat(64)}`;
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

  test("a /model write and a /model default leave a saved trip chain in force and in the table", async () => {
    const tripId = `trip_${suffix}`;
    await pool.query("INSERT INTO control_plane.trips(id, slug, lifecycle_state, title) VALUES ($1, $2, 'active', 't')", [tripId, `f3a-${suffix}`]);
    await setScopedBinding(pool, { scope: "trip", scopeId: tripId, task: "interpret", binding: { runner: "claude", model: "trip-model" }, changedBy: WHO });

    const runner = switchableRunner(ENV(), builder());
    const stop = startTaskOverrideRefresh(pool, runner, () => {}, 10_000, allow);
    try {
      await ticked(200);
      assert.equal(await servedBy(runner, "interpret", { tripId }), "claude:trip-model");

      const set = await handleModelCommand(pool, runner, { name: "model", args: "interpret codex:global-model" }, WHO, () => {}, allow);
      assert.match(set, /interpret → codex:global-model/);
      assert.equal(await servedBy(runner, "interpret", { tripId }), "claude:trip-model", "the trip's chain still serves its own calls");
      assert.equal(await servedBy(runner, "interpret", { tripId: "elsewhere" }), "codex:global-model");

      await handleModelCommand(pool, runner, { name: "model", args: "interpret default" }, WHO, () => {}, allow);
      assert.equal(await servedBy(runner, "interpret", { tripId }), "claude:trip-model");
      assert.equal(await servedBy(runner, "interpret", { tripId: "elsewhere" }), "claude:env-model");
      const rows = await pool.query("SELECT count(*)::int AS n FROM control_plane.model_bindings WHERE scope_id = $1", [tripId]);
      assert.equal(rows.rows[0].n, 1, "/model wrote nothing to model_bindings");
    } finally { stop(); }
  });
});
