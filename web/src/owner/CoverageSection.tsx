// The Cost page's "Coverage" section (owner dashboard F1): the totals above are right for what the ledger holds, and this says what
// it does not hold. Counts, trip names, closed reasons and times only.
import { useQuery } from "@tanstack/react-query";
import { coverageApi, describeNotRead } from "./coverage-api";

const count = (n: number) => n.toLocaleString("en-US");
const when = (iso: string) => new Date(iso).toLocaleString();
const days = (iso: string) => {
  const n = Math.floor((Date.now() - Date.parse(iso)) / 86_400_000);
  return n <= 0 ? "since today" : n === 1 ? "for 1 day" : `for ${n} days`;
};

export function CoverageSection({ from, to, trip, user = null }: { from: string; to: string; trip: string | null; user?: string | null }) {
  // The page's own filters, so the split below is over exactly the calls its totals are over.
  const coverage = useQuery({ queryKey: ["owner-usage-coverage", from, to, trip, user], queryFn: () => coverageApi.coverage({ from, to, trip, user }), retry: false });
  const data = coverage.data;
  return (
    <section aria-label="Coverage">
      <h2>Coverage</h2>
      <p className="subtle">What the totals above do not include, and why some calls have no cost.</p>
      {coverage.isPending && <p role="status">Loading coverage…</p>}
      {/* A status, not an alert: the page's own alerts are about the totals, and this is only the note beneath them failing to load. */}
      {coverage.error && <p className="subtle" role="status">Coverage could not be loaded. The totals above are unaffected.</p>}
      {data && (
        <>
          <h3>Companions</h3>
          {data.companions.lastCheckedAt === null ? (
            <p className="notice" role="alert">No companion has been checked yet. Their calls are recorded only where the worker runs with <code>USAGE_LEDGER_ENABLED=1</code> and can reach the companion host.</p>
          ) : (
            <>
              {data.companions.stale && (
                <p className="notice" role="alert">The companions were last checked {when(data.companions.lastCheckedAt)}. They are read every few minutes, so the worker is not running its usage sweep or cannot reach the companion host. Calls since then are missing from the totals.</p>
              )}
              {data.companions.known === false ? (
                <p>This trip has no companion the usage reading knows of, so there are no companion calls to count for it.</p>
              ) : data.companions.notRead.length === 0 && data.companions.notReadUnassigned === 0 ? (
                <p>{data.companions.read === 1 ? "The companion was read." : `All ${count(data.companions.read)} companions were read.`} Last checked {when(data.companions.lastCheckedAt)}.</p>
              ) : (
                <>
                  <p>{count(data.companions.read)} read, {count(data.companions.notRead.length + data.companions.notReadUnassigned)} not read. Calls made by a companion that is not read are not in the totals. Last checked {when(data.companions.lastCheckedAt)}.</p>
                  <ul aria-label="Companions not read">
                    {data.companions.notRead.map((row) => (
                      <li key={row.tripId}><strong>{row.slug ?? row.tripId}</strong>: {describeNotRead(row.reason)}, {days(row.since)}.</li>
                    ))}
                    {data.companions.notReadUnassigned > 0 && (
                      <li>{count(data.companions.notReadUnassigned)} more that {data.companions.notReadUnassigned === 1 ? "belongs" : "belong"} to no single trip.</li>
                    )}
                  </ul>
                </>
              )}
            </>
          )}

          <h3>Calls with no cost</h3>
          {data.noCost.total === 0 ? <p>Every call in this period has a cost.</p> : (
            <ul aria-label="Calls with no cost">
              {data.noCost.noPrice > 0 && <li><strong>{count(data.noCost.noPrice)}</strong> have token counts but no price for their model. Add a price below if one applies; a subscription login has no per-call price.</li>}
              {data.noCost.deferred > 0 && <li><strong>{count(data.noCost.deferred)}</strong> are companion calls whose cost arrives with the companion's next reading.</li>}
              {data.noCost.noTokens > 0 && <li><strong>{count(data.noCost.noTokens)}</strong> reported no token counts, so no price can apply (Hermes one-shot calls, and calls that failed before a model answered).</li>}
            </ul>
          )}

          <details>
            <summary>How each kind of call is recorded</summary>
            <ul>{data.sources.map((source) => <li key={source.id}><strong>{source.label}.</strong> {source.how}</li>)}</ul>
          </details>
        </>
      )}
    </section>
  );
}
