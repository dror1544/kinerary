/**
 * The relay's half of the owner's model settings (docs/specs/sprint-10/x-owner-model-settings.md, AC-10): on the same 30-second
 * tick that reads the task overrides, read the provider credentials the owner saved, and say what this relay is running on.
 *
 * THE OVERLAY. A saved credential becomes one environment variable (`MODEL_PROVIDERS[].env`) laid over the process's own, in
 * memory, in this object only: `process.env` is never written, so nothing that inherits the relay's environment inherits a
 * saved key. Bindings are BUILT under `env()` (model-runner.ts `runnerForBinding`), which hands a CLI child the variable through
 * its allow-list and an HTTP runner the key for its header. A saved value wins over the environment's; with none saved the
 * environment's serves, exactly as before.
 *
 * A read that fails keeps the overlay already in force (a database blip must not drop the relay back onto an old key), and a
 * relay with no credential store never has one: `env()` is then the process's environment and nothing here rebuilds anything.
 */
import type pg from "pg";
import { providerReports, writeRuntimeReport, type ModelCredentialStore, type RuntimeReport, type TaskReport } from "../model-credentials.js";
import type { RunnerResult, StructuredModelRequest, StructuredModelRunner } from "../model-runner.js";
import { SWITCHABLE_TASKS, type SwitchableRunner } from "../model-task-settings.js";
import { structuredLog } from "../redaction.js";

export const RELAY_REPORTER = "relay";

export interface ModelSettingsSync {
  /** The environment a binding is built under right now. */
  env(): NodeJS.ProcessEnv;
  /** The saved values in force, for `withCredentialScrub`. */
  values(): readonly string[];
  /** Read the saved credentials once (at boot, before the environment's runner is built). */
  load(): Promise<void>;
  hooks(runner: SwitchableRunner, rebuild: (env: NodeJS.ProcessEnv) => StructuredModelRunner | undefined): { before: () => Promise<void>; after: () => Promise<void> };
}

/** What serves when nothing can: no binding, said the way an unbound task has always said it. */
const UNCONFIGURED: StructuredModelRunner = {
  describe: () => null,
  run: async () => ({ ok: false, reason: "NOT_CONFIGURED", detail: "no model binding can be built from the credentials this relay holds", attempts: 0, ms: 0 }),
};

const SCRUBBED = "[saved credential]";
/** The shortest piece of a credential treated as one when it sits at a cut edge of the text. */
const FRAGMENT = 8;

/**
 * `value` out of `text`: every whole occurrence, and a piece of it at either END of the text. The runners cut a child's output
 * to its last 250 characters and a provider's error to its first 250 before anything here sees it (model-runner.ts), so a
 * credential that straddles the cut arrives as its tail at the start of the text or its head at the end.
 */
export function scrubValue(text: string, value: string): string {
  if (value.length < FRAGMENT) return text;
  let out = text.split(value).join(SCRUBBED);
  for (let n = value.length - 1; n >= FRAGMENT; n -= 1) {
    if (out.startsWith(value.slice(value.length - n))) { out = SCRUBBED + out.slice(n); break; }
  }
  for (let n = value.length - 1; n >= FRAGMENT; n -= 1) {
    if (out.endsWith(value.slice(0, n))) { out = out.slice(0, out.length - n) + SCRUBBED; break; }
  }
  return out;
}

/**
 * A failed call's `detail` is the CLI's or the provider's own words, and callers log it. Neither is known to echo a credential,
 * but a saved key is now one of the things such a child or provider holds, so every saved value is taken out of a result
 * before anything else sees it. Everything else on the runner is passed through, as `withUsageLedger` does.
 */
export function withCredentialScrub<R extends StructuredModelRunner>(inner: R, values: () => readonly string[]): R {
  const scrub = (text: string): string => values().reduce((out, value) => scrubValue(out, value), text);
  return {
    ...inner,
    async run<T>(req: StructuredModelRequest<T>): Promise<RunnerResult<T>> {
      const result = await inner.run(req);
      return !result.ok && result.detail ? { ...result, detail: scrub(result.detail) } : result;
    },
  } as R;
}

export function modelSettingsSync(
  db: Pick<pg.Pool, "query"> | undefined,
  store: ModelCredentialStore | undefined,
  log: (line: string) => void,
  base: NodeJS.ProcessEnv = process.env,
): ModelSettingsSync {
  let overlay: Record<string, string> = {};
  // Every saved value this process has held, not only the ones in force: a call that started before a key was removed or
  // replaced can still fail with it afterwards, and its error text is scrubbed against the old value too.
  const everHeld = new Set<string>();
  const signature = (o: Record<string, string>) => JSON.stringify(Object.keys(o).sort().map((k) => [k, o[k]]));
  const env = (): NodeJS.ProcessEnv => ({ ...base, ...overlay });
  /** True when the overlay changed. */
  const read = async (): Promise<boolean> => {
    if (!store) return false;
    let next: Record<string, string>;
    try {
      next = await store.overlay();
    } catch (error) {
      log(structuredLog("warn", "relay.model_credentials_refresh_failed", { detail: String((error as { code?: string })?.code ?? "read_failed") }));
      return false;
    }
    if (signature(next) === signature(overlay)) return false;
    overlay = next;
    for (const value of Object.values(next)) everHeld.add(value);
    // Which variables, never what is in them.
    log(structuredLog("info", "relay.model_credentials_applied", { saved: Object.keys(next).sort().join(",") || "none" }));
    return true;
  };
  return {
    env,
    values: () => [...everHeld],
    async load() { await read(); },
    hooks(runner, rebuild) {
      return {
        async before() {
          if (!(await read())) return;
          // A rebuild that throws is treated as one that built nothing: the rebase below must happen whatever else does, or the
          // next poll sees "no change" and the runners built under the old credentials stay for good.
          let rebuilt: StructuredModelRunner | undefined;
          try { rebuilt = rebuild(env()); } catch { rebuilt = undefined; }
          // ALWAYS rebase: every runner built under the old credentials is forgotten, so a key the owner removed (because it
          // leaked, say) is not sent again by a runner that was built while it was saved. When the new environment builds to
          // no runner at all (every binding lost its credential), the base becomes one that answers NOT_CONFIGURED: the same
          // answer a task with no binding has always had, instead of the old runner going on with the removed key.
          runner.rebase(rebuilt ?? UNCONFIGURED);
          if (!rebuilt) log(structuredLog("warn", "relay.model_credentials_no_runner", { effect: "the environment's bindings build to nothing without the removed credential; model calls answer NOT_CONFIGURED until one is saved or set" }));
        },
        async after() {
          const tasks: Record<string, TaskReport | null> = {};
          for (const task of SWITCHABLE_TASKS) {
            const { binding, source } = runner.effective(task);
            tasks[task] = binding
              ? { runner: binding.runner, model: binding.model, fallbacks: (binding.fallbacks ?? []).map((f) => ({ runner: f.runner, model: f.model })), source: source === "override" ? "saved" : "environment" }
              : null;
          }
          if (!db) return;
          const report: RuntimeReport = { providers: providerReports(base, overlay), tasks };
          try {
            await writeRuntimeReport(db, RELAY_REPORTER, report);
          } catch (error) {
            log(structuredLog("warn", "relay.model_report_failed", { detail: String((error as { code?: string })?.code ?? "write_failed") }));
          }
        },
      };
    },
  };
}
