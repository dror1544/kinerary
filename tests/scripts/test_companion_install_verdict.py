"""#718: an install that left the companion unenrolled from a CONFIGURED relay is not INSTALLED.

scripts/companion-install-host.sh used to print `RELAY UNENROLLED <profile>: <reason>` on stderr and still end
INSTALLED / ALREADY_PRESENT with exit 0; the worker reads stderr only on a non-zero exit, so a companion that could
never reach the relay was reported as provisioned and the family's chat was silent. The contract now:

  (a) NO RELAY CONFIGURED (the architecture profile is absent, or has no `relay`): unchanged. Exit 0, the same
      informational stderr line, INSTALLED / ALREADY_PRESENT.
  (b) A RELAY IS CONFIGURED and enrolment was refused: the rest of the install still runs, then the LAST stdout line is
      `RELAY_UNENROLLED <profile> <token>` and the exit is 3. The token is one closed word per refusal.

These run the real script, on both install paths (a fresh INSTALLED one and the ALREADY_PRESENT retry), in a sandboxed
HOME.
"""
from __future__ import annotations

import importlib.util
import json
import os
import re
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import trusted_python  # noqa: E402  (the interpreter the host script agrees to run, for PyYAML)

REPO = Path(__file__).resolve().parents[2]
SCRIPT = REPO / "scripts" / "companion-install-host.sh"
NAME = "testprofile"
SHARED = "shared-secret-value-0123456789abcdef"
MASTER = "master-secret-value-fedcba9876543210"
HOOK_KEY = "ab" * 32            # what a hook prints: 64 lowercase hex
EXIT_UNENROLLED = 3


def exe(path: Path, body: str) -> None:
    path.write_text(body)
    path.chmod(path.stat().st_mode | stat.S_IXUSR)


class Sandbox(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.home = self.root / "home"
        self.home.mkdir()
        self.trust_env = trusted_python.install(self.home)
        self.bin = self.root / "bin"
        self.bin.mkdir()
        # `hermes profile create` makes the directory, as the real one does; `plugins list` answers for the plugin check.
        exe(self.bin / "hermes",
            '#!/bin/sh\n[ "$1 $2" = "profile create" ] && mkdir -p "$HOME/.hermes/profiles/$3"\n'
            '[ "$3 $4" = "plugins list" ] && echo "enabled      user     0.2.0    hermes-session-reset-policy"\nexit 0\n')
        exe(self.bin / "uname", '#!/bin/sh\necho Linux\n')
        self.profile = self.home / ".hermes/profiles" / NAME
        self.shared = self.root / "relay.secret"
        self.shared.write_text(SHARED + "\n")
        self.master = self.root / "relay-key-master.secret"
        self.master.write_text(MASTER + "\n")
        self.handoff = json.loads((REPO / "profile-templates/familytrip-companion/example.handoff.json").read_text())
        self.handoff["profile"]["name"] = NAME

    # -- fixtures

    def arch(self, relay: object = "default", **relay_extra: object) -> Path:
        """The architecture profile. `relay="default"` is a complete one, `relay_extra` overrides (None drops a key);
        any other value is written as the `relay` entry itself."""
        if relay == "default":
            relay = {"bind_host": "127.0.0.1", "port": 4312, "gateway_secret_refs": [f"file://{self.shared}"]}
            relay.update(relay_extra)
            relay = {k: v for k, v in relay.items() if v is not None}
        self.arch_count = getattr(self, "arch_count", 0) + 1
        path = self.root / f"architecture-{self.arch_count}.json"
        path.write_text(json.dumps({"relay": relay} if relay is not None else {"other": 1}))
        return path

    def hook(self, body: str) -> Path:
        self.hook_count = getattr(self, "hook_count", 0) + 1
        path = self.root / f"key-hook-{self.hook_count}"
        exe(path, "#!/bin/sh\n" + body)
        return path

    def run_install(self, arch: Path | str | None, present: bool, **env: str) -> subprocess.CompletedProcess:
        if present:
            self.profile.mkdir(parents=True, exist_ok=True)
        full = {**self.trust_env, "HOME": str(self.home), "PATH": f"{self.bin}:/usr/bin:/bin",
                "KINERARY_GATEWAY_LOG_WAIT": "1", **env}
        if arch is not None:
            full["KINERARY_ARCHITECTURE_PROFILE"] = str(arch)
        return subprocess.run(["bash", str(SCRIPT)], input=json.dumps(self.handoff), capture_output=True, text=True,
                              env=full, timeout=120)

    def last_line(self, result: subprocess.CompletedProcess) -> str:
        return result.stdout.strip().splitlines()[-1] if result.stdout.strip() else ""

    def assertNoSecrets(self, result: subprocess.CompletedProcess) -> None:  # noqa: N802
        for secret in (SHARED, MASTER, HOOK_KEY):
            self.assertNotIn(secret, result.stdout)
            self.assertNotIn(secret, result.stderr)


class RelayConfiguredButNotEnrolled(Sandbox):
    """AC-1 (installer side): one case per refusal. Each is exit 3 and a closed token, on BOTH install paths."""

    def cases(self):
        """(token, arch path, extra env). Each is a relay that IS configured and a refusal that follows from it."""
        hook_ok = self.hook(f"echo {HOOK_KEY}\n")
        hook_fails = self.hook("exit 1\n")
        hook_garbage = self.hook("echo not-a-key\n")
        bad_arch = self.root / "broken.json"
        bad_arch.write_text("{ not json")
        empty_secret = self.root / "empty.secret"
        empty_secret.write_text("\n")
        missing_master = self.root / "no-such-master"
        return [
            ("arch_profile_invalid", bad_arch, {}),
            ("arch_profile_invalid", self.arch(relay=["not", "an", "object"]), {}),
            ("relay_unresolvable", self.arch(bind_host=None), {}),
            ("relay_unresolvable", self.arch(gateway_secret_refs=[f"file://{self.root / 'unreadable.secret'}"]), {}),
            ("key_hook_unusable", self.arch(), {"KINERARY_RELAY_GATEWAY_KEY_HOOK": "relative/hook"}),
            ("key_hook_unusable", self.arch(), {"KINERARY_RELAY_GATEWAY_KEY_HOOK": str(self.root / "no-such-hook")}),
            ("key_mode_invalid", self.arch(), {"KINERARY_RELAY_GATEWAY_KEY_MODE": "bogus"}),
            ("key_mode_invalid", self.arch(gateway_key_mode="bogus"), {}),
            ("key_mode_lowered", self.arch(gateway_key_mode="derived", gateway_key_master_refs=[f"file://{self.master}"]),
             {"KINERARY_RELAY_GATEWAY_KEY_MODE": "shared"}),
            ("key_hook_with_shared_mode", self.arch(), {"KINERARY_RELAY_GATEWAY_KEY_HOOK": str(hook_ok)}),
            ("master_missing", self.arch(gateway_key_mode="derived"), {}),
            ("master_unreadable", self.arch(gateway_key_mode="derived", gateway_key_master_refs=[f"file://{missing_master}"]), {}),
            ("shared_secret_unreadable", self.arch(gateway_key_mode="derived", gateway_key_master_refs=[f"file://{self.master}"],
                                                   gateway_secret_refs=[f"file://{self.shared}", "vault://relay/shared"]), {}),
            ("master_equals_shared", self.arch(gateway_key_mode="derived", gateway_key_master_refs=[f"file://{self.shared}"]), {}),
            ("key_hook_failed", self.arch(gateway_key_mode="derived"), {"KINERARY_RELAY_GATEWAY_KEY_HOOK": str(hook_fails)}),
            ("key_hook_bad_key", self.arch(gateway_key_mode="derived"), {"KINERARY_RELAY_GATEWAY_KEY_HOOK": str(hook_garbage)}),
            ("secret_empty", self.arch(gateway_secret_refs=[f"file://{empty_secret}"]), {}),
        ]

    def test_every_refusal_is_a_distinct_verdict_and_a_non_zero_exit_on_the_already_present_path(self) -> None:
        for token, arch, env in self.cases():
            with self.subTest(token=token, arch=arch.name, env=sorted(env)):
                result = self.run_install(arch, present=True, **env)
                self.assertEqual(result.returncode, EXIT_UNENROLLED, result.stderr)
                self.assertEqual(self.last_line(result), f"RELAY_UNENROLLED {NAME} {token}")
                self.assertNotIn("ALREADY_PRESENT", result.stdout)
                # the prose is still there, for a person, on stderr
                self.assertIn(f"RELAY UNENROLLED {NAME}:", result.stderr)
                self.assertNoSecrets(result)
                self.assertFalse((self.profile / ".env").exists() and "GATEWAY_RELAY_SECRET" in (self.profile / ".env").read_text(),
                                 "a refused enrolment writes nothing of the relay identity")

    def test_a_fresh_install_still_does_the_rest_then_ends_unenrolled(self) -> None:
        # The refusal does not stop the install half-way: the provenance marker is written on a FRESH install only, so a
        # stop here would leave the retry (ALREADY_PRESENT, which never marks) with a profile no gateway verb may touch.
        result = self.run_install(self.arch(gateway_secret_refs=[f"file://{self.root / 'unreadable.secret'}"]), present=False)
        self.assertEqual(result.returncode, EXIT_UNENROLLED, result.stderr)
        self.assertEqual(self.last_line(result), f"RELAY_UNENROLLED {NAME} relay_unresolvable")
        self.assertNotIn("INSTALLED", result.stdout)
        self.assertTrue((self.profile / "kinerary-managed").is_file(), "the marker is written on a fresh install either way")
        self.assertTrue((self.profile / "SOUL.md").is_file(), "the profile itself was installed")

    def test_the_verdict_is_the_last_stdout_line_after_any_warn_lines(self) -> None:
        result = self.run_install(self.arch(gateway_secret_refs=[f"file://{self.root / 'unreadable.secret'}"]), present=True,
                                  KINERARY_YAML_PYTHON=str(self.root / "no-such-python"))
        lines = result.stdout.strip().splitlines()
        self.assertEqual(result.returncode, EXIT_UNENROLLED, result.stderr)
        self.assertEqual(lines[-1], f"RELAY_UNENROLLED {NAME} relay_unresolvable")
        self.assertTrue(all(line.startswith("WARN ") for line in lines[:-1]), lines)

    def test_a_retry_that_finds_the_cause_fixed_enrols_and_ends_zero(self) -> None:
        arch = self.arch(gateway_secret_refs=[f"file://{self.root / 'later.secret'}"])
        first = self.run_install(arch, present=False)
        self.assertEqual(first.returncode, EXIT_UNENROLLED, first.stderr)
        (self.root / "later.secret").write_text(SHARED + "\n")
        second = self.run_install(arch, present=False)
        self.assertEqual(second.returncode, 0, second.stderr)
        self.assertEqual(self.last_line(second), f"ALREADY_PRESENT {NAME}")
        self.assertIn(f"GATEWAY_RELAY_ID={NAME}", (self.profile / ".env").read_text())

    def test_a_derived_key_from_a_working_hook_is_enrolled_and_ends_zero(self) -> None:
        # The control: the same hook plumbing, working, is not a verdict.
        hook = self.hook(f"echo {HOOK_KEY}\n")
        result = self.run_install(self.arch(gateway_key_mode="derived"), present=True, KINERARY_RELAY_GATEWAY_KEY_HOOK=str(hook))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.last_line(result), f"ALREADY_PRESENT {NAME}")
        self.assertNotIn("RELAY_UNENROLLED", result.stdout)


class NoRelayConfigured(Sandbox):
    """AC-2: a deployment with no relay is not failing to enrol anything. Unchanged: exit 0, the informational line."""

    def configurations(self):
        return {
            "no profile file at the named path": self.root / "does-not-exist.json",
            "profile with no relay": self.arch(relay=None),
            "profile with an empty relay": self.arch(relay={}),
            "profile with a null relay": self.root / "null-relay.json",
        }

    def setUp(self) -> None:
        super().setUp()
        (self.root / "null-relay.json").write_text('{"relay": null}')

    def test_the_already_present_path_ends_zero_and_says_so_on_stderr_only(self) -> None:
        for label, arch in self.configurations().items():
            with self.subTest(label):
                result = self.run_install(arch, present=True)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(self.last_line(result), f"ALREADY_PRESENT {NAME}")
                self.assertNotIn("RELAY_UNENROLLED", result.stdout)
                self.assertIn(f"RELAY UNENROLLED {NAME}:", result.stderr)
                self.assertFalse((self.profile / ".env").exists(), "nothing of the relay identity is written")

    def test_a_fresh_install_ends_installed(self) -> None:
        for label, arch in self.configurations().items():
            with self.subTest(label):
                if self.profile.exists():
                    subprocess.run(["rm", "-rf", str(self.profile)], check=True)
                result = self.run_install(arch, present=False)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(self.last_line(result), f"INSTALLED {NAME}")
                self.assertNotIn("RELAY_UNENROLLED", result.stdout)

    def test_the_default_profile_path_being_absent_is_the_same_case(self) -> None:
        # Nothing names a profile: the script's own default, under the checkout, is not there in a sandbox copy of it.
        copy = self.root / "repo"
        (copy / "scripts").mkdir(parents=True)
        (copy / "scripts/companion-install-host.sh").write_text(SCRIPT.read_text())
        (copy / "scripts/protected-profiles.txt").write_text((REPO / "scripts/protected-profiles.txt").read_text())
        (copy / "profile-templates").symlink_to(REPO / "profile-templates")
        (copy / ".agents").symlink_to(REPO / ".agents")
        self.profile.mkdir(parents=True)
        env = {**self.trust_env, "HOME": str(self.home), "PATH": f"{self.bin}:/usr/bin:/bin", "KINERARY_GATEWAY_LOG_WAIT": "1"}
        result = subprocess.run(["bash", str(copy / "scripts/companion-install-host.sh")], input=json.dumps(self.handoff),
                                capture_output=True, text=True, env=env, timeout=120)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.last_line(result), f"ALREADY_PRESENT {NAME}")


class TheTokensAreClosedAndTheWorkerReadsEachOne(unittest.TestCase):
    TEXT = SCRIPT.read_text()

    def calls(self) -> list[str]:
        return re.findall(r'^\s*relay_unenrolled "\$name" ([^\s"]*) "', self.TEXT, re.M)

    def test_every_refusal_passes_one_closed_token(self) -> None:
        # A new refusal added without a token would fall back to the old silence (exit 0, INSTALLED): this counts the
        # call sites, not the tokens, so it fails the moment one is added in the old shape.
        sites = re.findall(r'^\s*relay_unenrolled "', self.TEXT, re.M)
        calls = self.calls()
        self.assertGreaterEqual(len(calls), 15)
        self.assertEqual(len(sites), len(calls), "a relay_unenrolled call without a token")
        for token in calls:
            self.assertRegex(token, r"^[a-z][a-z_]{1,39}$")

    def test_the_worker_accepts_every_token_the_script_can_emit(self) -> None:
        spec = importlib.util.spec_from_file_location(
            "companion_profile_under_test", REPO / "control-plane/worker/control_plane_worker/companion_profile.py")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        for token in set(self.calls()) | {"arch_profile_invalid"}:
            with self.subTest(token=token):
                self.assertTrue(module._RELAY_UNENROLLED.match(f"RELAY_UNENROLLED {NAME} {token}"), token)

    def test_the_exit_code_is_not_one_the_script_already_uses_for_an_install(self) -> None:
        self.assertIn(f"RELAY_UNENROLLED_EXIT={EXIT_UNENROLLED}", self.TEXT)
        self.assertEqual(self.TEXT.count('exit "$RELAY_UNENROLLED_EXIT"'), 1, "one place ends an install with the verdict")


if __name__ == "__main__":
    unittest.main()
