import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ownerApi } from "./owner-api";
import {
  describeCheckError, PROVIDER_STATUS_KEY, PROVIDER_STATUS_REFRESH_MS, providerStatusApi, statusLines,
  type ProviderStatus, type ProviderStatusEntry,
} from "./provider-status-api";

/**
 * What a provider says about itself, under each card on the Models page (docs/specs/sprint-10/x-owner-f6-provider-status-alerts.md,
 * section 7): at most three short lines, each only when it has something to say. The block is read every 30 seconds and the lines are
 * drawn from the data in hand, so a refresh never swaps them for a loading line. Nothing here is a credential or a provider's answer.
 */

/** The one status read for the whole section. A failed read keeps what the last good one said. */
export function useProviderStatus() {
  return useQuery({ queryKey: PROVIDER_STATUS_KEY, queryFn: providerStatusApi.get, refetchInterval: PROVIDER_STATUS_REFRESH_MS, retry: false });
}

/** The lines of one card. Nothing at all, not even an empty list, when the provider has nothing to say. */
export function ProviderStatusLines({ entry }: { entry: ProviderStatusEntry | undefined }) {
  if (!entry) return null;
  const lines = statusLines(entry, new Date());
  if (lines.length === 0) return null;
  return (
    <ul className="provider-lines" aria-label="Provider status">
      {lines.map((line) => <li key={line.key} className={`provider-line provider-line-${line.tone}`}>{line.text}</li>)}
    </ul>
  );
}

/** A provider the stored ledger names but the page has no card for: its own small card, and only when it has a line to show. */
export function OtherProviders({ entries }: { entries: ProviderStatusEntry[] }) {
  const shown = entries.filter((entry) => statusLines(entry, new Date()).length > 0);
  if (shown.length === 0) return null;
  return (
    <>
      <h3 className="models-companions-heading">Other providers seen in the usage ledger</h3>
      <div className="models-grid">
        {shown.map((entry) => (
          <section key={entry.id} className="models-card" aria-label={entry.label}>
            <div className="models-card-head"><h3>{entry.label}</h3></div>
            <ProviderStatusLines entry={entry} />
          </section>
        ))}
      </div>
    </>
  );
}

/**
 * The section's one control and its two quiet sentences. "Check keys now" unseals the saved keys on the server, so it is offered to a
 * signed-in session only; a refusal or a check too soon after the last is said in a sentence under it.
 */
export function ProviderStatusBar({ status }: { status: { data: ProviderStatus | undefined; isPending: boolean; isError: boolean } }) {
  const queryClient = useQueryClient();
  const session = useQuery({ queryKey: ["owner-session"], queryFn: ownerApi.session, retry: false, staleTime: 60_000 });
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const bySession = session.data?.via === "session";

  async function run() {
    setBusy(true);
    setProblem(null);
    try {
      queryClient.setQueryData<ProviderStatus>(PROVIDER_STATUS_KEY, await providerStatusApi.check());
    } catch (failure) {
      setProblem(describeCheckError(failure));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="provider-status-bar">
      {bySession ? <button className="button button-quiet" type="button" disabled={busy} onClick={() => void run()}>{busy ? "Checking…" : "Check keys now"}</button> : null}
      {status.data && !status.data.checksEnabled ? <p className="subtle">Daily key checks are off. Keys are checked only when you ask.</p> : null}
      {!status.data && status.isError ? <p className="subtle">Provider status could not be loaded.</p> : null}
      {!status.data && status.isPending ? <p className="subtle">Loading provider status…</p> : null}
      {problem ? <p className="subtle" role="status">{problem}</p> : null}
    </div>
  );
}
