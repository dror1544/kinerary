/**
 * `GET /v1/owner/usage.csv`: one cost slice as a spreadsheet file (docs/specs/sprint-10/x-owner-dashboard.md, "Export (CSV) of every cost
 * slice"). It is the SAME report the page reads (`usageReport`), so a file and the page can never disagree, written as RFC 4180 text.
 *
 *   - ONE ROW PER GROUP, then ONE final row whose first column is `TOTAL`: the grand total of the whole range, which equals the sum of
 *     the rows above it (AC-4) and is the same whichever slice was exported. A sum over the group rows alone gives the same number.
 *   - COST IS EMPTY, NEVER 0, for a group none of whose calls has a cost, exactly as the page says "unknown"; `unpriced_calls` says
 *     how many (unknown) calls a group's cost leaves out. `cost_source` says where the cost comes from: `reported` (the providers' own
 *     figures), `estimated` (an estimate, not a billed figure), `computed` (the owner's price table, for a provider that reports none) or
 *     `mixed`; `reported_calls`, `estimated_calls` and `computed_calls` count the calls behind each, and with `unpriced_calls` they add
 *     up to `calls`. A call with no trip, user or model is its own row, labelled `(unattributed)`.
 *   - NOTHING IS TRUNCATED. The page cuts a long slice at its `limit`; a file that quietly did the same would be a total that does not
 *     add up. The route asks for up to `USAGE_CSV_MAX_GROUPS` groups and refuses (413) rather than hand back fewer.
 *   - SPREADSHEET INJECTION. A trip's slug and a person's display name are text somebody typed. A cell that starts with `=`, `+`, `-`,
 *     `@`, a tab, a line break or a space (some programs trim it and then read a formula) would run as a formula when the file is opened, so it is prefixed with a single quote (the
 *     OWASP rule), and every cell with a comma, quote or line break is quoted.
 */
import type { UsageGroup, UsageMeasures, UsageReport, UsageRow } from "./owner-usage-queries.js";

/** The most groups one file holds (a `trip` slice is one row per trip; a `day` slice is at most 400). More is refused, never cut. */
export const USAGE_CSV_MAX_GROUPS = 20_000;

const FORMULA_START = /^[=+\-@\t\r\n ]/;

/** One cell. Numbers and null are never a formula; a string is neutralised first, then quoted when RFC 4180 needs it. */
export function csvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
  const safe = FORMULA_START.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) || safe !== safe.trim() ? `"${safe.replace(/"/g, '""')}"` : safe;
}

const COLUMNS = [
  "label", "calls", "ok_calls", "fallback_calls", "input_tokens", "output_tokens", "total_tokens", "no_token_calls", "cost_usd", "cost_source",
  "reported_calls", "estimated_calls", "computed_calls", "unpriced_calls",
] as const;

function measureCells(m: UsageMeasures): Array<string | number | null> {
  return [
    m.calls, m.okCalls, m.fallbackCalls, m.inputTokens, m.outputTokens, m.totalTokens, m.noTokenCalls, m.costUsd, m.costSource,
    m.reportedCalls, m.estimatedCalls, m.computedCalls, m.unpricedCalls,
  ];
}

function groupCells(by: UsageGroup, row: UsageRow): Array<string | number | null> {
  return [row.key, row.label ?? (row.key === null ? "(unattributed)" : ""), ...measureCells(row)];
}

/** The file's text. CRLF line ends and a final line end, as RFC 4180 writes them. */
export function usageCsv(report: UsageReport): string {
  const lines: string[] = [[report.by, ...COLUMNS].map(csvCell).join(",")];
  for (const row of report.rows) lines.push(groupCells(report.by, row).map(csvCell).join(","));
  lines.push(["TOTAL", "", ...measureCells(report.totals)].map(csvCell).join(","));
  return `${lines.join("\r\n")}\r\n`;
}

/** The download's name, built from values the query parser has already checked (a closed group word and two calendar days). */
export function usageCsvFilename(report: Pick<UsageReport, "by" | "range">): string {
  return `kinerary-cost-by-${report.by}-${report.range.from}_to_${report.range.to}.csv`;
}
