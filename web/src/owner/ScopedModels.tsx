import { useId, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import {
  describeChainReason, describeModelsError, modelsApi,
  type BindingScopeKind, type BindingSource, type ChainEntry, type ScopedFunction, type ScopedView,
} from "./models-api";
import { ChainEditor, chainText, MessageLine, sameChain, tidy, type Message } from "./ModelsPage";
import { plural } from "./words";

/**
 * The chain per functionality for ONE trip or ONE account (docs/specs/sprint-10/x-owner-f3-scoped-bindings.md, "Pages"), shared by the
 * account page and the trip page. Per functionality: the chain in force, where it comes from, and (where the scope can have one) Edit,
 * Save and Remove. A functionality the scope cannot have a chain for says why. The chain editor is the Models page's own.
 */

export const scopedKey = (scope: BindingScopeKind, id: string) => ["owner-bindings", scope, id];

export function useScopedModels(scope: BindingScopeKind, id: string) {
  return useQuery({ queryKey: scopedKey(scope, id), queryFn: () => modelsApi.scopedModels(scope, id), retry: false });
}

const SOURCE: Record<BindingSource, { text: string; tone: "ok" | "neutral" | "off" }> = {
  account: { text: "This person's own", tone: "ok" },
  trip: { text: "This trip's own", tone: "ok" },
  global: { text: "From the Models page", tone: "neutral" },
  environment: { text: "Environment default", tone: "neutral" },
  none: { text: "Not set", tone: "off" },
  unknown: { text: "Not known", tone: "off" },
};
const BELOW: Record<BindingSource, string> = {
  account: "", trip: "",
  global: "the chain saved on the Models page", environment: "the environment's default", none: "", unknown: "",
};

const stamp = (value: string | null) => (value ? new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "");

function ScopedRow({ scope, id, fn, view }: { scope: BindingScopeKind; id: string; fn: ScopedFunction; view: ScopedView }) {
  const queryClient = useQueryClient();
  const titleId = useId();
  const listId = useId();
  const [draft, setDraft] = useState<ChainEntry[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<Message | null>(null);
  const who = scope === "trip" ? "this trip" : "this person";
  // A functionality that is never set here and has no chain to show (the companions, the agents) is set somewhere else: not a fault.
  const pill = !fn.editable && !fn.chain ? { text: "Set elsewhere", tone: "neutral" as const } : SOURCE[fn.source];
  const runnerLabel = (runner: string) => view.runners.find((r) => r.id === runner)?.label ?? runner;
  const chain = fn.chain && fn.chain.length > 0 ? fn.chain.map((entry) => `${runnerLabel(entry.runner)} · ${entry.model}`).join(" → ") : null;
  const suggestions = (runner: string) => view.runners.find((r) => r.id === runner)?.suggestions ?? [];
  const choices = fn.allowedRunners.map((runner) => ({ id: runner, label: runnerLabel(runner) }));

  // A new entry never repeats one in the chain (the server refuses a repeat): the first suggestion not in use, else a blank to fill in.
  const nextEntry = (current: ChainEntry[]): ChainEntry => {
    for (const runner of fn.allowedRunners) {
      for (const model of suggestions(runner)) {
        if (!current.some((entry) => entry.runner === runner && entry.model.trim() === model)) return { runner, model };
      }
    }
    return { runner: fn.allowedRunners[0] ?? "", model: "" };
  };
  const editing = draft !== null;
  const entries = draft ?? [];
  const complete = entries.length > 0 && entries.every((entry) => entry.model.trim() !== "");
  const repeated = new Set(tidy(entries).map((entry) => `${entry.runner}\n${entry.model}`)).size !== entries.length;
  // Against the chain in force, not against "no chain": opening the editor and saving untouched would otherwise pin the inherited chain to this scope
  // without anyone having chosen it, and the scope would stop following the global one.
  const dirty = editing && !sameChain(tidy(entries), fn.own ?? fn.chain ?? []);

  function edit() {
    const start = (fn.own ?? fn.chain ?? []).map((entry) => ({ runner: entry.runner, model: entry.model }));
    setMessage(null);
    setDraft(start.length > 0 ? start : [nextEntry([])]);
  }
  function useRecommended() {
    const seen = new Set<string>();
    setDraft(view.recommended
      .filter((entry) => fn.allowedRunners.includes(entry.runner))
      .filter((entry) => { const key = `${entry.runner}\u0000${entry.model}`; if (seen.has(key)) return false; seen.add(key); return true; })
      .slice(0, fn.maxChain));
    setMessage(null);
  }

  async function save() {
    if (!draft) return;
    setBusy(true);
    setMessage(null);
    try {
      const result = await modelsApi.saveBinding(scope, id, fn.task, tidy(draft));
      queryClient.setQueryData<ScopedView>(scopedKey(scope, id), (old) => (old ? { ...old, functions: old.functions.map((f) => (f.task === fn.task ? result.function : f)) } : old));
      void queryClient.invalidateQueries({ queryKey: ["owner-bindings"] });
      setDraft(null);
      setMessage({ kind: "ok", text: `Saved. The relay uses it for ${who} within 30 seconds, when every model in it can be reached.` });
    } catch (failure) {
      setMessage({ kind: "error", text: describeModelsError(failure) });
    } finally {
      setBusy(false);
    }
  }
  async function remove() {
    setBusy(true);
    setMessage(null);
    try {
      await modelsApi.clearBinding(scope, id, fn.task);
      await queryClient.invalidateQueries({ queryKey: ["owner-bindings"] });
      setDraft(null);
      setMessage({ kind: "ok", text: `Removed. Calls for ${who} go back to the next chain down.` });
    } catch (failure) {
      setMessage({ kind: "error", text: describeModelsError(failure) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="models-fn" aria-labelledby={titleId}>
      <div className="models-card-head">
        <h4 id={titleId}>{fn.label}</h4>
        <span className="models-pills">
          {dirty ? <span className="pill pill-warn">Unsaved</span> : null}
          <span className={`pill pill-${pill.tone}`}>{pill.text}</span>
        </span>
      </div>
      <p className="subtle">{fn.description}</p>
      {fn.note ? <p className="subtle">{fn.note}</p> : null}
      {!fn.editable && fn.reason && !view.retired ? <p className="subtle">{fn.reason}</p> : null}
      {!editing ? (
        chain ? (
          <p>
            {fn.own ? `${scope === "trip" ? "This trip's" : "This person's"} own chain: ` : "In use: "}{chain}
            {fn.own === null && BELOW[fn.source] ? <span className="subtle"> (from {BELOW[fn.source]})</span> : null}
          </p>
        ) : fn.editable ? <p className="subtle">No chain is set for this.</p> : null
      ) : (
        <>
          <ChainEditor draft={entries} onChange={setDraft} choices={choices} suggestionsFor={suggestions} disabled={busy} kindName="Runner" listId={listId} />
          {repeated ? <p className="notice" role="note">{describeChainReason("duplicate_entry")}</p> : null}
          <div className="button-row">
            {entries.length < fn.maxChain ? <button className="button button-quiet" type="button" disabled={busy} onClick={() => setDraft([...entries, nextEntry(entries)])}>+ Add fallback</button> : null}
            <button className="button button-quiet" type="button" disabled={busy} onClick={useRecommended}>Use recommended chain</button>
            <button className="button" type="button" disabled={busy || !dirty || !complete || repeated} onClick={() => void save()}>Save</button>
            <button className="button button-quiet" type="button" disabled={busy} onClick={() => { setDraft(null); setMessage(null); }}>Cancel</button>
          </div>
          <p className="subtle">The first entry is tried first. The next one is tried only when the one before it has hit a usage limit.</p>
        </>
      )}
      {!editing && (fn.editable || fn.own) ? (
        <div className="button-row">
          {fn.editable ? <button className="button button-quiet" type="button" disabled={busy} onClick={edit}>Edit</button> : null}
          {fn.own ? <button className="button button-quiet" type="button" disabled={busy} onClick={() => void remove()}>Remove</button> : null}
        </div>
      ) : null}
      {fn.own && fn.changedAt && !editing ? <p className="subtle">Saved {stamp(fn.changedAt)}.</p> : null}
      <MessageLine message={message} />
    </section>
  );
}

/** "10 functionalities, all on the shared chains" or "10 functionalities, 2 with this trip's own chain": what the closed list holds. */
function chainsSummary(functions: ReadonlyArray<{ own: unknown }>, scope: BindingScopeKind): string {
  const own = functions.filter((fn) => fn.own).length;
  const count = plural(functions.length, "functionality", "functionalities");
  return own === 0 ? `${count}, all on the shared chains` : `${count}, ${own} with ${scope === "trip" ? "this trip's" : "this person's"} own chain`;
}

export function ScopedModels({ scope, id }: { scope: BindingScopeKind; id: string }) {
  const view = useScopedModels(scope, id);
  const data = view.data;
  const who = scope === "trip" ? "this trip" : "this person";
  return (
    <section aria-labelledby={`scoped-models-${scope}`}>
      <h2 id={`scoped-models-${scope}`}>Models</h2>
      <p className="subtle">
        {scope === "trip"
          ? "A chain saved here is used for this trip in place of the one on the Models page. A chain saved for one person wins over it for that person."
          : "A chain saved here is used for this person on every trip, in place of the trip's chain and the one on the Models page."}
        {" "}If a model in a saved chain cannot be reached (its provider is not connected), the chain is skipped and the next one in that order is used.
      </p>
      {view.isPending ? <p role="status">Loading models…</p> : null}
      {view.isError ? <p className="notice" role="alert">Could not load the models for {who}.</p> : null}
      {data ? (
        <>
          {data.retired ? <p className="notice" role="note">{scope === "trip" ? "This trip was retired." : "This account was deleted."} Chains it still has can be removed, and none can be added.</p> : null}
          <details className="alerts-card ops-details">
          <summary>{chainsSummary(data.functions, scope)}</summary>
          <div className="alerts-body">
          <div className="models-list">
            {data.functions.filter((fn) => fn.editable || fn.own).map((fn) => <ScopedRow key={fn.task} scope={scope} id={id} fn={fn} view={data} />)}
          </div>
          {data.functions.some((fn) => !fn.editable && !fn.own) ? (
            <>
              <h3 className="models-companions-heading">Not set per {scope === "trip" ? "trip" : "person"}</h3>
              <div className="models-list">
                {data.functions.filter((fn) => !fn.editable && !fn.own).map((fn) => <ScopedRow key={fn.task} scope={scope} id={id} fn={fn} view={data} />)}
              </div>
            </>
          ) : null}
          </div>
          </details>
          {scope === "account" && data.trips && data.trips.length > 0 ? (
            <>
              <h3 className="models-companions-heading">Trips with a chain of their own</h3>
              <p className="subtle">These trips have their own chain. It is used for this person on that trip unless this person has their own chain above.</p>
              <ul className="models-list">
                {data.trips.map((trip) => (
                  <li key={`${trip.tripId}/${trip.task}`} className="models-companion">
                    <p><Link to={`/owner/trips/${trip.tripId}`}>{trip.label}</Link>: {trip.taskLabel}, {chainText(trip.chain)}</p>
                  </li>
                ))}
              </ul>
            </>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
