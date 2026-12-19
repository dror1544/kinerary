/**
 * The relay re-binds a document store that mounted after it started (#753).
 *
 * THE FAULT. On the VM the relay's store is a bind of `<KINERARY_NFS_ROOT>/.kinerary-document-store`.
 * Docker binds with `rprivate` propagation, so a relay started while the NFS share
 * was not yet mounted is bound to the empty directory underneath it and never sees
 * the share when it mounts. Since #752 the relay stays up in that state (the family
 * chats must outlive a NAS outage) and refuses each original with STORE_NOT_READY,
 * which is right, but nothing ever ends the state: before #752 the relay
 * restart-looped until the store was there.
 *
 * THE FIX, AND WHY THIS ONE. Only a new container start re-resolves a bind, so the
 * relay exits once, with a distinct code, and Docker's restart policy
 * (`restart: unless-stopped`) starts it again. An `rslave` bind of the parent
 * directory would avoid the restart, but it changes the in-container paths, needs the
 * host mount to be shared (a property of the VM, not of this repository) and cannot
 * be exercised here or in CI; a wrong line there stops the relay from starting at
 * all. A restart can be tested and its worst case is bounded.
 *
 * WHAT THE RESTART COSTS, AND HOW IT IS BOUNDED. From inside a stale bind the host's
 * mount is invisible, so "the share is up" cannot be read: the relay can only know
 * the marker has been missing for a long time. If the NAS is genuinely down a restart
 * changes nothing. So every limit below is about not turning an outage into a loop:
 *
 *  - ARMED ONLY WHEN IT CAN HELP: the deployment requires a store
 *    (`DOCUMENT_STORE_REQUIRED=1`, which only the VM's compose sets) and the start-up
 *    check failed. A relay whose store is ready at start gets no timer at all, so
 *    nothing changes for it (and no periodic stat touches a hung NFS mount).
 *  - ONLY THE REASONS A RE-BIND CAN FIX: MISSING and NO_MARKER (the directory under an
 *    unmounted share). NOT_WRITABLE, NOT_A_MOUNT and NOT_A_DIRECTORY are
 *    misconfiguration or a read-only export; restarting does not cure them.
 *  - A HUNG CHECK IS NOT A FAILURE. A hard-mounted NFS that hangs makes `stat` block,
 *    and exiting then would restart into a start-up that hangs too. A probe that does
 *    not answer in time changes nothing, and probes never overlap.
 *  - NOT READY FOR A WINDOW (default 10 minutes, `RELAY_STORE_SELF_RESTART_AFTER_MINUTES`,
 *    0 switches it off) before it considers exiting; if the check passes first it logs
 *    the recovery and disarms without exiting.
 *  - ONLY WHEN QUIET: no chat work open, and nothing seen for a minute (`activity.ts`).
 *    Telegram's offset moves when an update arrives, so an update killed mid-handling
 *    is not redelivered; the exit waits for a gap instead.
 *  - BACK-OFF THAT SURVIVES THE EXIT. The exit ends the process that remembered it, so
 *    the last exit is written to a small file in the container's writable layer, which
 *    a restart-policy restart keeps (a recreate, i.e. a deploy, resets it, which is
 *    right). The gap between exits is `RELAY_STORE_SELF_RESTART_BACKOFF_MINUTES` (default
 *    60), doubling with each exit that did not fix it, capped at six hours. A NAS that
 *    stays down therefore costs one brief restart an hour, then every two, four and six.
 *    The state is cleared when the store is seen ready.
 *  - FAIL CLOSED: if that file cannot be read or written the relay does not exit, and
 *    says so at error level. Without the file there is no back-off, and a loop is worse
 *    than the state this cures.
 *
 * Every refusal to exit is logged once per kind, so a relay that is stuck waiting says
 * why, and the armed line records the resolved settings (an unparseable value falls
 * back to the default and says so, never silently).
 */
import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { structuredLog } from "../redaction.js";
import type { DocumentStoreReadiness } from "../document-store.js";
import { checkDocumentStore } from "../document-store.js";
import type { RelayActivity } from "./activity.js";

/** EX_TEMPFAIL: "try again", which is what restarting is. Distinct from 0 (signal) and 1 (start failed). */
export const STORE_SELF_RESTART_EXIT_CODE = 75;

/** The reasons a new container start can cure. */
const RESTARTABLE = new Set(["MISSING", "NO_MARKER"]);

/** Whether a not-ready store is one a new container start can cure (the notice says so only then). */
export function restartCanCure(readiness: DocumentStoreReadiness): boolean {
  return !readiness.ok && RESTARTABLE.has(readiness.reason);
}

const MINUTE = 60_000;
const DEFAULT_AFTER_MINUTES = 10;
const DEFAULT_BACKOFF_MINUTES = 60;
const MAX_BACKOFF_MS = 6 * 60 * MINUTE;

export interface SelfHealConfig {
  /** How long the store must have been not ready before the relay may exit. */
  afterMs: number;
  /** The first gap between two exits; doubles with each exit that did not help. */
  backoffMs: number;
  maxBackoffMs: number;
  /** How often the store is looked at. */
  intervalMs: number;
  /** How long nothing may have happened in a chat before the relay exits. */
  quietMs: number;
  /** A check that has not answered by then is "hung", not "failed". */
  probeTimeoutMs: number;
  statePath: string;
}

/** Settings from the environment. `config: null` means switched off. */
export function selfHealConfig(env: NodeJS.ProcessEnv = process.env): { config: SelfHealConfig | null; problems: string[] } {
  const problems: string[] = [];
  const minutes = (name: string, fallback: number): number => {
    const raw = (env[name] ?? "").trim();
    if (raw === "") return fallback;
    const value = Number(raw);
    if (!Number.isFinite(value) || value < 0) {
      problems.push(`${name}=${JSON.stringify(raw.slice(0, 20))} is not a number of minutes; using ${fallback}`);
      return fallback;
    }
    return value;
  };
  const after = minutes("RELAY_STORE_SELF_RESTART_AFTER_MINUTES", DEFAULT_AFTER_MINUTES);
  const backoff = minutes("RELAY_STORE_SELF_RESTART_BACKOFF_MINUTES", DEFAULT_BACKOFF_MINUTES);
  if (after === 0) return { config: null, problems };
  const statePath = (env.RELAY_STORE_SELF_HEAL_STATE ?? "").trim() || path.join(tmpdir(), "kinerary-relay-store-self-heal.json");
  return {
    config: {
      afterMs: after * MINUTE,
      // A backoff of zero would be no back-off: the floor is one minute.
      backoffMs: Math.max(backoff * MINUTE, MINUTE),
      maxBackoffMs: Math.max(MAX_BACKOFF_MS, backoff * MINUTE),
      // A minute at the defaults; a short window (a test, or an operator who wants one) shortens both with it.
      intervalMs: Math.min(MINUTE, Math.max(250, (after * MINUTE) / 4)),
      quietMs: Math.min(MINUTE, after * MINUTE),
      probeTimeoutMs: 30_000,
      statePath,
    },
    problems,
  };
}

/** What survives the exit: when the relay last exited for this, and how many times in a row. */
export interface SelfHealState {
  lastExitAt: number;
  count: number;
}

export interface SelfHealStateStore {
  /** `null` when there is none. Throws when it exists and cannot be trusted. */
  read(): Promise<SelfHealState | null>;
  write(state: SelfHealState): Promise<void>;
  clear(): Promise<void>;
}

export function fileSelfHealState(file: string): SelfHealStateStore {
  return {
    async read() {
      let text: string;
      try {
        text = await readFile(file, "utf8");
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw e;
      }
      let parsed: Partial<SelfHealState> | null = null;
      try {
        parsed = JSON.parse(text) as Partial<SelfHealState>;
      } catch {
        parsed = null;
      }
      if (!parsed || !Number.isFinite(parsed.lastExitAt) || !Number.isInteger(parsed.count) || (parsed.count as number) < 1) {
        // A record that exists but cannot be read (a crash mid-write, a hand edit) still says the relay exited for this at about the
        // time the file was last written. Treating it as a recent exit keeps the back-off; throwing would block every restart for good.
        return { lastExitAt: (await stat(file)).mtimeMs, count: 1 };
      }
      return { lastExitAt: parsed.lastExitAt as number, count: parsed.count as number };
    },
    async write(state) {
      await mkdir(path.dirname(file), { recursive: true });
      // Written whole or not at all: a half-written record is the one thing the next lifetime could misread.
      const temp = `${file}.${process.pid}.tmp`;
      await writeFile(temp, JSON.stringify(state), "utf8");
      await rename(temp, file);
    },
    async clear() {
      await unlink(file).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== "ENOENT") throw e;
      });
    },
  };
}

export type SelfHealOutcome =
  | "recovered" // the store is ready: disarmed, state cleared
  | "waiting" // not ready, but not for long enough yet
  | "hung" // the check did not answer: nothing changes
  | "check_error" // the check threw: nothing changes
  | "not_restartable" // not ready for a reason a restart does not cure
  | "busy" // chats are in progress or just were: wait for a gap
  | "backoff" // exited recently enough that it must not again yet
  | "state_error" // the back-off record cannot be read or written: fail closed
  | "exit" // the exit function was called
  | "done"; // nothing left to do: recovered earlier, or the exit was already requested

export interface SelfHealDeps {
  config: SelfHealConfig;
  /** The store check; `checkDocumentStore` in production. */
  check: () => Promise<DocumentStoreReadiness>;
  activity: Pick<RelayActivity, "idle">;
  state: SelfHealStateStore;
  /** Starts the relay's orderly shutdown with this exit code. */
  exit: (code: number) => void;
  log: (line: string) => void;
  now?: () => number;
}

export interface StoreSelfHeal {
  /** One look at the store. The timer calls this; tests call it directly with a clock of their own. */
  tick(): Promise<SelfHealOutcome>;
  /** True once the store was seen ready or the exit was requested: there is nothing left to do. */
  readonly done: boolean;
}

export function createStoreSelfHeal(deps: SelfHealDeps): StoreSelfHeal {
  const now = deps.now ?? Date.now;
  const { config, log } = deps;
  const startedAt = now();
  let notReadySince: number | null = startedAt;
  let probing: Promise<DocumentStoreReadiness> | null = null;
  let done = false;
  // One line per kind of refusal, so a relay that waits for hours writes a few lines, not a thousand.
  const said = new Set<string>();
  const sayOnce = (kind: string, line: () => string) => {
    if (said.has(kind)) return;
    said.add(kind);
    log(line());
  };

  const gapFor = (count: number): number =>
    Math.min(config.backoffMs * 2 ** Math.max(0, count - 1), config.maxBackoffMs);

  async function probe(): Promise<DocumentStoreReadiness | "hung" | "error"> {
    // A previous check that is still stuck is the answer: never start a second one beside it.
    if (probing) return "hung";
    const started = deps.check();
    probing = started;
    void started.then(() => { probing = null; }, () => { probing = null; });
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<"hung">((resolve) => {
      // Not unref'd: it lasts one probe and is cleared below, and a pending race with no timer behind it can never settle.
      timer = setTimeout(() => resolve("hung"), config.probeTimeoutMs);
    });
    try {
      return await Promise.race([started, timeout]);
    } catch {
      return "error";
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    get done() { return done; },
    async tick() {
      if (done) return "done";
      const result = await probe();
      if (result === "hung") {
        sayOnce("hung", () => structuredLog("warn", "relay.document_store_check_hung", {
          effect: "the store check is not answering (a hung mount?): the relay does not restart for that and keeps checking",
        }));
        return "hung";
      }
      if (result === "error") {
        sayOnce("check_error", () => structuredLog("warn", "relay.document_store_check_failed", {
          effect: "the store check threw: no restart is decided on it",
        }));
        return "check_error";
      }
      said.delete("hung");
      said.delete("check_error");

      if (result.ok) {
        done = true;
        const waitedMs = now() - startedAt;
        await deps.state.clear().catch((e: unknown) => {
          log(structuredLog("warn", "relay.document_store_self_heal_state_not_cleared", {
            safe_error_code: (e as NodeJS.ErrnoException)?.code ?? "UNKNOWN",
          }));
        });
        log(structuredLog("info", "relay.document_store_recovered", {
          keeps_originals: true,
          after_ms: waitedMs,
          effect: "originals are kept again without a restart",
        }));
        return "recovered";
      }

      if (!RESTARTABLE.has(result.reason)) {
        // The window restarts: a store that is not-ready for a different reason is not the stale bind.
        notReadySince = null;
        sayOnce(`not_restartable:${result.reason}`, () => structuredLog("warn", "relay.document_store_self_restart_not_applicable", {
          reason: result.reason,
          detail: result.detail,
          effect: "a restart does not cure this: fix the store; the relay keeps checking",
        }));
        return "not_restartable";
      }
      notReadySince ??= now();
      const notReadyMs = now() - notReadySince;
      if (notReadyMs < config.afterMs) return "waiting";

      if (!deps.activity.idle(config.quietMs)) {
        sayOnce("busy", () => structuredLog("info", "relay.document_store_self_restart_deferred", {
          why: "a chat is in progress or was a moment ago",
          not_ready_ms: notReadyMs,
        }));
        return "busy";
      }
      said.delete("busy");

      let previous: SelfHealState | null;
      try {
        previous = await deps.state.read();
      } catch (e) {
        sayOnce("state_error", () => structuredLog("error", "relay.document_store_self_restart_blocked", {
          why: "the back-off record cannot be read, and without it a NAS that stays down would restart the relay in a loop",
          safe_error_code: (e as NodeJS.ErrnoException)?.code ?? (e instanceof Error ? e.name : "UNKNOWN"),
          hint: "the store is still not ready: mount the share and restart the relay by hand",
        }));
        return "state_error";
      }
      if (previous) {
        const sinceExit = now() - previous.lastExitAt;
        const gap = gapFor(previous.count);
        if (sinceExit < gap) {
          sayOnce("backoff", () => structuredLog("warn", "relay.document_store_self_restart_deferred", {
            why: "the relay already restarted for this and the share is still not there",
            restarts_in_a_row: previous.count,
            next_restart_not_before_ms_from_now: Math.max(0, gap - sinceExit),
          }));
          return "backoff";
        }
      }

      const next: SelfHealState = { lastExitAt: now(), count: (previous?.count ?? 0) + 1 };
      try {
        await deps.state.write(next);
      } catch (e) {
        sayOnce("state_error", () => structuredLog("error", "relay.document_store_self_restart_blocked", {
          why: "the back-off record cannot be written, and without it a NAS that stays down would restart the relay in a loop",
          safe_error_code: (e as NodeJS.ErrnoException)?.code ?? "UNKNOWN",
          hint: "the store is still not ready: mount the share and restart the relay by hand",
        }));
        return "state_error";
      }
      // The read and the write above were awaited: work that began in the gap must not be killed. Looked at again right before the exit,
      // and the record this attempt wrote is put back so a refused exit does not count against the back-off.
      if (!deps.activity.idle(config.quietMs)) {
        await (previous ? deps.state.write(previous) : deps.state.clear()).catch(() => {});
        sayOnce("busy", () => structuredLog("info", "relay.document_store_self_restart_deferred", {
          why: "a chat began while the restart was being prepared",
          not_ready_ms: notReadyMs,
        }));
        return "busy";
      }
      done = true;
      log(structuredLog("error", "relay.document_store_self_restart", {
        reason: result.reason,
        not_ready_ms: notReadyMs,
        restarts_in_a_row: next.count,
        exit_code: STORE_SELF_RESTART_EXIT_CODE,
        effect: "exiting once so the restart policy starts the relay again and its bind of the document store is resolved afresh",
      }));
      deps.exit(STORE_SELF_RESTART_EXIT_CODE);
      return "exit";
    },
  };
}

export interface StartSelfHealOptions {
  env?: NodeJS.ProcessEnv;
  /** The check the relay made at start. */
  readiness: DocumentStoreReadiness;
  activity: RelayActivity;
  exit: (code: number) => void;
  log: (line: string) => void;
  now?: () => number;
  check?: () => Promise<DocumentStoreReadiness>;
  state?: SelfHealStateStore;
}

/**
 * Called once at start. Returns the handle that stops the timer (the shutdown calls it),
 * or `null` when there is nothing to watch: the store was ready, the deployment does not
 * require one, or the feature is switched off.
 */
export async function startStoreSelfHeal(options: StartSelfHealOptions): Promise<{ stop(): void; tick(): Promise<SelfHealOutcome> } | null> {
  const env = options.env ?? process.env;
  const { config, problems } = selfHealConfig(env);
  const state = options.state ?? (config ? fileSelfHealState(config.statePath) : null);

  if (options.readiness.ok) {
    // This start found the store: whatever a previous episode left is over.
    await state?.clear().catch(() => {});
    return null;
  }
  // Armed only where a new container start can help: another reason (not writable, not a mount, not configured) is not the stale bind.
  if (env.DOCUMENT_STORE_REQUIRED !== "1" || !restartCanCure(options.readiness)) return null;
  for (const problem of problems) {
    options.log(structuredLog("warn", "relay.document_store_self_heal_setting", { problem }));
  }
  if (!config || !state) {
    options.log(structuredLog("info", "relay.document_store_self_heal_off", {
      effect: "a store that mounts after the relay started is not picked up until the relay is restarted by hand",
    }));
    return null;
  }

  const heal = createStoreSelfHeal({
    config,
    check: options.check ?? (() => checkDocumentStore(env)),
    activity: options.activity,
    state,
    exit: options.exit,
    log: options.log,
    ...(options.now ? { now: options.now } : {}),
  });
  options.log(structuredLog("info", "relay.document_store_self_heal_armed", {
    restart_if_not_ready_for_minutes: config.afterMs / MINUTE,
    restart_gap_minutes: config.backoffMs / MINUTE,
    exit_code: STORE_SELF_RESTART_EXIT_CODE,
  }));
  let running = false;
  const timer = setInterval(() => {
    // Never two ticks at once; a tick that is still waiting on a slow check simply skips the next.
    if (heal.done) { clearInterval(timer); return; }
    if (running) return;
    running = true;
    void heal.tick().catch(() => {}).finally(() => { running = false; });
  }, config.intervalMs);
  timer.unref?.();
  return { stop: () => clearInterval(timer), tick: () => heal.tick() };
}
