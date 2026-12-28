/**
 * The live view's switch, and the relay's heartbeat (owner dashboard S4, docs/specs/sprint-10/x-owner-dashboard.md section C).
 *
 * THE SWITCH is `OWNER_LIVE_ENABLED=1` (exactly "1"), default OFF, read per process in the shape of `USAGE_LEDGER_ENABLED` and
 * `ASSISTANT_EVENTS_ENABLED`: shipping this code never turns the view on. Two processes read it:
 *   - the API mounts `/v1/owner/live*` only when it is on (off, those paths answer the same 404 as any unknown path);
 *   - the relay writes its heartbeat only when it is on (off, it writes nothing and the health panel says the relay is silent).
 * Each says which, once, at start (`owner_live.enabled|disabled`). A deployment that sets it on the API and forgets the relay gets a
 * health panel that says "no heartbeat", not a green one.
 *
 * WHY THE RELAY WRITES A ROW. The WhatsApp bridge's state lives only in the relay's memory (BridgeStateTracker), and the relay is a
 * separate process from the API, so there is no call the API could make. One small row per component in `control_plane.relay_health`,
 * rewritten every few seconds, is the whole channel: a state word from a CLOSED list (never the bridge's own free text) and a time.
 * A row that has not moved for `RELAY_HEALTH_STALE_MS` is shown as stale by the reader, not as its last word.
 */
import type pg from "pg";
import { structuredLog } from "./redaction.js";

export const OWNER_LIVE_SETTING = "OWNER_LIVE_ENABLED";
export const RELAY_HEALTH_INTERVAL_MS = 10_000;
/** A heartbeat older than this is "stale" to the reader: three beats missed. */
export const RELAY_HEALTH_STALE_MS = 35_000;

export const RELAY_COMPONENTS = ["relay", "whatsapp_bridge"] as const;
export type RelayComponent = (typeof RELAY_COMPONENTS)[number];
/** The closed set the table's CHECK allows. */
export const RELAY_HEALTH_STATES = ["up", "connected", "unavailable", "logged_out", "disconnected", "other"] as const;
export type RelayHealthState = (typeof RELAY_HEALTH_STATES)[number];

export function ownerLiveSetting(env: NodeJS.ProcessEnv): { enabled: boolean; unrecognized: boolean } {
  const raw = env[OWNER_LIVE_SETTING];
  if (raw === "1") return { enabled: true, unrecognized: false };
  return { enabled: false, unrecognized: raw !== undefined && raw !== "" && raw !== "0" };
}

/** Says, once, whether this process serves or writes for the live view. Returns the answer. */
export function announceOwnerLive(env: NodeJS.ProcessEnv, log: (line: string) => void, processName: string, extra: Record<string, unknown> = {}): boolean {
  const setting = ownerLiveSetting(env);
  if (setting.unrecognized) {
    log(structuredLog("warn", "owner_live.setting_unrecognized", { setting: OWNER_LIVE_SETTING, hint: "only 1 enables the live view; treating this as off" }));
  }
  log(structuredLog(setting.enabled ? "info" : "warn", setting.enabled ? "owner_live.enabled" : "owner_live.disabled", { process: processName, ...extra }));
  return setting.enabled;
}

/** The bridge's own word, reduced to the table's closed list. An unknown word is `other`: never stored as it came. */
export function bridgeStateWord(state: string | null): RelayHealthState | null {
  if (state === null) return null;
  return (RELAY_HEALTH_STATES as readonly string[]).includes(state) && state !== "up" ? (state as RelayHealthState) : "other";
}

/**
 * Runs `fn` on one pooled connection inside a transaction whose FIRST statement bounds every later one (`statement_timeout`,
 * `lock_timeout`), then gives the connection back. The relay's routing and this process's requests share one pool, so a statement
 * that hangs must cost one connection for `ms` at most, never one for ever. Rolls back on any error.
 */
export async function withBoundedClient<T>(
  db: Pick<pg.Pool, "connect">, ms: number, fn: (client: pg.PoolClient) => Promise<T>, readOnly = false,
): Promise<T> {
  const client = await db.connect();
  try {
    await client.query(readOnly ? "BEGIN READ ONLY" : "BEGIN");
    await client.query(`SET LOCAL statement_timeout = ${Math.trunc(ms)}`);
    await client.query(`SET LOCAL lock_timeout = ${Math.trunc(ms)}`);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export interface RelayHealthSource {
  /** `BridgeStateTracker.state`: null before the bridge has answered once, or when this relay has no WhatsApp. */
  whatsappBridge(): string | null;
}

/**
 * Starts the heartbeat: at once and then every `intervalMs`. Returns a stop function. A failed write is logged once per run of
 * failures (never per beat) and costs nothing else: the relay's work does not wait on it, and the reader shows the row as stale.
 */
export function startRelayHealthBeat(
  db: Pick<pg.Pool, "connect">, source: RelayHealthSource, log: (line: string) => void,
  options: { intervalMs?: number; afterBeat?: () => unknown } = {},
): () => void {
  const intervalMs = options.intervalMs ?? RELAY_HEALTH_INTERVAL_MS;
  let failing = false;
  let inFlight = false;
  const beat = async (): Promise<void> => {
    if (inFlight) return;
    inFlight = true;
    try {
      const rows: Array<[RelayComponent, RelayHealthState]> = [["relay", "up"]];
      const bridge = bridgeStateWord(source.whatsappBridge());
      if (bridge) rows.push(["whatsapp_bridge", bridge]);
      await withBoundedClient(db, 5_000, async (client) => {
        for (const [component, state] of rows) {
          await client.query(
            // The database's clock, so the reader's age needs no agreement between two hosts' clocks.
            `INSERT INTO control_plane.relay_health (component, state, observed_at) VALUES ($1, $2, now())
             ON CONFLICT (component) DO UPDATE SET state = EXCLUDED.state, observed_at = EXCLUDED.observed_at`,
            [component, state],
          );
        }
      });
      if (failing) log(structuredLog("info", "owner_live.heartbeat_recovered", {}));
      failing = false;
      // Whatever else rides this beat (the document store's state, health-recordings.ts): after the heartbeat's own write, on its own
      // connection, so what it needs cannot make the heartbeat fail. Never awaited into the beat's failure handling.
      try { void Promise.resolve(options.afterBeat?.()).catch(() => {}); } catch { /* the beat is not its business */ }
    } catch (error) {
      if (!failing) log(structuredLog("warn", "owner_live.heartbeat_failed", { safe_error_code: error instanceof Error ? error.name : "UNKNOWN", effect: "the health panel shows the relay as stale until this recovers" }));
      failing = true;
    } finally {
      inFlight = false;
    }
  };
  void beat();
  const timer = setInterval(() => { void beat(); }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
