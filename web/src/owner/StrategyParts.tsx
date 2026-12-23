import { useId } from "react";
import { Link } from "react-router-dom";
import type { ChainEntry } from "./models-api";
import { ChainEditor, tidy } from "./ModelsPage";
import {
  enforcementNote, formatAmount, limitSentence, PERIOD_LABEL, PERSON_SERVICES, SERVICE_LABEL, SUBJECT_LABEL, SWITCH_SERVICES, TIME_NOTE, UNIT_LABEL,
  type Enforcement, type Limit, type LimitEventRow, type LimitInForce, type LimitPeriod, type LimitService, type LimitSubject, type LimitUnit, type StrategyCatalogue,
} from "./strategy-api";

/** The pieces the Profiles page, the account page and the trip page share: the enforcement banner, a use bar, the events table and the limit editor. */

const stamp = (value: string | null) => (value ? new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "");

/** Says plainly, at the top of a section, when limits are saved but not working. Nothing when they are. */
export function EnforcementBanner({ enforcement }: { enforcement: Enforcement }) {
  const note = enforcementNote(enforcement);
  return note ? <p className="notice" role="note">{note}</p> : null;
}

/** This period's use against a limit: a bar, the figures, and what the figure leaves out. */
export function UseBar({ limit }: { limit: Pick<LimitInForce, "service" | "subject" | "unit" | "period" | "amount" | "used" | "estimated" | "leftOutCalls"> }) {
  const amount = limit.amount ?? 0;
  if (limit.used === null) return <p className="subtle">This period's use could not be read.</p>;
  const label = `Use of ${limitSentence(limit)}`;
  return (
    <div>
      <progress aria-label={label} value={Math.min(limit.used, amount)} max={amount || 1} />
      <p className="subtle">
        {formatAmount(limit.unit, limit.used)} of {formatAmount(limit.unit, amount)} used {limit.period === "day" ? "today" : "this month"}
        {limit.estimated ? " (partly estimated)" : ""}
        {limit.leftOutCalls > 0 ? `. ${limit.leftOutCalls} ${limit.leftOutCalls === 1 ? "call is" : "calls are"} not counted` : ""}.
      </p>
    </div>
  );
}

const ACTION: Record<string, string> = { stop: "Stopped", switch: "Switched", unenforced: "Not enforced" };

/** "Stopped or switched": one row per limit reached in a period. */
export function EventsTable({ events, showPerson = true, showTrip = true }: { events: LimitEventRow[]; showPerson?: boolean; showTrip?: boolean }) {
  if (events.length === 0) return <p className="subtle">No one has reached a limit yet.</p>;
  return (
    <table>
      <thead>
        <tr>
          <th>When</th>{showPerson ? <th>Person</th> : null}{showTrip ? <th>Trip</th> : null}<th>Limit</th><th>What happened</th><th className="num">Calls refused</th><th>Told</th>
        </tr>
      </thead>
      <tbody>
        {events.map((event) => (
          <tr key={event.id}>
            <td>{stamp(event.lastAt)}</td>
            {showPerson ? <td>{event.userId && event.userLabel ? <Link to={`/owner/accounts/${event.userId}`}>{event.userLabel}</Link> : "—"}</td> : null}
            {showTrip ? <td>{event.tripId && event.tripLabel ? <Link to={`/owner/trips/${event.tripId}`}>{event.tripLabel}</Link> : "—"}</td> : null}
            <td>
              {limitSentence({ service: event.service as LimitService, subject: event.subject, unit: event.unit, period: event.period, amount: event.amount })}
              <span className="subtle"> · used {formatAmount(event.unit, event.used)}{event.estimated ? " (partly estimated)" : ""}</span>
            </td>
            <td>{ACTION[event.action] ?? event.action}</td>
            <td className="num">{event.callsRefused}</td>
            <td>{event.toldAt ? `Yes, ${stamp(event.toldAt)}` : "No"}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

// ── The limit editor ─────────────────────────────────────────────────────────

/** A limit as it is typed: amounts stay text until they are saved, so a half-typed number is not lost. */
export interface DraftLimit {
  service: LimitService;
  subject: LimitSubject;
  unit: LimitUnit;
  period: LimitPeriod;
  amount: string;
  atLimit: "stop" | "switch";
  chain: ChainEntry[];
  stopAmount: string;
  /** An account switching its profile's limit off: nothing else is set. */
  off: boolean;
}

export const blankLimit = (over: Partial<DraftLimit> = {}): DraftLimit => ({
  service: "all", subject: "user", unit: "tokens", period: "day", amount: "", atLimit: "stop", chain: [], stopAmount: "", off: false, ...over,
});

export function draftOf(limit: Limit): DraftLimit {
  return {
    service: limit.service, subject: limit.subject, unit: limit.unit, period: limit.period,
    amount: limit.amount === null ? "" : String(limit.amount), atLimit: limit.atLimit,
    chain: (limit.switchChain ?? []).map((entry) => ({ runner: entry.runner, model: entry.model })),
    stopAmount: limit.stopAmount === undefined ? "" : String(limit.stopAmount), off: limit.amount === null,
  };
}

const number = (text: string): number | null => (text.trim() !== "" && Number.isFinite(Number(text)) ? Number(text) : null);

/** What is wrong with a typed limit, in a sentence, or null. The form prevents what the server refuses; the server still decides. */
export function draftProblem(draft: DraftLimit): string | null {
  if (draft.off) return null;
  const amount = number(draft.amount);
  if (amount === null || amount <= 0) return "Enter an amount above 0.";
  if (draft.unit === "tokens" && !Number.isInteger(amount)) return "Tokens are counted in whole numbers.";
  if (draft.subject === "user" && !PERSON_SERVICES.includes(draft.service)) return "The group judge and the companion cannot be limited per person. Count each trip instead.";
  if (draft.atLimit === "switch") {
    if (draft.service === "companion") return "The companion cannot switch chain. Choose Stop.";
    if (draft.service === "relay.judge") return "The group judge cannot switch chain. Choose Stop.";
    if (draft.chain.length === 0 || draft.chain.some((entry) => entry.model.trim() === "")) return "Choose the cheaper chain.";
    const stopAt = draft.stopAmount.trim() === "" ? null : number(draft.stopAmount);
    if (draft.stopAmount.trim() !== "" && (stopAt === null || stopAt <= amount)) return "The stop amount must be higher than the amount.";
    if (stopAt !== null && draft.unit === "tokens" && !Number.isInteger(stopAt)) return "Tokens are counted in whole numbers.";
  }
  return null;
}

export function limitOf(draft: DraftLimit): Limit {
  if (draft.off) return { service: draft.service, subject: draft.subject, unit: draft.unit, period: draft.period, amount: null, atLimit: "stop" };
  const stopAt = draft.stopAmount.trim() === "" ? null : number(draft.stopAmount);
  return {
    service: draft.service, subject: draft.subject, unit: draft.unit, period: draft.period, amount: number(draft.amount) ?? 0, atLimit: draft.atLimit,
    ...(draft.atLimit === "switch" ? { switchChain: tidy(draft.chain), ...(stopAt !== null ? { stopAmount: stopAt } : {}) } : {}),
  };
}

/** The runners and the chain length a switch chain on this service has to meet: what every functionality the service serves takes. */
function chainRules(service: LimitService, catalogue: StrategyCatalogue): { runners: string[]; max: number } {
  const served = catalogue.functions.filter((fn) => service === "all" || fn.service === service);
  if (served.length === 0) return { runners: catalogue.runners.map((r) => r.id), max: 4 };
  const runners = served.map((fn) => fn.allowedRunners).reduce((a, b) => a.filter((r) => b.includes(r)));
  return { runners, max: Math.min(...served.map((fn) => fn.maxChain)) };
}

/** One limit as a row of fields. `profile`: an account's own limit has the same fields, and a switched-off entry is shown, not edited. */
export function LimitRow({ index, draft, onChange, onRemove, catalogue, disabled }: {
  index: number; draft: DraftLimit; onChange: (next: DraftLimit) => void; onRemove: () => void; catalogue: StrategyCatalogue; disabled: boolean;
}) {
  const id = useId();
  const n = index + 1;
  const patch = (change: Partial<DraftLimit>) => onChange({ ...draft, ...change });
  const problem = draftProblem(draft);
  if (draft.off) {
    return (
      <div role="group" aria-label={`Limit ${n}`} className="models-companion">
        <p>Switched off for this person: {SERVICE_LABEL[draft.service]}, {SUBJECT_LABEL[draft.subject]}, {UNIT_LABEL[draft.unit]} {PERIOD_LABEL[draft.period]}.</p>
        <div className="button-row"><button className="button button-quiet" type="button" disabled={disabled} onClick={onRemove}>Turn it back on</button></div>
      </div>
    );
  }
  const rules = chainRules(draft.service, catalogue);
  const runnerChoices = catalogue.runners.filter((runner) => rules.runners.includes(runner.id)).map((runner) => ({ id: runner.id, label: runner.label }));
  const suggestions = (runner: string) => catalogue.runners.find((r) => r.id === runner)?.suggestions ?? [];
  const personOk = (service: LimitService) => PERSON_SERVICES.includes(service);
  function chooseService(service: LimitService) {
    // The form never builds what the server refuses: a service that has no person is counted per trip, and the companion only stops.
    onChange({ ...draft, service, subject: draft.subject === "user" && !personOk(service) ? "trip" : draft.subject, atLimit: service === "companion" ? "stop" : draft.atLimit });
  }
  function chooseAtLimit(atLimit: "stop" | "switch") {
    const first = runnerChoices[0];
    patch({ atLimit, chain: atLimit === "switch" && draft.chain.length === 0 && first ? [{ runner: first.id, model: suggestions(first.id)[0] ?? "" }] : draft.chain });
  }
  return (
    <div role="group" aria-label={`Limit ${n}`} className="models-companion">
      <div className="field-row">
        <label>Service
          <select value={draft.service} disabled={disabled} onChange={(event) => chooseService(event.target.value as LimitService)}>
            {catalogue.services.map((service) => <option key={service} value={service}>{SERVICE_LABEL[service]}</option>)}
          </select>
        </label>
        <label>Counts
          <select value={draft.subject} disabled={disabled} onChange={(event) => patch({ subject: event.target.value as LimitSubject })}>
            {catalogue.subjects.map((subject) => <option key={subject} value={subject} disabled={subject === "user" && !personOk(draft.service)}>{SUBJECT_LABEL[subject]}</option>)}
          </select>
        </label>
      </div>
      <div className="field-row">
        <label>Unit
          <select value={draft.unit} disabled={disabled} onChange={(event) => patch({ unit: event.target.value as LimitUnit })}>
            {catalogue.units.map((unit) => <option key={unit} value={unit}>{UNIT_LABEL[unit]}</option>)}
          </select>
        </label>
        <label>Period
          <select value={draft.period} disabled={disabled} onChange={(event) => patch({ period: event.target.value as LimitPeriod })}>
            {catalogue.periods.map((period) => <option key={period} value={period}>{PERIOD_LABEL[period]}</option>)}
          </select>
        </label>
      </div>
      <label>Amount
        <input type="number" inputMode="decimal" min="0" step={draft.unit === "tokens" ? "1" : "any"} value={draft.amount} disabled={disabled} onChange={(event) => patch({ amount: event.target.value })} />
      </label>
      <label>At the limit
        <select value={draft.atLimit} disabled={disabled} onChange={(event) => chooseAtLimit(event.target.value as "stop" | "switch")}>
          <option value="stop">Stop</option>
          <option value="switch" disabled={!SWITCH_SERVICES.includes(draft.service)}>Switch to a cheaper chain</option>
        </select>
      </label>
      {draft.service === "companion" ? <p className="subtle">The companion can only be stopped. Its chain changes only when it is rolled out.</p> : null}
      {draft.atLimit === "switch" ? (
        <>
          <ChainEditor draft={draft.chain} onChange={(chain) => patch({ chain })} choices={runnerChoices} suggestionsFor={suggestions} disabled={disabled} kindName="Runner" listId={`${id}-chain`} />
          {draft.chain.length < rules.max ? (
            <div className="button-row">
              <button className="button button-quiet" type="button" disabled={disabled} onClick={() => {
                const first = runnerChoices[0];
                patch({ chain: [...draft.chain, { runner: first?.id ?? "", model: first ? suggestions(first.id)[0] ?? "" : "" }] });
              }}>+ Add fallback</button>
            </div>
          ) : null}
          <label>Stop at (optional)
            <input type="number" inputMode="decimal" min="0" step={draft.unit === "tokens" ? "1" : "any"} value={draft.stopAmount} disabled={disabled} onChange={(event) => patch({ stopAmount: event.target.value })} />
          </label>
          {draft.stopAmount.trim() === "" ? <p className="subtle">The cheaper chain has no ceiling.</p> : null}
        </>
      ) : null}
      {problem ? <p className="subtle" role="note">{problem}</p> : null}
      <div className="button-row"><button className="button button-quiet" type="button" disabled={disabled} onClick={onRemove}>Remove limit {n}</button></div>
    </div>
  );
}

export { TIME_NOTE };
