// Operator command for the identity backfill (single-message-identity project, PR 4). Dry run by default.
//
//   npm run identity-backfill -- --trip <slug|id>              what a backfill would do (writes nothing)
//   npm run identity-backfill -- --trip <slug|id> --execute    do it (only for a trip with single_identity on)
//
// DB URL: --database-url, else CONTROL_PLANE_DATABASE_URL, else CONTROL_PLANE_DATABASE_URL_FILE, else CONTROL_PLANE_TEST_DATABASE_URL.
// Trip site (optional; without it the site step is a no-op): IDENTITY_BACKFILL_RUNTIME_ORIGIN and IDENTITY_BACKFILL_EXCHANGE_KEY[_FILE].
// Everything else: identity/backfill-run.ts.

import { readFileSync } from "node:fs";
import { createDatabasePool } from "./database.js";
import { parseBackfillArgs, runBackfillCli, siteReaderFromEnv } from "./identity/backfill-run.js";

async function resolveDatabaseUrl(flag: string | null): Promise<string> {
  const direct = flag ?? process.env.CONTROL_PLANE_DATABASE_URL;
  if (direct) return direct;
  const file = process.env.CONTROL_PLANE_DATABASE_URL_FILE;
  if (file) return readFileSync(file, "utf8").trim();
  const test = process.env.CONTROL_PLANE_TEST_DATABASE_URL;
  if (test) return test;
  throw new Error("no database url (set CONTROL_PLANE_DATABASE_URL or pass --database-url)");
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const args = parseBackfillArgs(argv);
  // A refused call never opens the database.
  if (args.unknown.length > 0 || !args.trip) return runBackfillCli(argv, { db: undefined as never, siteReader: null, io: { out: (t) => process.stdout.write(t), err: (t) => process.stderr.write(t) } });
  const pool = createDatabasePool(await resolveDatabaseUrl(args.databaseUrl));
  try {
    return await runBackfillCli(argv, {
      db: pool,
      siteReader: siteReaderFromEnv(process.env, (path) => readFileSync(path, "utf8")),
      io: { out: (text) => process.stdout.write(text), err: (text) => process.stderr.write(text) },
    });
  } finally {
    await pool.end();
  }
}

main().then(
  (code) => { process.exitCode = code; },
  (error) => {
    process.stderr.write(`${error instanceof Error ? error.name : "error"}: the backfill could not run\n`);
    process.exitCode = 1;
  },
);
