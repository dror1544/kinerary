/**
 * StructuredModelRunner — the one seam between the interview and whichever CLI
 * is answering.
 *
 * Two reasons this exists rather than the interview shelling out directly:
 *
 *  1. Model choice is per TASK and lives in configuration, not in the code that
 *     needs the answer. `interpret` wants precise and cheap; `extract` wants
 *     long context. They move independently.
 *
 *  2. It is where "own the retry" lives. On 2026-09-07 a fallback chain we did
 *     NOT own swapped models mid-interview — the primary returned 429 and a
 *     different model finished the run under the same SOUL, in the wrong
 *     language. A runner here retries the SAME pinned model and then gives up:
 *     a rate limit degrades to the router's own copy, visibly, never to a
 *     different personality.
 *
 * The `parse` callback IS the schema. There is no JSON-schema enforcement to be
 * had from a CLI, so pretending to enforce one would be theatre — instead the
 * caller supplies a total function from unknown to its own type, and that
 * function is what the tests exercise. Same division as
 * `normaliseExtractedItinerary`: the pure parser is the interesting half, the
 * process spawn is not.
 */
import { execFile, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { structuredLog } from "./redaction.js";
// Re-exported below (not just imported) because hermes-search.ts,
// itinerary-extract.ts and model-runner-env.test.ts all import these two
// names from "./model-runner.js" / "../src/model-runner.js" — the shared
// module move (#284) must not change that public surface.
import { hermesChildEnv, structuringChildEnv } from "../../../shared/child-env.js";
export { hermesChildEnv, structuringChildEnv };

export type RunnerFailure =
  /** No runner configured for this task — the caller proceeds without a model. */
  | "NOT_CONFIGURED"
  /** The CLI is missing, or exited non-zero for a reason that is not a limit. */
  | "FAILED"
  /** Provider said no: 429, quota, overloaded. Retried, then surfaced. */
  | "RATE_LIMITED"
  | "TIMED_OUT"
  /** 5xx from the gateway or the model host — transient, same model, retried. */
  | "UPSTREAM_ERROR"
  /** Credentials rejected. Never retried: a second identical call cannot help. */
  | "UNAUTHORIZED"
  /** The model answered, but `parse` rejected what it said. */
  | "BAD_OUTPUT"
  /**
   * A usage limit (strategy profiles, model-limits.ts) stopped the call BEFORE any runner was built or contacted. Only the switchable
   * runner's gate makes it. It is not a provider failure: no chain advances on it (a quota chain moves on only from RATE_LIMITED), the
   * usage ledger writes no row for it, and it is not a reader fault. The result may carry `limit: { eventId }`.
   */
  | "LIMIT_REACHED";

/**
 * What a call consumed, as far as the provider says. Every field is optional:
 * providers report different things, and a guessed number is worse than a gap.
 */
export interface ModelUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  /**
   * USD. `billed` when a per-token provider charged it; `api_equivalent` when a
   * subscription CLI reports what the call would have cost at API prices — a
   * quota signal, not money spent.
   */
  costUsd?: number;
  costKind?: "billed" | "api_equivalent";
}

/** Two calls' usage together — the empty-answer re-ask is two calls. */
export function addUsage(a: ModelUsage | undefined, b: ModelUsage | undefined): ModelUsage | undefined {
  if (!a) return b;
  if (!b) return a;
  const out: ModelUsage = {};
  for (const key of ["inputTokens", "outputTokens", "totalTokens", "costUsd"] as const) {
    if (a[key] !== undefined || b[key] !== undefined) out[key] = (a[key] ?? 0) + (b[key] ?? 0);
  }
  const kind = a.costKind ?? b.costKind;
  if (kind) out.costKind = kind;
  return out;
}

/**
 * `usedFallback` is set by `quotaFallbackRunner` alone (§ decision 48): true
 * when THIS result — success or failure — came from the fallback runner
 * rather than the primary. Optional and absent everywhere else, so every
 * runner already built before decision 48 constructs `RunnerResult` exactly
 * as it always has; nothing here needed to change for this field to exist.
 */
/** Which binding answered, when it was not the task's first: set by `quotaChainRunner`, where "the fallback" can be any later entry. */
export interface ServedBy { provider: string; model: string }
export type RunnerResult<T> =
  | { ok: true; value: T; attempts: number; ms: number; usage?: ModelUsage; usedFallback?: true; servedBy?: ServedBy }
  | {
      ok: false; reason: RunnerFailure; detail?: string; attempts: number; ms: number; usage?: ModelUsage; usedFallback?: true; servedBy?: ServedBy;
      /** Only with `LIMIT_REACHED`: the limit event that stopped the call, so the person is told once (strategy-profiles.ts `claimLimitNotice`). Absent: the event could not be recorded, and nobody is told. */
      limit?: { eventId: string };
    };

/**
 * A file the model has to LOOK at rather than read as text: a photographed
 * confirmation, a scanned PDF. The bytes travel to the provider as they are.
 */
export interface ModelAttachment {
  mime: string;
  bytes: Uint8Array;
}

/** What an attachment may be. Anything else is refused before a call is made. */
export const ATTACHMENT_MIMES: ReadonlySet<string> = new Set([
  "image/png", "image/jpeg", "image/gif", "image/webp", "application/pdf",
]);

/**
 * Runners that can deliver an attachment — as verified, not as advertised.
 *
 *  - claude: `--input-format stream-json` with image and document content
 *    blocks. A synthetic booking PNG and the same page as a PDF each came back
 *    transcribed exactly, in 9–10 s (2026-09-13, Claude Code 2.1.236,
 *    claude-sonnet-5, `--tools ""`).
 *  - openrouter: OpenAI-shaped content parts. Implemented to OpenRouter's
 *    documented shape and NOT verified live — the machine that built it has no
 *    key. Whether a model reads images is that model's property; one that cannot
 *    tends to answer badly rather than refuse, which the reader's own gate has to
 *    catch.
 *  - codex: NOT here, by decision pending review. codex-cli 0.153.2 with
 *    gpt-5.6-luna transcribed a plain JPEG exactly (8 s), but answered "No text
 *    is visible in the image" for a PNG with a transparent background — a PNG
 *    claude read correctly (2026-09-13). The first probes used only such PNGs,
 *    which is why an earlier note here said codex drops images; it does not.
 *    `-i` takes images, not PDFs. OpenRouter's models failed the same
 *    transparent PNG, so transparency is a reader concern, not codex's alone.
 *  - hermes: no attachment path at all.
 */
export const ATTACHMENT_RUNNERS: ReadonlySet<string> = new Set(["claude", "openrouter"]);

/** Tasks whose every call carries attachments, so only ATTACHMENT_RUNNERS may serve them. */
export const ATTACHMENT_TASKS: ReadonlySet<string> = new Set(["read_image"]);

/** Why these attachments cannot be sent, or null when they can. */
function attachmentProblem(files: readonly ModelAttachment[]): string | null {
  const bad = files.find((file) => !ATTACHMENT_MIMES.has(file.mime));
  return bad ? `unsupported attachment type: ${bad.mime.slice(0, 60)}` : null;
}

function base64Of(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

export interface StructuredModelRequest<T> {
  /** Selects the pinned model. "interpret", "extract", … */
  task: string;
  prompt: string;
  /** Total: returns null for anything it does not accept. Never throws. */
  parse: (raw: unknown) => T | null;
  /**
   * A JSON Schema for the answer, when the caller has one.
   *
   * Advisory, and deliberately so: adapters that can enforce it do (the Codex
   * CLI's `--output-schema`, OpenRouter's structured outputs), and adapters
   * that cannot ignore it. It never replaces `parse` — a schema the provider
   * enforces still describes what the model was ASKED for, and `parse` is what
   * decides whether what came back is acceptable to us.
   */
  schema?: Record<string, unknown>;
  timeoutMs?: number;
  /**
   * Files the model must see. An adapter that cannot deliver them refuses the
   * call — NOT_CONFIGURED, no model contacted — rather than running the prompt
   * without them, because a transcription of a file the model never saw is
   * indistinguishable from a real one.
   */
  attachments?: readonly ModelAttachment[];
  /**
   * Who the call is for: the owner's cost ledger (usage-ledger.ts) records it, and the switchable runner (model-task-settings.ts)
   * resolves the call's model chain under it (the person's chain, then the trip's, then the global one). It is never part of a
   * prompt, and no adapter reads it. Ids only. Absent means the call site did not have one at hand: the ledger shows the call as
   * unattributed and the global chain serves it.
   *
   * BECAUSE IT ROUTES, it must come only from a server-resolved session or route (an interview session's own row, a binding the
   * relay resolved, a route's authenticated trip) — never from message text, and never worked out from a platform or chat id.
   * An id a sender could influence would let them choose which saved chain, and so which provider and model, serves a call.
   */
  attribution?: { tripId?: string; userId?: string };
}

/**
 * The `attribution` field for a call site that may or may not know the trip and the person: `{}` when it knows neither, so the
 * request carries no empty object. A `userId` is passed ONLY by a caller that resolved a person (an interview session's own user);
 * it is never worked out from a chat or platform id here. Both ids also pick the call's model chain (see `attribution`), so a
 * caller passes what the server resolved and nothing a message carried.
 */
export function attributionFor(who: { tripId?: string; userId?: string }): { attribution?: { tripId?: string; userId?: string } } {
  const attribution = { ...(who.tripId ? { tripId: who.tripId } : {}), ...(who.userId ? { userId: who.userId } : {}) };
  return Object.keys(attribution).length > 0 ? { attribution } : {};
}

export interface StructuredModelRunner {
  run<T>(req: StructuredModelRequest<T>): Promise<RunnerResult<T>>;
  /**
   * Which provider and model a task is pinned to, or null when the task is not
   * configured.
   *
   * For RECORDING, never for deciding. A stored extraction is keyed by the
   * configuration that produced it, so a changed model is a new reading rather
   * than a stale cache hit — and that is the only reason to ask. Nothing outside
   * this module may branch on the answer: every caller keeps its own parse and
   * validation gate precisely so that it is correct whichever provider serves
   * the task, and the choice of provider stays configuration.
   */
  describe?(task: string): { provider: string; model: string } | null;
  /**
   * The quota fallback a task has wired behind its primary (`quotaFallbackRunner`),
   * or null/absent when it has none: the fallback's provider and model, and the
   * timeout it is called with when the wrapper imposes one (the group judge's
   * does; the document tasks' fallbacks keep whatever the request carried).
   *
   * Like `describe`, for RECORDING and for the one start-up line that says a
   * fallback is wired: a caller never branches on it to decide anything. The
   * wrappers that route by task (`composeRunners`, `switchableRunner`) pass it
   * through, and a `/model` override reports none, because an override replaces
   * the whole binding, fallback included.
   */
  describeFallback?(task: string): { provider: string; model: string; timeoutMs?: number } | null;
}

/**
 * A provider "you've hit your quota / too many requests" response as it
 * surfaces through a CLI — stderr, stdout, or a non-zero exit. Kept identical
 * in spirit to `isRateLimited` in itinerary-extract.ts: a rate-limited call is
 * worth one retry, a clean failure is not, and conflating the two turns a
 * transient limit into a permanent gap.
 */
export function isRateLimitText(text: string): boolean {
  // "Credit balance is too low" is how a prepaid account that has run out answers through the Claude CLI. It is the same
  // event as OpenRouter's 402, which the HTTP runner already reads as a limit (owner, 2026-11-27: "a fallback ... if credits
  // are over"): without it a chain whose first entry is out of credit fails every call and never reaches its next entry.
  return /\b429\b|rate[\s-]?limit|usage limit|too many requests|quota (?:exceeded|reached)|overloaded|capacity|credit balance is too low|insufficient credits?/i.test(
    String(text ?? ""),
  ) || isOutOfCreditText(text);
}

/**
 * A provider or CLI saying the ACCOUNT is out of credit rather than that a request was too fast. It is a quota
 * limit all the same: the claude CLI prints "Credit balance is too low", OpenAI-shaped APIs say
 * `insufficient_quota` or "billing hard limit". Until 2026-12-19 these read as FAILED, which by the owner's rule
 * ("fallback only due to quota limit, not on failure") never reached a backup, and an interview went six answers
 * deep into it. Also what the relay's operator notice says "out of credit" on.
 */
export function isOutOfCreditText(text: string): boolean {
  return /credit balance is too low|insufficient[\s_-]+credit|insufficient_quota|billing hard limit/i.test(String(text ?? ""));
}

/**
 * What a CLI that exited badly SAID, for classifying the failure: the parsed answer's own error text when the
 * spec can parse one (a claude `result` event with `is_error`), then the tail of the raw output.
 *
 * The tail alone is not enough. A claude result event carries its usage after the message, so on a non-zero exit
 * "Credit balance is too low" can sit more than 250 characters from the end of stdout and never be read. Only the
 * parsed result text is added - never the whole of stdout, which may echo the prompt - so a organizer's own words
 * cannot make a plain failure look like a quota limit.
 */
function failureText(
  spec: Pick<CliSpec, "output">,
  stdout: string,
  stderr: string,
  parse: ((stdout: string) => { ok: true } | { ok: false; detail: string }) | undefined = spec.output,
): { tail: string; said: string } {
  const tail = `${stderr.trim()} ${stdout.trim()}`.trim().slice(-250);
  const parsed = parse ? parse(stdout) : null;
  const said = parsed && !parsed.ok ? parsed.detail : "";
  return { tail, said };
}

/**
 * The first JSON object in a CLI's stdout. Models prepend commentary no matter
 * what the prompt says; this is the same salvage `itinerary-extract.ts` does,
 * and it is deliberately not clever — a model that cannot be salvaged this way
 * fails as BAD_OUTPUT rather than being coaxed.
 */
export function firstJsonObject(text: string): unknown {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

/** How a CLI is invoked for one task. Adapters differ only in this. */
export interface CliSpec {
  bin: string;
  /** Built per call so the model id can be pinned per task. */
  args: (prompt: string, model: string) => string[];
  model: string;
  timeoutMs: number;
  /** Attempts in total, including the first. Never a different model. */
  maxAttempts: number;
  /** Where to run it. Defaults to a neutral directory, not the relay's own checkout. */
  cwd?: string;
  /** How `describe` names this CLI. Defaults to the binary's own name. */
  provider?: string;
  /**
   * How to read the answer out of stdout, for a CLI whose output is not the
   * answer itself. Absent: stdout is the answer.
   */
  output?: (stdout: string) => { ok: true; text: string; usage?: ModelUsage } | { ok: false; detail: string };
  /**
   * How to send attachments, for a CLI that can. Absent: a request carrying any
   * is refused rather than run without them.
   */
  attachments?: {
    args: (model: string) => string[];
    /** Written to stdin, which is then closed. */
    stdin: (prompt: string, files: readonly ModelAttachment[]) => string;
    /** The model's answer out of stdout — or the failure the CLI reported in it. */
    answer: (stdout: string) => { ok: true; text: string; usage?: ModelUsage } | { ok: false; detail: string };
  };
  /**
   * The environment the child gets. Declared per spec because the adapters do
   * not agree on what a child legitimately needs: the Claude CLI needs its own
   * login, Hermes its own config directory. Unset means the base allow-list of
   * `structuringChildEnv` (PATH, HOME, locale, temp dirs, certificates) — never
   * the relay's whole environment, so a spec that forgets to declare one gets
   * less, not everything. Every CLI here reads untrusted text.
   */
  env?: (source?: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
}

export const DEFAULT_TIMEOUT_MS = 45_000;

/** The Claude CLI's own `--effort` levels. */
export const CLAUDE_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export type ClaudeEffort = (typeof CLAUDE_EFFORT_LEVELS)[number];

/**
 * A task's effort from `<TASK>_EFFORT`, or undefined when unset.
 *
 * A value that is not a level THROWS. Passed through, `--effort meduim` makes
 * every call exit non-zero — FAILED — and the router quietly does less for the
 * whole interview, which is the silent downgrade this configuration keeps
 * paying for. Refusing to start is the loud version of the same mistake.
 */
export function claudeEffort(name: string, env: NodeJS.ProcessEnv = process.env): ClaudeEffort | undefined {
  const raw = (env[name] || "").trim().toLowerCase();
  if (!raw) return undefined;
  if ((CLAUDE_EFFORT_LEVELS as readonly string[]).includes(raw)) return raw as ClaudeEffort;
  throw new Error(`${name}=${JSON.stringify(env[name])} is not an effort level (${CLAUDE_EFFORT_LEVELS.join("|")})`);
}

/**
 * The variables a task's claude effort may come from, most specific first: its
 * own `<PREFIX>_EFFORT`, then the `<INHERITS>_EFFORT` of the binding it
 * inherits runner and model from. Taken from MODEL_TASKS, not from the task
 * name: `read_image`'s prefix is `VISION`, and `extract_intake` inherits
 * `EXTRACT`. Looking up only `<TASK>_EFFORT` left every inheriting task
 * without an effort — and so without `--setting-sources ""` and
 * `--strict-mcp-config` — while its sibling `extract` had both.
 */
export function claudeEffortNames(task: string): string[] {
  const spec = MODEL_TASKS.find((t) => t.task === task);
  if (!spec) return [`${task.toUpperCase()}_EFFORT`];
  return [`${spec.prefix}_EFFORT`, ...(spec.inherits ? [`${spec.inherits}_EFFORT`] : [])];
}

export function claudeEffortForTask(task: string, env: NodeJS.ProcessEnv = process.env): ClaudeEffort | undefined {
  for (const name of claudeEffortNames(task)) {
    const effort = claudeEffort(name, env);
    if (effort) return effort;
  }
  return undefined;
}

const warnedEffortUnset = new Set<string>();

/** A backup asked for and not wired, said once per cause per process (this module's runners are rebuilt often). */
const warnedInterpretFallback = new Set<string>();
function warnInterpretFallbackUnusable(reason: string): void {
  if (warnedInterpretFallback.has(reason)) return;
  warnedInterpretFallback.add(reason);
  console.warn(structuredLog("warn", "model_runner.interpret_fallback_unusable", {
    reason,
    effect: "interpret has no backup: a quota limit on the primary surfaces as RATE_LIMITED",
  }));
}

/**
 * The Claude CLI in print mode. `-p` prints one response and exits, which is
 * the whole interaction: no session, no tools, no memory.
 *
 * WITH AN EFFORT, the call is also cut loose from every settings file and MCP
 * server the CLI would otherwise load — `--setting-sources ""` still reaches
 * the login, so nothing else is needed. Without one it inherits them, as it
 * always has: that is where its effort comes from, and on the Mac that was a
 * personal `effortLevel: xhigh` meant for coding sessions. On 2026-09-16 a
 * 4-page PDF's day-by-day extraction took 143s there against a 60s limit and
 * failed every time; at `medium` it took 53s, as it does on the VM. Settings
 * are only dropped when an effort replaces them, because the VM still takes
 * its `medium` from CLAUDE_CONFIG_DIR's settings.json, and dropping that
 * unasked would fall back to the CLI's default — the effort at which the VM
 * once mapped answers to the wrong question (2026-09-11).
 */
export function claudeSpec(
  model: string,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  bin = "claude",
  effort?: ClaudeEffort,
): CliSpec {
  return {
    bin,
    model,
    timeoutMs,
    maxAttempts: 2,
    env: claudeChildEnv,
    // `--tools ""`: a structuring call gets no tools at all. Print mode already
    // denies anything needing permission, but still offers the read-only ones,
    // and a document is untrusted input that should not be able to ask for a
    // file read. Verified to answer normally on 2026-09-13.
    // `--output-format json`: the answer arrives inside one result object that
    // also says what the call used, so quota can be measured rather than guessed.
    //
    // The effort flags are APPENDED rather than an alternative spelling of the
    // call. Dropping tools and reading usage are wanted on every claude call;
    // the settings isolation only where an effort replaces what those settings
    // would have supplied (see the note above). One list, not two forms, so
    // that adding a flag to one and forgetting the other — which is how
    // `--tools ""` could go missing on exactly the calls that pin an effort —
    // is not a shape this function can take.
    args: (prompt, m) => [
      "-p", prompt, "--model", m, "--tools", "", "--output-format", "json",
      ...(effort ? ["--effort", effort, "--setting-sources", "", "--strict-mcp-config"] : []),
    ],
    output: claudeStreamAnswer,
    attachments: {
      args: (m) => [
        "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
        "--model", m, "--tools", "",
      ...(effort ? ["--effort", effort, "--setting-sources", "", "--strict-mcp-config"] : []),
      ],
      stdin: claudeStreamMessage,
      answer: claudeStreamAnswer,
    },
  };
}

/** One user turn for `claude -p --input-format stream-json`: the files, then the prompt. */
export function claudeStreamMessage(prompt: string, files: readonly ModelAttachment[]): string {
  const blocks = files.map((file) => ({
    type: file.mime === "application/pdf" ? "document" : "image",
    source: { type: "base64", media_type: file.mime, data: base64Of(file.bytes) },
  }));
  return `${JSON.stringify({
    type: "user",
    message: { role: "user", content: [...blocks, { type: "text", text: prompt }] },
  })}\n`;
}

/**
 * The final `result` object of a `--output-format json` or `stream-json` run,
 * with what the call used. The token counts include cached input; the cost is
 * what the CLI reports the call would cost at API prices.
 */
export function claudeStreamAnswer(stdout: string): { ok: true; text: string; usage?: ModelUsage } | { ok: false; detail: string } {
  type StreamResult = {
    type?: unknown;
    subtype?: unknown;
    is_error?: unknown;
    result?: unknown;
    total_cost_usd?: unknown;
    usage?: Record<string, unknown>;
  };
  let result: StreamResult | null = null;
  for (const line of stdout.split("\n")) {
    if (!line.trim().startsWith("{")) continue;
    try {
      const event = JSON.parse(line) as StreamResult;
      if (event.type === "result") result = event;
    } catch {
      // A partial or non-JSON line says nothing about the answer.
    }
  }
  if (!result) return { ok: false, detail: "no result event in stream" };
  if (result.is_error === true || result.subtype !== "success") {
    return { ok: false, detail: String(result.result ?? result.subtype ?? "error").slice(0, 250) };
  }
  const n = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
  const u = result.usage ?? {};
  const cached = (n(u.cache_creation_input_tokens) ?? 0) + (n(u.cache_read_input_tokens) ?? 0);
  const usage: ModelUsage = {};
  if (n(u.input_tokens) !== undefined) usage.inputTokens = n(u.input_tokens)! + cached;
  if (n(u.output_tokens) !== undefined) usage.outputTokens = n(u.output_tokens)!;
  if (n(result.total_cost_usd) !== undefined) {
    usage.costUsd = n(result.total_cost_usd)!;
    usage.costKind = "api_equivalent";
  }
  return {
    ok: true,
    text: typeof result.result === "string" ? result.result : "",
    ...(Object.keys(usage).length ? { usage } : {}),
  };
}

/**
 * Hermes with a no-tools profile — the invocation `extractItinerary` already
 * uses in production, kept so the runner can be pointed at the known-good path
 * while the Claude adapter is being measured against it.
 *
 * `--ignore-rules` rather than `--safe-mode`: both give a clean single-turn
 * run, but `--safe-mode` also discards the profile's model config.
 */
export function hermesSpec(profile: string, timeoutMs = DEFAULT_TIMEOUT_MS, bin = "hermes"): CliSpec {
  return {
    bin,
    model: profile,
    timeoutMs,
    maxAttempts: 2,
    env: hermesChildEnv,
    args: (prompt, p) => ["-p", p, "chat", "-q", prompt, "-Q", "--ignore-rules", "--reasoning", "none"],
  };
}

type RunOnce = { ok: true; stdout: string; usage?: ModelUsage } | { ok: false; reason: RunnerFailure; detail: string };

/**
 * A bounded model call must not depend on WHERE it was spawned from.
 *
 * `execFile` inherits the parent's cwd and environment, and the parent here is
 * the relay — a long-running process living inside the kinerary checkout. So
 * `claude -p` was being started in a directory containing CLAUDE.md, a
 * `.claude/settings.json` full of hooks, and a repo it will happily read; and
 * with the environment of whatever shell launched the relay, which on this
 * machine includes an ambient Claude Code session's own `CLAUDE_CODE_*`
 * variables.
 *
 * That is not a theoretical tidiness argument. On 2026-09-10 the SAME document,
 * model, prompt and timeout produced four accepted proposals in 188s through
 * `tools/extract-intake-check.ts` and `proposed: 0, malformed: 0` in 25s
 * through the relay — well-formed output containing nothing, twice, from a
 * booking PDF full of trip details.
 *
 * `codexSpec` already ran in `tmpdir()` for its own reasons; the CLI path never
 * did. Now both are hermetic: a neutral directory, and the caller's session
 * variables stripped so a nested CLI cannot mistake this for a conversation it
 * is part of. PATH and HOME stay — the binary has to be findable and has to
 * reach its own credentials.
 *
 * CLAUDE_CODE_OAUTH_TOKEN is the one CLAUDE_CODE_ variable that is a
 * credential, not session state, and it stays. On a Mac the CLI finds its login
 * in the keychain, so stripping it cost nothing; on the Proxmox VM the relay
 * runs in a container with no keychain, the token from `claude setup-token` is
 * the CLI's only credential, and stripping it made every interpret call exit
 * non-zero — FAILED — until the interview stalled on its first typed answer
 * (2026-09-11).
 *
 * This used to be `hermeticEnv()`, a DENY-list that stripped those session
 * variables and passed everything else through. It was removed rather than
 * kept: its signature matched `CliSpec.env`, so it type-checked there while
 * handing a child the relay's tokens, database URL, LD_PRELOAD and
 * SSH_AUTH_SOCK. Every spawn now builds an allow-list through
 * `structuringChildEnv`; the two lessons above are what `claudeChildEnv`
 * has to keep honouring (CLAUDE_CODE_OAUTH_TOKEN in, session state out) and
 * `test/model-runner-env.test.ts` pins both.
 */

/**
 * `STRUCTURING_BASE_ENV` (the variables EVERY structuring child may see: how
 * to find its own executable, a place to write, a locale, and certificates —
 * nothing there is a credential) and the one allow-list builder on top of it,
 * `structuringChildEnv` (the base set plus `extra`, a CLI's OWN credentials or
 * config location, and nothing else the relay holds), now live in
 * `shared/child-env.js` (#284) — imported above and re-exported below so this
 * module's public surface is unchanged. An allow-list, because a deny-list
 * cannot be audited — a secret the relay gains later is withheld by default
 * rather than by remembering to add it. Codex, Claude and Hermes each express
 * their environment through this, so there is one mechanism to check rather
 * than three — and, since #284, one DEFINITION to check, shared with
 * mcp/mcp.js's own Hermes child.
 */

/**
 * The minimal environment a nested Claude CLI needs: its own login, a place to
 * run, and certificates. Everything else the relay holds — provider keys for
 * other services, bot tokens, database URLs — is withheld, on the same grounds
 * as `codexChildEnv`.
 *
 * This is an allowlist, and that is the whole point. The `hermeticEnv` it
 * replaced was a denylist: it strips session state and passes the rest through, so every
 * secret the relay held reached a `claude -p` that was being handed untrusted
 * organizer text. Codex was isolated for that reason (#58) while the runner
 * the production configuration actually uses was not, and a denylist cannot be
 * audited — you would have to enumerate every secret that will ever exist.
 *
 * The CLI's OWN credentials stay, because withholding them does not reduce the
 * blast radius of a prompt injection and does break the call: a child that
 * cannot authenticate exits non-zero, the task returns FAILED, and the router
 * silently does less for the rest of the interview. Stripping
 * CLAUDE_CODE_OAUTH_TOKEN did exactly that on the VM on 2026-09-11.
 * CLAUDE_CONFIG_DIR stays for the same reason — the VM takes its effort from
 * the settings.json there, and losing it falls back to the CLI's default.
 *
 * USER and LOGNAME stay too, for the same reason: on macOS the CLI finds its
 * login in the Keychain under the account name taken from USER, so without it
 * every call answers "Not logged in" and the task returns FAILED. That is what
 * the allow-list did to the Mac after #192 — found 2026-09-25 by running the
 * real-model harness (HOME and PATH alone: "Not logged in"; plus USER: works;
 * LOGNAME alone: does not). Neither is a secret: they name who runs the relay.
 */
export function claudeChildEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return structuringChildEnv(
    [
      "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CONFIG_DIR",
      "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN",
      "XDG_CACHE_HOME", "USER", "LOGNAME",
    ],
    source,
  );
}

/** `claudeChildEnv()` of the process, with the Claude CLI's own two credentials taken from `built` where it holds one. */
export function claudeChildEnvWith(built: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const child = claudeChildEnv();
  for (const name of ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"] as const) {
    const value = (built[name] ?? "").trim();
    if (value) child[name] = value;
  }
  return child;
}

/**
 * The minimal environment a nested Codex CLI needs to locate its executable,
 * authentication/config directory and system certificates. In particular,
 * provider keys, bot tokens and other relay configuration never reach a model
 * process that is structuring untrusted organizer input.
 */
export function codexChildEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return structuringChildEnv(["CODEX_HOME"], source);
}

// `hermesChildEnv` (HERMES_HOME on top of the base) is also shared/child-env.js
// now — imported and re-exported above, not redefined here. mcp/mcp.js's own
// Hermes-extracting child builds its environment the same way.

/**
 * The one place a CliSpec's environment becomes a child's. `?? {}` matters:
 * Node treats `env: undefined` as "inherit everything", so an env function that
 * returned nothing would otherwise hand the child the relay's whole environment.
 * Empty is the safe reading of "no variables".
 */
export function specEnv(spec: Pick<CliSpec, "env">): NodeJS.ProcessEnv {
  return (spec.env ?? (() => structuringChildEnv()))() ?? {};
}

function runOnce(spec: CliSpec, prompt: string): Promise<RunOnce> {
  return new Promise((resolve) => {
    execFile(
      spec.bin,
      spec.args(prompt, spec.model),
      { timeout: spec.timeoutMs, maxBuffer: 10 * 1024 * 1024, cwd: spec.cwd ?? tmpdir(), env: specEnv(spec) },
      (err, stdout, stderr) => {
        if (!err) {
          if (!spec.output) return resolve({ ok: true, stdout: String(stdout) });
          const answer = spec.output(String(stdout));
          if (answer.ok) return resolve({ ok: true, stdout: answer.text, ...(answer.usage ? { usage: answer.usage } : {}) });
          return resolve({ ok: false, reason: isRateLimitText(answer.detail) ? "RATE_LIMITED" : "FAILED", detail: answer.detail });
        }
        const { tail, said } = failureText(spec, String(stdout ?? ""), String(stderr ?? ""));
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          return resolve({ ok: false, reason: "FAILED", detail: `${spec.bin} not found` });
        }
        if (err.killed || err.signal) {
          return resolve({ ok: false, reason: "TIMED_OUT", detail: `timed out (${spec.timeoutMs}ms)` });
        }
        if (isRateLimitText(said)) return resolve({ ok: false, reason: "RATE_LIMITED", detail: said });
        if (isRateLimitText(tail)) return resolve({ ok: false, reason: "RATE_LIMITED", detail: tail });
        return resolve({ ok: false, reason: "FAILED", detail: tail || `exit ${(err as NodeJS.ErrnoException).code}` });
      },
    );
  });
}

/**
 * A CLI call whose input goes through stdin — how files reach a CLI that takes
 * them. Same hermetic directory and environment as `runOnce`, same failure
 * vocabulary.
 *
 * Same `spec.env ?? structuringChildEnv` policy as `runOnce`, applied here during
 * integration of #144 (which predates this function): this is the path an
 * organizer-uploaded document actually travels — `claudeSpec()`'s
 * `attachments` block is only consumed here — so it is the one #144's own
 * threat model ("a crafted document") most needs covered, and leaving it on
 * the denylist while `runOnce` moved would have silently reopened #58 on the
 * one call site untested by `claude-isolation.test.ts`.
 */
function runWithInput(spec: CliSpec, args: string[], input: string): Promise<RunOnce> {
  return new Promise((resolve) => {
    const child = spawn(spec.bin, args, { cwd: spec.cwd ?? tmpdir(), env: specEnv(spec), stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    let settled = false;
    const finish = (result: RunOnce) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({ ok: false, reason: "TIMED_OUT", detail: `timed out (${spec.timeoutMs}ms)` });
    }, spec.timeoutMs);
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (d: string) => {
      if (out.length < 10 * 1024 * 1024) out += d;
    });
    child.stderr?.on("data", (d: string) => {
      err = (err + d).slice(-8_000);
    });
    child.on("error", (e: NodeJS.ErrnoException) => {
      finish({
        ok: false,
        reason: "FAILED",
        detail: e?.code === "ENOENT" ? `${spec.bin} not found` : String(e?.message ?? e).slice(0, 250),
      });
    });
    child.on("close", (code) => {
      if (code === 0) return finish({ ok: true, stdout: out });
      const { tail, said } = failureText(spec, out, err, spec.attachments?.answer);
      if (isRateLimitText(said)) return finish({ ok: false, reason: "RATE_LIMITED", detail: said });
      if (isRateLimitText(tail)) return finish({ ok: false, reason: "RATE_LIMITED", detail: tail });
      finish({ ok: false, reason: "FAILED", detail: tail || `exit ${code}` });
    });
    // A CLI that exits before reading its input breaks the pipe; `close` reports
    // the exit, so the write error itself has nothing to add.
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });
}

async function runAttached(spec: CliSpec, prompt: string, files: readonly ModelAttachment[]): Promise<RunOnce> {
  const via = spec.attachments!;
  const out = await runWithInput(spec, via.args(spec.model), via.stdin(prompt, files));
  if (!out.ok) return out;
  const answer = via.answer(out.stdout);
  if (answer.ok) return { ok: true, stdout: answer.text, ...(answer.usage ? { usage: answer.usage } : {}) };
  return { ok: false, reason: isRateLimitText(answer.detail) ? "RATE_LIMITED" : "FAILED", detail: answer.detail };
}

/**
 * Only a transient failure is worth spending a second attempt on — and the
 * retry is always the SAME pinned model. Never a fallback to another one; that
 * is the 2026-09-07 failure this module exists to prevent.
 */
export function worthRetrying(reason: RunnerFailure): boolean {
  return reason === "RATE_LIMITED" || reason === "TIMED_OUT" || reason === "UPSTREAM_ERROR";
}

// ── Codex CLI ────────────────────────────────────────────────────────────────

/**
 * `codex exec`, as a one-shot structuring call.
 *
 * Three things make it a better fit than the plain print-mode CLIs above:
 *
 *  - `--output-schema` is real enforcement. The model is constrained to the
 *    shape rather than asked politely for it in a prompt, which is the single
 *    biggest source of BAD_OUTPUT on this path.
 *  - `-o <file>` gives the final message on its own. Codex echoes the answer
 *    into its own transcript on stdout, so a `firstJsonObject` over stdout
 *    would span from the echo's first brace to the copy's last one and parse
 *    as neither.
 *  - It authenticates through CODEX_HOME, so it needs no key of ours.
 *
 * Isolation matters as much as any of that: `--ephemeral --ignore-rules
 * --skip-git-repo-check` and a neutral cwd, so a call made from inside this
 * repository does not quietly inherit CLAUDE.md, AGENTS.md or a session.
 * A structuring call must depend on its prompt and nothing else.
 */
export interface CodexSpec {
  bin: string;
  model: string;
  timeoutMs: number;
  maxAttempts: number;
  /** Where the process runs. Neutral by default so no repo rules apply. */
  cwd: string;
  /**
   * `model_reasoning_effort`, passed as `-c model_reasoning_effort="<level>"`.
   * Absent: whatever the model's catalog default is (medium for the luna models).
   * Set by the group judge, which wants the lowest the catalog offers.
   */
  effort?: CodexEffort;
}

/** The levels `codex debug models` lists across the catalog (2026-10-17, codex-cli 0.160.0): `low` is the lowest anywhere. */
export const CODEX_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export type CodexEffort = (typeof CODEX_EFFORT_LEVELS)[number];

/**
 * Disable every Codex agent capability that could act on untrusted document
 * text. `read-only` limits writes; these flags also remove shell, network,
 * computer-use, MCP, plugins, apps and delegation from the model's tool set.
 *
 * Not a precaution in the abstract. `codex exec` loads the whole CODEX_HOME it
 * runs under, which on the machine this was built on meant a shell
 * (`exec_command`), web access (`web__run`), `apply_patch`, computer-use MCP
 * tools, image generation, plugins and apps — all offered to a model reading an
 * untrusted document. Asked to list its tools it named fourteen, and asked to
 * transcribe a PDF it ran python over the file on its own (2026-09-13). A
 * read-only sandbox limits writes, not reading files or reaching the network.
 *
 * With these flags the same model lists only `exec`, `wait` and
 * `request_user_input`, and `exec` refuses ("code-mode host is disabled").
 * Structured output, image input and extraction were probed unchanged.
 *
 * The login's own CODEX_HOME is kept deliberately. A private copy would refresh
 * the login's token in one place and lock the other copy out.
 */
export const CODEX_ISOLATION_FEATURES: readonly string[] = [
  "shell_tool", "unified_exec", "shell_snapshot", "code_mode_host",
  "apps", "plugins", "remote_plugin", "plugin_sharing",
  "browser_use", "browser_use_external", "browser_use_full_cdp_access", "in_app_browser", "computer_use",
  "hooks", "multi_agent", "image_generation", "view_image", "sleep_tool",
  "skill_search", "skill_mcp_dependency_install", "tool_suggest", "tool_call_mcp_elicitation",
];

export const CODEX_ISOLATION_ARGS: readonly string[] = [
  // Auth still comes from CODEX_HOME, but no config.toml can re-enable a tool.
  "--ignore-user-config",
  ...CODEX_ISOLATION_FEATURES.flatMap((feature) => ["--disable", feature]),
  "-c", "mcp_servers={}",
  "-c", "plugins={}",
  "-c", "apps={}",
  "-c", 'shell_environment_policy.inherit="none"',
];

/**
 * Whether this machine's codex knows every feature the isolation disables —
 * null when it does, or what is wrong.
 *
 * Feature names are version-specific, and codex EXITS on one it does not know
 * ("Unknown feature flag"). Unchecked, a codex older or newer than the one the
 * list was written against would fail every structuring call at call time. The
 * relay is meant to ask once at startup instead, and to refuse codex bindings
 * loudly if the answer is not a clean match — never running codex with a
 * shorter list.
 *
 * Fail-safe by construction: "cannot run `codex features list`" (binary
 * missing, non-zero exit, timeout) is a PROBLEM string, never null, so a codex
 * that cannot be checked is refused rather than trusted.
 *
 * WIRED: `relay/server.ts` calls this once at startup when any `*_RUNNER` is
 * codex, and on a problem sets `KINERARY_CODEX_ISOLATION_UNVERIFIED=1`, which
 * `runnerForBinding` reads to make codex no binding at all. The probe runs
 * under `codexChildEnv()` like the real call, not the relay's whole environment.
 * Known limit: the startup check only runs when codex is bound by ENV; a super
 * admin's runtime `/model` override to codex on a relay where no env task is
 * codex is not checked (see the handover's carry-forward).
 *
 * #58 is the pair: the `--disable` list and `--ignore-user-config` (PR #91)
 * plus this probe (PR #92), both now on this branch.
 */
export function codexIsolationProblem(bin = "codex", timeoutMs = 20_000): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(bin, ["features", "list"], { timeout: timeoutMs, cwd: tmpdir(), env: codexChildEnv(), maxBuffer: 1024 * 1024 }, (err, stdout) => {
      if (err) {
        resolve(`cannot run "${bin} features list": ${String((err as NodeJS.ErrnoException).code ?? err.message).slice(0, 120)}`);
        return;
      }
      const known = new Set(String(stdout).split("\n").map((line) => line.trim().split(/\s+/)[0]).filter(Boolean));
      const missing = CODEX_ISOLATION_FEATURES.filter((feature) => !known.has(feature));
      resolve(missing.length ? `codex does not know isolation feature(s): ${missing.join(", ")}` : null);
    });
  });
}

export function codexSpec(model: string, timeoutMs = DEFAULT_TIMEOUT_MS, over: Partial<CodexSpec> = {}): CodexSpec {
  return { bin: "codex", model, timeoutMs, maxAttempts: 2, cwd: tmpdir(), ...over };
}

async function runCodexOnce(spec: CodexSpec, req: { prompt: string; schema?: Record<string, unknown> }): Promise<RunOnce> {
  const dir = await mkdtemp(join(tmpdir(), "kinerary-codex-"));
  const answerPath = join(dir, "answer.json");
  const args = [
    "exec",
    "-m", spec.model,
    "-s", "read-only",
    "--skip-git-repo-check",
    "--ephemeral",
    "--ignore-rules",
    ...CODEX_ISOLATION_ARGS,
    ...(spec.effort ? ["-c", `model_reasoning_effort="${spec.effort}"`] : []),
    "-o", answerPath,
  ];
  if (req.schema) {
    const schemaPath = join(dir, "schema.json");
    await writeFile(schemaPath, JSON.stringify(req.schema), "utf8");
    args.push("--output-schema", schemaPath);
  }
  args.push(req.prompt);

  try {
    const exited = await new Promise<{ code: number | null; err: string }>((resolve) => {
      // spawn, not execFile: stdin must be closed. Codex waits on it for extra
      // instructions otherwise, and a call that hangs on an empty pipe is worse
      // than one that fails.
      // codexChildEnv, not a denylist: an allowlist, so a secret the relay
      // gains later is withheld by default rather than by remembering to add it.
      const child = spawn(spec.bin, args, {
        cwd: spec.cwd,
        env: codexChildEnv(),
        stdio: ["ignore", "pipe", "pipe"],
      });
      let err = "";
      let settled = false;
      const timer = setTimeout(() => {
        settled = true;
        child.kill("SIGKILL");
        resolve({ code: null, err: `timed out (${spec.timeoutMs}ms)` });
      }, spec.timeoutMs);
      child.stdout?.on("data", () => {});
      child.stderr?.on("data", (d) => { err += String(d); });
      child.on("error", (e) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ code: -1, err: String(e?.message ?? e) });
      });
      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ code, err });
      });
    });

    if (exited.code === null) return { ok: false, reason: "TIMED_OUT", detail: exited.err };
    if (exited.code === -1) return { ok: false, reason: "FAILED", detail: `${spec.bin}: ${exited.err.slice(0, 250)}` };

    let answer = "";
    try {
      answer = await readFile(answerPath, "utf8");
    } catch {
      answer = "";
    }
    if (!answer.trim()) {
      const tail = exited.err.trim().slice(-250);
      if (isRateLimitText(tail)) return { ok: false, reason: "RATE_LIMITED", detail: tail };
      return { ok: false, reason: exited.code === 0 ? "BAD_OUTPUT" : "FAILED", detail: tail || `exit ${exited.code}` };
    }
    // Codex prints "tokens used" and the total after its transcript. It is the
    // only usage it reports; there is no per-call price on a subscription.
    const tokens = /tokens used\s*[:\n]?\s*([\d,]+)/i.exec(exited.err)?.[1];
    const total = tokens ? Number(tokens.replace(/,/g, "")) : NaN;
    return { ok: true, stdout: answer, ...(Number.isFinite(total) ? { usage: { totalTokens: total } } : {}) };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export function codexRunner(specs: Record<string, CodexSpec>): StructuredModelRunner {
  return {
    describe(task) {
      const spec = specs[task];
      return spec ? { provider: "codex", model: spec.model } : null;
    },
    async run<T>(req: StructuredModelRequest<T>): Promise<RunnerResult<T>> {
      const started = Date.now();
      const spec = specs[req.task];
      if (!spec) return { ok: false, reason: "NOT_CONFIGURED", attempts: 0, ms: 0 };
      // See ATTACHMENT_RUNNERS: codex was seen dropping an attached image, so it
      // is never handed one.
      if (req.attachments?.length) {
        return { ok: false, reason: "NOT_CONFIGURED", detail: "codex cannot take attachments", attempts: 0, ms: 0 };
      }
      const timeoutMs = req.timeoutMs ?? spec.timeoutMs;
      let attempts = 0;
      let last: { reason: RunnerFailure; detail: string } = { reason: "FAILED", detail: "" };
      while (attempts < spec.maxAttempts) {
        attempts += 1;
        const out = await runCodexOnce({ ...spec, timeoutMs }, req);
        if (out.ok) {
          const used = out.usage ? { usage: out.usage } : {};
          const parsed = req.parse(firstJsonObject(out.stdout));
          if (parsed !== null) return { ok: true, value: parsed, attempts, ms: Date.now() - started, ...used };
          return { ok: false, reason: "BAD_OUTPUT", detail: out.stdout.slice(0, 250), attempts, ms: Date.now() - started, ...used };
        }
        last = { reason: out.reason, detail: out.detail };
        if (!worthRetrying(out.reason)) break;
      }
      return { ok: false, reason: last.reason, detail: last.detail, attempts, ms: Date.now() - started };
    },
  };
}

// ── OpenRouter ───────────────────────────────────────────────────────────────

export const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

/** One task's OpenRouter binding. */
export interface HttpSpec {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
  maxAttempts: number;
  /**
   * Ask for `response_format: {type:"json_object"}`. Worth having when the
   * model supports it and harmless when it does not — a model that rejects it
   * is remembered and retried without it (see `jsonModeRefused`).
   */
  jsonMode: boolean;
  maxOutputTokens?: number;
  /**
   * OpenRouter provider routing, sent as the request's `provider` object. Only a
   * task that has a reason sets it (`OPENROUTER_TASK_OPTIONS`): the group judge
   * sends `{ data_collection: "deny" }` because it reads family chatter. Routing
   * WITHIN one model - which host serves it - never a different model, so it is
   * not the fallback the note in `callOpenRouter` forbids.
   */
  provider?: Readonly<Record<string, unknown>>;
}

export function openRouterSpec(
  model: string,
  apiKey: string,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  over: Partial<HttpSpec> = {},
): HttpSpec {
  return {
    baseUrl: OPENROUTER_BASE_URL,
    apiKey,
    model,
    timeoutMs,
    maxAttempts: 3,
    jsonMode: true,
    ...over,
  };
}

/**
 * Models that answered 400 to `response_format`. Process-lifetime, per model:
 * the first call pays one wasted request, every later call skips json mode.
 * Deliberately not persisted — a model gaining support should not need a
 * database migration to be noticed.
 */
const jsonModeRefused = new Set<string>();

/** Whether a 400 is "I do not support response_format" rather than a real fault. */
export function isJsonModeRejection(body: string): boolean {
  return /response_format|json[_\s-]?object|json[_\s-]?mode|structured output/i.test(String(body ?? ""));
}

/** Maps one HTTP status onto the closed reason set. */
export function reasonForStatus(status: number, body: string): RunnerFailure {
  if (status === 401 || status === 403) return "UNAUTHORIZED";
  // 402 is OpenRouter for "out of credits". It is a limit, not a fault, and it
  // must not read as FAILED — the two are told apart for the same reason
  // `isRateLimited` exists in itinerary-extract.ts.
  if (status === 429 || status === 402) return "RATE_LIMITED";
  if (status === 408 || status === 504) return "TIMED_OUT";
  if (status >= 500) return "UPSTREAM_ERROR";
  if (isRateLimitText(body)) return "RATE_LIMITED";
  return "FAILED";
}

/** The assistant text out of an OpenAI-shaped chat completion, or null. */
export function completionText(payload: unknown): string | null {
  const choices = (payload as { choices?: unknown })?.choices;
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const message = (choices[0] as { message?: { content?: unknown } })?.message;
  const content = message?.content;
  if (typeof content === "string") return content;
  // Some providers return content as an array of parts.
  if (Array.isArray(content)) {
    const text = content
      .map((part) => (typeof part === "string" ? part : (part as { text?: unknown })?.text))
      .filter((t): t is string => typeof t === "string")
      .join("");
    return text.length > 0 ? text : null;
  }
  return null;
}

type Fetcher = typeof fetch;

async function callOpenRouter(
  spec: HttpSpec,
  prompt: string,
  doFetch: Fetcher,
  files: readonly ModelAttachment[] = [],
): Promise<RunOnce> {
  // Files as content parts beside the prompt: images as data URLs, a PDF as a
  // `file` part, which is OpenRouter's documented shape for both.
  const userContent = files.length === 0
    ? prompt
    : [
        ...files.map((file) => file.mime === "application/pdf"
          ? { type: "file", file: { filename: "document.pdf", file_data: `data:application/pdf;base64,${base64Of(file.bytes)}` } }
          : { type: "image_url", image_url: { url: `data:${file.mime};base64,${base64Of(file.bytes)}` } }),
        { type: "text", text: prompt },
      ];
  const useJsonMode = spec.jsonMode && !jsonModeRefused.has(spec.model);
  const body: Record<string, unknown> = {
    model: spec.model,
    // Deterministic: this is a structuring task, not a writing one.
    temperature: 0,
    messages: [{ role: "user", content: userContent }],
    ...(useJsonMode ? { response_format: { type: "json_object" } } : {}),
    // Token counts and the charged cost come back on the response.
    usage: { include: true },
    ...(spec.maxOutputTokens ? { max_tokens: spec.maxOutputTokens } : {}),
    ...(spec.provider ? { provider: spec.provider } : {}),
    // NOTE: deliberately no `models: [...]` fallback array. OpenRouter's own
    // model-fallback is precisely the thing that finished an interview under a
    // different model on 2026-09-07. Provider routing WITHIN one model is fine
    // — same weights, different host; a different model is not.
  };

  let res: Response;
  try {
    res = await doFetch(`${spec.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${spec.apiKey}`,
        "content-type": "application/json",
        // OpenRouter attribution. Not a credential, and not required.
        "http-referer": "https://kinerary.local",
        "x-title": "Kinerary control plane",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(spec.timeoutMs),
    });
  } catch (e) {
    const name = (e as Error)?.name ?? "";
    if (name === "TimeoutError" || name === "AbortError") {
      return { ok: false, reason: "TIMED_OUT", detail: `timed out (${spec.timeoutMs}ms)` };
    }
    return { ok: false, reason: "UPSTREAM_ERROR", detail: String((e as Error)?.message ?? e).slice(0, 250) };
  }

  const text = await res.text().catch(() => "");
  if (!res.ok) {
    if (res.status === 400 && useJsonMode && isJsonModeRejection(text)) {
      // Not a fault: this model has no json mode. Remember, and let the retry
      // loop spend its next attempt without it.
      jsonModeRefused.add(spec.model);
      return { ok: false, reason: "UPSTREAM_ERROR", detail: "response_format unsupported; retrying without it" };
    }
    return { ok: false, reason: reasonForStatus(res.status, text), detail: `${res.status} ${text.slice(0, 250)}` };
  }

  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    return { ok: false, reason: "FAILED", detail: `unparseable response body: ${text.slice(0, 200)}` };
  }
  // A 200 carrying an error object is how OpenRouter reports some upstream
  // failures. Treated as the status it describes, not as a successful call.
  const embedded = (payload as { error?: { message?: unknown; code?: unknown } })?.error;
  if (embedded) {
    const message = String(embedded.message ?? "");
    const code = Number(embedded.code);
    return {
      ok: false,
      reason: Number.isFinite(code) && code >= 400 ? reasonForStatus(code, message) : reasonForStatus(0, message),
      detail: message.slice(0, 250),
    };
  }

  const content = completionText(payload);
  // A completion that carries no message at all is the host failing, not the
  // model answering: on 2026-09-13 one minimax/minimax-m3 call came back that
  // way, and the identical request answered normally minutes later. So it is
  // retried like any upstream error — on the SAME model, never another.
  if (content === null) {
    const finish = (payload as { choices?: { finish_reason?: unknown }[] })?.choices?.[0]?.finish_reason;
    return { ok: false, reason: "UPSTREAM_ERROR", detail: `no message content in completion (finish_reason: ${String(finish ?? "none")})` };
  }
  const reported = (payload as { usage?: Record<string, unknown> })?.usage ?? {};
  const n = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
  const usage: ModelUsage = {};
  if (n(reported.prompt_tokens) !== undefined) usage.inputTokens = n(reported.prompt_tokens)!;
  if (n(reported.completion_tokens) !== undefined) usage.outputTokens = n(reported.completion_tokens)!;
  if (n(reported.total_tokens) !== undefined) usage.totalTokens = n(reported.total_tokens)!;
  if (n(reported.cost) !== undefined) {
    usage.costUsd = n(reported.cost)!;
    usage.costKind = "billed";
  }
  return { ok: true, stdout: content, ...(Object.keys(usage).length ? { usage } : {}) };
}

/**
 * A runner over OpenRouter, one pinned model per task.
 *
 * The interview does not know this exists — it asks for a task and gets typed
 * data. Which is the point of `StructuredModelRunner`: extraction can sit on a
 * long-context model at one price and `interpret` on a cheap precise one, and
 * neither choice reaches the code that needs the answer.
 */
export function openRouterRunner(specs: Record<string, HttpSpec>, doFetch: Fetcher = fetch): StructuredModelRunner {
  return {
    describe(task) {
      const spec = specs[task];
      return spec && spec.apiKey ? { provider: "openrouter", model: spec.model } : null;
    },
    async run<T>(req: StructuredModelRequest<T>): Promise<RunnerResult<T>> {
      const started = Date.now();
      const spec = specs[req.task];
      if (!spec) return { ok: false, reason: "NOT_CONFIGURED", attempts: 0, ms: 0 };
      if (!spec.apiKey) return { ok: false, reason: "NOT_CONFIGURED", detail: "no api key", attempts: 0, ms: 0 };
      const files = req.attachments ?? [];
      const problem = attachmentProblem(files);
      if (problem) return { ok: false, reason: "FAILED", detail: problem, attempts: 0, ms: 0 };
      const timeoutMs = req.timeoutMs ?? spec.timeoutMs;
      let attempts = 0;
      let last: { reason: RunnerFailure; detail: string } = { reason: "FAILED", detail: "" };
      while (attempts < spec.maxAttempts) {
        attempts += 1;
        const out = await callOpenRouter({ ...spec, timeoutMs }, req.prompt, doFetch, files);
        if (out.ok) {
          const used = out.usage ? { usage: out.usage } : {};
          const parsed = req.parse(firstJsonObject(out.stdout));
          if (parsed !== null) return { ok: true, value: parsed, attempts, ms: Date.now() - started, ...used };
          return { ok: false, reason: "BAD_OUTPUT", detail: out.stdout.slice(0, 250), attempts, ms: Date.now() - started, ...used };
        }
        last = { reason: out.reason, detail: out.detail };
        if (!worthRetrying(out.reason)) break;
      }
      return { ok: false, reason: last.reason, detail: last.detail, attempts, ms: Date.now() - started };
    },
  };
}

/**
 * A runner over one CLI spec per task. `specs` is the model pinning: a task
 * with no spec is NOT_CONFIGURED, and the caller carries on without a model
 * rather than failing — the same contract `extractItinerary` already has.
 */
export function cliRunner(specs: Record<string, CliSpec>): StructuredModelRunner {
  return {
    describe(task) {
      const spec = specs[task];
      if (!spec) return null;
      return { provider: spec.provider ?? spec.bin.split("/").pop() ?? spec.bin, model: spec.model };
    },
    async run<T>(req: StructuredModelRequest<T>): Promise<RunnerResult<T>> {
      const started = Date.now();
      const spec = specs[req.task];
      if (!spec) return { ok: false, reason: "NOT_CONFIGURED", attempts: 0, ms: 0 };
      const files = req.attachments ?? [];
      if (files.length > 0 && !spec.attachments) {
        return { ok: false, reason: "NOT_CONFIGURED", detail: `${spec.bin} cannot take attachments`, attempts: 0, ms: 0 };
      }
      const problem = attachmentProblem(files);
      if (problem) return { ok: false, reason: "FAILED", detail: problem, attempts: 0, ms: 0 };
      const timeoutMs = req.timeoutMs ?? spec.timeoutMs;
      let attempts = 0;
      let last: { reason: RunnerFailure; detail: string } = { reason: "FAILED", detail: "" };
      while (attempts < spec.maxAttempts) {
        attempts += 1;
        const out = files.length > 0
          ? await runAttached({ ...spec, timeoutMs }, req.prompt, files)
          : await runOnce({ ...spec, timeoutMs }, req.prompt);
        if (out.ok) {
          const used = out.usage ? { usage: out.usage } : {};
          const parsed = req.parse(firstJsonObject(out.stdout));
          if (parsed !== null) return { ok: true, value: parsed, attempts, ms: Date.now() - started, ...used };
          // Bad output is not retried: the same prompt to the same pinned model
          // is the same coin flip, and the caller has a correct fallback.
          return { ok: false, reason: "BAD_OUTPUT", detail: out.stdout.slice(0, 250), attempts, ms: Date.now() - started, ...used };
        }
        last = { reason: out.reason, detail: out.detail };
        if (!worthRetrying(out.reason)) break;
      }
      return { ok: false, reason: last.reason, detail: last.detail, attempts, ms: Date.now() - started };
    },
  };
}

/**
 * Routes each task to whichever runner was configured for it, so `interpret`
 * can sit on a CLI and `extract` on OpenRouter without either caller knowing.
 * A task nobody claimed is NOT_CONFIGURED, which every caller already handles.
 */
export function composeRunners(byTask: Record<string, StructuredModelRunner>): StructuredModelRunner {
  return {
    describe(task) {
      const runner = byTask[task];
      return runner?.describe ? runner.describe(task) : null;
    },
    describeFallback(task) {
      const runner = byTask[task];
      return runner?.describeFallback ? runner.describeFallback(task) : null;
    },
    async run<T>(req: StructuredModelRequest<T>): Promise<RunnerResult<T>> {
      const runner = byTask[req.task];
      if (!runner) return { ok: false, reason: "NOT_CONFIGURED", attempts: 0, ms: 0 };
      return runner.run(req);
    },
  };
}

/**
 * The tasks decision 48 (docs/sprint6-tracks.md #48) may escalate on a quota
 * limit: reading a document, on either of its two passes ("what does this
 * document answer" and "what happens on each day"). `plan_review` keeps the
 * no-fallback rule absolutely, and `read_image` is untouched by this decision
 * — it is a photo/scan attachment task, not what #48 measured. (`interpret`,
 * the interview's reader, has its own branch and its own variables since
 * 2026-12-19: `interpretFallbackBinding`.)
 *
 * This is a fixed module-level set, not read from the environment — see
 * `quotaFallbackRunner` and `modelRunnerFromEnv`. A `<PREFIX>_FALLBACK_*`
 * variable named for any task outside it and outside `interpret` and
 * `group_judge` is never read at all, so misconfiguring one is structurally
 * inert, not merely unused by convention.
 *
 * `group_judge` is deliberately NOT a member (the owner extended the fallback to
 * it on 2026-11-27, with its own variables and branch; see `judgeFallbackBinding`):
 * this set is "the document-reading tasks" and stays true to that name.
 */
export const DOCUMENT_READ_TASKS: ReadonlySet<string> = new Set(["extract", "extract_intake", "extract_itinerary"]);

/**
 * Decision 48 (docs/sprint6-tracks.md #48): production document reading may
 * escalate to a SECOND, DIFFERENT, EXPLICITLY CONFIGURED runner — but only
 * when the primary's own same-model retry (`worthRetrying`, inside its own
 * `run`) has already ended in RATE_LIMITED. This is deliberately not the
 * 2026-09-07 failure this module's header warns about: that was an
 * unannounced swap to a different model MID-CALL, under the same identity,
 * that finished an interview in the wrong language. This is a visible,
 * logged, single hop — after the primary has fully given up — to a runner an
 * operator named on purpose, in configuration, ahead of time. In the owner's
 * own words on the scope of the fallback: "fallback only due to quota limit,
 * not on failure."
 *
 * Every other `RunnerFailure` — `TIMED_OUT`, `FAILED`, `UPSTREAM_ERROR`,
 * `BAD_OUTPUT`, `UNAUTHORIZED`, `NOT_CONFIGURED` — surfaces from the primary
 * exactly as it would with no fallback wired at all. A broken primary must
 * never be able to hide behind a working fallback.
 *
 * `describe` reports the PRIMARY's pin, unconditionally — it answers "what is
 * this task configured to run on", a configuration-level question, never a
 * per-call outcome (see `StructuredModelRunner.describe`'s own doc comment:
 * "for RECORDING, never for deciding"). A caller that wants to know whether a
 * PARTICULAR answer came from the fallback reads `RunnerResult.usedFallback`.
 *
 * Exactly one hop: the fallback's own result, success or failure, is what the
 * caller gets. Its own RATE_LIMITED is never retried onto a third runner —
 * chaining fallbacks is the same failure shape one level further out, and
 * decision 48 asks for one escalation, not a chain.
 *
 * Never used generically. `modelRunnerFromEnv` is the only caller, and only
 * for tasks in `DOCUMENT_READ_TASKS` and, since 2026-11-27, for `group_judge`
 * (below) — `composeRunners`'s own contract is untouched, so nothing outside
 * that one call site can wrap a runner this way.
 *
 * **The group judge (owner, 2026-11-27: "we need a fallback to Claude Haiku if
 * credits are over on OpenRouter").** Same rule, same single hop, one difference
 * that matters: the judge stamps every request with the PRIMARY's timeout (an
 * HTTP call's 3 s), and a CLI fallback that is handed that 3 s can never answer
 * (a claude start plus login measures 5-7 s). So the judge's wiring passes
 * `fallbackTimeoutMs`: the fallback leg then gets its own, and each leg is
 * bounded by its own budget — a primary that hangs is cut at its own timeout
 * and is NOT a quota limit, so it never hops. Without the option (the document
 * tasks) the request goes to the fallback exactly as it came.
 */
export function quotaFallbackRunner(
  primary: StructuredModelRunner,
  fallback: StructuredModelRunner,
  task: string,
  options: { fallbackTimeoutMs?: number } = {},
): StructuredModelRunner {
  const ownTimeout = options.fallbackTimeoutMs;
  // One leg's wall: its own timeout plus a short grace, past which a runner that
  // never answers is a TIMED_OUT, not a wait. Only imposed when the caller asked
  // for per-leg budgets (the judge); the document tasks keep their runners' own clocks.
  const bounded = async <T>(leg: StructuredModelRunner, req: StructuredModelRequest<T>): Promise<RunnerResult<T>> => {
    if (ownTimeout === undefined || req.timeoutMs === undefined) return leg.run(req);
    const budget = req.timeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const wall = new Promise<RunnerResult<T>>((resolve) => {
      timer = setTimeout(
        () => resolve({ ok: false, reason: "TIMED_OUT", detail: `no answer within ${budget} ms`, attempts: 1, ms: budget }),
        budget + 50,
      );
      timer.unref?.();
    });
    try {
      return await Promise.race([leg.run(req), wall]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
  return {
    describe(t) {
      return primary.describe ? primary.describe(t) : null;
    },
    describeFallback(t) {
      if (t !== task) return null;
      const pin = fallback.describe ? fallback.describe(t) : null;
      return pin ? { ...pin, ...(ownTimeout !== undefined ? { timeoutMs: ownTimeout } : {}) } : null;
    },
    async run<T>(req: StructuredModelRequest<T>): Promise<RunnerResult<T>> {
      const primaryResult = await bounded(primary, req);
      if (primaryResult.ok || primaryResult.reason !== "RATE_LIMITED") return primaryResult;
      // Task and reason only — never content, never the prompt, never the
      // answer. The fallback's own provider/model is configuration, not
      // content, and is what makes "a primary that is always out of quota"
      // visible in logs rather than silently invisible.
      const fallbackPin = fallback.describe ? fallback.describe(task) : null;
      console.warn(structuredLog("warn", "model_runner.quota_fallback", {
        task,
        reason: primaryResult.reason,
        fallbackProvider: fallbackPin?.provider,
        fallbackModel: fallbackPin?.model,
      }));
      const fallbackReq = ownTimeout !== undefined ? { ...req, timeoutMs: ownTimeout } : req;
      const fallbackResult = await bounded(fallback, fallbackReq);
      return { ...fallbackResult, usedFallback: true };
    },
  };
}

/**
 * An owner-defined chain (docs/specs/sprint-10/x-owner-model-settings.md, AC-7): `quotaFallbackRunner`'s rule, kept whole,
 * over more than one hop. The first entry answers. The next is asked ONLY when the entry before it ended RATE_LIMITED after
 * its own retry; every other failure of an entry is returned as it is, so a broken or misconfigured entry still cannot hide
 * behind a working one. When the last entry is quota-limited too, that is the result.
 *
 * What differs from decision 48's "exactly one hop" is who decided: there the environment names one escalation, here the
 * owner wrote the list, in order, on a page that shows it. Each hop is logged (task, position, provider and model; never
 * content), and a result that did not come from the first entry carries `usedFallback` and `servedBy`, because with three
 * fallbacks `describeFallback` (which names one) can no longer say which of them answered.
 *
 * A leg with `timeoutMs` is called with it and walled at it, as the judge's fallback is: a CLI entry behind an HTTP one needs
 * its own clock, and one entry's budget is never the whole chain's. A leg without one gets the request as it came.
 */
export function quotaChainRunner(
  legs: readonly { runner: StructuredModelRunner; timeoutMs?: number }[],
  task: string,
): StructuredModelRunner {
  if (legs.length === 0) throw new Error("a chain needs at least one entry");
  const first = legs[0]!;
  const pinOf = (leg: { runner: StructuredModelRunner }) => (leg.runner.describe ? leg.runner.describe(task) : null);
  const walled = async <T>(leg: { runner: StructuredModelRunner; timeoutMs?: number }, req: StructuredModelRequest<T>): Promise<RunnerResult<T>> => {
    if (leg.timeoutMs === undefined) return leg.runner.run(req);
    const budget = leg.timeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const wall = new Promise<RunnerResult<T>>((resolve) => {
      timer = setTimeout(() => resolve({ ok: false, reason: "TIMED_OUT", detail: `no answer within ${budget} ms`, attempts: 1, ms: budget }), budget + 50);
      timer.unref?.();
    });
    try {
      return await Promise.race([leg.runner.run({ ...req, timeoutMs: budget }), wall]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
  return {
    describe(t) {
      return first.runner.describe ? first.runner.describe(t) : null;
    },
    describeFallback(t) {
      const next = legs[1];
      if (t !== task || !next) return null;
      const pin = pinOf(next);
      return pin ? { ...pin, ...(next.timeoutMs !== undefined ? { timeoutMs: next.timeoutMs } : {}) } : null;
    },
    async run<T>(req: StructuredModelRequest<T>): Promise<RunnerResult<T>> {
      let result = await walled(first, req);
      for (let i = 1; i < legs.length; i += 1) {
        if (result.ok || result.reason !== "RATE_LIMITED") break;
        const leg = legs[i]!;
        const pin = pinOf(leg);
        console.warn(structuredLog("warn", "model_runner.quota_fallback", {
          task, reason: result.reason, position: i + 1, of: legs.length, fallbackProvider: pin?.provider, fallbackModel: pin?.model,
        }));
        const next = await walled(leg, req);
        result = { ...next, usedFallback: true, ...(pin ? { servedBy: pin } : {}) };
      }
      return result;
    },
  };
}

/**
 * The OpenRouter key: `OPENROUTER_API_KEY`, or a file holding it.
 *
 * The file may hold the bare key, or be an env file with an
 * `OPENROUTER_API_KEY=` line — which is where the key already lives: Hermes
 * keeps one in `~/.hermes/.env`, and a deployment that mounts a credentials
 * env file for its agents has one there too. Pointing `OPENROUTER_API_KEY_FILE`
 * at whichever it is uses the one credential that exists instead of a second
 * copy of it; WHICH file that is, is the deployment's to say and lives in
 * `kinerary-deploy` (hard rule 6). Only that line is read; the rest of the
 * file — other providers' keys, bot tokens — is never returned.
 */
export function openRouterKey(env: NodeJS.ProcessEnv = process.env): string {
  const direct = (env.OPENROUTER_API_KEY || "").trim();
  if (direct) return direct;
  const file = (env.OPENROUTER_API_KEY_FILE || "").trim();
  if (!file) return "";
  try {
    return openRouterKeyFromFile(readFileSync(file, "utf8"));
  } catch {
    return "";
  }
}

/** The key out of a key file's contents: an `OPENROUTER_API_KEY=` line, or a file that is only the key. */
export function openRouterKeyFromFile(content: string): string {
  const lines = content.split(/\r?\n/).map((line) => line.trim());
  const assignment = lines.find((line) => /^(export\s+)?OPENROUTER_API_KEY\s*=/.test(line));
  if (assignment) {
    let value = assignment.replace(/^(export\s+)?OPENROUTER_API_KEY\s*=\s*/, "");
    const quoted = /^(["'])(.*)\1$/.exec(value);
    value = quoted ? quoted[2]! : value.replace(/\s+#.*$/, "");
    return value.trim();
  }
  const meaningful = lines.filter((line) => line && !line.startsWith("#"));
  // A bare key file. An env file without the line holds some other secret,
  // and must never be mistaken for this one.
  return meaningful.length === 1 && !meaningful[0]!.includes("=") ? meaningful[0]! : "";
}

/**
 * The extraction model: MiniMax M3 on OpenRouter.
 *
 * Verified against OpenRouter's live model list on 2026-09-08 — 1,048,576-token
 * context, $0.30/M in and $1.20/M out, and it declares both `response_format`
 * and `structured_outputs`. A million tokens of context is the property that
 * matters here: extraction is the one task where a long window earns its cost.
 *
 * NOTE, and it is worth acting on separately: the `kinerary-extract` Hermes
 * profile names `minimax/minimax-m3:free`, and **there is no such model id**.
 * OpenRouter publishes 16 `:free` variants and no MiniMax is among them. So
 * that profile's primary has been failing and falling through to its own
 * seven-deep fallback chain — which is exactly how a fallback chain hides a
 * broken primary, and exactly why this path does not have one.
 *
 * Here a limit is a limit: retried on the same model, then surfaced.
 */
export const DEFAULT_EXTRACT_MODEL = "minimax/minimax-m3";

/**
 * The interpret model. MiniMax M3 as well — a starting point for §8's
 * benchmark, not a settled choice.
 *
 * Cost is not the reason and barely matters here: an interpret prompt is the
 * outstanding questions plus one message, and its answer is a short JSON
 * object. Latency is the open question, and the only thing that answers it is
 * the measurement. If p95 disappoints, a smaller model is the obvious next
 * thing to try — which is a one-line config change precisely because the task
 * is pinned separately from `extract`.
 */
export const DEFAULT_INTERPRET_MODEL = "minimax/minimax-m3";

/**
 * Codex Luna — the model the first real run uses, and the one to fall back to
 * when a candidate is not good enough.
 *
 * Reached through the Codex CLI rather than OpenRouter, which is why it works
 * with no credential of ours: `codex` authenticates through CODEX_HOME. It is
 * also the only candidate here that can be given an enforced output schema.
 *
 * Falling back to it is a DEPLOYMENT decision — change the config and restart —
 * not something the runner does mid-call. That distinction is the whole of §7:
 * choosing a different model between runs is judgement, swapping one in during
 * a run is the 2026-09-07 failure.
 */
export const CODEX_LUNA_MODEL = "gpt-5.6-luna";

/**
 * The plan-review model. MiniMax M3 for the same reason `extract` uses it:
 * the prompt is a whole leg of an itinerary plus the source document, so
 * context length is what the task is bounded by, not cleverness.
 *
 * Pinned separately from `extract` even though the default is the same value.
 * They move independently — a review that reasons about whether a day is too
 * full is a different job from reading a PDF — and sharing an id is not the
 * same as sharing a decision.
 */
export const DEFAULT_PLAN_REVIEW_MODEL = "minimax/minimax-m3";

/**
 * Never route through `openrouter/auto`. It picks a model per request, which
 * is the fallback problem wearing a different hat: two runs of the same
 * interview could be served by two different models with no signal that
 * anything varied. Named here so the reason survives someone noticing that
 * `auto` exists and looks convenient.
 */
export const FORBIDDEN_MODELS: ReadonlySet<string> = new Set(["openrouter/auto", "openrouter/auto-beta"]);

/** The judge's default hard timeout. The turn waits on it, so it is short on purpose. */
export const GROUP_JUDGE_TIMEOUT_MS = 3_000;

/**
 * Every task a model can be pinned to, and how the environment names it.
 *
 * The two document tasks are separate jobs — "what does this document answer"
 * and "what happens on each day" — and can be pinned to different models. Until
 * they are, each inherits `EXTRACT_*` whole: runner, model and timeout together.
 * `extract` stays a task name so anything still asking for it by that name is
 * served exactly as before.
 */
export const MODEL_TASKS: readonly {
  task: string;
  prefix: string;
  inherits?: string;
  timeoutMs: number;
  /** OpenRouter's default model for the task, where one has been chosen. */
  openRouterModel?: string;
}[] = [
  { task: "interpret", prefix: "INTERPRET", timeoutMs: DEFAULT_TIMEOUT_MS, openRouterModel: DEFAULT_INTERPRET_MODEL },
  { task: "extract", prefix: "EXTRACT", timeoutMs: 90_000, openRouterModel: DEFAULT_EXTRACT_MODEL },
  { task: "plan_review", prefix: "PLAN_REVIEW", timeoutMs: 90_000, openRouterModel: DEFAULT_PLAN_REVIEW_MODEL },
  { task: "extract_intake", prefix: "EXTRACT_INTAKE", inherits: "EXTRACT", timeoutMs: 90_000, openRouterModel: DEFAULT_EXTRACT_MODEL },
  { task: "extract_itinerary", prefix: "EXTRACT_ITINERARY", inherits: "EXTRACT", timeoutMs: 90_000, openRouterModel: DEFAULT_EXTRACT_MODEL },
  // Reading a photo or a scan. Inherits nothing: the deployed EXTRACT_* binding
  // is codex on most stacks, and codex cannot take the file (ATTACHMENT_RUNNERS).
  // No OpenRouter default either — no vision model has been measured yet.
  { task: "read_image", prefix: "VISION", timeoutMs: 90_000 },
  // The group judge (relay/group-judge.ts): "is this unaddressed group message
  // for the trip assistant?" Inherits nothing - it must never ride on INTERPRET_*
  // or EXTRACT_* (a metered, slow model on every line of family chatter) - and has
  // NO default model: which free model is good enough is a measurement
  // (tools/judge-benchmark.ts), so JUDGE_MODEL is configuration or the judge is off.
  // 3s is a hard ceiling; the target is p95 under 1.5s.
  { task: "group_judge", prefix: "JUDGE", timeoutMs: GROUP_JUDGE_TIMEOUT_MS },
];

/**
 * Per-task OpenRouter options, applied by `runnerForBinding` to OpenRouter
 * bindings only (the other runners have no equivalent). Absent task = the
 * defaults every task has always had.
 *
 * `group_judge`: one attempt (a retry doubles a latency the turn is waiting on,
 * and a failed judge fails closed anyway), a small answer, and the provider
 * routed with data collection DENIED - the judge reads what a family wrote to
 * each other, so a provider that may log or train on prompts is not eligible.
 * The cost of that: OpenRouter then serves the model only from endpoints that
 * do not collect, and answers 404 when there are none; many `:free` models have
 * only collecting endpoints. That is an error, which the judge turns into
 * "not addressed" - the safe direction - but it means a free model has to be
 * chosen against this constraint (tools/judge-benchmark.ts shows the error count).
 */
export const OPENROUTER_TASK_OPTIONS: Readonly<Record<string, Partial<HttpSpec>>> = {
  group_judge: {
    maxAttempts: 1,
    // The verdict is ~20 tokens, but a REASONING model spends its reasoning
    // against this same budget before it writes `content`, and a budget gone
    // before the answer is an empty completion (a fallback). 512 leaves room for
    // a short reasoning pass; a longer one is an error the benchmark will show.
    maxOutputTokens: 512,
    provider: { data_collection: "deny" },
  },
};

/**
 * `JUDGE_DATA_COLLECTION`: `deny` (the default) asks OpenRouter to route the
 * judge only to providers that do not collect prompts; `allow` omits the field.
 * Any other value reads as `deny` (the stricter reading) and says so in
 * `invalid`, so a typo is not silently the permissive one. Judge only.
 *
 * Why it can be `allow`: with deny, a measured 2026-10-17 benchmark found no
 * usable free model (the free endpoints are the collecting ones). Whether that
 * trade is acceptable is the owner's call, made per deployment in this variable.
 */
export function judgeDataCollection(env: NodeJS.ProcessEnv = process.env): { policy: "deny" | "allow"; invalid: boolean } {
  const raw = (env.JUDGE_DATA_COLLECTION ?? "").trim().toLowerCase();
  if (raw === "allow") return { policy: "allow", invalid: false };
  return { policy: "deny", invalid: raw !== "" && raw !== "deny" };
}

/** What may serve the judge. Hermes is refused: an agent runtime is neither fast nor a plain completion. */
export const JUDGE_RUNNERS = ["openrouter", "claude", "codex"] as const;
export type JudgeRunnerKind = (typeof JUDGE_RUNNERS)[number];
export function isJudgeRunner(kind: string): kind is JudgeRunnerKind {
  return (JUDGE_RUNNERS as readonly string[]).includes(kind);
}

/** A CLI runner starts a process and logs in: its judge budget is longer than an HTTP call's. */
export const JUDGE_CLI_DEFAULT_TIMEOUT_MS = 8_000;
export const JUDGE_CLI_MAX_TIMEOUT_MS = 10_000;

/**
 * The judge's timeout, per runner kind: `JUDGE_TIMEOUT_MS` clamped to (0, ceiling].
 *
 * - openrouter (and any kind this does not know): default and ceiling 3000 ms.
 *   An HTTP call to a small model has no excuse for more, and the turn waits.
 * - claude / codex: default 8000, ceiling 10000. A CLI start plus login measured
 *   5.1-7.4 s on 2026-10-17; the owner accepted missing the 1.5 s target on this
 *   path. The turn does NOT wait on it any more (the poller runs the judge off its
 *   loop, per chat), so the ceiling bounds how long ONE chat's follow-ups queue.
 *   With a quota fallback wired (JUDGE_FALLBACK_*) that bound is one call's two
 *   legs, up to 3 s + 8 s for an openrouter primary and a claude fallback, and a
 *   call waiting for a slot may wait as long (the slot wait covers both legs);
 *   in practice only while the primary is out of credits, since a healthy
 *   primary answers in about a second.
 *
 * A missing, zero, negative or non-numeric value is the default; `clamped` says
 * which, for one start-up warning.
 */
export function judgeTimeoutMs(
  env: NodeJS.ProcessEnv = process.env,
  kind?: string,
): { ms: number; clamped: "above" | "invalid" | null; ceiling: number } {
  const cli = kind === "claude" || kind === "codex";
  const ceiling = cli ? JUDGE_CLI_MAX_TIMEOUT_MS : GROUP_JUDGE_TIMEOUT_MS;
  const fallback = cli ? JUDGE_CLI_DEFAULT_TIMEOUT_MS : GROUP_JUDGE_TIMEOUT_MS;
  const raw = (env.JUDGE_TIMEOUT_MS ?? "").trim();
  if (raw === "") return { ms: fallback, clamped: null, ceiling };
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return { ms: fallback, clamped: "invalid", ceiling };
  if (value > ceiling) return { ms: ceiling, clamped: "above", ceiling };
  return { ms: value, clamped: null, ceiling };
}

/**
 * The judge's effort, for the CLI runners: `JUDGE_EFFORT`, default `low` (the owner's
 * "fast"). Claude's levels are `low|medium|high|xhigh|max`; codex's catalog starts
 * at `low` too, so one default serves both. A value that is not a level THROWS, as
 * `claudeEffort` does for every task: a typo must not silently become the personal
 * settings' effort.
 */
export function judgeEffort(env: NodeJS.ProcessEnv = process.env): ClaudeEffort {
  return claudeEffort("JUDGE_EFFORT", env) ?? "low";
}

/**
 * The judge's quota fallback as the environment names it, or null when
 * `JUDGE_FALLBACK_RUNNER` / `JUDGE_FALLBACK_MODEL` name nothing (unset is no
 * fallback at all, not a default one).
 *
 *   JUDGE_FALLBACK_RUNNER=openrouter|claude|codex    JUDGE_FALLBACK_MODEL=<id>
 *   JUDGE_FALLBACK_EFFORT=low|...                    (claude and codex)
 *   JUDGE_FALLBACK_TIMEOUT_MS                        (clamped per runner, as JUDGE_TIMEOUT_MS is)
 *
 * `env` is the environment the fallback binding is BUILT under: the same one,
 * with the judge's own timeout and effort replaced by the fallback's. The judge's
 * binding reads those two by name (`runnerForBinding`), so this is how a fallback
 * gets a CLI's 8 s while the primary is held to an HTTP call's 3 s, and the
 * effort it was configured with instead of the primary's. Unset they are the
 * fallback runner's defaults, never the primary's values.
 *
 * `model` is empty when none is usable: no `JUDGE_FALLBACK_MODEL` (only codex
 * has a default), so the caller leaves the task unwrapped and the start-up line says why.
 */
export function judgeFallbackBinding(
  env: NodeJS.ProcessEnv = process.env,
): { kind: string; model: string; timeoutMs: number; env: NodeJS.ProcessEnv } | null {
  const kind = (env.JUDGE_FALLBACK_RUNNER ?? "").trim().toLowerCase();
  if (!kind) return null;
  // A typo throws here, naming the variable it is in, as JUDGE_EFFORT's does.
  if (kind === "claude" || kind === "codex") claudeEffort("JUDGE_FALLBACK_EFFORT", env);
  const fbEnv: NodeJS.ProcessEnv = { ...env, JUDGE_TIMEOUT_MS: env.JUDGE_FALLBACK_TIMEOUT_MS, JUDGE_EFFORT: env.JUDGE_FALLBACK_EFFORT };
  const model = (env.JUDGE_FALLBACK_MODEL ?? "").trim() || (kind === "codex" ? CODEX_LUNA_MODEL : "");
  return { kind, model, timeoutMs: judgeTimeoutMs(fbEnv, kind).ms, env: fbEnv };
}

/**
 * The interview reader's quota-only fallback as the environment names it, or null when `INTERPRET_FALLBACK_RUNNER`
 * names nothing (unset is no fallback at all, not a default one).
 *
 *   INTERPRET_FALLBACK_RUNNER=openrouter|claude|codex|hermes    INTERPRET_FALLBACK_MODEL=<id>
 *   INTERPRET_FALLBACK_TIMEOUT_MS                               (else the primary's)
 *
 * `model` is empty when none is named, and the caller then wires nothing: unlike the document tasks, no model is
 * ever chosen for the operator here (an alternative reader that nobody picked is the 2026-09-07 failure again).
 */
export function interpretFallbackBinding(
  env: NodeJS.ProcessEnv,
  primaryTimeoutMs: number,
): { kind: string; model: string; timeoutMs: number } | null {
  const kind = (env.INTERPRET_FALLBACK_RUNNER ?? "").trim().toLowerCase();
  if (!kind) return null;
  const own = Number(env.INTERPRET_FALLBACK_TIMEOUT_MS);
  return {
    kind,
    model: (env.INTERPRET_FALLBACK_MODEL ?? "").trim(),
    timeoutMs: Number.isFinite(own) && own > 0 ? own : primaryTimeoutMs,
  };
}

/** A task's timeout: its own `<PREFIX>_TIMEOUT_MS`, else what it inherits, else its default. */
export function taskTimeoutMs(task: string, env: NodeJS.ProcessEnv = process.env): number {
  const spec = MODEL_TASKS.find((t) => t.task === task);
  if (!spec) return DEFAULT_TIMEOUT_MS;
  if (task === "group_judge") return judgeTimeoutMs(env, (env.JUDGE_RUNNER ?? "").trim().toLowerCase()).ms;
  const own = Number(env[`${spec.prefix}_TIMEOUT_MS`]);
  if (own > 0) return own;
  const inherited = spec.inherits ? Number(env[`${spec.inherits}_TIMEOUT_MS`]) : 0;
  return inherited > 0 ? inherited : spec.timeoutMs;
}

/**
 * The runner for one pinned binding of one task, or undefined when that binding
 * cannot serve a call — an OpenRouter binding with no key, an unknown runner, or
 * a model that picks models. The one place a binding becomes a runner, whether
 * it came from the environment or from a super admin's override, so the two can
 * never disagree about what a binding means.
 */
export function runnerForBinding(
  kind: string,
  model: string,
  timeoutMs: number,
  task: string,
  env: NodeJS.ProcessEnv = process.env,
): StructuredModelRunner | undefined {
  // A model that picks a model is the fallback problem again. Refused here
  // rather than trusted to configuration, because the failure it produces is
  // silent — see FORBIDDEN_MODELS.
  if (FORBIDDEN_MODELS.has(model)) return undefined;
  // A task that always sends files, on a runner that cannot send them, would
  // fail every call — so it is not a binding at all.
  if (ATTACHMENT_TASKS.has(task) && !ATTACHMENT_RUNNERS.has(kind)) return undefined;
  // Set by the relay when codex could not confirm it knows every isolation
  // feature (codexIsolationProblem): codex is then no binding at all, rather
  // than one that fails every call or runs with tools switched on.
  if (kind === "codex" && env.KINERARY_CODEX_ISOLATION_UNVERIFIED === "1") return undefined;
  // The judge takes openrouter, claude or codex; hermes is no binding for it, by env
  // or by `/model`. Its timeout is the per-runner clamp, whatever the caller passed.
  const judge = task === "group_judge";
  if (judge && !isJudgeRunner(kind)) return undefined;
  if (judge) timeoutMs = judgeTimeoutMs(env, kind).ms;
  if (kind === "openrouter") {
    const key = openRouterKey(env);
    if (!key) return undefined;
    const extra: Partial<HttpSpec> = { ...(OPENROUTER_TASK_OPTIONS[task] ?? {}) };
    if (judge && judgeDataCollection(env).policy === "allow") delete extra.provider;
    return openRouterRunner({ [task]: openRouterSpec(model, key, timeoutMs, extra) });
  }
  if (kind === "codex") {
    // Same gate and same isolation as every other codex task (the unverified flag
    // above, CODEX_ISOLATION_ARGS in the call). The judge adds the lowest reasoning
    // effort and a single attempt: a retry doubles a wait the chat is queued behind.
    return codexRunner({
      [task]: codexSpec(model, timeoutMs, {
        bin: env.CODEX_BIN || "codex",
        ...(judge ? { maxAttempts: 1, effort: judgeEffort(env) } : {}),
      }),
    });
  }
  // `<TASK>_EFFORT`, read here because this is now the ONE place a claude
  // binding is built. It used to be read where modelRunnerFromEnv built its own
  // runners; moving the construction without moving this would leave every call
  // taking its effort from whatever settings the process's HOME holds — which
  // is not an error, just a slower and differently-behaved model (see
  // claudeSpec, and the 143s-against-a-60s-limit run of 2026-09-16).
  if (kind === "claude") {
    // The judge defaults to `low`: fast, and with an effort set the call also ignores
    // personal settings, hooks and connectors (see claudeSpec). No tools, no MCP.
    const effort = judge ? judgeEffort(env) : claudeEffortForTask(task, env);
    // Unset is not an error, it is a downgrade: the call then runs on the
    // process's personal settings.json, hooks and MCP connectors. Said once
    // per task per process, because this is rebuilt often.
    if (!effort && !warnedEffortUnset.has(task)) {
      warnedEffortUnset.add(task);
      console.warn(structuredLog("warn", "model_runner.claude_effort_unset", {
        task,
        variable: claudeEffortNames(task).join(" or "),
        consequence: "claude -p runs on this process's personal settings, hooks and MCP connectors",
      }));
    }
    // The child's environment is the process's own, through the allow-list, exactly as `claudeSpec` builds it; on top, the
    // CLI's two credentials as the environment this binding was BUILT under holds them. That is how a key the owner saved in
    // the dashboard (the relay's credential overlay, model-credentials.ts) reaches the child: as an environment variable of
    // that one child, never on a command line. Nothing else is taken from `env`: a caller's partial environment must not
    // cost the child its PATH.
    const spec: CliSpec = { ...claudeSpec(model, timeoutMs, env.CLAUDE_BIN || "claude", effort), env: () => claudeChildEnvWith(env) };
    return cliRunner({ [task]: judge ? { ...spec, maxAttempts: 1 } : spec });
  }
  if (kind === "hermes") return cliRunner({ [task]: hermesSpec(model, timeoutMs, env.HERMES_BIN || "hermes") });
  return undefined;
}

/**
 * Both task runners, from the environment. Undefined when nothing is
 * configured — the interpret path then falls back to the router's own
 * questions and extraction to its Hermes profile, which are working behaviours
 * rather than broken ones, and are the right default while §8's benchmark has
 * not been run.
 *
 * Env rather than the architecture profile on purpose: this is an experiment
 * behind a per-session flag, and putting it in the profile schema would imply
 * a settled deployment story it has not earned yet.
 *
 *   OPENROUTER_API_KEY / OPENROUTER_API_KEY_FILE
 *   INTERPRET_RUNNER=openrouter|codex|claude|hermes    INTERPRET_MODEL=<id|profile>
 *   EXTRACT_RUNNER=openrouter|codex|claude|hermes      EXTRACT_MODEL=<id|profile>
 *   PLAN_REVIEW_RUNNER=…                               PLAN_REVIEW_MODEL=<id|profile>
 *   EXTRACT_INTAKE_RUNNER / EXTRACT_INTAKE_MODEL       (optional; else EXTRACT_*)
 *   EXTRACT_ITINERARY_RUNNER / EXTRACT_ITINERARY_MODEL (optional; else EXTRACT_*)
 *   VISION_RUNNER=claude|openrouter  VISION_MODEL=<id> (photos and scans; unset = not read)
 *   <PREFIX>_TIMEOUT_MS
 *   <PREFIX>_EFFORT=low|medium|high|xhigh|max          (claude only — see claudeSpec)
 *
 * The two document tasks are separate jobs — "what does this document answer"
 * and "what happens on each day" — and can be pinned to different models. Until
 * they are, each inherits `EXTRACT_*` whole: runner, model and timeout together.
 * A task given its own runner never borrows another runner's model, because a
 * model id is only meaningful to the runner it was written for.
 *
 * `plan_review` unset is a visible downgrade: the post-deploy review still
 * runs its deterministic half and records why the model did not contribute.
 *
 * **The quota-only fallback (decision 48, docs/sprint6-tracks.md #48).**
 * `extract`, `extract_intake` and `extract_itinerary` — `DOCUMENT_READ_TASKS`,
 * the reading-a-document tasks — may additionally be given a SECOND,
 * explicitly configured binding that `quotaFallbackRunner` calls only when
 * the primary's own RATE_LIMITED survives its own retries. Unset means no
 * fallback at all — today's behaviour, byte for byte:
 *
 *   EXTRACT_FALLBACK_RUNNER=openrouter|codex|claude|hermes  EXTRACT_FALLBACK_MODEL=<id|profile>
 *   EXTRACT_FALLBACK_TIMEOUT_MS
 *   EXTRACT_INTAKE_FALLBACK_RUNNER / _MODEL / _TIMEOUT_MS       (optional; else EXTRACT_FALLBACK_*)
 *   EXTRACT_ITINERARY_FALLBACK_RUNNER / _MODEL / _TIMEOUT_MS    (optional; else EXTRACT_FALLBACK_*)
 *
 * This is the SAME inheritance shape as the primary axis above (own wins,
 * else inherit the named prefix's whole binding, else none) but resolved
 * SEPARATELY from it: `EXTRACT_INTAKE_RUNNER=codex` (a primary detached from
 * `EXTRACT_*`) still inherits `EXTRACT_FALLBACK_*` unless it also sets its own
 * `EXTRACT_INTAKE_FALLBACK_*`. `plan_review` and `read_image`
 * have no `_FALLBACK_*` branch at all — not merely unset by convention, but
 * never read, so misconfiguring one of those names is inert. (`interpret` has
 * its own, since 2026-12-19: `INTERPRET_FALLBACK_*`, below.) The fallback
 * binding is built through the identical `runnerForBinding` the primary uses,
 * so `FORBIDDEN_MODELS` and the attachment-runner guard apply to it exactly
 * as they do to any binding, and a fallback that resolves to no runner (a
 * forbidden model, an unresolvable binding) simply leaves the task unwrapped
 * — the primary's own result surfaces, same as if no fallback were named.
 *
 * **The group judge's quota fallback (the owner extended decision 48 to
 * `group_judge` on 2026-11-27).** `group_judge` is NOT in `DOCUMENT_READ_TASKS`;
 * it has its own explicit branch and its own variables, read for no other task:
 *
 *   JUDGE_FALLBACK_RUNNER=openrouter|claude|codex   JUDGE_FALLBACK_MODEL=<id>
 *   JUDGE_FALLBACK_EFFORT                           JUDGE_FALLBACK_TIMEOUT_MS
 *
 * No inheritance: the fallback's effort and timeout are its own (see
 * `judgeFallbackBinding`), because the point of the fallback is a different
 * runner kind (a claude CLI behind an OpenRouter judge) with a different clock.
 * A `/model group_judge` override replaces the binding and so has no fallback.
 */
export function modelRunnerFromEnv(env: NodeJS.ProcessEnv = process.env): StructuredModelRunner | undefined {
  const byTask: Record<string, StructuredModelRunner> = {};
  const build = (kind: string, model: string, timeoutMs: number, task: string) =>
    runnerForBinding(kind, model, timeoutMs, task, env);

  // The task table is MODEL_TASKS, declared once at module scope: the per-task
  // settings surface reads the same list, and a table that existed twice is how
  // a task acquires a slightly different spelling in one of them.
  for (const { task, prefix, inherits, timeoutMs, openRouterModel } of MODEL_TASKS) {
    const own = (env[`${prefix}_RUNNER`] || "").trim().toLowerCase();
    // Inherit the whole binding or none of it — see the doc comment above.
    const source = own ? prefix : inherits && (env[`${inherits}_RUNNER`] || "").trim() ? inherits : null;
    if (!source) continue;
    const kind = (env[`${source}_RUNNER`] || "").trim().toLowerCase();
    const model =
      (env[`${source}_MODEL`] || "").trim() ||
      (kind === "openrouter" ? openRouterModel ?? "" : kind === "codex" ? CODEX_LUNA_MODEL : "");
    if (!model) continue;
    const runner = build(kind, model, task === "group_judge" ? judgeTimeoutMs(env, kind).ms : Number(env[`${source}_TIMEOUT_MS`] || timeoutMs), task);
    if (!runner) continue;

    // The quota-only fallback (decision 48). A separate axis from the primary
    // binding above, resolved the same way (own prefix wins, else inherit the
    // named prefix's whole binding, else none) — and read at all only for the
    // three document-reading tasks, so `plan_review` cannot be wired this way
    // by any spelling of the environment. `interpret` and `group_judge` have
    // their own branches below.
    let wired = runner;
    if (DOCUMENT_READ_TASKS.has(task)) {
      const fbOwn = (env[`${prefix}_FALLBACK_RUNNER`] || "").trim().toLowerCase();
      const fbSource = fbOwn ? prefix : inherits && (env[`${inherits}_FALLBACK_RUNNER`] || "").trim() ? inherits : null;
      if (fbSource) {
        const fbKind = (env[`${fbSource}_FALLBACK_RUNNER`] || "").trim().toLowerCase();
        const fbModel =
          (env[`${fbSource}_FALLBACK_MODEL`] || "").trim() ||
          (fbKind === "openrouter" ? openRouterModel ?? "" : fbKind === "codex" ? CODEX_LUNA_MODEL : "");
        if (fbModel) {
          const fbTimeoutMs = Number(env[`${fbSource}_FALLBACK_TIMEOUT_MS`] || timeoutMs);
          const fbRunner = build(fbKind, fbModel, fbTimeoutMs, task);
          if (fbRunner) wired = quotaFallbackRunner(runner, fbRunner, task);
        }
      }
    }
    // The interview reader's quota fallback (spec x-interview-reader-faults, AC-1). Its own variables, read for
    // `interpret` alone, and the one place a fallback is NEVER given a model by default: it is named in
    // configuration or it is not wired (and a runner named without a model says so at start, below).
    if (task === "interpret") {
      const fb = interpretFallbackBinding(env, Number(env[`${source}_TIMEOUT_MS`] || timeoutMs));
      if (fb && fb.model) {
        const fbRunner = build(fb.kind, fb.model, fb.timeoutMs, task);
        if (fbRunner) wired = quotaFallbackRunner(runner, fbRunner, task);
        else warnInterpretFallbackUnusable("the named runner cannot serve a call (a forbidden model, an unknown runner, or no key)");
      } else if (fb) {
        warnInterpretFallbackUnusable("INTERPRET_FALLBACK_RUNNER is set and INTERPRET_FALLBACK_MODEL is not");
      }
    }
    // The group judge's own quota fallback (owner, 2026-11-27) - not a member of
    // DOCUMENT_READ_TASKS, which says what it says. Its own axis: no inheritance,
    // and neither the primary's timeout nor its effort carries over.
    if (task === "group_judge") {
      const fb = judgeFallbackBinding(env);
      if (fb) {
        const fbRunner = fb.model ? runnerForBinding(fb.kind, fb.model, fb.timeoutMs, task, fb.env) : undefined;
        if (fbRunner) wired = quotaFallbackRunner(runner, fbRunner, task, { fallbackTimeoutMs: fb.timeoutMs });
        // else: left unwrapped, and groupJudgeFromEnv says so at start-up (it can
        // see the whole picture, including a primary that is itself unusable).
      }
    }
    byTask[task] = wired;
  }

  return Object.keys(byTask).length > 0 ? composeRunners(byTask) : undefined;
}

/** Test double. `replies` is consumed in order; exhausted means FAILED. */
export function fakeRunner(
  replies: readonly (string | Error)[],
): StructuredModelRunner & { calls: StructuredModelRequest<unknown>[] } {
  const calls: StructuredModelRequest<unknown>[] = [];
  let i = 0;
  return {
    calls,
    describe: () => ({ provider: "fake", model: "fake" }),
    async run<T>(req: StructuredModelRequest<T>): Promise<RunnerResult<T>> {
      calls.push(req as unknown as StructuredModelRequest<unknown>);
      const reply = replies[i++];
      if (reply === undefined) return { ok: false, reason: "FAILED", detail: "no reply queued", attempts: 1, ms: 0 };
      if (reply instanceof Error) {
        const reason: RunnerFailure = isRateLimitText(reply.message) ? "RATE_LIMITED" : "FAILED";
        return { ok: false, reason, detail: reply.message, attempts: 1, ms: 0 };
      }
      const parsed = req.parse(firstJsonObject(reply));
      if (parsed === null) return { ok: false, reason: "BAD_OUTPUT", detail: reply.slice(0, 250), attempts: 1, ms: 0 };
      return { ok: true, value: parsed, attempts: 1, ms: 0 };
    },
  };
}
