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
import type { StructuredModelRunner } from "../model-runner.js";
import { SWITCHABLE_TASKS, type SwitchableRunner } from "../model-task-settings.js";
import { structuredLog } from "../redaction.js";

export const RELAY_REPORTER = "relay";

export interface ModelSettingsSync {
  /** The environment a binding is built under right now. */
  env(): NodeJS.ProcessEnv;
  /** Read the saved credentials once (at boot, before the environment's runner is built). */
  load(): Promise<void>;
  hooks(runner: SwitchableRunner, rebuild: (env: NodeJS.ProcessEnv) => StructuredModelRunner | undefined): { before: () => Promise<void>; after: () => Promise<void> };
}

export function modelSettingsSync(
  db: Pick<pg.Pool, "query"> | undefined,
  store: ModelCredentialStore | undefined,
  log: (line: string) => void,
  base: NodeJS.ProcessEnv = process.env,
): ModelSettingsSync {
  let overlay: Record<string, string> = {};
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
    // Which variables, never what is in them.
    log(structuredLog("info", "relay.model_credentials_applied", { saved: Object.keys(next).sort().join(",") || "none" }));
    return true;
  };
  return {
    env,
    async load() { await read(); },
    hooks(runner, rebuild) {
      return {
        async before() {
          if (!(await read())) return;
          const rebuilt = rebuild(env());
          // No runner at all from the new environment (every binding lost its credential): the old one stays, and each call
          // on it fails as an unconfigured provider does. Dropping the runner would silently change which path the relay takes.
          if (rebuilt) runner.rebase(rebuilt);
          else log(structuredLog("warn", "relay.model_credentials_no_runner", { effect: "the environment's bindings build to nothing under the saved credentials; the previous runner stays" }));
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
