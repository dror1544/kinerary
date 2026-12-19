// Operator command for the owner dashboard's accounts (slice S1). Talks to the database directly, like feature-cli.ts and
// release-cli.ts, so it needs the same database URL.
//
//   npm run owner -- create --username <name>     the password is read from STDIN, never from an argument
//   npm run owner -- list
//   npm run owner -- disable --username <name>    also REVOKES its sessions and keys, for good: enable does not bring them back
//   npm run owner -- enable  --username <name>    the owner signs in again and makes new keys
//   npm run owner -- set-password --username <name>   the new password is read from STDIN, never from an argument; ends its sessions and keys
//   npm run owner -- unlock --username <name>    ends a lockout now (five wrong attempts lock an account for 15 minutes)
//   npm run owner -- reset-2fa --username <name>  lost the authenticator AND every recovery code: enrol again at the next sign-in
//   npm run owner -- price-set --provider <runner> --model <id> --input <usd> --output <usd> [--from <YYYY-MM-DD>] [--backdate]
//        dollars per MILLION tokens. A change adds a dated row (default: from now) and never edits an earlier one. A price is applied
//        to every call from its start date on, so a start in the PAST reprices calls already recorded and is refused unless you add
//        --backdate (the command then says BACKDATED and the audit row records it). A model with no price shows its cost as unknown,
//        not zero. `provider` is the runner kind the ledger records
//        (claude, codex, openrouter, hermes).
//   npm run owner -- price-list                   every price row, newest first per model
//
// THE PASSWORD NEVER APPEARS in an argument (a process list and a shell history show those), in the output, or in the audit row. Pipe it
// in, or type it at the prompt (not echoed):
//     printf '%s\n' "$OWNER_PASSWORD" | npm run owner -- create --username dror
//     printf '%s\n' "$NEW_PASSWORD"   | npm run owner -- set-password --username dror
// (a `--password` argument is not read: an empty stdin is a too-short password and nothing changes). set-password does not touch the
// authenticator, the recovery codes or a lockout.
//
// CREATING AN ACCOUNT DOES NOT ENROL AN AUTHENTICATOR. It prints a ONE-TIME ENROLMENT CODE (once; stored hashed; 24 hours). The first
// sign-in at the owner address needs the password AND that code, then shows the seed (as an authenticator-app link and a code) and ten
// recovery codes, once. The code opens enrolment only, never a session, so a password alone cannot take over the second factor.
//
// DB URL: --database-url, else CONTROL_PLANE_DATABASE_URL, else CONTROL_PLANE_DATABASE_URL_FILE, else the architecture profile's
// database.connection_secret_ref (CONTROL_PLANE_ARCHITECTURE_PROFILE: the api container has that and the mounted secret, and no
// database variable of its own, so this is the one that works there), else CONTROL_PLANE_TEST_DATABASE_URL.
// In the deployed image there is no tsx: run the compiled file, `node dist/owner-cli.js <command>` (with `docker exec -i` to pipe a password).

import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { loadArchitectureProfile } from "./config.js";
import { createDatabasePool } from "./database.js";
import { resolveSecretRef } from "./secrets.js";
import { insertPrice, listPrices, parsePriceInput, PRICE_PAST_SLACK_MS } from "./usage-ledger.js";
import {
  createOwnerAccount, listOwners, normaliseUsername, OWNER_PASSWORD_MIN_LENGTH, recordOwnerAudit, resetSecondFactor, setOwnerDisabled, setOwnerPassword, unlockOwner,
} from "./owner-auth.js";

const USAGE = [
  "usage: owner create --username <name>      (password on stdin)",
  "       owner set-password --username <name>   (new password on stdin)",
  "       owner list",
  "       owner disable|enable --username <name>",
  "       owner reset-2fa --username <name>",
  "       owner unlock --username <name>",
  "       owner price-set --provider <runner> --model <id> --input <usd per million> --output <usd per million> [--from <YYYY-MM-DD>] [--backdate]",
  "       owner price-list",
].join("\n");

/** Flags that take no value (every other flag consumes the next argument). */
const BOOLEAN_FLAGS: ReadonlySet<string> = new Set(["backdate"]);

function parseFlags(argv: string[]): Map<string, string> {
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg?.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq >= 0) flags.set(arg.slice(2, eq), arg.slice(eq + 1));
      else if (BOOLEAN_FLAGS.has(arg.slice(2))) flags.set(arg.slice(2), "true");
      else { flags.set(arg.slice(2), argv[i + 1] ?? ""); i += 1; }
    }
  }
  return flags;
}

async function resolveDatabaseUrl(flags: Map<string, string>): Promise<string> {
  const direct = flags.get("database-url") ?? process.env.CONTROL_PLANE_DATABASE_URL;
  if (direct) return direct;
  const file = process.env.CONTROL_PLANE_DATABASE_URL_FILE;
  if (file) return (await readFile(file, "utf8")).trim();
  const profilePath = process.env.CONTROL_PLANE_ARCHITECTURE_PROFILE;
  if (profilePath) return resolveSecretRef((await loadArchitectureProfile(profilePath)).database.connection_secret_ref);
  const test = process.env.CONTROL_PLANE_TEST_DATABASE_URL;
  if (test) return test;
  throw new Error("no database url (set CONTROL_PLANE_DATABASE_URL or CONTROL_PLANE_ARCHITECTURE_PROFILE, or pass --database-url)");
}

/** The first line of stdin. At a terminal it prompts and does not echo what is typed. */
async function readPasswordLine(): Promise<string> {
  if (process.stdin.isTTY) {
    process.stderr.write("Password (not shown): ");
    const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
    // Mute the echo of the characters typed; the prompt above was already written.
    (rl as unknown as { _writeToOutput: (text: string) => void })._writeToOutput = () => {};
    return new Promise((resolve) => { rl.question("", (answer) => { rl.close(); process.stderr.write("\n"); resolve(answer); }); });
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8").split(/\r?\n/)[0] ?? "";
}

/** The one-time enrolment code is printed here and nowhere else; it is stored only as a digest and expires in 24 hours. */
function enrolmentNote(token: string): string {
  return `One-time enrolment code (shown once, valid 24 hours): ${token}\n`
    + "Sign in at the owner address with the password AND this code to set up the authenticator app; do it now.\n";
}

export async function runOwnerCli(argv: string[], io: { out: (text: string) => void; err: (text: string) => void } = {
  out: (text) => { process.stdout.write(text); }, err: (text) => { process.stderr.write(text); },
}): Promise<number> {
  const [command, ...rest] = argv;
  const flags = parseFlags(rest);
  if (!command || !["create", "set-password", "list", "disable", "enable", "reset-2fa", "unlock", "price-set", "price-list"].includes(command)) { io.err(`${USAGE}\n`); return 2; }
  const username = flags.get("username") ?? "";
  const isPriceCommand = command === "price-set" || command === "price-list";
  if (command === "price-set") {
    const now = new Date();
    const backdate = flags.get("backdate") === "true";
    const parsed = parsePriceInput({ provider: flags.get("provider"), model: flags.get("model"), input: flags.get("input"), output: flags.get("output"), from: flags.get("from") }, now, { allowPast: backdate });
    if (!parsed.ok) {
      io.err(parsed.error === "PRICE_IN_PAST"
        ? "refused (PRICE_IN_PAST); nothing was changed. A price that starts in the past reprices every call already recorded since then (cost is computed from the price in force at each call's time). Leave --from out to start now, or add --backdate to do it on purpose.\n"
        : `refused (${parsed.error}); nothing was changed. Prices are plain decimals (at most six places), dollars per million tokens; --from is a real day (YYYY-MM-DD) in 2000-2100.\n`);
      return 2;
    }
    const backdated = parsed.effectiveFrom.getTime() < now.getTime() - PRICE_PAST_SLACK_MS;
    const pool = createDatabasePool(await resolveDatabaseUrl(flags));
    try {
      if (!(await insertPrice(pool, parsed, "operator:cli"))) { io.err("a price for that provider and model already starts at that instant; nothing was changed. Use a later --from.\n"); return 1; }
      await recordOwnerAudit(pool, "owner.price_set", { ownerId: null, operator: true }, `${parsed.provider}/${parsed.model}`, {
        effectiveFrom: parsed.effectiveFrom.toISOString(), inputUsdPerMillion: parsed.input, outputUsdPerMillion: parsed.output, backdated,
      });
      io.out(`price set: ${parsed.provider}/${parsed.model} input ${parsed.input} output ${parsed.output} USD per million tokens, from ${parsed.effectiveFrom.toISOString()}.\n`);
      if (backdated) io.out(`BACKDATED: calls already recorded since ${parsed.effectiveFrom.toISOString()} are now priced at this price, so past cost totals have changed.\n`);
      return 0;
    } finally {
      await pool.end();
    }
  }
  if (command === "price-list") {
    const pool = createDatabasePool(await resolveDatabaseUrl(flags));
    try {
      const prices = await listPrices(pool);
      if (prices.length === 0) io.out("no prices set: every model's cost shows as unknown. Set one: owner price-set --provider <runner> --model <id> --input <usd> --output <usd>\n");
      for (const p of prices) io.out(`${p.provider}/${p.model}  input ${p.inputUsdPerMillion}  output ${p.outputUsdPerMillion}  from ${p.effectiveFrom}  by ${p.setBy}\n`);
      return 0;
    } finally {
      await pool.end();
    }
  }
  if (command !== "list" && !isPriceCommand && !normaliseUsername(username)) {
    io.err("--username must be 3-64 characters: lower-case letters, digits, dot, dash or underscore, starting with a letter or digit.\n");
    return 2;
  }
  // Read the password BEFORE the database is touched, so a bad one is refused without a connection and nothing is half done.
  const takesPassword = command === "create" || command === "set-password";
  const password = takesPassword ? await readPasswordLine() : "";
  if (takesPassword && password.length < OWNER_PASSWORD_MIN_LENGTH) {
    io.err(`the password must be at least ${OWNER_PASSWORD_MIN_LENGTH} characters; nothing was ${command === "create" ? "created" : "changed"}.\n`);
    return 1;
  }
  const pool = createDatabasePool(await resolveDatabaseUrl(flags));
  try {
    if (command === "list") {
      const owners = await listOwners(pool);
      if (owners.length === 0) io.out("no owner accounts. Create one: owner create --username <name>\n");
      for (const owner of owners) {
        io.out(`${owner.username}  ${owner.enrolled ? "authenticator set" : "not enrolled yet"}${owner.disabled ? "  DISABLED" : ""}  last sign-in: ${owner.lastLoginAt ?? "never"}\n`);
      }
      return 0;
    }
    if (command === "create") {
      const result = await createOwnerAccount(pool, username, password);
      if (!result.ok) { io.err(`refused (${result.error}); nothing was created.\n`); return 1; }
      await recordOwnerAudit(pool, "owner.created", { ownerId: null, operator: true }, result.ownerId);
      io.out(`owner account "${normaliseUsername(username)}" created.\n${enrolmentNote(result.enrolmentToken)}`);
      return 0;
    }
    if (command === "set-password") {
      const result = await setOwnerPassword(pool, username, password);
      if (!result.ok) {
        io.err(result.error === "NO_SUCH_OWNER" ? "no such owner account; nothing was changed.\n" : `refused (${result.error}); nothing was changed.\n`);
        return 1;
      }
      await recordOwnerAudit(pool, "owner.password_set", { ownerId: null, operator: true }, result.ownerId);
      io.out("password changed: the account's sessions and API keys are ended. Its authenticator and recovery codes are unchanged.\n");
      return 0;
    }
    const reset = command === "reset-2fa" ? await resetSecondFactor(pool, username) : null;
    const id = command === "reset-2fa" ? (reset?.ownerId ?? null)
      : command === "unlock" ? await unlockOwner(pool, username) : await setOwnerDisabled(pool, username, command === "disable");
    if (!id) { io.err("no such owner account; nothing was changed.\n"); return 1; }
    const action = command === "reset-2fa" ? "owner.second_factor_reset" : command === "unlock" ? "owner.unlocked" : command === "disable" ? "owner.disabled" : "owner.enabled";
    await recordOwnerAudit(pool, action, { ownerId: null, operator: true }, id);
    io.out(command === "unlock" ? "lockout ended: the account can sign in again.\n" : command === "reset-2fa"
      ? `authenticator and recovery codes forgotten, sessions ended, API keys revoked.\n${enrolmentNote(reset!.enrolmentToken)}`
      : command === "disable" ? "account disabled: its sessions and keys are revoked (enabling it again does not bring them back).\n" : "account enabled.\n");
    return 0;
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runOwnerCli(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (error) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    },
  );
}
