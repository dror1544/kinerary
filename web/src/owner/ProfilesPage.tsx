import { Fragment, useId, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ChainEntry } from "./models-api";
import { ChainEditor, MessageLine, tidy, type Message } from "./ModelsPage";
import { draftOf, EnforcementBanner, EventsTable, LimitEditorList, limitLine, limitOf, limitsProblem, type DraftLimit } from "./StrategyParts";
import {
  ASSUMED_PRICE_HELP, ASSUMED_PRICE_LABEL, chainWithLabels, describeStrategyError, formatAmount, PROFILES_KEY, strategyApi, TIME_NOTE,
  type Profile, type ProfileInput, type ProfilesView, type StrategyCatalogue,
} from "./strategy-api";

/**
 * Profiles (docs/specs/sprint-10/x-owner-f4-strategy-profiles.md, "Pages"): the named bundles of a model chain per functionality and usage
 * limits, which the owner applies to accounts one by one or sets as the default. The list, the editor, which one is the default, how many
 * accounts use each, and the limits reached lately. The server decides what is valid; the form only stops sending what it would refuse.
 */

interface Draft { name: string; ceiling: string; chains: Record<string, ChainEntry[]>; limits: DraftLimit[] }

const emptyDraft = (): Draft => ({ name: "", ceiling: "", chains: {}, limits: [] });
const draftOfProfile = (profile: Profile): Draft => ({
  name: profile.name,
  ceiling: profile.unpricedUsdPerMillion === null ? "" : String(profile.unpricedUsdPerMillion),
  chains: Object.fromEntries(Object.entries(profile.chains).map(([task, chain]) => [task, chain.map((entry) => ({ runner: entry.runner, model: entry.model }))])),
  limits: profile.limits.map(draftOf),
});

const NAME_SHAPE = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,39}$/;
const ceilingValue = (text: string): number | null => (text.trim() === "" ? null : Number(text));

/** What stops a save, in a sentence, or null. */
function draftProblems(draft: Draft, others: Profile[], editing: string | null): string | null {
  if (!NAME_SHAPE.test(draft.name.trim())) return "Give the profile a name: letters, digits, spaces and . _ - only, up to 40 characters.";
  if (others.some((profile) => profile.id !== editing && profile.name.toLowerCase() === draft.name.trim().toLowerCase())) return "Another profile already has this name.";
  const ceiling = ceilingValue(draft.ceiling);
  if (ceiling !== null && !(ceiling > 0)) return "The price to assume must be more than 0, or empty.";
  for (const chain of Object.values(draft.chains)) if (chain.some((entry) => entry.model.trim() === "")) return "Fill in every model, or remove the chain.";
  // A limit's own problem is said on its card, and again here by the card's number, because the Save button is what it holds back.
  return limitsProblem(draft.limits);
}

const inputOf = (draft: Draft, isDefault: boolean): ProfileInput => ({
  name: draft.name.trim(), isDefault, unpricedUsdPerMillion: ceilingValue(draft.ceiling),
  chains: Object.fromEntries(Object.entries(draft.chains).map(([task, chain]) => [task, tidy(chain)])),
  limits: draft.limits.map(limitOf),
});

function ChainSlot({ task, label, description, draft, onChange, catalogue, disabled }: {
  task: string; label: string; description: string; draft: ChainEntry[] | undefined; onChange: (next: ChainEntry[] | undefined) => void; catalogue: StrategyCatalogue; disabled: boolean;
}) {
  const listId = useId();
  const fn = catalogue.functions.find((f) => f.task === task);
  const allowed = fn?.allowedRunners ?? [];
  const choices = catalogue.runners.filter((runner) => allowed.includes(runner.id)).map((runner) => ({ id: runner.id, label: runner.label }));
  const suggestions = (runner: string) => catalogue.runners.find((r) => r.id === runner)?.suggestions ?? [];
  const max = fn?.maxChain ?? 4;
  const start = (): ChainEntry[] => {
    const first = choices[0];
    return first ? [{ runner: first.id, model: suggestions(first.id)[0] ?? "" }] : [];
  };
  return (
    <section role="group" aria-label={`Chain for ${label}`} className="models-companion chain-slot">
      <h4>{label}</h4>
      <p className="subtle">{description}</p>
      {draft === undefined ? (
        <>
          <p className="subtle">Not set: uses the chain from the Models page.</p>
          <div className="button-row"><button className="button button-quiet" type="button" disabled={disabled} onClick={() => onChange(start())}>Set a chain</button></div>
        </>
      ) : (
        <>
          <ChainEditor draft={draft} onChange={onChange} choices={choices} suggestionsFor={suggestions} disabled={disabled} kindName="Runner" listId={listId} />
          <div className="button-row">
            {draft.length < max ? (
              <button className="button button-quiet" type="button" disabled={disabled} onClick={() => {
                const first = choices[0];
                onChange([...draft, { runner: first?.id ?? "", model: first ? suggestions(first.id)[0] ?? "" : "" }]);
              }}>+ Add fallback</button>
            ) : null}
            <button className="button button-quiet" type="button" disabled={disabled} onClick={() => onChange(undefined)}>Remove this chain</button>
          </div>
        </>
      )}
    </section>
  );
}

function Editor({ view, profile, onDone }: { view: ProfilesView; profile: Profile | null; onDone: (message: Message | null) => void }) {
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<Draft>(profile ? draftOfProfile(profile) : emptyDraft());
  const [message, setMessage] = useState<Message | null>(null);
  const save = useMutation({
    mutationFn: () => (profile ? strategyApi.saveProfile(profile.id, inputOf(draft, profile.isDefault)) : strategyApi.createProfile(inputOf(draft, false))),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["owner-strategy"] });
      onDone({ kind: "ok", text: profile ? `Saved ${draft.name.trim()}.` : `Created ${draft.name.trim()}.` });
    },
    onError: (failure) => setMessage({ kind: "error", text: describeStrategyError(failure) }),
  });
  const problem = draftProblems(draft, view.profiles, profile?.id ?? null);
  const busy = save.isPending;
  const titleId = useId();
  return (
    <section className="compact-form profile-editor" aria-labelledby={titleId}>
      <h3 id={titleId}>{profile ? `Edit ${profile.name}` : "New profile"}</h3>
      <label>Name
        <input value={draft.name} disabled={busy} maxLength={40} onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
      </label>
      <div className="field-stack">
        <label>{ASSUMED_PRICE_LABEL}
          <input type="number" inputMode="decimal" min="0" step="any" value={draft.ceiling} disabled={busy} onChange={(event) => setDraft({ ...draft, ceiling: event.target.value })} />
        </label>
        {ceilingValue(draft.ceiling) !== null && ceilingValue(draft.ceiling)! > 0 ? <p className="field-echo subtle">{formatAmount("cost", ceilingValue(draft.ceiling)!)} per million tokens</p> : null}
        <p className="subtle">{ASSUMED_PRICE_HELP}</p>
      </div>

      <h4>Chains</h4>
      <p className="subtle">A chain per functionality is optional. A profile's chain is used for the people it is assigned to, unless a trip or a person has a chain of their own.</p>
      {view.functions.map((fn) => (
        <ChainSlot
          key={fn.task} task={fn.task} label={fn.label} description={fn.description} catalogue={view} disabled={busy} draft={draft.chains[fn.task]}
          onChange={(next) => {
            const chains = { ...draft.chains };
            if (next === undefined) delete chains[fn.task]; else chains[fn.task] = next;
            setDraft({ ...draft, chains });
          }}
        />
      ))}

      <h4>Limits</h4>
      <p className="subtle">{TIME_NOTE} A limit is checked before a call starts, and a call already running finishes.</p>
      {draft.limits.length === 0 ? <p className="subtle">No limits yet. Add one to stop or switch a chain when use passes an amount.</p> : null}
      <LimitEditorList drafts={draft.limits} onChange={(limits) => setDraft({ ...draft, limits })} catalogue={view} disabled={busy} />

      <div className="editor-actions">
        {problem ? <p className="notice notice-inline" role="note">{problem}</p> : null}
        <MessageLine message={message} />
        <div className="button-row">
          <button className="button" type="button" disabled={busy || problem !== null} onClick={() => { setMessage(null); save.mutate(); }}>{profile ? "Save" : "Create profile"}</button>
          <button className="button button-quiet" type="button" disabled={busy} onClick={() => onDone(null)}>Cancel</button>
        </div>
      </div>
    </section>
  );
}

/** What a profile sets, as sentences, without opening the editor: its limits, how many chains, and the price it assumes for a call of unknown cost. */
function ProfileDetails({ profile, view }: { profile: Profile; view: ProfilesView }) {
  const chains = view.functions.filter((fn) => (profile.chains[fn.task] ?? []).length > 0);
  return (
    <div className="profile-details-body">
      <div>
        <h4>Limits</h4>
        {profile.limits.length === 0 ? <p className="subtle">None.</p> : <ul>{profile.limits.map((limit, index) => <li key={index}>{limitLine(limit, view.runners)}</li>)}</ul>}
      </div>
      <div>
        <h4>Chains</h4>
        {chains.length === 0 ? <p className="subtle">None set: every functionality uses the chain from the Models page.</p> : (
          <>
            <p>{chains.length} of {view.functions.length} chains set. The others use the chain from the Models page.</p>
            <ul>{chains.map((fn) => <li key={fn.task}>{fn.label}: {chainWithLabels(profile.chains[fn.task], view.runners)}</li>)}</ul>
          </>
        )}
      </div>
      <div>
        <h4>Cost not known</h4>
        <p>{profile.unpricedUsdPerMillion === null
          ? "No price is assumed: calls with no known cost are left out of a cost limit."
          : `${formatAmount("cost", profile.unpricedUsdPerMillion)} per million tokens is assumed for a call whose cost is not known.`}</p>
      </div>
    </div>
  );
}

export default function ProfilesPage() {
  const queryClient = useQueryClient();
  const view = useQuery({ queryKey: PROFILES_KEY, queryFn: strategyApi.profiles, retry: false });
  const [editing, setEditing] = useState<string | "new" | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [message, setMessage] = useState<Message | null>(null);
  const [busy, setBusy] = useState(false);
  const data = view.data;

  async function run(action: () => Promise<unknown>, done: string) {
    setBusy(true);
    setMessage(null);
    try {
      await action();
      await queryClient.invalidateQueries({ queryKey: ["owner-strategy"] });
      setMessage({ kind: "ok", text: done });
    } catch (failure) {
      setMessage({ kind: "error", text: describeStrategyError(failure) });
    } finally {
      setBusy(false);
      setConfirming(null);
    }
  }
  const makeDefault = (profile: Profile) => run(() => strategyApi.saveProfile(profile.id, {
    name: profile.name, isDefault: true, unpricedUsdPerMillion: profile.unpricedUsdPerMillion, chains: profile.chains, limits: profile.limits,
  }), `${profile.name} is now the default profile.`);

  const editedProfile = data && editing && editing !== "new" ? data.profiles.find((profile) => profile.id === editing) ?? null : null;
  return (
    <>
      <div className="page-title"><div><p className="eyebrow">Models and limits</p><h1>Profiles</h1></div></div>
      <p className="lede subtle">
        A profile is a set of model chains and usage limits, such as Free and Paid. Assign one to a person on their account page, or make one the default for everyone who has none.
        {" "}{TIME_NOTE}
      </p>
      {view.isPending ? <p role="status">Loading profiles…</p> : null}
      {view.isError ? <p className="notice" role="alert">Could not load the profiles.</p> : null}
      {data ? (
        <>
          <EnforcementBanner enforcement={data.enforcement} />
          {data.profiles.length === 0 ? <p>No profiles yet. Create one to set limits or a model chain for a group of people.</p> : (
            <table className="profiles-table">
              <thead><tr><th>Profile</th><th className="num">People assigned</th><th className="num">Limits</th><th>Actions</th></tr></thead>
              <tbody>
                {data.profiles.map((profile) => {
                  const open = expanded.has(profile.id);
                  const detailsId = `profile-details-${profile.id}`;
                  return (
                    <Fragment key={profile.id}>
                      <tr className="profile-row">
                        <td data-label="Profile" className="profile-name">
                          {profile.name} {profile.isDefault ? <span className="pill pill-ok">Default</span> : null}
                          <button
                            className="link-button" type="button" aria-expanded={open} aria-controls={open ? detailsId : undefined} aria-label={`${open ? "Hide" : "Show"} details of ${profile.name}`}
                            onClick={() => setExpanded((current) => { const next = new Set(current); if (open) next.delete(profile.id); else next.add(profile.id); return next; })}
                          >{open ? "Hide details" : "Show details"}</button>
                        </td>
                        <td data-label="People assigned" className="num">
                          {profile.isDefault ? <>Everyone without their own profile{profile.assignedAccounts > 0 ? <span className="subtle"> + {profile.assignedAccounts} assigned</span> : null}</> : profile.assignedAccounts}
                        </td>
                        <td data-label="Limits" className="num">{profile.limits.length}</td>
                        <td data-label="Actions" className="profile-actions">
                          <div className="button-row">
                            <button className="button button-quiet" type="button" disabled={busy} aria-label={`Edit ${profile.name}`} onClick={() => { setEditing(profile.id); setMessage(null); }}>Edit</button>
                            {!profile.isDefault ? <button className="button button-quiet" type="button" disabled={busy} aria-label={`Make ${profile.name} the default`} onClick={() => void makeDefault(profile)}>Make default</button> : null}
                            {confirming === profile.id ? (
                              <>
                                <button className="button" type="button" disabled={busy} onClick={() => void run(() => strategyApi.deleteProfile(profile.id), `Deleted ${profile.name}.`)}>Delete {profile.name}</button>
                                <button className="button button-quiet" type="button" disabled={busy} onClick={() => setConfirming(null)}>Keep it</button>
                              </>
                            ) : (
                              <button className="button button-quiet" type="button" disabled={busy || profile.assignedAccounts > 0} aria-label={`Delete ${profile.name}`} onClick={() => setConfirming(profile.id)}>Delete</button>
                            )}
                          </div>
                          {profile.assignedAccounts > 0 ? (
                            <p className="subtle">Cannot be deleted while {profile.assignedAccounts} {profile.assignedAccounts === 1 ? "person is" : "people are"} assigned to it.</p>
                          ) : null}
                        </td>
                      </tr>
                      {open ? <tr className="profile-details" id={detailsId}><td colSpan={4}><ProfileDetails profile={profile} view={data} /></td></tr> : null}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          )}
          <MessageLine message={message} />
          {editing === null ? (
            <div className="button-row">
              <button className="button" type="button" disabled={busy || data.profiles.length >= data.caps.maxProfiles} onClick={() => { setEditing("new"); setMessage(null); }}>New profile</button>
              {data.profiles.length >= data.caps.maxProfiles ? <span className="subtle">At most {data.caps.maxProfiles} profiles.</span> : null}
            </div>
          ) : editing === "new" || editedProfile ? (
            <Editor key={editing} view={data} profile={editedProfile} onDone={(next) => { setEditing(null); if (next) setMessage(next); }} />
          ) : null}
          <h2>Limits reached lately</h2>
          <p className="subtle">Who was stopped or switched, and whether they were told. Each limit is listed once per day or month.</p>
          <EventsTable events={data.events} />
        </>
      ) : null}
    </>
  );
}
