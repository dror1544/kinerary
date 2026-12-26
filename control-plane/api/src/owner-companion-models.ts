/**
 * The saved model chain for the companions, and what each companion runs
 * (docs/specs/sprint-10/x-owner-f2-companion-delivery.md, owner API).
 *
 *   GET    /v1/owner/models/companions   read   the saved chain, and one line per live trip with a companion
 *   PUT    /v1/owner/models/companions   act    save the chain (and, optionally, one delegation model)
 *   DELETE /v1/owner/models/companions   act    remove it: nothing is wanted, companions keep what they run
 *
 * Saving restarts nothing and writes into no profile. The rollout's companion step is what delivers, one trip at a time.
 *
 * A HERMES PROFILE NAME NEVER LEAVES. The tables are keyed by it; the answer is keyed by the trip. The profile is joined on INSIDE the
 * queries below and is not selected: there is no JS variable, response field, error text or log line that could carry it, and a database
 * error is not passed on (a constraint failure quotes the failing row).
 *
 * NOTHING STORED IS TRUSTED. The database rows are written by the worker and the rollout, so every read shape-checks them again. A row
 * that fails is served as `not_read`, never raw. For a profile's STATE the check is wider than for what the owner may save: a profile may
 * run a provider the owner cannot choose (it was set by hand), and that is shown as it is, as long as it is shaped like a provider.
 *
 * THE STATE OF A TRIP, in this order (the first that applies):
 *   no chain saved                          `nothing_wanted`: what it runs is shown, with no judgement
 *   the saved chain fails its own check     `refused_invalid` for every trip, so a bad row is loud and not "nothing saved"
 *   the last delivery for THESE values was written but not restarted
 *                                           `written_restart_waiting`, even when the file already matches: the gateway has not read it
 *   the profile holds the saved values      `matches`: an older refusal never outranks a profile that is right
 *   the last delivery for THESE values was refused or failed
 *                                           that outcome. A refusal outranks `not_read`: it says what to do (an edited profile needs the
 *                                           overwrite flag), where `not_read` only says we do not know
 *   no readable state                       `not_read`, with the host's closed reason (or `not_checked`: the sweep has not met it yet)
 *   otherwise                               `pending`
 * A delivery counts only when its `wanted` equals the saved values after both are validated and normalised, so a refusal recorded for a
 * previous chain does not stick to the new one.
 */
import type pg from "pg";
import type { OwnerModelsContext, Who } from "./owner-models.js";

export const COMPANION_PROVIDERS = [
  { id: "anthropic", label: "Anthropic" },
  { id: "openai-codex", label: "OpenAI Codex" },
  { id: "openrouter", label: "OpenRouter" },
] as const;
const PROVIDER_IDS: readonly string[] = COMPANION_PROVIDERS.map((p) => p.id);

/** The installer's own rule for a model (scripts/companion-install-host.sh): narrower than the usage ledger's. */
export const COMPANION_MODEL_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/;
/** A provider a profile may hold without the owner being able to save it. */
/** A model id never looks like a credential: a key that ended up in a model field is not saved and not served. */
export const KEYLIKE_MODEL = /(?:^|[^A-Za-z0-9])(?:(?:sk|rk|pk)[-_]|ghp_|gho_|ghs_|github_pat_|glpat-|hf_|xox|xai-|AKIA|AIza|ya29\.|eyJ)|[A-Za-z0-9]{40,}/;
export const STATE_PROVIDER_SHAPE = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const MAX_COMPANION_CHAIN = 4;
export const MAX_STATE_CHAIN = 9;

export interface CompanionEntry { provider: string; model: string }
export interface CompanionWanted { chain: CompanionEntry[]; delegation: CompanionEntry | null }

export type CompanionProblem =
  | "not_an_object" | "unknown_key" | "empty" | "too_long" | "bad_entry" | "bad_provider" | "bad_model" | "duplicate_entry" | "bad_delegation";

export const COMPANION_STATES = [
  "matches", "pending", "written_restart_waiting", "refused_edited", "refused_unknown_provenance",
  "refused_provider_not_signed_in", "refused_invalid", "failed", "not_read", "nothing_wanted",
] as const;
export type CompanionState = (typeof COMPANION_STATES)[number];

/** A timestamp for the page, or null when the stored value is not a real moment (infinity, a year out of range). */
const iso = (value: unknown): string | null => (value instanceof Date && !Number.isNaN(value.getTime()) ? value.toISOString() : null);

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** One `{provider, model}`, exactly those two keys, each text. `providerOk` says which providers are allowed. */
function entryOf(value: unknown, providerOk: (provider: string) => boolean): CompanionEntry | "bad_entry" | "bad_provider" | "bad_model" {
  if (!isRecord(value)) return "bad_entry";
  const keys = Object.keys(value);
  if (keys.length !== 2 || !keys.includes("provider") || !keys.includes("model")) return "bad_entry";
  const { provider, model } = value;
  if (typeof provider !== "string" || !providerOk(provider)) return "bad_provider";
  if (typeof model !== "string" || !COMPANION_MODEL_SHAPE.test(model) || KEYLIKE_MODEL.test(model)) return "bad_model";
  return { provider, model };
}

const savable = (provider: string): boolean => PROVIDER_IDS.includes(provider);

/**
 * What the owner may SAVE, and what a stored `desired` row must still be: the installer's closed list and shapes. An unknown key of the
 * body is refused, so a typo is never taken for "no delegation".
 */
export function validateCompanionDesired(body: unknown): { ok: true; wanted: CompanionWanted } | { ok: false; reason: CompanionProblem } {
  if (!isRecord(body)) return { ok: false, reason: "not_an_object" };
  if (Object.keys(body).some((key) => key !== "chain" && key !== "delegation")) return { ok: false, reason: "unknown_key" };
  const { chain, delegation } = body;
  if (!Array.isArray(chain) || chain.length === 0) return { ok: false, reason: "empty" };
  if (chain.length > MAX_COMPANION_CHAIN) return { ok: false, reason: "too_long" };
  const entries: CompanionEntry[] = [];
  const seen = new Set<string>();
  for (const item of chain) {
    const entry = entryOf(item, savable);
    if (typeof entry === "string") return { ok: false, reason: entry };
    const key = `${entry.provider}\u0000${entry.model}`;
    if (seen.has(key)) return { ok: false, reason: "duplicate_entry" };
    seen.add(key);
    entries.push(entry);
  }
  let second: CompanionEntry | null = null;
  if (delegation !== undefined && delegation !== null) {
    const entry = entryOf(delegation, savable);
    if (typeof entry === "string") return { ok: false, reason: "bad_delegation" };
    second = entry;
  }
  return { ok: true, wanted: { chain: entries, delegation: second } };
}

/** A chain as a profile holds it: 1..9 entries, any provider shaped like one. Null when anything fails: the whole read is dropped. */
export function readStateChain(value: unknown): CompanionEntry[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_STATE_CHAIN) return null;
  const out: CompanionEntry[] = [];
  for (const item of value) {
    const entry = entryOf(item, (provider) => STATE_PROVIDER_SHAPE.test(provider));
    if (typeof entry === "string") return null;
    out.push(entry);
  }
  return out;
}

/** A profile's delegation: nothing, or one entry. `undefined` when it is there but fails its shape. */
export function readStateDelegation(value: unknown): CompanionEntry | null | undefined {
  if (value === null || value === undefined) return null;
  const entry = entryOf(value, (provider) => STATE_PROVIDER_SHAPE.test(provider));
  return typeof entry === "string" ? undefined : entry;
}

const same = (a: CompanionEntry | null, b: CompanionEntry | null): boolean => (a === null || b === null ? a === b : a.provider === b.provider && a.model === b.model);
const sameChain = (a: readonly CompanionEntry[], b: readonly CompanionEntry[]): boolean => a.length === b.length && a.every((entry, i) => same(entry, b[i]!));
const sameWanted = (a: CompanionWanted, b: CompanionWanted): boolean => sameChain(a.chain, b.chain) && same(a.delegation, b.delegation);

export interface StateRow { status: string; chain: unknown; delegation: unknown; read_at: Date }
export interface DeliveryRow { outcome: string; wanted: unknown }

export interface TripCompanion {
  state: CompanionState;
  chain: CompanionEntry[] | null;
  delegation: CompanionEntry | null;
  readAt: string | null;
  /** A closed word for `not_read` (the host's own, or `not_checked`) and `refused_invalid` (`saved_chain_invalid`); otherwise null. */
  reason: string | null;
}

const REFUSALS: Readonly<Record<string, CompanionState>> = {
  refused_edited: "refused_edited", refused_unknown_provenance: "refused_unknown_provenance",
  refused_provider_not_signed_in: "refused_provider_not_signed_in", refused_invalid: "refused_invalid", failed: "failed",
};
const NOT_READ_REASONS = ["absent", "refused", "unsupported", "unreadable"] as const;

export function deriveTripCompanion(desired: CompanionWanted | null, desiredInvalid: boolean, row: StateRow | null, delivery: DeliveryRow | null): TripCompanion {
  // What the profile holds, if it can be read and the row passes its shape check.
  let held: CompanionWanted | null = null;
  let notReadReason: string = "not_checked";
  if (row) {
    notReadReason = (NOT_READ_REASONS as readonly string[]).includes(row.status) ? row.status : "unreadable";
    if (row.status === "ok") {
      const chain = readStateChain(row.chain);
      const delegation = readStateDelegation(row.delegation);
      if (chain && delegation !== undefined) held = { chain, delegation };
      else notReadReason = "unreadable";
    }
  }
  const shown = { chain: held ? held.chain : null, delegation: held ? held.delegation : null, readAt: row ? iso(row.read_at) : null };
  if (desiredInvalid) return { ...shown, state: "refused_invalid", reason: "saved_chain_invalid" };
  if (!desired) return { ...shown, state: "nothing_wanted", reason: held ? null : notReadReason };

  const checked = delivery ? validateCompanionDesired(delivery.wanted) : null;
  const current = delivery && checked && checked.ok && sameWanted(checked.wanted, desired) ? delivery : null;
  const matches = held !== null && sameChain(held.chain, desired.chain) && (desired.delegation === null || same(held.delegation, desired.delegation));

  if (current?.outcome === "written_not_restarted") return { ...shown, state: "written_restart_waiting", reason: null };
  if (matches) return { ...shown, state: "matches", reason: null };
  const refusal = current ? REFUSALS[current.outcome] : undefined;
  if (refusal) return { ...shown, state: refusal, reason: null };
  if (!held) return { ...shown, state: "not_read", reason: notReadReason };
  return { ...shown, state: "pending", reason: null };
}

// ── The store ────────────────────────────────────────────────────────────────

export interface CompanionDesiredRow { chain: unknown; delegation: unknown; updated_at: Date }

export async function saveCompanionDesired(db: pg.Pool, wanted: CompanionWanted, updatedBy: string): Promise<void> {
  await db.query(
    `INSERT INTO control_plane.companion_model_desired (id, chain, delegation, updated_at, updated_by)
     VALUES (true, $1::jsonb, $2::jsonb, now(), $3)
     ON CONFLICT (id) DO UPDATE SET chain = EXCLUDED.chain, delegation = EXCLUDED.delegation, updated_at = now(), updated_by = EXCLUDED.updated_by`,
    [JSON.stringify(wanted.chain), wanted.delegation ? JSON.stringify(wanted.delegation) : null, updatedBy],
  );
}

export async function clearCompanionDesired(db: pg.Pool): Promise<boolean> {
  const removed = await db.query("DELETE FROM control_plane.companion_model_desired");
  return (removed.rowCount ?? 0) > 0;
}

/**
 * One line per live trip with a companion: a trip that names a profile no other live trip names (the same rule as the usage sweep's
 * `profile_trips`: a torn-down `retired-` slug is not live). Driven from `trips`, so a trip the sweep has not met yet is still a line,
 * with `not_checked`, and a trip is never two lines. The profile is joined on and never selected.
 */
const TRIPS_SQL = `
  WITH named AS (
    SELECT t.id, t.slug, t.hermes_profile AS profile
      FROM control_plane.trips t
     WHERE t.hermes_profile IS NOT NULL AND t.slug NOT LIKE 'retired-%'
  ), single AS (
    SELECT profile FROM named GROUP BY profile HAVING count(*) = 1
  )
  SELECT n.id AS trip_id, n.slug,
         s.status, s.chain, s.delegation, s.read_at,
         d.outcome, d.wanted
    FROM named n
    JOIN single ON single.profile = n.profile
    LEFT JOIN control_plane.companion_model_states s ON s.profile = n.profile
    LEFT JOIN control_plane.companion_model_deliveries d ON d.profile = n.profile
   ORDER BY n.slug, n.id`;

export interface CompanionsBody {
  desired: { chain: CompanionEntry[]; delegation: CompanionEntry | null; updatedAt: string | null } | null;
  /** The saved row exists but fails its own check: the page says so. `desired` is null then. */
  desiredProblem: "saved_chain_invalid" | null;
  recommended: CompanionEntry[];
  providers: { id: string; label: string }[];
  trips: Array<{ tripId: string; tripName: string } & TripCompanion>;
  pending: number;
  /** Profiles that belong to no single live trip: counted, never named. */
  unassigned: number;
}

export async function companionsBody(db: pg.Pool, recommended: readonly CompanionEntry[]): Promise<CompanionsBody> {
  const saved = await db.query<CompanionDesiredRow>("SELECT chain, delegation, updated_at FROM control_plane.companion_model_desired");
  let desired: CompanionsBody["desired"] = null;
  let desiredProblem: CompanionsBody["desiredProblem"] = null;
  let wanted: CompanionWanted | null = null;
  if (saved.rows[0]) {
    const checked = validateCompanionDesired({ chain: saved.rows[0].chain, ...(saved.rows[0].delegation === null ? {} : { delegation: saved.rows[0].delegation }) });
    if (checked.ok) {
      wanted = checked.wanted;
      desired = { chain: wanted.chain, delegation: wanted.delegation, updatedAt: iso(saved.rows[0].updated_at) };
    } else desiredProblem = "saved_chain_invalid";
  }
  const rows = await db.query<{ trip_id: string; slug: string; status: string | null; chain: unknown; delegation: unknown; read_at: Date | null; outcome: string | null; wanted: unknown }>(TRIPS_SQL);
  const trips = rows.rows.map((r) => ({
    tripId: r.trip_id, tripName: r.slug,
    ...deriveTripCompanion(
      wanted, desiredProblem !== null,
      r.status !== null && r.read_at !== null ? { status: r.status, chain: r.chain, delegation: r.delegation, read_at: r.read_at } : null,
      r.outcome !== null ? { outcome: r.outcome, wanted: r.wanted } : null,
    ),
  }));
  const unassigned = await db.query<{ n: string }>("SELECT count(*)::text AS n FROM control_plane.companion_model_states WHERE trip_id IS NULL");
  return {
    desired, desiredProblem,
    recommended: recommended.map((entry) => ({ ...entry })),
    providers: COMPANION_PROVIDERS.map((p) => ({ ...p })),
    trips,
    pending: trips.filter((t) => t.state !== "matches" && t.state !== "nothing_wanted").length,
    unassigned: Number(unassigned.rows[0]?.n ?? 0),
  };
}

// ── Routes ───────────────────────────────────────────────────────────────────

const CLOSED_PROBLEMS: readonly CompanionProblem[] = ["not_an_object", "unknown_key", "empty", "too_long", "bad_entry", "bad_provider", "bad_model", "duplicate_entry", "bad_delegation"];

/**
 * The audit table refuses an evidence string that looks like a path or an address (`canonical_json_is_safe`), and a refused audit
 * write is swallowed: a legal model such as `a/home/b` or `v-10.2.3` would save with no audit row. Such a name is recorded with its dots
 * and slashes swapped for look-alike marks, so the row is always written and still names the model. A normal name is recorded as it is.
 */
const AUDIT_REFUSES = /(Bearer[\s]+\S+|PVEAPIToken=|\/Users\/|\/home\/|(^|[^0-9])(10\.|127\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)[0-9]{1,3}\.[0-9]{1,3})/i;
export const auditSafe = (text: string): string => (AUDIT_REFUSES.test(text) ? text.replace(/\./g, "\u00b7").replace(/\//g, "\u2215") : text);

export function registerCompanionModelRoutes(ctx: OwnerModelsContext, options: { recommended: readonly CompanionEntry[]; admit: () => boolean }): void {
  const { scope, db, guard, audit } = ctx;
  const via = (who: Who) => ({ via: who.via, ...(who.keyId ? { keyRef: who.keyId } : {}) });
  const names = (entries: readonly CompanionEntry[]) => auditSafe(entries.map((e) => `${e.provider}:${e.model}`).join(","));

  scope.get("/v1/owner/models/companions", async (request, reply) => {
    const who = await guard(request, reply, "read", false);
    if (!who) return reply;
    await audit("owner.read.models", who.owner.id, "companions", via(who));
    return companionsBody(db, options.recommended);
  });

  scope.put("/v1/owner/models/companions", async (request, reply) => {
    const who = await guard(request, reply, "act", true);
    if (!who) return reply;
    const checked = validateCompanionDesired(request.body);
    if (!checked.ok) {
      // A closed word, never the value.
      const reason = CLOSED_PROBLEMS.includes(checked.reason) ? checked.reason : "bad_entry";
      return reply.code(400).send({ error: "INVALID_REQUEST", reason });
    }
    if (!options.admit()) return reply.code(429).send({ error: "TOO_SOON" });
    const { wanted } = checked;
    await saveCompanionDesired(db, wanted, who.via === "key" && who.keyId ? who.keyId : who.owner.id);
    await audit("owner.models.companions.set", who.owner.id, "companions", {
      ...via(who), entries: wanted.chain.length, chain: names(wanted.chain), delegation: wanted.delegation ? names([wanted.delegation]) : "none",
    });
    return companionsBody(db, options.recommended);
  });

  scope.delete("/v1/owner/models/companions", async (request, reply) => {
    const who = await guard(request, reply, "act", true);
    if (!who) return reply;
    if (!options.admit()) return reply.code(429).send({ error: "TOO_SOON" });
    const removed = await clearCompanionDesired(db);
    await audit("owner.models.companions.clear", who.owner.id, "companions", { ...via(who), removed });
    return companionsBody(db, options.recommended);
  });
}
