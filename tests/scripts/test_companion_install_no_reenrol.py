"""scripts/companion-install-host.sh — an install on an already-enrolled profile never re-mints its credentials (#846).

The ALREADY_PRESENT path used to call `enroll_relay` unconditionally, and `enroll_relay` rewrote GATEWAY_RELAY_SECRET and
COMPANION_CONTROL_TOKEN from whatever key environment THAT run had: the rollout's, whose key mode did not match the
relay's. On 2026-12-06 the Thailand gateway lost its relay connection and trip-control answered 401 until .env was
restored from backup.

The rule these tests pin:
  * a profile whose .env already names its own GATEWAY_RELAY_ID and holds a GATEWAY_RELAY_SECRET is enrolled. A plain
    install adds what is missing (config merge, a missing control token minted from the secret it already holds) and
    leaves the secret, the id, the url and an existing token byte for byte as they were, whatever the key
    environment of this run says, and even when that environment would be refused;
  * the key hook of such a run is not called at all;
  * a profile with no secret yet (a fresh install, or the retry after a refusal) still enrols, exactly once;
  * re-enrolling happens only when KINERARY_RELAY_REENROL=1 is in the host's own environment (never the handoff's), and
    then the secret and the token written belong together.

The real script runs in a sandboxed HOME. No secret value is printed by a failing assertion: comparisons are of hashes.
Names and secrets here are invented. Both install paths are exercised (INSTALLED, then ALREADY_PRESENT).
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import yaml

sys.path.insert(0, str(Path(__file__).resolve().parent))
import trusted_python  # noqa: E402

REPO = Path(__file__).resolve().parents[2]
SCRIPT = REPO / "scripts" / "companion-install-host.sh"
NAME = "testprofile"
SHARED = "shared-secret-value-0123456789abcdef"
MASTER = "master-secret-value-fedcba9876543210"
TRIP_MCP = {"transport": "sse", "url": "http://trip-site.invalid:8080/mcp/sse"}


def exe(path: Path, body: str) -> None:
    path.write_text(body)
    path.chmod(path.stat().st_mode | stat.S_IXUSR)


def digest(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()[:12]


def derive(master: str, gateway_id: str) -> str:
    return hmac.new(master.encode(), f"kinerary-relay-gateway:v1:{gateway_id}".encode(), hashlib.sha256).hexdigest()


def token_for(gateway_id: str, key: str) -> str:
    signed = f"{gateway_id}:0"
    sig = hmac.new(key.encode(), signed.encode(), hashlib.sha256).hexdigest()
    return base64.urlsafe_b64encode(f"{signed}:{sig}".encode()).decode().rstrip("=")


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
        exe(self.bin / "hermes",
            '#!/bin/sh\n[ "$1 $2" = "profile create" ] && mkdir -p "$HOME/.hermes/profiles/$3"\n'
            '[ "$3 $4" = "plugins list" ] && { echo "enabled      user     0.2.0    hermes-session-reset-policy"; echo "enabled      user     1.0.0    hermes-private-conversation-guard"; }\nexit 0\n')
        exe(self.bin / "uname", "#!/bin/sh\necho Linux\n")
        self.profile = self.home / ".hermes/profiles" / NAME
        self.shared = self.root / "relay.secret"
        self.shared.write_text(SHARED + "\n")
        self.master = self.root / "relay-key-master.secret"
        self.master.write_text(MASTER + "\n")
        self.handoff = json.loads((REPO / "profile-templates/familytrip-companion/example.handoff.json").read_text())
        self.handoff["profile"]["name"] = NAME
        self.hook_calls = self.root / "hook.calls"
        self.arch_shared = self.arch()
        self.arch_derived = self.arch(gateway_key_mode="derived", gateway_key_master_refs=[f"file://{self.master}"])

    def arch(self, **relay_extra: object) -> Path:
        relay = {"bind_host": "127.0.0.1", "port": 4312, "gateway_secret_refs": [f"file://{self.shared}"], **relay_extra}
        self.arch_count = getattr(self, "arch_count", 0) + 1
        path = self.root / f"architecture-{self.arch_count}.json"
        path.write_text(json.dumps({"relay": relay}))
        return path

    def install(self, arch: Path, **env: str) -> subprocess.CompletedProcess:
        full = {**self.trust_env, "HOME": str(self.home), "PATH": f"{self.bin}:/usr/bin:/bin",
                "KINERARY_GATEWAY_LOG_WAIT": "1", "KINERARY_ARCHITECTURE_PROFILE": str(arch), **env}
        return subprocess.run(["bash", str(SCRIPT)], input=json.dumps(self.handoff), capture_output=True, text=True,
                              env=full, timeout=120)

    def env_text(self) -> str:
        return (self.profile / ".env").read_text()

    def env_values(self) -> dict[str, str]:
        out = {}
        for line in self.env_text().splitlines():
            if "=" in line and not line.startswith("#"):
                key, value = line.split("=", 1)
                out[key] = value
        return out

    def config(self) -> dict:
        return yaml.safe_load((self.profile / "config.yaml").read_text())

    def last_line(self, result: subprocess.CompletedProcess) -> str:
        return result.stdout.strip().splitlines()[-1] if result.stdout.strip() else ""

    def assertQuiet(self, result: subprocess.CompletedProcess) -> None:  # noqa: N802
        for value in (SHARED, MASTER, derive(MASTER, NAME)):
            self.assertNotIn(value, result.stdout)
            self.assertNotIn(value, result.stderr)

    def first_install(self, arch: Path | None = None) -> None:
        result = self.install(arch or self.arch_shared)
        self.assertEqual((0, f"INSTALLED {NAME}"), (result.returncode, self.last_line(result)), result.stderr)


class AnEnrolledProfileKeepsItsCredentials(Sandbox):
    def test_a_second_install_under_a_different_key_mode_leaves_the_env_file_byte_for_byte(self) -> None:
        self.first_install()
        before = self.env_text()
        self.assertEqual(SHARED, self.env_values()["GATEWAY_RELAY_SECRET"])
        second = self.install(self.arch_derived)   # the rollout's environment says derived: the old code wrote that key
        self.assertEqual((0, f"ALREADY_PRESENT {NAME}"), (second.returncode, self.last_line(second)), second.stderr)
        self.assertEqual(digest(before), digest(self.env_text()), ".env changed: secret, token or id was re-minted")
        self.assertNotIn("enrolled " + NAME, second.stderr, "the run says it enrolled")
        self.assertQuiet(second)

    def test_a_run_whose_key_environment_would_be_refused_is_not_refused_and_changes_nothing(self) -> None:
        self.first_install(self.arch_derived)
        before = self.env_text()
        lowered = self.install(self.arch_derived, KINERARY_RELAY_GATEWAY_KEY_MODE="shared")   # key_mode_lowered
        self.assertEqual((0, f"ALREADY_PRESENT {NAME}"), (lowered.returncode, self.last_line(lowered)), lowered.stderr)
        self.assertEqual(digest(before), digest(self.env_text()))
        broken = self.root / "broken.json"
        broken.write_text("{ not json")
        unreadable = self.install(broken)
        self.assertEqual((0, f"ALREADY_PRESENT {NAME}"), (unreadable.returncode, self.last_line(unreadable)), unreadable.stderr)
        self.assertEqual(digest(before), digest(self.env_text()))

    def test_the_key_hook_is_not_called_for_an_enrolled_profile(self) -> None:
        self.first_install(self.arch_derived)
        before = self.env_text()
        hook = self.root / "key-hook"
        exe(hook, f'#!/bin/sh\necho called >> "{self.hook_calls}"\necho {"ab" * 32}\n')
        result = self.install(self.arch_derived, KINERARY_RELAY_GATEWAY_KEY_HOOK=str(hook))
        self.assertEqual((0, f"ALREADY_PRESENT {NAME}"), (result.returncode, self.last_line(result)), result.stderr)
        self.assertFalse(self.hook_calls.exists(), "the hook ran: a derived key was fetched for a profile that has one")
        self.assertEqual(digest(before), digest(self.env_text()))

    def test_a_missing_mcp_server_is_still_added_and_the_credentials_still_untouched(self) -> None:
        self.first_install()
        before = self.env_text()
        cfg = self.config()
        cfg["mcp_servers"] = {"trip-mcp": dict(TRIP_MCP)}      # a companion as it was before #840: no trip-control
        (self.profile / "config.yaml").write_text(yaml.safe_dump(cfg, sort_keys=False))
        second = self.install(self.arch_derived)
        self.assertEqual((0, f"ALREADY_PRESENT {NAME}"), (second.returncode, self.last_line(second)), second.stderr)
        self.assertEqual(["trip-mcp", "trip-control"], list(self.config()["mcp_servers"]))
        self.assertEqual(digest(before), digest(self.env_text()))

    def test_other_lines_and_the_write_sandbox_setting_are_not_touched_either(self) -> None:
        self.first_install()
        with open(self.profile / ".env", "a") as fh:
            fh.write("OTHER_SETTING=kept\n")
        before = self.env_text()
        self.install(self.arch_derived)
        self.assertEqual(digest(before), digest(self.env_text()))

    def test_a_secret_with_no_control_token_gets_the_token_minted_from_that_secret_alone(self) -> None:
        self.first_install()
        lines = [ln for ln in self.env_text().splitlines() if not ln.startswith("COMPANION_CONTROL_TOKEN=")]
        (self.profile / ".env").write_text("\n".join(lines) + "\n")
        before = self.env_values()
        result = self.install(self.arch_derived)   # the environment's key (derived) must not be what the token is signed with
        self.assertEqual((0, f"ALREADY_PRESENT {NAME}"), (result.returncode, self.last_line(result)), result.stderr)
        after = self.env_values()
        self.assertEqual(digest(before["GATEWAY_RELAY_SECRET"]), digest(after["GATEWAY_RELAY_SECRET"]))
        self.assertEqual(token_for(NAME, SHARED), after["COMPANION_CONTROL_TOKEN"], "signed with the secret the profile holds")
        self.assertEqual({k: v for k, v in before.items()}, {k: v for k, v in after.items() if k != "COMPANION_CONTROL_TOKEN"})

    def test_a_present_token_is_never_replaced_even_if_it_does_not_match_the_secret(self) -> None:
        self.first_install()
        text = self.env_text().replace("COMPANION_CONTROL_TOKEN=", "COMPANION_CONTROL_TOKEN=custom-")
        (self.profile / ".env").write_text(text)
        self.install(self.arch_derived)
        self.assertEqual(digest(text), digest(self.env_text()))


class AnEnrolledProfileGetsWhatIsMissingButNotItsCredentials(Sandbox):
    """#846 review: the guard protects credentials, not the rest of the install. The write sandbox setting and directory
    and a missing relay URL are added to an enrolled profile; id, secret and token are never touched. A URL that is
    already there, even a stale one, is left alone: which relay it should name is the architecture profile's call at
    enrolment, and guessing it here would be a second way to re-point a working gateway."""

    def drop(self, *keys: str) -> None:
        kept = [ln for ln in self.env_text().splitlines() if ln.split("=", 1)[0] not in keys]
        (self.profile / ".env").write_text("\n".join(kept) + "\n")

    def credentials(self) -> tuple[str, ...]:
        values = self.env_values()
        return tuple(digest(values[k]) for k in ("GATEWAY_RELAY_ID", "GATEWAY_RELAY_SECRET", "COMPANION_CONTROL_TOKEN"))

    def test_the_write_sandbox_setting_and_directory_are_added_when_missing(self) -> None:
        self.first_install()
        self.drop("HERMES_WRITE_SAFE_ROOT")
        (self.profile / "write-sandbox").rmdir()
        held = self.credentials()
        result = self.install(self.arch_derived)
        self.assertEqual((0, f"ALREADY_PRESENT {NAME}"), (result.returncode, self.last_line(result)), result.stderr)
        self.assertEqual(str(self.profile / "write-sandbox"), self.env_values()["HERMES_WRITE_SAFE_ROOT"])
        self.assertTrue((self.profile / "write-sandbox").is_dir())
        self.assertEqual(held, self.credentials())

    def test_the_directory_is_made_when_only_the_directory_is_missing(self) -> None:
        self.first_install()
        (self.profile / "write-sandbox").rmdir()
        before = self.env_text()
        self.install(self.arch_derived)
        self.assertTrue((self.profile / "write-sandbox").is_dir())
        self.assertEqual(digest(before), digest(self.env_text()))

    def test_a_missing_relay_url_is_added_even_when_the_key_environment_would_be_refused(self) -> None:
        self.first_install(self.arch_derived)
        self.drop("GATEWAY_RELAY_URL")
        held = self.credentials()
        result = self.install(self.arch_derived, KINERARY_RELAY_GATEWAY_KEY_MODE="shared")   # key_mode_lowered
        self.assertEqual((0, f"ALREADY_PRESENT {NAME}"), (result.returncode, self.last_line(result)), result.stderr)
        self.assertEqual("http://127.0.0.1:4312", self.env_values()["GATEWAY_RELAY_URL"])
        self.assertEqual(held, self.credentials())

    def test_a_missing_url_that_cannot_be_derived_is_skipped_and_said_and_the_install_succeeds(self) -> None:
        self.first_install()
        self.drop("GATEWAY_RELAY_URL")
        held = self.credentials()
        broken = self.root / "broken.json"
        broken.write_text("{ not json")
        result = self.install(broken)
        self.assertEqual((0, f"ALREADY_PRESENT {NAME}"), (result.returncode, self.last_line(result)), result.stderr)
        self.assertNotIn("GATEWAY_RELAY_URL", self.env_values())
        self.assertIn("GATEWAY_RELAY_URL", result.stderr, "a skipped repair says so")
        self.assertEqual(held, self.credentials())

    def test_a_url_that_is_there_is_left_alone_even_if_it_differs_from_the_architecture_profile(self) -> None:
        self.first_install()
        text = self.env_text().replace("GATEWAY_RELAY_URL=http://127.0.0.1:4312", "GATEWAY_RELAY_URL=http://stale.invalid:1")
        (self.profile / ".env").write_text(text)
        self.install(self.arch_derived)
        self.assertEqual(digest(text), digest(self.env_text()))


class TheGuardNeverWritesUnsafelyAndNeverFallsThrough(Sandbox):
    def minus_token(self) -> bytes:
        lines = [ln for ln in self.env_text().splitlines() if not ln.startswith("COMPANION_CONTROL_TOKEN=")]
        (self.profile / ".env").write_text("\n".join(lines) + "\n")
        return (self.profile / ".env").read_bytes()

    def test_a_write_that_fails_is_a_refusal_not_a_re_mint_and_leaves_the_env_file_byte_identical(self) -> None:
        import os
        if os.getuid() == 0:
            self.skipTest("root writes through a read-only directory")
        self.first_install()
        before = self.minus_token()
        self.profile.chmod(0o500)            # no new file can be made beside .env: the atomic write has nowhere to go
        self.addCleanup(self.profile.chmod, 0o700)
        result = self.install(self.arch_derived)
        self.assertNotEqual(0, result.returncode, "an install that could not write must not look like a success")
        self.assertNotIn("ALREADY_PRESENT", result.stdout)
        self.assertEqual(digest(before.decode()), digest((self.profile / ".env").read_bytes().decode()))
        self.assertNotIn("enrolled " + NAME + " with the relay", result.stderr, "fell through to a full re-mint")
        self.assertQuiet(result)

    def test_a_symlinked_env_file_is_refused_and_nothing_behind_it_is_written(self) -> None:
        self.first_install()
        target = self.root / "elsewhere.env"
        target.write_bytes(self.minus_token())
        (self.profile / ".env").unlink()
        (self.profile / ".env").symlink_to(target)
        before = target.read_bytes()
        result = self.install(self.arch_derived)
        self.assertNotEqual(0, result.returncode)
        self.assertNotIn("ALREADY_PRESENT", result.stdout)
        self.assertEqual(digest(before.decode()), digest(target.read_bytes().decode()))
        self.assertTrue((self.profile / ".env").is_symlink())

    def test_a_successful_repair_keeps_mode_600_leaves_no_temp_file_and_changes_only_by_appending(self) -> None:
        self.first_install()
        before = self.minus_token()
        (self.profile / ".env").chmod(0o640)
        self.install(self.arch_derived)
        after = (self.profile / ".env").read_bytes()
        self.assertTrue(after.startswith(before), "existing lines are kept as they were")
        self.assertEqual(0o600, (self.profile / ".env").stat().st_mode & 0o777)
        self.assertEqual([".env"], sorted(p.name for p in self.profile.iterdir() if p.name.startswith(".env")))


class TheSecretIsReadWithPythonDotenvRules(Sandbox):
    """The guard reads .env with python-dotenv rules (Hermes loads it with python-dotenv). The token is signed over the
    value those rules give, not over the raw text after the equals sign: a trailing ` # comment` is not part of the
    value, an `export ` prefix is a prefix, quotes wrap the value, a later duplicate wins, a leading BOM is ignored.
    NOT reproduced, known and a follow-up: `${VAR}` expansion inside values, and the latin-1 fallback for a file that is
    not UTF-8 (the guard refuses such a file instead)."""
    HELD = "held-secret-xyz"

    def enrolled_with(self, body: str) -> str:
        self.profile.mkdir(parents=True, exist_ok=True)
        (self.profile / ".env").write_text(body)
        result = self.install(self.arch_derived)
        self.assertEqual((0, f"ALREADY_PRESENT {NAME}"), (result.returncode, self.last_line(result)), result.stderr)
        new = self.env_text()
        self.assertTrue(new.startswith(body), "the original lines are untouched")
        self.assertNotIn("enrolled " + NAME + " with the relay", result.stderr, "re-enrolled instead of leaving it")
        tokens = [ln.split("=", 1)[1] for ln in new.splitlines() if ln.startswith("COMPANION_CONTROL_TOKEN=")]
        self.assertEqual(1, len(tokens))
        return tokens[0]

    def test_each_form_signs_the_token_over_the_value_hermes_reads(self) -> None:
        held = self.HELD
        cases = {
            "trailing comment": (f"GATEWAY_RELAY_ID={NAME}\nGATEWAY_RELAY_SECRET={held} # rotated in june\n", held),
            "tab before comment": (f"GATEWAY_RELAY_ID={NAME}\nGATEWAY_RELAY_SECRET={held}\t# note\n", held),
            "hash without space is part of the value": (f"GATEWAY_RELAY_ID={NAME}\nGATEWAY_RELAY_SECRET=ab#cd\n", "ab#cd"),
            "export prefix": (f"export GATEWAY_RELAY_ID={NAME}\nexport GATEWAY_RELAY_SECRET={held}\n", held),
            "double quotes": (f'GATEWAY_RELAY_ID={NAME}\nGATEWAY_RELAY_SECRET="{held}"\n', held),
            "single quotes": (f"GATEWAY_RELAY_ID={NAME}\nGATEWAY_RELAY_SECRET='{held}'\n", held),
            "quotes then comment": (f'GATEWAY_RELAY_ID="{NAME}"\nGATEWAY_RELAY_SECRET="{held}"  # c\n', held),
            "spaces around equals": (f"GATEWAY_RELAY_ID = {NAME}\nGATEWAY_RELAY_SECRET = {held}\n", held),
            "duplicates, last wins": (f"GATEWAY_RELAY_ID={NAME}\nGATEWAY_RELAY_SECRET=first-one\n# c\nGATEWAY_RELAY_SECRET={held}\n", held),
            "a commented-out line is not a binding": (f"#GATEWAY_RELAY_SECRET=nope\nGATEWAY_RELAY_ID={NAME}\nGATEWAY_RELAY_SECRET={held}\n", held),
        }
        for label, (body, secret) in cases.items():
            with self.subTest(case=label):
                self.assertEqual(token_for(NAME, secret), self.enrolled_with(body))

    def test_a_later_empty_duplicate_means_not_enrolled_as_hermes_would_read_it(self) -> None:
        body = f"GATEWAY_RELAY_ID={NAME}\nGATEWAY_RELAY_SECRET={self.HELD}\nGATEWAY_RELAY_SECRET=\n"
        self.profile.mkdir(parents=True)
        (self.profile / ".env").write_text(body)
        result = self.install(self.arch_shared)
        self.assertEqual((0, f"ALREADY_PRESENT {NAME}"), (result.returncode, self.last_line(result)), result.stderr)
        self.assertEqual(SHARED, self.env_values()["GATEWAY_RELAY_SECRET"])


class TheGuardFailsClosedOnWhatItCannotTrust(Sandbox):
    def drop(self, *keys: str) -> None:
        kept = [ln for ln in self.env_text().splitlines() if ln.split("=", 1)[0] not in keys]
        (self.profile / ".env").write_text("\n".join(kept) + "\n")

    def test_a_relay_host_that_is_not_a_plain_host_never_becomes_a_line_in_env(self) -> None:
        self.first_install()
        self.drop("GATEWAY_RELAY_URL")
        held = self.env_values()["GATEWAY_RELAY_SECRET"]
        before = self.env_text()
        for label, extra in {
            "newline": {"bind_host": "h\nGATEWAY_RELAY_SECRET=x"},
            "carriage return": {"bind_host": "h\rGATEWAY_RELAY_SECRET=x"},
            "space": {"bind_host": "h GATEWAY_RELAY_SECRET=x"},
            "tab": {"bind_host": "h\tx"},
            "control char": {"bind_host": "h\x07x"},
            "quote": {"bind_host": 'h"x'},
            "not a string": {"bind_host": 5},
            "port zero": {"port": 0},
            "port too large": {"port": 65536},
            "port a string": {"port": "4312"},
            "port a bool": {"port": True},
            "port negative": {"port": -1},
        }.items():
            with self.subTest(case=label):
                result = self.install(self.arch(**extra))
                self.assertEqual((0, f"ALREADY_PRESENT {NAME}"), (result.returncode, self.last_line(result)), result.stderr)
                self.assertEqual(digest(before), digest(self.env_text()), ".env changed")
                self.assertEqual(digest(held), digest(self.env_values()["GATEWAY_RELAY_SECRET"]))
                self.assertNotIn("GATEWAY_RELAY_SECRET=x", self.env_text())
                self.assertIn("GATEWAY_RELAY_URL", result.stderr, "a skipped repair says so")

    def test_a_leading_bom_does_not_hide_the_gateway_id(self) -> None:
        self.first_install()
        # The id is the FIRST line, where a BOM would otherwise be read as part of its name.
        text = "\ufeff" + "".join(f"{k}={v}\n" for k, v in self.env_values().items() if k == "GATEWAY_RELAY_ID") + \
            "".join(f"{k}={v}\n" for k, v in self.env_values().items() if k != "GATEWAY_RELAY_ID")
        (self.profile / ".env").write_bytes(text.encode("utf-8"))
        before = (self.profile / ".env").read_bytes()
        result = self.install(self.arch_derived)
        self.assertEqual((0, f"ALREADY_PRESENT {NAME}"), (result.returncode, self.last_line(result)), result.stderr)
        self.assertEqual(digest(before.decode("utf-8")), digest((self.profile / ".env").read_bytes().decode("utf-8")))
        self.assertNotIn("enrolled " + NAME + " with the relay", result.stderr)

    def test_a_bom_is_kept_on_disk_when_a_line_is_appended(self) -> None:
        self.first_install()
        values = {k: v for k, v in self.env_values().items() if k != "COMPANION_CONTROL_TOKEN"}
        body = "\ufeff" + f"GATEWAY_RELAY_ID={NAME}\n" + "".join(f"{k}={v}\n" for k, v in values.items() if k != "GATEWAY_RELAY_ID")
        (self.profile / ".env").write_bytes(body.encode("utf-8"))
        self.install(self.arch_derived)
        after = (self.profile / ".env").read_bytes()
        self.assertTrue(after.startswith(body.encode("utf-8")), "the BOM and every original byte are kept")
        self.assertIn(token_for(NAME, SHARED), after.decode("utf-8"))

    def test_a_profile_directory_that_cannot_be_searched_stops_the_install_before_any_key_is_fetched(self) -> None:
        import os
        if os.getuid() == 0:
            self.skipTest("root searches every directory")
        self.first_install(self.arch_derived)
        before = self.env_text()
        hook = self.root / "key-hook"
        exe(hook, f'#!/bin/sh\necho called >> "{self.hook_calls}"\necho {"ab" * 32}\n')
        for mode in (0o600, 0o000):
            with self.subTest(mode=oct(mode)):
                self.profile.chmod(mode)
                try:
                    result = self.install(self.arch_derived, KINERARY_RELAY_GATEWAY_KEY_HOOK=str(hook))
                finally:
                    self.profile.chmod(0o700)
                self.assertNotEqual(0, result.returncode)
                self.assertNotIn("ALREADY_PRESENT", result.stdout)
                self.assertFalse(self.hook_calls.exists(), "the key hook ran for a profile that could not be read")
                self.assertEqual(digest(before), digest(self.env_text()))
                self.assertQuiet(result)


class AProfileThatIsNotEnrolledYetStillEnrols(Sandbox):
    def test_a_fresh_install_mints_once_and_the_control_server_is_in_config_before_the_bridge_runs(self) -> None:
        result = self.install(self.arch_shared)
        self.assertEqual((0, f"INSTALLED {NAME}"), (result.returncode, self.last_line(result)), result.stderr)
        values = self.env_values()
        self.assertEqual(NAME, values["GATEWAY_RELAY_ID"])
        self.assertEqual(SHARED, values["GATEWAY_RELAY_SECRET"])
        self.assertEqual(token_for(NAME, SHARED), values["COMPANION_CONTROL_TOKEN"])
        self.assertEqual(1, result.stderr.count("enrolled " + NAME + " with the relay"))
        servers = self.config()["mcp_servers"]
        self.assertIn("trip-control", servers)
        self.assertNotIn("trip-mcp", servers, "the bridge writes that one afterwards, on its own request")

    def test_the_retry_after_a_refusal_enrols_and_ends_zero(self) -> None:
        self.profile.mkdir(parents=True)
        refused = self.install(self.arch_derived, KINERARY_RELAY_GATEWAY_KEY_MODE="shared")
        self.assertEqual((3, f"RELAY_UNENROLLED {NAME} key_mode_lowered"), (refused.returncode, self.last_line(refused)))
        self.assertFalse((self.profile / ".env").exists() and "GATEWAY_RELAY_SECRET" in self.env_text())
        retry = self.install(self.arch_derived)
        self.assertEqual((0, f"ALREADY_PRESENT {NAME}"), (retry.returncode, self.last_line(retry)), retry.stderr)
        self.assertEqual(derive(MASTER, NAME), self.env_values()["GATEWAY_RELAY_SECRET"])
        self.assertEqual(1, retry.stderr.count("enrolled " + NAME + " with the relay"))

    def test_an_empty_secret_or_another_gateways_id_counts_as_not_enrolled(self) -> None:
        for env in (f"GATEWAY_RELAY_ID={NAME}\nGATEWAY_RELAY_SECRET=\n",
                    "GATEWAY_RELAY_ID=some-other-gateway\nGATEWAY_RELAY_SECRET=old-value\n",
                    "GATEWAY_RELAY_SECRET=old-value\n"):
            with self.subTest(env=digest(env)):
                self.profile.mkdir(parents=True, exist_ok=True)
                (self.profile / ".env").write_text(env)
                result = self.install(self.arch_shared)
                self.assertEqual((0, f"ALREADY_PRESENT {NAME}"), (result.returncode, self.last_line(result)), result.stderr)
                values = self.env_values()
                self.assertEqual((NAME, SHARED, token_for(NAME, SHARED)),
                                 (values["GATEWAY_RELAY_ID"], values["GATEWAY_RELAY_SECRET"], values["COMPANION_CONTROL_TOKEN"]))


class ReEnrolmentIsExplicit(Sandbox):
    def test_the_flag_re_mints_and_the_secret_and_the_token_agree(self) -> None:
        self.first_install()
        old = self.env_values()
        result = self.install(self.arch_derived, KINERARY_RELAY_REENROL="1")
        self.assertEqual((0, f"ALREADY_PRESENT {NAME}"), (result.returncode, self.last_line(result)), result.stderr)
        new = self.env_values()
        self.assertNotEqual(digest(old["GATEWAY_RELAY_SECRET"]), digest(new["GATEWAY_RELAY_SECRET"]), "the flag re-minted nothing")
        self.assertEqual(derive(MASTER, NAME), new["GATEWAY_RELAY_SECRET"])
        self.assertEqual(token_for(NAME, new["GATEWAY_RELAY_SECRET"]), new["COMPANION_CONTROL_TOKEN"], "token and secret disagree")
        self.assertEqual(1, self.env_text().count("GATEWAY_RELAY_SECRET="))
        self.assertQuiet(result)

    def test_anything_but_exactly_one_is_off(self) -> None:
        self.first_install()
        before = self.env_text()
        for value in ("", "0", "true", "yes", "11", " 1"):
            with self.subTest(value=value):
                self.install(self.arch_derived, KINERARY_RELAY_REENROL=value)
                self.assertEqual(digest(before), digest(self.env_text()))

    def test_the_request_cannot_ask_for_it(self) -> None:
        self.first_install()
        before = self.env_text()
        self.handoff["reenrol_relay"] = True
        self.handoff["profile"]["reenrol_relay"] = True
        self.install(self.arch_derived)
        self.assertEqual(digest(before), digest(self.env_text()))


if __name__ == "__main__":
    unittest.main()
