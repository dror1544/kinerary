import { useId, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ChainEntry } from "./models-api";
import { ChainEditor, MessageLine, tidy, type Message } from "./ModelsPage";
import { blankLimit, draftOf, draftProblem, EnforcementBanner, EventsTable, LimitRow, limitOf, type DraftLimit } from "./StrategyParts";
import { describeStrategyError, PROFILES_KEY, strategyApi, TIME_NOTE, type Profile, type ProfileInput, type ProfilesView, type StrategyCatalogue } from "./strategy-api";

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
  if (ceiling !== null && !(ceiling > 0)) return "The ceiling price must be more than 0, or empty.";
  for (const chain of Object.values(draft.chains)) if (chain.some((entry) => entry.model.trim() === "")) return "Fill in every model, or remove the chain.";
  const seen = new Set<string>();
  for (const [index, limit] of draft.limits.entries()) {
    // A limit's own problem is said on its row; the form only holds the save back.
    if (draftProblem(limit)) return `Limit ${index + 1} needs fixing before the profile can be saved.`;
    const key = `${limit.service}|${limit.subject}|${limit.unit}|${limit.period}`;
    if (seen.has(key)) return `Limit ${index + 1} counts the same thing as another limit. Keep one.`;
    seen.add(key);
  }
  return null;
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
    <section role="group" aria-label={`Chain for ${label}`} className="models-companion">
      <h4>{label}</h4>
      <p className="subtle">{description}</p>
      {draft === undefined ? (
        <>
          <p className="subtle">No chain: this functionality uses the next one down.</p>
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
  const reached = draft.limits.length >= view.caps.maxLimits;
  return (
    <section className="compact-form" aria-labelledby={titleId}>
      <h3 id={titleId}>{profile ? `Edit ${profile.name}` : "New profile"}</h3>
      <label>Name
        <input value={draft.name} disabled={busy} maxLength={40} onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
      </label>
      <label>Ceiling price (US dollars per million tokens)
        <input type="number" inputMode="decimal" min="0" step="any" value={draft.ceiling} disabled={busy} onChange={(event) => setDraft({ ...draft, ceiling: event.target.value })} />
      </label>
      <p className="subtle">What a call with no known cost counts as, in US dollars per million tokens. Empty: such calls are left out of a cost limit.</p>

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
      {draft.limits.map((limit, index) => (
        <LimitRow
          key={index} index={index} draft={limit} catalogue={view} disabled={busy}
          onChange={(next) => setDraft({ ...draft, limits: draft.limits.map((l, i) => (i === index ? next : l)) })}
          onRemove={() => setDraft({ ...draft, limits: draft.limits.filter((_, i) => i !== index) })}
        />
      ))}
      <div className="button-row">
        <button className="button button-quiet" type="button" disabled={busy || reached} onClick={() => setDraft({ ...draft, limits: [...draft.limits, blankLimit()] })}>+ Add a limit</button>
        {reached ? <span className="subtle">At most {view.caps.maxLimits} limits.</span> : null}
      </div>

      {problem ? <p className="subtle" role="note">{problem}</p> : null}
      <div className="button-row">
        <button className="button" type="button" disabled={busy || problem !== null} onClick={() => { setMessage(null); save.mutate(); }}>{profile ? "Save" : "Create profile"}</button>
        <button className="button button-quiet" type="button" disabled={busy} onClick={() => onDone(null)}>Cancel</button>
      </div>
      <MessageLine message={message} />
    </section>
  );
}

export default function ProfilesPage() {
  const queryClient = useQueryClient();
  const view = useQuery({ queryKey: PROFILES_KEY, queryFn: strategyApi.profiles, retry: false });
  const [editing, setEditing] = useState<string | "new" | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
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
            <table>
              <thead><tr><th>Profile</th><th className="num">People assigned</th><th className="num">Limits</th><th>Actions</th></tr></thead>
              <tbody>
                {data.profiles.map((profile) => (
                  <tr key={profile.id}>
                    <td>{profile.name} {profile.isDefault ? <span className="pill pill-ok">Default</span> : null}</td>
                    <td className="num">{profile.assignedAccounts}</td>
                    <td className="num">{profile.limits.length}</td>
                    <td>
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
                ))}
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
