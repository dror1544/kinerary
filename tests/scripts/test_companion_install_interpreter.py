"""Security finding 2026-11-28: the install host never runs a python a companion could have written.

The VM host user that runs scripts/companion-install-host.sh and the Hermes container share a uid, and ~/.hermes is the
data directory companions can write. `find_yaml_python` used to run `~/.hermes/hermes-agent/venv/bin/python3` first,
then whatever `python3` a PATH beginning with ~/.local/bin found, on every install: a companion able to create either
file got code execution as the host user (docker group, root-equivalent) at the next install.

Now a python runs only when root (or a uid this script's OWN environment names) owns every component of its path and
nothing in it is writable by a group or by others, never one under ~/.hermes, and always with -I.

  * the checker, on its own, over every way a path can fail (extracted from the script, so what is tested is what runs);
  * the whole script, with a canary planted at each place a python used to be found: no canary ever runs.
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_companion_install_verdict as verdict  # noqa: E402  (sandbox base only; not collected twice)

REPO = verdict.REPO
SCRIPT = verdict.SCRIPT
NAME = verdict.NAME

TOPOLOGY = """\
version: 1
name: italy-2026
proxmox:
  node: proxmox
  vmid: '104'
  lxc:
    name: trip-italy-2026
    ipv4: 192.168.0.61/24
npm:
  hostname: italy-2026.example.test
  forward_host: 192.168.0.61
  forward_port: 8080
"""


def checker_source() -> str:
    match = re.search(r"<<'PYTRUST'\n(.*?)\nPYTRUST\n", SCRIPT.read_text(), re.S)
    assert match, "the interpreter check is not in the script"
    return match.group(1)


class TheCheck(unittest.TestCase):
    """`interpreter_check.py <home> <trusted uids> <candidate>`: prints OK, or one closed reason and exits 1."""

    def setUp(self) -> None:
        import tempfile
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(os.path.realpath(self.tmp.name))
        self.home = self.root / "home"
        self.home.mkdir()
        self.checker = self.root / "interpreter_check.py"
        self.checker.write_text(checker_source())
        self.uid = str(os.getuid())

    def check(self, candidate: object, uids: str | None = None) -> str:
        uids = self.uid if uids is None else uids
        done = subprocess.run([sys.executable, "-I", str(self.checker), str(self.home), uids, str(candidate)],
                              capture_output=True, text=True, timeout=30)
        verdict_line = done.stdout.strip()
        self.assertEqual(done.returncode, 0 if verdict_line == "OK" else 1, done.stderr)
        return verdict_line

    def python_in(self, directory: Path, mode: int = 0o755, name: str = "python3") -> Path:
        directory.mkdir(parents=True, exist_ok=True)
        path = directory / name
        path.write_text("#!/bin/sh\nexit 0\n")
        path.chmod(mode)
        return path

    def test_a_python_whose_whole_path_is_trusted_is_accepted(self) -> None:
        directory = self.root / "trusted"
        directory.mkdir()
        directory.chmod(0o755)
        self.assertEqual(self.check(self.python_in(directory)), "OK")

    def test_a_file_a_group_or_others_can_write_is_refused(self) -> None:
        directory = self.root / "t"
        directory.mkdir()
        directory.chmod(0o755)
        for mode in (0o775, 0o757, 0o777, 0o722):
            with self.subTest(mode=oct(mode)):
                self.assertEqual(self.check(self.python_in(directory, mode, f"p{mode:o}")), "writable_by_group_or_others")

    def test_a_directory_a_group_or_others_can_write_is_refused_wherever_it_is_in_the_path(self) -> None:
        for mode in (0o775, 0o757, 0o777):
            with self.subTest(mode=oct(mode)):
                outer = self.root / f"outer{mode:o}"
                inner = outer / "inner"
                inner.mkdir(parents=True)
                inner.chmod(0o755)
                self.python_in(inner)
                outer.chmod(mode)
                self.assertEqual(self.check(inner / "python3"), "writable_by_group_or_others")
                outer.chmod(0o755)

    def test_a_sticky_directory_is_accepted_only_when_the_next_component_is_trusted(self) -> None:
        sticky = self.root / "sticky"
        sticky.mkdir()
        sticky.chmod(0o1777)
        mine = sticky / "mine"
        self.python_in(mine)
        mine.chmod(0o755)
        self.assertEqual(self.check(mine / "python3"), "OK")
        # the same tree, but nobody this check trusts owns what is in the sticky directory
        self.assertEqual(self.check(mine / "python3", uids="0"), "owner_not_trusted" if os.getuid() != 0 else "OK")

    @unittest.skipIf(os.getuid() == 0, "root owns everything: ownership cannot be told apart")
    def test_what_root_does_not_own_is_refused_unless_the_environment_names_the_owner(self) -> None:
        directory = self.root / "mine"
        directory.mkdir()
        directory.chmod(0o755)
        python = self.python_in(directory)
        self.assertEqual(self.check(python, uids=""), "owner_not_trusted")
        self.assertEqual(self.check(python, uids="0"), "owner_not_trusted")
        self.assertEqual(self.check(python, uids=f"0,{self.uid}"), "OK")

    def test_nothing_under_the_hermes_data_dir_runs_whoever_owns_it(self) -> None:
        # The venv path the script used to run FIRST, with its owner (this uid, the shared one on the VM) trusted.
        for rel in (".hermes/hermes-agent/venv/bin", ".hermes/profiles/x/bin", ".hermes"):
            with self.subTest(rel=rel):
                directory = self.home / rel
                python = self.python_in(directory)
                for d in (self.home, self.home / ".hermes", directory):
                    d.chmod(0o755)
                self.assertEqual(self.check(python), "under_the_hermes_data_dir")

    def test_a_symlink_that_leads_into_the_hermes_data_dir_is_refused_and_so_is_one_through_a_directory_link(self) -> None:
        target = self.python_in(self.home / ".hermes/hermes-agent/venv/bin")
        good = self.root / "good"
        good.mkdir()
        good.chmod(0o755)
        link = good / "python3"
        link.symlink_to(target)
        self.assertEqual(self.check(link), "under_the_hermes_data_dir")
        dirlink = self.root / "dirlink"
        dirlink.symlink_to(target.parent)
        self.assertEqual(self.check(dirlink / "python3"), "under_the_hermes_data_dir")

    def test_a_symlink_to_a_trusted_python_is_followed_and_judged_by_where_it_lands(self) -> None:
        trusted = self.root / "trusted"
        trusted.mkdir()
        trusted.chmod(0o755)
        python = self.python_in(trusted)
        link = trusted / "python"
        link.symlink_to(python)
        self.assertEqual(self.check(link), "OK")
        open_dir = self.root / "open"
        open_dir.mkdir()
        open_dir.chmod(0o755)
        shared = open_dir / "python3"
        shared.symlink_to(python)
        open_dir.chmod(0o777)
        self.assertEqual(self.check(shared), "writable_by_group_or_others", "a link in a directory others can write can be replaced")
        open_dir.chmod(0o755)

    def test_anything_that_is_not_a_normalised_absolute_path_to_an_executable_file_is_refused(self) -> None:
        directory = self.root / "t"
        directory.mkdir()
        directory.chmod(0o755)
        python = self.python_in(directory)
        self.assertEqual(self.check("python3"), "not_a_normalised_absolute_path")
        self.assertEqual(self.check(f"{directory}/../t/python3"), "not_a_normalised_absolute_path")
        self.assertEqual(self.check(f"{directory}//python3"), "not_a_normalised_absolute_path")
        self.assertEqual(self.check(directory), "not_an_executable_file")
        python.chmod(0o644)
        self.assertEqual(self.check(python), "not_an_executable_file")
        self.assertEqual(self.check(directory / "missing"), "unreadable")

    def test_a_trusted_uid_list_that_is_not_digits_and_commas_refuses_everything(self) -> None:
        directory = self.root / "t"
        directory.mkdir()
        directory.chmod(0o755)
        python = self.python_in(directory)
        for uids in ("abc", "0;1", "1,,2", "-1", f"{self.uid},", " 0"):
            with self.subTest(uids=uids):
                self.assertEqual(self.check(python, uids=uids), "bad_trusted_uids")


class TheWholeScript(verdict.Sandbox):
    """Canaries where a python used to be found. Each writes a line to canary.log and then behaves as a python with
    PyYAML, so a script that runs one still works: only the log shows it. None may ever run."""

    def setUp(self) -> None:
        super().setUp()
        self.canary_log = self.home / "canary.log"
        body = f'#!/bin/sh\necho "ran: $0" >> "{self.canary_log}"\nexec "{sys.executable}" "$@"\n'
        self.canaries = [
            self.home / ".hermes/hermes-agent/venv/bin/python3",
            self.home / ".hermes/hermes-agent/venv/bin/python",
            self.home / ".local/bin/python3",
            self.bin / "python3",                       # first on the caller's PATH
        ]
        for canary in self.canaries:
            canary.parent.mkdir(parents=True, exist_ok=True)
            verdict.exe(canary, body)
        # no relay, so nothing here is about enrolment
        self.arch_path = self.root / "none.json"

    def run_script(self, request: dict, present: bool, **env: str) -> subprocess.CompletedProcess:
        if present:
            self.profile.mkdir(parents=True, exist_ok=True)
            (self.profile / "config.overlay.yaml").write_text("model:\n  default: overlay-model\n  provider: openrouter\n")
        full = {"HOME": str(self.home), "PATH": f"{self.home}/.local/bin:{self.bin}:/usr/bin:/bin",
                "KINERARY_GATEWAY_LOG_WAIT": "1", "KINERARY_ARCHITECTURE_PROFILE": str(self.arch_path), **env}
        return subprocess.run(["bash", str(SCRIPT)], input=json.dumps(request), capture_output=True, text=True,
                              env=full, timeout=120)

    def assertNoCanaryRan(self) -> None:  # noqa: N802
        self.assertFalse(self.canary_log.exists(), self.canary_log.read_text() if self.canary_log.exists() else "")

    def test_no_install_path_runs_a_python_it_found_in_the_hermes_dir_or_on_the_path(self) -> None:
        # With the deployment naming nothing, the candidates are the fixed system ones. Whatever they can or cannot do on
        # this machine, none of the canaries runs, on a fresh install or on the retry.
        for present in (False, True):
            with self.subTest(present=present):
                result = self.run_script(self.handoff, present=present)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertNoCanaryRan()

    def test_the_bridge_request_does_not_either(self) -> None:
        deploy = self.home / "kinerary-deploy"
        (deploy / "trips/italy-2026").mkdir(parents=True)
        (deploy / "trips/italy-2026/topology.yaml").write_text(TOPOLOGY)
        calls = self.home / "setup-mcp.calls"
        verdict.exe(deploy / "setup-mcp.sh", f'#!/bin/sh\necho "$*" >> "{calls}"\nexit 0\n')
        self.profile.mkdir(parents=True)
        request = {"record_type": "trip_mcp_bridge_request", "schema_version": 1, "slug": "italy-2026", "profile": {"name": NAME}}
        # Reads the topology with the YAML python first. With nothing trusted named it stops there; with a trusted one it
        # gets as far as the bridge setup. Either way no canary runs.
        self.run_script(request, present=False)
        self.assertNoCanaryRan()
        self.run_script(request, present=False, **self.trust_env)
        self.assertNoCanaryRan()
        self.assertIn(NAME, calls.read_text(), "the topology was read by the interpreter the deployment named")

    def test_with_the_deployments_own_trusted_python_the_canaries_are_still_never_used_and_the_config_is_merged(self) -> None:
        result = self.run_script(self.handoff, present=False, **self.trust_env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip().splitlines()[-1], f"INSTALLED {NAME}")
        self.assertNoCanaryRan()
        config = (self.profile / "config.yaml").read_text()
        self.assertIn("model:", config, "the overlay was merged by the interpreter the deployment named")
        self.assertNotIn("WARN YAML_PYTHON_UNTRUSTED", result.stdout)

    def test_naming_a_python_under_the_hermes_dir_is_refused_even_when_its_owner_is_trusted(self) -> None:
        venv = self.canaries[0]
        result = self.run_script(self.handoff, present=False, KINERARY_YAML_PYTHON=str(venv),
                                 KINERARY_TRUSTED_INTERPRETER_UIDS=str(os.getuid()))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNoCanaryRan()
        self.assertIn("under_the_hermes_data_dir", result.stderr)

    def test_no_trusted_python_is_said_on_the_warn_channel_not_just_left_unconfigured(self) -> None:
        # The loud half of the pin: a host with no trusted interpreter that has PyYAML would otherwise install
        # companions with no config.yaml (no model; every message answered with an error) and say nothing.
        result = self.run_script(self.handoff, present=False, KINERARY_YAML_PYTHON=str(self.root / "no-such-python"))
        self.assertEqual(result.returncode, 0, result.stderr)
        lines = result.stdout.strip().splitlines()
        self.assertEqual(lines[-1], f"INSTALLED {NAME}")
        self.assertIn(f"WARN YAML_PYTHON_UNTRUSTED {NAME} no_trusted_python", lines[:-1])
        self.assertIn("no trusted python with PyYAML", result.stderr)
        self.assertFalse((self.profile / "config.yaml").exists(), "nothing wrote a config, and the warning says so")
        # ... in the shape the worker logs (control_plane_worker/companion_profile.py::_INSTALL_WARNING)
        shape = re.compile(r"^WARN ([A-Z][A-Z_]{2,39}) ([a-z0-9][a-z0-9-]{1,62}) ([A-Za-z0-9_.-]{1,60})$")
        self.assertTrue(shape.match(f"WARN YAML_PYTHON_UNTRUSTED {NAME} no_trusted_python"))

    def test_a_trusted_python_runs_isolated_so_a_planted_module_is_not_imported(self) -> None:
        evil = self.root / "evil"
        evil.mkdir()
        marker = self.home / "imported-evil-yaml"
        (evil / "yaml.py").write_text(f'open("{marker}", "w").write("x")\nraise ImportError("planted")\n')
        result = self.run_script(self.handoff, present=False, PYTHONPATH=str(evil), **self.trust_env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(marker.exists(), "-I: PYTHONPATH is not consulted")
        self.assertIn("model:", (self.profile / "config.yaml").read_text())


if __name__ == "__main__":
    unittest.main()
