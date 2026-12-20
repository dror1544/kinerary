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
    case "bad_model": return "A model name cannot be empty or contain spaces.";
    default: return "That value is not valid.";
  }
}
