import { useEffect, useId, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import {
  describeModelsError, errorCode, modelsApi,
  type BindingList, type ChainEntry, type CompanionEntry, type CompanionModels, type CompanionState, type CompanionTrip, type CredentialSource, type FunctionGroup, type ModelFunction, type ModelFunctions, type ModelProvider, type ModelProviders,
  type ModelRunner, type ProviderTestDetail,
} from "./models-api";
import { OtherProviders, ProviderStatusBar, ProviderStatusLines, useProviderStatus } from "./ProviderStatus";
import type { ProviderStatusEntry } from "./provider-status-api";

/**
 * The owner's Models page (docs/specs/sprint-10/x-owner-model-settings.md): the provider credentials the relay may use, and, for every
 * place a model is chosen, the ordered chain of models to try.
 *
 * A credential is write-only here. The value lives in the field's own state from the first keystroke until the request ends, and is
 * cleared the moment a save succeeds; no response carries it back (only the last four characters), so there is nothing to show again.
 * The save is a plain async call, not a react-query mutation, because a mutation keeps its input in `variables` after it finishes.
 */

const PROVIDERS_KEY = ["owner-models-providers"];
const FUNCTIONS_KEY = ["owner-models-functions"];
const COMPANIONS_KEY = ["owner-models-companions"];
/** Every scoped chain. The pages that save or remove one (ScopedModels.tsx) invalidate this key by its first word, "owner-bindings". */
export const BINDINGS_LIST_KEY = ["owner-bindings", "list"];

const GROUPS: Array<{ id: FunctionGroup; title: string; blurb: string }> = [
  { id: "relay", title: "Relay", blurb: "Model calls the relay makes while a trip is being set up and chatted about. A saved chain reaches the relay within 30 seconds, with no restart." },
  { id: "control_plane", title: "Control plane", blurb: "Model calls the control plane makes. Set in the deployment, shown here." },
  { id: "agents", title: "Companions and agents", blurb: "Each companion keeps its own model settings. Shown here so you can see what each one uses. The companions' chain is saved in the Companions section below." },
];

const stamp = (value: string | null) => (value ? new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "");

function ago(value: string): string {
  const minutes = Math.max(0, Math.round((Date.now() - new Date(value).getTime()) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} days ago`;
}

const sourceWords: Record<CredentialSource, string> = { saved: "Saved here", environment: "From the environment", none: "Not set", unknown: "Not known" };
export const sameChain = (a: ChainEntry[], b: ChainEntry[]) => JSON.stringify(a) === JSON.stringify(b);
export const tidy = (chain: ChainEntry[]) => chain.map((entry) => ({ runner: entry.runner, model: entry.model.trim() }));

export type Message = { kind: "ok" | "error"; text: string };
export function MessageLine({ message }: { message: Message | null }) {
  if (!message) return null;
  return message.kind === "error"
    ? <p className="notice" role="alert">{message.text}</p>
    : <p className="models-ok" role="status">{message.text}</p>;
}

// ── Providers ────────────────────────────────────────────────────────────────

function providerPill(provider: ModelProvider): { text: string; tone: "ok" | "warn" | "neutral" } {
  if (!provider.status) return { text: "No report yet", tone: "neutral" };
  return provider.status.available ? { text: "Connected", tone: "ok" } : { text: "Not connected", tone: "warn" };
}

const testWords: Record<ProviderTestDetail, string> = {
  accepted: "The provider accepted it.",
  rejected: "The provider refused it.",
  unreachable: "Could not reach the provider just now.",
  not_checkable: "This one cannot be checked from here.",
  not_configured: "Nothing is saved or set for this provider yet.",
};

function ProviderCard({ provider, storeReady, onChange, health }: { provider: ModelProvider; storeReady: boolean; onChange: (next: ModelProvider) => void; health?: ProviderStatusEntry }) {
  const titleId = useId();
  const fieldId = useId();
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<Message | null>(null);
  const [offerSkip, setOfferSkip] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const pill = providerPill(provider);
  const noun = provider.kind === "oauth_token" ? "token" : "key";

  async function save(skipVerify: boolean) {
    setBusy(true);
    setMessage(null);
    setOfferSkip(false);
    try {
      const result = await modelsApi.saveCredential(provider.id, skipVerify ? { value, skipVerify: true } : { value });
      setValue("");
      onChange(result.provider);
      setMessage({ kind: "ok", text: `Saved. The relay uses it within 30 seconds.${skipVerify ? " It was not checked with the provider." : ""}` });
    } catch (failure) {
      if (errorCode(failure) === "PROVIDER_UNREACHABLE") setOfferSkip(true);
      setMessage({ kind: "error", text: describeModelsError(failure) });
    } finally {
      setBusy(false);
    }
  }
  function submit(event: FormEvent) { event.preventDefault(); if (value.trim() && !busy) void save(false); }

  async function test() {
    setBusy(true);
    setMessage(null);
    try {
      const result = await modelsApi.testCredential(provider.id);
      setMessage({ kind: result.ok ? "ok" : "error", text: testWords[result.detail] ?? "No answer." });
    } catch (failure) {
      setMessage({ kind: "error", text: describeModelsError(failure) });
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    setBusy(true);
    setConfirming(false);
    setMessage(null);
    try {
      const result = await modelsApi.removeCredential(provider.id);
      onChange(result.provider);
      setMessage({ kind: "ok", text: "Removed. The relay goes back to the environment's value, if there is one." });
    } catch (failure) {
      setMessage({ kind: "error", text: describeModelsError(failure) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="models-card" aria-labelledby={titleId}>
      <div className="models-card-head">
        <h3 id={titleId}>{provider.label}</h3>
        <span className={`pill pill-${pill.tone}`}>{pill.text}</span>
      </div>
      <p className="subtle">{provider.help}</p>
      <dl className="models-facts">
        <div><dt>In use</dt><dd>{sourceWords[provider.source]}</dd></div>
        {provider.configured && provider.hint ? <div><dt>Saved value</dt><dd>Ends in ••••{provider.hint}</dd></div> : null}
        {provider.configured && provider.changedBy ? <div><dt>Changed</dt><dd>By {provider.changedBy}{provider.changedAt ? `, ${stamp(provider.changedAt)}` : ""}</dd></div> : null}
        {provider.status ? <div><dt>Last report</dt><dd>{stamp(provider.status.checkedAt)}</dd></div> : null}
      </dl>
      <ProviderStatusLines entry={health} />
      {provider.writable && provider.kind !== "login" ? (
        <form className="models-form" onSubmit={submit}>
          <label htmlFor={fieldId}>{provider.configured ? `Replace with a new ${noun}` : `New ${noun}`}</label>
          <input
            id={fieldId} type="password" autoComplete="new-password" autoCapitalize="off" spellCheck={false}
            placeholder={`Paste the ${noun} here`} value={value} disabled={!storeReady || busy}
            onChange={(event) => { setValue(event.target.value); setOfferSkip(false); }}
          />
          <div className="button-row">
            <button className="button" type="submit" disabled={!storeReady || busy || !value.trim()}>Save</button>
            {offerSkip ? <button className="button button-quiet" type="button" disabled={busy || !value.trim()} onClick={() => void save(true)}>Save without checking</button> : null}
            <button className="button button-quiet" type="button" disabled={busy} onClick={() => void test()}>Test</button>
            {provider.configured ? <button className="button button-quiet" type="button" disabled={busy} onClick={() => setConfirming(true)}>Remove</button> : null}
          </div>
        </form>
      ) : null}
      {confirming ? (
        <div className="models-confirm" role="alertdialog" aria-label={`Remove the saved ${noun} for ${provider.label}`}>
          <p>Remove the saved {noun} for {provider.label}? The relay goes back to the environment's value, if there is one.</p>
          <div className="button-row">
            <button className="button" type="button" onClick={() => void remove()}>Yes, remove</button>
            <button className="button button-quiet" type="button" onClick={() => setConfirming(false)}>Keep it</button>
          </div>
        </div>
      ) : null}
      <MessageLine message={message} />
    </section>
  );
}

function ProvidersSection({ data }: { data: ModelProviders }) {
  const queryClient = useQueryClient();
  const replace = (next: ModelProvider) =>
    queryClient.setQueryData<ModelProviders>(PROVIDERS_KEY, (old) => (old ? { ...old, providers: old.providers.map((p) => (p.id === next.id ? next : p)) } : old));
  const storeReady = data.credentialStore === "ready";
  const status = useProviderStatus();
  const entries = status.data?.providers ?? [];
  const cardIds = new Set<string>(data.providers.map((p) => p.id));
  return (
    <section aria-labelledby="models-providers-title">
      <h2 id="models-providers-title">Providers</h2>
      <p className="subtle">The accounts the relay signs in to. A value saved here is used instead of the environment's, and is never shown again.</p>
      {!storeReady ? <p className="notice" role="note">This deployment has no credential key configured, so keys and tokens cannot be saved here. The environment's values keep working.</p> : null}
      <ProviderStatusBar status={status} />
      <div className="models-grid">
        {data.providers.map((provider) => <ProviderCard key={provider.id} provider={provider} storeReady={storeReady} onChange={replace} health={entries.find((entry) => entry.id === provider.id)} />)}
      </div>
      <OtherProviders entries={entries.filter((entry) => !cardIds.has(entry.id))} />
    </section>
  );
}

// ── Functionalities ──────────────────────────────────────────────────────────

export const chainText = (chain: ChainEntry[] | null) => (chain && chain.length > 0 ? chain.map((entry) => `${entry.runner} · ${entry.model}`).join(" → ") : null);
const sourcePill = (source: CredentialSource): { text: string; tone: "ok" | "neutral" | "off" } =>
  source === "saved" ? { text: "Saved here", tone: "ok" } : source === "environment" ? { text: "Environment default", tone: "neutral" } : { text: source === "none" ? "Not set" : "Not known", tone: "off" };

function lastServedText(served: NonNullable<ModelFunction["lastServed"]>, shared = false): string {
  // Some jobs are counted together (the two document readings are): the line then says whose call it may have been.
  const what = shared ? "Last call of this kind was served by" : "Last served by";
  return `${what} ${served.provider} · ${served.model}, ${ago(served.at)}${served.usedFallback ? " · fallback used" : ""}`;
}

// ── The chain editor (the relay's functionalities and the companions share it) ─────────────────────────────────

interface KindChoice { id: string; label: string }

/**
 * The ordered list of entries: a kind (a runner, or for a companion a provider), a model name with suggestions, and move and remove.
 * `draft` is the caller's own state; every change goes out through `onChange`. The labels read "<kindName> for entry N" and "Model for
 * entry N", which the tests and assistive technology find entries by.
 */
export function ChainEditor({ draft, onChange, choices, suggestionsFor, disabled, kindName, listId }: {
  draft: ChainEntry[]; onChange: (next: ChainEntry[]) => void; choices: KindChoice[]; suggestionsFor: (kind: string) => readonly string[];
  disabled: boolean; kindName: string; listId: string;
}) {
  const patch = (index: number, change: Partial<ChainEntry>) => onChange(draft.map((entry, i) => (i === index ? { ...entry, ...change } : entry)));
  function changeKind(index: number, runner: string) {
    onChange(draft.map((entry, i) => {
      if (i !== index) return entry;
      const previous = suggestionsFor(entry.runner);
      const carryModel = entry.model.trim() !== "" && !previous.includes(entry.model);
      return { runner, model: carryModel ? entry.model : suggestionsFor(runner)[0] ?? "" };
    }));
  }
  function move(index: number, by: -1 | 1) {
    const target = index + by;
    if (target < 0 || target >= draft.length) return;
    const next = draft.slice();
    [next[index], next[target]] = [next[target], next[index]];
    onChange(next);
  }
  return (
    <ol className="models-chain">
      {draft.map((entry, index) => {
        const n = index + 1;
        const kinds = choices.some((c) => c.id === entry.runner) ? choices : [{ id: entry.runner, label: entry.runner }, ...choices];
        const datalist = `${listId}-${index}`;
        return (
          <li key={index} className="models-entry">
            <span className="models-entry-label">{index === 0 ? "First choice" : `Fallback ${index}`}</span>
            <select aria-label={`${kindName} for entry ${n}`} value={entry.runner} disabled={disabled} onChange={(event) => changeKind(index, event.target.value)}>
              {kinds.map((kind) => <option key={kind.id} value={kind.id}>{kind.label}</option>)}
            </select>
            <input
              aria-label={`Model for entry ${n}`} list={datalist} value={entry.model} disabled={disabled} spellCheck={false} autoCapitalize="off" autoComplete="off"
              placeholder="Model name" onChange={(event) => patch(index, { model: event.target.value })}
            />
            <datalist id={datalist}>{suggestionsFor(entry.runner).map((model) => <option key={model} value={model} />)}</datalist>
            <span className="models-entry-actions">
              <button className="icon-button" type="button" aria-label={`Move entry ${n} up`} disabled={disabled || index === 0} onClick={() => move(index, -1)}>↑</button>
              <button className="icon-button" type="button" aria-label={`Move entry ${n} down`} disabled={disabled || index === draft.length - 1} onClick={() => move(index, 1)}>↓</button>
              <button className="icon-button" type="button" aria-label={`Remove entry ${n}`} disabled={disabled || draft.length === 1} onClick={() => onChange(draft.filter((_, i) => i !== index))}>✕</button>
            </span>
          </li>
        );
      })}
    </ol>
  );
}

function FunctionRow({ fn, catalog, onChange }: { fn: ModelFunction; catalog: ModelFunctions; onChange: (next: ModelFunction) => void }) {
  const titleId = useId();
  const listId = useId();
  const serverChain = fn.chain ?? [];
  const serverKey = JSON.stringify(serverChain);
  const [draft, setDraft] = useState<ChainEntry[]>(serverChain);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<Message | null>(null);
  useEffect(() => { setDraft(JSON.parse(serverKey) as ChainEntry[]); }, [serverKey]);

  const runnerById = (id: string): ModelRunner | undefined => catalog.runners.find((runner) => runner.id === id);
  const suggestions = (id: string) => runnerById(id)?.suggestions ?? [];
  const dirty = !sameChain(tidy(draft), serverChain);
  const complete = draft.length > 0 && draft.every((entry) => entry.model.trim() !== "");
  // A row that is set somewhere else is not "unknown" in any alarming sense: say where it lives, neutrally.
  const pill = !fn.editable && !fn.chain ? { text: "Set elsewhere", tone: "neutral" as const } : sourcePill(fn.source);
  const chain = chainText(fn.chain);
  // A functionality may allow fewer entries than the page's general limit (the group judge waits for one fallback only).
  const limit = fn.maxChain ?? catalog.maxChain;

  function add() {
    const runner = fn.allowedRunners[0] ?? "";
    setDraft((d) => (d.length >= limit ? d : [...d, { runner, model: suggestions(runner)[0] ?? "" }]));
  }
  function useRecommended() {
    const seen = new Set<string>();
    const picked = catalog.recommended
      .filter((entry) => fn.allowedRunners.includes(entry.runner))
      .filter((entry) => { const key = `${entry.runner}\u0000${entry.model}`; if (seen.has(key)) return false; seen.add(key); return true; })
      .slice(0, limit);
    setDraft(picked);
    setMessage(null);
  }

  async function run(action: () => Promise<{ function: ModelFunction }>, done: string) {
    setBusy(true);
    setMessage(null);
    try {
      const result = await action();
      onChange(result.function);
      setMessage({ kind: "ok", text: done });
    } catch (failure) {
      setMessage({ kind: "error", text: describeModelsError(failure) });
    } finally {
      setBusy(false);
    }
  }

  const recommendedChoices = catalog.recommended.filter((entry) => fn.allowedRunners.includes(entry.runner));

  return (
    <section className="models-fn" aria-labelledby={titleId}>
      <div className="models-card-head">
        <h4 id={titleId}>{fn.label}</h4>
        <span className="models-pills">
          {fn.editable && dirty ? <span className="pill pill-warn">Unsaved</span> : null}
          <span className={`pill pill-${pill.tone}`}>{pill.text}</span>
        </span>
      </div>
      <p className="subtle">{fn.description}</p>
      {fn.warning ? <p className="notice" role="note">{fn.warning}</p> : null}

      {!fn.editable ? (
        <dl className="models-facts">
          {chain && <div><dt>Model</dt><dd>{chain}</dd></div>}
          {fn.where ? <div><dt>Set in</dt><dd>{fn.where}</dd></div> : null}
        </dl>
      ) : (
        <>
          <ChainEditor
            draft={draft} onChange={setDraft} choices={fn.allowedRunners.map((id) => ({ id, label: runnerById(id)?.label ?? id }))}
            suggestionsFor={suggestions} disabled={busy} kindName="Runner" listId={listId}
          />
          {draft.length === 0 ? <p className="subtle">No model is set for this yet.</p> : null}
          <div className="button-row">
            {draft.length < limit ? <button className="button button-quiet" type="button" disabled={busy} onClick={add}>{draft.length === 0 ? "+ Add model" : "+ Add fallback"}</button> : null}
            <button className="button button-quiet" type="button" disabled={busy || recommendedChoices.length === 0} onClick={useRecommended}>Use recommended chain</button>
            <button className="button" type="button" disabled={busy || !dirty || !complete} onClick={() => void run(() => modelsApi.saveChain(fn.task, tidy(draft)), "Saved. The relay uses it within 30 seconds.")}>Save</button>
            {fn.source === "saved" ? <button className="button button-quiet" type="button" disabled={busy} onClick={() => void run(() => modelsApi.clearChain(fn.task), "Back to the environment's default.")}>Back to default</button> : null}
          </div>
          <p className="subtle">The first entry is tried first. The next one is tried only when the one before it has hit a usage limit.</p>
        </>
      )}
      {fn.lastServed ? <p className="subtle">{lastServedText(fn.lastServed, fn.lastServedShared === true)}</p> : null}
      <MessageLine message={message} />
    </section>
  );
}

function FunctionsSection({ data }: { data: ModelFunctions }) {
  const queryClient = useQueryClient();
  const replace = (next: ModelFunction) =>
    queryClient.setQueryData<ModelFunctions>(FUNCTIONS_KEY, (old) => (old ? { ...old, functions: old.functions.map((f) => (f.task === next.task ? next : f)) } : old));
  return (
    <section aria-labelledby="models-functions-title">
      <h2 id="models-functions-title">Functionalities</h2>
      <p className="subtle">Every place a model is chosen. A chain is tried in order; a saved one replaces the environment's default for that row.</p>
      {GROUPS.map((group) => {
        const rows = data.functions.filter((f) => f.group === group.id);
        if (rows.length === 0) return null;
        return (
          <div key={group.id} className="models-group">
            <h3>{group.title}</h3>
            <p className="subtle">{group.blurb}</p>
            <div className="models-list">{rows.map((fn) => <FunctionRow key={fn.task} fn={fn} catalog={data} onChange={replace} />)}</div>
          </div>
        );
      })}
    </section>
  );
}

// ── A chain per trip and per account ─────────────────────────────────────────

/** Removes a chain from the list itself: for a retired trip or a deleted account, whose page may not open but whose chain still counts toward the limit. */
function RemoveScoped({ row }: { row: BindingList["bindings"][number] }) {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<Message | null>(null);
  async function remove() {
    setBusy(true);
    setMessage(null);
    try {
      await modelsApi.clearBinding(row.scope, row.id, row.task);
      await queryClient.invalidateQueries({ queryKey: ["owner-bindings"] });
    } catch (failure) {
      setMessage({ kind: "error", text: describeModelsError(failure) });
      setBusy(false);
    }
  }
  return (
    <>
      <button className="button button-quiet" type="button" disabled={busy} onClick={() => void remove()}>Remove</button>
      <MessageLine message={message} />
    </>
  );
}

function ScopedListSection({ data }: { data: BindingList }) {
  const rows = data.bindings;
  return (
    <section aria-labelledby="models-scoped-title">
      <h2 id="models-scoped-title">Per trip and per account</h2>
      <p className="subtle">
        A chain saved for one trip or one person is used for them in place of the chain under Functionalities. Open the trip or the account to change it.
      </p>
      {rows.length === 0 ? <p>No trip or account has a chain of its own. Every call uses the chains above.</p> : (
        <table>
          <thead><tr><th>Trip or account</th><th>Functionality</th><th>Chain</th><th>Saved</th><th /></tr></thead>
          <tbody>
            {rows.map((row) => {
              // A person who is gone has no page; a retired trip still has one, where its chain can be removed.
              const linked = row.scope === "trip" || row.live;
              const text = `${row.scope === "trip" ? "Trip:" : "Person:"} ${row.label}`;
              return (
                <tr key={`${row.scope}/${row.id}/${row.task}`}>
                  <td>{linked ? <Link to={row.scope === "trip" ? `/owner/trips/${row.id}` : `/owner/accounts/${row.id}`}>{text}</Link> : text}{row.live ? null : <span className="subtle"> (no longer active)</span>}</td>
                  <td>{row.taskLabel}</td>
                  <td>{chainText(row.chain)}</td>
                  <td>{stamp(row.changedAt)}</td>
                  <td style={{ whiteSpace: "nowrap" }}>{row.live ? null : <RemoveScoped row={row} />}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      <p className="subtle">{rows.length} of {data.limit} used.</p>
    </section>
  );
}

// ── Companions ───────────────────────────────────────────────────────────────

const stateWords: Record<CompanionState, { text: string; tone: "ok" | "warn" | "neutral" }> = {
  matches: { text: "Matches", tone: "ok" },
  pending: { text: "Pending", tone: "warn" },
  written_restart_waiting: { text: "Written, restart waiting", tone: "warn" },
  refused_edited: { text: "Refused: edited profile", tone: "warn" },
  refused_unknown_provenance: { text: "Refused: profile of unknown origin", tone: "warn" },
  refused_provider_not_signed_in: { text: "Refused: provider not signed in on the host", tone: "warn" },
  refused_invalid: { text: "Refused: the saved chain is not valid", tone: "warn" },
  failed: { text: "Delivery failed", tone: "warn" },
  not_read: { text: "Not read", tone: "warn" },
  nothing_wanted: { text: "No chain saved", tone: "neutral" },
};
const stateHelp: Partial<Record<CompanionState, string>> = {
  pending: "It runs something else and the saved chain has not been delivered yet.",
  written_restart_waiting: "The saved chain is in its profile, but the companion was not restarted because a turn was in progress, so it is not in force yet.",
  refused_edited: "Its profile was changed by hand, so the rollout left it alone. Deliver with the overwrite option, or leave it.",
  refused_unknown_provenance: "Its profile was not built by Kinerary, so the rollout left it alone.",
  refused_provider_not_signed_in: "A provider in the saved chain is not signed in on the companion host.",
  refused_invalid: "The saved chain is not valid. Save a valid one or remove it.",
  failed: "The last delivery to this companion failed.",
};
const notReadWords: Record<string, string> = {
  absent: "its profile is not on the companion host", refused: "the host would not read it", unsupported: "the host is too old to read it",
  unreadable: "its profile could not be read", not_checked: "it has not been checked yet", saved_chain_invalid: "the saved chain is not valid",
};
/** A provider the owner can save has a name; one a profile merely holds is shown as it is written there. */
const providerNames: Record<string, string> = { anthropic: "Anthropic", "openai-codex": "OpenAI Codex", openrouter: "OpenRouter" };
const entryText = (entry: CompanionEntry) => `${entry.model} (${providerNames[entry.provider] ?? entry.provider})`;
const companionChainText = (chain: CompanionEntry[] | null) => (chain && chain.length > 0 ? chain.map(entryText).join(" → ") : null);
const toDraft = (entries: CompanionEntry[]): ChainEntry[] => entries.map((entry) => ({ runner: entry.provider, model: entry.model }));
const fromDraft = (entries: ChainEntry[]): CompanionEntry[] => entries.map((entry) => ({ provider: entry.runner, model: entry.model.trim() }));

function CompanionTripLine({ trip }: { trip: CompanionTrip }) {
  const word = stateWords[trip.state];
  const chain = companionChainText(trip.chain);
  const delegation = trip.delegation ? entryText(trip.delegation) : null;
  // Written and not restarted: the profile holds the chain, the companion does not run it yet.
  const verb = trip.state === "written_restart_waiting" ? "Its profile holds" : "Runs";
  return (
    <li className="models-companion">
      <div className="models-card-head">
        <h4>{trip.tripName}</h4>
        <span className={`pill pill-${word.tone}`}>{word.text}</span>
      </div>
      <p>{chain ? <>{verb} {chain}{delegation ? <>. Delegated work: {delegation}</> : null}.</> : <span className="subtle">What it runs is not known.</span>}</p>
      <p className="subtle">
        {trip.readAt ? `Checked ${ago(trip.readAt)}.` : "Not checked yet."}
        {!chain && trip.reason && notReadWords[trip.reason] ? ` Not read because ${notReadWords[trip.reason]}.` : ""}
        {stateHelp[trip.state] ? ` ${stateHelp[trip.state]}` : ""}
      </p>
    </li>
  );
}

function CompanionsSection({ data }: { data: CompanionModels }) {
  const queryClient = useQueryClient();
  const listId = useId();
  const delegationListId = useId();
  const saved = data.desired;
  const savedKey = JSON.stringify(saved);
  const [draft, setDraft] = useState<ChainEntry[]>(saved ? toDraft(saved.chain) : []);
  const [delegation, setDelegation] = useState<ChainEntry | null>(saved?.delegation ? toDraft([saved.delegation])[0]! : null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<Message | null>(null);
  useEffect(() => {
    const next = JSON.parse(savedKey) as CompanionModels["desired"];
    setDraft(next ? toDraft(next.chain) : []);
    setDelegation(next?.delegation ? toDraft([next.delegation])[0]! : null);
  }, [savedKey]);

  const choices = data.providers.map((provider) => ({ id: provider.id, label: provider.label }));
  const suggestionsFor = (provider: string) => [...new Set(data.recommended.filter((entry) => entry.provider === provider).map((entry) => entry.model))];
  const dirty = JSON.stringify({ chain: fromDraft(draft), delegation: delegation ? fromDraft([delegation])[0] : null })
    !== JSON.stringify({ chain: saved ? saved.chain : [], delegation: saved?.delegation ?? null });
  const complete = draft.length > 0 && draft.every((entry) => entry.model.trim() !== "") && (delegation === null || delegation.model.trim() !== "");
  const limit = 4;
  const firstProvider = choices[0]?.id ?? "";
  // A new row never repeats one already in the chain (the server refuses a duplicate): the first suggestion not in use, or an empty model to fill in.
  const nextEntry = (current: ChainEntry[]): ChainEntry => {
    for (const choice of choices) {
      for (const model of suggestionsFor(choice.id)) {
        if (!current.some((entry) => entry.runner === choice.id && entry.model.trim() === model)) return { runner: choice.id, model };
      }
    }
    return { runner: firstProvider, model: "" };
  };
  const repeated = new Set(fromDraft(draft).map((entry) => `${entry.provider}\n${entry.model}`)).size !== draft.length;

  async function run(action: () => Promise<CompanionModels>, done: string) {
    setBusy(true);
    setMessage(null);
    try {
      queryClient.setQueryData<CompanionModels>(COMPANIONS_KEY, await action());
      setMessage({ kind: "ok", text: done });
    } catch (failure) {
      setMessage({ kind: "error", text: describeModelsError(failure) });
    } finally {
      setBusy(false);
    }
  }

  const live = data.trips.length;
  return (
    <section aria-labelledby="models-companions-title">
      <h2 id="models-companions-title">Companions</h2>
      <p className="subtle">
        One model chain for every trip's companion. Saving it here changes nothing by itself: it is delivered to each companion by the
        companion step of a rollout, one trip at a time, and takes effect when that companion restarts. With nothing saved, companions keep what they run.
      </p>
      {data.desiredProblem ? <p className="notice" role="alert">The chain saved in the database is not valid, so nothing can be delivered. Save a valid chain or remove it.</p> : null}
      <div className="models-fn">
        <div className="models-card-head">
          <h3>Saved chain</h3>
          <span className="models-pills">
            {dirty ? <span className="pill pill-warn">Unsaved</span> : null}
            <span className={`pill pill-${saved ? "ok" : "neutral"}`}>{saved ? "Saved" : "Nothing saved"}</span>
          </span>
        </div>
        <ChainEditor draft={draft} onChange={setDraft} choices={choices} suggestionsFor={suggestionsFor} disabled={busy} kindName="Provider" listId={listId} />
        {draft.length === 0 ? <p className="subtle">No chain is saved. Companions keep the model they run now.</p> : null}
        <div className="button-row">
          {draft.length < limit ? (
            <button className="button button-quiet" type="button" disabled={busy} onClick={() => setDraft((d) => [...d, nextEntry(d)])}>
              {draft.length === 0 ? "+ Add model" : "+ Add fallback"}
            </button>
          ) : null}
          <button className="button button-quiet" type="button" disabled={busy || data.recommended.length === 0} onClick={() => { setDraft(toDraft(data.recommended)); setMessage(null); }}>Use the recommended chain</button>
        </div>
        <h4>Delegated work</h4>
        <p className="subtle">Longer jobs the companion hands to a second model. Leave it unset to keep each companion's own.</p>
        {delegation ? (
          <div className="models-entry models-entry-delegation">
            <select aria-label="Delegation provider" value={delegation.runner} disabled={busy} onChange={(event) => setDelegation({ runner: event.target.value, model: suggestionsFor(event.target.value)[0] ?? delegation.model })}>
              {choices.map((choice) => <option key={choice.id} value={choice.id}>{choice.label}</option>)}
            </select>
            <input
              aria-label="Delegation model" list={delegationListId} value={delegation.model} disabled={busy} spellCheck={false} autoCapitalize="off" autoComplete="off"
              placeholder="Model name" onChange={(event) => setDelegation({ ...delegation, model: event.target.value })}
            />
            <datalist id={delegationListId}>{suggestionsFor(delegation.runner).map((model) => <option key={model} value={model} />)}</datalist>
            <button className="button button-quiet" type="button" disabled={busy} onClick={() => setDelegation(null)}>No delegation model</button>
          </div>
        ) : (
          <div className="button-row">
            <button className="button button-quiet" type="button" disabled={busy} onClick={() => setDelegation({ runner: firstProvider, model: suggestionsFor(firstProvider)[0] ?? "" })}>+ Set a delegation model</button>
          </div>
        )}
        <div className="button-row">
          <button
            className="button" type="button" disabled={busy || !dirty || !complete || repeated}
            onClick={() => void run(() => modelsApi.saveCompanions({ chain: fromDraft(draft), delegation: delegation ? fromDraft([delegation])[0]! : null }), "Saved. Nothing was restarted: the rollout's companion step delivers it.")}
          >Save</button>
          {saved ? <button className="button button-quiet" type="button" disabled={busy} onClick={() => void run(modelsApi.clearCompanions, "Removed. Companions keep what they run.")}>Remove</button> : null}
        </div>
        <p className="subtle">The first entry is tried first. A provider must be signed in on the companion host before its chain can be delivered.</p>
        <MessageLine message={message} />
      </div>

      <h3 className="models-companions-heading">What each companion runs</h3>
      {saved ? (
        <p role="status">
          {data.pending === 0 ? "Every companion runs the saved chain." : `${data.pending} of ${live} ${live === 1 ? "companion is" : "companions are"} not on the saved chain yet.`}{" "}
          <span className="subtle">They are updated by the rollout's companion step, one trip at a time. Nothing here restarts a companion.</span>
        </p>
      ) : <p className="subtle">Nothing is saved, so nothing is waiting. What each companion runs is read from its profile every few minutes.</p>}
      {live === 0 ? <p className="subtle">No live trip has a companion yet.</p> : (
        <ul className="models-list">{data.trips.map((trip) => <CompanionTripLine key={trip.tripId} trip={trip} />)}</ul>
      )}
      {data.unassigned > 0 ? <p className="subtle">{data.unassigned} {data.unassigned === 1 ? "companion belongs" : "companions belong"} to no single live trip and {data.unassigned === 1 ? "is" : "are"} not listed.</p> : null}
    </section>
  );
}

// ── Page ─────────────────────────────────────────────────────────────────────

export default function ModelsPage() {
  const providers = useQuery({ queryKey: PROVIDERS_KEY, queryFn: modelsApi.providers });
  const functions = useQuery({ queryKey: FUNCTIONS_KEY, queryFn: modelsApi.functions });
  const companions = useQuery({ queryKey: COMPANIONS_KEY, queryFn: modelsApi.companions });
  const scoped = useQuery({ queryKey: BINDINGS_LIST_KEY, queryFn: modelsApi.bindings });
  return (
    <>
      <div className="page-title"><div><p className="eyebrow">Providers and fallback chains</p><h1>Models</h1></div></div>
      <p className="lede subtle">Connect the accounts the relay uses, then choose which model answers each job and what to fall back to.</p>
      {providers.isPending ? <p role="status">Loading providers…</p> : providers.isError ? <p className="notice" role="alert">Could not load providers.</p> : <ProvidersSection data={providers.data} />}
      {functions.isPending ? <p role="status">Loading functionalities…</p> : functions.isError ? <p className="notice" role="alert">Could not load functionalities.</p> : <FunctionsSection data={functions.data} />}
      {scoped.isPending ? <p role="status">Loading per-trip and per-account chains…</p> : scoped.isError ? <p className="notice" role="alert">Could not load the per-trip and per-account chains.</p> : <ScopedListSection data={scoped.data} />}
      {companions.isPending ? <p role="status">Loading companions…</p> : companions.isError ? <p className="notice" role="alert">Could not load companions.</p> : <CompanionsSection data={companions.data} />}
    </>
  );
}
