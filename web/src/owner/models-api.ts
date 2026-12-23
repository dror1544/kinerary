// The Models page's client (docs/specs/sprint-10/x-owner-model-settings.md). It calls `/v1/owner/models/*` and nothing else, through
// owner-api.ts's `call`, so it carries the owner's own session cookie and CSRF header and exists only on the owner host.
//
// A credential travels one way: from the form to the PUT body. No response of these routes carries one (only a four-character hint),
// and nothing in this file keeps a value after the request.
import { call, OwnerApiError } from "./owner-api";

export type ProviderId = "anthropic" | "openrouter" | "claude_cli" | "codex_cli";
export type CredentialSource = "saved" | "environment" | "none" | "unknown";

export interface ModelProvider {
  id: ProviderId;
  label: string;
  /** `login` is status only: there is nothing to paste (Codex). */
  kind: "api_key" | "oauth_token" | "login";
  writable: boolean;
  /** A value is saved here. */
  configured: boolean;
  source: CredentialSource;
  /** The last four characters of a saved value. */
  hint: string | null;
  changedAt: string | null;
  changedBy: string | null;
  /** What the relay last reported; null until it has reported. */
  status: { available: boolean; source: "saved" | "environment" | "none"; checkedAt: string } | null;
  help: string;
}
export interface ModelProviders { credentialStore: "ready" | "key_missing"; providers: ModelProvider[] }
export type ProviderTestDetail = "accepted" | "rejected" | "unreachable" | "not_checkable" | "not_configured";

export interface ChainEntry { runner: string; model: string }
export interface ModelRunner { id: string; label: string; suggestions: string[] }
export type FunctionGroup = "relay" | "control_plane" | "agents";
export interface ModelFunction {
  task: string;
  label: string;
  group: FunctionGroup;
  description: string;
  editable: boolean;
  /** For a row that cannot be edited here: where it is set. */
  where: string | null;
  allowedRunners: string[];
  /** The chain in force, first entry first; null when unknown or none. */
  chain: ChainEntry[] | null;
  source: CredentialSource;
  changedAt: string | null;
  lastServed: { provider: string; model: string; at: string; usedFallback: boolean } | null;
  warning: string | null;
  /** This functionality's own limit on entries, when it is shorter than the page's. Optional: an older server sends none. */
  maxChain?: number;
  /** The last-served line counts several functionalities together. */
  lastServedShared?: boolean;
}
export interface ModelFunctions { runners: ModelRunner[]; recommended: ChainEntry[]; maxChain: number; functions: ModelFunction[] }

export interface CompanionEntry { provider: string; model: string }
export type CompanionState =
  | "matches" | "pending" | "written_restart_waiting" | "refused_edited" | "refused_unknown_provenance" | "refused_provider_not_signed_in"
  | "refused_invalid" | "failed" | "not_read" | "nothing_wanted";
export interface CompanionTrip {
  tripId: string;
  tripName: string;
  state: CompanionState;
  /** What the companion's profile holds, first entry first; null when it could not be read. */
  chain: CompanionEntry[] | null;
  delegation: CompanionEntry | null;
  readAt: string | null;
  /** A closed word: why it was not read, or why the saved chain is refused. */
  reason: string | null;
}
export interface CompanionModels {
  desired: { chain: CompanionEntry[]; delegation: CompanionEntry | null; updatedAt: string | null } | null;
  /** The saved chain exists but is not valid. `desired` is null then. */
  desiredProblem: string | null;
  recommended: CompanionEntry[];
  providers: Array<{ id: string; label: string }>;
  trips: CompanionTrip[];
  pending: number;
  /** Companions that belong to no single live trip: counted, never listed. */
  unassigned: number;
}

// ── A chain per trip and per account (docs/specs/sprint-10/x-owner-f3-scoped-bindings.md) ──────────────────────────────────

export type BindingScopeKind = "trip" | "account";
/** Where the chain in force comes from. `account` and `trip` are the scope's own; the rest are what is under it. */
export type BindingSource = "account" | "trip" | "global" | "environment" | "none" | "unknown";
export interface ScopedFunction {
  task: string;
  label: string;
  group: FunctionGroup;
  description: string;
  editable: boolean;
  /** Why it cannot be edited for this scope; absent when it can. */
  reason?: string;
  /** A fact about where this functionality is used, shown on the row. */
  note?: string;
  allowedRunners: string[];
  maxChain: number;
  /** This scope's own chain, or null when it has none. */
  own: ChainEntry[] | null;
  /** The chain in force for this scope's calls: its own, else the next one down; null when unknown. */
  chain: ChainEntry[] | null;
  source: BindingSource;
  changedAt: string | null;
}
export interface ScopedView {
  scope: BindingScopeKind;
  id: string;
  /** A trip's slug, or the name the person chose. */
  label: string;
  state?: string | null;
  retired?: boolean;
  limit: number;
  runners: ModelRunner[];
  recommended: ChainEntry[];
  functions: ScopedFunction[];
  /** An account's trips that have a chain of their own. */
  trips?: Array<{ tripId: string; label: string; task: string; taskLabel: string; chain: ChainEntry[] }>;
}
export interface BindingListItem {
  scope: BindingScopeKind;
  id: string;
  label: string;
  task: string;
  taskLabel: string;
  chain: ChainEntry[];
  changedAt: string | null;
  /** False for a retired trip or a deleted account: the chain is still counted toward the limit. */
  live: boolean;
}
export interface BindingList { limit: number; bindings: BindingListItem[] }

const base = "/v1/owner/models";
const enc = encodeURIComponent;

export const modelsApi = {
  providers: () => call<ModelProviders>("GET", `${base}/providers`),
  saveCredential: (id: string, input: { value: string; skipVerify?: boolean }) => call<{ provider: ModelProvider }>("PUT", `${base}/providers/${enc(id)}/credential`, input),
  removeCredential: (id: string) => call<{ provider: ModelProvider }>("DELETE", `${base}/providers/${enc(id)}/credential`),
  testCredential: (id: string) => call<{ ok: boolean; detail: ProviderTestDetail }>("POST", `${base}/providers/${enc(id)}/test`, {}),
  functions: () => call<ModelFunctions>("GET", `${base}/functions`),
  saveChain: (task: string, chain: ChainEntry[]) => call<{ function: ModelFunction }>("PUT", `${base}/functions/${enc(task)}`, { chain }),
  clearChain: (task: string) => call<{ function: ModelFunction }>("DELETE", `${base}/functions/${enc(task)}`),
  companions: () => call<CompanionModels>("GET", `${base}/companions`),
  saveCompanions: (input: { chain: CompanionEntry[]; delegation: CompanionEntry | null }) => call<CompanionModels>("PUT", `${base}/companions`, input),
  clearCompanions: () => call<CompanionModels>("DELETE", `${base}/companions`),
  bindings: () => call<BindingList>("GET", `${base}/bindings`),
  scopedModels: (scope: BindingScopeKind, id: string) => call<ScopedView>("GET", `${base}/bindings/${scope}/${enc(id)}`),
  saveBinding: (scope: BindingScopeKind, id: string, task: string, chain: ChainEntry[]) =>
    call<{ function: ScopedFunction }>("PUT", `${base}/bindings/${scope}/${enc(id)}/${enc(task)}`, { chain }),
  clearBinding: (scope: BindingScopeKind, id: string, task: string) => call<Record<string, never>>("DELETE", `${base}/bindings/${scope}/${enc(id)}/${enc(task)}`),
};

export function errorCode(error: unknown): string {
  return error instanceof OwnerApiError ? error.code : "";
}

export function describeModelsError(error: unknown): string {
  const code = errorCode(error);
  const reason = error instanceof OwnerApiError ? error.reason : null;
  switch (code) {
    case "CREDENTIAL_KEY_MISSING": return "This deployment has no credential key configured, so nothing can be saved here.";
    case "KEY_REJECTED": return "The provider refused this key. Nothing was saved.";
    case "PROVIDER_UNREACHABLE": return "Could not reach the provider to check this key, so nothing was saved.";
    case "SESSION_REQUIRED": return "Keys can only be changed while signed in with your password. An API key cannot do it.";
    case "INSUFFICIENT_SCOPE": return "This session cannot change model settings.";
    case "ORIGIN_INVALID": case "CSRF_INVALID": return "The page was out of date. Reload it and try again.";
    case "TOO_SOON": return "Too many tries in a short time. Wait a moment and try again.";
    case "too_many_bindings": return "There are already as many trip and account chains as the limit allows. Remove one before adding another.";
    case "TRIP_NOT_FOUND": return "That trip no longer exists, or was retired.";
    case "ACCOUNT_NOT_FOUND": return "That account no longer exists.";
    case "FUNCTION_NOT_FOUND": return "That functionality does not exist.";
    case "INVALID_REQUEST": return reason ? describeChainReason(reason) : "That value is not valid.";
    default: return "The request could not be completed.";
  }
}

export function describeChainReason(reason: string): string {
  switch (reason) {
    case "unknown_task": return "That functionality does not exist.";
    case "not_editable": return "This one cannot be changed here.";
    case "unknown_runner": return "One of the runners is not known here.";
    case "forbidden_model": return "That model is not allowed for this functionality.";
    case "duplicate_entry": return "The same runner and model appear twice. Remove one.";
    case "too_long": return "A chain can have at most four entries.";
    case "empty": return "Add at least one model.";
    case "bad_model": return "A model name is letters, digits and . _ : / - only, and at most 100 characters.";
    case "bad_provider": return "That provider cannot be used for companions.";
    case "bad_entry": case "unknown_key": case "not_an_object": return "That chain is not in a shape the server accepts.";
    case "bad_delegation": return "The delegation model needs a provider and a model name.";
    default: return "That value is not valid.";
  }
}
