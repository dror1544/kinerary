import { useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router-dom";
import {
  addDays, defaultTimeZone, describeHelpfulnessError, fleetKey, formatCount, formatRate, formatSeconds, helpfulnessApi, NOT_RECORDED, rangeSearch, todayIn,
  type HelpfulnessNotes, type HelpfulnessQuery, type Scorecard,
} from "./helpfulness-api";

/**
 * Helpfulness (docs/specs/sprint-10/x-owner-f5-helpfulness.md, 5.2): how the assistant served the people who wrote to it, one row per trip.
 * Every number is a count of recorded events and every rate shows the two counts behind it. The page only reads: its one button changes
 * what is looked at, never anything stored. The range and the time zone live in the URL, so a reload or a shared link shows the same days.
 */

/** The range and zone from the URL, with the defaults for what it leaves out: the last seven days, ending today in the browser's own zone. */
export function useHelpfulnessRange(): { query: HelpfulnessQuery; apply: (next: HelpfulnessQuery) => void } {
  const [params, setParams] = useSearchParams();
  // Taken once per visit: the defaults must not move under a page that stays open past midnight.
  const [opened] = useState(() => ({ at: new Date(), tz: defaultTimeZone() }));
  const tz = params.get("tz") || opened.tz;
  const until = params.get("until") || todayIn(tz, opened.at);
  const from = params.get("from") || addDays(until, -6);
  return { query: { from, until, tz }, apply: (next) => setParams(new URLSearchParams(rangeSearch(next))) };
}

/** From, until and the time zone, with the zone said in words. The error sits under the fields, where the owner is looking. */
export function RangeControl({ query, error, onApply }: { query: HelpfulnessQuery; error: string | null; onApply: (next: HelpfulnessQuery) => void }) {
  const [from, setFrom] = useState(query.from);
  const [until, setUntil] = useState(query.until);
  const [tz, setTz] = useState(query.tz);
  return (
    <>
      <form className="compact-form helpfulness-range" aria-label="Range" onSubmit={(event) => { event.preventDefault(); onApply({ from, until, tz: tz.trim() }); }}>
        <label>From<input type="date" required value={from} onChange={(event) => setFrom(event.target.value)} /></label>
        <label>Until<input type="date" required value={until} onChange={(event) => setUntil(event.target.value)} /></label>
        <label>Time zone (for example Europe/Paris)<input required value={tz} spellCheck={false} autoCapitalize="off" onChange={(event) => setTz(event.target.value)} /></label>
        <button className="button">Show</button>
      </form>
      {error ? <p className="notice notice-inline" role="alert">{error}</p> : null}
      <p className="subtle">{error ? "At most 31 days at a time." : `Days are counted in ${query.tz} time. At most 31 days at a time.`}</p>
    </>
  );
}

export const NOT_RECORDED_SENTENCE = "No messages to the assistant were recorded in this period.";

/** What is not measured and what to read with care, in the API's own sentences. Nothing when the API sent none. */
export function Notes({ notes }: { notes: HelpfulnessNotes }) {
  return (
    <>
      {notes.notMeasurable.length > 0 ? (
        <section aria-labelledby="helpfulness-not-measured">
          <h2 id="helpfulness-not-measured">Not measured</h2>
          <ul className="helpfulness-notes">{notes.notMeasurable.map((item) => <li key={item.key}>{item.reason}</li>)}</ul>
        </section>
      ) : null}
      {notes.caveats.length > 0 ? (
        <section aria-labelledby="helpfulness-caveats">
          <h2 id="helpfulness-caveats">Read with care</h2>
          <ul className="helpfulness-notes">{notes.caveats.map((item) => <li key={item}>{item}</li>)}</ul>
        </section>
      ) : null}
    </>
  );
}

/** The backup model's rate, or the words for a day the ledger has no row for the trip. */
export const backupText = (card: Scorecard) => (card.backupModel.recorded ? formatRate(card.backupModel.overall) : NOT_RECORDED);

export const SCORE_COLUMNS = ["Asked", "Reply delivered", "No reply", "Lost", "Median reply time", "Backup model answered"] as const;

/** The six cells both tables share; on a narrow screen each carries its label, because the table becomes a card. */
export function ScoreCells({ card }: { card: Scorecard }): ReactNode {
  const values = [formatCount(card.asked), formatRate(card.replyDelivered), formatRate(card.noReply), formatRate(card.lostRate), formatSeconds(card.replyP50Ms), backupText(card)];
  return SCORE_COLUMNS.map((label, index) => <td key={label} data-label={label} className={index === 0 ? "num" : undefined}>{values[index]}</td>);
}

export default function HelpfulnessPage() {
  const { query, apply } = useHelpfulnessRange();
  const fleet = useQuery({ queryKey: fleetKey(query), queryFn: () => helpfulnessApi.fleet(query), retry: false });
  const data = fleet.data;
  const linkSearch = rangeSearch(query);
  return (
    <>
      <div className="page-title"><div><p className="eyebrow">How the assistant served people, read-only</p><h1>Helpfulness</h1></div></div>
      <RangeControl key={`${query.from}|${query.until}|${query.tz}`} query={query} error={fleet.error ? describeHelpfulnessError(fleet.error, "fleet") : null} onApply={apply} />
      {fleet.isPending ? <p role="status">Loading helpfulness…</p> : null}
      {data && !data.recorded ? <p>{NOT_RECORDED_SENTENCE}</p> : null}
      {data && data.recorded && data.trips.length === 0 ? <p>No trip had anything recorded in this period.</p> : null}
      {data && data.recorded && data.trips.length > 0 ? (
        <div className="table-scroll">
          <table className="helpfulness-table" aria-label="Helpfulness by trip">
            <thead><tr><th>Trip</th>{SCORE_COLUMNS.map((label, index) => <th key={label} className={index === 0 ? "num" : undefined}>{label}</th>)}</tr></thead>
            <tbody>
              {data.trips.map((trip) => (
                <tr key={trip.tripId}>
                  <td className="helpfulness-trip">
                    <Link to={`/owner/helpfulness/trips/${encodeURIComponent(trip.tripId)}?${linkSearch}`}>{trip.slug}</Link>
                    {trip.retired ? <span className="pill pill-neutral">Retired</span> : null}
                  </td>
                  <ScoreCells card={trip.total} />
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {data && data.recorded ? <Notes notes={data} /> : null}
    </>
  );
}
