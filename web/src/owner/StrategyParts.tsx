import { useId, useState } from "react";
import { Link } from "react-router-dom";
import type { ChainEntry } from "./models-api";
import { ChainEditor, tidy } from "./ModelsPage";
import {
  atLimitSentence, capitalised, enforcementNote, formatAmount, formatFigure, formatStamp, grouped, keyOf, limitSentence, PERIOD_LABEL, PERSON_SERVICES, serviceLabel, SERVICE_LABEL,
  NEVER_STOPS, SUBJECT_LABEL, SWITCH_SERVICES, TIME_NOTE, UNIT_LABEL,
  type Enforcement, type Limit, type LimitEventRow, type LimitInForce, type LimitPeriod, type LimitService, type LimitSubject, type LimitUnit, type StrategyCatalogue,
} from "./strategy-api";

/** The pieces the Profiles page, the account page and the trip page share: the enforcement banner, a use bar, the events table and the limit editor. */

/** Says plainly, at the top of a section, when limits are saved but not working. Nothing when they are. */
export function EnforcementBanner({ enforcement }: { enforcement: Enforcement }) {
  const note = enforcementNote(enforcement);
  return note ? <p className="notice" role="note">{note}</p> : null;
}

/** This period's use against a limit: a bar (warm from 80%, red past 100%), the figures with the percentage, and what the figure leaves out. */
export function UseBar({ limit }: { limit: Pick<LimitInForce, "service" | "subject" | "unit" | "period" | "amount" | "used" | "estimated" | "leftOutCalls"> }) {
  const amount = limit.amount ?? 0;
  if (limit.used === null) return <p className="subtle">This period's use could not be read.</p>;
  const label = `Use of ${limitSentence(limit)}`;
  const share = amount > 0 ? limit.used / amount : null;
  const percent = share === null ? null : Math.round(share * 100);
  const over = share !== null && limit.used > amount;
  const tone = over ? " use-bar-over" : share !== null && share >= 0.8 ? " use-bar-warn" : "";
  const notes = [percent === null ? null : `${grouped(percent)}%`, limit.estimated ? "partly estimated" : null].filter((part) => part !== null).join(", ");
  return (
    <div className={`use-bar${tone}`}>
      {over ? <span className="pill pill-off">Over the limit</span> : null}
      <progress aria-label={label} value={Math.min(limit.used, amount)} max={amount || 1} />
      <p className="subtle">
        {formatFigure(limit.unit, limit.used)} of {formatAmount(limit.unit, amount)} used {limit.period === "day" ? "today" : "this month"}
        {notes ? ` (${notes})` : ""}
        {limit.leftOutCalls > 0 ? `. ${limit.leftOutCalls} ${limit.leftOutCalls === 1 ? "call is" : "calls are"} not counted` : ""}.
      </p>
    </div>
  );
}

const ACTION: Record<string, string> = { stop: "Stopped", switch: "Switched", unenforced: "Reached, not enforced" };

/** "Stopped or switched": one row per limit reached in a period. It scrolls sideways inside its own box when the screen is narrower than it is. */
export function EventsTable({ events, showPerson = true, showTrip = true }: { events: LimitEventRow[]; showPerson?: boolean; showTrip?: boolean }) {
  if (events.length === 0) return <p className="subtle">No one has reached a limit yet.</p>;
  return (
    <div className="table-scroll">
      <table className="events-table">
        <thead>
          <tr>
            <th>When</th>{showPerson ? <th>Person</th> : null}{showTrip ? <th>Trip</th> : null}<th>Limit</th><th>What happened</th><th className="num">Calls refused</th><th>Told</th>
          </tr>
        </thead>
        <tbody>
          {events.map((event) => {
            // A limit that was reached but not enforced refused nothing and told no one: a dash, not a "0" or a "No" that reads as a failure to tell.
            const enforced = event.action !== "unenforced";
            return (
              <tr key={event.id}>
                <td className="nowrap">{formatStamp(event.lastAt)}</td>
                {showPerson ? <td className="nowrap">{event.userId && event.userLabel ? <Link to={`/owner/accounts/${event.userId}`}>{event.userLabel}</Link> : "—"}</td> : null}
                {showTrip ? <td className="nowrap">{event.tripId && event.tripLabel ? <Link to={`/owner/trips/${event.tripId}`}>{event.tripLabel}</Link> : "—"}</td> : null}
                <td>
                  {limitSentence({ service: event.service as LimitService, subject: event.subject, unit: event.unit, period: event.period, amount: event.amount })}
                  <span className="subtle"> · used {formatAmount(event.unit, event.used)}{event.estimated ? " (partly estimated)" : ""}</span>
                </td>
                <td>{ACTION[event.action] ?? event.action}</td>
                <td className="num">{enforced ? grouped(event.callsRefused) : "—"}</td>
                <td className="nowrap">{!enforced ? "—" : event.toldAt ? `Yes, ${formatStamp(event.toldAt)}` : "No"}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

// ── The limit editor ─────────────────────────────────────────────────────────

/** A limit as it is typed: amounts stay text until they are saved, so a half-typed number is not lost. */
export interface DraftLimit {
  /** Which card this is, whatever its place in the list: opening and closing a card follows it, and removing another card does not move it. */
  uid: string;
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

let drafted = 0;
const nextUid = () => `limit-${++drafted}`;

export const blankLimit = (over: Partial<DraftLimit> = {}): DraftLimit => ({
  uid: nextUid(), service: "all", subject: "user", unit: "tokens", period: "day", amount: "", atLimit: "stop", chain: [], stopAmount: "", off: false, ...over,
});

export function draftOf(limit: Limit): DraftLimit {
  return {
    uid: nextUid(), service: limit.service, subject: limit.subject, unit: limit.unit, period: limit.period,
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

/** The first thing wrong in a list of limits, named by its card ("Limit 2: enter an amount above 0."), or null. The Save button is held back by it. */
export function limitsProblem(drafts: DraftLimit[]): string | null {
  for (const [index, draft] of drafts.entries()) {
    const problem = draftProblem(draft);
    if (problem) return `Limit ${index + 1}: ${problem.charAt(0).toLowerCase()}${problem.slice(1)}`;
  }
  const duplicate = drafts.findIndex((draft, i) => drafts.findIndex((other) => keyOf(other) === keyOf(draft)) !== i);
  return duplicate >= 0 ? `Limit ${duplicate + 1}: counts the same thing as another limit. Keep one.` : null;
}

/** The runners and the chain length a switch chain on this service has to meet: what every functionality the service serves takes. */
function chainRules(service: LimitService, catalogue: StrategyCatalogue): { runners: string[]; max: number } {
  const served = catalogue.functions.filter((fn) => service === "all" || fn.service === service);
  if (served.length === 0) return { runners: catalogue.runners.map((r) => r.id), max: 4 };
  const runners = served.map((fn) => fn.allowedRunners).reduce((a, b) => a.filter((r) => b.includes(r)));
  return { runners, max: Math.min(...served.map((fn) => fn.maxChain)) };
}

/** "Interview answers: up to $2.00 a month for each person." The one sentence for a limit that is not in force with a use bar. */
export function limitPhrase(limit: Pick<Limit, "service" | "subject" | "unit" | "period" | "amount">): string {
  return `${serviceLabel(limit.service)}: ${limit.amount === null ? "switched off" : `up to ${formatAmount(limit.unit, limit.amount)} ${PERIOD_LABEL[limit.period]}`} for ${SUBJECT_LABEL[limit.subject]}.`;
}
/** The phrase, and for a limit that switches chain, what it switches to: one line for a list. */
export function limitLine(limit: Limit, runners?: ReadonlyArray<{ id: string; label: string }>): string {
  return limit.amount !== null && limit.atLimit === "switch" ? `${limitPhrase(limit)} ${atLimitSentence(limit, runners)}` : limitPhrase(limit);
}

/** What the typed amount comes to, under the field, in its unit: "200,000 tokens a day". Nothing until it is a number. */
function Echo({ unit, text, per }: { unit: LimitUnit; text: string; per?: string }) {
  const value = number(text);
  if (value === null || value <= 0 || (unit === "tokens" && !Number.isInteger(value))) return null;
  return <p className="field-echo subtle">{formatAmount(unit, value)}{per ? ` ${per}` : ""}</p>;
}

/** One limit as a card of fields. A switched-off entry is shown, not edited. */
export function LimitRow({ index, draft, onChange, onRemove, onDone, catalogue, disabled }: {
  index: number; draft: DraftLimit; onChange: (next: DraftLimit) => void; onRemove: () => void; onDone?: () => void; catalogue: StrategyCatalogue; disabled: boolean;
}) {
  const id = useId();
  const n = index + 1;
  const patch = (change: Partial<DraftLimit>) => onChange({ ...draft, ...change });
  const problem = draftProblem(draft);
  if (draft.off) {
    return (
      <div role="group" aria-label={`Limit ${n}`} className="models-companion limit-card">
        <h4>Limit {n}</h4>
        <p>Switched off for this person: {SERVICE_LABEL[draft.service]}, {SUBJECT_LABEL[draft.subject]}, {UNIT_LABEL[draft.unit]} {PERIOD_LABEL[draft.period]}.</p>
        <div className="button-row"><button className="button button-quiet" type="button" disabled={disabled} onClick={onRemove}>Turn it back on</button></div>
      </div>
    );
  }
  // The two ways a stored companion limit can be wrong already say so in the problem below; the note about what the companion can do would repeat it.
  const companionRefused = draft.service === "companion" && (draft.subject === "user" || draft.atLimit === "switch");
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
    <div role="group" aria-label={`Limit ${n}`} className="models-companion limit-card">
      <h4>Limit {n}</h4>
      <div className="field-row">
        <label>Service
          <select value={draft.service} disabled={disabled} onChange={(event) => chooseService(event.target.value as LimitService)}>
            {catalogue.services.map((service) => <option key={service} value={service}>{SERVICE_LABEL[service]}</option>)}
          </select>
        </label>
        <label>Counts
          <select value={draft.subject} disabled={disabled} onChange={(event) => patch({ subject: event.target.value as LimitSubject })}>
            {catalogue.subjects.map((subject) => <option key={subject} value={subject} disabled={subject === "user" && !personOk(draft.service)}>{capitalised(SUBJECT_LABEL[subject])}</option>)}
          </select>
        </label>
      </div>
      <div className="field-row">
        <label>Unit
          <select value={draft.unit} disabled={disabled} onChange={(event) => patch({ unit: event.target.value as LimitUnit })}>
            {catalogue.units.map((unit) => <option key={unit} value={unit}>{capitalised(UNIT_LABEL[unit])}</option>)}
          </select>
        </label>
        <label>Period
          <select value={draft.period} disabled={disabled} onChange={(event) => patch({ period: event.target.value as LimitPeriod })}>
            {catalogue.periods.map((period) => <option key={period} value={period}>{capitalised(PERIOD_LABEL[period])}</option>)}
          </select>
        </label>
      </div>
      <div className="field-stack">
        <label>Amount
          <input type="number" inputMode="decimal" min="0" step={draft.unit === "tokens" ? "1" : "any"} value={draft.amount} disabled={disabled} onChange={(event) => patch({ amount: event.target.value })} />
        </label>
        <Echo unit={draft.unit} text={draft.amount} per={PERIOD_LABEL[draft.period]} />
      </div>
      <label>At the limit
        <select value={draft.atLimit} disabled={disabled} onChange={(event) => chooseAtLimit(event.target.value as "stop" | "switch")}>
          <option value="stop">Stop</option>
          <option value="switch" disabled={!SWITCH_SERVICES.includes(draft.service)}>Switch to a cheaper chain</option>
        </select>
      </label>
      {draft.service === "companion" && !companionRefused ? <p className="subtle">The companion can only be stopped. Its chain changes only when it is rolled out.</p> : null}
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
          <div className="field-stack">
            <label>Stop at (optional)
              <input type="number" inputMode="decimal" min="0" step={draft.unit === "tokens" ? "1" : "any"} value={draft.stopAmount} disabled={disabled} onChange={(event) => patch({ stopAmount: event.target.value })} />
            </label>
            <Echo unit={draft.unit} text={draft.stopAmount} />
          </div>
          {draft.stopAmount.trim() === "" ? <p className="subtle">{NEVER_STOPS}</p> : null}
        </>
      ) : null}
      {problem ? <p className="notice notice-inline" role="note">{problem}</p> : null}
      <div className="button-row">
        {onDone ? <button className="button button-quiet" type="button" disabled={disabled || problem !== null} aria-label={`Done with limit ${n}`} onClick={onDone}>Done</button> : null}
        <button className="button button-quiet" type="button" disabled={disabled} onClick={onRemove}>Remove limit {n}</button>
      </div>
    </div>
  );
}

/**
 * The limits of a profile or of one account, each shown as its one-line sentence with Edit and Remove, and opened into its fields only while it is
 * being edited or is new (a profile can carry forty, and forty open cards are six thousand pixels). A card that already has a problem opens by itself.
 */
export function LimitEditorList({ drafts, onChange, catalogue, disabled, opened }: {
  drafts: DraftLimit[]; onChange: (next: DraftLimit[]) => void; catalogue: StrategyCatalogue; disabled: boolean;
  /** A card to open from the start: the one a person asked to change. */
  opened?: string;
}) {
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set([...drafts.filter((draft) => draftProblem(draft) !== null).map((draft) => draft.uid), ...(opened ? [opened] : [])]));
  const reached = drafts.length >= catalogue.caps.maxLimits;
  const toggle = (uid: string, shown: boolean) => setOpen((current) => { const next = new Set(current); if (shown) next.add(uid); else next.delete(uid); return next; });
  return (
    <div className="limit-editor">
      <div className="limit-list">
        {drafts.map((draft, index) => {
          const n = index + 1;
          const replace = (next: DraftLimit) => onChange(drafts.map((d) => (d.uid === draft.uid ? next : d)));
          const remove = () => onChange(drafts.filter((d) => d.uid !== draft.uid));
          if (draft.off || open.has(draft.uid)) {
            return <LimitRow key={draft.uid} index={index} draft={draft} catalogue={catalogue} disabled={disabled} onChange={replace} onRemove={remove} onDone={draft.off ? undefined : () => toggle(draft.uid, false)} />;
          }
          return (
            <div key={draft.uid} className="models-companion limit-card limit-summary">
              <h4>Limit {n}</h4>
              <p>{limitLine(limitOf(draft), catalogue.runners)}</p>
              <div className="button-row">
                <button className="button button-quiet" type="button" disabled={disabled} aria-label={`Edit limit ${n}`} onClick={() => toggle(draft.uid, true)}>Edit</button>
                <button className="button button-quiet" type="button" disabled={disabled} aria-label={`Remove limit ${n}`} onClick={remove}>Remove</button>
              </div>
            </div>
          );
        })}
      </div>
      <div className="button-row limit-add">
        <button className="button button-quiet" type="button" disabled={disabled || reached} onClick={() => {
          const blank = blankLimit();
          toggle(blank.uid, true);
          onChange([...drafts, blank]);
        }}>+ Add a limit</button>
        {reached ? <span className="subtle">At most {catalogue.caps.maxLimits} limits.</span> : null}
      </div>
    </div>
  );
}

export { TIME_NOTE };
