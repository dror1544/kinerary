/**
 * THE OPERATOR'S ENTRY TO THE BACKFILL (single-message-identity project, PR 4): `npm run identity-backfill -- --trip <slug|id> [--execute]`.
 *
 * DRY RUN BY DEFAULT: with no flag it reads, plans and rolls back, and prints what `--execute` would do, step by step, so the owner can see it
 * before anything is written. `--execute` writes, and only for a trip whose `single_identity` switch is on (the relay's own chore does the same
 * on its own schedule; this is for a first look and for a trip that should not wait). A trip it does not know is refused (exit 2); so is a flag
 * it does not know. Output is counts and fixed words (`reportLine`): no sender, traveller, name or trip title.
 *
 * The trip site is read through the same existing GET routes as the relay's, with the same exchange key; give it with
 * IDENTITY_BACKFILL_RUNTIME_ORIGIN and IDENTITY_BACKFILL_EXCHANGE_KEY (or IDENTITY_BACKFILL_EXCHANGE_KEY_FILE). The key is never a flag and never
 * printed. Without them the run has no site step, and says `no_reader`.
 */
import type pg from "pg";
import { findTrip } from "../feature-switches.js";
import { STEPS, backfillTripIdentities, httpSiteReader, reportLine, type SiteReader } from "./backfill.js";

export const BACKFILL_USAGE = "usage: identity-backfill --trip <slug|id> [--execute] [--database-url <url>]";

export interface BackfillCliIo {
  out(text: string): void;
  err(text: string): void;
}

export interface BackfillCliDeps {
  db: Pick<pg.Pool, "query" | "connect">;
  siteReader: SiteReader | null;
  io: BackfillCliIo;
}

/** The flags this command knows. */
export function parseBackfillArgs(argv: string[]): { trip: string | null; execute: boolean; databaseUrl: string | null; unknown: string[] } {
  let trip: string | null = null;
  let execute = false;
  let databaseUrl: string | null = null;
  const unknown: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--execute") execute = true;
    else if (arg === "--trip") { trip = argv[i + 1] ?? ""; i += 1; }
    else if (arg.startsWith("--trip=")) trip = arg.slice("--trip=".length);
    else if (arg === "--database-url") { databaseUrl = argv[i + 1] ?? ""; i += 1; }
    else if (arg.startsWith("--database-url=")) databaseUrl = arg.slice("--database-url=".length);
    else unknown.push(arg.startsWith("--") ? arg.split("=")[0]! : "<argument>");
  }
  return { trip, execute, databaseUrl, unknown };
}

/** The site reader the environment describes, or null. */
export function siteReaderFromEnv(env: NodeJS.ProcessEnv, readFile: (path: string) => string): SiteReader | null {
  const origin = env.IDENTITY_BACKFILL_RUNTIME_ORIGIN;
  const keyFile = env.IDENTITY_BACKFILL_EXCHANGE_KEY_FILE;
  const key = env.IDENTITY_BACKFILL_EXCHANGE_KEY ?? (keyFile ? readFile(keyFile).trim() : undefined);
  return origin && key ? httpSiteReader({ runtimeOrigin: origin, exchangeKey: key }) : null;
}

/** Runs the command; returns the exit code. 0 done, or a dry run of a trip whose switch is off (nothing is read); 1 an execute refused because the switch is off; 2 a refused call. */
export async function runBackfillCli(argv: string[], deps: BackfillCliDeps): Promise<number> {
  const { io } = deps;
  const args = parseBackfillArgs(argv);
  if (args.unknown.length > 0 || !args.trip) {
    io.err(`${BACKFILL_USAGE}\n`);
    return 2;
  }
  const trip = await findTrip(deps.db, args.trip);
  if (!trip) { io.err("refused: no such trip\n"); return 2; }
  const report = await backfillTripIdentities(deps.db, trip.id, { dryRun: !args.execute, siteReader: deps.siteReader });
  if (report.kind === "unknown_trip") { io.err("refused: no such trip\n"); return 2; }
  if (report.kind === "disabled") {
    io.err(`nothing ${report.dryRun ? "read or written" : "written"}: single_identity is off for this trip, and a run never touches the new table (or takes its lock) while it is off. Switch it on first (npm run feature -- set single_identity on --trip ...).\n`);
    return report.dryRun ? 0 : 1;
  }
  io.out(`${report.dryRun ? "DRY RUN, nothing written. " : ""}single_identity is ${report.switchOn ? "on" : "off"} for this trip.\n`);
  for (const step of STEPS) {
    const c = report.steps[step];
    io.out(`  ${step.padEnd(14)} read ${c.read}  created ${c.created}  updated ${c.updated}  unchanged ${c.unchanged}  conflicts ${c.conflicts}  skipped ${c.skipped}  cleared ${c.cleared}  failed ${c.failed}\n`);
  }
  io.out(`  site: roster ${report.site.roster}, senders ${report.site.senders}, telegram ${report.site.telegram}\n`);
  io.out(`${reportLine(report)}\n`);
  if (report.conflicts > 0) io.out(`  ${report.conflicts} sender(s) are contested (the same traveller on two senders, or the site and the control plane naming different people): none was merged; each is written unassigned for an organizer to decide.\n`);
  if (report.dryRun) io.out("Run again with --execute to write it.\n");
  return 0;
}
