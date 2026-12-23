/**
 * Strategy profiles and usage limits, over the owner API (docs/specs/sprint-10/x-owner-f4-strategy-profiles.md, "Owner API").
 *
 *   GET    /v1/owner/strategy/profiles                   read  every profile, the editor's catalogue, the latest events, `enforcement`
 *   POST   /v1/owner/strategy/profiles                   act   create a profile (a session needs CSRF and Origin, as every owner write does)
 *   PUT    /v1/owner/strategy/profiles/:id               act   replace one, whole
 *   DELETE /v1/owner/strategy/profiles/:id               act   remove one: 204, also when there was none; 409 while accounts use it
 *   GET    /v1/owner/strategy/accounts/:id               read  a person's profile and where it comes from, limits in force with use, own limits, events
 *   PUT    /v1/owner/strategy/accounts/:id/profile       act   `{ profileId: string | null }`: assign one, or return to the default
 *   PUT    /v1/owner/strategy/accounts/:id/limits        act   `{ limits: [...] }`: the person's own limits, replacing the last set
 *   GET    /v1/owner/strategy/trips/:id                  read  the trip limits in force with use, the account they come from, events
 *   GET    /v1/owner/strategy/events                     read  the latest limits reached (optional `account`, `trip`, `limit`)
 *
 * WHO MAY DO WHAT is the model-binding routes' matrix, through the same `guard`: a read needs a read key, an act key or an owner
 * session; a mutation needs an act key or an owner session with Origin and CSRF. A read key, an organizer session, the agent key, the
 * admin key and an anonymous caller are refused on a mutation and nothing is stored.
 *
 * EVERY REFUSAL HAPPENS BEFORE THE MINUTE'S BUDGET IS SPENT, AND SO DOES THE LOOK THAT FINDS A NO-OP. The store reports a duplicate name,
 * a full table, an unknown profile or a profile in use only when it is called, which is after `admit()`. So each is asked first, here,
 * with a read, and the store's own errors stay mapped for the race between that read and the write. A no-op (assigning what is already
 * assigned, deleting what is not there, saving the limits the account already has) spends none of the six and writes no audit row.
 *
 * NOTHING THE CALLER SENT IS STORED AS IT CAME. The profile and every limit are rebuilt from parsed fields, and every chain from the
 * binding `validateChain` returned, so an extra field in a body (a pasted key) never reaches the append-only history. An unknown key
 * in a body is a 400.
 *
 * A SWITCH CHAIN IS A CHAIN FOR EVERY TASK ITS SERVICE SERVES. `relay.extract` serves two, `all` serves all five, so the one chain must
 * pass each task's own rules (the judge's two entries, the runners that can read a file).
 *
 * WHAT IS NOT SERVED. A person is named by the name they chose (`given_name`), a trip by its slug. No chat id, address, credential or
 * message text is read by any query here; an audit row carries ids, a profile name, counts and chain text.
 */
import type { FastifyRequest } from "fastify";
import type pg from "pg";
import { SWITCHABLE_TASKS, type ChainEntry, type SwitchableTask, type TaskBinding } from "./model-task-settings.js";
import { sha256 } from "./owner-auth.js";
import { auditSafe, KEYLIKE_MODEL } from "./owner-companion-models.js";
import type { MODEL_FUNCTIONS, OwnerModelsContext, Who, validateChain as validateChainFn } from "./owner-models.js";
import {
  accountStrategy, checkLimits, deleteProfile, DuplicateProfileNameError, InvalidLimitsError, LIMIT_PERIODS, LIMIT_SERVICES, LIMIT_SUBJECTS, LIMIT_UNITS,
  listLimitEvents, listProfiles, loadStrategy, MAX_LIMITS, MAX_PROFILES, MAX_UNPRICED_USD_PER_MILLION, periodStart, PROFILE_ID, PROFILE_NAME,
  ProfileNotFoundError, readEnforcement, resolveFor, saveProfile, setAccountLimits, setAccountProfile, TooManyProfilesError, usageTotals, usedOf, limitKeyOf,
  type LimitEvent, type LimitService, type ProfileDocument, type ResolvedStrategy, type Strategy, type StrategyLimit, type StrategyProfile, type UsageTotals,
} from "./strategy-profiles.js";
import { NOT_RETIRED_SQL, RETIRED_SLUG_PREFIX } from "./trip-retirement.js";

type Spec = (typeof MODEL_FUNCTIONS)[number];

/** What this file needs of owner-models.ts, handed over at registration so the two never import each other's values at load time. */
export interface StrategyRouteOptions {
  /** The one save budget for every strategy mutation (6 a minute), under its own name. */
  admit: () => boolean;
  functions: readonly Spec[];
  runners: ReadonlyArray<{ id: string; label: string; suggestions: readonly string[] }>;
  recommended: readonly ChainEntry[];
  validateChain: typeof validateChainFn;
  shownModel: (entry: ChainEntry) => boolean;
}

/** The tasks a ledger service serves: a switch chain on a limit has to be valid for each of them. The companion's chain is never switched. */
const SERVICE_TASKS: Readonly<Record<LimitService, readonly SwitchableTask[]>> = {
  // The judge is never switched (F4-8): a switch chain on `all` does not have to suit it.
  all: SWITCHABLE_TASKS.filter((task) => task !== "group_judge"),
  "relay.interpret": ["interpret"],
  "relay.extract": ["extract_intake", "extract_itinerary"],
  "relay.vision": ["read_image"],
  "relay.judge": [],
  companion: [],
};

const ACCOUNT_ID = /^user_[A-Za-z0-9]{8,64}$/;
const TRIP_ID = /^trip_[A-Za-z0-9]{8,64}$/;
const EVENTS_ON_PAGE = 20;
const EVENTS_ON_ACCOUNT = 20;
const TRIPS_ON_ACCOUNT = 50;

const PROFILE_KEYS: ReadonlySet<string> = new Set(["name", "isDefault", "unpricedUsdPerMillion", "chains", "limits"]);
const LIMIT_KEYS: ReadonlySet<string> = new Set(["service", "subject", "unit", "period", "amount", "atLimit", "switchChain", "stopAmount"]);

const iso = (value: unknown): string | null => (value instanceof Date && !Number.isNaN(value.getTime()) ? value.toISOString() : null);
const isPlain = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

type Parsed<T> = ({ ok: true } & T) | { ok: false; reason: string; where?: string };
const refuse = (reason: string, where?: string): { ok: false; reason: string; where?: string } => ({ ok: false, reason, ...(where ? { where } : {}) });

export function registerStrategyRoutes(ctx: OwnerModelsContext, options: StrategyRouteOptions): void {
  const { scope, db, guard, audit } = ctx;
  const { functions, shownModel } = options;
  const via = (who: Who) => ({ via: who.via, ...(who.keyId ? { keyRef: who.keyId } : {}) });
  const nowDate = () => new Date(ctx.now());
  const changedBy = (who: Who) => sha256(`owner:${who.owner.id}`);
  const editable = functions.filter((spec): spec is Spec & { allowedRunners: readonly string[] } =>
    spec.allowedRunners !== undefined && (SWITCHABLE_TASKS as readonly string[]).includes(spec.task));
  const invalid = (reply: { code: (n: number) => { send: (body: unknown) => unknown } }, bad: { reason: string; where?: string }) =>
    reply.code(400).send({ error: "INVALID_REQUEST", reason: bad.reason, ...(bad.where ? { where: bad.where } : {}) });

  // ── What the caller sent ───────────────────────────────────────────────────────

  const entriesOf = (binding: TaskBinding): ChainEntry[] => [{ runner: binding.runner, model: binding.model }, ...(binding.fallbacks ?? [])];
  /** A stored chain as it may be shown: an entry that is not shaped like one is a placeholder, never as it was stored. */
  const shownEntries = (entries: readonly ChainEntry[]): ChainEntry[] =>
    entries.map((entry) => (shownModel(entry) ? { runner: entry.runner, model: entry.model } : { runner: entry.runner, model: "unreadable" }));

  function parseLimits(raw: unknown, kind: "profile" | "user"): Parsed<{ limits: StrategyLimit[] }> {
    if (!Array.isArray(raw)) return refuse("bad_limits");
    if (raw.length > MAX_LIMITS) return refuse("too_many_limits");
    const limits: StrategyLimit[] = [];
    for (const [index, item] of raw.entries()) {
      const where = `limit:${index + 1}`;
      if (!isPlain(item)) return refuse("bad_limit", where);
      if (Object.keys(item).some((key) => !LIMIT_KEYS.has(key))) return refuse("unknown_key", where);
      const { service, subject, unit, period, amount, atLimit, switchChain, stopAmount } = item;
      if (typeof service !== "string" || !(LIMIT_SERVICES as readonly string[]).includes(service)) return refuse("bad_service", where);
      if (typeof subject !== "string" || !(LIMIT_SUBJECTS as readonly string[]).includes(subject)) return refuse("bad_subject", where);
      if (typeof unit !== "string" || !(LIMIT_UNITS as readonly string[]).includes(unit)) return refuse("bad_unit", where);
      if (typeof period !== "string" || !(LIMIT_PERIODS as readonly string[]).includes(period)) return refuse("bad_period", where);
      // A number, or (an account switching its profile's limit off) null. A numeric string is not a number.
      if (amount !== null && !isNumber(amount)) return refuse("bad_amount", where);
      if (atLimit !== "stop" && atLimit !== "switch") return refuse("bad_at_limit", where);
      const limit: StrategyLimit = {
        service: service as StrategyLimit["service"], subject: subject as StrategyLimit["subject"], unit: unit as StrategyLimit["unit"],
        period: period as StrategyLimit["period"], amount, atLimit,
      };
      if (stopAmount !== undefined) {
        if (!isNumber(stopAmount)) return refuse("bad_stop_amount", where);
        limit.stopAmount = stopAmount;
      }
      if (switchChain !== undefined) {
        // A chain on a limit that does not switch (or one an account has switched off) is a shape the store refuses with its own word.
        if (atLimit !== "switch") return refuse(amount === null ? "bad_off_limit" : "bad_stop_limit", where);
        const tasks = SERVICE_TASKS[service as LimitService];
        // The companion's chain cannot be switched: checkLimits says so. Nothing to validate a chain against.
        if (tasks.length > 0) {
          let binding: TaskBinding | null = null;
          for (const task of tasks) {
            const checked = options.validateChain(task, switchChain);
            if (!checked.ok) return refuse(checked.reason, where);
            // The same entries for every task: what differs between tasks is only what each accepts.
            binding ??= checked.binding;
          }
          if (binding) limit.switchChain = binding;
        }
      }
      limits.push(limit);
    }
    const reason = checkLimits(limits, kind);
    if (reason) return refuse(reason);
    return { ok: true, limits };
  }

  function parseProfile(raw: unknown): Parsed<{ doc: ProfileDocument }> {
    if (!isPlain(raw)) return refuse("bad_body");
    if (Object.keys(raw).some((key) => !PROFILE_KEYS.has(key))) return refuse("unknown_key");
    for (const key of PROFILE_KEYS) if (!(key in raw)) return refuse("missing_key", key);
    const { name, isDefault, unpricedUsdPerMillion, chains, limits } = raw;
    // A name is shown to a read key and kept in the append-only history: one that looks like a credential is not saved.
    if (typeof name !== "string" || !PROFILE_NAME.test(name) || KEYLIKE_MODEL.test(name) || /^bearer\s/i.test(name)) return refuse("bad_name");
    if (typeof isDefault !== "boolean") return refuse("bad_default");
    if (unpricedUsdPerMillion !== null && !(isNumber(unpricedUsdPerMillion) && unpricedUsdPerMillion > 0 && unpricedUsdPerMillion <= MAX_UNPRICED_USD_PER_MILLION)) return refuse("bad_ceiling");
    if (!isPlain(chains)) return refuse("bad_chains");
    const built: Partial<Record<SwitchableTask, TaskBinding>> = {};
    for (const [task, chain] of Object.entries(chains)) {
      if (!(SWITCHABLE_TASKS as readonly string[]).includes(task)) return refuse("bad_task");
      const checked = options.validateChain(task, chain);
      if (!checked.ok) return refuse(checked.reason, `chain:${task}`);
      built[checked.task] = checked.binding;
    }
    const parsed = parseLimits(limits, "profile");
    if (!parsed.ok) return parsed;
    return { ok: true, doc: { name, isDefault, unpricedUsdPerMillion: unpricedUsdPerMillion as number | null, chains: built, limits: parsed.limits } };
  }

  // ── What is shown ──────────────────────────────────────────────────────────────

  const wireLimit = (limit: StrategyLimit) => ({
    service: limit.service, subject: limit.subject, unit: limit.unit, period: limit.period, amount: limit.amount, atLimit: limit.atLimit,
    ...(limit.switchChain ? { switchChain: shownEntries(entriesOf(limit.switchChain)) } : {}),
    ...(limit.stopAmount !== undefined ? { stopAmount: limit.stopAmount } : {}),
  });

  const wireProfile = (profile: StrategyProfile) => ({
    id: profile.id, name: profile.name, isDefault: profile.isDefault, unpricedUsdPerMillion: profile.unpricedUsdPerMillion,
    chains: Object.fromEntries(SWITCHABLE_TASKS.flatMap((task) => { const binding = profile.chains[task]; return binding ? [[task, shownEntries(entriesOf(binding))]] : []; })),
    limits: profile.limits.map(wireLimit), assignedAccounts: profile.assignedAccounts ?? 0, changedAt: iso(profile.changedAt),
  });

  /** The editor's catalogue: the closed lists, the caps, the functionalities a chain can be set for, and the runners. */
  const catalogue = () => ({
    caps: { maxProfiles: MAX_PROFILES, maxLimits: MAX_LIMITS },
    services: [...LIMIT_SERVICES], subjects: [...LIMIT_SUBJECTS], units: [...LIMIT_UNITS], periods: [...LIMIT_PERIODS],
    maxUnpricedUsdPerMillion: MAX_UNPRICED_USD_PER_MILLION,
    functions: editable.map((spec) => ({ task: spec.task, label: spec.label, description: spec.description, service: spec.service, allowedRunners: [...spec.allowedRunners], maxChain: spec.maxChain ?? 4 })),
    runners: options.runners.map((runner) => ({ id: runner.id, label: runner.label, suggestions: [...runner.suggestions] })),
    recommended: options.recommended.map((entry) => ({ runner: entry.runner, model: entry.model })),
  });

  /** Names for the events: the name a person chose, a trip's slug, a profile's name. A deleted account or a retired trip is not named. */
  async function wireEvents(events: readonly LimitEvent[]) {
    if (events.length === 0) return [];
    const userIds = [...new Set(events.flatMap((e) => [e.userId, e.subject === "user" ? e.subjectId : null]).filter((v): v is string => typeof v === "string"))];
    const tripIds = [...new Set(events.flatMap((e) => [e.tripId, e.subject === "trip" ? e.subjectId : null]).filter((v): v is string => typeof v === "string"))];
    const profileIds = [...new Set(events.map((e) => e.profileId).filter((v): v is string => typeof v === "string"))];
    const [users, trips, profiles] = await Promise.all([
      db.query<{ id: string; status: string; label: string }>("SELECT id, status, COALESCE(given_name, '(no name)') AS label FROM control_plane.users WHERE id = ANY($1::text[])", [userIds]),
      db.query<{ id: string; slug: string }>("SELECT id, slug FROM control_plane.trips WHERE id = ANY($1::text[])", [tripIds]),
      db.query<{ id: string; name: string }>("SELECT id, name FROM control_plane.strategy_profiles WHERE id = ANY($1::text[])", [profileIds]),
    ]);
    const userName = new Map(users.rows.map((row) => [row.id, row.status === "deleted" ? "(deleted account)" : row.label]));
    const tripName = new Map(trips.rows.map((row) => [row.id, row.slug.startsWith(RETIRED_SLUG_PREFIX) ? "(retired trip)" : row.slug]));
    const profileName = new Map(profiles.rows.map((row) => [row.id, row.name]));
    return events.map((e) => {
      const userId = e.userId ?? (e.subject === "user" ? e.subjectId : null);
      const tripId = e.tripId ?? (e.subject === "trip" ? e.subjectId : null);
      return {
        id: e.id, periodStart: e.periodStart, subject: e.subject, service: e.service, unit: e.unit, period: e.period, action: e.action,
        amount: e.amount, used: e.used, estimated: e.estimated, callsRefused: e.callsRefused,
        userId, userLabel: userId ? userName.get(userId) ?? null : null, tripId, tripLabel: tripId ? tripName.get(tripId) ?? null : null,
        profileId: e.profileId, profileName: e.profileId ? profileName.get(e.profileId) ?? null : null,
        firstAt: iso(e.firstAt), lastAt: iso(e.lastAt), toldAt: iso(e.toldAt),
      };
    });
  }

  /** The limits in force for one subject, each with this period's use. A ledger that cannot be read leaves `used` null and says so once. */
  async function inForce(resolved: ResolvedStrategy, subject: "user" | "trip", subjectId: string, now: Date) {
    let totals: UsageTotals | null = null;
    let usageReadable = true;
    if (resolved.limits.length > 0) {
      try { totals = await usageTotals(db, subject, subjectId, now); } catch { usageReadable = false; }
    }
    const rows = resolved.limits.map((applied) => {
      const use = totals ? usedOf(totals, applied.limit, applied.unpricedUsdPerMillion) : null;
      return {
        ...wireLimit(applied.limit), source: applied.source, profileId: applied.profileId, ceilingUsdPerMillion: applied.unpricedUsdPerMillion,
        used: use ? use.used : null, estimated: use ? use.estimated : false, leftOutCalls: use ? use.leftOutCalls : 0,
      };
    });
    const order = (key: string) => LIMIT_SERVICES.indexOf(key as LimitService);
    rows.sort((a, b) => order(a.service) - order(b.service) || a.unit.localeCompare(b.unit) || a.period.localeCompare(b.period));
    return { rows, usageReadable };
  }

  const periods = (now: Date) => ({ day: periodStart("day", now).toISOString(), month: periodStart("month", now).toISOString() });
  const profileBrief = (profile: StrategyProfile | null) => (profile ? { id: profile.id, name: profile.name, isDefault: profile.isDefault } : null);

  // ── Who and what is there ──────────────────────────────────────────────────────

  interface Found { id: string; label: string; state: string | null; retired: boolean }

  async function lookupAccount(id: string): Promise<Found | null> {
    if (!ACCOUNT_ID.test(id)) return null;
    const row = (await db.query<{ id: string; status: string; label: string }>(
      "SELECT u.id, u.status, COALESCE(u.given_name, '(no name)') AS label FROM control_plane.users u WHERE u.id = $1", [id],
    )).rows[0];
    return !row || row.status === "deleted" ? null : { id: row.id, label: row.label, state: null, retired: false };
  }

  /** A retired trip is found too: the page says it is retired. */
  async function lookupTrip(id: string): Promise<Found | null> {
    if (!TRIP_ID.test(id)) return null;
    const row = (await db.query<{ id: string; slug: string; lifecycle_state: string }>(
      "SELECT t.id, t.slug, t.lifecycle_state FROM control_plane.trips t WHERE t.id = $1", [id],
    )).rows[0];
    return row ? { id: row.id, label: row.slug, state: row.lifecycle_state, retired: row.slug.startsWith(RETIRED_SLUG_PREFIX) } : null;
  }

  const profileExists = async (id: string): Promise<boolean> =>
    ((await db.query("SELECT 1 FROM control_plane.strategy_profiles WHERE id = $1", [id])).rowCount ?? 0) > 0;

  // ── The reads ──────────────────────────────────────────────────────────────────

  scope.get("/v1/owner/strategy/profiles", async (request, reply) => {
    const who = await guard(request, reply, "read", false);
    if (!who) return reply;
    const now = nowDate();
    const [profiles, enforcement, events] = await Promise.all([listProfiles(db), readEnforcement(db, now), listLimitEvents(db, { limit: EVENTS_ON_PAGE })]);
    await audit("owner.read.models", who.owner.id, "strategy:profiles", via(who));
    return { enforcement, ...catalogue(), profiles: profiles.map(wireProfile), events: await wireEvents(events) };
  });

  scope.get("/v1/owner/strategy/accounts/:id", async (request, reply) => {
    const who = await guard(request, reply, "read", false);
    if (!who) return reply;
    const id = String((request.params as { id?: unknown }).id ?? "");
    const found = await lookupAccount(id);
    if (!found) return reply.code(404).send({ error: "ACCOUNT_NOT_FOUND" });
    const now = nowDate();
    const [strategy, enforcement, stored, events, profiles] = await Promise.all([
      loadStrategy(db), readEnforcement(db, now), accountStrategy(db, found.id), listLimitEvents(db, { userId: found.id, limit: EVENTS_ON_ACCOUNT }), listProfiles(db),
    ]);
    const resolved = resolveFor(strategy, { userId: found.id });
    const limits = await inForce(resolved, "user", found.id, now);
    const trips = await ownedTrips(strategy, found.id);
    await audit("owner.read.models", who.owner.id, `strategy:account:${found.id}`, via(who));
    return {
      id: found.id, label: found.label, now: now.toISOString(), periodStart: periods(now), enforcement, ...catalogue(),
      profile: profileBrief(resolved.profile), profileSource: resolved.profileSource, assignedProfileId: stored.profileId,
      profileChoices: profiles.map((profile) => profileBrief(profile)),
      chains: editable.map((spec) => {
        const binding = resolved.chains[spec.task as SwitchableTask];
        return { task: spec.task, label: spec.label, chain: binding ? shownEntries(entriesOf(binding)) : null };
      }),
      limits: limits.rows, usageReadable: limits.usageReadable,
      own: stored.limits.map(wireLimit),
      trips: await Promise.all(trips.map(async (trip) => ({
        id: trip.id, label: trip.label, state: trip.state,
        limits: resolveFor(strategy, { tripId: trip.id }).limits.map((applied) => ({ ...wireLimit(applied.limit), source: applied.source })),
      }))),
      events: await wireEvents(events),
    };
  });

  /** The live trips this account is the owner account of (the account their trip limits come from), by slug. */
  async function ownedTrips(strategy: Strategy, accountId: string): Promise<Array<{ id: string; label: string; state: string }>> {
    const ids = [...strategy.tripOwner].filter(([, owner]) => owner === accountId).map(([tripId]) => tripId);
    if (ids.length === 0) return [];
    const rows = await db.query<{ id: string; slug: string; lifecycle_state: string }>(
      `SELECT t.id, t.slug, t.lifecycle_state FROM control_plane.trips t WHERE t.id = ANY($1::text[]) AND ${NOT_RETIRED_SQL} ORDER BY t.slug, t.id LIMIT ${TRIPS_ON_ACCOUNT}`, [ids],
    );
    return rows.rows.map((row) => ({ id: row.id, label: row.slug, state: row.lifecycle_state }));
  }

  scope.get("/v1/owner/strategy/trips/:id", async (request, reply) => {
    const who = await guard(request, reply, "read", false);
    if (!who) return reply;
    const id = String((request.params as { id?: unknown }).id ?? "");
    const found = await lookupTrip(id);
    if (!found) return reply.code(404).send({ error: "TRIP_NOT_FOUND" });
    const now = nowDate();
    const [strategy, enforcement, events] = await Promise.all([loadStrategy(db), readEnforcement(db, now), listLimitEvents(db, { tripId: found.id, limit: EVENTS_ON_ACCOUNT })]);
    // `loadStrategy` leaves a retired trip out, so it has no owner and no limit in force.
    const ownerId = found.retired ? undefined : strategy.tripOwner.get(found.id);
    const resolved = resolveFor(strategy, { tripId: found.id });
    const limits = await inForce(resolved, "trip", found.id, now);
    let owner: { id: string; label: string } | null = null;
    if (ownerId) {
      const row = (await db.query<{ id: string; label: string }>("SELECT id, COALESCE(given_name, '(no name)') AS label FROM control_plane.users WHERE id = $1", [ownerId])).rows[0];
      if (row) owner = { id: row.id, label: row.label };
    }
    await audit("owner.read.models", who.owner.id, `strategy:trip:${found.id}`, via(who));
    return {
      id: found.id, label: found.label, state: found.state, retired: found.retired, now: now.toISOString(), periodStart: periods(now), enforcement,
      services: [...LIMIT_SERVICES], owner, profile: profileBrief(resolved.profile), profileSource: resolved.profileSource,
      limits: limits.rows, usageReadable: limits.usageReadable, events: await wireEvents(events),
    };
  });

  scope.get("/v1/owner/strategy/events", async (request, reply) => {
    const who = await guard(request, reply, "read", false);
    if (!who) return reply;
    const query = (request.query ?? {}) as Record<string, unknown>;
    const account = query.account; const trip = query.trip; const limit = query.limit;
    if (account !== undefined && !(typeof account === "string" && ACCOUNT_ID.test(account))) return reply.code(400).send({ error: "INVALID_REQUEST", reason: "bad_account" });
    if (trip !== undefined && !(typeof trip === "string" && TRIP_ID.test(trip))) return reply.code(400).send({ error: "INVALID_REQUEST", reason: "bad_trip" });
    if (limit !== undefined && !(typeof limit === "string" && /^[0-9]{1,3}$/.test(limit) && Number(limit) >= 1 && Number(limit) <= 200)) {
      return reply.code(400).send({ error: "INVALID_REQUEST", reason: "bad_limit" });
    }
    const [enforcement, events] = await Promise.all([
      readEnforcement(db, nowDate()),
      listLimitEvents(db, { ...(account ? { userId: account as string } : {}), ...(trip ? { tripId: trip as string } : {}), limit: limit ? Number(limit) : 100 }),
    ]);
    await audit("owner.read.usage", who.owner.id, "strategy:events", via(who));
    return { enforcement, events: await wireEvents(events) };
  });

  // ── The writes ─────────────────────────────────────────────────────────────────

  const bodyOf = (request: FastifyRequest): unknown => request.body;
  /** A profile name may hold a space, so "Bearer x" is a legal name that the audit table's own check would refuse (and the audit write fails silently): its spaces are shown as underscores. */
  const nameEvidence = (name: string) => auditSafe(/Bearer\s/i.test(name) ? name.replace(/\s+/g, "_") : name);
  const profileEvidence = (doc: ProfileDocument) => ({
    name: nameEvidence(doc.name), isDefault: doc.isDefault, limits: doc.limits.length, chains: Object.keys(doc.chains).length,
    chain: auditSafe(SWITCHABLE_TASKS.flatMap((task) => { const b = doc.chains[task]; return b ? [`${task}=${entriesOf(b).map((e) => `${e.runner}:${e.model}`).join(">")}`] : []; }).join(";")),
  });

  /** A name another profile has (the index is on lower(name)), asked before the budget so a duplicate costs nothing. */
  const nameTaken = async (name: string, exceptId: string | null): Promise<boolean> =>
    ((await db.query("SELECT 1 FROM control_plane.strategy_profiles WHERE lower(name) = lower($1) AND ($2::text IS NULL OR id <> $2)", [name, exceptId])).rowCount ?? 0) > 0;

  /** The store's own errors, for the race between the look above and the write. */
  const storeRefusal = (error: unknown): { status: number; body: Record<string, unknown> } | null => {
    if (error instanceof InvalidLimitsError) return { status: 400, body: { error: "INVALID_REQUEST", reason: error.reason } };
    if (error instanceof DuplicateProfileNameError) return { status: 409, body: { error: "name_taken" } };
    if (error instanceof TooManyProfilesError) return { status: 409, body: { error: "too_many_profiles" } };
    if (error instanceof ProfileNotFoundError) return { status: 404, body: { error: "PROFILE_NOT_FOUND" } };
    return null;
  };

  scope.post("/v1/owner/strategy/profiles", async (request, reply) => {
    const who = await guard(request, reply, "act", true);
    if (!who) return reply;
    const parsed = parseProfile(bodyOf(request));
    if (!parsed.ok) return invalid(reply, parsed);
    const count = (await db.query<{ count: number }>("SELECT count(*)::int AS count FROM control_plane.strategy_profiles")).rows[0]?.count ?? 0;
    if (count >= MAX_PROFILES) return reply.code(409).send({ error: "too_many_profiles" });
    if (await nameTaken(parsed.doc.name, null)) return reply.code(409).send({ error: "name_taken" });
    if (!options.admit()) return reply.code(429).send({ error: "TOO_SOON" });
    let profileId: string;
    try {
      profileId = await saveProfile(db, null, parsed.doc, changedBy(who));
    } catch (error) {
      const refused = storeRefusal(error);
      if (refused) return reply.code(refused.status).send(refused.body);
      throw error;
    }
    await audit("owner.strategy_profile.saved", who.owner.id, `profile:${profileId}`, { ...via(who), created: true, ...profileEvidence(parsed.doc) });
    const saved = (await listProfiles(db)).find((profile) => profile.id === profileId);
    return reply.code(201).send({ profile: saved ? wireProfile(saved) : null });
  });

  scope.put("/v1/owner/strategy/profiles/:id", async (request, reply) => {
    const who = await guard(request, reply, "act", true);
    if (!who) return reply;
    const id = String((request.params as { id?: unknown }).id ?? "");
    if (!PROFILE_ID.test(id) || !(await profileExists(id))) return reply.code(404).send({ error: "PROFILE_NOT_FOUND" });
    const parsed = parseProfile(bodyOf(request));
    if (!parsed.ok) return invalid(reply, parsed);
    if (await nameTaken(parsed.doc.name, id)) return reply.code(409).send({ error: "name_taken" });
    if (!options.admit()) return reply.code(429).send({ error: "TOO_SOON" });
    try {
      await saveProfile(db, id, parsed.doc, changedBy(who));
    } catch (error) {
      const refused = storeRefusal(error);
      if (refused) return reply.code(refused.status).send(refused.body);
      throw error;
    }
    await audit("owner.strategy_profile.saved", who.owner.id, `profile:${id}`, { ...via(who), created: false, ...profileEvidence(parsed.doc) });
    const saved = (await listProfiles(db)).find((profile) => profile.id === id);
    return { profile: saved ? wireProfile(saved) : null };
  });

  scope.delete("/v1/owner/strategy/profiles/:id", async (request, reply) => {
    const who = await guard(request, reply, "act", true);
    if (!who) return reply;
    const id = String((request.params as { id?: unknown }).id ?? "");
    if (!PROFILE_ID.test(id)) return reply.code(404).send({ error: "PROFILE_NOT_FOUND" });
    const row = (await db.query<{ name: string; assigned: number }>(
      "SELECT p.name, (SELECT count(*)::int FROM control_plane.account_strategy a JOIN control_plane.users u ON u.id = a.user_id WHERE a.profile_id = p.id AND u.status <> 'deleted') AS assigned FROM control_plane.strategy_profiles p WHERE p.id = $1", [id],
    )).rows[0];
    // Nothing to remove changes nothing: it spends none of the minute's six and leaves no audit row.
    if (!row) return reply.code(204).send();
    if (row.assigned > 0) return reply.code(409).send({ error: "profile_in_use", accounts: row.assigned });
    if (!options.admit()) return reply.code(429).send({ error: "TOO_SOON" });
    const outcome = await deleteProfile(db, id, changedBy(who));
    if (outcome === "in_use") return reply.code(409).send({ error: "profile_in_use" });
    if (outcome === "deleted") await audit("owner.strategy_profile.deleted", who.owner.id, `profile:${id}`, { ...via(who), name: nameEvidence(row.name) });
    return reply.code(204).send();
  });

  scope.put("/v1/owner/strategy/accounts/:id/profile", async (request, reply) => {
    const who = await guard(request, reply, "act", true);
    if (!who) return reply;
    const id = String((request.params as { id?: unknown }).id ?? "");
    const found = await lookupAccount(id);
    if (!found) return reply.code(404).send({ error: "ACCOUNT_NOT_FOUND" });
    const body = bodyOf(request);
    if (!isPlain(body) || Object.keys(body).some((key) => key !== "profileId") || !("profileId" in body)) return invalid(reply, refuse("bad_body"));
    const profileId = body.profileId;
    if (profileId !== null && typeof profileId !== "string") return invalid(reply, refuse("bad_profile"));
    if (typeof profileId === "string" && (!PROFILE_ID.test(profileId) || !(await profileExists(profileId)))) return reply.code(404).send({ error: "PROFILE_NOT_FOUND" });
    const current = await accountStrategy(db, found.id);
    // Assigning what is already assigned, or returning to the default when nothing is assigned, changes nothing.
    if (current.profileId === profileId) return { changed: false };
    if (!options.admit()) return reply.code(429).send({ error: "TOO_SOON" });
    let changed: boolean;
    try {
      changed = await setAccountProfile(db, found.id, profileId, changedBy(who));
    } catch (error) {
      // The profile was deleted between the look and the write: the foreign key says so.
      if ((error as { code?: string }).code === "23503") return reply.code(404).send({ error: "PROFILE_NOT_FOUND" });
      throw error;
    }
    if (changed) await audit("owner.account_strategy.set", who.owner.id, `account:${found.id}`, { ...via(who), profile: profileId ?? "default", previous: current.profileId ?? "default" });
    return { changed };
  });

  scope.put("/v1/owner/strategy/accounts/:id/limits", async (request, reply) => {
    const who = await guard(request, reply, "act", true);
    if (!who) return reply;
    const id = String((request.params as { id?: unknown }).id ?? "");
    const found = await lookupAccount(id);
    if (!found) return reply.code(404).send({ error: "ACCOUNT_NOT_FOUND" });
    const body = bodyOf(request);
    if (!isPlain(body) || Object.keys(body).some((key) => key !== "limits") || !("limits" in body)) return invalid(reply, refuse("bad_body"));
    const parsed = parseLimits(body.limits, "user");
    if (!parsed.ok) return invalid(reply, parsed);
    const current = await accountStrategy(db, found.id);
    const canonical = (limits: readonly StrategyLimit[]) => JSON.stringify([...limits].sort((a, b) => limitKeyOf(a).localeCompare(limitKeyOf(b))).map(wireLimit));
    // The same set again changes nothing.
    if (canonical(current.limits) === canonical(parsed.limits)) return { changed: false, limits: current.limits.map(wireLimit) };
    if (!options.admit()) return reply.code(429).send({ error: "TOO_SOON" });
    try {
      await setAccountLimits(db, found.id, parsed.limits, changedBy(who));
    } catch (error) {
      const refused = storeRefusal(error);
      if (refused) return reply.code(refused.status).send(refused.body);
      throw error;
    }
    const off = parsed.limits.filter((limit) => limit.amount === null).length;
    const switches = parsed.limits.filter((limit) => limit.atLimit === "switch").length;
    await audit("owner.account_limits.set", who.owner.id, `account:${found.id}`, { ...via(who), limits: parsed.limits.length, off, switches, previous: current.limits.length });
    return { changed: true, limits: (await accountStrategy(db, found.id)).limits.map(wireLimit) };
  });
}
