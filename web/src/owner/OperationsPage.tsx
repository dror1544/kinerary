import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router-dom";
import {
  DEFAULT_FAILURE_PERIOD, FAILURE_PERIODS, describeOpsError, isOpsOff, opsApi, OPS_KEY, rolloutPhrase, stateWords,
  type FailurePeriod, type OpsRelease, type OpsReleases, type OpsSignup,
} from "./ops-api";
import { OwnerApiError } from "./owner-api";
import { whenText } from "./provider-status-api";
import { plural } from "./words";

/**
 * The Operations page (docs/specs/sprint-10/x-owner-f7-operations.md, section 7): sign-ups, failures and releases, one tab each, the tab in
 * the URL (`?tab=`). A tab loads only when it is opened. Each tab says its empty state in one calm sentence.
 *
 * Nothing here shows a job's result or a person's words beyond the sign-up request's own two fields. Every refusal is one sentence from
 * ops-api.ts's table; an unknown code is named once in a general sentence.
 */

const TABS = [{ id: "signups", label: "Sign-ups" }, { id: "failures", label: "Failures" }, { id: "releases", label: "Releases" }] as const;
type TabId = (typeof TABS)[number]["id"];
const tabFrom = (value: string | null): TabId => TABS.find((tab) => tab.id === value)?.id ?? "signups";

const OFF = "Operations are switched off on this server.";

function Reads({ query, label, onOff }: { query: { isPending: boolean; isError: boolean; error: unknown }; label: string; onOff: () => void }) {
  const off = isOpsOff(query.error);
  useEffect(() => { if (off) onOff(); }, [off, onOff]);
  if (query.isPending) return <p role="status" className="subtle">Loading {label}…</p>;
  if (off) return null;
  if (query.isError) return <div className="notice" role="alert">Could not load {label}.</div>;
  return null;
}

export default function OperationsPage() {
  const [params, setParams] = useSearchParams();
  const [off, setOff] = useState(false);
  const tab = tabFrom(params.get("tab"));
  return (
    <>
      <div className="page-title"><div><p className="eyebrow">Sign-ups, failures and releases</p><h1>Operations</h1></div></div>
      {off ? <p className="ops-line">{OFF}</p> : (
        <>
          <div className="dashboard-nav owner-tabs" role="tablist" aria-label="Operations">
            {TABS.map((item) => (
              <button
                key={item.id} role="tab" id={`ops-tab-${item.id}`} aria-selected={tab === item.id} aria-controls="ops-panel"
                className="text-button" onClick={() => setParams({ tab: item.id })}
              >{item.label}</button>
            ))}
          </div>
          <div id="ops-panel" role="tabpanel" aria-labelledby={`ops-tab-${tab}`}>
            {tab === "signups" ? <SignupsTab onOff={() => setOff(true)} /> : null}
            {tab === "failures" ? <FailuresTab onOff={() => setOff(true)} /> : null}
            {tab === "releases" ? <ReleasesTab onOff={() => setOff(true)} /> : null}
          </div>
        </>
      )}
    </>
  );
}

// ── Sign-ups ─────────────────────────────────────────────────────────────────

type Decision = "approve" | "reject";
const QUESTION: Record<Decision, string> = { approve: "Approve this request? A draft trip is created for them.", reject: "Reject this request?" };

/** `onDecide` answers whether the decision went through; a refusal closes the question and is said in the card (`refusal`). */
function SignupCard({ signup, busy, refusal, onDecide }: { signup: OpsSignup; busy: boolean; refusal: string | null; onDecide: (decision: Decision) => Promise<boolean> }) {
  const [asking, setAsking] = useState<Decision | null>(null);
  return (
    <li className="ops-card">
      <div className="ops-card-head">
        <h3>{signup.displayName ?? "No name given"}</h3>
        {signup.requestedAt ? <span className="subtle">{whenText(signup.requestedAt, new Date())}</span> : null}
      </div>
      {signup.tripName ? <p className="ops-card-trip">Asked for <strong>{signup.tripName}</strong></p> : null}
      {signup.expired ? <p className="subtle">This request has run out. It can only be rejected; the person can ask again.</p> : null}
      {refusal ? <p className="ops-line ops-line-warn" role="alert">{refusal}</p> : null}
      {asking === null ? (
        <div className="button-row ops-buttons">
          {signup.expired ? null : <button className="button button-quiet button-small" type="button" disabled={busy} onClick={() => setAsking("approve")}>Approve</button>}
          <button className="button button-quiet button-small" type="button" disabled={busy} onClick={() => setAsking("reject")}>Reject</button>
        </div>
      ) : (
        <div className={`ops-confirm${asking === "reject" ? " ops-confirm-danger" : ""}`} role="group" aria-label={asking === "approve" ? "Confirm approval" : "Confirm rejection"}>
          <p>{QUESTION[asking]}</p>
          <div className="button-row">
            <button className={`button button-small${asking === "reject" ? " ops-danger" : " ops-primary"}`} type="button" disabled={busy} onClick={() => { void onDecide(asking).then((done) => { if (!done) setAsking(null); }); }}>Confirm</button>
            <button className="button button-quiet button-small" type="button" disabled={busy} onClick={() => setAsking(null)}>Cancel</button>
          </div>
        </div>
      )}
    </li>
  );
}

function SignupsTab({ onOff }: { onOff: () => void }) {
  const queryClient = useQueryClient();
  const signups = useQuery({ queryKey: [...OPS_KEY, "signups"], queryFn: opsApi.signups, retry: false });
  const [gone, setGone] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [line, setLine] = useState<{ ok: boolean; text: string } | null>(null);
  // A refusal belongs to the request it was about, so it is said in that request's card.
  const [refusals, setRefusals] = useState<Record<string, string>>({});

  async function decide(signup: OpsSignup, decision: Decision): Promise<boolean> {
    setBusy(true);
    setLine(null);
    setRefusals(({ [signup.id]: _cleared, ...rest }) => rest);
    try {
      await opsApi.decide(signup.id, decision);
      const who = signup.displayName;
      setLine({ ok: true, text: decision === "approve" ? `Approved. A draft trip was created for ${who ?? "them"}.` : `Rejected the request from ${who ?? "this person"}.` });
      setGone((current) => [...current, signup.id]);
      return true;
    } catch (error) {
      // Someone decided it already: it is no longer waiting, so its card leaves the list and the sentence is said above the list instead.
      if (error instanceof OwnerApiError && error.code === "ALREADY_DECIDED") {
        setLine({ ok: false, text: describeOpsError(error) });
        setGone((current) => [...current, signup.id]);
      } else {
        setRefusals((current) => ({ ...current, [signup.id]: describeOpsError(error) }));
      }
      return false;
    } finally {
      setBusy(false);
      void queryClient.invalidateQueries({ queryKey: [...OPS_KEY, "signups"] });
    }
  }

  const data = signups.data;
  const pending = data ? data.pending.filter((p) => !gone.includes(p.id)) : [];
  return (
    <>
      <Reads query={signups} label="the sign-ups" onOff={onOff} />
      {line ? <p className={line.ok ? "ops-line" : "ops-line ops-line-warn"} role={line.ok ? "status" : "alert"}>{line.text}</p> : null}
      {data ? (
        <>
          {pending.length === 0 ? <p className="ops-line">Nobody is waiting.</p> : (
            <ul className="ops-cards" aria-label="Waiting for a decision">
              {pending.map((signup) => <SignupCard key={signup.id} signup={signup} busy={busy} refusal={refusals[signup.id] ?? null} onDecide={(decision) => decide(signup, decision)} />)}
            </ul>
          )}
          {data.funnel.length > 0 ? (
            <>
              <h3 className="ops-heading">Funnel</h3>
              <ol className="ops-funnel" aria-label="Sign-up funnel">
                {data.funnel.map((step) => <li key={step.key}><strong>{step.count.toLocaleString("en-US")}</strong><span>{step.label}</span></li>)}
              </ol>
            </>
          ) : null}
          <details className="alerts-card ops-details">
            <summary>Recently decided ({data.decided.length})</summary>
            <div className="alerts-body">
              {data.decided.length === 0 ? <p className="subtle">Nothing has been decided yet.</p> : (
                <ul className="ops-plain-list">
                  {data.decided.map((item) => (
                    <li key={item.id}>
                      {item.state ? `${item.state.charAt(0).toUpperCase()}${item.state.slice(1)}` : "Decided"}
                      {item.decidedAt ? `, ${whenText(item.decidedAt, new Date())}` : ""}
                      {item.by ? <span className="subtle"> by {item.by}</span> : null}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </details>
        </>
      ) : null}
    </>
  );
}

// ── Failures ─────────────────────────────────────────────────────────────────

function FailuresTab({ onOff }: { onOff: () => void }) {
  const [period, setPeriod] = useState<FailurePeriod>(DEFAULT_FAILURE_PERIOD);
  const days = FAILURE_PERIODS.find((p) => p.id === period)?.days ?? 7;
  // The time is worked out when the read starts, so the key (the period) stays the same while the minutes pass.
  const failures = useQuery({ queryKey: [...OPS_KEY, "failures", period], queryFn: () => opsApi.failures(new Date(Date.now() - days * 86_400_000)), retry: false });
  const rows = failures.data ?? [];
  return (
    <>
      <div className="ops-toolbar">
        <label>
          <span className="subtle">Period</span>
          <select aria-label="Period" value={period} onChange={(event) => setPeriod(event.target.value as FailurePeriod)}>
            {FAILURE_PERIODS.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
          </select>
        </label>
      </div>
      <Reads query={failures} label="the failures" onOff={onOff} />
      {failures.data ? (rows.length === 0 ? <p className="ops-line">Nothing failed in this period.</p> : (
        <table className="owner-stack-table" aria-label="Failed jobs">
          <thead><tr><th>When</th><th>Trip</th><th>Job</th><th>Code</th></tr></thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id}>
                <td data-label="When">{row.at ? whenText(row.at, new Date()) : "—"}</td>
                <td data-label="Trip" className="ops-trip"><Link to={`/owner/trips/${encodeURIComponent(row.tripId)}`}>{row.tripSlug}</Link></td>
                <td data-label="Job">{stateWords(row.jobType)}</td>
                <td data-label="Code">{row.code ?? "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )) : null}
    </>
  );
}

// ── Releases ─────────────────────────────────────────────────────────────────

const STATUS_ORDER = ["available", "verified", "candidate"];
const FOLDED = ["deprecated", "retired"];
const titled = (status: string) => `${status.charAt(0).toUpperCase()}${status.slice(1)}`;

function ReleaseGroups({ releases, statuses, tripCount }: { releases: OpsRelease[]; statuses: string[]; tripCount: (id: string) => number }) {
  return (
    <>
      {statuses.map((status) => {
        const list = releases.filter((release) => release.status === status);
        if (list.length === 0) return null;
        return (
          <section key={status} className="ops-group">
            <h3 className="ops-heading">{titled(status)}</h3>
            <ul className="ops-plain-list">
              {list.map((release) => {
                const trips = tripCount(release.id);
                return (
                  <li key={release.id}>
                    <code>{release.revision}</code>
                    {release.promotedAt ? <span className="subtle"> promoted {whenText(release.promotedAt, new Date())}</span> : null}
                    {trips > 0 ? <span className="subtle"> · {plural(trips, "trip")}</span> : null}
                    {release.sanitationFailed ? <span className="ops-line-warn"> · sanitation did not pass</span> : null}
                  </li>
                );
              })}
            </ul>
          </section>
        );
      })}
    </>
  );
}

function TripsByRelease({ body }: { body: OpsReleases }) {
  const known = new Map(body.releases.map((release) => [release.id, release] as const));
  const groups = new Map<string | null, typeof body.trips>();
  for (const trip of body.trips) groups.set(trip.releaseId, [...(groups.get(trip.releaseId) ?? []), trip]);
  return (
    <details className="alerts-card ops-details">
      <summary>Trips by release</summary>
      <div className="alerts-body">
        {body.trips.length === 0 ? <p className="subtle">No trips yet.</p> : [...groups.entries()].map(([releaseId, trips]) => {
          const release = releaseId ? known.get(releaseId) : undefined;
          return (
            <div key={releaseId ?? "none"} className="ops-group">
              <h4>{releaseId === null ? "No release" : release ? `${release.revision} (${release.status})` : releaseId}</h4>
              <ul className="ops-trip-links">
                {trips.map((trip) => {
                  const rollout = rolloutPhrase(trip.lastRollout);
                  return (
                    <li key={trip.tripId}>
                      <Link to={`/owner/trips/${encodeURIComponent(trip.tripId)}`} title={trip.slug}>{trip.slug}</Link>
                      {rollout ? <span className={rollout.failed ? "ops-line-warn" : "subtle"}>{` · ${rollout.text}${trip.lastRollout?.at ? `${rollout.dateJoiner}${whenText(trip.lastRollout.at, new Date())}` : ""}`}</span> : null}
                    </li>
                  );
                })}
              </ul>
            </div>
          );
        })}
      </div>
    </details>
  );
}

function ReleasesTab({ onOff }: { onOff: () => void }) {
  const releases = useQuery({ queryKey: [...OPS_KEY, "releases"], queryFn: opsApi.releases, retry: false });
  const body = releases.data;
  const count = (id: string) => body?.trips.filter((trip) => trip.releaseId === id).length ?? 0;
  const other = body ? [...new Set(body.releases.map((r) => r.status))].filter((s) => ![...STATUS_ORDER, ...FOLDED].includes(s)) : [];
  const folded = body ? body.releases.filter((release) => FOLDED.includes(release.status)) : [];
  return (
    <>
      <Reads query={releases} label="the releases" onOff={onOff} />
      {body ? (
        <>
          <p className="ops-line">{body.commit ? <>Control plane: <code>{body.commit}</code></> : "Control plane: commit not reported"}</p>
          {body.releases.length === 0 ? <p className="ops-line">No releases are registered.</p> : (
            <>
              <ReleaseGroups releases={body.releases} statuses={[...STATUS_ORDER, ...other]} tripCount={count} />
              {folded.length > 0 ? (
                <details className="alerts-card ops-details">
                  <summary>Retired and deprecated ({folded.length})</summary>
                  <div className="alerts-body"><ReleaseGroups releases={folded} statuses={FOLDED} tripCount={count} /></div>
                </details>
              ) : null}
            </>
          )}
          <TripsByRelease body={body} />
        </>
      ) : null}
    </>
  );
}
