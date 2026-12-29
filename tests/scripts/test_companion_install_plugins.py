"""scripts/companion-install-host.sh: the session-reset plugin is enabled before the gateway starts (#493).

Spec: docs/specs/sprint-8/493-companion-session-reset.md, AC-1 to AC-4.

Hermes at the pinned revision stopped resetting a conversation on a timer; the
companion overlay still sets `session_reset`, so without the vendored plugin every
companion's conversation grows without bound and nothing says so. These tests run
the REAL install script in a sandboxed HOME and a sandboxed copy of the repo (so a
test can tamper with the vendored plugin), with a fake `hermes` that behaves the
way the pinned revision does for the three things that matter here:

  - `plugins list --plain --no-bundled` reports `enabled` or `not enabled`, from the
    profile's config.yaml `plugins.enabled` and the plugin directory, as Hermes does;
  - `plugins enable` / `plugins disable` run Hermes's dependency resolver, which at the
    pinned revision COMMITS a rebuilt dependency environment for every profile (on the
    VM on 2026-11-28 it had no `mcp`, and every companion lost its trip tools). The fake
    records that as `fake/pm-synced`; the installer must never call either;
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

sys.path.insert(0, str(Path(__file__).resolve().parent))
import trusted_python  # noqa: E402  (the interpreter the host script agrees to run, for PyYAML)

REPO = Path(__file__).resolve().parents[2]
NAME = "sampletrip2027"
OTHER = "someotherprofile"
PLUGIN = "hermes-session-reset-policy"

FAKE_HERMES = r'''#!__PY__
import json, os, sys
from pathlib import Path
import yaml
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
def config_enabled():
    try:
        cfg = yaml.safe_load((pdir / "config.yaml").read_text()) or {}
    except (FileNotFoundError, yaml.YAMLError):
        return False
    plugins = cfg.get("plugins") if isinstance(cfg, dict) else None
    return isinstance(plugins, dict) and "hermes-session-reset-policy" in (plugins.get("enabled") or [])
is_enabled = config_enabled() and (pdir / "plugins" / "hermes-session-reset-policy").is_dir()
mode = os.environ.get("FAKE_LIST", "ok")
logs = os.environ.get("FAKE_GATEWAY_LOGS", "normal")

if args[:2] == ["profile", "create"]:
    (home / ".hermes" / "profiles" / args[2]).mkdir(parents=True, exist_ok=True)
    sys.exit(0)
if args[:1] == ["plugins"] and args[1:2] in (["enable"], ["disable"]):
    (fake / "pm-synced").write_text(" ".join(args))
    sys.exit(0)
if args[:2] == ["plugins", "list"]:
    if (pdir / "plugins" / "hermes-session-reset-policy").is_dir():
        shown = is_enabled and mode != "never"
        print(("enabled    " if shown else "not enabled") + "  user     0.2.0    hermes-session-reset-policy")
    sys.exit(0)
if args[:2] == ["gateway", "stop"]:
    sys.exit(0)
if args[:2] == ["gateway", "start"]:
    (fake / "enabled-at-start").write_text("1" if is_enabled else "0")
    if logs != "none":
        (pdir / "logs").mkdir(parents=True, exist_ok=True)
        with open(pdir / "logs" / "agent.log", "a") as fh:
            fh.write("2026-11-28 10:00:01,000 INFO gateway.run: Session storage: /x/sessions\n")
        # What the private-conversation guard logs when its register() ran (its __init__.py): the installer reads it back from
        # agent.log, as the whole line Hermes' format makes of it. Hermes loads plugins while the command line starts, before the
        # gateway opens gateway.log, so a real gateway's line is in agent.log alone (tests/scripts/test_private_guard_real_gateway.py
        # starts one and shows it; this stand-in only has to put it where the real one does). FAKE_GUARD:
        #   armed (default)  the real line, in agent.log
        #   silent           enabled but never loaded: no line
        #   stale            an older copy armed
        #   gateway_only     the line in gateway.log and not in agent.log: nothing Hermes does, and not what the installer reads
        #   quoted           a line of another logger that quotes the words
        #   warning          the plugin's logger, level WARNING
        #   other_logger     the same message from some other logger
        #   line             FAKE_GUARD_LINE verbatim
        guard, guard_dir = "hermes-private-conversation-guard", pdir / "plugins" / "hermes-private-conversation-guard"
        try:
            guard_on = guard in (((yaml.safe_load((pdir / "config.yaml").read_text()) or {}).get("plugins") or {}).get("enabled") or [])
        except (FileNotFoundError, yaml.YAMLError, AttributeError):
            guard_on = False
        guard_mode = os.environ.get("FAKE_GUARD", "armed")
        if guard_on and guard_dir.is_dir() and guard_mode != "silent":
            import re
            version = re.search(r"(?m)^version:\s*(\S+)", (guard_dir / "plugin.yaml").read_text()).group(1)
            if guard_mode == "stale":
                version = "1.0.0"
            message = f"private-conversation-guard v{version} armed (pre_tool_call, transform_tool_result)"
            logger = "hermes_plugins." + guard.replace("-", "_")
            line = {"quoted": f'2026-11-28 10:00:01,500 INFO gateway.run: inbound message: "{message}"',
                    "warning": f"2026-11-28 10:00:01,500 WARNING {logger}: {message}",
                    "other_logger": f"2026-11-28 10:00:01,500 INFO hermes_cli.plugins: {message}",
                    "line": os.environ.get("FAKE_GUARD_LINE", "")}.get(guard_mode, f"2026-11-28 10:00:01,500 INFO {logger}: {message}")
            with open(pdir / "logs" / ("gateway.log" if guard_mode == "gateway_only" else "agent.log"), "a") as gh:
                gh.write(line + "\n")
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
        self.trust_env = trusted_python.install(self.home)
        self.bin = root / "bin"
        self.bin.mkdir()
        self.repo = root / "repo"
        shutil.copytree(REPO / "scripts", self.repo / "scripts", ignore=shutil.ignore_patterns("__pycache__", "node_modules"))
        shutil.copytree(REPO / "profile-templates/familytrip-companion",
                        self.repo / "profile-templates/familytrip-companion",
                        ignore=shutil.ignore_patterns("tests", "eval", "__pycache__"))
        shutil.copytree(REPO / ".agents/hermes-plugins/session-reset-policy",
                        self.repo / ".agents/hermes-plugins/session-reset-policy")
        # This file is about the session-reset plugin alone, and its fake hermes knows only that one. The shipped list
        # names more plugins (the private-conversation guard); the guard's own install is in
        # test_private_conversation_guard.py, against the same installer.
        (self.repo / "profile-templates/familytrip-companion/hermes-plugins.txt").write_text(PLUGIN + "\n")
        self.script = self.repo / "scripts/companion-install-host.sh"
        exe(self.bin / "hermes", FAKE_HERMES.replace("__PY__", sys.executable))
        exe(self.bin / "uname", '#!/bin/sh\n[ "$1" = "-s" ] && echo Linux || echo Linux\n')
        (self.bin / "python3").symlink_to(sys.executable)  # PyYAML for the overlay merge
        self.profile = self.home / ".hermes/profiles" / NAME
        self.handoff = json.loads((REPO / "profile-templates/familytrip-companion/example.handoff.json").read_text())
        self.handoff["profile"]["name"] = NAME

    def run_install(self, request: dict | None = None, **env: str) -> subprocess.CompletedProcess:
        full = {**self.trust_env, "HOME": str(self.home), "PATH": f"{self.bin}:/usr/bin:/bin",
                "KINERARY_ARCHITECTURE_PROFILE": str(self.home / "none.json"),
                "KINERARY_GATEWAY_LOG_WAIT": "2", **env}
        done = subprocess.run(["bash", str(self.script)], input=json.dumps(request or self.handoff),
                              capture_output=True, text=True, env=full, timeout=120)
        if self.LIST_OMITS_THE_GUARD:
            # This file's list names the session-reset plugin alone (above), so the installer rightly says the guard is not listed.
            # That one line is the guard's, and is tested where the guard is (test_private_conversation_guard.py); here it is set aside.
            lines = done.stdout.splitlines(keepends=True)
            done.stdout = "".join(ln for ln in lines if ln.strip() != f"WARN PRIVATE_GUARD_INACTIVE {NAME} not_listed")
        return done

    def existing_profile(self, name: str = NAME, declares_reset: bool = True) -> Path:
        p = self.home / ".hermes/profiles" / name
        p.mkdir(parents=True)
        if declares_reset:
            (p / "config.yaml").write_text("session_reset:\n  mode: both\n  at_hour: 4\n  idle_minutes: 1440\n  notify: false\n")
        return p

    def break_config(self, profile: Path | None = None) -> None:
        """A config.yaml that does not parse: the installer must leave it alone and warn."""
        (profile or self.profile).mkdir(parents=True, exist_ok=True)
        ((profile or self.profile) / "config.yaml").write_text("session_reset: [mode: both\n")

    def enabled_in_config(self) -> list:
        import yaml
        cfg = yaml.safe_load((self.profile / "config.yaml").read_text()) or {}
        return (cfg.get("plugins") or {}).get("enabled") or []

    def assert_resolver_never_ran(self) -> None:
        self.assertFalse((self.home / "fake/pm-synced").exists(),
                         "`hermes plugins enable|disable` commits a dependency environment for every profile")
        self.assertEqual([c for c in self.calls() if " plugins enable" in c or " plugins disable" in c], [])

    def calls(self) -> list[str]:
        f = self.home / "fake/calls.log"
        return f.read_text().splitlines() if f.exists() else []

    LIST_OMITS_THE_GUARD = True

    def stdout_lines(self, result: subprocess.CompletedProcess) -> list[str]:
        return [ln for ln in result.stdout.splitlines() if ln.strip()]


class PluginIsEnabledBeforeTheGatewayStarts(Sandbox):
    def test_ac1_a_fresh_install_has_the_plugin_enabled_before_start_gateway(self) -> None:
        result = self.run_install()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.stdout_lines(result), [f"INSTALLED {NAME}"], "a clean install prints only its verdict")
        self.assertEqual(self.enabled_in_config(), [PLUGIN])
        self.assertEqual((self.home / "fake/enabled-at-start").read_text(), "1",
                         "the gateway reads its plugin set at boot: it is recorded before the start")
        self.assert_resolver_never_ran()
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
        self.assertEqual(self.enabled_in_config(), [PLUGIN], "recording it again does not list it twice")
        self.assert_resolver_never_ran()

    def test_a_profile_that_had_it_disabled_gets_it_enabled_and_keeps_its_other_keys(self) -> None:
        p = self.existing_profile()
        (p / "config.yaml").write_text("session_reset:\n  mode: both\nplugins:\n  enabled: [other-plugin]\n"
                                       f"  disabled: [{PLUGIN}, third]\nmodel:\n  default: m1\n")
        self.assertEqual(self.run_install().returncode, 0)
        import yaml
        cfg = yaml.safe_load((p / "config.yaml").read_text())
        self.assertEqual(cfg["plugins"], {"enabled": ["other-plugin", PLUGIN], "disabled": ["third"]})
        self.assertEqual(cfg["model"]["default"], "m1")
        self.assertEqual(cfg["session_reset"]["mode"], "both")
        self.assert_resolver_never_ran()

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

    def test_ac3_a_config_that_does_not_parse_is_left_alone(self) -> None:
        self.break_config()
        before = (self.profile / "config.yaml").read_bytes()
        self.assert_warned(self.run_install(), "enable_failed", "ALREADY_PRESENT")
        self.assertEqual((self.profile / "config.yaml").read_bytes(), before)
        self.assert_resolver_never_ran()

    def test_ac3_hermes_does_not_list_it_enabled(self) -> None:
        self.existing_profile()
        self.assert_warned(self.run_install(FAKE_LIST="never"), "not_enabled", "ALREADY_PRESENT")

    def test_ac3_a_vendored_file_differs_from_the_pin(self) -> None:
        self.existing_profile()
        init = self.repo / ".agents/hermes-plugins/session-reset-policy/__init__.py"
        init.write_text(init.read_text() + "\n# tampered\n")
        result = self.run_install()
        self.assert_warned(result, "digest_mismatch", "ALREADY_PRESENT")
        self.assertFalse((self.profile / "plugins" / PLUGIN).exists(), "unreviewed code is never copied")
        self.assertNotIn(PLUGIN, (self.profile / "config.yaml").read_text())

    def test_ac3_the_vendored_plugin_is_missing(self) -> None:
        self.existing_profile()
        shutil.rmtree(self.repo / ".agents/hermes-plugins/session-reset-policy")
        self.assert_warned(self.run_install(), "source_missing", "ALREADY_PRESENT")

    def test_ac3_a_fresh_install_that_cannot_confirm_it_still_installs(self) -> None:
        result = self.run_install(FAKE_LIST="never")
        self.assert_warned(result, "not_enabled", "INSTALLED")
        self.assertTrue(self.profile.is_dir())

    def test_ac3_the_gateway_log_then_says_so_too(self) -> None:
        """No plugin enabled, so Hermes itself logs the retirement line: the runtime check reports the key."""
        self.existing_profile()
        self.break_config()
        result = self.run_install(FAKE_GATEWAY_WARNS="1")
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
        import yaml
        cfg = yaml.safe_load((self.profile / "config.yaml").read_text())
        cfg.pop("plugins", None)
        (self.profile / "config.yaml").write_text(yaml.safe_dump(cfg, sort_keys=False))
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
        self.assertEqual(self.enabled_in_config(), [PLUGIN])
        self.assert_resolver_never_ran()
        self.assertEqual([c for c in self.calls() if "gateway" in c], [])
        self.assertEqual([ln for ln in self.stdout_lines(result) if ln.startswith("WARN")], [])

    def test_check_is_read_only(self) -> None:
        result = self.rerender("check")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse((self.profile / "plugins").exists())
        self.assertNotIn(PLUGIN, (self.profile / "config.yaml").read_text())
        self.assert_resolver_never_ran()

    def test_a_failed_enable_warns_before_the_verdict_and_the_verdict_stays_last(self) -> None:
        request = {"record_type": "companion_profile_rerender", "schema_version": 1, "profile": {"name": NAME},
                   "handoff": self.handoff, "mode": "apply", "allow_edited": False, "release": dict(self.RELEASE)}
        self.break_config()
        result = self.run_install(request, KINERARY_RELEASE_TREE=str(self.tree))
        self.assertEqual(result.returncode, 0, result.stderr)
        lines = self.stdout_lines(result)
        self.assertEqual(lines[0], f"WARN SESSION_RESET_INACTIVE {NAME} enable_failed")
        self.assertRegex(lines[-1], rf"^RERENDER {NAME} (applied|unchanged)$")


if __name__ == "__main__":
    unittest.main()
