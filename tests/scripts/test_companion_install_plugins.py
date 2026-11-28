"""scripts/companion-install-host.sh: the session-reset plugin is enabled before the gateway starts (#493).

Spec: docs/specs/sprint-8/493-companion-session-reset.md, AC-1 to AC-4.

Hermes at the pinned revision stopped resetting a conversation on a timer; the
companion overlay still sets `session_reset`, so without the vendored plugin every
companion's conversation grows without bound and nothing says so. These tests run
the REAL install script in a sandboxed HOME and a sandboxed copy of the repo (so a
test can tamper with the vendored plugin), with a fake `hermes` that behaves the
way the pinned revision does for the three things that matter here:

  - `plugins enable <name>` needs the plugin directory in the profile and records it;
  - `plugins list --plain --no-bundled` reports `enabled` or `not enabled`;
  - `gateway start` writes a startup line to the profile's logs and, when the
    profile's config still declares a timed `session_reset` and the plugin is NOT
    enabled, Hermes' "is no longer applied" warning (gateway/run_startup.py).

`uname` is faked to Linux so the script takes the supervised start path (`hermes -p
<name> gateway start`) on any host: the launchd path cannot be run from a sandbox.
No Hermes install is needed.

Contract decision recorded here (the spec contradicts itself): the `WARN <CODE>
<profile> <detail>` lines go on stdout BEFORE the result line. The worker and the
rollout both read the LAST stdout line as the verdict, so the verdict stays last.
"""
from __future__ import annotations

import json
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
NAME = "sampletrip2027"
OTHER = "someotherprofile"
PLUGIN = "hermes-session-reset-policy"

FAKE_HERMES = r'''#!__PY__
import json, os, sys
from pathlib import Path
home = Path(os.environ["HOME"])
fake = home / "fake"
fake.mkdir(exist_ok=True)
args = sys.argv[1:]
profile = None
if args[:1] in (["-p"], ["--profile"]):
    profile, args = args[1], args[2:]
with open(fake / "calls.log", "a") as fh:
    fh.write(f"{profile or '-'} {' '.join(args)}\n")
pdir = home / ".hermes" / "profiles" / (profile or "none")
enabled_file = fake / f"enabled-{profile}"
is_enabled = enabled_file.exists()
mode = os.environ.get("FAKE_ENABLE", "ok")
logs = os.environ.get("FAKE_GATEWAY_LOGS", "normal")

if args[:2] == ["profile", "create"]:
    (home / ".hermes" / "profiles" / args[2]).mkdir(parents=True, exist_ok=True)
    sys.exit(0)
if args[:2] == ["plugins", "enable"]:
    if mode == "fail":
        print("Error: could not enable", file=sys.stderr); sys.exit(1)
    if not (pdir / "plugins" / args[2]).is_dir():
        print("Error: unknown plugin", file=sys.stderr); sys.exit(1)
    if mode != "silent":
        enabled_file.write_text(args[2])
    sys.exit(0)
if args[:2] == ["plugins", "list"]:
    if (pdir / "plugins" / "hermes-session-reset-policy").is_dir():
        print(("enabled    " if is_enabled else "not enabled") + "  user     0.2.0    hermes-session-reset-policy")
    sys.exit(0)
if args[:2] == ["gateway", "stop"]:
    sys.exit(0)
if args[:2] == ["gateway", "start"]:
    (fake / "enabled-at-start").write_text("1" if is_enabled else "0")
    if logs != "none":
        (pdir / "logs").mkdir(parents=True, exist_ok=True)
        with open(pdir / "logs" / "agent.log", "a") as fh:
            fh.write("2026-11-28 10:00:01,000 INFO gateway.run: Session storage: /x/sessions\n")
        warn = os.environ.get("FAKE_GATEWAY_WARNS") == "1"
        cfg = pdir / "config.yaml"
        declares = cfg.exists() and "session_reset" in cfg.read_text()
        if warn or (declares and not is_enabled):
            with open(pdir / "logs" / "errors.log", "a") as fh:
                fh.write(f"2026-11-28 10:00:01,100 WARNING gateway.run: Profile {profile}: session_reset.mode: both is "
                         "no longer applied: gateway conversations reset only on /new or /reset. To keep idle/daily "
                         "resets, run `hermes plugins install hermes-session-reset-policy`.\n")
    sys.exit(0)
sys.exit(0)
'''


def exe(path: Path, body: str) -> None:
    path.write_text(body)
    path.chmod(path.stat().st_mode | stat.S_IXUSR)


class Sandbox(unittest.TestCase):
    """A HOME, a fake hermes, and a private copy of the repo the script runs from."""

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name)
        self.home = root / "home"
        self.home.mkdir()
        self.bin = root / "bin"
        self.bin.mkdir()
        self.repo = root / "repo"
        shutil.copytree(REPO / "scripts", self.repo / "scripts", ignore=shutil.ignore_patterns("__pycache__", "node_modules"))
        shutil.copytree(REPO / "profile-templates/familytrip-companion",
                        self.repo / "profile-templates/familytrip-companion",
                        ignore=shutil.ignore_patterns("tests", "eval", "__pycache__"))
        shutil.copytree(REPO / ".agents/hermes-plugins/session-reset-policy",
                        self.repo / ".agents/hermes-plugins/session-reset-policy")
        self.script = self.repo / "scripts/companion-install-host.sh"
        exe(self.bin / "hermes", FAKE_HERMES.replace("__PY__", sys.executable))
        exe(self.bin / "uname", '#!/bin/sh\n[ "$1" = "-s" ] && echo Linux || echo Linux\n')
        (self.bin / "python3").symlink_to(sys.executable)  # PyYAML for the overlay merge
        self.profile = self.home / ".hermes/profiles" / NAME
        self.handoff = json.loads((REPO / "profile-templates/familytrip-companion/example.handoff.json").read_text())
        self.handoff["profile"]["name"] = NAME

    def run_install(self, request: dict | None = None, **env: str) -> subprocess.CompletedProcess:
        full = {"HOME": str(self.home), "PATH": f"{self.bin}:/usr/bin:/bin",
                "KINERARY_ARCHITECTURE_PROFILE": str(self.home / "none.json"),
                "KINERARY_GATEWAY_LOG_WAIT": "2", **env}
        return subprocess.run(["bash", str(self.script)], input=json.dumps(request or self.handoff),
                              capture_output=True, text=True, env=full, timeout=120)

    def existing_profile(self, name: str = NAME, declares_reset: bool = True) -> Path:
        p = self.home / ".hermes/profiles" / name
        p.mkdir(parents=True)
        if declares_reset:
            (p / "config.yaml").write_text("session_reset:\n  mode: both\n  at_hour: 4\n  idle_minutes: 1440\n  notify: false\n")
        return p

    def calls(self) -> list[str]:
        f = self.home / "fake/calls.log"
        return f.read_text().splitlines() if f.exists() else []

    def stdout_lines(self, result: subprocess.CompletedProcess) -> list[str]:
        return [ln for ln in result.stdout.splitlines() if ln.strip()]


class PluginIsEnabledBeforeTheGatewayStarts(Sandbox):
    def test_ac1_a_fresh_install_has_the_plugin_enabled_before_start_gateway(self) -> None:
        result = self.run_install()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.stdout_lines(result), [f"INSTALLED {NAME}"], "a clean install prints only its verdict")
        calls = self.calls()
        enable = next(i for i, c in enumerate(calls) if c == f"{NAME} plugins enable {PLUGIN}")
        start = next(i for i, c in enumerate(calls) if c == f"{NAME} gateway start")
        self.assertLess(enable, start, "the gateway reads its plugin set at boot: enable first")
        self.assertEqual((self.home / "fake/enabled-at-start").read_text(), "1")
        # The plugin is the vendored one, in this profile's own plugin directory.
        installed = self.profile / "plugins" / PLUGIN
        for name in ("__init__.py", "plugin.yaml", "LICENSE"):
            self.assertEqual((installed / name).read_bytes(),
                             (REPO / ".agents/hermes-plugins/session-reset-policy" / name).read_bytes())
        self.assertFalse((installed / "PIN").exists(), "only what runs is copied")

    def test_ac1_the_gateways_own_log_from_this_start_has_no_retirement_line(self) -> None:
        result = self.run_install()
        errors = self.profile / "logs/errors.log"
        self.assertTrue(not errors.exists() or "is no longer applied" not in errors.read_text())
        self.assertNotIn("WARN", result.stdout)
        # The same fake hermes WOULD have logged it had the plugin not been enabled: this is what the assertion above guards.
        self.assertEqual((self.home / "fake/enabled-at-start").read_text(), "1")

    def test_ac2_an_already_present_profile_gets_it_on_a_refresh_and_a_second_run_changes_nothing(self) -> None:
        self.existing_profile()
        first = self.run_install()
        self.assertEqual(first.returncode, 0, first.stderr)
        self.assertEqual(self.stdout_lines(first), [f"ALREADY_PRESENT {NAME}"])
        self.assertEqual((self.home / "fake/enabled-at-start").read_text(), "1", "and the gateway was restarted after")
        before = {p.name: p.read_bytes() for p in (self.profile / "plugins" / PLUGIN).iterdir()}
        second = self.run_install()
        self.assertEqual(second.returncode, 0, second.stderr)
        self.assertEqual(self.stdout_lines(second), [f"ALREADY_PRESENT {NAME}"])
        after = {p.name: p.read_bytes() for p in (self.profile / "plugins" / PLUGIN).iterdir()}
        self.assertEqual(before, after)
        self.assertEqual(self.calls().count(f"{NAME} plugins enable {PLUGIN}"), 2, "enabling again is a no-op to Hermes")

    def test_it_never_touches_another_profile(self) -> None:
        other = self.existing_profile(OTHER)
        (other / "sentinel").write_text("untouched")
        self.existing_profile()
        self.run_install()
        self.assertEqual(sorted(p.name for p in other.iterdir()), ["config.yaml", "sentinel"])
        self.assertTrue(all(c.startswith(f"{NAME} ") or c.startswith("- ") for c in self.calls()), self.calls())


class AFailedEnableWarnsAndTheInstallCarriesOn(Sandbox):
    """AC-3. The plugin is vendored, so there is no network case: the reasons are the ones a vendored install can have."""

    def assert_warned(self, result: subprocess.CompletedProcess, code: str, verdict: str) -> None:
        self.assertEqual(result.returncode, 0, result.stderr)
        lines = self.stdout_lines(result)
        self.assertEqual(lines[-1], f"{verdict} {NAME}", "the verdict stays the LAST line: the worker reads it")
        warns = [ln for ln in lines[:-1] if ln.startswith("WARN ")]
        self.assertEqual(warns[0], f"WARN SESSION_RESET_INACTIVE {NAME} {code}")
        self.assertIn("session_reset", result.stderr.lower())

    def test_ac3_hermes_exits_non_zero(self) -> None:
        self.existing_profile()
        self.assert_warned(self.run_install(FAKE_ENABLE="fail"), "enable_failed", "ALREADY_PRESENT")

    def test_ac3_hermes_says_yes_and_does_not_list_it_enabled(self) -> None:
        self.existing_profile()
        self.assert_warned(self.run_install(FAKE_ENABLE="silent"), "not_enabled", "ALREADY_PRESENT")

    def test_ac3_a_vendored_file_differs_from_the_pin(self) -> None:
        self.existing_profile()
        init = self.repo / ".agents/hermes-plugins/session-reset-policy/__init__.py"
        init.write_text(init.read_text() + "\n# tampered\n")
        result = self.run_install()
        self.assert_warned(result, "digest_mismatch", "ALREADY_PRESENT")
        self.assertFalse((self.profile / "plugins" / PLUGIN).exists(), "unreviewed code is never copied")
        self.assertNotIn(f"{NAME} plugins enable {PLUGIN}", self.calls())

    def test_ac3_the_vendored_plugin_is_missing(self) -> None:
        self.existing_profile()
        shutil.rmtree(self.repo / ".agents/hermes-plugins/session-reset-policy")
        self.assert_warned(self.run_install(), "source_missing", "ALREADY_PRESENT")

    def test_ac3_a_fresh_install_that_cannot_enable_still_installs(self) -> None:
        result = self.run_install(FAKE_ENABLE="fail")
        self.assert_warned(result, "enable_failed", "INSTALLED")
        self.assertTrue(self.profile.is_dir())

    def test_ac3_the_gateway_log_then_says_so_too(self) -> None:
        """No plugin enabled, so Hermes itself logs the retirement line: the runtime check reports the key."""
        self.existing_profile()
        result = self.run_install(FAKE_ENABLE="fail")
        warns = [ln for ln in self.stdout_lines(result) if ln.startswith("WARN ")]
        self.assertEqual(warns, [f"WARN SESSION_RESET_INACTIVE {NAME} enable_failed",
                                 f"WARN CONFIG_KEY_IGNORED {NAME} session_reset.mode"])


class TheRuntimeCheckReadsTheGatewaysOwnLogFromThisStart(Sandbox):
    """AC-4."""

    STALE = ("2026-11-27 04:00:00,000 WARNING gateway.run: Profile x: session_reset.mode: both is no longer "
             "applied: gateway conversations reset only on /new or /reset.\n")

    def test_ac4_a_line_from_before_this_start_is_not_counted(self) -> None:
        profile = self.existing_profile()
        (profile / "logs").mkdir()
        for name in ("errors.log", "gateway.error.log", "gateway.log", "agent.log"):
            (profile / "logs" / name).write_text(self.STALE)
        result = self.run_install()
        self.assertEqual(self.stdout_lines(result), [f"ALREADY_PRESENT {NAME}"])

    def test_ac4_a_line_written_after_this_start_is_reported_with_the_hermes_line_quoted(self) -> None:
        profile = self.existing_profile()
        (profile / "logs").mkdir()
        (profile / "logs/errors.log").write_text(self.STALE)
        result = self.run_install(FAKE_GATEWAY_WARNS="1")
        self.assertEqual(self.stdout_lines(result), [f"WARN CONFIG_KEY_IGNORED {NAME} session_reset.mode", f"ALREADY_PRESENT {NAME}"])
        self.assertIn("is no longer applied", result.stderr, "the Hermes line is quoted for the operator")
        self.assertNotIn("2026-11-27", result.stderr, "and it is the new one, not the old one")

    def test_a_gateway_that_wrote_no_startup_log_is_called_unverified_not_clean(self) -> None:
        """Scanning before the gateway has logged anything would pass vacuously. It must say it did not look."""
        self.existing_profile()
        result = self.run_install(FAKE_GATEWAY_LOGS="none")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.stdout_lines(result), [f"ALREADY_PRESENT {NAME}"], "the verdict line is unchanged")
        self.assertRegex(result.stderr, r"(?i)unverified|could not read")

    def test_the_check_does_not_run_when_the_gateway_was_not_started(self) -> None:
        self.existing_profile()
        exe(self.bin / "hermes", FAKE_HERMES.replace("__PY__", sys.executable).replace(
            'if args[:2] == ["gateway", "start"]:', 'if args[:2] == ["gateway", "start"]:\n    sys.exit(1)'))
        result = self.run_install()
        self.assertEqual(self.stdout_lines(result), [f"ALREADY_PRESENT {NAME}"])
        self.assertIn("NOT RUNNING", result.stderr)

    def test_the_stem_it_looks_for_is_the_one_the_fixture_captures(self) -> None:
        stems = (REPO / "profile-templates/familytrip-companion/hermes-notice-stems.txt").read_text()
        self.assertRegex(stems, r"(?m)^ignored\tis no longer applied$")
        self.assertRegex(stems, r"(?m)^started\tSession storage:$")


class RerenderEnablesItToo(Sandbox):
    """The rollout's companion step is `companion_profile_rerender`, then the prompt refresh restarts the gateway.
    Neither is an install, so the plugin has to be enabled on this path or a rollout never reaches a live companion.
    A re-render never starts or stops a gateway itself: the refresh that follows it does."""

    RELEASE = {"id": "rls_abc12345", "commit": "c" * 40}

    def setUp(self) -> None:
        super().setUp()
        self.tree = Path(self.tmp.name) / "tree"
        shutil.copytree(REPO / "profile-templates/familytrip-companion", self.tree / "profile-templates/familytrip-companion",
                        ignore=shutil.ignore_patterns("tests", "eval", "__pycache__"))
        first = self.run_install()
        self.assertEqual(self.stdout_lines(first), [f"INSTALLED {NAME}"], first.stderr)
        # A companion that was installed before the plugin existed: no plugin directory, nothing enabled.
        shutil.rmtree(self.profile / "plugins")
        (self.home / "fake" / f"enabled-{NAME}").unlink()
        (self.home / "fake/calls.log").unlink()

    def rerender(self, mode: str) -> subprocess.CompletedProcess:
        request = {"record_type": "companion_profile_rerender", "schema_version": 1, "profile": {"name": NAME},
                   "handoff": self.handoff, "mode": mode, "allow_edited": False, "release": dict(self.RELEASE)}
        return self.run_install(request, KINERARY_RELEASE_TREE=str(self.tree))

    def test_apply_enables_the_plugin_and_does_not_touch_the_gateway(self) -> None:
        result = self.rerender("apply")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.stdout_lines(result)[-1], f"RERENDER {NAME} unchanged" if "unchanged" in result.stdout else f"RERENDER {NAME} applied")
        self.assertTrue((self.profile / "plugins" / PLUGIN / "__init__.py").is_file())
        self.assertIn(f"{NAME} plugins enable {PLUGIN}", self.calls())
        self.assertEqual([c for c in self.calls() if "gateway" in c], [])
        self.assertEqual([ln for ln in self.stdout_lines(result) if ln.startswith("WARN")], [])

    def test_check_is_read_only(self) -> None:
        result = self.rerender("check")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse((self.profile / "plugins").exists())
        self.assertEqual([c for c in self.calls() if "plugins enable" in c], [])

    def test_a_failed_enable_warns_before_the_verdict_and_the_verdict_stays_last(self) -> None:
        request = {"record_type": "companion_profile_rerender", "schema_version": 1, "profile": {"name": NAME},
                   "handoff": self.handoff, "mode": "apply", "allow_edited": False, "release": dict(self.RELEASE)}
        result = self.run_install(request, KINERARY_RELEASE_TREE=str(self.tree), FAKE_ENABLE="fail")
        self.assertEqual(result.returncode, 0, result.stderr)
        lines = self.stdout_lines(result)
        self.assertEqual(lines[0], f"WARN SESSION_RESET_INACTIVE {NAME} enable_failed")
        self.assertRegex(lines[-1], rf"^RERENDER {NAME} (applied|unchanged)$")


if __name__ == "__main__":
    unittest.main()
