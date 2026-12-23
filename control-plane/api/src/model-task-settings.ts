/**
 * Switching which model serves a task, at runtime, by the super admin.
 *
 * The environment pins a model per task. This lets the one person entitled to
 * do so override a task's binding without editing provisioning.env and
 * restarting the relay — to compare providers on the same documents, or to move
 * extraction off a quota that is running low. Migration 0054 records every
 * change, and who made it.
 *
 * WHAT THIS IS NOT: a fallback. Nothing here ever picks a model on its own. An
 * override is a recorded decision, it replaces a task's binding BETWEEN calls,
 * and a call already running finishes on the model it started with — its
 * retries included, exactly as the runner's retry policy promises. Code that
 * reads documents never learns which provider served it: every caller keeps its
 * own parse and validation gate, and `describe` is for recording, not deciding.
 */
import { randomBytes } from "node:crypto";
import type pg from "pg";
import {
  ATTACHMENT_RUNNERS,
  ATTACHMENT_TASKS,
  FORBIDDEN_MODELS,
  codexIsolationProblem,
  isJudgeRunner,
  quotaChainRunner,
  type RunnerResult,
  type StructuredModelRequest,
  type StructuredModelRunner,
} from "./model-runner.js";
import { structuredLog } from "./redaction.js";
import { loadScopedBindings, NO_SCOPED_BINDINGS, type ScopedBindings } from "./model-bindings.js";
// Types only: strategy-profiles.ts imports this module's constants, so a runtime import back would be a cycle.
import type { Strategy } from "./strategy-profiles.js";

/** The tasks an override may name. */
export const SWITCHABLE_TASKS = ["interpret", "extract_intake", "extract_itinerary", "read_image", "group_judge"] as const;
export type SwitchableTask = (typeof SWITCHABLE_TASKS)[number];

export const RUNNER_KINDS = ["claude", "codex", "openrouter", "hermes"] as const;
export type RunnerKind = (typeof RUNNER_KINDS)[number];

export interface ChainEntry {
  runner: RunnerKind;
  model: string;
}

/** A task's first binding and, since the owner's model settings (x-owner-model-settings.md), the entries tried after it on a quota limit. */
export interface TaskBinding extends ChainEntry {
  fallbacks?: readonly ChainEntry[];
}

/** The longest chain: one first entry and three fallbacks (the migration's CHECK says the same). */
export const MAX_CHAIN = 4;

/** Stored fallbacks, read defensively: a row is only ever what `setTaskOverride` wrote, but a malformed entry must drop out, not throw in the relay's poll. */
export function fallbacksFromJson(value: unknown): ChainEntry[] {
  if (!Array.isArray(value)) return [];
  const out: ChainEntry[] = [];
  for (const item of value) {
    const entry = item as { runner?: unknown; model?: unknown } | null;
    if (!entry || typeof entry.runner !== "string" || typeof entry.model !== "string") continue;
    if (!(RUNNER_KINDS as readonly string[]).includes(entry.runner) || !entry.model || entry.model.length > 200) continue;
    out.push({ runner: entry.runner as RunnerKind, model: entry.model });
  }
  return out.slice(0, MAX_CHAIN - 1);
}

const chainKey = (binding: TaskBinding): string =>
  [binding, ...(binding.fallbacks ?? [])].map((entry) => `${entry.runner}|${entry.model}`).join(">");

/** `runner:model`, `default`, or nothing usable. A model may itself contain colons. */
export function parseBinding(text: string): TaskBinding | "default" | null {
  const trimmed = text.trim();
  if (trimmed === "default") return "default";
  const at = trimmed.indexOf(":");
  if (at <= 0) return null;
  const runner = trimmed.slice(0, at);
  const model = trimmed.slice(at + 1).trim();
  if (!(RUNNER_KINDS as readonly string[]).includes(runner) || !model || model.length > 200) return null;
  return { runner: runner as RunnerKind, model };
}

// ── Storage ──────────────────────────────────────────────────────────────────

export async function loadTaskOverrides(db: Pick<pg.Pool, "query">): Promise<Map<string, TaskBinding>> {
  const res = await db.query<{ task: string; runner: RunnerKind; model: string; fallbacks: unknown }>(
    "SELECT task, runner, model, fallbacks FROM control_plane.model_task_settings",
  );
  return new Map(res.rows.map((row) => {
    const fallbacks = fallbacksFromJson(row.fallbacks);
    return [row.task, { runner: row.runner, model: row.model, ...(fallbacks.length ? { fallbacks } : {}) }];
  }));
}

/**
 * Set a task's override, or clear it with `null`. Recorded in the history either way. A binding with no `fallbacks` CLEARS any
 * saved ones: the `/model` command names one model and means that model, as it always has.
 */
export async function setTaskOverride(
  db: pg.Pool,
  input: { task: SwitchableTask; binding: TaskBinding | null; changedBy: string },
): Promise<void> {
  const fallbacksJson = JSON.stringify((input.binding?.fallbacks ?? []).map((entry) => ({ runner: entry.runner, model: entry.model })));
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    if (input.binding) {
      await client.query(
        `INSERT INTO control_plane.model_task_settings (task, runner, model, fallbacks, changed_by)
         VALUES ($1, $2, $3, $4::jsonb, $5)
         ON CONFLICT (task) DO UPDATE
           SET runner = EXCLUDED.runner, model = EXCLUDED.model, fallbacks = EXCLUDED.fallbacks,
               changed_by = EXCLUDED.changed_by, changed_at = now()`,
        [input.task, input.binding.runner, input.binding.model, fallbacksJson, input.changedBy],
      );
    } else {
      await client.query("DELETE FROM control_plane.model_task_settings WHERE task = $1", [input.task]);
    }
    await client.query(
      `INSERT INTO control_plane.model_task_setting_history (id, task, runner, model, fallbacks, changed_by)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
      [
        `mts_${randomBytes(16).toString("hex")}`,
        input.task,
        input.binding?.runner ?? null,
        input.binding?.model ?? null,
        fallbacksJson,
        input.changedBy,
      ],
    );
    await client.query("COMMIT");
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { /* ignore */ }
    throw error;
  } finally {
    client.release();
  }
}

// ── The switchable runner ────────────────────────────────────────────────────

/**
 * `account` and `trip` are a chain saved for that person or trip (model-bindings.ts); `profile` is the chain of the strategy profile
 * that governs the call (strategy-profiles.ts); `override` is the global one.
 */
export type BindingSource = "account" | "trip" | "profile" | "override" | "environment" | "none";

/** Whose call it is, for resolving a scoped chain: the same ids a call's `attribution` carries. */
export interface BindingWho {
  tripId?: string;
  userId?: string;
}

/** What a usage limit makes of one call (model-limits.ts). */
export type LimitDecision =
  | { kind: "allow" }
  /** `eventId` null: the limit event could not be recorded, so nobody is told, but the call is still not made. */
  | { kind: "stop"; eventId: string | null; period: "day" | "month" }
  | { kind: "switch"; binding: TaskBinding };

/**
 * The gate the switchable runner asks before every call. `canBuild` says whether a switch chain can be served on this relay: a chain
 * that cannot is not switched to, and the gate records the limit as not enforced. A gate never throws into a call (the runner treats
 * a throw as `allow`), and never answers `stop` without having read the usage it stopped on.
 */
export interface RunLimits {
  decide(task: string, who: BindingWho, now: Date, canBuild?: (binding: TaskBinding) => boolean): Promise<LimitDecision>;
}

/** What the runner needs of the strategy beyond the gate: the chain per task that applies to a call. Injected, see `SwitchableOptions`. */
export type ProfileChains = (strategy: Strategy, who: BindingWho) => Partial<Record<SwitchableTask, TaskBinding>>;

export interface SwitchableOptions {
  /** Asked at the top of `run`. Absent: no limit exists, and `run` is what it always was. */
  limits?: RunLimits;
  /** `resolveFor(...).chains`, passed in so this module never imports the store at runtime. Absent: `applyStrategy` is accepted and changes nothing. */
  profileChains?: ProfileChains;
}

export interface SwitchableRunner extends StructuredModelRunner {
  /** Replace the overrides in force. Affects calls that START after this. */
  apply(overrides: ReadonlyMap<string, TaskBinding>): void;
  /**
   * Replace the per-trip and per-account chains in force, as `apply` does the global ones. Never called, or called with
   * nothing: every call resolves exactly as before scoped chains existed.
   */
  applyScoped(scoped: ScopedBindings): void;
  /**
   * Replace the strategy profiles in force: a call with no chain of its own (account, trip) and a profile that names one for its
   * task is served by the profile's. Never called, or called with nothing: every call resolves exactly as before profiles existed.
   */
  applyStrategy(strategy: Strategy | undefined): void;
  /**
   * Replace the environment's runner and forget every runner built from a binding, so the next call is built again. For the one
   * thing that changes what a binding BUILDS into without changing the binding: the credentials it is built under (a provider
   * key the owner saved or removed in the dashboard). Calls in flight finish on the runner they started with.
   */
  rebase(base: StructuredModelRunner): void;
  /** Whether a binding can actually serve a call — checked before it is saved. */
  canServe(task: string, binding: TaskBinding): boolean;
  /**
   * The binding a task would be served by right now, and where it comes from. With `who`, a chain saved for that person or trip
   * is looked at first (source `account`, `trip`); without it, the answer is the global one, as it has always been.
   */
  effective(task: string, who?: BindingWho): { binding: TaskBinding | null; source: BindingSource };
}

/**
 * `runner.describe(task)`, answered for the person and trip a call is for. A caller that gates on or keys by what a task is pinned to
 * (document-intake.ts, document-vision.ts: "is a model configured" and the key a stored reading is filed under) must ask this way: the
 * runner's own `describe` is the GLOBAL answer, so a reading made by a trip's or an account's chain would be filed under the global
 * model, and a task configured only for that trip would read as not configured. With no `who`, or no scoped chain serving it, this is
 * exactly `runner.describe(task)`, and `undefined` still means the runner cannot say what it is.
 */
export function describeFor(
  runner: StructuredModelRunner,
  task: string,
  who?: BindingWho,
): { provider: string; model: string } | null | undefined {
  if (who && (who.tripId || who.userId) && isSwitchableRunner(runner)) {
    const { binding, source } = runner.effective(task, who);
    if (binding && (source === "account" || source === "trip" || source === "profile")) return { provider: binding.runner, model: binding.model };
  }
  return runner.describe ? runner.describe(task) : undefined;
}

export function isSwitchableRunner(runner: StructuredModelRunner | undefined): runner is SwitchableRunner {
  return Boolean(runner && typeof (runner as Partial<SwitchableRunner>).apply === "function");
}

/**
 * The environment's runner, with per-task overrides laid over it.
 *
 * The runner for a call is chosen once, when the call starts; `apply` swaps
 * what later calls get and never touches one in flight.
 */
export function switchableRunner(
  initialBase: StructuredModelRunner,
  build: (task: string, binding: ChainEntry) => StructuredModelRunner | undefined,
  /**
   * A chain entry's own time budget, for a task whose entries must not share one (the group judge: an HTTP entry's 3 s is no
   * budget for a CLI entry behind it). Undefined, or returning undefined: every entry gets the request as it came.
   */
  legTimeoutMs?: (task: string, entry: ChainEntry) => number | undefined,
  options: SwitchableOptions = {},
): SwitchableRunner {
  let base = initialBase;
  let overrides: ReadonlyMap<string, TaskBinding> = new Map();
  let scopedChains: ScopedBindings = NO_SCOPED_BINDINGS;
  let strategy: Strategy | undefined;
  const { limits, profileChains } = options;
  const built = new Map<string, StructuredModelRunner | undefined>();
  /**
   * A binding with fallbacks is `quotaChainRunner` over its entries. EVERY entry must build: a chain with an entry that cannot
   * serve (no key, an unknown runner) is no binding at all, so the task stays on the environment's and `effective` says so,
   * instead of a chain that is quietly one entry shorter than the one the owner saved.
   */
  const runnerFor = (task: string, binding: TaskBinding) => {
    const key = `${task}|${chainKey(binding)}`;
    if (!built.has(key)) {
      const entries: ChainEntry[] = [{ runner: binding.runner, model: binding.model }, ...(binding.fallbacks ?? [])];
      const runners = entries.map((entry) => build(task, entry));
      let chosen: StructuredModelRunner | undefined;
      if (runners.every((runner) => runner !== undefined)) {
        chosen = entries.length === 1
          ? runners[0]
          : quotaChainRunner(entries.map((entry, i) => {
            const timeoutMs = legTimeoutMs?.(task, entry);
            return { runner: runners[i]!, ...(timeoutMs !== undefined ? { timeoutMs } : {}) };
          }), task);
      }
      built.set(key, chosen);
    }
    return built.get(key);
  };
  const override = (task: string) => {
    const binding = overrides.get(task);
    return binding ? runnerFor(task, binding) : undefined;
  };
  /**
   * The chain a call is served by, scope by scope: the person's, then the trip's, then the strategy profile's, then the global
   * override. A scope whose chain
   * exists but does not build is skipped (no key, an unknown runner): the next one down serves. Null: the environment's runner.
   * The ids come from the call's `attribution`, which only a server-resolved session or route may set.
   */
  const resolve = (task: string, who?: BindingWho): { binding: TaskBinding; runner: StructuredModelRunner; source: BindingSource } | null => {
    const candidates: Array<[BindingSource, TaskBinding | undefined]> = [
      ["account", who?.userId ? scopedChains.user.get(who.userId)?.get(task) : undefined],
      ["trip", who?.tripId ? scopedChains.trip.get(who.tripId)?.get(task) : undefined],
      // The profile's chain, for the person the call is attributed to, or for a call with no person the trip owner's. Only a call that
      // names a trip or a person has one, so a call with no attribution is served exactly as before profiles existed.
      ["profile", strategy && profileChains && (who?.userId || who?.tripId) ? profileChains(strategy, who)[task as SwitchableTask] : undefined],
      ["override", overrides.get(task)],
    ];
    for (const [source, binding] of candidates) {
      if (!binding) continue;
      const chosen = runnerFor(task, binding);
      if (chosen) return { binding, runner: chosen, source };
    }
    return null;
  };

  const canServeBinding = (task: string, binding: TaskBinding): boolean => !FORBIDDEN_MODELS.has(binding.model) && runnerFor(task, binding) !== undefined;
  /**
   * A call served by a scoped, profile or limit chain: `describe` stays the global one (the runtime report is per functionality), and
   * the usage ledger names the model of a call from `describe` unless the result says who served it. So such a call says it, or the
   * ledger would record the global model for a call another chain served. A chain that fell back already says so.
   */
  const stamped = async <T>(serving: StructuredModelRunner, req: StructuredModelRequest<T>): Promise<RunnerResult<T>> => {
    const result = await serving.run(req);
    const pin = serving.describe?.(req.task);
    return pin && !result.servedBy && !result.usedFallback ? { ...result, servedBy: { provider: pin.provider, model: pin.model } } : result;
  };

  return {
    apply(next) {
      overrides = new Map(next);
    },
    applyScoped(next) {
      scopedChains = {
        trip: new Map([...next.trip].map(([id, tasks]) => [id, new Map(tasks)])),
        user: new Map([...next.user].map(([id, tasks]) => [id, new Map(tasks)])),
      };
    },
    applyStrategy(next) {
      strategy = next;
    },
    rebase(next) {
      base = next;
      built.clear();
    },
    canServe(task, binding) {
      return !FORBIDDEN_MODELS.has(binding.model) && runnerFor(task, binding) !== undefined;
    },
    effective(task, who) {
      const chosen = resolve(task, who);
      if (chosen) return { binding: chosen.binding, source: chosen.source };
      const pinned = base.describe?.(task);
      if (!pinned) return { binding: null, source: "none" };
      const fallback = base.describeFallback ? base.describeFallback(task) : null;
      return {
        binding: {
          runner: pinned.provider as RunnerKind, model: pinned.model,
          ...(fallback ? { fallbacks: [{ runner: fallback.provider as RunnerKind, model: fallback.model }] } : {}),
        },
        source: "environment",
      };
    },
    describe(task) {
      const chosen = override(task);
      if (chosen) return chosen.describe?.(task) ?? null;
      return base.describe ? base.describe(task) : null;
    },
    // An override replaces the whole binding, fallback included: an operator who
    // pinned a model with `/model` asked for that model, not for a hop behind it.
    // An override that carries its OWN fallbacks (the owner's chain) answers with the first of them.
    describeFallback(task) {
      const chosen = override(task);
      if (chosen) return chosen.describeFallback ? chosen.describeFallback(task) : null;
      return base.describeFallback ? base.describeFallback(task) : null;
    },
    async run<T>(req: StructuredModelRequest<T>): Promise<RunnerResult<T>> {
      // THE LIMIT GATE, before anything is resolved or built: a stopped call reaches no runner and no quota chain, so nothing below
      // can advance a chain, count a fault or write a ledger row for it. A gate that throws never stops a call.
      if (limits) {
        let decision: LimitDecision = { kind: "allow" };
        try {
          decision = await limits.decide(req.task, req.attribution ?? {}, new Date(), (binding) => canServeBinding(req.task, binding));
        } catch { /* a failing gate serves the call as usual */ }
        if (decision.kind === "stop") {
          return { ok: false, reason: "LIMIT_REACHED", attempts: 0, ms: 0, ...(decision.eventId ? { limit: { eventId: decision.eventId } } : {}) };
        }
        if (decision.kind === "switch") {
          const serving = runnerFor(req.task, decision.binding);
          if (serving) return stamped(serving, req);
        }
      }
      const chosen = resolve(req.task, req.attribution);
      if (!chosen) return base.run(req);
      if (chosen.source === "override") return chosen.runner.run(req);
      return stamped(chosen.runner, req);
    },
  };
}

/**
 * How a codex install is checked: null when it knows every isolation feature,
 * else what is wrong. `timeoutMs` bounds the whole check; a probe that outruns
 * it resolves as a problem (fail-safe), never a pass.
 */
export type CodexProbe = (bin: string, timeoutMs?: number) => Promise<string | null>;

/**
 * How long the relay waits on `codex features list` from its refresh loop and
 * the `/model` command. `codexIsolationProblem`'s own default is 20s, sized for
 * startup; here the probe sits on the command's reply and the 30s refresh, and a
 * healthy codex answers in well under a second (#202).
 */
export const CODEX_PROBE_TIMEOUT_MS = 5_000;

/**
 * Binaries whose isolation probe has PASSED in this process. The refresh loop
 * (every 30s) re-verifies while any override names codex; without this a slow
 * codex costs a child process per tick for as long as the override stands.
 * Only a pass is remembered — a failure latches
 * `KINERARY_CODEX_ISOLATION_UNVERIFIED` and ends the checking anyway.
 *
 * Trade-off (#202): a remembered pass does not notice a codex binary swapped
 * under a running relay for one with a different feature list. A relay restart
 * (or the `/model` command, which always probes fresh) re-checks. The call-time
 * failure for such a swap is codex exiting on an unknown flag, not a silent
 * downgrade, so the exposure is a loud error, not a quiet one.
 */
const passedCodexProbes = new Set<string>();

/** Test hook: forget remembered passes. */
export function resetCodexProbeMemo(): void {
  passedCodexProbes.clear();
}

/**
 * The relay's startup check (relay/server.ts) only runs when a `*_RUNNER` ENV
 * variable names codex. An override saved in the database — or one loaded at
 * boot on a relay with no codex in its env — reaches codex without it. This is
 * the same check for that path: if any override names codex and it has not been
 * ruled out yet, probe, and on a problem set the same
 * `KINERARY_CODEX_ISOLATION_UNVERIFIED` flag the startup check sets, so
 * `runnerForBinding` then refuses codex bindings. Fail-safe: a probe that
 * cannot run is a problem, never a pass.
 */
export async function verifyCodexOverrides(
  overrides: ReadonlyMap<string, TaskBinding>,
  log: (line: string) => void,
  probe: CodexProbe = codexIsolationProblem,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  if (env.KINERARY_CODEX_ISOLATION_UNVERIFIED === "1") return;
  // Any entry, not only the first: a codex FALLBACK is built and called like any other codex binding (the owner's recommended
  // chain has one second), so it needs the same check before it can serve.
  if (![...overrides.values()].some((binding) => [binding, ...(binding.fallbacks ?? [])].some((entry) => entry.runner === "codex"))) return;
  const bin = env.CODEX_BIN || "codex";
  if (passedCodexProbes.has(bin)) return;
  const problem = await probe(bin, CODEX_PROBE_TIMEOUT_MS);
  if (!problem) {
    passedCodexProbes.add(bin);
    return;
  }
  env.KINERARY_CODEX_ISOLATION_UNVERIFIED = "1";
  log(structuredLog("error", "relay.codex_isolation_unverified", {
    detail: problem,
    source: "task_override",
    hint: "codex bindings are refused until the isolation list in model-runner.ts matches this codex",
  }));
}

/** Load the overrides now and every `intervalMs` after. Returns the stop function. */
export function startTaskOverrideRefresh(
  db: pg.Pool,
  runner: SwitchableRunner,
  log: (line: string) => void,
  intervalMs = 30_000,
  codexProbe: CodexProbe = codexIsolationProblem,
  /**
   * The owner's model settings ride the same tick (relay/model-settings-sync.ts): `before` runs ahead of the read (the saved
   * provider credentials, which decide what a binding builds into), `after` once the overrides are in force (the relay's report
   * of itself). Each is best effort and on its own: a failure is logged by the hook and never stops the overrides being applied.
   */
  hooks: { before?: () => Promise<void>; after?: () => Promise<void> } = {},
): () => void {
  let refreshing = false;
  const quiet = (step?: () => Promise<void>): Promise<void> => (step ? step().catch(() => {}) : Promise.resolve());
  const refresh = () => {
    if (refreshing) return;
    refreshing = true;
    quiet(hooks.before)
      // Both reads, then both applied: a failure of either keeps the whole of what is in force, so the global chains are never
      // swapped in alone against scoped ones from an earlier read (or the other way round).
      .then(() => Promise.all([loadTaskOverrides(db), loadScopedBindings(db)]))
      .then(async ([overrides, scoped]) => {
        // One probe over every chain that is about to be in force: a scoped codex entry is checked like a global one.
        const everyChain = new Map<string, TaskBinding>(overrides);
        for (const scope of ["trip", "user"] as const) {
          for (const [id, tasks] of scoped[scope]) for (const [task, binding] of tasks) everyChain.set(`${scope}:${id}:${task}`, binding);
        }
        await verifyCodexOverrides(everyChain, log, codexProbe);
        runner.apply(overrides);
        runner.applyScoped(scoped);
        await quiet(hooks.after);
      })
      .catch((error) => {
        // A failed read keeps the overrides already in force rather than
        // dropping to the environment: silently reverting a recorded decision
        // is worse than keeping it one refresh longer.
        log(structuredLog("warn", "relay.model_overrides_refresh_failed", {
          detail: String((error as Error)?.message ?? error).slice(0, 200),
        }));
      })
      .finally(() => {
        refreshing = false;
      });
  };
  refresh();
  const timer = setInterval(refresh, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

// ── The command ──────────────────────────────────────────────────────────────

const USAGE = [
  "/models — which model serves each task",
  "/model <task> <runner:model> — override a task",
  "/model <task> default — back to the environment's model",
  `tasks: ${SWITCHABLE_TASKS.join(", ")}`,
  `runners: ${RUNNER_KINDS.join(", ")}`,
].join("\n");

function describeTasks(runner: SwitchableRunner): string {
  return SWITCHABLE_TASKS.map((task) => {
    const { binding, source } = runner.effective(task);
    return `${task}: ${binding ? `${binding.runner}:${binding.model}` : "(not configured)"} — ${source}`;
  }).join("\n");
}

/**
 * `/models` and `/model`, for the super admin. The caller has already verified
 * the sender; this only parses, validates, records, and applies.
 */
export async function handleModelCommand(
  db: pg.Pool,
  runner: SwitchableRunner | undefined,
  command: { name: string; argument?: string | null; args?: string },
  changedBy: string,
  log: (line: string) => void = () => {},
  codexProbe: CodexProbe = codexIsolationProblem,
): Promise<string> {
  if (!runner) return "Model switching is not available on this relay: no model runner is configured.";
  const words = (command.argument ?? command.args ?? "").trim().split(/\s+/).filter(Boolean);
  if (command.name === "models" || words.length === 0) return `${describeTasks(runner)}\n\n${USAGE}`;
  if (words.length !== 2) return USAGE;

  const [task, requested] = words as [string, string];
  if (!(SWITCHABLE_TASKS as readonly string[]).includes(task)) {
    return `Unknown task "${task}".\n\n${USAGE}`;
  }
  const binding = parseBinding(requested);
  if (binding === null) return `"${requested}" is not a runner:model.\n\n${USAGE}`;

  if (binding === "default") {
    await setTaskOverride(db, { task: task as SwitchableTask, binding: null, changedBy });
  } else {
    if (FORBIDDEN_MODELS.has(binding.model)) {
      return `${binding.model} picks a model per request, which is a silent fallback. Name a model.`;
    }
    // The judge takes openrouter, claude or codex (a quick completion with no tools);
    // hermes is an agent runtime. Said plainly, before the generic refusal.
    if (task === "group_judge" && !isJudgeRunner(binding.runner)) {
      return `group_judge takes only openrouter:<model>, claude:<model> or codex:<model>: ${binding.runner} is an agent runtime, not a quick completion. Nothing changed.`;
    }
    if (!runner.canServe(task, binding)) {
      const why = ATTACHMENT_TASKS.has(task) && !ATTACHMENT_RUNNERS.has(binding.runner)
        ? ` (${task} sends files, which only ${[...ATTACHMENT_RUNNERS].join(" or ")} can take)`
        : binding.runner === "openrouter" ? " (no OpenRouter key)" : "";
      return `${binding.runner}:${binding.model} cannot serve calls on this relay${why}. Nothing changed.`;
    }
    // canServe is synchronous and only reads the flag the startup check sets,
    // which that check sets only for an env-bound codex. Ask codex itself.
    if (binding.runner === "codex") {
      const problem = await codexProbe(process.env.CODEX_BIN || "codex", CODEX_PROBE_TIMEOUT_MS);
      if (problem) {
        return `${binding.runner}:${binding.model} cannot serve calls on this relay (${problem}). Nothing changed.`;
      }
    }
    await setTaskOverride(db, { task: task as SwitchableTask, binding, changedBy });
  }
  runner.apply(await loadTaskOverrides(db));
  const now = runner.effective(task);
  log(structuredLog("info", "relay.model_override_changed", {
    task,
    runner: now.binding?.runner ?? null,
    model: now.binding?.model ?? null,
    source: now.source,
  }));
  return `${task} → ${now.binding ? `${now.binding.runner}:${now.binding.model}` : "(not configured)"} (${now.source}). ` +
    "Calls that start from now on use it; one already running finishes on its own model.";
}
