/**
 * AC-5 of docs/specs/sprint-10/x-interview-reader-faults.md: the interview's backup model is set by environment, so
 * the variables have to REACH the process. compose.vm.yml lists a service's environment by name; a variable it does
 * not list never arrives, and an `INTERPRET_FALLBACK_*` set in vm.env would be silently inert (the same trap the
 * EXTRACT_FALLBACK_* family fell into until 2026-12-04, see tests/scripts/test_vm_relay_extract_fallback_env.py).
 *
 * The services checked are not hard-coded: they are whichever blocks pass INTERPRET_RUNNER, so a second service that
 * later receives it is held to the same rule.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const COMPOSE = fileURLToPath(new URL("../../deployment/compose.vm.yml", import.meta.url));
const EXAMPLE = fileURLToPath(new URL("../../deployment/vm.env.example", import.meta.url));

const VARIABLES = ["INTERPRET_FALLBACK_RUNNER", "INTERPRET_FALLBACK_MODEL", "INTERPRET_FALLBACK_TIMEOUT_MS"] as const;

/** `[name, block]` for each service in a compose file: two-space-indented keys under `services:`. */
function serviceBlocks(text: string): [string, string][] {
  const start = text.indexOf("\nservices:\n");
  assert.ok(start >= 0, "compose.vm.yml has a services: section");
  const body = text.slice(start + "\nservices:\n".length);
  const parts = body.split(/\n(?=  [a-z][a-z0-9_-]*:\n)/);
  return parts.map((part) => [part.trim().split("\n")[0]!.trim().replace(/:$/, ""), part] as [string, string]);
}

describe("AC-5: INTERPRET_FALLBACK_* reach every service that receives INTERPRET_RUNNER", () => {
  const services = serviceBlocks(readFileSync(COMPOSE, "utf8")).filter(([, block]) => /^\s+INTERPRET_RUNNER:/m.test(block));

  test("at least one service receives INTERPRET_RUNNER (the check below is not vacuous)", () => {
    assert.ok(services.length >= 1, "no service passes INTERPRET_RUNNER: this test would assert nothing");
  });

  for (const variable of VARIABLES) {
    test(`${variable} is passed, optionally and with an empty default, to each of them`, () => {
      for (const [name, block] of services) {
        assert.match(
          block,
          new RegExp(`^\\s+${variable}: \\$\\{${variable}:-\\}\\s*$`, "m"),
          `service ${name} receives INTERPRET_RUNNER but not ${variable} as an optional, empty-by-default value`,
        );
      }
    });
  }

  test("no fallback is a valid stack: none of them is required (`:?`)", () => {
    for (const [name, block] of services) {
      assert.doesNotMatch(block, /INTERPRET_FALLBACK_[A-Z_]+: \$\{[A-Z_]+:\?/, `service ${name} would refuse to start without a backup`);
    }
  });

  test("vm.env.example documents all three, with no value: no default names a model or a provider", () => {
    const example = readFileSync(EXAMPLE, "utf8");
    for (const variable of VARIABLES) {
      const line = example.split("\n").find((l) => l.startsWith(`${variable}=`));
      assert.ok(line, `vm.env.example does not list ${variable}`);
      const value = line.slice(variable.length + 1).split("#")[0]!.trim();
      assert.equal(value, "", `${variable} must ship empty, not name a model or a provider (got "${value}")`);
    }
  });
});
