/**
 * `/v1/owner/models/*`: provider credentials and the model chain per functionality
 * (docs/specs/sprint-10/x-owner-model-settings.md). Registered on the owner plugin's own host gate and `guard` (owner-routes.ts),
 * so every refusal there (another host, an organizer session, the admin key, a wrong CSRF token) is this file's too.
 *
 * WHO MAY DO WHAT
 *   read     the two lists                      a session or any owner key
 *   act      set or clear a task's chain        a session or an `act` key
 *   session  save, remove or test a credential  a PERSON at the page only. An owner API key, even act-scoped, is refused: a
 *            script key that leaks must not be able to replace the credentials every model call runs on (spec, D5).
 *
 * A CREDENTIAL COMES IN AND NEVER GOES OUT. No response here carries one, whole or in part, other than the four-character hint
 * the store kept when it was saved. An audit row names the provider and the outcome. The provider check sends the value to
 * the provider in a header and reads back only the status code: never a body, so nothing a provider echoes can reach a
 * response or a log.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import {
  credentialShapeProblem, MODEL_PROVIDERS, readRuntimeReport, writableProvider,
  type ModelCredentialStore, type ModelProviderId, type RuntimeReport, type StoredCredentialMeta, type WritableProviderId,
} from "./model-credentials.js";
import { ATTACHMENT_RUNNERS, FORBIDDEN_MODELS, JUDGE_RUNNERS } from "./model-runner.js";
import {
  MAX_CHAIN, RUNNER_KINDS, SWITCHABLE_TASKS, fallbacksFromJson, setTaskOverride,
  type ChainEntry, type RunnerKind, type SwitchableTask, type TaskBinding,
} from "./model-task-settings.js";
import { KEYLIKE_MODEL, registerCompanionModelRoutes } from "./owner-companion-models.js";
import { registerModelBindingRoutes } from "./owner-model-bindings.js";
import { registerStrategyRoutes } from "./owner-strategy.js";
import { sha256, type OwnerAccount, type OwnerAuditAction } from "./owner-auth.js";

export type Who = { owner: OwnerAccount; via: "session" | "key"; keyId?: string };
export type Guard = (request: FastifyRequest, reply: FastifyReply, need: "read" | "act" | "session", mutation: boolean) => Promise<Who | null>;

export type VerifyOutcome = "accepted" | "rejected" | "unreachable" | "not_checkable";

export interface OwnerModelsDeps {
  /** Absent: no credential key is configured. The lists still answer; saving answers 503 and stores nothing. */
  credentials?: ModelCredentialStore;
  /** The provider check's HTTP client. Absent: Node's own. */
  fetch?: typeof fetch;
  /** What this process's own environment binds `plan_review` to (the one model task the API runs itself), or null. */
  planReview?: { provider: string; model: string } | null;
}

export interface OwnerModelsContext {
  scope: FastifyInstance;
  db: pg.Pool;
  deps: OwnerModelsDeps;
  guard: Guard;
  audit: (action: OwnerAuditAction, ownerId: string | null, target: string, evidence?: Record<string, string | boolean | number>) => Promise<void>;
  now: () => number;
}

// ── The catalogue ──────────────────────────────────────────────────────────────

/**
 * The default chain (owner, 2026-12-19): Claude Sonnet, then Luna, then Claude Haiku over OpenRouter. Always the latest version
 * of each family. The companion template (profile-templates/familytrip-companion) names the same three in Hermes' own provider
 * words; owner-models.test.ts holds the two together.
 */
export const RECOMMENDED_CHAIN: readonly ChainEntry[] = [
  { runner: "claude", model: "claude-sonnet-5-5" },
  { runner: "codex", model: "gpt-6-luna" },
  { runner: "openrouter", model: "anthropic/claude-haiku-5.5" },
];
export const COMPANION_DEFAULT_CHAIN: readonly { provider: string; model: string }[] = [
  { provider: "anthropic", model: "claude-sonnet-5-5" },
  { provider: "openai-codex", model: "gpt-6-luna" },
  { provider: "openrouter", model: "anthropic/claude-haiku-5.5" },
];

/** Suggestions only: the model field is free text, checked by shape. A model id is only meaningful to its own runner. */
export const RUNNERS: readonly { id: RunnerKind; label: string; suggestions: readonly string[] }[] = [
  { id: "claude", label: "Claude (CLI)", suggestions: ["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5", "sonnet", "opus", "haiku"] },
  { id: "codex", label: "Codex (CLI)", suggestions: ["gpt-6-luna", "gpt-5.6-luna", "gpt-6.2-astra", "gpt-6.3-astra"] },
  { id: "openrouter", label: "OpenRouter", suggestions: ["anthropic/claude-haiku-5.5", "anthropic/claude-sonnet-5.5", "minimax/minimax-m3"] },
  { id: "hermes", label: "Hermes profile", suggestions: [] },
];

const ALL_RUNNERS: readonly string[] = RUNNER_KINDS;
const companionWords = COMPANION_DEFAULT_CHAIN.map((entry) => `${entry.provider} ${entry.model}`).join(", then ");

interface FunctionSpec {
  task: string;
  label: string;
  group: "relay" | "control_plane" | "agents";
  description: string;
  /** The usage ledger's `service` for this functionality, when it has one of its own. */
  service: string | null;
  allowedRunners?: readonly string[];
  /** A shorter limit than `MAX_CHAIN` for this functionality. */
  maxChain?: number;
  where?: string;
  warning?: string;
}

export const MODEL_FUNCTIONS: readonly FunctionSpec[] = [
  {
    task: "interpret", label: "Interview: understand an answer", group: "relay", service: "relay.interpret", allowedRunners: ALL_RUNNERS,
    description: "Reads each reply an organizer gives during the trip interview.",
    warning: "A fallback here can change models in the middle of one interview. On 2026-09-07 that finished an interview in the wrong language. Leave it at one entry unless you accept that.",
  },
  {
    task: "extract_intake", label: "Documents: what does it answer", group: "relay", service: "relay.extract", allowedRunners: ALL_RUNNERS,
    description: "Reads an uploaded document for the interview's open questions.",
  },
  {
    task: "extract_itinerary", label: "Documents: day by day", group: "relay", service: "relay.extract", allowedRunners: ALL_RUNNERS,
    description: "Reads an uploaded document into a day-by-day plan.",
  },
  {
    task: "read_image", label: "Photos and scans", group: "relay", service: "relay.vision", allowedRunners: [...ATTACHMENT_RUNNERS],
    description: "Reads a photo or a scanned page. Only runners that can take a file.",
  },
  {
    task: "group_judge", label: "Group chat: is this for the assistant", group: "relay", service: "relay.judge", allowedRunners: [...JUDGE_RUNNERS],
    // Two, not four: the judge (relay/group-judge.ts) holds the chat for its first entry's time limit plus ONE fallback's and
    // then gives up, so a third entry could never answer in time.
    maxChain: 2,
    description: "Decides whether an unaddressed group message is meant for the trip assistant. The chat waits on it, so each entry has a short time limit and there is room for one fallback.",
  },
  {
    task: "plan_review", label: "Plan review", group: "control_plane", service: "plan_review",
    description: "Reviews a finished plan after a trip is built.",
    where: "PLAN_REVIEW_RUNNER and PLAN_REVIEW_MODEL in the control plane's environment. Not editable here yet.",
  },
  {
    task: "companion", label: "Companion chat and scheduled messages", group: "agents", service: "companion",
    description: "The trip assistant in Telegram, WhatsApp and the web chat. Its scheduled messages run on the same model.",
    where: `Each companion's own profile. New companions start on ${companionWords}. To change running companions, save a chain in the Companions section below; the rollout's companion step delivers it.`,
  },
  {
    task: "companion_delegation", label: "Companion: delegated work", group: "agents", service: null,
    description: "Longer jobs the companion hands to a second model.",
    where: "Each companion's own profile (delegation). Saved with the chain in the Companions section below.",
  },
  {
    task: "interview_agent", label: "Interview agent (fallback path)", group: "agents", service: "interview",
    description: "The agent that runs an interview when the deterministic router is switched off.",
    where: "The interviewer's Hermes profile.",
  },
  {
    task: "extract_agent", label: "Document extraction agent", group: "agents", service: null,
    description: "The Hermes profile the trip site's connector uses to read a document.",
    where: "The extraction profile named by HERMES_EXTRACT_PROFILE.",
  },
  {
    task: "fleet_monitor", label: "Fleet monitor", group: "agents", service: null,
    description: "The agent that watches the running trips and files issues.",
    where: "The monitor's Hermes profile.",
  },
];

const editable = (spec: FunctionSpec): spec is FunctionSpec & { allowedRunners: readonly string[] } =>
  spec.allowedRunners !== undefined && (SWITCHABLE_TASKS as readonly string[]).includes(spec.task);

/** The usage ledger's own rule for a model id (migration model_usage_ledger): anything else could not be recorded. */
const MODEL_SHAPE = /^[A-Za-z0-9][A-Za-z0-9_.:/@+-]{0,99}$/;

const HERMES_PROFILE_SHAPE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** Whether an entry read back from a table may be shown: the shapes `validateChain` accepts on the way in. */
export const shownModel = (entry: ChainEntry): boolean =>
  MODEL_SHAPE.test(entry.model) && (entry.runner !== "hermes" || HERMES_PROFILE_SHAPE.test(entry.model));

export type ChainProblem = "unknown_task" | "not_editable" | "empty" | "too_long" | "unknown_runner" | "bad_model" | "forbidden_model" | "duplicate_entry";

export function validateChain(task: string, chain: unknown): { ok: true; task: SwitchableTask; binding: TaskBinding } | { ok: false; reason: ChainProblem } {
  const spec = MODEL_FUNCTIONS.find((f) => f.task === task);
  if (!spec) return { ok: false, reason: "unknown_task" };
  if (!editable(spec)) return { ok: false, reason: "not_editable" };
  if (!Array.isArray(chain) || chain.length === 0) return { ok: false, reason: "empty" };
  if (chain.length > (spec.maxChain ?? MAX_CHAIN)) return { ok: false, reason: "too_long" };
  const entries: ChainEntry[] = [];
  const seen = new Set<string>();
  for (const item of chain) {
    const entry = (item && typeof item === "object" ? item : {}) as { runner?: unknown; model?: unknown };
    if (typeof entry.runner !== "string" || !spec.allowedRunners.includes(entry.runner)) return { ok: false, reason: "unknown_runner" };
    if (typeof entry.model !== "string" || !MODEL_SHAPE.test(entry.model)) return { ok: false, reason: "bad_model" };
    // A model id never looks like a credential: a key pasted into this field would be kept in an append-only history and shown to read keys.
    if (KEYLIKE_MODEL.test(entry.model)) return { ok: false, reason: "bad_model" };
    // For the Hermes runner the "model" is a profile name handed to `hermes -p`: a plain name, never a path.
    if (entry.runner === "hermes" && !HERMES_PROFILE_SHAPE.test(entry.model)) return { ok: false, reason: "bad_model" };
    // Stricter than the runner's own exact-match list: any spelling or variant of a router that picks the model itself.
    if (FORBIDDEN_MODELS.has(entry.model.toLowerCase()) || /^openrouter\/auto/i.test(entry.model)) return { ok: false, reason: "forbidden_model" };
    const key = `${entry.runner}|${entry.model}`;
    if (seen.has(key)) return { ok: false, reason: "duplicate_entry" };
    seen.add(key);
    entries.push({ runner: entry.runner as RunnerKind, model: entry.model });
  }
  const [first, ...fallbacks] = entries;
  return { ok: true, task: spec.task as SwitchableTask, binding: { runner: first!.runner, model: first!.model, ...(fallbacks.length ? { fallbacks } : {}) } };
}

// ── The provider check ─────────────────────────────────────────────────────────

const VERIFY_TIMEOUT_MS = 8_000;
const VERIFY_REQUESTS: Readonly<Record<string, (value: string) => { url: string; headers: Record<string, string> }>> = {
  anthropic: (value) => ({ url: "https://api.anthropic.com/v1/models?limit=1", headers: { "x-api-key": value, "anthropic-version": "2023-06-01" } }),
  openrouter: (value) => ({ url: "https://openrouter.ai/api/v1/key", headers: { authorization: `Bearer ${value}` } }),
};

/**
 * Asks the provider whether it takes this credential. Only the status code is read. A provider that cannot be asked (the Claude
 * CLI token has no cheap check) is `not_checkable`, which is not a refusal.
 */
export async function verifyCredential(provider: string, value: string, fetchImpl: typeof fetch = fetch): Promise<VerifyOutcome> {
  const build = VERIFY_REQUESTS[provider];
  if (!build) return "not_checkable";
  const { url, headers } = build(value);
  try {
    const response = await fetchImpl(url, { method: "GET", headers, redirect: "error", signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS) });
    try { await response.body?.cancel(); } catch { /* nothing to release */ }
    if (response.status >= 200 && response.status < 300) return "accepted";
    if (response.status === 401 || response.status === 403) return "rejected";
    return "unreachable";
  } catch {
    return "unreachable";
  }
}

// ── The two lists ──────────────────────────────────────────────────────────────

function providerBody(id: ModelProviderId, stored: StoredCredentialMeta | undefined, relay: { report: RuntimeReport; reportedAt: string } | null) {
  const spec = MODEL_PROVIDERS.find((p) => p.id === id)!;
  const seen = relay?.report.providers[id];
  const status = seen && typeof seen.available === "boolean"
    ? { available: seen.available, source: seen.source === "saved" || seen.source === "environment" ? seen.source : "none", checkedAt: relay!.reportedAt }
    : null;
  return {
    id, label: spec.label, kind: spec.kind, writable: spec.writable, help: spec.help,
    configured: Boolean(stored),
    source: stored ? "saved" : status ? status.source : "unknown",
    hint: stored?.hint ?? null,
    changedAt: stored?.changedAt ?? null,
    changedBy: stored?.changedBy ?? null,
    status,
  };
}

const sameChain = (a: readonly ChainEntry[], b: readonly ChainEntry[]): boolean =>
  a.length === b.length && a.every((entry, i) => entry.runner === b[i]!.runner && entry.model === b[i]!.model);

/** How long the relay has to pick a saved chain up before the page says it has not (two of its 30-second polls, and slack). */
const PICKUP_GRACE_MS = 90_000;

export async function functionBodies(db: pg.Pool, deps: OwnerModelsDeps, only?: string) {
  const [saved, relay, served] = await Promise.all([
    db.query<{ task: string; runner: RunnerKind; model: string; fallbacks: unknown; changed_at: Date }>(
      "SELECT task, runner, model, fallbacks, changed_at FROM control_plane.model_task_settings",
    ),
    readRuntimeReport(db, "relay"),
    db.query<{ service: string; provider: string; model: string; occurred_at: Date; used_fallback: boolean }>(
      `SELECT DISTINCT ON (service) service, provider, model, occurred_at, used_fallback
         FROM control_plane.model_usage_events
        WHERE occurred_at > now() - interval '30 days' AND provider IS NOT NULL AND model IS NOT NULL
        ORDER BY service, occurred_at DESC`,
    ),
  ]);
  const savedByTask = new Map(saved.rows.map((row) => [row.task, row]));
  const servedByService = new Map(served.rows.map((row) => [row.service, row]));
  return MODEL_FUNCTIONS.filter((spec) => !only || spec.task === only).map((spec) => {
    const canEdit = editable(spec);
    const row = canEdit ? savedByTask.get(spec.task) : undefined;
    const reported = canEdit ? relay?.report.tasks[spec.task] ?? null : null;
    // The report is the relay's own row, but it is read as data: a runner that is not one of ours or a model that is not
    // shaped like one is not shown at all.
    const reportedChain: ChainEntry[] | null = reported && typeof reported.runner === "string" && typeof reported.model === "string"
      && ALL_RUNNERS.includes(reported.runner) && shownModel(reported as ChainEntry)
      ? [{ runner: reported.runner as RunnerKind, model: reported.model }, ...fallbacksFromJson(reported.fallbacks).filter(shownModel)]
      : null;
    let chain: ChainEntry[] | null = null;
    let source: "saved" | "environment" | "none" | "unknown" = "unknown";
    let warning = spec.warning ?? null;
    if (row) {
      // A saved row can also have been written by the Telegram `/model` command, whose own check is looser than this page's:
      // an entry that is not shaped like a model is shown as a placeholder, never as it was typed.
      chain = [{ runner: row.runner, model: row.model }, ...fallbacksFromJson(row.fallbacks)].map((entry) => (shownModel(entry) ? entry : { runner: entry.runner, model: "unreadable" }));
      source = "saved";
      // The relay reports after each poll. A report made well after the save that still names another chain means an entry
      // of this one cannot be built there (no credential for its runner, or the runner refuses the task), so it is not in force.
      const settled = relay && Date.parse(relay.reportedAt) - row.changed_at.getTime() > PICKUP_GRACE_MS;
      if (settled && !(reported?.source === "saved" && reportedChain && sameChain(reportedChain, chain))) {
        warning = "The relay is not running this chain. One of its entries cannot be served there: check that its provider is connected.";
      }
    } else if (canEdit) {
      chain = reportedChain;
      source = reportedChain ? "environment" : relay ? "none" : "unknown";
    } else if (spec.task === "plan_review") {
      chain = deps.planReview ? [{ runner: deps.planReview.provider as RunnerKind, model: deps.planReview.model }] : null;
      source = deps.planReview ? "environment" : "none";
    }
    const last = spec.service ? servedByService.get(spec.service) : undefined;
    return {
      task: spec.task, label: spec.label, group: spec.group, description: spec.description,
      editable: canEdit, where: spec.where ?? null, allowedRunners: canEdit ? [...spec.allowedRunners] : [], maxChain: spec.maxChain ?? MAX_CHAIN,
      // Several functionalities can share one ledger service (the two document readings do): the line then says so.
      lastServedShared: Boolean(last) && MODEL_FUNCTIONS.filter((other) => other.service === spec.service).length > 1,
      chain, source, changedAt: row ? row.changed_at.toISOString() : null,
      lastServed: last ? { provider: last.provider, model: last.model, at: last.occurred_at.toISOString(), usedFallback: last.used_fallback } : null,
      warning,
    };
  });
}

// ── Routes ─────────────────────────────────────────────────────────────────────

const TEST_INTERVAL_MS = 10_000;
/** Each save is one call to the provider with a real key: at most this many per provider per minute. */
const SAVES_PER_MINUTE = 6;

export function registerOwnerModelRoutes(ctx: OwnerModelsContext): void {
  const { scope, db, deps, guard, audit, now } = ctx;
  const via = (who: Who) => ({ via: who.via, ...(who.keyId ? { keyRef: who.keyId } : {}) });
  const bodyOf = (request: FastifyRequest): Record<string, unknown> =>
    (request.body && typeof request.body === "object" && !Array.isArray(request.body) ? request.body : {}) as Record<string, unknown>;
  const lastTest = new Map<string, number>();
  const saves = new Map<string, number[]>();
  const saveAdmitted = (provider: string): boolean => {
    const recent = (saves.get(provider) ?? []).filter((at) => now() - at < 60_000);
    if (recent.length >= SAVES_PER_MINUTE) { saves.set(provider, recent); return false; }
    saves.set(provider, [...recent, now()]);
    return true;
  };

  const oneProvider = async (id: ModelProviderId) => {
    const [stored, relay] = await Promise.all([deps.credentials ? deps.credentials.list() : Promise.resolve([]), readRuntimeReport(db, "relay")]);
    return providerBody(id, stored.find((row) => row.provider === id), relay);
  };

  scope.get("/v1/owner/models/providers", async (request, reply) => {
    const who = await guard(request, reply, "read", false);
    if (!who) return reply;
    const [stored, relay] = await Promise.all([deps.credentials ? deps.credentials.list() : Promise.resolve([]), readRuntimeReport(db, "relay")]);
    await audit("owner.read.models", who.owner.id, "providers", via(who));
    return {
      credentialStore: deps.credentials ? "ready" : "key_missing",
      providers: MODEL_PROVIDERS.map((p) => providerBody(p.id, stored.find((row) => row.provider === p.id), relay)),
    };
  });

  scope.put("/v1/owner/models/providers/:provider/credential", async (request, reply) => {
    const who = await guard(request, reply, "session", true);
    if (!who) return reply;
    const spec = writableProvider(String((request.params as { provider?: unknown }).provider ?? ""));
    if (!spec) return reply.code(404).send({ error: "PROVIDER_NOT_FOUND" });
    const body = bodyOf(request);
    // The shape problem is a closed word. The value is never echoed, measured in the answer, or logged.
    const problem = credentialShapeProblem(body.value);
    if (problem) return reply.code(400).send({ error: "INVALID_REQUEST", reason: problem });
    if (body.skipVerify !== undefined && typeof body.skipVerify !== "boolean") return reply.code(400).send({ error: "INVALID_REQUEST", reason: "skip_verify" });
    if (!deps.credentials) return reply.code(503).send({ error: "CREDENTIAL_KEY_MISSING" });
    const value = body.value as string;
    const provider = spec.id as WritableProviderId;
    if (!saveAdmitted(provider)) return reply.code(429).send({ error: "TOO_SOON" });
    let outcome: VerifyOutcome | "skipped" = "skipped";
    if (body.skipVerify !== true) {
      outcome = await verifyCredential(provider, value, deps.fetch);
      if (outcome === "rejected") {
        await audit("owner.model_credential.set", who.owner.id, provider, { outcome: "rejected", stored: false });
        return reply.code(422).send({ error: "KEY_REJECTED" });
      }
      if (outcome === "unreachable") {
        await audit("owner.model_credential.set", who.owner.id, provider, { outcome: "unreachable", stored: false });
        return reply.code(502).send({ error: "PROVIDER_UNREACHABLE" });
      }
    }
    await deps.credentials.set(provider, value, who.owner.id);
    await audit("owner.model_credential.set", who.owner.id, provider, { outcome, stored: true });
    return { provider: await oneProvider(provider) };
  });

  scope.delete("/v1/owner/models/providers/:provider/credential", async (request, reply) => {
    const who = await guard(request, reply, "session", true);
    if (!who) return reply;
    const spec = writableProvider(String((request.params as { provider?: unknown }).provider ?? ""));
    if (!spec) return reply.code(404).send({ error: "PROVIDER_NOT_FOUND" });
    if (!deps.credentials) return reply.code(503).send({ error: "CREDENTIAL_KEY_MISSING" });
    const removed = await deps.credentials.remove(spec.id as WritableProviderId);
    await audit("owner.model_credential.removed", who.owner.id, spec.id, { removed });
    return { provider: await oneProvider(spec.id) };
  });

  scope.post("/v1/owner/models/providers/:provider/test", async (request, reply) => {
    const who = await guard(request, reply, "session", true);
    if (!who) return reply;
    const spec = writableProvider(String((request.params as { provider?: unknown }).provider ?? ""));
    if (!spec) return reply.code(404).send({ error: "PROVIDER_NOT_FOUND" });
    if (!deps.credentials) return reply.code(503).send({ error: "CREDENTIAL_KEY_MISSING" });
    // Each test is a call to the provider with the real key: one per provider per ten seconds.
    const previous = lastTest.get(spec.id);
    if (previous !== undefined && now() - previous < TEST_INTERVAL_MS) return reply.code(429).send({ error: "TOO_SOON" });
    lastTest.set(spec.id, now());
    const value = await deps.credentials.reveal(spec.id as WritableProviderId);
    const detail: VerifyOutcome | "not_configured" = value === null ? "not_configured" : await verifyCredential(spec.id, value, deps.fetch);
    await audit("owner.model_credential.tested", who.owner.id, spec.id, { outcome: detail });
    return { ok: detail === "accepted", detail };
  });

  // The companions' saved chain (owner-companion-models.ts). Saving shares the credential saves' budget per minute, under its own name.
  registerCompanionModelRoutes(ctx, { recommended: COMPANION_DEFAULT_CHAIN, admit: () => saveAdmitted("companions") });

  // A chain per trip and per account (owner-model-bindings.ts). Its own budget under its own name: the credentials', the companions' and
  // these never spend each other's. It is handed what it needs of this file, so the two never import one another at load time.
  registerModelBindingRoutes(ctx, {
    admit: () => saveAdmitted("bindings"),
    functions: MODEL_FUNCTIONS, runners: RUNNERS, recommended: RECOMMENDED_CHAIN, validateChain, shownModel,
    globalBodies: (only) => functionBodies(db, deps, only),
  });

  // Strategy profiles and limits (owner-strategy.ts). One save budget for all its mutations, under its own name.
  registerStrategyRoutes(ctx, {
    admit: () => saveAdmitted("strategy"),
    functions: MODEL_FUNCTIONS, runners: RUNNERS, recommended: RECOMMENDED_CHAIN, validateChain, shownModel,
  });

  scope.get("/v1/owner/models/functions", async (request, reply) => {
    const who = await guard(request, reply, "read", false);
    if (!who) return reply;
    await audit("owner.read.models", who.owner.id, "functions", via(who));
    return {
      runners: RUNNERS.map((runner) => ({ id: runner.id, label: runner.label, suggestions: [...runner.suggestions] })),
      recommended: RECOMMENDED_CHAIN.map((entry) => ({ ...entry })),
      maxChain: MAX_CHAIN,
      functions: await functionBodies(db, deps),
    };
  });

  scope.put("/v1/owner/models/functions/:task", async (request, reply) => {
    const who = await guard(request, reply, "act", true);
    if (!who) return reply;
    const task = String((request.params as { task?: unknown }).task ?? "");
    const checked = validateChain(task, bodyOf(request).chain);
    if (!checked.ok) return reply.code(checked.reason === "unknown_task" ? 404 : 400).send({ error: checked.reason === "unknown_task" ? "FUNCTION_NOT_FOUND" : "INVALID_REQUEST", reason: checked.reason });
    await setTaskOverride(db, { task: checked.task, binding: checked.binding, changedBy: sha256(`owner:${who.owner.id}`) });
    await audit("owner.model_chain.set", who.owner.id, checked.task, { ...via(who), entries: 1 + (checked.binding.fallbacks?.length ?? 0), first: `${checked.binding.runner}:${checked.binding.model}` });
    return { function: (await functionBodies(db, deps, checked.task))[0] };
  });

  scope.delete("/v1/owner/models/functions/:task", async (request, reply) => {
    const who = await guard(request, reply, "act", true);
    if (!who) return reply;
    const task = String((request.params as { task?: unknown }).task ?? "");
    const spec = MODEL_FUNCTIONS.find((f) => f.task === task);
    if (!spec) return reply.code(404).send({ error: "FUNCTION_NOT_FOUND", reason: "unknown_task" });
    if (!editable(spec)) return reply.code(400).send({ error: "INVALID_REQUEST", reason: "not_editable" });
    await setTaskOverride(db, { task: spec.task as SwitchableTask, binding: null, changedBy: sha256(`owner:${who.owner.id}`) });
    await audit("owner.model_chain.cleared", who.owner.id, spec.task, via(who));
    return { function: (await functionBodies(db, deps, spec.task))[0] };
  });
}
