import { useId, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "react-router-dom";
import { OwnerApiError } from "./owner-api";
import {
  dayLabel, describeHelpfulnessError, formatCount, formatLatency, formatRate, helpfulnessApi, rangeSearch, serviceName, tripKey,
  type Scorecard,
} from "./helpfulness-api";
import { backupText, Notes, NOT_RECORDED_SENTENCE, RangeControl, SCORE_COLUMNS, ScoreCells, useHelpfulnessRange } from "./HelpfulnessPage";

/**
 * One trip's scorecard (docs/specs/sprint-10/x-owner-f5-helpfulness.md, 4 and 5.2): the total for the range, every line of the spec's table under a
 * plain heading, then one row per day that has anything recorded, newest first. A rate shows its two counts; "no data" means there was nothing to
 * divide, which is not the same as 0%. The page only reads.
 */

function Line({ label, children, detail }: { label: string; children: ReactNode; detail?: ReactNode }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{children}{detail ? <span className="subtle"> {detail}</span> : null}</dd>
    </div>
  );
}
function Group({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <section className="models-card helpfulness-group" aria-labelledby={id}>
      <h3 id={id}>{title}</h3>
      <dl className="helpfulness-facts">{children}</dl>
    </section>
  );
}
const outOf = (count: number, of: number, what: string) => `${formatCount(count)} of ${formatCount(of)} ${what}`;

function TotalCard({ card }: { card: Scorecard }) {
  const backup = card.backupModel;
  return (
    <div className="models-grid helpfulness-cards">
      <Group title="Did people get a reply">
        <Line label="Asked the assistant" detail={`${formatCount(card.forwarded)} passed to the assistant, ${formatCount(card.toRelay)} handled by the relay, ${formatCount(card.lost)} lost`}>{formatCount(card.asked)}</Line>
        <Line label="Reply delivered">{formatRate(card.replyDelivered)}</Line>
        <Line label="No reply">{formatRate(card.noReply)}</Line>
        <Line label="Lost (nothing could take it)">{formatRate(card.lostRate)}</Line>
        <Line label="Reply time, median">{formatLatency(card.replyP50Ms)}</Line>
        <Line label="Reply time, 95th">{formatLatency(card.replyP95Ms)}</Line>
        <Line label="Silent when named">{formatCount(card.silentWhenNamed)}</Line>
        <Line label="Replies the platform refused">{`${formatCount(card.repliesRefused)}, beside ${formatCount(card.repliesDelivered)} delivered`}</Line>
      </Group>
      <Group title="What its tools returned">
        <Line label="Tool calls that returned data">{formatRate(card.toolGrounded)}</Line>
        <Line label="Tool calls that found nothing">
          {formatRate(card.toolMissing)}
          {card.missingByTool.length > 0 ? (
            <>
              <span className="subtle"> Most often:</span>
              <ul className="helpfulness-notes">{card.missingByTool.map((item) => <li key={item.tool}><code>{item.tool}</code>: {formatCount(item.count)}</li>)}</ul>
            </>
          ) : null}
        </Line>
        <Line label="Tool calls that failed">{outOf(card.toolFailed, card.toolOutcomes, card.toolOutcomes === 1 ? "tool call" : "tool calls")}</Line>
      </Group>
      <Group title="Models">
        <Line label="Backup model answered" detail={backup.recorded ? undefined : "The usage ledger has no row for this trip on these days."}>
          {backupText(card)}
          {backup.recorded && backup.byService.length > 0 ? (
            <ul className="helpfulness-notes">{backup.byService.map((item) => <li key={item.service}>{serviceName(item.service)}: {formatRate(item.rate)}</li>)}</ul>
          ) : null}
        </Line>
      </Group>
      <Group title="In the group">
        <Line label="Group messages addressed to it">{formatRate(card.groupAddressed)}</Line>
        <Line label="Judge had no answer">{formatRate(card.judgeNoAnswer)}</Line>
        <Line label="Asked again after being ignored" detail="An estimate: the judge said no and the same person asked again by name within three minutes.">{formatRate(card.askedAgain)}</Line>
      </Group>
      <Group title="Documents and settings">
        <Line label="Corrections proposed from documents">{card.documentReads === 0 ? "no documents read" : outOf(card.correctionsProposed, card.documentReads, card.documentReads === 1 ? "document read" : "document reads")}</Line>
        <Line label="Asked it to speak less">{formatCount(card.proactiveLowered)}</Line>
        <Line label="Asked it to speak more">{formatCount(card.proactiveRaised)}</Line>
      </Group>
    </div>
  );
}

export default function HelpfulnessTripPage() {
  const { id = "" } = useParams();
  const { query, apply } = useHelpfulnessRange();
  const view = useQuery({ queryKey: tripKey(id, query), queryFn: () => helpfulnessApi.trip(id, query), retry: false });
  const backTo = `/owner/helpfulness?${rangeSearch(query)}`;
  if (view.error instanceof OwnerApiError && view.error.status === 404) return <><h1>Helpfulness</h1><p>{describeHelpfulnessError(view.error)}</p><Link className="text-button" to={backTo}>Back to helpfulness</Link></>;
  const data = view.data;
  return (
    <>
      <div className="page-title">
        <div><p className="eyebrow">Helpfulness, read-only</p><h1>{data?.trip.slug ?? "Trip"}</h1></div>
        <span className="helpfulness-links">
          {data?.trip.retired ? <span className="pill pill-neutral">Retired</span> : null}
          <Link className="text-button" to={backTo}>All trips</Link>
          <Link className="text-button" to={`/owner/trips/${encodeURIComponent(id)}`}>Trip page</Link>
        </span>
      </div>
      <RangeControl key={`${query.from}|${query.until}|${query.tz}`} query={query} error={view.error ? describeHelpfulnessError(view.error) : null} onApply={apply} />
      {view.isPending ? <p role="status">Loading helpfulness…</p> : null}
      {data && !data.recorded ? <p>{NOT_RECORDED_SENTENCE}</p> : null}
      {data && data.recorded && data.days.length === 0 ? <p>Nothing was recorded for this trip in this period.</p> : null}
      {data && !(data.recorded && data.days.length > 0) && data.total.backupModel.recorded ? (
        // The backup-model line comes from the usage ledger, so it stands even where no assistant event was recorded (spec section 4).
        <p>Backup model answered, from the usage ledger: {backupText(data.total)}.</p>
      ) : null}
      {data && data.recorded && data.days.length > 0 ? (
        <>
          <h2>Total for the period</h2>
          <TotalCard card={data.total} />
          <h2>Day by day</h2>
          <div className="table-scroll">
            <table className="helpfulness-table" aria-label="Day by day">
              <thead><tr><th>Day</th>{SCORE_COLUMNS.map((label, index) => <th key={label} className={index === 0 ? "num" : undefined}>{label}</th>)}</tr></thead>
              <tbody>
                {data.days.map((day) => (
                  <tr key={day.day}>
                    <td className="helpfulness-trip" data-label="Day"><time dateTime={day.day}>{dayLabel(day.day)}</time></td>
                    <ScoreCells card={day.card} />
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      ) : null}
      {data && data.recorded ? <Notes notes={data} /> : null}
    </>
  );
}
