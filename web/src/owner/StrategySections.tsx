import { useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { MessageLine, type Message } from "./ModelsPage";
import { useScopedModels } from "./ScopedModels";
import { draftOf, EnforcementBanner, EventsTable, LimitEditorList, limitOf, limitPhrase, limitsProblem, UseBar, type DraftLimit } from "./StrategyParts";
import {
  accountStrategyKey, atLimitSentence, chainWithLabels, describeStrategyError, keyOf, limitSentence, strategyApi, TIME_NOTE, tripStrategyKey, serviceLabel, PERIOD_LABEL, SUBJECT_LABEL, UNIT_LABEL, formatAmount,
  type AccountStrategyView, type Limit, type LimitInForce, type TripStrategyView,
} from "./strategy-api";

/**
 * "Profile and limits" on the account page and "Limits" on the trip page (docs/specs/sprint-10/x-owner-f4-strategy-profiles.md, "Pages"). The account
 * page assigns a profile and edits the person's own limits; the trip page is read-only and names the account its limits come from. Both open with
 * what is not being enforced, because a limit that is saved and not working is the thing an owner most needs to know.
 */

/** "Default" reads the same here as in the Profiles list: one word, one tone. "No profile" is a plain fact, not a fault. */
const SOURCE_PILL = { assigned: { text: "Assigned", tone: "ok" }, default: { text: "Default", tone: "ok" }, none: { text: "No profile", tone: "neutral" } } as const;

type Runners = ReadonlyArray<{ id: string; label: string }> | undefined;

/** One limit in force. `ownText`: what the pill says when the limit is set on the owner's account (the person's own, or the trip owner's). */
function LimitCard({ limit, profileName, ownText, runners, actions }: { limit: LimitInForce; profileName: string | null; ownText: string; runners: Runners; actions?: ReactNode }) {
  const own = limit.source === "account";
  return (
    <li className="models-companion limit-card">
      <div className="models-card-head">
        <h4>{serviceLabel(limit.service)}</h4>
        <span className={`pill pill-${own ? "ok" : "neutral"}`}>{own ? ownText : `From the profile ${profileName ?? "(unknown)"}`}</span>
      </div>
      <p>
        {limit.amount === null ? "Switched off." : `Up to ${formatAmount(limit.unit, limit.amount)} ${PERIOD_LABEL[limit.period]} for this ${limit.subject === "user" ? "person" : "trip"}.`}{" "}
        {atLimitSentence(limit, runners)}
      </p>
      <UseBar limit={limit} />
      {actions}
    </li>
  );
}

export function AccountStrategy({ id }: { id: string }) {
  const queryClient = useQueryClient();
  const view = useQuery({ queryKey: accountStrategyKey(id), queryFn: () => strategyApi.account(id), retry: false });
  const [message, setMessage] = useState<Message | null>(null);
  const [busy, setBusy] = useState(false);
  const [drafts, setDrafts] = useState<DraftLimit[] | null>(null);
  const data = view.data;

  async function run(action: () => Promise<unknown>, done: string, after?: () => void) {
    setBusy(true);
    setMessage(null);
    try {
      await action();
      await queryClient.invalidateQueries({ queryKey: ["owner-strategy"] });
      after?.();
      setMessage({ kind: "ok", text: done });
    } catch (failure) {
      setMessage({ kind: "error", text: describeStrategyError(failure) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby="strategy-account">
      <h2 id="strategy-account">Profile and limits</h2>
      {view.isPending ? <p role="status">Loading profile and limits…</p> : null}
      {view.isError ? <p className="notice" role="note">Could not load the profile and limits for this person.</p> : null}
      {data ? <AccountBody view={data} busy={busy} message={message} drafts={drafts} setDrafts={setDrafts} run={run} id={id} /> : null}
    </section>
  );
}

function AccountBody({ view, busy, message, drafts, setDrafts, run, id }: {
  view: AccountStrategyView; busy: boolean; message: Message | null; drafts: DraftLimit[] | null; setDrafts: (next: DraftLimit[] | null) => void;
  run: (action: () => Promise<unknown>, done: string, after?: () => void) => Promise<void>; id: string;
}) {
  const pill = SOURCE_PILL[view.profileSource];
  const assignedValue = view.assignedProfileId ?? "";
  const defaultProfile = view.profileChoices.find((profile) => profile.isDefault) ?? null;
  const editing = drafts !== null;
  const problem = limitsProblem(drafts ?? []);
  const profileLimitKeys = new Set(view.limits.filter((limit) => limit.source === "profile").map(keyOf));
  const [openUid, setOpenUid] = useState<string | undefined>(undefined);
  /** The limit whose "switch off for this person" is waiting for its second click. */
  const [confirmOff, setConfirmOff] = useState<string | null>(null);

  function startEditing(extra?: DraftLimit) {
    setOpenUid(extra?.uid);
    setDrafts([...view.own.map(draftOf), ...(extra ? [extra] : [])]);
  }
  async function saveLimits(limits: Limit[], done: string, after?: () => void) {
    await run(() => strategyApi.setLimits(id, limits), done, after);
  }
  async function switchOff(limit: LimitInForce) {
    try {
      await saveLimits([...view.own, { service: limit.service, subject: limit.subject, unit: limit.unit, period: limit.period, amount: null, atLimit: "stop" }], "Switched off for this person.");
    } finally {
      setConfirmOff(null);
    }
  }

  return (
    <>
      <EnforcementBanner enforcement={view.enforcement} />
      <p className="subtle">{TIME_NOTE} A profile gives this person its chains and limits; the limits below can be changed for this person alone.</p>
      <p className="profile-line">
        {view.profile ? <>Profile: <strong>{view.profile.name}</strong>{" "}</> : null}
        <span className={`pill pill-${pill.tone}`}>{pill.text}</span>
      </p>
      {view.profileChoices.length === 0 ? <p className="subtle">There are no profiles yet. <Link to="/owner/profiles">Create one on the Profiles page.</Link></p> : (
        <div className="owner-form">
          <label>Assign a profile
            <select value={assignedValue} disabled={busy} onChange={(event) => {
              const next = event.target.value === "" ? null : event.target.value;
              void run(() => strategyApi.assign(id, next), next === null ? "Returned to the default profile." : "Profile assigned.");
            }}>
              <option value="">{defaultProfile ? `Default profile (${defaultProfile.name})` : "No profile"}</option>
              {view.profileChoices.map((profile) => <option key={profile.id} value={profile.id}>{profile.name}</option>)}
            </select>
          </label>
        </div>
      )}

      {view.chains.some((entry) => entry.chain) ? (
        <>
          <h3 className="models-companions-heading">Chains from the profile</h3>
          <p className="subtle">A chain saved for this person in Models below wins over these.</p>
          <ul className="models-list">
            {view.chains.filter((entry) => entry.chain).map((entry) => <li key={entry.task} className="models-companion"><p>{entry.label}: {chainWithLabels(entry.chain, view.runners)}</p></li>)}
          </ul>
        </>
      ) : null}

      <h3 className="models-companions-heading">Limits in force</h3>
      {view.limits.length === 0 ? <p className="subtle">No limits apply to this person. Assign a profile with limits, or add one of their own below.</p> : (
        <ul className="models-list">
          {view.limits.map((limit) => (
            <LimitCard
              key={keyOf(limit)} limit={limit} profileName={view.profile?.name ?? null} ownText="This person's own" runners={view.runners}
              actions={limit.source === "profile" && !editing ? (
                confirmOff === keyOf(limit) ? (
                  <div className="models-confirm" role="group" aria-label={`Switch off ${limitSentence(limit)}?`}>
                    <p>Switch this limit off for this person? The profile's limit stays for everyone else.</p>
                    <div className="button-row">
                      <button className="button" type="button" disabled={busy} aria-label={`Yes, switch off ${limitSentence(limit)} for this person`} onClick={() => void switchOff(limit)}>Yes, switch it off</button>
                      <button className="button button-quiet" type="button" disabled={busy} onClick={() => setConfirmOff(null)}>Keep it</button>
                    </div>
                  </div>
                ) : (
                  <div className="button-row">
                    <button className="button button-quiet" type="button" disabled={busy} aria-label={`Change ${limitSentence(limit)} for this person`}
                      onClick={() => startEditing(draftOf({ ...limit, switchChain: limit.switchChain, stopAmount: limit.stopAmount }))}>Change for this person</button>
                    <button className="button button-quiet" type="button" disabled={busy} aria-label={`Switch off ${limitSentence(limit)} for this person`}
                      onClick={() => setConfirmOff(keyOf(limit))}>Switch off for this person</button>
                  </div>
                )
              ) : null}
            />
          ))}
        </ul>
      )}

      <h3 className="models-companions-heading">This person's own limits</h3>
      {!editing ? (
        <>
          {view.own.length === 0 ? <p className="subtle">None. A person's own limit replaces the profile's for the same service, count, unit and period, or switches it off.</p> : (
            <ul className="models-list">
              {view.own.map((limit) => (
                <li key={keyOf(limit)} className="models-companion">
                  <p>{limit.amount === null
                    ? `Switched off: ${serviceLabel(limit.service)}, ${SUBJECT_LABEL[limit.subject]}, ${UNIT_LABEL[limit.unit]} ${PERIOD_LABEL[limit.period]}.`
                    : `${limitPhrase(limit)} ${atLimitSentence(limit, view.runners)}`}</p>
                </li>
              ))}
            </ul>
          )}
          <div className="button-row own-actions"><button className="button button-quiet" type="button" disabled={busy} onClick={() => startEditing()}>Edit this person's limits</button></div>
        </>
      ) : (
        <div className="owner-form">
          {drafts.length === 0 ? <p className="subtle">No limits of their own.</p> : null}
          <LimitEditorList drafts={drafts} onChange={setDrafts} catalogue={view} disabled={busy} opened={openUid} />
          {drafts.some((draft) => profileLimitKeys.has(keyOf(draft)) && !draft.off) ? <p className="subtle">A limit with the same service, count, unit and period as the profile's replaces it for this person.</p> : null}
          <div className="editor-actions">
            {problem ? <p className="notice notice-inline" role="note">{problem}</p> : null}
            <div className="button-row">
              <button className="button" type="button" disabled={busy || problem !== null} onClick={() => void saveLimits(drafts.map(limitOf), "Saved. The relay uses these within 30 seconds.", () => setDrafts(null))}>Save limits</button>
              <button className="button button-quiet" type="button" disabled={busy} onClick={() => setDrafts(null)}>Cancel</button>
            </div>
          </div>
        </div>
      )}
      <MessageLine message={message} />

      {view.trips.length > 0 ? (
        <>
          <h3 className="models-companions-heading">Trip limits from this person's profile</h3>
          <p className="subtle">These trips have this person as their owner account, so their trip limits come from this profile and this person's own limits.</p>
          <ul className="models-list">
            {view.trips.map((trip) => (
              <li key={trip.id} className="models-companion">
                <p><Link to={`/owner/trips/${trip.id}`}>{trip.label}</Link>{trip.limits.length === 0 ? ": no trip limits." : ""}</p>
                {trip.limits.length > 0 ? <ul>{trip.limits.map((limit) => <li key={keyOf(limit)}>{limitSentence(limit)} <span className="subtle">({limit.source === "account" ? "this person's own" : "from the profile"})</span></li>)}</ul> : null}
              </li>
            ))}
          </ul>
        </>
      ) : null}

      <h3 className="models-companions-heading">Stopped or switched</h3>
      <EventsTable events={view.events} showPerson={false} />
    </>
  );
}

export function TripStrategy({ id }: { id: string }) {
  const view = useQuery({ queryKey: tripStrategyKey(id), queryFn: () => strategyApi.trip(id), retry: false });
  // The trip's strategy view does not carry the runners' names; the trip page's chains section already asks for them, and the same answer is shared.
  const runners = useScopedModels("trip", id).data?.runners;
  const data: TripStrategyView | undefined = view.data;
  return (
    <section aria-labelledby="strategy-trip">
      <h2 id="strategy-trip">Limits</h2>
      {view.isPending ? <p role="status">Loading limits…</p> : null}
      {view.isError ? <p className="notice" role="note">Could not load the limits for this trip.</p> : null}
      {data ? (
        <>
          <EnforcementBanner enforcement={data.enforcement} />
          <p className="subtle">{TIME_NOTE} These limits count what this trip uses, whoever is using it.</p>
          {data.retired ? <p className="notice" role="note">This trip was retired, so no limit applies to it.</p> : data.owner ? (
            <p>
              These limits come from <Link to={`/owner/accounts/${data.owner.id}`}>{data.owner.label}</Link>'s account ({data.profile ? <>profile {data.profile.name}</> : "no profile"}). Change them on that person's page.
            </p>
          ) : <p className="subtle">This trip has no owner account, so no trip limit applies.</p>}
          {!data.retired && data.owner && data.limits.length === 0 ? <p className="subtle">No trip limits are set for this owner account.</p> : null}
          {data.limits.length > 0 ? (
            <ul className="models-list">
              {data.limits.map((limit) => <LimitCard key={keyOf(limit)} limit={limit} profileName={data.profile?.name ?? null} ownText="Set on the owner's account" runners={runners} />)}
            </ul>
          ) : null}
          <h3 className="models-companions-heading">Stopped or switched</h3>
          <EventsTable events={data.events} showTrip={false} showPerson={data.events.some((event) => event.userId && event.userLabel)} />
        </>
      ) : null}
    </section>
  );
}
