"""scripts/risk-class-paths.sh and the per-PR side of
.github/workflows/regression-assessment.yml (owner's decision, 2026-12-06).

The model assessment moved from every PR to before a deploy. What stays per
PR is a path list with no model: a risk-class PR gets a label. These tests pin
the list, and pin that the per-PR job never reaches the model or a secret and
that the model runs only on the `regression-assessment` label.
"""
from __future__ import annotations

import re
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts" / "risk-class-paths.sh"
WORKFLOW = ROOT / ".github" / "workflows" / "regression-assessment.yml"


def run(paths: list[str]) -> subprocess.CompletedProcess:
    return subprocess.run(
        ["/bin/bash", str(SCRIPT)],
        input="\n".join(paths) + "\n",
        capture_output=True,
        text=True,
    )


class RiskClassPaths(unittest.TestCase):
    def test_flags_each_risk_class(self):
        for path in [
            "control-plane/db/migrations/20261206120000_example.sql",
            "shared/config-visibility.js",
            "server/server.js",
            "server/photo-strip.js",
            "server/control-plane-auth.js",
            "server/trip-mcp/oauth.js",
            "mcp/mcp.js",
            "control-plane/api/src/relay/connector.ts",
            "control-plane/api/src/owner-auth.ts",
            "control-plane/api/src/model-runner.ts",
        ]:
            with self.subTest(path=path):
                result = run([path])
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout.strip(), path)

    def test_prints_only_the_risky_paths_of_a_mixed_set(self):
        result = run(["docs/x.md", "trip-web/src/ChatDock.tsx", "shared/a.js"])
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout.strip().splitlines(), ["shared/a.js"])

    def test_ordinary_paths_are_not_flagged(self):
        result = run([
            "trip-web/src/ChatDock.tsx",
            "site/modern/index.html",
            "server/trip-chat.js",
            "docs/runbook.md",
            "control-plane/api/src/relay/connector.test.ts",
        ])
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stdout, "")

    def test_empty_input_is_not_risk_class(self):
        self.assertEqual(run([]).returncode, 1)


def _job(text: str, name: str) -> str:
    start = text.index(f"\n  {name}:\n")
    nxt = re.compile(r"^  [a-z][a-z-]*:\n", re.M).search(text, start + 2)
    return text[start:nxt.start() if nxt else len(text)]


class TheWorkflowRunsTheModelOnlyOnTheLabel(unittest.TestCase):
    def setUp(self):
        self.text = WORKFLOW.read_text()

    def test_issues_trigger_only_on_a_label(self):
        self.assertIn("  issues:\n    types: [labeled]\n", self.text)

    def test_assess_requires_our_label(self):
        assess = _job(self.text, "assess")
        cond = assess[assess.index("if: >-"):assess.index("steps:")]
        self.assertIn("github.event.action == 'labeled'", cond)
        self.assertIn("github.event.label.name == 'regression-assessment'", cond)
        self.assertNotIn("||\n      (github.event_name", cond)
        self.assertNotIn("author_association", cond)

    def test_risk_class_job_holds_no_secret_and_runs_no_model(self):
        job = _job(self.text, "risk-class")
        self.assertNotIn("secrets.", job)
        self.assertNotIn("claude", job.replace("risk-class", ""))
        self.assertIn("scripts/risk-class-paths.sh", job)
        # The path list comes from the base branch, not the PR's own tree.
        self.assertIn("ref: ${{ github.event.pull_request.base.sha }}", job)
        self.assertIn("persist-credentials: false", job)


if __name__ == "__main__":
    unittest.main()
