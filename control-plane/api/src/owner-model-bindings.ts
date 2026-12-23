/**
 * A model chain for one trip or one account, over the owner API (docs/specs/sprint-10/x-owner-f3-scoped-bindings.md, "Owner API").
 *
 *   GET    /v1/owner/models/bindings                          read  every scoped chain, by label
 *   GET    /v1/owner/models/bindings/trip/:id                 read  per functionality: its own chain, the chain in force, where it comes from
 *   GET    /v1/owner/models/bindings/account/:id              read  the same for a person, and the account's trips that have a chain of their own
 *   PUT    /v1/owner/models/bindings/:scope/:id/:task         act   save a chain (a session needs CSRF and Origin, as every owner write does)
 *   DELETE /v1/owner/models/bindings/:scope/:id/:task         act   remove it: 204 whether or not there was one
 *
 * THE URL WORD for a person is `account`; the table's word for it is `user` (model-bindings.ts). `user` in a URL is a 404, so there is
 * one spelling on the wire.
 *
 * A WRITE IS A GLOBAL SAVE'S, NARROWED. The chain goes through the same `validateChain` (allowed runners, forbidden models, the group
 * judge's two entries), so a scoped save refuses exactly what a global one refuses, and nothing more: a model that merely looks like a
 * key passes both. Only a functionality that is editable globally is editable here, and the group judge not for an account: its sender
 * is not a resolved account, so such a chain could never be reached (spec section 4).
 *
 * WHAT IS NOT SERVED. A trip is named by its slug and a person by the name they chose (`given_name`, the one the accounts list serves),
 * never by `display_name`, which for an email account is the address's local part. No Hermes profile name, chat id, address or word a
 * member wrote is read by any query in this file.
 *
 * NOTHING STORED IS TRUSTED. A chain read back is shape-checked again (`shownModel`); an entry that fails is shown as `unreadable`, never
 * as it was stored. A row for a functionality this build does not know is not listed.
 *
 * `source` IS COMPUTED HERE, FROM THE DATABASE: the scope's own row, then (for a trip page) nothing in between, then the global row, then
 * what the relay reports for the environment, then none. On an account page the trip level differs per trip, so it is not folded into
 * the account's `chain`: the trips that have a chain of their own are a separate list.
 */
import type { FastifyRequest } from "fastify";
import type pg from "pg";
import { MAX_SCOPED_BINDINGS, TooManyBindingsError, listScopedBindings, setScopedBinding, type BindingScope } from "./model-bindings.js";
import { MAX_CHAIN, SWITCHABLE_TASKS, fallbacksFromJson, type ChainEntry, type SwitchableTask } from "./model-task-settings.js";
import { sha256 } from "./owner-auth.js";
import { auditSafe } from "./owner-companion-models.js";
import type { MODEL_FUNCTIONS, OwnerModelsContext, Who, functionBodies, validateChain as validateChainFn } from "./owner-models.js";
import { NOT_RETIRED_SQL, RETIRED_SLUG_PREFIX } from "./trip-retirement.js";

type Spec = (typeof MODEL_FUNCTIONS)[number];
type GlobalBody = Awaited<ReturnType<typeof functionBodies>>[number];

/** What this file needs of owner-models.ts, handed over at registration so the two files never import each other's values at load time. */
export interface BindingRouteOptions {
  /** One save budget for these routes, under its own name (not the companions', not a provider's). */
  admit: () => boolean;
  functions: readonly Spec[];
  runners: ReadonlyArray<{ id: string; label: string; suggestions: readonly string[] }>;
  recommended: readonly ChainEntry[];
  validateChain: typeof validateChainFn;
  shownModel: (entry: ChainEntry) => boolean;
  globalBodies: (only?: string) => Promise<GlobalBody[]>;
}

type Kind = "trip" | "account";
const STORED: Readonly<Record<Kind, BindingScope>> = { trip: "trip", account: "user" };
const KIND_OF: Readonly<Record<BindingScope, Kind>> = { trip: "trip", user: "account" };
const ID_SHAPE: Readonly<Record<Kind, RegExp>> = { trip: /^trip_[A-Za-z0-9]{8,64}$/, account: /^user_[A-Za-z0-9]{8,64}$/ };
const NOT_FOUND: Readonly<Record<Kind, string>> = { trip: "TRIP_NOT_FOUND", account: "ACCOUNT_NOT_FOUND" };
const isKind = (word: string): word is Kind => word === "trip" || word === "account";

export type BindingSource = "account" | "trip" | "global" | "environment" | "none" | "unknown";

/** Why a functionality has no editor here. A closed list of sentences: nothing is built from stored text. */
const REASONS: Readonly<Record<string, string>> = {
  plan_review: "Plan review is set in the deployment's environment and is not switchable, for a trip or a person.",
  companion: "A companion's model is one chain for every trip, set in the Companions section of the Models page.",
  companion_delegation: "A companion's delegated work is set with its chain, for every trip, in the Companions section of the Models page.",
  interview_agent: "This agent's model is set in its own profile. It is not switchable per trip or per person.",
  extract_agent: "This agent's model is set in its own profile. It is not switchable per trip or per person.",
  fleet_monitor: "This agent's model is set in its own profile. It is not switchable per trip or per person.",
};
const GROUP_JUDGE_ACCOUNT = "The group judge decides on a message in a group chat and does not know who sent it, so a person's chain cannot reach it.";
const RETIRED_TRIP = "This trip was retired, so it can no longer be given a chain.";
/** The one call site a scope does not reach (spec section 4): said on the row, because the saved chain looks as if it should. */
const NOTES: Readonly<Record<string, string>> = {
  extract_itinerary: "Used by the relay only. The interview service builds its own model from the environment and does not read a saved chain, global or not.",
};

const iso = (value: unknown): string | null => (value instanceof Date && !Number.isNaN(value.getTime()) ? value.toISOString() : null);

interface StoredRow { task: string; runner: string; model: string; fallbacks: unknown; changed_at: Date }

/** A stored chain as it may be shown: an entry that is not shaped like one is a placeholder, never as it was stored. */
function shownChain(row: { runner: string; model: string; fallbacks: unknown }, shown: (entry: ChainEntry) => boolean): ChainEntry[] {
  return [{ runner: row.runner as ChainEntry["runner"], model: row.model }, ...fallbacksFromJson(row.fallbacks)]
    .map((entry) => (shown(entry) ? { runner: entry.runner, model: entry.model } : { runner: entry.runner, model: "unreadable" }));
}

export function registerModelBindingRoutes(ctx: OwnerModelsContext, options: BindingRouteOptions): void {
  const { scope, db, guard, audit } = ctx;
  const { functions, shownModel } = options;
  const via = (who: Who) => ({ via: who.via, ...(who.keyId ? { keyRef: who.keyId } : {}) });
  const bodyOf = (request: FastifyRequest): Record<string, unknown> =>
    (request.body && typeof request.body === "object" && !Array.isArray(request.body) ? request.body : {}) as Record<string, unknown>;
  const taskLabel = (task: string): string | null => functions.find((f) => f.task === task)?.label ?? null;
  const switchable = (spec: Spec): boolean => spec.allowedRunners !== undefined && (SWITCHABLE_TASKS as readonly string[]).includes(spec.task);

  // ── What a scope is ────────────────────────────────────────────────────────────

  interface Found { id: string; label: string; state: string | null; retired: boolean }

  /** The trip or the person, or null. `gone` also finds a retired trip or a deleted account: reading and removing what they still hold. */
  async function lookup(kind: Kind, id: string, gone: boolean): Promise<Found | null> {
    if (!ID_SHAPE[kind].test(id)) return null;
    if (kind === "trip") {
      const row = (await db.query<{ id: string; slug: string; lifecycle_state: string }>(
        "SELECT t.id, t.slug, t.lifecycle_state FROM control_plane.trips t WHERE t.id = $1", [id],
      )).rows[0];
      if (!row) return null;
      const retired = row.slug.startsWith(RETIRED_SLUG_PREFIX);
      return retired && !gone ? null : { id: row.id, label: row.slug, state: row.lifecycle_state, retired };
    }
    // The name the person chose, else "(no name)": the same rule as the accounts list.
    const row = (await db.query<{ id: string; status: string; label: string }>(
      "SELECT u.id, u.status, COALESCE(u.given_name, '(no name)') AS label FROM control_plane.users u WHERE u.id = $1", [id],
    )).rows[0];
    if (!row) return null;
    const deleted = row.status === "deleted";
    return deleted && !gone ? null : { id: row.id, label: row.label, state: null, retired: deleted };
  }

  // ── The read ───────────────────────────────────────────────────────────────────

  async function ownRows(kind: Kind, id: string): Promise<Map<string, StoredRow>> {
    const rows = await db.query<StoredRow>(
      "SELECT task, runner, model, fallbacks, changed_at FROM control_plane.model_bindings WHERE scope = $1 AND scope_id = $2",
      [STORED[kind], id],
    );
    return new Map(rows.rows.map((row) => [row.task, row]));
  }

  function globalSource(body: GlobalBody | undefined): BindingSource {
    if (!body) return "unknown";
    return body.source === "saved" ? "global" : body.source;
  }

  async function functionRows(kind: Kind, found: Found, only?: string) {
    const [own, globals] = await Promise.all([ownRows(kind, found.id), options.globalBodies(only)]);
    return functions.filter((spec) => !only || spec.task === only).map((spec) => {
      const canScope = switchable(spec);
      let reason: string | undefined;
      if (!canScope) reason = REASONS[spec.task] ?? "This one is not switchable per trip or per person.";
      else if (kind === "account" && spec.task === "group_judge") reason = GROUP_JUDGE_ACCOUNT;
      else if (found.retired) reason = kind === "trip" ? RETIRED_TRIP : "This account was deleted, so it can no longer be given a chain.";
      const row = canScope ? own.get(spec.task) : undefined;
      const mine = row ? shownChain(row, shownModel) : null;
      const base = globals.find((body) => body.task === spec.task);
      const chain = mine ?? base?.chain ?? null;
      const source: BindingSource = mine ? kind : globalSource(base);
      return {
        task: spec.task, label: spec.label, group: spec.group, description: spec.description,
        editable: reason === undefined, ...(reason ? { reason } : {}),
        ...(NOTES[spec.task] && canScope ? { note: NOTES[spec.task] } : {}),
        allowedRunners: canScope ? [...spec.allowedRunners!] : [], maxChain: spec.maxChain ?? MAX_CHAIN,
        own: mine, chain, source, changedAt: row ? iso(row.changed_at) : null,
      };
    });
  }

  /** What the editor needs besides the rows: the runners' labels and suggestions, and the recommended chain. */
  const catalogue = () => ({
    limit: MAX_SCOPED_BINDINGS,
    runners: options.runners.map((runner) => ({ id: runner.id, label: runner.label, suggestions: [...runner.suggestions] })),
    recommended: options.recommended.map((entry) => ({ runner: entry.runner, model: entry.model })),
  });

  /** The account's trips that have a chain of their own, because the trip level is per trip and the account's `chain` does not fold it in. */
  async function accountTrips(userId: string) {
    const rows = await db.query<{ trip_id: string; slug: string; task: string; runner: string; model: string; fallbacks: unknown }>(
      `SELECT t.id AS trip_id, t.slug, b.task, b.runner, b.model, b.fallbacks
         FROM control_plane.trip_memberships m
         JOIN control_plane.trips t ON t.id = m.trip_id
         JOIN control_plane.model_bindings b ON b.scope = 'trip' AND b.scope_id = t.id
        WHERE m.user_id = $1 AND m.status = 'active' AND ${NOT_RETIRED_SQL}
        ORDER BY t.slug, t.id, b.task`,
      [userId],
    );
    return rows.rows.flatMap((row) => {
      const label = taskLabel(row.task);
      return label === null ? [] : [{ tripId: row.trip_id, label: row.slug, task: row.task, taskLabel: label, chain: shownChain(row, shownModel) }];
    });
  }

  scope.get("/v1/owner/models/bindings", async (request, reply) => {
    const who = await guard(request, reply, "read", false);
    if (!who) return reply;
    const rows = await listScopedBindings(db);
    const tripIds = [...new Set(rows.filter((row) => row.scope === "trip").map((row) => row.scopeId))];
    const userIds = [...new Set(rows.filter((row) => row.scope === "user").map((row) => row.scopeId))];
    const [trips, users] = await Promise.all([
      db.query<{ id: string; slug: string }>("SELECT id, slug FROM control_plane.trips WHERE id = ANY($1::text[])", [tripIds]),
      db.query<{ id: string; status: string; label: string }>(
        "SELECT id, status, COALESCE(given_name, '(no name)') AS label FROM control_plane.users WHERE id = ANY($1::text[])", [userIds],
      ),
    ]);
    const tripById = new Map(trips.rows.map((row) => [row.id, row]));
    const userById = new Map(users.rows.map((row) => [row.id, row]));
    const bindings = rows.flatMap((row) => {
      const label = taskLabel(row.task);
      if (label === null) return [];
      const kind = KIND_OF[row.scope];
      const named = kind === "trip" ? tripById.get(row.scopeId) : userById.get(row.scopeId);
      const live = kind === "trip"
        ? Boolean(named) && !(named as { slug: string }).slug.startsWith(RETIRED_SLUG_PREFIX)
        : Boolean(named) && (named as { status: string }).status !== "deleted";
      // A person who is gone is not named: the accounts list serves nothing for a deleted account, and neither does this.
      const name = !named ? "(removed)" : kind === "trip" ? (named as { slug: string }).slug : live ? (named as { label: string }).label : "(deleted account)";
      return [{
        scope: kind, id: row.scopeId, label: name, task: row.task, taskLabel: label,
        chain: shownChain({ runner: row.binding.runner, model: row.binding.model, fallbacks: row.binding.fallbacks ?? [] }, shownModel),
        changedAt: iso(row.changedAt), live,
      }];
    });
    await audit("owner.read.models", who.owner.id, "bindings", via(who));
    return { limit: MAX_SCOPED_BINDINGS, bindings };
  });

  scope.get("/v1/owner/models/bindings/trip/:id", async (request, reply) => {
    const who = await guard(request, reply, "read", false);
    if (!who) return reply;
    const id = String((request.params as { id?: unknown }).id ?? "");
    const found = await lookup("trip", id, true);
    if (!found) return reply.code(404).send({ error: NOT_FOUND.trip });
    await audit("owner.read.models", who.owner.id, `bindings:trip:${found.id}`, via(who));
    return { scope: "trip", id: found.id, label: found.label, state: found.state, retired: found.retired, ...catalogue(), functions: await functionRows("trip", found) };
  });

  scope.get("/v1/owner/models/bindings/account/:id", async (request, reply) => {
    const who = await guard(request, reply, "read", false);
    if (!who) return reply;
    const id = String((request.params as { id?: unknown }).id ?? "");
    const found = await lookup("account", id, false);
    if (!found) return reply.code(404).send({ error: NOT_FOUND.account });
    await audit("owner.read.models", who.owner.id, `bindings:account:${found.id}`, via(who));
    return { scope: "account", id: found.id, label: found.label, ...catalogue(), functions: await functionRows("account", found), trips: await accountTrips(found.id) };
  });

  // ── The writes ─────────────────────────────────────────────────────────────────

  const names = (entries: readonly ChainEntry[]) => auditSafe(entries.map((entry) => `${entry.runner}:${entry.model}`).join(","));

  scope.put("/v1/owner/models/bindings/:scope/:id/:task", async (request, reply) => {
    const who = await guard(request, reply, "act", true);
    if (!who) return reply;
    const params = request.params as { scope?: unknown; id?: unknown; task?: unknown };
    const word = String(params.scope ?? ""); const id = String(params.id ?? ""); const task = String(params.task ?? "");
    if (!isKind(word)) return reply.code(404).send({ error: "SCOPE_NOT_FOUND" });
    const kind = word;
    const spec = functions.find((f) => f.task === task);
    if (!spec) return reply.code(404).send({ error: "FUNCTION_NOT_FOUND" });
    // The same check as a global save, then the narrowing that is this scope's own.
    const checked = options.validateChain(task, bodyOf(request).chain);
    if (!checked.ok) return reply.code(400).send({ error: "INVALID_REQUEST", reason: checked.reason });
    if (kind === "account" && task === "group_judge") return reply.code(400).send({ error: "INVALID_REQUEST", reason: "not_editable" });
    const found = await lookup(kind, id, false);
    if (!found) return reply.code(404).send({ error: NOT_FOUND[kind] });
    // The limit, asked before the minute's budget: the store decides it again under its lock, and this look keeps a save that can
    // only be refused from spending one of the six.
    const room = (await db.query<{ own: boolean; total: number }>(
      `SELECT EXISTS (SELECT 1 FROM control_plane.model_bindings WHERE scope = $1 AND scope_id = $2 AND task = $3) AS own,
              (SELECT count(*)::int FROM control_plane.model_bindings) AS total`,
      [STORED[kind], found.id, checked.task],
    )).rows[0];
    if (room && !room.own && room.total >= MAX_SCOPED_BINDINGS) return reply.code(409).send({ error: "too_many_bindings" });
    // After every refusal above, so a refused request spends none of the minute's six.
    if (!options.admit()) return reply.code(429).send({ error: "TOO_SOON" });
    try {
      await setScopedBinding(db, { scope: STORED[kind], scopeId: found.id, task: checked.task, binding: checked.binding, changedBy: sha256(`owner:${who.owner.id}`) });
    } catch (error) {
      if (error instanceof TooManyBindingsError) return reply.code(409).send({ error: "too_many_bindings" });
      throw error;
    }
    const entries: ChainEntry[] = [{ runner: checked.binding.runner, model: checked.binding.model }, ...(checked.binding.fallbacks ?? [])];
    await audit("owner.model_binding.set", who.owner.id, `${kind}:${found.id}`, { ...via(who), task: checked.task, entries: entries.length, chain: names(entries) });
    return { function: (await functionRows(kind, found, checked.task))[0] };
  });

  scope.delete("/v1/owner/models/bindings/:scope/:id/:task", async (request, reply) => {
    const who = await guard(request, reply, "act", true);
    if (!who) return reply;
    const params = request.params as { scope?: unknown; id?: unknown; task?: unknown };
    const word = String(params.scope ?? ""); const id = String(params.id ?? ""); const task = String(params.task ?? "");
    if (!isKind(word)) return reply.code(404).send({ error: "SCOPE_NOT_FOUND" });
    const kind = word;
    const spec = functions.find((f) => f.task === task);
    if (!spec) return reply.code(404).send({ error: "FUNCTION_NOT_FOUND" });
    // As the global removal: a functionality that has no chain to remove is a 400, not a quiet 204.
    if (!switchable(spec)) return reply.code(400).send({ error: "INVALID_REQUEST", reason: "not_editable" });
    // A retired trip or a deleted account can still be cleared: its chains count toward the limit until someone removes them.
    const found = await lookup(kind, id, true);
    if (!found) return reply.code(404).send({ error: NOT_FOUND[kind] });
    // The store answers nothing about whether a row was there, so it is read first. A removal that races another is audited by the
    // first look; the history, which the store writes in the same transaction as the row, is the exact record.
    const existed = (await db.query("SELECT 1 FROM control_plane.model_bindings WHERE scope = $1 AND scope_id = $2 AND task = $3", [STORED[kind], found.id, task])).rowCount ?? 0;
    // Nothing to remove changes nothing, so it spends none of the minute's six.
    if (existed === 0) return reply.code(204).send();
    if (!options.admit()) return reply.code(429).send({ error: "TOO_SOON" });
    await setScopedBinding(db, { scope: STORED[kind], scopeId: found.id, task: task as SwitchableTask, binding: null, changedBy: sha256(`owner:${who.owner.id}`) });
    if (existed > 0) await audit("owner.model_binding.cleared", who.owner.id, `${kind}:${found.id}`, { ...via(who), task });
    return reply.code(204).send();
  });
}
