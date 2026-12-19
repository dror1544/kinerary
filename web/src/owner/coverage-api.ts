// What the Cost page's totals leave out (docs/specs/sprint-10/x-owner-f1-ledger-coverage.md): the companions the usage sweep could
// not read, and the calls with no cost, by why. One read route on the owner host, through owner-api.ts's `call`.
import { call } from "./owner-api";

export type CompanionNotReadReason = "absent" | "refused" | "unsupported" | "unreadable";
export interface OwnerUsageCoverage {
  range: { from: string; to: string };
  filters: { trip: string | null; user?: string | null };
  /** The three add up to `total`, which is the report's count of calls with no cost. */
  noCost: { total: number; noPrice: number; deferred: number; noTokens: number };
  companions: {
    lastCheckedAt: string | null;
    stale: boolean;
    /** With a trip filter: whether the sweep knows a companion for that trip. Optional: an older server sends none. */
    known?: boolean;
    read: number;
    notRead: { tripId: string; slug: string | null; reason: CompanionNotReadReason; since: string; checkedAt: string }[];
    notReadUnassigned: number;
  };
  sources: { id: string; label: string; how: string }[];
}

export const coverageApi = {
  coverage: (input: { from: string; to: string; trip: string | null; user?: string | null }) => {
    const query = new URLSearchParams({ from: input.from, to: input.to });
    if (input.trip) query.set("trip", input.trip);
    if (input.user) query.set("user", input.user);
    return call<OwnerUsageCoverage>("GET", `/v1/owner/usage/coverage?${query.toString()}`);
  },
};

/** The reason in the owner's words, with what to do about it. */
export function describeNotRead(reason: CompanionNotReadReason): string {
  switch (reason) {
    case "absent": return "its profile is not on the companion host (not built yet, or removed)";
    case "refused": return "the host refused to read it: the profile was not installed by this control plane";
    case "unsupported": return "its Hermes is a version the reader does not understand";
    case "unreadable": return "its usage records could not be opened";
  }
}
