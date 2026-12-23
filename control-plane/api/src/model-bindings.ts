/**
 * A model chain for one trip or one account, laid over the global one (docs/specs/sprint-10/x-owner-f3-scoped-bindings.md).
 *
 * The global chain per task stays in `model_task_settings` (model-task-settings.ts). This is the store for the exceptions only:
 * the relay loads them on its 30-second poll, the owner's pages read and write them.
 */
import { randomBytes } from "node:crypto";
import type pg from "pg";
import { NOT_RETIRED_SQL } from "./trip-retirement.js";
import { fallbacksFromJson, type RunnerKind, type SwitchableTask, type TaskBinding } from "./model-task-settings.js";

export const BINDING_SCOPES = ["trip", "user"] as const;
export type BindingScope = (typeof BINDING_SCOPES)[number];

/** Every scoped chain there may be, all trips and accounts together: the relay reads the whole table every 30 seconds. */
export const MAX_SCOPED_BINDINGS = 200;

export class TooManyBindingsError extends Error {
  constructor() {
    super("too many scoped model bindings");
    this.name = "TooManyBindingsError";
  }
}

/** The scoped chains in force: per trip and per account, a chain per task. */
export interface ScopedBindings {
  trip: ReadonlyMap<string, ReadonlyMap<string, TaskBinding>>;
  user: ReadonlyMap<string, ReadonlyMap<string, TaskBinding>>;
}

export const NO_SCOPED_BINDINGS: ScopedBindings = { trip: new Map(), user: new Map() };

export interface ScopedBindingRow {
  scope: BindingScope;
  scopeId: string;
  task: string;
  binding: TaskBinding;
  changedAt: Date;
}

interface DbRow { scope: BindingScope; scope_id: string; task: string; runner: RunnerKind; model: string; fallbacks: unknown; changed_at: Date }

const bindingOf = (row: DbRow): TaskBinding => {
  const fallbacks = fallbacksFromJson(row.fallbacks);
  return { runner: row.runner, model: row.model, ...(fallbacks.length ? { fallbacks } : {}) };
};

/** Every scoped chain, oldest change last. Bounded by the write-side limit, and again here so a hand-made table cannot grow the poll. */
export async function listScopedBindings(db: Pick<pg.Pool, "query">): Promise<ScopedBindingRow[]> {
  const res = await db.query<DbRow>(
    `SELECT scope, scope_id, task, runner, model, fallbacks, changed_at
       FROM control_plane.model_bindings
      ORDER BY changed_at DESC, scope, scope_id, task
      LIMIT ${MAX_SCOPED_BINDINGS}`,
  );
  return res.rows.map((row) => ({ scope: row.scope, scopeId: row.scope_id, task: row.task, binding: bindingOf(row), changedAt: row.changed_at }));
}

export async function loadScopedBindings(db: Pick<pg.Pool, "query">): Promise<ScopedBindings> {
  const out = { trip: new Map<string, Map<string, TaskBinding>>(), user: new Map<string, Map<string, TaskBinding>>() };
  // What the relay serves: not the chains of a retired trip or of a deleted account. Those stay in the table (the foreign keys
  // remove them only with the row itself) and on the owner's pages, where they can be removed.
  const res = await db.query<DbRow>(
    `SELECT b.scope, b.scope_id, b.task, b.runner, b.model, b.fallbacks, b.changed_at
       FROM control_plane.model_bindings b
       LEFT JOIN control_plane.trips t ON t.id = b.trip_id
       LEFT JOIN control_plane.users u ON u.id = b.user_id
      WHERE (b.scope = 'trip' AND ${NOT_RETIRED_SQL}) OR (b.scope = 'user' AND u.status <> 'deleted')
      ORDER BY b.changed_at DESC, b.scope, b.scope_id, b.task
      LIMIT ${MAX_SCOPED_BINDINGS}`,
  );
  for (const row of res.rows) {
    const byId = out[row.scope];
    if (!byId) continue;
    let tasks = byId.get(row.scope_id);
    if (!tasks) byId.set(row.scope_id, (tasks = new Map()));
    tasks.set(row.task, bindingOf(row));
  }
  return out;
}

/**
 * Save a scope's chain for a task, or remove it with `null`. Recorded in the history either way. A new chain over the limit is
 * refused with `TooManyBindingsError`; replacing one that exists never is. An unknown trip or account fails on its foreign key:
 * the caller checks existence first and answers 404.
 */
export async function setScopedBinding(
  db: pg.Pool,
  input: { scope: BindingScope; scopeId: string; task: SwitchableTask; binding: TaskBinding | null; changedBy: string },
): Promise<void> {
  const fallbacksJson = JSON.stringify((input.binding?.fallbacks ?? []).map((entry) => ({ runner: entry.runner, model: entry.model })));
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    // One writer at a time, so two saves cannot both count 199.
    await client.query("LOCK TABLE control_plane.model_bindings IN SHARE ROW EXCLUSIVE MODE");
    if (input.binding) {
      const existing = await client.query(
        "SELECT 1 FROM control_plane.model_bindings WHERE scope = $1 AND scope_id = $2 AND task = $3",
        [input.scope, input.scopeId, input.task],
      );
      if (!existing.rowCount) {
        const count = await client.query<{ count: number }>("SELECT count(*)::int AS count FROM control_plane.model_bindings");
        if ((count.rows[0]?.count ?? 0) >= MAX_SCOPED_BINDINGS) throw new TooManyBindingsError();
      }
      await client.query(
        `INSERT INTO control_plane.model_bindings (scope, scope_id, task, runner, model, fallbacks, changed_by)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)
         ON CONFLICT (scope, scope_id, task) DO UPDATE
           SET runner = EXCLUDED.runner, model = EXCLUDED.model, fallbacks = EXCLUDED.fallbacks,
               changed_by = EXCLUDED.changed_by, changed_at = now()`,
        [input.scope, input.scopeId, input.task, input.binding.runner, input.binding.model, fallbacksJson, input.changedBy],
      );
    } else {
      const removed = await client.query(
        "DELETE FROM control_plane.model_bindings WHERE scope = $1 AND scope_id = $2 AND task = $3",
        [input.scope, input.scopeId, input.task],
      );
      // Removing what was never there is not a change: no history row for it.
      if (!removed.rowCount) {
        await client.query("COMMIT");
        return;
      }
    }
    await client.query(
      `INSERT INTO control_plane.model_binding_history (id, scope, scope_id, task, runner, model, fallbacks, changed_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)`,
      [
        `mbh_${randomBytes(16).toString("hex")}`,
        input.scope,
        input.scopeId,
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
