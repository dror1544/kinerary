"""The VM's relay receives the document-extraction quota fallback.

compose.vm.yml lists the relay's environment by name, so a variable it does not list never reaches
the process. `EXTRACT_FALLBACK_*` (and the per-task `EXTRACT_INTAKE_FALLBACK_*` and
`EXTRACT_ITINERARY_FALLBACK_*`) were set in vm.env on the VM and silently inert: only the
JUDGE_FALLBACK_* family was passed through (owner decision, 2026-12-04).
"""
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
COMPOSE = ROOT / "control-plane" / "deployment" / "compose.vm.yml"
EXAMPLE = ROOT / "control-plane" / "deployment" / "vm.env.example"
MODEL_RUNNER = ROOT / "control-plane" / "api" / "src" / "model-runner.ts"

PREFIXES = ("EXTRACT", "EXTRACT_INTAKE", "EXTRACT_ITINERARY")
SUFFIXES = ("RUNNER", "MODEL", "TIMEOUT_MS")
WANTED = sorted(f"{p}_FALLBACK_{s}" for p in PREFIXES for s in SUFFIXES)


def relay_block(text: str) -> str:
    start = text.index("\n  relay:\n")
    nxt = re.search(r"\n  [a-z][a-z0-9-]*:\n", text[start + 1:])
    return text[start: start + 1 + nxt.start()] if nxt else text[start:]


class RelayExtractFallbackEnv(unittest.TestCase):
    def test_every_extract_fallback_variable_reaches_the_relay(self):
        block = relay_block(COMPOSE.read_text())
        self.assertEqual(len(WANTED), 9)
        missing = [v for v in WANTED if not re.search(rf"^\s+{v}: \$\{{{v}:-\}}$", block, re.M)]
        self.assertEqual(missing, [], "compose.vm.yml's relay does not pass these through (optional, `:-`)")

    def test_they_are_optional_never_required(self):
        # No fallback is a valid stack: `${VAR:?...}` would stop `up` for an unset one.
        self.assertNotRegex(relay_block(COMPOSE.read_text()), r"EXTRACT_[A-Z_]*FALLBACK_[A-Z_]+: \$\{[A-Z_]+:\?")

    def test_the_source_still_reads_the_binding_by_these_names(self):
        # Keeps the two ends honest: the source builds the names from a prefix, so check the shape it uses
        # and the documented spellings, not each full name.
        src = MODEL_RUNNER.read_text(errors="replace")
        for suffix in SUFFIXES:
            self.assertIn(f"_FALLBACK_{suffix}`", src, f"model-runner.ts no longer reads *_FALLBACK_{suffix}")
        for prefix in ("EXTRACT_INTAKE", "EXTRACT_ITINERARY"):
            self.assertIn(f"{prefix}_FALLBACK_RUNNER", src, f"{prefix}_FALLBACK_RUNNER is no longer documented/read")

    def test_vm_env_example_lists_them(self):
        example = EXAMPLE.read_text()
        for name in WANTED:
            self.assertRegex(example, rf"(?m)^{name}=", f"vm.env.example does not list {name}")


if __name__ == "__main__":
    unittest.main()
