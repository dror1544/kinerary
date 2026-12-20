/**
 * Token counts for a Hermes one-shot (owner dashboard F1, docs/specs/sprint-10/x-owner-f1-ledger-coverage.md).
 *
 * A one-shot (`hermes -p <profile> chat -q … -Q`) prints its answer and nothing else, so the usage ledger has recorded these
 * calls with a service, a latency and an outcome, and no tokens and no model: their cost can only ever read "unknown". The same
 * CLI can say more. With `--format stream-json` it prints one JSON record per line: first the model, last a `result` record with
 * the answer and the token counts.
 *
 * OFF BY DEFAULT. `HERMES_ONESHOT_USAGE=1` (exactly "1") switches it on for the process. Off, a one-shot is started with exactly
 * the arguments it always had and this file does nothing. It is a switch because it changes how live document and search calls
 * are STARTED, and a Hermes older than the format would refuse the argument.
 *
 * WHAT CANNOT CHANGE: THE ANSWER AND THE OUTCOME. The caller gets the answer text, as before. Anything unexpected in the output
 * (not JSON lines, no result record, a result that reports an error) hands the output back as it came and records no usage. A
 * Hermes that refuses the argument is run again without it, once, and the process stays on the old format from then on.
 *
 * The usage travels to `recordHermesCall` (usage-ledger.ts) through an async-local box, so the three call sites keep returning a
 * string and nothing between them and the ledger has to carry a new value.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { structuredLog } from "./redaction.js";

export const HERMES_ONESHOT_USAGE_SETTING = "HERMES_ONESHOT_USAGE";

export interface HermesOneShotUsage {
  model: string | null;
  /** The ledger's convention (the Claude adapter's, and the companion sweep's): input INCLUDES the cached prompt. */
  inputTokens: number;
  outputTokens: number;
  /** The share of the input that was read from the cache. */
  cachedTokens: number;
  totalTokens: number;
}

const MODEL = /^[A-Za-z0-9][A-Za-z0-9_.:/@+-]{0,99}$/;
/**
 * The bound the interview sidecar's report route puts on a count (`REPORTED_MAX_TOKENS`, usage-ledger.ts; not imported: that file
 * imports this one). A one-shot that claims more is recorded with no counts at all, as before this file existed, and its row is
 * then never one the report route refuses whole.
 */
const MAX_TOKENS = 2_000_000;
const usageBox = new AsyncLocalStorage<{ usage?: HermesOneShotUsage }>();
let formatRefused = false;

export function hermesOneShotUsageEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[HERMES_ONESHOT_USAGE_SETTING] === "1";
}

/** Test hook: forget that a Hermes refused the format. */
export function resetHermesOneShotFormat(): void {
  formatRefused = false;
}

/** Runs `fn` and returns what it returned together with the usage a one-shot inside it reported, if any. A throw passes through. */
export async function captureHermesUsage<T>(fn: () => Promise<T>): Promise<{ value: T; usage: HermesOneShotUsage | undefined }> {
  const box: { usage?: HermesOneShotUsage } = {};
  const value = await usageBox.run(box, fn);
  return { value, usage: box.usage };
}

const tokenCount = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= MAX_TOKENS ? Math.round(value) : null;

/**
 * The answer and the usage out of a `stream-json` output, or null when the output is not one (so the caller hands it back as it
 * came). `usage` is absent when there is no result record, when the result reports an error, or when its counts are not counts.
 */
export function parseHermesStreamJson(stdout: string): { text: string; usage?: HermesOneShotUsage; error?: string; finished: boolean } | null {
  let model: string | null = null;
  let result: Record<string, unknown> | null = null;
  let deltas = "";
  let records = 0;
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let record: unknown;
    try { record = JSON.parse(trimmed); } catch { continue; }
    if (!record || typeof record !== "object" || typeof (record as { type?: unknown }).type !== "string") continue;
    const r = record as Record<string, unknown>;
    records += 1;
    if (r.type === "system" && r.subtype === "init" && typeof r.model === "string" && MODEL.test(r.model)) model = r.model;
    else if (r.type === "text" && typeof r.text === "string") deltas += r.text;
    else if (r.type === "result") result = r;
  }
  if (records === 0) return null;
  // The answer is the result record's, as the text format prints it: once, at the end. A result with an empty answer is an empty
  // answer, never the pieces streamed on the way (interim narration the text format never printed). Only a stream with NO result
  // record at all (a truncated last line) is read from its pieces. Never the raw record stream.
  const finished = result !== null;
  const text = result ? (typeof result.text === "string" ? result.text : "") : deltas;
  // The provider's own error, which in this format is printed ONLY here (the text format prints it on stderr): callers read
  // "rate limit" out of a failure's message, so a failure must be able to carry it. One line, bounded.
  const error = result && typeof result.error === "string" ? result.error.replace(/\s+/g, " ").trim().slice(0, 200) : undefined;
  const base = { text, finished, ...(error ? { error } : {}) };
  if (!result || result.error !== undefined || (typeof result.exit_code === "number" && result.exit_code !== 0)) return base;
  const tokens = (result.tokens && typeof result.tokens === "object" ? result.tokens : {}) as Record<string, unknown>;
  const input = tokenCount(tokens.input);
  const output = tokenCount(tokens.output);
  if (input === null || output === null || (input === 0 && output === 0)) return base;
  // Hermes reports the cache buckets beside `input`, and its `total` is all of them. The ledger's convention is that input
  // includes the cached prompt (companion_usage.py writes its rows the same way from the same counters), so they are added back:
  // a price per input token then prices a one-shot and a companion turn of the same model alike.
  const cacheRead = tokenCount(tokens.cache_read) ?? 0;
  const cacheWrite = tokenCount(tokens.cache_write) ?? 0;
  const inputAll = input + cacheRead + cacheWrite;
  const reported = tokenCount(tokens.total);
  const total = reported !== null && reported >= inputAll + output ? reported : inputAll + output;
  // The bound holds for the total too (two counts under it can add up over it): a row the report route would refuse whole is
  // recorded with no counts instead.
  if (total > MAX_TOKENS) return base;
  return { ...base, usage: { model, inputTokens: inputAll, outputTokens: output, cachedTokens: cacheRead, totalTokens: total } };
}

/** argparse's own words for an argument it does not know, about this argument: the one failure that means "run it the old way". */
const FORMAT_REFUSED = /(unrecognized arguments|invalid choice|no such option|unknown option)[^\n]{0,200}(--format|stream-json)/i;

/**
 * A call site's rejection, carrying what the child printed so this file can decide what may travel on. The MESSAGE is the site's
 * own (callers match on its words: `isRateLimited`, "hermes timed out", "hermes CLI not found"); the two extra fields are read
 * only here.
 */
export interface HermesExecError extends Error { hermesStdout?: string; hermesStderr?: string; hermesExit?: number | null }
/** `failure` is Node's own error for the child: its exit code when it EXITED, nothing when it was killed or never started. */
export function hermesExecError(message: string, stdout: unknown, stderr: unknown, failure?: { code?: unknown; killed?: boolean; signal?: unknown } | null): HermesExecError {
  const error: HermesExecError = new Error(message);
  const exited = failure && !failure.killed && !failure.signal && typeof failure.code === "number" ? failure.code : null;
  Object.defineProperty(error, "hermesExit", { value: exited, enumerable: false });
  // Not enumerable, and removed again before an error leaves `runHermesOneShot` (`asThrown`): they hold the child's WHOLE output,
  // which no caller ever had, so nothing that serialises or logs an error object may find them on it.
  Object.defineProperty(error, "hermesStdout", { value: String(stdout ?? ""), enumerable: false });
  Object.defineProperty(error, "hermesStderr", { value: String(stderr ?? ""), enumerable: false });
  return error;
}

/** The error as callers have always had it: the site's message and nothing else. */
function asThrown(error: unknown): unknown {
  const e = error as HermesExecError | null;
  return e && (typeof e.hermesStdout === "string" || typeof e.hermesStderr === "string" || "hermesExit" in e) ? new Error(e.message) : error;
}

/**
 * A REFUSAL is argparse talking: its words on stderr and NOTHING on stdout (it exits before the agent starts). Read from stderr
 * alone and never from the site's message, because that message ends in the tail of stdout, which in this format is the model's
 * own text and the pages it read: words on a web page must not be able to switch usage recording off for the process.
 */
function formatRefused_(error: unknown): boolean {
  const e = error as HermesExecError | null;
  // And argparse EXITS, with 2: a child that was killed or timed out did not refuse anything, whatever is on its stderr. Read
  // from how the child ended, not from the site's message (one of the three sites words every failure the same way).
  return Boolean(e && typeof e.hermesStderr === "string" && typeof e.hermesStdout === "string"
    && e.hermesStdout.trim() === "" && e.hermesExit === 2 && FORMAT_REFUSED.test(e.hermesStderr));
}

/**
 * The error a FAILED stream-json call may throw on. The site built its message from the tail of stdout, and in this format stdout
 * is the whole record stream: tool inputs and tool outputs included, which is web content and file content that the text format
 * never printed. Callers hand the message to an agent and to the log. So the tail is rebuilt to what the text format would have
 * carried: stderr, then the model's own answer text (and the result's error word), nothing from a tool record.
 */
function withoutToolRecords(error: unknown): unknown {
  const e = error as HermesExecError | null;
  if (!e || typeof e.message !== "string") return error;
  const cut = e.message.indexOf(" — ");
  const head = cut === -1 ? e.message : e.message.slice(0, cut);
  if (typeof e.hermesStdout !== "string" || typeof e.hermesStderr !== "string") return new Error(head);
  const parsed = parseHermesStreamJson(e.hermesStdout);
  // What the text format would have printed. The provider's error (there on stderr, here in the result record). The answer, but
  // only of a run that FINISHED: the text format prints it once at the end, so a run cut by a timeout printed nothing, and the
  // pieces streamed before the cut are narration of pages the model was reading. And stdout as it is only when it is not a
  // record stream at all: anything that so much as looks like one is dropped whole rather than passed on half-parsed.
  const said = parsed ? (parsed.finished ? parsed.text : "") : /"type"\s*:/.test(e.hermesStdout) ? "" : e.hermesStdout.trim();
  const tail = `${e.hermesStderr.trim()} ${parsed?.error ? `Error: ${parsed.error}` : ""} ${said.trim()}`.replace(/\s+/g, " ").trim().slice(-250);
  return new Error(`${head}${tail ? ` — ${tail}` : ""}`);
}

/**
 * Runs one Hermes one-shot through `exec` (the call site's own `execFile` wrapper, which resolves stdout or rejects with its own
 * message). Off, or after a refusal: `exec(args)`, exactly as before. On: the same arguments plus the format; the answer text is
 * returned and the usage is left in the box for `recordHermesCall`.
 */
export async function runHermesOneShot(
  args: readonly string[],
  exec: (args: string[]) => Promise<string>,
  env: NodeJS.ProcessEnv = process.env,
  log: (line: string) => void = (line) => console.warn(line),
): Promise<string> {
  const plain = (): Promise<string> => exec([...args]).catch((error) => { throw asThrown(error); });
  if (!hermesOneShotUsageEnabled(env) || formatRefused) return plain();
  let stdout: string;
  try {
    stdout = await exec([...args, "--format", "stream-json"]);
  } catch (error) {
    if (!formatRefused_(error)) throw withoutToolRecords(error);
    formatRefused = true;
    log(structuredLog("warn", "hermes_oneshot.format_refused", {
      effect: "this Hermes does not know --format stream-json: one-shot calls run in the text format for the rest of this process, with no token counts",
      fix: `update Hermes, or unset ${HERMES_ONESHOT_USAGE_SETTING}`,
    }));
    return plain();
  }
  const parsed = parseHermesStreamJson(stdout);
  if (!parsed) return stdout;
  const box = usageBox.getStore();
  if (box && parsed.usage) box.usage = parsed.usage;
  return parsed.text;
}
