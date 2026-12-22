/**
 * Owner model settings, the parts that need no database (docs/specs/sprint-10/x-owner-model-settings.md):
 * AC-7 (a chain moves on a quota limit only, in order), AC-10 (a saved credential reaches the model child through its
 * environment, never an argument), AC-6 (which chains are refused), AC-3 (what the provider check reads), AC-12 (the default
 * chain named here is the one the companion template renders).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { credentialShapeProblem, hintOf, providerReports } from "../src/model-credentials.js";
import {
  quotaChainRunner, runnerForBinding,
  type RunnerFailure, type RunnerResult, type StructuredModelRequest, type StructuredModelRunner,
} from "../src/model-runner.js";
import { fallbacksFromJson, resetCodexProbeMemo, switchableRunner, verifyCodexOverrides, type TaskBinding } from "../src/model-task-settings.js";
import { deriveTripCompanion, readStateChain, readStateDelegation, validateCompanionDesired } from "../src/owner-companion-models.js";
import { COMPANION_DEFAULT_CHAIN, RECOMMENDED_CHAIN, validateChain, verifyCredential } from "../src/owner-models.js";
import { modelSettingsSync, scrubValue, withCredentialScrub } from "../src/relay/model-settings-sync.js";
import { withFakeBinDir, writeFakeBin } from "./support/child-env-harness.js";

type Outcome = "ok" | RunnerFailure;

/** A runner that answers in the order given and records each request it was handed. */
function scripted(name: string, outcomes: Outcome[], delayMs = 0) {
  const calls: StructuredModelRequest<unknown>[] = [];
  const runner: StructuredModelRunner = {
    describe: () => ({ provider: name, model: `${name}-model` }),
    async run<T>(req: StructuredModelRequest<T>): Promise<RunnerResult<T>> {
      calls.push(req as StructuredModelRequest<unknown>);
      if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
      const outcome = outcomes[calls.length - 1] ?? "FAILED";
      return outcome === "ok"
        ? { ok: true, value: name as unknown as T, attempts: 1, ms: 1 }
        : { ok: false, reason: outcome, detail: `${name} ${outcome}`, attempts: 1, ms: 1 };
    },
  };
  return { runner, calls };
}
const request: StructuredModelRequest<string> = { task: "extract_intake", prompt: "p", parse: (raw: unknown) => raw as string };

describe("quotaChainRunner (AC-7)", () => {
  test("the first entry answers and nothing else is asked", async () => {
    const a = scripted("a", ["ok"]); const b = scripted("b", ["ok"]);
    const result = await quotaChainRunner([{ runner: a.runner }, { runner: b.runner }], "extract_intake").run(request);
    assert.equal(result.ok && result.value, "a");
    assert.equal(result.usedFallback, undefined);
    assert.equal(result.servedBy, undefined);
    assert.equal(b.calls.length, 0);
  });

  test("a quota limit moves to the next entry, in order, and the result says who answered", async () => {
    const a = scripted("a", ["RATE_LIMITED"]); const b = scripted("b", ["RATE_LIMITED"]); const c = scripted("c", ["ok"]); const d = scripted("d", ["ok"]);
    const chain = quotaChainRunner([{ runner: a.runner }, { runner: b.runner }, { runner: c.runner }, { runner: d.runner }], "extract_intake");
    const result = await chain.run(request);
    assert.equal(result.ok && result.value, "c");
    assert.equal(result.usedFallback, true);
    assert.deepEqual(result.servedBy, { provider: "c", model: "c-model" });
    assert.deepEqual([a.calls.length, b.calls.length, c.calls.length, d.calls.length], [1, 1, 1, 0]);
    // What the task is configured to run on is still the first entry; the first fallback is the one `describeFallback` can name.
    assert.deepEqual(chain.describe?.("extract_intake"), { provider: "a", model: "a-model" });
    assert.deepEqual(chain.describeFallback?.("extract_intake"), { provider: "b", model: "b-model" });
  });

  for (const reason of ["TIMED_OUT", "FAILED", "UPSTREAM_ERROR", "BAD_OUTPUT", "UNAUTHORIZED", "NOT_CONFIGURED"] as RunnerFailure[]) {
    test(`a ${reason} is returned as it is: a broken entry does not hide behind the next`, async () => {
      const a = scripted("a", [reason]); const b = scripted("b", ["ok"]);
      const result = await quotaChainRunner([{ runner: a.runner }, { runner: b.runner }], "extract_intake").run(request);
      assert.equal(result.ok, false);
      assert.equal(!result.ok && result.reason, reason);
      assert.equal(result.usedFallback, undefined);
      assert.equal(b.calls.length, 0);
    });
  }

  test("a later entry's own failure is the result, and it does not hop either", async () => {
    const a = scripted("a", ["RATE_LIMITED"]); const b = scripted("b", ["UPSTREAM_ERROR"]); const c = scripted("c", ["ok"]);
    const result = await quotaChainRunner([{ runner: a.runner }, { runner: b.runner }, { runner: c.runner }], "extract_intake").run(request);
    assert.equal(!result.ok && result.reason, "UPSTREAM_ERROR");
    assert.equal(result.usedFallback, true);
    assert.deepEqual(result.servedBy, { provider: "b", model: "b-model" });
    assert.equal(c.calls.length, 0);
  });

  test("every entry out of quota: the last entry's limit is the result", async () => {
    const a = scripted("a", ["RATE_LIMITED"]); const b = scripted("b", ["RATE_LIMITED"]);
    const result = await quotaChainRunner([{ runner: a.runner }, { runner: b.runner }], "extract_intake").run(request);
    assert.equal(!result.ok && result.reason, "RATE_LIMITED");
    assert.deepEqual(result.servedBy, { provider: "b", model: "b-model" });
  });

  test("an entry with its own time limit is called with it and cut at it; one without gets the request as it came", async () => {
    const a = scripted("a", ["RATE_LIMITED"]); const slow = scripted("slow", ["ok"], 400); const plain = scripted("plain", ["RATE_LIMITED"]);
    const cut = await quotaChainRunner([{ runner: a.runner, timeoutMs: 3000 }, { runner: slow.runner, timeoutMs: 60 }], "group_judge").run({ ...request, timeoutMs: 3000 });
    assert.equal(!cut.ok && cut.reason, "TIMED_OUT");
    assert.equal(slow.calls[0]!.timeoutMs, 60);
    await quotaChainRunner([{ runner: plain.runner }], "extract_intake").run({ ...request, timeoutMs: 777 });
    assert.equal(plain.calls[0]!.timeoutMs, 777);
  });

  test("an empty chain is a programming error", () => {
    assert.throws(() => quotaChainRunner([], "extract_intake"));
  });
});

describe("switchableRunner with a chain", () => {
  const base = scripted("env", ["ok", "ok", "ok", "ok"]);
  const legs: Record<string, ReturnType<typeof scripted>> = {};
  const build = (_task: string, entry: { runner: string; model: string }) => {
    if (entry.model === "cannot-build") return undefined;
    legs[entry.model] ??= scripted(entry.model, entry.model === "limited" ? ["RATE_LIMITED", "RATE_LIMITED"] : ["ok", "ok"]);
    return legs[entry.model]!.runner;
  };

  test("a saved chain serves the task; its fallbacks answer on a quota limit", async () => {
    const runner = switchableRunner(base.runner, build);
    const chain: TaskBinding = { runner: "openrouter", model: "limited", fallbacks: [{ runner: "claude", model: "second" }] };
    runner.apply(new Map([["extract_intake", chain]]));
    const result = await runner.run(request);
    assert.equal(result.ok && result.value, "second");
    assert.equal(result.usedFallback, true);
    assert.deepEqual(runner.effective("extract_intake"), { binding: chain, source: "override" });
    assert.deepEqual(runner.describeFallback?.("extract_intake"), { provider: "second", model: "second-model" });
  });

  test("a chain with an entry that cannot be built is no override at all: the environment's binding serves", async () => {
    const runner = switchableRunner(base.runner, build);
    runner.apply(new Map([["extract_intake", { runner: "openrouter", model: "first", fallbacks: [{ runner: "claude", model: "cannot-build" }] } as TaskBinding]]));
    const result = await runner.run(request);
    assert.equal(result.ok && result.value, "env");
    assert.equal(runner.effective("extract_intake").source, "environment");
  });

  test("a binding with no fallbacks is the one runner, with no fallback behind it (the /model rule)", () => {
    const runner = switchableRunner(base.runner, build);
    runner.apply(new Map([["extract_intake", { runner: "claude", model: "solo" } as TaskBinding]]));
    assert.equal(runner.describeFallback?.("extract_intake") ?? null, null);
  });

  test("rebase forgets what was built, so a binding is built again under new credentials", async () => {
    let builds = 0;
    const runner = switchableRunner(base.runner, (task, entry) => { builds += 1; return build(task, entry); });
    runner.apply(new Map([["extract_intake", { runner: "claude", model: "solo" } as TaskBinding]]));
    await runner.run(request); await runner.run(request);
    assert.equal(builds, 1);
    const next = scripted("env2", ["ok"]);
    runner.rebase(next.runner);
    await runner.run(request);
    assert.equal(builds, 2);
    assert.equal((await runner.run({ ...request, task: "interpret" })).ok && "env2", "env2");
  });

  test("stored fallbacks are read defensively", () => {
    assert.deepEqual(fallbacksFromJson([{ runner: "claude", model: "m" }, { runner: "nope", model: "m" }, { runner: "codex" }, null, "x"]), [{ runner: "claude", model: "m" }]);
    assert.deepEqual(fallbacksFromJson("not an array"), []);
    assert.equal(fallbacksFromJson(Array.from({ length: 9 }, (_, i) => ({ runner: "claude", model: `m${i}` }))).length, 3);
  });
});

describe("a saved credential reaches the model child (AC-10)", () => {
  const MARKER = "sk-test-SAVED-IN-THE-DASHBOARD-0000";

  test("the relay's overlay lays saved values over the environment without writing process.env", async () => {
    const store = { overlay: async () => ({ OPENROUTER_API_KEY: MARKER }) } as never;
    const sync = modelSettingsSync(undefined, store, () => {}, { OPENROUTER_API_KEY: "from-env", PATH: "/bin" });
    assert.equal(sync.env().OPENROUTER_API_KEY, "from-env");
    await sync.load();
    assert.equal(sync.env().OPENROUTER_API_KEY, MARKER);
    assert.equal(sync.env().PATH, "/bin");
    assert.notEqual(process.env.OPENROUTER_API_KEY, MARKER);
  });

  test("a changed overlay rebuilds the runner once; an unchanged or unreadable one does nothing", async () => {
    let saved: Record<string, string> = {};
    let fail = false;
    const lines: string[] = [];
    const store = { overlay: async () => { if (fail) throw new Error("db down"); return saved; } } as never;
    const sync = modelSettingsSync(undefined, store, (line) => lines.push(line), {});
    let rebased = 0; let rebuilt = 0;
    const hooks = sync.hooks({ rebase: () => { rebased += 1; }, effective: () => ({ binding: null, source: "none" }) } as never, () => { rebuilt += 1; return scripted("x", []).runner; });
    await hooks.before();
    assert.deepEqual([rebuilt, rebased], [0, 0]);
    saved = { ANTHROPIC_API_KEY: MARKER };
    await hooks.before(); await hooks.before();
    assert.deepEqual([rebuilt, rebased], [1, 1]);
    fail = true;
    await hooks.before();
    assert.equal(sync.env().ANTHROPIC_API_KEY, MARKER, "a failed read keeps the credential in force");
    saved = {}; fail = false;
    await hooks.before();
    assert.equal(sync.env().ANTHROPIC_API_KEY, undefined, "a removed credential falls back to the environment");
    assert.ok(!lines.join("\n").includes(MARKER), "no log line carries the value");
  });

  test("a removed credential is not sent again: with nothing left to build from, the runner answers NOT_CONFIGURED (boundary review F1)", async () => {
    let saved: Record<string, string> = { OPENROUTER_API_KEY: MARKER };
    const sync = modelSettingsSync(undefined, { overlay: async () => saved } as never, () => {}, {});
    await sync.load();
    // The environment's runner and an override, both built while the key was saved; each call says which key it would send.
    const withKey = (key: string | undefined): StructuredModelRunner | undefined => (key ? {
      describe: () => ({ provider: "openrouter", model: "m" }),
      run: async <T>() => ({ ok: true as const, value: key as unknown as T, attempts: 1, ms: 0 }),
    } : undefined);
    const runner = switchableRunner(withKey(sync.env().OPENROUTER_API_KEY)!, () => withKey(sync.env().OPENROUTER_API_KEY));
    runner.apply(new Map([["extract_intake", { runner: "openrouter", model: "override" } as TaskBinding]]));
    const hooks = sync.hooks(runner, (env) => withKey(env.OPENROUTER_API_KEY));
    for (const task of ["interpret", "extract_intake"]) {
      const before = await runner.run({ ...request, task });
      assert.equal(before.ok && before.value, MARKER, `${task} is served with the saved key`);
    }
    saved = {};
    await hooks.before();
    for (const task of ["interpret", "extract_intake"]) {
      const after = await runner.run({ ...request, task });
      assert.equal(after.ok, false, `${task} must not be served with the removed key`);
      assert.equal(!after.ok && after.reason, "NOT_CONFIGURED");
    }
    // Saved again: served again, with no restart.
    saved = { OPENROUTER_API_KEY: `${MARKER}-new` };
    await hooks.before();
    const again = await runner.run({ ...request, task: "interpret" });
    assert.equal(again.ok && again.value, `${MARKER}-new`);
  });

  test("a saved value is taken out of a failed call's detail before anything can log it (boundary review F5)", async () => {
    const leaky: StructuredModelRunner & { apply: () => void } = {
      apply: () => {},
      run: async () => ({ ok: false as const, reason: "FAILED" as const, detail: `fatal: auth failed for key ${MARKER} (and again ${MARKER})`, attempts: 1, ms: 0 }),
    };
    const scrubbed = withCredentialScrub(leaky, () => [MARKER, "short"]);
    const result = await scrubbed.run(request);
    assert.equal(!result.ok && result.detail, "fatal: auth failed for key [saved credential] (and again [saved credential])");
    assert.equal(typeof scrubbed.apply, "function", "everything else on the runner is passed through");
    const fine = await withCredentialScrub(scripted("a", ["ok"]).runner, () => [MARKER]).run(request);
    assert.equal(fine.ok && fine.value, "a");
  });

  test("the scrub also covers a key that was removed while a call was in flight, and a key cut at the edge of the text (boundary review round 2)", async () => {
    let saved: Record<string, string> = { ANTHROPIC_API_KEY: MARKER };
    const sync = modelSettingsSync(undefined, { overlay: async () => saved } as never, () => {}, {});
    await sync.load();
    saved = {};
    await sync.load();
    assert.equal(sync.env().ANTHROPIC_API_KEY, undefined);
    assert.ok(sync.values().includes(MARKER), "a value once held is still scrubbed");
    assert.equal(scrubValue(`${MARKER.slice(-14)} trailing words`, MARKER), "[saved credential] trailing words", "its tail at the start of a cut text");
    assert.equal(scrubValue(`error: bad key ${MARKER.slice(0, 12)}`, MARKER), "error: bad key [saved credential]", "its head at the end of a cut text");
    assert.equal(scrubValue(`x ${MARKER} y ${MARKER}`, MARKER), "x [saved credential] y [saved credential]");
    assert.equal(scrubValue("nothing here", MARKER), "nothing here");
    assert.equal(scrubValue("abc", "abc"), "abc", "too short to be a credential");
  });

  test("a rebuild that throws still drops the runners built under the old credentials", async () => {
    let saved: Record<string, string> = { OPENROUTER_API_KEY: MARKER };
    const sync = modelSettingsSync(undefined, { overlay: async () => saved } as never, () => {}, {});
    await sync.load();
    const keyed: StructuredModelRunner = { run: async <T>() => ({ ok: true as const, value: MARKER as unknown as T, attempts: 1, ms: 0 }) };
    const runner = switchableRunner(keyed, () => undefined);
    const hooks = sync.hooks(runner, () => { throw new Error("boom"); });
    saved = {};
    await hooks.before();
    const result = await runner.run(request);
    assert.equal(!result.ok && result.reason, "NOT_CONFIGURED");
  });

  test("a claude binding built under the overlay hands the key to the child as an environment variable, not an argument", async () => {
    await withFakeBinDir("kinerary-fake-claude-overlay-", async (dir) => {
      const bin = await writeFakeBin(dir, "claude", [
        "process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: JSON.stringify({",
        "  argv: process.argv.slice(2), key: process.env.ANTHROPIC_API_KEY ?? null, token: process.env.CLAUDE_CODE_OAUTH_TOKEN ?? null,",
        "  other: process.env.OPENROUTER_API_KEY ?? null }) }));",
      ]);
      const env = { PATH: process.env.PATH, HOME: process.env.HOME, CLAUDE_BIN: bin, EXTRACT_EFFORT: "low", ANTHROPIC_API_KEY: MARKER, OPENROUTER_API_KEY: "must-not-reach-claude" };
      const runner = runnerForBinding("claude", "claude-test-model", 20_000, "extract_intake", env);
      assert.ok(runner);
      const result = await runner.run({ task: "extract_intake", prompt: "p", parse: (raw: unknown) => raw as { argv: string[]; key: string | null; token: string | null; other: string | null } });
      assert.equal(result.ok, true, result.ok ? "" : `${result.reason}: ${result.detail}`);
      if (!result.ok) return;
      assert.equal(result.value.key, MARKER);
      assert.equal(result.value.other, null, "another provider's key does not reach the Claude child");
      assert.ok(!result.value.argv.join(" ").includes(MARKER), "the key is never on the command line");
    });
  });

  test("an openrouter binding is built from the overlay's key, and is no binding without one", () => {
    assert.ok(runnerForBinding("openrouter", "vendor/model", 1000, "extract_intake", { OPENROUTER_API_KEY: MARKER }));
    assert.equal(runnerForBinding("openrouter", "vendor/model", 1000, "extract_intake", {}), undefined);
  });

  test("the relay's report says where each credential comes from, and never what it is", () => {
    const report = providerReports({ OPENROUTER_API_KEY: "env-key", HOME: "/nonexistent-home" }, { ANTHROPIC_API_KEY: MARKER });
    assert.deepEqual(report.anthropic, { available: true, source: "saved" });
    assert.deepEqual(report.openrouter, { available: true, source: "environment" });
    assert.deepEqual(report.claude_cli, { available: false, source: "none" });
    assert.deepEqual(report.codex_cli, { available: false, source: "none" });
    assert.ok(!JSON.stringify(report).includes(MARKER));
  });
});

describe("an entry that is out of credit counts as a limit, so the chain moves on", () => {
  test("the Claude CLI's 'Credit balance is too low' reaches the next entry; an ordinary failure does not", async () => {
    await withFakeBinDir("kinerary-fake-claude-credit-", async (dir) => {
      const broke = await writeFakeBin(dir, "claude-broke", ["process.stderr.write('API Error: Credit balance is too low\\n'); process.exit(1);"]);
      const broken = await writeFakeBin(dir, "claude-broken", ["process.stderr.write('Invalid API key\\n'); process.exit(1);"]);
      const env = { PATH: process.env.PATH, HOME: process.env.HOME, EXTRACT_EFFORT: "low" };
      const next = scripted("next", ["ok", "ok"]);
      for (const [bin, hops] of [[broke, true], [broken, false]] as const) {
        const first = runnerForBinding("claude", "claude-sonnet-5-5", 20_000, "extract_intake", { ...env, CLAUDE_BIN: bin })!;
        const result = await quotaChainRunner([{ runner: first }, { runner: next.runner }], "extract_intake").run(request);
        assert.equal(result.ok, hops, `${bin}: ${JSON.stringify(result)}`);
        assert.equal(result.usedFallback === true, hops);
      }
    });
  });
});

describe("the codex check covers every entry of a chain (boundary review F2)", () => {
  test("codex as a fallback is probed, and a problem rules codex out, exactly as for a first entry", async () => {
    for (const binding of [
      { runner: "claude", model: "sonnet", fallbacks: [{ runner: "codex", model: "gpt-6-luna" }] },
      { runner: "codex", model: "gpt-6-luna" },
    ] as TaskBinding[]) {
      resetCodexProbeMemo();
      const env: NodeJS.ProcessEnv = {};
      let probes = 0;
      await verifyCodexOverrides(new Map([["extract_intake", binding]]), () => {}, async () => { probes += 1; return "codex does not know isolation feature(s): x"; }, env);
      assert.equal(probes, 1, JSON.stringify(binding));
      assert.equal(env.KINERARY_CODEX_ISOLATION_UNVERIFIED, "1");
    }
    resetCodexProbeMemo();
    let probes = 0;
    await verifyCodexOverrides(new Map([["extract_intake", { runner: "claude", model: "sonnet", fallbacks: [{ runner: "openrouter", model: "v/m" }] } as TaskBinding]]), () => {}, async () => { probes += 1; return null; }, {});
    assert.equal(probes, 0, "no codex entry, no probe");
  });
});

describe("validateChain (AC-6)", () => {
  const ok = (task: string, chain: unknown) => validateChain(task, chain);
  test("a valid chain becomes a first binding and its fallbacks", () => {
    const result = ok("extract_intake", RECOMMENDED_CHAIN);
    assert.deepEqual(result, { ok: true, task: "extract_intake", binding: { runner: "claude", model: "claude-sonnet-5-5", fallbacks: [{ runner: "codex", model: "gpt-6-luna" }, { runner: "openrouter", model: "anthropic/claude-haiku-5.5" }] } });
    assert.deepEqual(ok("interpret", [{ runner: "claude", model: "sonnet" }]), { ok: true, task: "interpret", binding: { runner: "claude", model: "sonnet" } });
  });
  const refusals: Array<[string, string, unknown, string]> = [
    ["an unknown task", "nope", [{ runner: "claude", model: "m" }], "unknown_task"],
    ["a task that is not editable here", "plan_review", [{ runner: "claude", model: "m" }], "not_editable"],
    ["a companion (not editable until delivery is built)", "companion", [{ runner: "claude", model: "m" }], "not_editable"],
    ["an empty chain", "interpret", [], "empty"],
    ["something that is not a list", "interpret", { runner: "claude", model: "m" }, "empty"],
    ["a fifth entry", "interpret", ["a", "b", "c", "d", "e"].map((m) => ({ runner: "claude", model: m })), "too_long"],
    ["a third entry for the group judge, which waits for one fallback only", "group_judge", [{ runner: "openrouter", model: "v/a" }, { runner: "claude", model: "haiku" }, { runner: "codex", model: "gpt-6-luna" }], "too_long"],
    ["an unknown runner", "interpret", [{ runner: "gemini", model: "m" }], "unknown_runner"],
    ["a runner that cannot take a file, for photos", "read_image", [{ runner: "codex", model: "gpt-6-luna" }], "unknown_runner"],
    ["an agent runtime as the group judge", "group_judge", [{ runner: "hermes", model: "profile" }], "unknown_runner"],
    ["a model that picks models", "interpret", [{ runner: "openrouter", model: "openrouter/auto" }], "forbidden_model"],
    ["a variant of the router that picks models", "interpret", [{ runner: "openrouter", model: "openrouter/auto:nitro" }], "forbidden_model"],
    ["the same router in other letters", "interpret", [{ runner: "openrouter", model: "OpenRouter/Auto" }], "forbidden_model"],
    ["a Hermes profile that is a path", "interpret", [{ runner: "hermes", model: "a/../../etc" }], "bad_model"],
    ["a Hermes profile with a dot", "extract_intake", [{ runner: "claude", model: "sonnet" }, { runner: "hermes", model: "../x" }], "bad_model"],
    ["a model id with a space", "interpret", [{ runner: "claude", model: "claude sonnet" }], "bad_model"],
    ["a model id that is not text", "interpret", [{ runner: "claude", model: 5 }], "bad_model"],
    ["the same entry twice", "interpret", [{ runner: "claude", model: "m" }, { runner: "claude", model: "m" }], "duplicate_entry"],
  ];
  for (const [name, task, chain, reason] of refusals) {
    test(`refuses ${name}`, () => assert.deepEqual(ok(task, chain), { ok: false, reason }));
  }
});

describe("the provider check (AC-3)", () => {
  const MARKER = "sk-test-CHECK-ME-0123456789";
  const fetchReturning = (status: number, seen: Array<{ url: string; init: RequestInit }>) =>
    (async (url: string | URL | Request, init?: RequestInit) => { seen.push({ url: String(url), init: init ?? {} }); return new Response("{\"data\":\"body is never read\"}", { status }); }) as typeof fetch;

  test("the key goes in a header, never in the address, and only the status decides", async () => {
    for (const provider of ["anthropic", "openrouter"]) {
      const seen: Array<{ url: string; init: RequestInit }> = [];
      assert.equal(await verifyCredential(provider, MARKER, fetchReturning(200, seen)), "accepted");
      assert.equal(await verifyCredential(provider, MARKER, fetchReturning(401, seen)), "rejected");
      assert.equal(await verifyCredential(provider, MARKER, fetchReturning(403, seen)), "rejected");
      assert.equal(await verifyCredential(provider, MARKER, fetchReturning(500, seen)), "unreachable");
      assert.equal(await verifyCredential(provider, MARKER, fetchReturning(429, seen)), "unreachable");
      for (const call of seen) {
        assert.ok(!call.url.includes(MARKER));
        assert.equal(call.init.method, "GET");
        assert.equal(call.init.redirect, "error");
        assert.ok(JSON.stringify(call.init.headers).includes(MARKER));
      }
    }
  });
  test("a network failure is unreachable, and its message goes nowhere", async () => {
    const failing = (async () => { throw new Error(`connect failed with ${MARKER}`); }) as typeof fetch;
    assert.equal(await verifyCredential("anthropic", MARKER, failing), "unreachable");
  });
  test("a credential with no cheap check is not checkable, and nothing is called", async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    assert.equal(await verifyCredential("claude_cli", MARKER, fetchReturning(200, seen)), "not_checkable");
    assert.equal(seen.length, 0);
  });
  test("the shape rule and the hint", () => {
    assert.equal(credentialShapeProblem(MARKER), null);
    assert.equal(credentialShapeProblem("short"), "length");
    assert.equal(credentialShapeProblem(`${MARKER} with space`), "characters");
    assert.equal(credentialShapeProblem(`${MARKER}\n`), "characters");
    assert.equal(credentialShapeProblem(42), "not_text");
    assert.equal(credentialShapeProblem("x".repeat(4097)), "length");
    assert.equal(hintOf(MARKER), "6789");
  });
});

describe("the default chain (AC-12)", () => {
  test("the companion template renders the chain this file names, in Hermes' provider words", () => {
    const template = readFileSync(fileURLToPath(new URL("../../../profile-templates/familytrip-companion/templates/config.overlay.yaml.tpl", import.meta.url)), "utf8");
    const model = /^model:\n  default: (\S+)\n  provider: (\S+)$/m.exec(template);
    assert.ok(model, "the template has a model block");
    const fallbacks = [...template.matchAll(/^  - provider: (\S+)\n    model: (\S+)$/gm)].map((m) => ({ provider: m[1], model: m[2] }));
    assert.deepEqual([{ provider: model[2], model: model[1] }, ...fallbacks], COMPANION_DEFAULT_CHAIN);
  });
  test("the recommended relay chain is the same three, in the relay's runner words", () => {
    assert.deepEqual(RECOMMENDED_CHAIN.map((e) => e.runner), ["claude", "codex", "openrouter"]);
    assert.deepEqual(RECOMMENDED_CHAIN.map((e) => e.model), ["claude-sonnet-5-5", "gpt-6-luna", "anthropic/claude-haiku-5.5"]);
  });
});

describe("the companions' saved chain: validation (owner dashboard F2)", () => {
  const A = { provider: "anthropic", model: "claude-sonnet-5-5" };
  const B = { provider: "openrouter", model: "anthropic/claude-haiku-5.5" };
  test("the recommended companion chain passes the check it is offered through", () => {
    const checked = validateCompanionDesired({ chain: COMPANION_DEFAULT_CHAIN });
    assert.ok(checked.ok);
  });
  test("a chain of one to four entries from the closed provider list, one optional delegation, and nothing else", () => {
    assert.deepEqual(validateCompanionDesired({ chain: [A], delegation: null }), { ok: true, wanted: { chain: [A], delegation: null } });
    assert.deepEqual(validateCompanionDesired({ chain: [A, B], delegation: B }), { ok: true, wanted: { chain: [A, B], delegation: B } });
    const reasons: Array<[unknown, string]> = [
      [undefined, "not_an_object"], [null, "not_an_object"], [[A], "not_an_object"], ["x", "not_an_object"],
      [{ chain: [A], other: 1 }, "unknown_key"], [{ chain: [] }, "empty"], [{ delegation: A }, "empty"],
      [{ chain: [A, B, { ...A, model: "m1" }, { ...A, model: "m2" }, { ...A, model: "m3" }] }, "too_long"],
      [{ chain: [{ provider: "google", model: "g" }] }, "bad_provider"], [{ chain: [{ provider: 1, model: "g" }] }, "bad_provider"],
      [{ chain: [{ provider: "anthropic", model: "has space" }] }, "bad_model"], [{ chain: [{ provider: "anthropic", model: "" }] }, "bad_model"],
      [{ chain: [{ provider: "anthropic", model: "a".repeat(101) }] }, "bad_model"], [{ chain: [{ provider: "anthropic", model: "a+b" }] }, "bad_model"],
      [{ chain: [{ provider: "anthropic", model: "../x" }] }, "bad_model"],
      [{ chain: [{ provider: "openrouter", model: `sk-${"or-v1-"}${"0123456789abcdef".repeat(4)}` }] }, "bad_model"],
      [{ chain: [{ provider: "openrouter", model: "openrouter/sk-abc" }] }, "bad_model"], [{ chain: [{ provider: "anthropic", model: "a".repeat(40) }] }, "bad_model"],
      [{ chain: [{ provider: "anthropic" }] }, "bad_entry"], [{ chain: [A, null] }, "bad_entry"], [{ chain: [{ ...A, base_url: "http://x" }] }, "bad_entry"],
      [{ chain: [A, A] }, "duplicate_entry"],
      [{ chain: [A], delegation: { provider: "google", model: "g" } }, "bad_delegation"], [{ chain: [A], delegation: [A] }, "bad_delegation"],
    ];
    for (const [body, reason] of reasons) assert.deepEqual(validateCompanionDesired(body), { ok: false, reason }, JSON.stringify(body));
    // A model of the longest legal length, and every character the installer allows.
    assert.ok(validateCompanionDesired({ chain: [{ provider: "openrouter", model: `a${"b-".repeat(49)}.` }, { provider: "openrouter", model: "A0._:/-x" }] }).ok);
  });
  test("what a profile holds is read more widely: any provider shaped like one, up to nine entries; anything failing drops the read", () => {
    const odd = { provider: "custom-gateway", model: "local/m" };
    assert.deepEqual(readStateChain([odd, A]), [odd, A]);
    assert.equal(readStateChain(Array.from({ length: 9 }, (_, i) => ({ provider: "openrouter", model: `v/m${i}` })))?.length, 9);
    assert.equal(readStateChain(Array.from({ length: 10 }, (_, i) => ({ provider: "openrouter", model: `v/m${i}` }))), null);
    for (const bad of [null, [], "x", [odd, { provider: "Bad Provider", model: "m" }], [{ provider: "a".repeat(41), model: "m" }], [{ provider: "x", model: "m", url: "u" }], [{ provider: "x" }]]) {
      assert.equal(readStateChain(bad), null, JSON.stringify(bad));
    }
    assert.deepEqual(readStateDelegation(null), null);
    assert.deepEqual(readStateDelegation(odd), odd);
    assert.equal(readStateDelegation({ provider: "X", model: "m" }), undefined);
  });
  test("the state of a trip: the order of the rules", () => {
    const at = new Date("2026-12-21T10:00:00Z");
    const row = (chain: unknown, status = "ok", delegation: unknown = null) => ({ status, chain, delegation, read_at: at });
    const want: { chain: Array<typeof A>; delegation: typeof A | null } = { chain: [A, B], delegation: null };
    const wanted = { chain: [A, B], delegation: null };
    const state = (d: typeof want | null, r: ReturnType<typeof row> | null, outcome: string | null, w: unknown = wanted, bad = false) =>
      deriveTripCompanion(d, bad, r, outcome === null ? null : { outcome, wanted: w }).state;
    assert.equal(state(null, row([A]), "refused_edited"), "nothing_wanted", "no chain saved: no judgement, whatever was recorded");
    assert.equal(state(want, row([A, B]), null), "matches");
    assert.equal(state(want, row([B, A]), null), "pending", "order is part of the chain");
    assert.equal(state(want, row([A, B]), "written_not_restarted"), "written_restart_waiting", "written is not in force");
    assert.equal(state(want, row([A, B]), "refused_edited"), "matches", "a profile that is right is not refused");
    assert.equal(state(want, row([A]), "refused_edited"), "refused_edited");
    assert.equal(state(want, row([A]), "refused_unknown_provenance"), "refused_unknown_provenance");
    assert.equal(state(want, row([A]), "refused_provider_not_signed_in"), "refused_provider_not_signed_in");
    assert.equal(state(want, row([A]), "refused_invalid"), "refused_invalid");
    assert.equal(state(want, row([A]), "failed"), "failed");
    assert.equal(state(want, row([A]), "applied"), "pending", "applied but the profile does not hold it: still pending");
    assert.equal(state(want, row(null, "refused"), "refused_edited"), "refused_edited", "a refusal outranks not read: it says what to do");
    assert.equal(state(want, row(null, "refused"), null), "not_read");
    assert.equal(state(want, null, null), "not_read");
    assert.equal(state(want, row([A]), "refused_edited", { chain: [A], delegation: null }), "pending", "a refusal for another chain does not stick");
    assert.equal(state(want, row([A]), "refused_edited", { chain: [A, B], delegation: B }), "pending", "nor one for another delegation");
    assert.equal(state(want, row([A]), "refused_edited", { chain: "junk" }), "pending", "a delivery whose values fail the check counts for nothing");
    assert.equal(state(want, row([A, B]), "written_not_restarted", { chain: [A], delegation: null }), "matches");
    assert.equal(state(want, row([A, B], "ok", { provider: "x", model: "m" }), null), "matches", "a delegation is compared only when one is saved");
    assert.equal(state({ ...want, delegation: B }, row([A, B]), null), "pending");
    assert.equal(state({ ...want, delegation: B }, row([A, B], "ok", B), null), "matches");
    assert.equal(state(want, row([A, B]), null, wanted, true), "refused_invalid", "a saved row that fails its own check");
    // Not-read reasons are the host's closed words; anything else is `unreadable`.
    assert.equal(deriveTripCompanion(want, false, row(null, "unsupported"), null).reason, "unsupported");
    assert.equal(deriveTripCompanion(want, false, row(null, "weird"), null).reason, "unreadable");
    assert.equal(deriveTripCompanion(want, false, row("junk"), null).reason, "unreadable");
    assert.equal(deriveTripCompanion(want, false, null, null).reason, "not_checked");
  });
});
