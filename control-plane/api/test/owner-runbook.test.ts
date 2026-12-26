/**
 * Owner dashboard F8, AC-31: the runbook's "Owner dashboard" section names every switch the code reads, and the process each is set on.
 * The names come from the SOURCE, not from a list kept here that could drift with the document:
 *   - every `OWNER_*_ENABLED` name found anywhere under control-plane/api/src (the owner switches the code reads, whatever file adds the next one);
 *   - the named switches the brief and the specs list (usage ledger, assistant events, credential key, companion delivery, strategy profiles,
 *     one-shot usage), each CHECKED to be read by real code first, so a renamed variable fails here instead of leaving a dead name in the table.
 * Then three claims are checked against the document: the name is in the section; its row of the switches table exists; and that row
 * names every process whose code reads it (each process named must be able to run code that reads it: the import closure of the api's server.ts, of the relay's server.ts and of
 * interview-mcp.ts, the worker's python, scripts/trip-rollout.py). It does NOT prove a process is not MISSING from a row; the comment-free
 * closure is an upper bound, since a process that imports a module need not call its setting.
 * What it does NOT prove: that a page's "what it shows while off" sentence is true of the page; those sentences are quoted from the page's
 * source and the spec, and a person reads them.
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const read = (path: string) => readFileSync(join(repo, path), "utf8");
function walk(dir: string, accept: (file: string) => boolean, out: string[] = []): string[] {
  for (const entry of readdirSync(join(repo, dir))) {
    if (entry === "node_modules" || entry === "dist" || entry === "__pycache__") continue;
    const path = join(dir, entry);
    if (statSync(join(repo, path)).isDirectory()) walk(path, accept, out);
    else if (accept(path)) out.push(path);
  }
  return out;
}

const apiSources = walk("control-plane/api/src", (f) => f.endsWith(".ts"));
const workerSources = walk("control-plane/worker/control_plane_worker", (f) => f.endsWith(".py"));
const rolloutSources = ["scripts/trip-rollout.py"];
const sourceText = new Map<string, string>([...apiSources, ...workerSources, ...rolloutSources].map((f) => [f, read(f)]));

/** The switches the specs name that do not follow the OWNER_*_ENABLED shape. */
const NAMED = [
  "USAGE_LEDGER_ENABLED", "ASSISTANT_EVENTS_ENABLED", "MODEL_CREDENTIAL_KEY_REF", "KINERARY_COMPANION_MODEL_DELIVERY",
  "STRATEGY_PROFILES_ENABLED", "HERMES_ONESHOT_USAGE",
];
const OWNER_SWITCH = /\bOWNER_[A-Z0-9_]*_ENABLED\b/g;
const discovered = new Set<string>();
for (const file of apiSources) for (const match of sourceText.get(file)!.matchAll(OWNER_SWITCH)) discovered.add(match[0]);

/** A source line that is code, not a comment. */
const codeOf = (text: string): string => text.split("\n").filter((line) => !/^\s*(\/\/|\*|\/\*|#)/.test(line)).join("\n");

/** The files a TypeScript entry point can reach through relative imports (what a process built from that entry can run). */
function closure(entry: string): Set<string> {
  const seen = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file) || !sourceText.has(file)) continue;
    seen.add(file);
    for (const match of sourceText.get(file)!.matchAll(/(?:from|import\()\s*["'](\.[^"']+)\.js["']/g)) {
      queue.push(join(file, "..", `${match[1]!}.ts`).replace(/\\/g, "/"));
    }
  }
  return seen;
}
/** Each process, and the files whose code it can run. */
const PROCESSES: Record<string, Set<string>> = {
  api: closure("control-plane/api/src/server.ts"),
  relay: closure("control-plane/api/src/relay/server.ts"),
  interview: closure("control-plane/api/src/interview-mcp.ts"),
  worker: new Set(workerSources),
  rollout: new Set(rolloutSources),
};
/** True when a process can run code that reads `name` (not a comment about it). */
const processReads = (process: string, name: string): boolean =>
  [...PROCESSES[process]!].some((file) => codeOf(sourceText.get(file)!).includes(name));
/** The words that count as naming each process in a table row. */
const WORDS: Record<string, RegExp> = {
  relay: /\brelay\b/i, api: /\bapi\b/i, worker: /\bworker\b/i, interview: /\binterview service\b/i, rollout: /\brollout command\b/i,
};

const doc = read("docs/control-plane-vm-deployment.md");
const start = doc.indexOf("\n## Owner dashboard");
assert.ok(start >= 0, "the runbook has an Owner dashboard section");
const end = doc.indexOf("\n## ", start + 1);
const section = doc.slice(start, end < 0 ? undefined : end);
const switchRows = section.split("\n").filter((line) => line.startsWith("|") && !/^\|[-| ]+\|$/.test(line));

describe("AC-31: the runbook's Owner dashboard section against the code", () => {
  test("every named switch is read by real code (a renamed variable is not left as a dead name in the table)", () => {
    for (const name of NAMED) assert.ok(Object.keys(PROCESSES).some((process) => processReads(process, name)), `${name} is read by no code of the api, the relay, the interview service, the worker or the rollout command`);
  });

  test("the OWNER_*_ENABLED names are discovered in the source (and include the ones the brief lists)", () => {
    for (const name of ["OWNER_LIVE_ENABLED", "OWNER_PROVIDER_CHECKS_ENABLED", "OWNER_ALERTS_ENABLED", "OWNER_OPERATIONS_ENABLED", "OWNER_PASSWORD_RESET_ENABLED"]) {
      assert.ok(discovered.has(name), `${name} is not read under control-plane/api/src`);
    }
  });

  const required = [...new Set([...NAMED, ...discovered])].sort();

  test("every switch the code reads is named in the section", () => {
    const missing = required.filter((name) => !section.includes(name));
    assert.deepEqual(missing, [], `the runbook's Owner dashboard section is missing: ${missing.join(", ")}`);
  });

  test("every switch has exactly one row in the switches table; the row names at least one process, and every process it names can really run code that reads it", () => {
    for (const name of required) {
      const rows = switchRows.filter((row) => row.split("|")[1]?.includes(`\`${name}\``));
      assert.equal(rows.length, 1, `${name}: exactly one row of the switches table starts with it (found ${rows.length})`);
      const setOn = rows[0]!.split("|")[2] ?? "";
      const named = Object.keys(WORDS).filter((process) => WORDS[process]!.test(setOn));
      assert.ok(named.length > 0, `${name}: its "set on" cell names no process: "${setOn.trim()}"`);
      for (const process of named) assert.ok(processReads(process, name), `${name}: the row says the ${process} reads it, but no code the ${process} runs does`);
    }
  });

  test("every page of the owner app has a row in the pages table", () => {
    // The navigation is a list of `{ to: "<page>", label: "<Name>" }` entries in the owner header.
    const nav = [...read("web/src/owner/OwnerApp.tsx").matchAll(/\{ to: "([a-z-]+)", label: "([^"]+)" \}/g)].map((m) => m[2]!.trim());
    assert.ok(nav.length >= 10, `read the navigation (${nav.join(", ")})`);
    const rowsText = switchRows.map((row) => row.split("|")[1] ?? "").join("\n");
    // The navigation's own labels; "Keys" are API keys and Accounts and Trips share a row.
    const names: Record<string, string> = { "API keys": "API keys" };
    for (const label of nav) {
      const wanted = names[label] ?? label;
      assert.ok(rowsText.includes(wanted), `the owner app's "${label}" page has no row in the section's pages table (looked for "${wanted}")`);
    }
  });

  test("the document keeps the rule-6 line: no host, address or path of a deployment is named in the section", () => {
    assert.ok(!/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/.test(section), "an IPv4 address appears in the section");
    assert.ok(!/\/opt\//.test(section), "an /opt path appears in the section");
    assert.ok(!relative(repo, repo).length, "sanity: the repo root resolves");
  });
});
