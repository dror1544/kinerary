/**
 * The interview's reading model can have ONE backup, used only when the primary
 * reports a quota or credit limit (docs/specs/sprint-10/x-interview-reader-faults.md,
 * AC-1 to AC-4).
 *
 * Every runner here is a fake: a function that is the fetch, or a script that is
 * the `claude`/`codex` binary. The GitHub runner has neither CLI, so a test that
 * needed the real one would pass on the Mac and fail in CI.
 */
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  claudeSpec,
  cliRunner,
  codexRunner,
  codexSpec,
  isOutOfCreditText,
  isRateLimitText,
  modelRunnerFromEnv,
  runnerForBinding,
} from "../src/model-runner.js";
import { switchableRunner } from "../src/model-task-settings.js";

const identity = (raw: unknown) => (raw && typeof raw === "object" ? raw : null);

/** A script standing in for a CLI: `body` is its JavaScript, and every call is counted in a file baked into it. */
async function fakeBin(name: string, body: string): Promise<{ bin: string; calls: () => Promise<number> }> {
  const dir = await mkdtemp(join(tmpdir(), `kinerary-fake-${name}-`));
  const bin = join(dir, name);
  const counter = join(dir, "calls");
  await writeFile(counter, "");
  await writeFile(bin, `#!/usr/bin/env node\nrequire("fs").appendFileSync(${JSON.stringify(counter)}, "x");\n${body}\n`);
  await chmod(bin, 0o755);
  return { bin, calls: async () => (await readFile(counter, "utf8")).length };
}

/** A `claude` that answers, saying which model it was asked to run as. */
const answeringClaude = () => fakeBin("claude", `
const args = process.argv.slice(2);
process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false,
  result: JSON.stringify({ model: args[args.indexOf("--model") + 1] }) }));`);

/** The primary's quota exhausted: a global fetch that answers 429 (openrouter has no injection point of its own). */
function fetchAnswering(status: number, body = "rate limited"): { calls: string[]; restore: () => void } {
  const real = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (url: string | URL) => {
    calls.push(String(url));
    return { ok: false, status, text: async () => body } as unknown as Response;
  }) as unknown as typeof fetch;
  return { calls, restore: () => { globalThis.fetch = real; } };
}

/** HTTP 200 whose completion is not JSON: the model answered and `parse` refused it. */
function fetchAnsweringGarbage(): { calls: string[]; restore: () => void } {
  const real = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (url: string | URL) => {
    calls.push(String(url));
    return {
      ok: true, status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { content: "no json here" } }] }),
    } as unknown as Response;
  }) as unknown as typeof fetch;
  return { calls, restore: () => { globalThis.fetch = real; } };
}

const PRIMARY = {
  OPENROUTER_API_KEY: "sk-test",
  INTERPRET_RUNNER: "openrouter",
  INTERPRET_MODEL: "vendor/primary-model",
};

describe("AC-1: the interpret task's quota-only backup", () => {
  test("a RATE_LIMITED primary is answered by the fallback, once, and the result says so", async () => {
    const primary = fetchAnswering(429);
    try {
      const fallback = await answeringClaude();
      const runner = modelRunnerFromEnv({
        ...PRIMARY,
        INTERPRET_FALLBACK_RUNNER: "claude",
        INTERPRET_FALLBACK_MODEL: "backup-model",
        CLAUDE_BIN: fallback.bin,
      });
      assert.ok(runner);
      const result = await runner.run({ task: "interpret", prompt: "p", parse: identity });
      assert.equal(result.ok, true, JSON.stringify(result));
      if (!result.ok) return;
      assert.equal((result.value as { model: string }).model, "backup-model");
      assert.equal(result.usedFallback, true);
      assert.equal(await fallback.calls(), 1, "the fallback ran exactly once");
      assert.ok(primary.calls.length >= 1, "and only after the primary was asked");
    } finally {
      primary.restore();
    }
  });

  test("an out-of-credit HTTP answer (402) is a quota limit too", async () => {
    const primary = fetchAnswering(402, "payment required");
    try {
      const fallback = await answeringClaude();
      const runner = modelRunnerFromEnv({
        ...PRIMARY, INTERPRET_FALLBACK_RUNNER: "claude", INTERPRET_FALLBACK_MODEL: "backup-model", CLAUDE_BIN: fallback.bin,
      });
      assert.ok(runner);
      const result = await runner.run({ task: "interpret", prompt: "p", parse: identity });
      assert.equal(result.ok && result.usedFallback, true);
      assert.equal(await fallback.calls(), 1);
    } finally {
      primary.restore();
    }
  });

  for (const [label, status, reason] of [
    ["credentials rejected", 401, "UNAUTHORIZED"],
    ["a plain failure", 400, "FAILED"],
  ] as const) {
    test(`${label} is returned unchanged and the fallback is not called`, async () => {
      const primary = fetchAnswering(status, "nope");
      try {
        const fallback = await answeringClaude();
        const runner = modelRunnerFromEnv({
          ...PRIMARY, INTERPRET_FALLBACK_RUNNER: "claude", INTERPRET_FALLBACK_MODEL: "backup-model", CLAUDE_BIN: fallback.bin,
        });
        assert.ok(runner);
        const result = await runner.run({ task: "interpret", prompt: "p", parse: identity });
        assert.equal(result.ok, false);
        assert.equal(result.ok === false && result.reason, reason);
        assert.equal((result as { usedFallback?: boolean }).usedFallback, undefined);
        assert.equal(await fallback.calls(), 0, "a broken primary never hides behind a working fallback");
      } finally {
        primary.restore();
      }
    });
  }

  test("a primary whose answer cannot be parsed (BAD_OUTPUT) does not hop either", async () => {
    const primary = fetchAnsweringGarbage();
    try {
      const fallback = await answeringClaude();
      const runner = modelRunnerFromEnv({
        ...PRIMARY, INTERPRET_FALLBACK_RUNNER: "claude", INTERPRET_FALLBACK_MODEL: "backup-model", CLAUDE_BIN: fallback.bin,
      });
      assert.ok(runner);
      const result = await runner.run({ task: "interpret", prompt: "p", parse: () => null });
      assert.equal(result.ok === false && result.reason, "BAD_OUTPUT");
      assert.equal(await fallback.calls(), 0);
    } finally {
      primary.restore();
    }
  });

  test("unset variables mean no fallback, exactly as before: the primary's limit surfaces", async () => {
    const primary = fetchAnswering(429);
    try {
      const fallback = await answeringClaude();
      const runner = modelRunnerFromEnv({ ...PRIMARY, CLAUDE_BIN: fallback.bin });
      assert.ok(runner);
      const result = await runner.run({ task: "interpret", prompt: "p", parse: identity });
      assert.equal(result.ok === false && result.reason, "RATE_LIMITED");
      assert.equal(runner.describeFallback?.("interpret") ?? null, null);
      assert.equal(await fallback.calls(), 0);
    } finally {
      primary.restore();
    }
  });

  test("a runner with no model named is NOT wired - no model is guessed - and the gap is said, not silent", async () => {
    const primary = fetchAnswering(429);
    const warnings: string[] = [];
    const realWarn = console.warn;
    console.warn = (line?: unknown) => { warnings.push(String(line)); };
    try {
      const fallback = await answeringClaude();
      const env = { ...PRIMARY, INTERPRET_FALLBACK_RUNNER: "claude", CLAUDE_BIN: fallback.bin };
      // Runners are rebuilt often (the relay's /model refresh, every test): the gap is said once per process.
      modelRunnerFromEnv(env);
      modelRunnerFromEnv(env);
      const runner = modelRunnerFromEnv(env);
      assert.ok(runner);
      const result = await runner.run({ task: "interpret", prompt: "p", parse: identity });
      assert.equal(result.ok === false && result.reason, "RATE_LIMITED");
      assert.equal(await fallback.calls(), 0);
      assert.equal(
        warnings.filter((w) => w.includes("model_runner.interpret_fallback_unusable")).length,
        1,
        `a fallback asked for and not wired is logged, once: ${JSON.stringify(warnings)}`,
      );
    } finally {
      console.warn = realWarn;
      primary.restore();
    }
  });

  test("a forbidden model is not wired as the fallback either", async () => {
    const primary = fetchAnswering(429);
    try {
      const fallback = await answeringClaude();
      const runner = modelRunnerFromEnv({
        ...PRIMARY, INTERPRET_FALLBACK_RUNNER: "openrouter", INTERPRET_FALLBACK_MODEL: "openrouter/auto", CLAUDE_BIN: fallback.bin,
      });
      assert.ok(runner);
      assert.equal(runner.describeFallback?.("interpret") ?? null, null);
    } finally {
      primary.restore();
    }
  });

  test("the fallback leg is held to its own timeout, INTERPRET_FALLBACK_TIMEOUT_MS", async () => {
    const primary = fetchAnswering(429);
    try {
      // A backup that takes 5 s to answer, against a 300 ms budget for it: cut off, and said to be the backup's.
      const slow = await fakeBin("claude", `setTimeout(() => process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "{}" })), 5000);`);
      const runner = modelRunnerFromEnv({
        ...PRIMARY, INTERPRET_FALLBACK_RUNNER: "claude", INTERPRET_FALLBACK_MODEL: "backup-model",
        INTERPRET_FALLBACK_TIMEOUT_MS: "300", CLAUDE_BIN: slow.bin,
      });
      assert.ok(runner);
      const started = Date.now();
      const result = await runner.run({ task: "interpret", prompt: "p", parse: identity });
      assert.equal(result.ok === false && result.reason, "TIMED_OUT");
      assert.equal(result.usedFallback, true, "the timeout was the fallback's leg");
      assert.ok(Date.now() - started < 4_000, "it did not wait for the slow backup to finish");
      assert.equal(await slow.calls() >= 1, true);
    } finally {
      primary.restore();
    }
  });

  test("the other tasks are untouched: INTERPRET_FALLBACK_* is read for interpret alone", async () => {
    const primary = fetchAnswering(429);
    try {
      const fallback = await answeringClaude();
      const runner = modelRunnerFromEnv({
        ...PRIMARY,
        EXTRACT_RUNNER: "openrouter",
        EXTRACT_MODEL: "vendor/extract-model",
        INTERPRET_FALLBACK_RUNNER: "claude",
        INTERPRET_FALLBACK_MODEL: "backup-model",
        CLAUDE_BIN: fallback.bin,
      });
      assert.ok(runner);
      assert.equal(runner.describeFallback?.("extract") ?? null, null);
      assert.equal(runner.describeFallback?.("plan_review") ?? null, null);
    } finally {
      primary.restore();
    }
  });
});

describe("AC-2: /models can show the interpret fallback", () => {
  test("describeFallback('interpret') reports the fallback binding, the way the document tasks' does", async () => {
    const fallback = await answeringClaude();
    const runner = modelRunnerFromEnv({
      ...PRIMARY, INTERPRET_FALLBACK_RUNNER: "claude", INTERPRET_FALLBACK_MODEL: "backup-model", CLAUDE_BIN: fallback.bin,
    });
    assert.ok(runner);
    assert.deepEqual(runner.describe?.("interpret"), { provider: "openrouter", model: "vendor/primary-model" }, "describe still names the primary");
    assert.deepEqual(runner.describeFallback?.("interpret"), { provider: "claude", model: "backup-model" });
  });
});

describe("AC-3: a /model override has no backup", () => {
  test("with an interpret override in force, the fallback is neither reported nor used", async () => {
    const primary = fetchAnswering(429);
    try {
      const fallback = await answeringClaude();
      const env = {
        ...PRIMARY, INTERPRET_FALLBACK_RUNNER: "claude", INTERPRET_FALLBACK_MODEL: "backup-model", CLAUDE_BIN: fallback.bin,
      };
      const base = modelRunnerFromEnv(env);
      assert.ok(base);
      const switchable = switchableRunner(base, (task, binding) => runnerForBinding(binding.runner, binding.model, 5_000, task, env));
      assert.deepEqual(switchable.describeFallback?.("interpret"), { provider: "claude", model: "backup-model" }, "before the override: the backup is there");

      switchable.apply(new Map([["interpret", { runner: "openrouter", model: "vendor/pinned-by-hand" }]]));
      assert.equal(switchable.describeFallback?.("interpret") ?? null, null);
      const result = await switchable.run({ task: "interpret", prompt: "p", parse: identity });
      assert.equal(result.ok === false && result.reason, "RATE_LIMITED");
      assert.equal((result as { usedFallback?: boolean }).usedFallback, undefined);
      assert.equal(await fallback.calls(), 0, "the operator asked for that model, not for a hop behind it");
    } finally {
      primary.restore();
    }
  });
});

describe("AC-4: an out-of-credit answer from a CLI is a quota limit", () => {
  const CREDIT_TEXTS = [
    "Credit balance is too low",
    "CREDIT BALANCE IS TOO LOW - add funds",
    "Error: insufficient credit on this account",
    "error code: insufficient_quota",
    "You have reached your Billing Hard Limit",
  ];

  test("isOutOfCreditText matches the four texts, ignoring case, and nothing else", () => {
    for (const text of CREDIT_TEXTS) assert.equal(isOutOfCreditText(text), true, text);
    for (const text of ["segmentation fault", "exit 1", "429 too many requests", "credit card statement", ""]) {
      assert.equal(isOutOfCreditText(text), false, text);
    }
  });

  test("isRateLimitText still classifies the existing texts, and now the credit ones", () => {
    for (const text of ["429", "rate limit", "usage limit reached", "Too Many Requests", "quota exceeded", "overloaded", "at capacity"]) {
      assert.equal(isRateLimitText(text), true, text);
    }
    for (const text of CREDIT_TEXTS) assert.equal(isRateLimitText(text), true, text);
    assert.equal(isRateLimitText("segmentation fault"), false);
  });

  const claude = (bin: string) => cliRunner({ interpret: claudeSpec("m", 5_000, bin, "low") });
  const reasonOf = async (runner: ReturnType<typeof claude>) => {
    const result = await runner.run({ task: "interpret", prompt: "p", parse: identity });
    return result.ok ? "OK" : result.reason;
  };

  for (const text of CREDIT_TEXTS) {
    test(`claude exiting non-zero with "${text}" on stderr is RATE_LIMITED`, async () => {
      const { bin } = await fakeBin("claude", `process.stderr.write(${JSON.stringify(text)}); process.exit(1);`);
      assert.equal(await reasonOf(claude(bin)), "RATE_LIMITED");
    });
  }

  test("claude exiting 0 with an is_error result event is RATE_LIMITED when the result is the credit message", async () => {
    const { bin } = await fakeBin("claude", `process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: true, result: "Credit balance is too low" }));`);
    assert.equal(await reasonOf(claude(bin)), "RATE_LIMITED");
  });

  test("claude exiting non-zero with the message in a result event followed by a LONG tail of usage fields is still RATE_LIMITED", async () => {
    // The message is more than 250 characters from the end of stdout: a classifier that reads only the tail of the
    // output never sees it, and the call is FAILED - which is how the 2026-12-19 outage was misclassified.
    const padding = "x".repeat(600);
    const { bin } = await fakeBin("claude", `
process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: true, result: "Credit balance is too low",
  usage: { note: ${JSON.stringify(padding)} }, uuid: "u" }));
process.exit(1);`);
    assert.equal(await reasonOf(claude(bin)), "RATE_LIMITED");
  });

  test("the credit text counts only in what the CLI SAID: a prompt echoed on stdout is not an answer", async () => {
    const { bin } = await fakeBin("claude", `
process.stdout.write(JSON.stringify({ type: "user", message: "the organizer wrote: insufficient credit for the hotel" }) + "\\n");
process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: true, result: "Something else broke",
  usage: { note: ${JSON.stringify("y".repeat(600))} } }));
process.exit(1);`);
    assert.equal(await reasonOf(claude(bin)), "FAILED", "an echoed prompt must not trigger a hop to the backup");
  });

  test("a plain failure with none of the texts stays FAILED", async () => {
    const { bin } = await fakeBin("claude", `process.stderr.write("segmentation fault"); process.exit(1);`);
    assert.equal(await reasonOf(claude(bin)), "FAILED");
  });

  test("an existing rate-limit text still classifies as before", async () => {
    const { bin } = await fakeBin("claude", `process.stderr.write("429 too many requests"); process.exit(1);`);
    assert.equal(await reasonOf(claude(bin)), "RATE_LIMITED");
  });

  test("codex exiting non-zero with the credit text on stderr is RATE_LIMITED", async () => {
    const { bin } = await fakeBin("codex", `process.stderr.write("ERROR: insufficient_quota - You exceeded your current quota"); process.exit(1);`);
    const runner = codexRunner({ interpret: codexSpec("m", 5_000, { bin }) });
    const result = await runner.run({ task: "interpret", prompt: "p", parse: identity });
    assert.equal(result.ok === false && result.reason, "RATE_LIMITED");
  });

  test("codex with a plain failure stays FAILED", async () => {
    const { bin } = await fakeBin("codex", `process.stderr.write("something exploded"); process.exit(1);`);
    const runner = codexRunner({ interpret: codexSpec("m", 5_000, { bin }) });
    const result = await runner.run({ task: "interpret", prompt: "p", parse: identity });
    assert.equal(result.ok === false && result.reason, "FAILED");
  });

  test("end to end: a claude primary that is out of credit hops to the backup", async () => {
    // The two CLIs are told apart by the binary: primary claude (out of credit), backup codex that answers.
    const primary = await fakeBin("claude", `process.stderr.write("Credit balance is too low"); process.exit(1);`);
    const backup = await fakeBin("codex", `
const fs = require("fs");
const args = process.argv.slice(2);
fs.writeFileSync(args[args.indexOf("-o") + 1], JSON.stringify({ via: "backup" }));`);
    const runner = modelRunnerFromEnv({
      INTERPRET_RUNNER: "claude", INTERPRET_MODEL: "m", INTERPRET_EFFORT: "low", CLAUDE_BIN: primary.bin,
      INTERPRET_FALLBACK_RUNNER: "codex", INTERPRET_FALLBACK_MODEL: "backup-model", CODEX_BIN: backup.bin,
    });
    assert.ok(runner);
    const result = await runner.run({ task: "interpret", prompt: "p", parse: identity });
    assert.equal(await backup.calls() > 0, true, `the backup was asked: ${JSON.stringify(result)}`);
    assert.equal((result as { usedFallback?: boolean }).usedFallback, true);
  });
});
