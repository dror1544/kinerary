import { useEffect, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import {
  alertLine, alertsApi, ALERTS_KEY, alertsSummary, describeAlertsError, draftFrom, NOT_A_NUMBER, sameDraft, thresholdsFrom,
  type AlertsBody, type AlertSubject, type ThresholdDraft,
} from "./alerts-api";

/**
 * The Alerts section of the Cost page (docs/specs/sprint-10/x-owner-f6-provider-status-alerts.md, section 7): three limits the owner can
 * change and the alerts of the last 14 days. A native disclosure, closed, whose summary says the state in a few words. An empty field
 * means that alert is off, and is said once.
 */

const SHOWN = 10;

function Subject({ subject }: { subject: AlertSubject }) {
  const id = encodeURIComponent(subject.id);
  if (subject.kind === "trip") return <Link to={`/owner/trips/${id}`}>{subject.text}</Link>;
  if (subject.kind === "account") return <Link to={`/owner/accounts/${id}`}>{subject.text}</Link>;
  return <>{subject.text}</>;
}

function RecentAlerts({ alerts }: { alerts: AlertsBody["alerts"] }) {
  const [all, setAll] = useState(false);
  if (alerts.length === 0) return <p className="subtle">No alerts in the last 14 days.</p>;
  const shown = all ? alerts : alerts.slice(0, SHOWN);
  return (
    <>
      <h4>Recent alerts</h4>
      <ul className="alerts-list" aria-label="Recent alerts">
        {shown.map((alert) => {
          const line = alertLine(alert);
          return (
            <li key={alert.id}>
              {line.day} · {line.before}{line.subject ? <Subject subject={line.subject} /> : null}{line.after}{line.state ? ` · ${line.state}` : ""}
            </li>
          );
        })}
      </ul>
      {alerts.length > SHOWN && !all ? <button className="text-button" type="button" onClick={() => setAll(true)}>Show all {alerts.length}</button> : null}
      <p className="subtle alerts-note">Days are UTC days.</p>
    </>
  );
}

const FIELDS: Array<{ key: keyof ThresholdDraft; unit: string }> = [
  { key: "tripDailyUsd", unit: "$ per trip per day" },
  { key: "accountDailyUsd", unit: "$ per account per day" },
  { key: "backupRatePercent", unit: "% of calls answered by a backup" },
];

function Thresholds({ body }: { body: AlertsBody }) {
  const queryClient = useQueryClient();
  const saved = draftFrom(body.settings);
  const savedKey = JSON.stringify(saved);
  const [draft, setDraft] = useState<ThresholdDraft>(saved);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  // What the server holds changed (this save, or another session's): take it. A read that found nothing new leaves what is typed alone.
  useEffect(() => { setDraft(JSON.parse(savedKey) as ThresholdDraft); }, [savedKey]);
  const dirty = !sameDraft(draft, saved);

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!dirty || busy) return;
    const thresholds = thresholdsFrom(draft);
    if (!thresholds) { setMessage({ kind: "error", text: NOT_A_NUMBER }); return; }
    setBusy(true);
    setMessage(null);
    try {
      queryClient.setQueryData<AlertsBody>(ALERTS_KEY, await alertsApi.save(thresholds));
      setMessage({ kind: "ok", text: "Saved." });
    } catch (failure) {
      setMessage({ kind: "error", text: describeAlertsError(failure) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="alerts-form" aria-label="Alert limits" onSubmit={(event) => void save(event)}>
      <p className="subtle">Alert when a day goes over:</p>
      {FIELDS.map((field) => (
        <label key={field.key} className="alerts-field">
          <input
            inputMode="decimal" autoComplete="off" spellCheck={false} value={draft[field.key]} disabled={busy}
            onChange={(event) => { setDraft({ ...draft, [field.key]: event.target.value }); setMessage(null); }}
          />
          <span>{field.unit}</span>
        </label>
      ))}
      <p className="subtle">Leave a field empty to switch that alert off.</p>
      <div className="button-row">
        <button className="button" type="submit" disabled={!dirty || busy}>Save</button>
      </div>
      {message?.kind === "ok" ? <p className="models-ok" role="status">{message.text}</p> : null}
      {message?.kind === "error" ? <p className="notice notice-inline" role="alert">{message.text}</p> : null}
    </form>
  );
}

export default function AlertsSection() {
  const alerts = useQuery({ queryKey: ALERTS_KEY, queryFn: alertsApi.get, retry: false });
  const body = alerts.data;
  const summary = body ? alertsSummary(body, new Date()) : alerts.isError ? "Alerts: could not be loaded" : "Alerts";
  return (
    <details className="alerts-card">
      <summary>{summary}</summary>
      <div className="alerts-body">
        {!body && alerts.isPending ? <p className="subtle">Loading alerts…</p> : null}
        {!body && alerts.isError ? <p className="subtle">The alerts could not be loaded.</p> : null}
        {body ? (
          <>
            {!body.enabled ? <p className="subtle">Alerts are off on this server. Nothing is checked or sent. You can still set the limits.</p> : null}
            {body.enabled && body.destination === "none" ? <p className="subtle">Alerts are recorded here but not sent anywhere.</p> : null}
            <Thresholds body={body} />
            {body.enabled || body.alerts.length > 0 ? <RecentAlerts alerts={body.alerts} /> : null}
          </>
        ) : null}
      </div>
    </details>
  );
}
