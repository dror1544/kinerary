/**
 * Provider credentials the owner saves from the dashboard (docs/specs/sprint-10/x-owner-model-settings.md).
 *
 * WRITE-ONLY TOWARDS PEOPLE. A value comes in once, is sealed (AES-256-GCM, the same primitive as the photo-library and
 * organizer-address stores) and from then on leaves this module in exactly two ways: `overlay()`, for the relay process that
 * has to call the provider, and `reveal()`, for the one provider check the owner asks for. Neither result is ever put in a
 * response, an audit row or a log line. What a person may see is `list()`: set or not, the last four characters, who, when.
 *
 * THE KEY is 32 random bytes, base64, named by the secret reference in `MODEL_CREDENTIAL_KEY_REF`. Env and not the
 * architecture profile, as the model runner's own settings are (model-runner.ts `modelRunnerFromEnv`): an older release
 * refuses a profile key it does not know, and an env variable it does not know is simply unread. Unset: no store exists,
 * nothing is saved and nothing is read, and both processes behave exactly as they did before this file.
 */
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type pg from "pg";
import { credentialKeyFromSecret, decryptCredential, encryptCredential, type CredentialKey } from "./photo-credentials.js";
import { openRouterKey } from "./model-runner.js";
import { structuredLog } from "./redaction.js";
import { resolveSecretRef } from "./secrets.js";

/** Every provider the page shows. `codex_cli` is status only: its login rotates and cannot be pasted (spec, D3). */
export const MODEL_PROVIDERS = [
  {
    id: "anthropic", label: "Anthropic", kind: "api_key", writable: true, env: "ANTHROPIC_API_KEY",
    help: "An API key from the Anthropic Console. Used by the Claude runner.",
  },
  {
    id: "openrouter", label: "OpenRouter", kind: "api_key", writable: true, env: "OPENROUTER_API_KEY",
    help: "An API key from OpenRouter. Used by the OpenRouter runner.",
  },
  {
    id: "claude_cli", label: "Claude CLI login", kind: "oauth_token", writable: true, env: "CLAUDE_CODE_OAUTH_TOKEN",
    help: "The long-lived token that `claude setup-token` prints. Used by the Claude runner when no Anthropic key is set.",
  },
  {
    id: "codex_cli", label: "Codex login", kind: "login", writable: false, env: null,
    help: "Codex signs in on the relay's own host with its device login (`codex login --device-auth`). Its login cannot be copied from another machine.",
  },
] as const;
export type ModelProviderId = (typeof MODEL_PROVIDERS)[number]["id"];
export type WritableProviderId = Exclude<ModelProviderId, "codex_cli">;

export function writableProvider(id: string): (typeof MODEL_PROVIDERS)[number] & { writable: true } | null {
  const found = MODEL_PROVIDERS.find((p) => p.id === id);
  return found && found.writable ? found : null;
}

/** What a credential may look like: printable, no whitespace, a sane length. The provider decides whether it is real. */
export function credentialShapeProblem(value: unknown): string | null {
  if (typeof value !== "string") return "not_text";
  if (value.length < 20 || value.length > 4096) return "length";
  if (!/^[\x21-\x7e]+$/.test(value)) return "characters";
  return null;
}

export const hintOf = (value: string): string => value.slice(-4);

export interface StoredCredentialMeta {
  provider: WritableProviderId;
  kind: string;
  hint: string;
  changedAt: string;
  /** The owner's username when the account still exists, else null. */
  changedBy: string | null;
}

export interface ModelCredentialStore {
  list(): Promise<StoredCredentialMeta[]>;
  set(provider: WritableProviderId, value: string, ownerId: string): Promise<void>;
  remove(provider: WritableProviderId): Promise<boolean>;
  /** The value itself, for the provider check only. Null when none is saved or it cannot be opened. */
  reveal(provider: WritableProviderId): Promise<string | null>;
  /** Environment variables for the relay's model children: one per saved credential that opens. */
  overlay(): Promise<Record<string, string>>;
}

const binding = (provider: string) => ({ connectionId: `model-provider:${provider}`, userId: "owner" });

export function modelCredentialStore(db: Pick<pg.Pool, "query">, key: CredentialKey, log: (line: string) => void = () => {}): ModelCredentialStore {
  const open = (row: { provider: string; sealed: string; key_id: string }): string | null => {
    try {
      return decryptCredential(key, { ciphertext: row.sealed, keyId: row.key_id }, binding(row.provider));
    } catch (error) {
      // Sealed under a key that is no longer configured, or damaged. Said by provider and code; the row stays for the owner to replace.
      log(structuredLog("warn", "model_credentials.unreadable", { provider: row.provider, reason: String((error as { code?: string }).code ?? "unreadable") }));
      return null;
    }
  };
  return {
    async list() {
      const res = await db.query<{ provider: WritableProviderId; kind: string; hint: string; changed_at: Date; username: string | null }>(
        `SELECT c.provider, c.kind, c.hint, c.changed_at, o.username
           FROM control_plane.model_provider_credentials c
           LEFT JOIN control_plane.owner_accounts o ON o.id = c.changed_by
          ORDER BY c.provider`,
      );
      return res.rows.map((row) => ({ provider: row.provider, kind: row.kind, hint: row.hint, changedAt: row.changed_at.toISOString(), changedBy: row.username }));
    },
    async set(provider, value, ownerId) {
      const spec = writableProvider(provider);
      if (!spec) throw new Error("not a writable provider");
      const sealed = encryptCredential(key, value, binding(provider));
      await db.query(
        `INSERT INTO control_plane.model_provider_credentials (provider, kind, sealed, key_id, hint, changed_by)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (provider) DO UPDATE
           SET kind = EXCLUDED.kind, sealed = EXCLUDED.sealed, key_id = EXCLUDED.key_id, hint = EXCLUDED.hint,
               changed_by = EXCLUDED.changed_by, changed_at = now()`,
        [provider, spec.kind, sealed.ciphertext, sealed.keyId, hintOf(value), ownerId],
      );
    },
    async remove(provider) {
      const res = await db.query("DELETE FROM control_plane.model_provider_credentials WHERE provider = $1", [provider]);
      return (res.rowCount ?? 0) > 0;
    },
    async reveal(provider) {
      const res = await db.query<{ provider: string; sealed: string; key_id: string }>(
        "SELECT provider, sealed, key_id FROM control_plane.model_provider_credentials WHERE provider = $1", [provider],
      );
      return res.rows[0] ? open(res.rows[0]) : null;
    },
    async overlay() {
      const res = await db.query<{ provider: string; sealed: string; key_id: string }>(
        "SELECT provider, sealed, key_id FROM control_plane.model_provider_credentials",
      );
      const out: Record<string, string> = {};
      for (const row of res.rows) {
        const spec = writableProvider(row.provider);
        const value = spec ? open(row) : null;
        if (spec && value) out[spec.env] = value;
      }
      return out;
    },
  };
}

/**
 * The store this process may use, or undefined. `MODEL_CREDENTIAL_KEY_REF` unset is the ordinary "off". A reference that does
 * not resolve or is not a key is ALSO off, said once with the reason and never the value: a control plane must start without it.
 */
export async function modelCredentialStoreFromEnv(
  db: Pick<pg.Pool, "query">,
  env: NodeJS.ProcessEnv = process.env,
  log: (line: string) => void = () => {},
  resolve: (ref: string) => Promise<string> = resolveSecretRef,
): Promise<ModelCredentialStore | undefined> {
  const ref = (env.MODEL_CREDENTIAL_KEY_REF ?? "").trim();
  if (!ref) return undefined;
  let key: CredentialKey;
  try {
    key = credentialKeyFromSecret(await resolve(ref));
  } catch {
    log(structuredLog("error", "model_credentials.off", {
      reason: "MODEL_CREDENTIAL_KEY_REF does not resolve to 32 bytes written base64",
      effect: "provider credentials saved in the owner dashboard are neither stored nor used; the environment's credentials serve as before",
    }));
    return undefined;
  }
  return modelCredentialStore(db, key, log);
}

// ── What the relay reports about itself ────────────────────────────────────────

export type CredentialSource = "saved" | "environment" | "none";
export interface ProviderReport { available: boolean; source: CredentialSource }
export interface TaskReport { runner: string; model: string; fallbacks: Array<{ runner: string; model: string }>; source: "saved" | "environment" | "none" }
export interface RuntimeReport {
  providers: Partial<Record<ModelProviderId, ProviderReport>>;
  tasks: Record<string, TaskReport | null>;
}

/** Whether a Codex login exists where this process's codex would read it. A location test: the file is never opened. */
export function codexLoginPresent(env: NodeJS.ProcessEnv = process.env): boolean {
  const file = join((env.CODEX_HOME ?? "").trim() || join(env.HOME || homedir(), ".codex"), "auth.json");
  try { return existsSync(file) && statSync(file).size > 0; } catch { return false; }
}

/** Which credentials this process holds, by provider: availability and where it comes from. Never a value. */
export function providerReports(env: NodeJS.ProcessEnv, overlay: Readonly<Record<string, string>>): RuntimeReport["providers"] {
  const from = (name: string, present: boolean): ProviderReport =>
    overlay[name] ? { available: true, source: "saved" } : present ? { available: true, source: "environment" } : { available: false, source: "none" };
  return {
    anthropic: from("ANTHROPIC_API_KEY", Boolean((env.ANTHROPIC_API_KEY ?? "").trim())),
    openrouter: from("OPENROUTER_API_KEY", Boolean(openRouterKey(env))),
    claude_cli: from("CLAUDE_CODE_OAUTH_TOKEN", Boolean((env.CLAUDE_CODE_OAUTH_TOKEN ?? "").trim())),
    codex_cli: codexLoginPresent(env) ? { available: true, source: "environment" } : { available: false, source: "none" },
  };
}

export async function writeRuntimeReport(db: Pick<pg.Pool, "query">, reporter: string, report: RuntimeReport): Promise<void> {
  await db.query(
    `INSERT INTO control_plane.model_runtime_reports (reporter, report, reported_at) VALUES ($1, $2::jsonb, now())
     ON CONFLICT (reporter) DO UPDATE SET report = EXCLUDED.report, reported_at = now()`,
    [reporter, JSON.stringify(report)],
  );
}

export async function readRuntimeReport(db: Pick<pg.Pool, "query">, reporter: string): Promise<{ report: RuntimeReport; reportedAt: string } | null> {
  const res = await db.query<{ report: RuntimeReport; reported_at: Date }>(
    "SELECT report, reported_at FROM control_plane.model_runtime_reports WHERE reporter = $1", [reporter],
  );
  const row = res.rows[0];
  if (!row || typeof row.report !== "object" || row.report === null) return null;
  return { report: { providers: row.report.providers ?? {}, tasks: row.report.tasks ?? {} }, reportedAt: row.reported_at.toISOString() };
}
