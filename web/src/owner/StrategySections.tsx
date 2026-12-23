import { useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { chainText, MessageLine, type Message } from "./ModelsPage";
import { blankLimit, draftOf, draftProblem, EnforcementBanner, EventsTable, LimitRow, limitOf, UseBar, type DraftLimit } from "./StrategyParts";
import {
  accountStrategyKey, describeStrategyError, keyOf, limitSentence, strategyApi, TIME_NOTE, tripStrategyKey, serviceLabel, formatAmount, PERIOD_LABEL, SUBJECT_LABEL, UNIT_LABEL,
  type AccountStrategyView, type Limit, type LimitInForce, type TripStrategyView,
} from "./strategy-api";

/**
 * "Profile and limits" on the account page and "Limits" on the trip page (docs/specs/sprint-10/x-owner-f4-strategy-profiles.md, "Pages"). The account
 * page assigns a profile and edits the person's own limits; the trip page is read-only and names the account its limits come from. Both open with
 * what is not being enforced, because a limit that is saved and not working is the thing an owner most needs to know.
 */

const SOURCE_PILL = { assigned: { text: "Assigned", tone: "ok" }, default: { text: "Default profile", tone: "neutral" }, none: { text: "No profile", tone: "off" } } as const;

function LimitCard({ limit, profileName, actions }: { limit: LimitInForce; profileName: string | null; actions?: ReactNode }) {
  const own = limit.source === "account";
  return (
    <li className="models-companion">
      <div className="models-card-head">
        <h4>{serviceLabel(limit.service)}</h4>
        <span className={`pill pill-${own ? "ok" : "neutral"}`}>{own ? "This person's own" : `From the profile ${profileName ?? "(unknown)"}`}</span>
      </div>
      <p>
        Counts {SUBJECT_LABEL[limit.subject]}: {limit.amount === null ? "off" : formatAmount(limit.unit, limit.amount)} {PERIOD_LABEL[limit.period]}.{" "}
        {limit.atLimit === "stop" ? "At the limit, calls stop." : (
          <>At the limit, calls switch to {limit.switchChain ? chainText(limit.switchChain) : "a cheaper chain"}.{" "}
            {limit.stopAmount !== undefined ? `They stop at ${formatAmount(limit.unit, limit.stopAmount)}.` : "The cheaper chain has no ceiling."}</>
        )}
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
  const problems = (drafts ?? []).map(draftProblem);
  const firstProblem = problems.findIndex((problem) => problem !== null);
  const duplicate = (drafts ?? []).findIndex((draft, i) => (drafts ?? []).findIndex((other) => keyOf(other) === keyOf(draft)) !== i);
  const profileLimitKeys = new Set(view.limits.filter((limit) => limit.source === "profile").map(keyOf));

  function startEditing(extra?: DraftLimit) {
    setDrafts([...view.own.map(draftOf), ...(extra ? [extra] : [])]);
  }
  async function saveLimits(limits: Limit[], done: string, after?: () => void) {
    await run(() => strategyApi.setLimits(id, limits), done, after);
  }

  return (
    <>
      <EnforcementBanner enforcement={view.enforcement} />
      <p className="subtle">{TIME_NOTE} A profile gives this person its chains and limits; the limits below can be changed for this person alone.</p>
      <div className="models-card-head">
        <p>
          Profile: <strong>{view.profile ? view.profile.name : "none"}</strong>{" "}
          <span className={`pill pill-${pill.tone}`}>{pill.text}</span>
        </p>
      </div>
      <label>Assign a profile
        <select value={assignedValue} disabled={busy} onChange={(event) => {
          const next = event.target.value === "" ? null : event.target.value;
          void run(() => strategyApi.assign(id, next), next === null ? "Returned to the default profile." : "Profile assigned.");
        }}>
          <option value="">{defaultProfile ? `Default profile (${defaultProfile.name})` : "No profile"}</option>
          {view.profileChoices.map((profile) => <option key={profile.id} value={profile.id}>{profile.name}</option>)}
        </select>
      </label>
      {view.profileChoices.length === 0 ? <p className="subtle">There are no profiles yet. <Link to="/owner/profiles">Create one on the Profiles page.</Link></p> : null}

      {view.chains.some((entry) => entry.chain) ? (
        <>
          <h3 className="models-companions-heading">Chains from the profile</h3>
          <p className="subtle">A chain saved for this person in Models below wins over these.</p>
          <ul className="models-list">
            {view.chains.filter((entry) => entry.chain).map((entry) => <li key={entry.task} className="models-companion"><p>{entry.label}: {chainText(entry.chain)}</p></li>)}
          </ul>
        </>
      ) : null}

      <h3 className="models-companions-heading">Limits in force</h3>
      {view.limits.length === 0 ? <p className="subtle">No limits apply to this person. Assign a profile with limits, or add one of their own below.</p> : (
        <ul className="models-list">
          {view.limits.map((limit) => (
            <LimitCard
              key={keyOf(limit)} limit={limit} profileName={view.profile?.name ?? null}
              actions={limit.source === "profile" && !editing ? (
                <div className="button-row">
                  <button className="button button-quiet" type="button" disabled={busy} aria-label={`Change ${limitSentence(limit)} for this person`}
                    onClick={() => startEditing(draftOf({ ...limit, switchChain: limit.switchChain, stopAmount: limit.stopAmount }))}>Change for this person</button>
                  <button className="button button-quiet" type="button" disabled={busy} aria-label={`Switch off ${limitSentence(limit)} for this person`}
                    onClick={() => void saveLimits([...view.own, { service: limit.service, subject: limit.subject, unit: limit.unit, period: limit.period, amount: null, atLimit: "stop" }], "Switched off for this person.")}>Switch off for this person</button>
                </div>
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
                    : `${limitSentence(limit)}.`}</p>
                </li>
              ))}
            </ul>
          )}
          <div className="button-row"><button className="button button-quiet" type="button" disabled={busy} onClick={() => startEditing()}>Edit this person's limits</button></div>
        </>
      ) : (
        <>
          {drafts.length === 0 ? <p className="subtle">No limits of their own.</p> : null}
          {drafts.map((draft, index) => (
            <LimitRow
              key={index} index={index} draft={draft} catalogue={view} disabled={busy}
              onChange={(next) => setDrafts(drafts.map((d, i) => (i === index ? next : d)))}
              onRemove={() => setDrafts(drafts.filter((_, i) => i !== index))}
            />
          ))}
          {drafts.some((draft) => profileLimitKeys.has(keyOf(draft)) && !draft.off) ? <p className="subtle">A limit with the same service, count, unit and period as the profile's replaces it for this person.</p> : null}
          {duplicate >= 0 ? <p className="subtle" role="note">Limit {duplicate + 1} counts the same thing as another limit. Keep one.</p> : null}
          <div className="button-row">
            <button className="button button-quiet" type="button" disabled={busy || drafts.length >= view.caps.maxLimits} onClick={() => setDrafts([...drafts, blankLimit()])}>+ Add a limit</button>
            <button className="button" type="button" disabled={busy || firstProblem >= 0 || duplicate >= 0} onClick={() => void saveLimits(drafts.map(limitOf), "Saved. The relay uses these within 30 seconds.", () => setDrafts(null))}>Save limits</button>
            <button className="button button-quiet" type="button" disabled={busy} onClick={() => setDrafts(null)}>Cancel</button>
          </div>
        </>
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
              The limits come from the owner account: <Link to={`/owner/accounts/${data.owner.id}`}>Person: {data.owner.label}</Link>
              {data.profile ? <> · profile {data.profile.name}</> : <> · no profile</>}. Change them on that person's page.
            </p>
          ) : <p className="subtle">This trip has no owner account, so no trip limit applies.</p>}
          {!data.retired && data.owner && data.limits.length === 0 ? <p className="subtle">No trip limits are set for this owner account.</p> : null}
          {data.limits.length > 0 ? (
            <ul className="models-list">
              {data.limits.map((limit) => <LimitCard key={keyOf(limit)} limit={limit} profileName={data.profile?.name ?? null} />)}
            </ul>
          ) : null}
          <h3 className="models-companions-heading">Stopped or switched</h3>
          <EventsTable events={data.events} showTrip={false} />
        </>
      ) : null}
    </section>
  );
}
