import { useId, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { OwnerApiError } from "./owner-api";
import {
  describeOpsError, isInUseRefusal, isOpsOff, opsApi, OPS_KEY, RETRY_SENTENCE, resumeSentence, sourceWords, SUSPEND_SENTENCE,
  type OpsSwitch, type OpsTrip,
} from "./ops-api";
import { whenText } from "./provider-status-api";
import { firstSentence, isBuiltTripState, switchTitle, tripStateWords } from "./words";

/**
 * The "Operations" section of a trip's owner page (docs/specs/sprint-10/x-owner-f7-operations.md, section 7): one state line, the buttons
 * the server's `can.*` allows, and the trip's feature switches.
 *
 * Nothing is sent until the owner has answered a question inside the page (never a browser dialog). A result or a refusal is one plain
 * sentence under the buttons. Switches are for THIS trip only: the request carries a switch name and on or off, never a scope, and
 * `live: true` only after the owner confirmed that the trip is in use.
 *
 * With operations switched off (the routes answer 404) the section is not drawn at all.
 */

type Ask = "retry" | "suspend" | "resume";
type Line = { ok: boolean; text: string } | null;
/** The result or refusal of one switch, said in the row that was toggled. */
type SwitchLine = { name: string; ok: boolean; text: string } | null;

const QUESTION: Record<Ask, string> = { retry: "Retry the build of this trip?", suspend: "Suspend this trip? Its jobs are paused until you resume it.", resume: "Resume this trip?" };
/** On a trip that is already built, the same action replaces a plan that exists, so it says so. The server's rule decides when it is offered. */
const REBUILD_QUESTION = "Rebuild this trip? Its current plan is replaced.";
const REASON_REFUSALS = ["REASON_REQUIRED", "REASON_TOO_LONG", "REASON_INVALID"];

const DRAFT_STATES = ["pending_signup_approval", "draft", "intake_in_progress", "intake_confirmed"];
const RUNNING_STATES = ["ready_private", "ready_public", "activation_approved", "active"];

/** What matters first: "Suspended since today 23:36, reason: …", "Running", "Building", "Draft". The page header already names the state. */
function stateLine(trip: OpsTrip): string {
  const parts: string[] = [];
  if (trip.suspended) {
    const when = trip.suspension?.at ? ` since ${whenText(trip.suspension.at, new Date())}` : "";
    parts.push(`Suspended${when}${trip.suspension?.reason ? `, reason: ${trip.suspension.reason}` : ""}`);
  } else if (RUNNING_STATES.includes(trip.state)) parts.push("Running");
  else if (trip.state === "provisioning" || trip.state === "provisioning_approved") parts.push("Building");
  else if (DRAFT_STATES.includes(trip.state)) parts.push("Draft");
  else parts.push(tripStateWords(trip.state));
  if (trip.releaseText) parts.push(`Release ${trip.releaseText}`);
  if (trip.companionText) parts.push(`Companion: ${trip.companionText}`);
  return `${parts.join(". ")}.`;
}

export default function TripOperations({ tripId, label }: { tripId: string; label: string }) {
  const queryClient = useQueryClient();
  const headingId = useId();
  const trip = useQuery({ queryKey: [...OPS_KEY, "trip", tripId], queryFn: () => opsApi.trip(tripId), retry: false });
  const [ask, setAsk] = useState<Ask | null>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [line, setLine] = useState<Line>(null);
  const [switchAsk, setSwitchAsk] = useState<{ name: string; on: boolean } | null>(null);
  const [switchBusy, setSwitchBusy] = useState(false);
  const [switchLine, setSwitchLine] = useState<SwitchLine>(null);
  // The switch last toggled keeps its place in the list (and so its sentence stays under it) until another is toggled: the order catches up on the next visit.
  const [pinned, setPinned] = useState<{ name: string; on: boolean } | null>(null);

  // Off, unknown trip, or not loaded yet: nothing is drawn. A failure that is none of those is said in one line, with no buttons.
  if (trip.isPending || isOpsOff(trip.error)) return null;
  const refresh = () => queryClient.invalidateQueries({ queryKey: [...OPS_KEY, "trip", tripId] });
  if (trip.isError || !trip.data) {
    return (
      <section className="ops-section" aria-labelledby={headingId}>
        <h2 id={headingId}>Operations</h2>
        <p className="ops-line">Operations could not be loaded.</p>
      </section>
    );
  }
  const view = trip.data;

  async function run(kind: Ask) {
    setBusy(true);
    setLine(null);
    try {
      if (kind === "retry") { await opsApi.retry(tripId); setLine({ ok: true, text: rebuild ? "Rebuild started." : RETRY_SENTENCE }); }
      else if (kind === "suspend") { await opsApi.suspend(tripId, reason); setLine({ ok: true, text: SUSPEND_SENTENCE }); }
      else { setLine({ ok: true, text: resumeSentence(await opsApi.resume(tripId)) }); }
      setAsk(null);
      setReason("");
    } catch (error) {
      setLine({ ok: false, text: describeOpsError(error) });
      // A reason the server refused stays open to be typed again; any other refusal closes the question.
      const reasonRefused = error instanceof OwnerApiError && (REASON_REFUSALS.includes(error.code) || (error.reason !== null && REASON_REFUSALS.includes(error.reason)));
      if (!reasonRefused) setAsk(null);
    } finally {
      setBusy(false);
      void refresh();
    }
  }

  async function send(name: string, on: boolean, live: boolean) {
    setSwitchBusy(true);
    setSwitchLine(null);
    try {
      await opsApi.setSwitch(tripId, live ? { switch: name, on, live: true } : { switch: name, on });
      setSwitchLine({ name, ok: true, text: `${switchTitle(name)} is now ${on ? "on" : "off"} for ${label}.` });
      setSwitchAsk(null);
    } catch (error) {
      // The view thought the trip was safe to change and the server did not: ask now, once.
      if (!live && isInUseRefusal(error)) { setSwitchAsk({ name, on }); } else { setSwitchAsk(null); setSwitchLine({ name, ok: false, text: describeOpsError(error) }); }
    } finally {
      setSwitchBusy(false);
      void refresh();
    }
  }

  function toggle(item: OpsSwitch) {
    const on = !item.enabled;
    setSwitchLine(null);
    setPinned({ name: item.name, on: item.enabled });
    if (view.inUse) setSwitchAsk({ name: item.name, on });
    else void send(item.name, on, false);
  }

  const onCount = view.switches.filter((item) => item.enabled).length;
  // The server's rule says when a retry is offered; on a trip that is already built it is a rebuild, and the words say so.
  const rebuild = view.can.retry && isBuiltTripState(view.state);
  const question = (kind: Ask) => (kind === "retry" && rebuild ? REBUILD_QUESTION : QUESTION[kind]);
  const byTitle = (a: OpsSwitch, b: OpsSwitch) => switchTitle(a.name).localeCompare(switchTitle(b.name));
  const sorted = [...view.switches].sort(byTitle);
  const isOnGroup = (item: OpsSwitch) => (pinned && pinned.name === item.name ? pinned.on : item.enabled);
  const onGroup = sorted.filter(isOnGroup);
  // With nothing on, every switch is shown; otherwise the ones that are off fold under a second closed disclosure.
  const shownList = onGroup.length === 0 ? sorted : onGroup;
  const offGroup = onGroup.length === 0 ? [] : sorted.filter((item) => !isOnGroup(item));
  const buttons: Array<{ kind: Ask; label: string; allowed: boolean }> = [
    { kind: "retry", label: rebuild ? "Rebuild" : "Retry", allowed: view.can.retry },
    { kind: "suspend", label: "Suspend", allowed: view.can.suspend },
    { kind: "resume", label: "Resume", allowed: view.can.resume },
  ];

  function renderSwitch(item: OpsSwitch) {
    const asking = switchAsk?.name === item.name ? switchAsk : null;
    const result = switchLine?.name === item.name ? switchLine : null;
    const title = switchTitle(item.name);
    const summary = item.summary ? firstSentence(item.summary) : "";
    return (
      <li key={item.name} className="ops-switch">
        <div className="ops-switch-text">
          <span className="ops-switch-name"><strong>{title}</strong> <code className="ops-raw">{item.name}</code></span>
          {summary ? <span className="subtle ops-summary" title={item.summary}>{summary}</span> : null}
          <span className="subtle ops-source">{sourceWords(item.source)}</span>
        </div>
        <span className="trip-photo-switch">
          <label>
            <input type="checkbox" role="switch" aria-label={title} checked={item.enabled} disabled={switchBusy || busy} onChange={() => toggle(item)} />
            <span>{item.enabled ? "On" : "Off"}</span>
          </label>
        </span>
        {asking ? (
          <div className="ops-confirm" role="group" aria-label={`Confirm ${title}`}>
            <p>{`This trip is in use. Switch ${title} ${asking.on ? "on" : "off"} for ${label}?`}</p>
            <div className="button-row">
              <button className="button button-small ops-primary" type="button" disabled={switchBusy} onClick={() => void send(asking.name, asking.on, true)}>Confirm</button>
              <button className="button button-quiet button-small" type="button" disabled={switchBusy} onClick={() => setSwitchAsk(null)}>Cancel</button>
            </div>
          </div>
        ) : null}
        {result ? <p className={result.ok ? "ops-line ops-switch-result" : "ops-line ops-line-warn ops-switch-result"} role={result.ok ? "status" : "alert"}>{result.text}</p> : null}
      </li>
    );
  }

  return (
    <section className="ops-section" aria-labelledby={headingId}>
      <h2 id={headingId}>Operations</h2>
      <p className="ops-state">{stateLine(view)}</p>

      {ask === null ? (
        buttons.some((b) => b.allowed) ? (
          <div className="button-row ops-buttons">
            {buttons.filter((b) => b.allowed).map((b) => (
              <button key={b.kind} className="button button-quiet button-small" type="button" disabled={busy} onClick={() => { setLine(null); setAsk(b.kind); }}>{b.label}</button>
            ))}
          </div>
        ) : null
      ) : (
        <div className={`ops-confirm${ask === "suspend" ? " ops-confirm-danger" : ""}`} role="group" aria-label={`Confirm ${ask === "retry" && rebuild ? "rebuild" : ask}`}>
          <p>{question(ask)}</p>
          {ask === "suspend" ? (
            <label className="ops-reason">
              <span>Reason</span>
              <input
                value={reason} maxLength={500} autoComplete="off" disabled={busy}
                onChange={(event) => { setReason(event.target.value); if (line && !line.ok) setLine(null); }}
              />
            </label>
          ) : null}
          <div className="button-row">
            <button className={`button button-small${ask === "suspend" ? " ops-danger" : " ops-primary"}`} type="button" disabled={busy} onClick={() => void run(ask)}>Confirm</button>
            <button className="button button-quiet button-small" type="button" disabled={busy} onClick={() => { setAsk(null); setReason(""); }}>Cancel</button>
          </div>
        </div>
      )}
      {line ? <p className={line.ok ? "ops-line" : "ops-line ops-line-warn"} role={line.ok ? "status" : "alert"}>{line.text}</p> : null}

      <details className="alerts-card ops-details">
        <summary>{`Feature switches: ${onCount === 0 ? "none" : onCount} on`}</summary>
        <div className="alerts-body">
          {view.switches.length === 0 ? <p className="subtle">No switches are registered.</p> : (
            <>
              <ul className="ops-switches">{shownList.map((item) => renderSwitch(item))}</ul>
              {offGroup.length > 0 ? (
                <details className="ops-more">
                  <summary>{`${offGroup.length} more, all off`}</summary>
                  <ul className="ops-switches">{offGroup.map((item) => renderSwitch(item))}</ul>
                </details>
              ) : null}
            </>
          )}
        </div>
      </details>
    </section>
  );
}
