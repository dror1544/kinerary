/**
 * Token counts for a Hermes one-shot (owner dashboard F1, docs/specs/sprint-10/x-owner-f1-ledger-coverage.md, AC-4 to AC-6).
 * Black box where it matters: fake `hermes` binaries record the arguments they were started with and print what a real one
 * would, and the test reads what the caller got back and what reached the ledger.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { afterEach, describe, test } from "node:test";
import {
  captureHermesUsage, hermesOneShotUsageEnabled, parseHermesStreamJson, resetHermesOneShotFormat, runHermesOneShot,
} from "../src/hermes-oneshot.js";
import { recordHermesCall, runWithUsageLedger, type UsageEvent, type UsageLedger } from "../src/usage-ledger.js";
import { withFakeBinDir, writeFakeBin } from "./support/child-env-harness.js";

const ON = { HERMES_ONESHOT_USAGE: "1" };
const BASE = ["-p", "some-profile", "chat", "-q", "the prompt", "-Q", "--ignore-rules", "-t", "web"];
const ANSWER = '{"Louvre":"https://www.louvre.fr"}';

/** The call sites' own shape: resolve stdout, reject with a message that ends in the tail of stderr and stdout. */
const execWith = (bin: string, seen: string[][]) => (args: string[]): Promise<string> => new Promise((resolve, reject) => {
  seen.push(args);
  execFile(bin, args, { timeout: 20_000 }, (err, stdout, stderr) => {
    if (!err) return resolve(String(stdout));
    reject(new Error(`hermes exit ${(err as NodeJS.ErrnoException).code} — ${`${String(stderr).trim()} ${String(stdout).trim()}`.trim().slice(-250)}`));
  });
});

/** A hermes that knows the format: JSON lines with `--format stream-json`, the bare answer without. */
const MODERN = [
  "const a = process.argv.slice(2);",
  `const answer = ${JSON.stringify(ANSWER)};`,
  "if (a.includes('--format')) {",
  "  const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');",
  "  out({ type: 'system', subtype: 'init', model: 'gpt-6.2-astra', session_id: 's1' });",
  "  out({ type: 'tool_use', name: 'web_search', input: { q: 'x' } });",
  "  out({ type: 'text', text: answer.slice(0, 10) }); out({ type: 'text', text: answer.slice(10) });",
  "  out({ type: 'result', session_id: 's1', exit_code: 0, text: answer, tokens: { input: 1200, output: 80, total: 1300, cache_read: 20, cache_write: 0 }, duration_ms: 900 });",
  "} else process.stdout.write(answer + '\\n');",
];
/** An older hermes: argparse refuses the argument. */
const OLD = [
  "const a = process.argv.slice(2);",
  "if (a.includes('--format')) { process.stderr.write('usage: hermes chat [-h]\\nhermes chat: error: unrecognized arguments: --format stream-json\\n'); process.exit(2); }",
  `process.stdout.write(${JSON.stringify(ANSWER)} + '\\n');`,
];

afterEach(() => resetHermesOneShotFormat());

describe("the switch (AC-4)", () => {
  test("only exactly 1 turns it on", () => {
    assert.equal(hermesOneShotUsageEnabled({ HERMES_ONESHOT_USAGE: "1" }), true);
    for (const value of [undefined, "", "0", "true", "on", " 1"]) assert.equal(hermesOneShotUsageEnabled({ HERMES_ONESHOT_USAGE: value }), false, String(value));
  });

  test("off: the one-shot is started with exactly the arguments it always had, and nothing is captured", async () => {
    await withFakeBinDir("kinerary-fake-hermes-", async (dir) => {
      const seen: string[][] = [];
      const bin = await writeFakeBin(dir, "hermes", MODERN);
      const { value, usage } = await captureHermesUsage(() => runHermesOneShot(BASE, execWith(bin, seen), {}));
      assert.deepEqual(seen, [BASE]);
      assert.equal(value, `${ANSWER}\n`);
      assert.equal(usage, undefined);
    });
  });
});

describe("on (AC-5)", () => {
  test("the caller gets the same answer text, and the model and the token counts are captured", async () => {
    await withFakeBinDir("kinerary-fake-hermes-", async (dir) => {
      const seen: string[][] = [];
      const bin = await writeFakeBin(dir, "hermes", MODERN);
      const { value, usage } = await captureHermesUsage(() => runHermesOneShot(BASE, execWith(bin, seen), ON));
      assert.deepEqual(seen, [[...BASE, "--format", "stream-json"]]);
      assert.equal(value, ANSWER);
      assert.deepEqual(usage, { model: "gpt-6.2-astra", inputTokens: 1200, outputTokens: 80, totalTokens: 1300 });
    });
  });

  test("through recordHermesCall the ledger row carries them; off, the row is as it always was", async () => {
    await withFakeBinDir("kinerary-fake-hermes-", async (dir) => {
      const bin = await writeFakeBin(dir, "hermes", MODERN);
      const events: UsageEvent[] = [];
      const ledger = { record: (event: UsageEvent) => { events.push(event); } } as unknown as UsageLedger;
      for (const env of [ON, {}]) {
        const answer = await runWithUsageLedger(ledger, () => recordHermesCall("enrichment", () => runHermesOneShot(BASE, execWith(bin, []), env), { tripId: "trip_abcdefgh" }));
        assert.equal(answer.trim(), ANSWER);
      }
      const shape = (e: UsageEvent) => ({ service: e.service, provider: e.provider, model: e.model, in: e.inputTokens, out: e.outputTokens, total: e.totalTokens, outcome: e.outcome, trip: e.tripId });
      assert.deepEqual(events.map(shape), [
        { service: "enrichment", provider: "hermes", model: "gpt-6.2-astra", in: 1200, out: 80, total: 1300, outcome: "ok", trip: "trip_abcdefgh" },
        { service: "enrichment", provider: "hermes", model: null, in: undefined, out: undefined, total: undefined, outcome: "ok", trip: "trip_abcdefgh" },
      ]);
    });
  });

  const broken: Array<[string, string, string | null]> = [
    ["plain text, not JSON lines", `${ANSWER}\n`, null],
    ["no result record: the answer is the text pieces, no usage", '{"type":"system","subtype":"init","model":"m"}\n{"type":"text","text":"he"}\n{"type":"text","text":"llo"}\n', "hello"],
    ["a result that reports an error", '{"type":"result","exit_code":0,"text":"partial","error":"provider failed","tokens":{"input":5,"output":5,"total":10}}\n', "partial"],
    ["a result with a non-zero exit code", '{"type":"result","exit_code":1,"text":"partial","tokens":{"input":5,"output":5,"total":10}}\n', "partial"],
    ["counts that are not counts", '{"type":"result","exit_code":0,"text":"fine","tokens":{"input":"many","output":-3,"total":null}}\n', "fine"],
    ["all-zero counts, which is how a missing count is printed", '{"type":"result","exit_code":0,"text":"fine","tokens":{"input":0,"output":0,"total":0}}\n', "fine"],
    ["a truncated last line", '{"type":"text","text":"whole"}\n{"type":"result","exit_code":0,"text":"who', "whole"],
    ["JSON lines with no answer at all", '{"type":"system","subtype":"init","model":"m"}\n', null],
  ];
  for (const [name, stdout, text] of broken) {
    test(`${name}: no usage, and the call's own answer is untouched`, async () => {
      const parsed = parseHermesStreamJson(stdout);
      assert.equal(parsed === null ? null : parsed.text, text);
      assert.equal(parsed?.usage, undefined);
      const { value, usage } = await captureHermesUsage(() => runHermesOneShot(BASE, async () => stdout, ON));
      assert.equal(value, text ?? stdout, "what is not a stream-json answer is handed back as it came");
      assert.equal(usage, undefined);
    });
  }

  test("a model name that is not shaped like one is dropped, the counts are kept; a total below the parts is recomputed", () => {
    const parsed = parseHermesStreamJson('{"type":"system","subtype":"init","model":"<script>"}\n{"type":"result","exit_code":0,"text":"a","tokens":{"input":7,"output":3,"total":1}}\n');
    assert.deepEqual(parsed, { text: "a", usage: { model: null, inputTokens: 7, outputTokens: 3, totalTokens: 10 } });
  });

  test("a call that fails still fails with the call site's own message, and nothing is captured", async () => {
    await withFakeBinDir("kinerary-fake-hermes-", async (dir) => {
      const bin = await writeFakeBin(dir, "hermes", ["process.stderr.write('429 rate limit exceeded\\n'); process.exit(1);"]);
      const seen: string[][] = [];
      await assert.rejects(captureHermesUsage(() => runHermesOneShot(BASE, execWith(bin, seen), ON)), /hermes exit 1 — 429 rate limit exceeded/);
      assert.equal(seen.length, 1, "a real failure is not run a second time");
    });
  });
});

describe("a Hermes that does not know the format (AC-6)", () => {
  test("is run again without it, once; the process then stays on the text format, and says so once", async () => {
    await withFakeBinDir("kinerary-fake-hermes-", async (dir) => {
      const bin = await writeFakeBin(dir, "hermes", OLD);
      const seen: string[][] = [];
      const lines: string[] = [];
      const first = await captureHermesUsage(() => runHermesOneShot(BASE, execWith(bin, seen), ON, (line) => lines.push(line)));
      assert.equal(first.value, `${ANSWER}\n`);
      assert.equal(first.usage, undefined);
      assert.deepEqual(seen, [[...BASE, "--format", "stream-json"], BASE]);
      const second = await runHermesOneShot(BASE, execWith(bin, seen), ON, (line) => lines.push(line));
      assert.equal(second, `${ANSWER}\n`);
      assert.deepEqual(seen[2], BASE, "the second call does not try the format again");
      assert.equal(seen.length, 3);
      assert.equal(lines.length, 1);
      assert.ok(lines[0]!.includes("hermes_oneshot.format_refused"));
      assert.ok(!lines[0]!.includes("the prompt"), "the log line carries no argument of the call");
    });
  });

  test("an error that only mentions the format in the model's own words is not mistaken for a refusal", async () => {
    const seen: string[][] = [];
    const exec = async (args: string[]): Promise<string> => { seen.push(args); throw new Error("hermes exit 1 — the page says its --format is stream-json, could not fetch"); };
    await assert.rejects(runHermesOneShot(BASE, exec, ON), /could not fetch/);
    assert.equal(seen.length, 1);
  });
});
