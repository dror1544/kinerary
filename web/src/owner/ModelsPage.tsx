import { useEffect, useId, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  describeModelsError, errorCode, modelsApi,
  type ChainEntry, type CredentialSource, type FunctionGroup, type ModelFunction, type ModelFunctions, type ModelProvider, type ModelProviders,
  type ModelRunner, type ProviderTestDetail,
} from "./models-api";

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

const GROUPS: Array<{ id: FunctionGroup; title: string; blurb: string }> = [
  { id: "relay", title: "Relay", blurb: "Model calls the relay makes while a trip is being set up and chatted about. A saved chain reaches the relay within 30 seconds, with no restart." },
  { id: "control_plane", title: "Control plane", blurb: "Model calls the control plane makes. Set in the deployment, shown here." },
  { id: "agents", title: "Companions and agents", blurb: "Each companion keeps its own model settings. Shown here so you can see what each one uses." },
];

const stamp = (value: string | null) => (value ? new Date(value).toLocaleString() : "");

function ago(value: string): string {
  const minutes = Math.max(0, Math.round((Date.now() - new Date(value).getTime()) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} days ago`;
}

const sourceWords: Record<CredentialSource, string> = { saved: "Saved here", environment: "From the environment", none: "Not set", unknown: "Not known" };
const sameChain = (a: ChainEntry[], b: ChainEntry[]) => JSON.stringify(a) === JSON.stringify(b);
const tidy = (chain: ChainEntry[]) => chain.map((entry) => ({ runner: entry.runner, model: entry.model.trim() }));

type Message = { kind: "ok" | "error"; text: string };
function MessageLine({ message }: { message: Message | null }) {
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

function ProviderCard({ provider, storeReady, onChange }: { provider: ModelProvider; storeReady: boolean; onChange: (next: ModelProvider) => void }) {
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
  return (
    <section aria-labelledby="models-providers-title">
      <h2 id="models-providers-title">Providers</h2>
      <p className="subtle">The accounts the relay signs in to. A value saved here is used instead of the environment's, and is never shown again.</p>
      {!storeReady ? <p className="notice" role="note">This deployment has no credential key configured, so keys and tokens cannot be saved here. The environment's values keep working.</p> : null}
      <div className="models-grid">
        {data.providers.map((provider) => <ProviderCard key={provider.id} provider={provider} storeReady={storeReady} onChange={replace} />)}
      </div>
    </section>
  );
}

// ── Functionalities ──────────────────────────────────────────────────────────

const chainText = (chain: ChainEntry[] | null) => (chain && chain.length > 0 ? chain.map((entry) => `${entry.runner} · ${entry.model}`).join(" → ") : null);
const sourcePill = (source: CredentialSource): { text: string; tone: "ok" | "neutral" | "off" } =>
  source === "saved" ? { text: "Saved here", tone: "ok" } : source === "environment" ? { text: "Environment default", tone: "neutral" } : { text: source === "none" ? "Not set" : "Not known", tone: "off" };

function lastServedText(served: NonNullable<ModelFunction["lastServed"]>, shared = false): string {
  // Some jobs are counted together (the two document readings are): the line then says whose call it may have been.
  const what = shared ? "Last call of this kind was served by" : "Last served by";
  return `${what} ${served.provider} · ${served.model}, ${ago(served.at)}${served.usedFallback ? " · fallback used" : ""}`;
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

  const patch = (index: number, change: Partial<ChainEntry>) => setDraft((d) => d.map((entry, i) => (i === index ? { ...entry, ...change } : entry)));
  function changeRunner(index: number, runner: string) {
    setDraft((d) => d.map((entry, i) => {
      if (i !== index) return entry;
      const previous = suggestions(entry.runner);
      const carryModel = entry.model.trim() !== "" && !previous.includes(entry.model);
      return { runner, model: carryModel ? entry.model : suggestions(runner)[0] ?? "" };
    }));
  }
  function add() {
    const runner = fn.allowedRunners[0] ?? "";
    setDraft((d) => (d.length >= limit ? d : [...d, { runner, model: suggestions(runner)[0] ?? "" }]));
  }
  function move(index: number, by: -1 | 1) {
    setDraft((d) => {
      const target = index + by;
      if (target < 0 || target >= d.length) return d;
      const next = d.slice();
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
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
          <ol className="models-chain">
            {draft.map((entry, index) => {
              const n = index + 1;
              const runners = fn.allowedRunners.includes(entry.runner) ? fn.allowedRunners : [entry.runner, ...fn.allowedRunners];
              const datalist = `${listId}-${index}`;
              return (
                <li key={index} className="models-entry">
                  <span className="models-entry-label">{index === 0 ? "First choice" : `Fallback ${index}`}</span>
                  <select aria-label={`Runner for entry ${n}`} value={entry.runner} disabled={busy} onChange={(event) => changeRunner(index, event.target.value)}>
                    {runners.map((id) => <option key={id} value={id}>{runnerById(id)?.label ?? id}</option>)}
                  </select>
                  <input
                    aria-label={`Model for entry ${n}`} list={datalist} value={entry.model} disabled={busy} spellCheck={false} autoCapitalize="off" autoComplete="off"
                    placeholder="Model name" onChange={(event) => patch(index, { model: event.target.value })}
                  />
                  <datalist id={datalist}>{suggestions(entry.runner).map((model) => <option key={model} value={model} />)}</datalist>
                  <span className="models-entry-actions">
                    <button className="icon-button" type="button" aria-label={`Move entry ${n} up`} disabled={busy || index === 0} onClick={() => move(index, -1)}>↑</button>
                    <button className="icon-button" type="button" aria-label={`Move entry ${n} down`} disabled={busy || index === draft.length - 1} onClick={() => move(index, 1)}>↓</button>
                    <button className="icon-button" type="button" aria-label={`Remove entry ${n}`} disabled={busy || draft.length === 1} onClick={() => setDraft((d) => d.filter((_, i) => i !== index))}>✕</button>
                  </span>
                </li>
              );
            })}
          </ol>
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

// ── Page ─────────────────────────────────────────────────────────────────────

export default function ModelsPage() {
  const providers = useQuery({ queryKey: PROVIDERS_KEY, queryFn: modelsApi.providers });
  const functions = useQuery({ queryKey: FUNCTIONS_KEY, queryFn: modelsApi.functions });
  return (
    <>
      <div className="page-title"><div><p className="eyebrow">Providers and fallback chains</p><h1>Models</h1></div></div>
      <p className="lede subtle">Connect the accounts the relay uses, then choose which model answers each job and what to fall back to.</p>
      {providers.isPending ? <p role="status">Loading providers…</p> : providers.isError ? <p className="notice" role="alert">Could not load providers.</p> : <ProvidersSection data={providers.data} />}
      {functions.isPending ? <p role="status">Loading functionalities…</p> : functions.isError ? <p className="notice" role="alert">Could not load functionalities.</p> : <FunctionsSection data={functions.data} />}
    </>
  );
}
