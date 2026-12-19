"""scripts/companion-install-host.sh `enroll_relay` — which relay key a gateway is given.

docs/specs/sprint-9/597-per-gateway-and-per-trip-keys.md, AC-K1.1 and AC-K1.4.

In `shared` mode (the default, and what an architecture profile with no
`relay.gateway_key_mode` means) a profile gets the shared secret
(`relay.gateway_secret_refs[0]`). In `both` and `derived` it gets
`derive(derivation master, profile name)`, where the derivation master is
`relay.gateway_key_master_refs[0]`: a different secret, one no profile has held
(AC-K1.7, AC-K1.8). Neither the shared secret nor the derivation master reaches
its `.env`, and the script refuses when the master is missing or equals a shared
secret. COMPANION_CONTROL_TOKEN is minted with whichever key was written.

Drives the real function in isolation, the way test_companion_install_host_shared
drives its own: the text of `enroll_relay` is cut out of the script and run in a
sandboxed HOME. The only edit is that `/usr/bin/python3` is replaced by a wrapper
that records its argv, because "no key on a command line" is the property under
test and a recording is the only way to see a command line that has already
exited. This file does not depend on launchd, a hermes stand-in or PATH tricks,
so it runs the same on Linux and macOS.
"""
from __future__ import annotations

import json
import re
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
SCRIPT = REPO / "scripts" / "companion-install-host.sh"
VECTORS = json.loads((REPO / "control-plane/api/test/fixtures/relay-key-vectors.json").read_text(encoding="utf-8"))["vectors"]

SHARED = "shared-secret-every-profile-holds"  # what a shared-mode profile holds
MASTER = "master-secret-one"  # the derivation master: no profile has held it
PROFILE = "trip-example-a"


def extract_enroll_relay() -> str:
    """The function's text. Its closing brace is not the first `}` at column 0:
    the inline Python holds a dict literal that ends that way. The last line
    before the real end is the one that says it enrolled, so cut there."""
    text = SCRIPT.read_text(encoding="utf-8")
    match = re.search(r"^enroll_relay\(\) \{\n.*?enrolled %s with the relay[^\n]*\n\}\n", text, re.S | re.M)
    assert match, f"enroll_relay not found in {SCRIPT}"
    return match.group(0)


class EnrollRelay(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name) / "home"
        self.home.mkdir()
        self.bin = Path(self.tmp.name) / "bin"
        self.bin.mkdir()
        self.argv_log = Path(self.tmp.name) / "python-argv.log"
        wrapper = self.bin / "python3-recording"
        wrapper.write_text(
            "#!/bin/sh\n"
            f"printf '%s\\n' \"$*\" >> '{self.argv_log}'\n"
            f"exec '{sys.executable}' \"$@\"\n"
        )
        wrapper.chmod(wrapper.stat().st_mode | stat.S_IXUSR)
        body = extract_enroll_relay()
        self.assertIn("/usr/bin/python3", body)
        self.function = body.replace("/usr/bin/python3", str(wrapper))
        self.secret_file = Path(self.tmp.name) / "relay.secret"
        self.secret_file.write_text(SHARED + "\n")
        self.master_file = Path(self.tmp.name) / "relay-key-master.secret"
        self.master_file.write_text(MASTER + "\n")

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def arch(self, **relay_extra: object) -> Path:
        relay: dict = {
            "bind_host": "127.0.0.1",
            "port": 4312,
            "gateway_secret_refs": [f"file://{self.secret_file}"],
            "gateway_key_master_refs": [f"file://{self.master_file}"],
        }
        relay.update(relay_extra)
        relay = {k: v for k, v in relay.items() if v is not None}
        path = Path(self.tmp.name) / "architecture.json"
        path.write_text(json.dumps({"relay": relay}))
        return path

    def enroll(self, arch: Path, name: str = PROFILE, extra_env: dict | None = None,
               keep_enrolment: bool = False) -> subprocess.CompletedProcess:
        # #846: a profile whose .env already holds its id and secret is enrolled, and enroll_relay leaves it alone (see
        # test_companion_install_no_reenrol.py). These tests loop over modes on one profile and each iteration means a
        # FIRST enrolment, so the previous one is forgotten unless a test says otherwise (keep_enrolment).
        env_file = self.env_file(name)
        if not keep_enrolment and env_file.exists() and "GATEWAY_RELAY_ID=" in env_file.read_text():
            env_file.unlink()
        script = f'set -euo pipefail\nARCH_PROFILE="{arch}"\n{self.function}\nenroll_relay "{name}"\n'
        env = {"HOME": str(self.home), "PATH": "/usr/bin:/bin", **(extra_env or {})}
        return subprocess.run(["bash", "-c", script], capture_output=True, text=True, env=env, timeout=60)

    def env_file(self, name: str = PROFILE) -> Path:
        return self.home / ".hermes" / "profiles" / name / ".env"

    def env_values(self, name: str = PROFILE) -> dict[str, str]:
        out = {}
        for line in self.env_file(name).read_text().splitlines():
            if "=" in line and not line.startswith("#"):
                key, value = line.split("=", 1)
                out[key] = value
        return out

    def make_profile(self, name: str = PROFILE) -> None:
        (self.home / ".hermes" / "profiles" / name).mkdir(parents=True, exist_ok=True)

    def vector(self, gateway_id: str) -> dict:
        return next(v for v in VECTORS if v["id"] == gateway_id)

    # -- the master, for the modes that hand it out ------------------------------

    def test_no_mode_in_the_profile_writes_the_shared_secret(self) -> None:
        self.make_profile()
        result = self.enroll(self.arch())
        self.assertEqual(result.returncode, 0, result.stderr)
        values = self.env_values()
        self.assertEqual(values["GATEWAY_RELAY_SECRET"], SHARED)
        self.assertEqual(values["GATEWAY_RELAY_ID"], PROFILE)
        self.assertEqual(values["GATEWAY_RELAY_URL"], "http://127.0.0.1:4312")

    def test_shared_control_token_is_signed_with_the_shared_secret(self) -> None:
        self.make_profile()
        self.enroll(self.arch(gateway_key_mode="shared"))
        self.assertEqual(self.env_values()["GATEWAY_RELAY_SECRET"], SHARED)
        # A token for this id signed with the shared secret, in the relay's own format.
        import base64, hashlib, hmac
        signed = f"{PROFILE}:0"
        sig = hmac.new(SHARED.encode(), signed.encode(), hashlib.sha256).hexdigest()
        expected = base64.urlsafe_b64encode(f"{signed}:{sig}".encode()).decode().rstrip("=")
        self.assertEqual(self.env_values()["COMPANION_CONTROL_TOKEN"], expected)

    # -- the derived key ----------------------------------------------------------

    def test_derived_and_both_write_the_vector_key_and_token(self) -> None:
        # Shared with the TypeScript tests: the same vector file, the same bytes.
        for mode in ("both", "derived"):
            for vector in VECTORS:
                with self.subTest(mode=mode, id=vector["id"]):
                    self.master_file.write_text(vector["master"] + "\n")
                    name = vector["id"]
                    self.make_profile(name)
                    result = self.enroll(self.arch(gateway_key_mode=mode), name)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    values = self.env_values(name)
                    self.assertEqual(values["GATEWAY_RELAY_SECRET"], vector["derived"])
                    self.assertEqual(values["COMPANION_CONTROL_TOKEN"], vector["token"])
                    self.assertEqual(values["GATEWAY_RELAY_ID"], name)

    def test_neither_the_shared_secret_nor_the_master_is_in_the_env_file_in_derived_and_both(self) -> None:
        for mode in ("both", "derived"):
            with self.subTest(mode=mode):
                self.make_profile()
                result = self.enroll(self.arch(gateway_key_mode=mode))
                self.assertEqual(result.returncode, 0, result.stderr)
                text = self.env_file().read_text()
                for secret in (MASTER, SHARED):
                    self.assertNotIn(secret, text)
                    self.assertNotIn(secret, result.stdout + result.stderr)
                self.assertEqual(stat.S_IMODE(self.env_file().stat().st_mode), 0o600)

    def test_the_key_comes_from_the_derivation_master_not_the_shared_secret(self) -> None:
        # Same id, different secrets on disk: the written key follows
        # gateway_key_master_refs, never gateway_secret_refs.
        import hashlib, hmac
        self.make_profile()
        self.master_file.write_text("a-different-derivation-master\n")
        self.enroll(self.arch(gateway_key_mode="derived"))
        label = "kinerary-relay-gateway:v1:" + PROFILE
        want = hmac.new(b"a-different-derivation-master", label.encode(), hashlib.sha256).hexdigest()
        from_shared = hmac.new(SHARED.encode(), label.encode(), hashlib.sha256).hexdigest()
        self.assertEqual(self.env_values()["GATEWAY_RELAY_SECRET"], want)
        self.assertNotEqual(self.env_values()["GATEWAY_RELAY_SECRET"], from_shared)
        # The first entry of a rotation list is the one used.
        other = Path(self.tmp.name) / "previous-master.secret"
        other.write_text("previous-derivation-master\n")
        self.enroll(self.arch(gateway_key_mode="derived", gateway_key_master_refs=[f"file://{self.master_file}", f"file://{other}"]))
        self.assertEqual(self.env_values()["GATEWAY_RELAY_SECRET"], want)

    def test_a_rerun_replaces_the_managed_lines_and_keeps_the_rest(self) -> None:
        self.make_profile()
        self.env_file().write_text("OTHER_SETTING=kept\nGATEWAY_RELAY_SECRET=" + SHARED + "\n")
        self.enroll(self.arch(gateway_key_mode="derived"))
        # Asked for explicitly (KINERARY_RELAY_REENROL=1), a second run replaces the managed lines and keeps the rest;
        # without it the second run leaves an enrolled profile alone (#846).
        self.enroll(self.arch(gateway_key_mode="derived"), keep_enrolment=True, extra_env={"KINERARY_RELAY_REENROL": "1"})
        text = self.env_file().read_text()
        self.assertIn("OTHER_SETTING=kept", text)
        self.assertEqual(text.count("GATEWAY_RELAY_SECRET="), 1)
        self.assertNotIn(SHARED, text, "a profile holding the shared secret is re-keyed")

    def test_an_enrolled_profile_keeps_its_own_key_on_a_plain_install(self) -> None:
        self.make_profile()
        held = "ab" * 32   # a key the profile already runs on (a hook's key, or one a rekey wrote): not the shared secret, not the master
        self.env_file().write_text("OTHER_SETTING=kept\nGATEWAY_RELAY_SECRET=" + held + "\n")
        result = self.enroll(self.arch())   # an architecture profile with no key mode: shared, which would write SHARED
        self.assertEqual(0, result.returncode, result.stderr)
        values = self.env_values()
        self.assertEqual(held, values["GATEWAY_RELAY_SECRET"])
        self.assertNotIn(SHARED, self.env_file().read_text())
        self.assertIn("COMPANION_CONTROL_TOKEN", values)
        self.assertEqual("kept", self.env_values()["OTHER_SETTING"])

    def test_a_new_profile_still_gets_its_key_from_the_configured_mode(self) -> None:
        self.make_profile()
        self.assertEqual(0, self.enroll(self.arch()).returncode)
        self.assertEqual(SHARED, self.env_values()["GATEWAY_RELAY_SECRET"])

    # -- nothing on a command line -------------------------------------------------

    def test_no_key_is_ever_on_a_command_line(self) -> None:
        for mode in (None, "shared", "both", "derived"):
            with self.subTest(mode=mode):
                self.make_profile()
                self.argv_log.write_text("")
                arch = self.arch(gateway_key_mode=mode) if mode else self.arch()
                result = self.enroll(arch)
                self.assertEqual(result.returncode, 0, result.stderr)
                argv = self.argv_log.read_text()
                self.assertTrue(argv.strip(), "the wrapper recorded nothing: the test is not looking at the real calls")
                derived = next(v["derived"] for v in VECTORS if v["master"] == "master-secret-one" and v["id"] == "trip-example-a")
                for secret in (SHARED, MASTER, derived):
                    self.assertNotIn(secret, argv)
                # ...nor the token, which is as good as the key for the companion MCP.
                self.assertNotIn(self.env_values()["COMPANION_CONTROL_TOKEN"], argv)

    # -- refusing, loudly ------------------------------------------------------------

    def test_an_unknown_mode_enrols_nothing_and_says_so(self) -> None:
        self.make_profile()
        result = self.enroll(self.arch(gateway_key_mode="Derived"))
        self.assertEqual(result.returncode, 0)
        self.assertIn("UNENROLLED", result.stderr)
        self.assertIn("gateway_key_mode", result.stderr)
        self.assertFalse(self.env_file().exists(), "nothing may be written under a mode this script does not know")

    def test_an_empty_secret_file_enrols_nothing_in_any_mode(self) -> None:
        # shared reads the shared secret; both and derived read the derivation master instead.
        self.secret_file.write_text("\n")
        self.make_profile()
        result = self.enroll(self.arch(gateway_key_mode="shared"))
        self.assertIn("UNENROLLED", result.stderr)
        self.assertFalse(self.env_file().exists())
        self.secret_file.write_text(SHARED + "\n")
        for mode in ("both", "derived"):
            with self.subTest(mode=mode, empty="derivation master"):
                self.master_file.write_text("\n")
                self.make_profile()
                result = self.enroll(self.arch(gateway_key_mode=mode))
                self.assertIn("UNENROLLED", result.stderr)
                self.assertFalse(self.env_file().exists())

    def test_both_and_derived_refuse_without_a_derivation_master(self) -> None:
        for mode in ("both", "derived"):
            for label, refs in (("absent", None), ("empty list", []), ("not a file ref", ["env://CONTROL_PLANE_RELAY_GATEWAY_KEY_MASTER"]),
                                ("unreadable", ["file:///nonexistent/relay-key-master"])):
                with self.subTest(mode=mode, refs=label):
                    self.make_profile()
                    result = self.enroll(self.arch(gateway_key_mode=mode, gateway_key_master_refs=refs))
                    self.assertEqual(result.returncode, 0)
                    self.assertIn("UNENROLLED", result.stderr)
                    self.assertIn("gateway_key_master_refs", result.stderr)
                    self.assertFalse(self.env_file().exists(), "nothing may be written without a derivation master")

    def test_both_and_derived_refuse_a_master_equal_to_a_shared_secret_and_name_fields_only(self) -> None:
        for mode in ("both", "derived"):
            with self.subTest(mode=mode):
                self.master_file.write_text(SHARED + "\n")
                self.make_profile()
                result = self.enroll(self.arch(gateway_key_mode=mode))
                self.assertIn("UNENROLLED", result.stderr)
                self.assertIn("gateway_key_master_refs", result.stderr)
                self.assertIn("gateway_secret_refs", result.stderr)
                self.assertNotIn(SHARED, result.stdout + result.stderr)
                self.assertFalse(self.env_file().exists())
        # An equal value reached through a LATER shared secret in a rotation list is refused too.
        later = Path(self.tmp.name) / "previous-shared.secret"
        later.write_text(MASTER + "\n")
        self.master_file.write_text(MASTER + "\n")
        self.make_profile()
        result = self.enroll(self.arch(
            gateway_key_mode="derived",
            gateway_secret_refs=[f"file://{self.secret_file}", f"file://{later}"],
        ))
        self.assertIn("UNENROLLED", result.stderr)
        self.assertFalse(self.env_file().exists())

    def test_every_shared_secret_is_read_before_a_derived_key_is_written(self) -> None:
        # Boundary review of #599 (2026-11-19, F3): an env:// shared secret equal to the master was enrolled. The
        # first entry must be a file:// (it is what shared mode hands out); a LATER one, in a rotation list, may be
        # any reference the relay reads, and is where the check used to look away.
        env_ref = "env://KINERARY_TEST_RELAY_SHARED"
        cases = (
            ("env:// equal to the master", [env_ref], {"KINERARY_TEST_RELAY_SHARED": MASTER}, "gateway_key_master_refs"),
            ("env:// not set here", [env_ref], {}, "cannot be read here"),
            ("vault://", ["vault://kv/relay#secret"], {}, "cannot be read here"),
            ("unreadable file", ["file:///nonexistent/relay.secret"], {}, "cannot be read here"),
        )
        for label, refs, env, said in cases:
            for mode in ("both", "derived"):
                with self.subTest(case=label, mode=mode):
                    self.make_profile()
                    result = self.enroll(self.arch(gateway_key_mode=mode,
                                                   gateway_secret_refs=[f"file://{self.secret_file}", *refs]), extra_env=env)
                    self.assertIn("UNENROLLED", result.stderr)
                    self.assertIn(said, result.stderr)
                    self.assertNotIn(MASTER, result.stdout + result.stderr)
                    self.assertFalse(self.env_file().exists())

    def test_an_env_shared_secret_that_differs_from_the_master_enrolls(self) -> None:
        self.make_profile()
        result = self.enroll(self.arch(gateway_key_mode="derived", gateway_secret_refs=[
            f"file://{self.secret_file}", "env://KINERARY_TEST_RELAY_SHARED"]),
                             extra_env={"KINERARY_TEST_RELAY_SHARED": SHARED})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn("UNENROLLED", result.stderr)
        self.assertTrue(self.env_file().exists())

    def test_a_later_master_that_cannot_be_read_is_refused(self) -> None:
        self.make_profile()
        result = self.enroll(self.arch(gateway_key_mode="derived", gateway_key_master_refs=[
            f"file://{self.master_file}", "file:///nonexistent/old-master"]))
        self.assertIn("UNENROLLED", result.stderr)
        self.assertFalse(self.env_file().exists())

    def test_shared_mode_does_not_need_or_read_a_derivation_master(self) -> None:
        self.make_profile()
        result = self.enroll(self.arch(gateway_key_mode="shared", gateway_key_master_refs=None))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.env_values()["GATEWAY_RELAY_SECRET"], SHARED)

    def test_an_id_the_derivation_does_not_accept_is_refused_in_derived_modes(self) -> None:
        refused = json.loads((REPO / "control-plane/api/test/fixtures/relay-key-vectors.json").read_text(encoding="utf-8"))["refused_ids"]
        for mode in ("both", "derived"):
            for name in refused:
                with self.subTest(mode=mode, id=name):
                    self.make_profile(name)
                    result = self.enroll(self.arch(gateway_key_mode=mode), name)
                    self.assertIn("UNENROLLED", result.stderr)
                    self.assertFalse(self.env_file(name).exists())

    # -- the key from a deployment hook (a root-only helper), and the mode from the environment -----------------
    #
    # KINERARY_RELAY_GATEWAY_KEY_HOOK=<absolute path>: in `both`/`derived` the installer runs `<hook> <gateway id>`
    # and takes the derived key from its stdout instead of reading a file:// master it may not be able to read.
    # KINERARY_RELAY_GATEWAY_KEY_MODE=shared|both|derived overrides the architecture profile's mode.

    def reference_key(self, master: str, gateway_id: str) -> str:
        import hashlib, hmac
        return hmac.new(master.encode(), ("kinerary-relay-gateway:v1:" + gateway_id).encode(), hashlib.sha256).hexdigest()

    def make_hook(self, output: bytes | None = None, exit_code: int = 0, name: str = "hook.sh") -> Path:
        """A stand-in for the deployment's hook. It records its own argv (never the key) and prints `output`."""
        hook = Path(self.tmp.name) / name
        self.hook_argv = Path(self.tmp.name) / "hook-argv.log"
        self.hook_argv.write_text("")
        payload = Path(self.tmp.name) / (name + ".out")
        payload.write_bytes(output if output is not None else b"")
        hook.write_text(
            "#!/bin/sh\n"
            f"printf '%s\\n' \"$#:$*\" >> '{self.hook_argv}'\n"
            f"cat '{payload}'\n"
            f"exit {exit_code}\n"
        )
        hook.chmod(0o755)
        return hook

    def hook_env(self, hook: Path | str, mode: str | None = "derived") -> dict:
        env = {"KINERARY_RELAY_GATEWAY_KEY_HOOK": str(hook)}
        if mode is not None:
            env["KINERARY_RELAY_GATEWAY_KEY_MODE"] = mode
        return env

    def test_the_hook_key_is_written_as_is_and_the_shared_secret_never(self) -> None:
        for mode in ("both", "derived"):
            with self.subTest(mode=mode):
                self.make_profile()
                self.argv_log.write_text("")
                key = self.reference_key("a-master-only-the-hook-can-read", PROFILE)
                hook = self.make_hook((key + "\n").encode())
                # No derivation master anywhere the installer can read: the profile has no mode and no master refs.
                arch = self.arch(gateway_key_master_refs=None)
                result = self.enroll(arch, extra_env=self.hook_env(hook, mode))
                self.assertEqual(result.returncode, 0, result.stderr)
                values = self.env_values()
                self.assertEqual(values["GATEWAY_RELAY_SECRET"], key)
                self.assertNotEqual(values["GATEWAY_RELAY_SECRET"], SHARED)
                self.assertEqual(values["GATEWAY_RELAY_ID"], PROFILE)
                import base64, hashlib, hmac
                signed = f"{PROFILE}:0"
                sig = hmac.new(key.encode(), signed.encode(), hashlib.sha256).hexdigest()
                self.assertEqual(values["COMPANION_CONTROL_TOKEN"], base64.urlsafe_b64encode(f"{signed}:{sig}".encode()).decode().rstrip("="))
                text = self.env_file().read_text()
                self.assertNotIn(SHARED, text)
                self.assertEqual(stat.S_IMODE(self.env_file().stat().st_mode), 0o600)
                # The hook got exactly the gateway id and nothing else.
                self.assertEqual(self.hook_argv.read_text().splitlines()[-1], f"1:{PROFILE}")
                # The key is not on a command line, in stdout or in stderr.
                for seen in (self.argv_log.read_text(), result.stdout, result.stderr, self.hook_argv.read_text()):
                    self.assertNotIn(key, seen)
                    self.assertNotIn(values["COMPANION_CONTROL_TOKEN"], seen)

    def test_the_hook_key_matches_the_vectors_for_the_vector_master(self) -> None:
        vector = self.vector(PROFILE)
        self.make_profile()
        hook = self.make_hook((vector["derived"] + "\n").encode())
        result = self.enroll(self.arch(gateway_key_master_refs=None), extra_env=self.hook_env(hook))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.env_values()["GATEWAY_RELAY_SECRET"], vector["derived"])
        self.assertEqual(self.env_values()["COMPANION_CONTROL_TOKEN"], vector["token"])

    def test_the_hook_does_not_need_the_shared_secret_to_be_readable_here(self) -> None:
        self.make_profile()
        key = self.reference_key("m", PROFILE)
        hook = self.make_hook((key + "\n").encode())
        arch = self.arch(gateway_key_master_refs=None, gateway_secret_refs=["file:///nonexistent/shared.secret"])
        result = self.enroll(arch, extra_env=self.hook_env(hook))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.env_values()["GATEWAY_RELAY_SECRET"], key)

    def test_a_bad_hook_answer_leaves_the_companion_unenrolled_and_the_env_file_untouched(self) -> None:
        good = "ab" * 32
        cases = {
            "non-zero exit with a valid-looking key": (good.encode() + b"\n", 1),
            "empty": (b"", 0),
            "garbage": (b"not a key\n", 0),
            "uppercase hex": (good.upper().encode() + b"\n", 0),
            "63 characters": (good[:63].encode() + b"\n", 0),
            "65 characters": ((good + "a").encode() + b"\n", 0),
            "two lines": (good.encode() + b"\n" + good.encode() + b"\n", 0),
            "a key and a trailing word": (good.encode() + b" extra\n", 0),
            "over 4 KiB": (b"a" * 6000 + b"\n", 0),
            "leading space": (b" " + good.encode() + b"\n", 0),
            "not hex": (b"z" * 64 + b"\n", 0),
        }
        for label, (output, code) in cases.items():
            with self.subTest(case=label):
                self.make_profile()
                before = b"OTHER_SETTING=kept\nGATEWAY_RELAY_SECRET=old-value\n"
                self.env_file().write_bytes(before)
                hook = self.make_hook(output, code)
                result = self.enroll(self.arch(gateway_key_master_refs=None), extra_env=self.hook_env(hook))
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn("UNENROLLED", result.stderr)
                self.assertIn("RELAY_GATEWAY_KEY_HOOK", result.stderr)
                self.assertNotIn(good, result.stdout + result.stderr)
                self.assertEqual(self.env_file().read_bytes(), before, "nothing may be written for a key the installer cannot trust")
                self.assertFalse((self.home / ".hermes" / "profiles" / PROFILE / "write-sandbox").exists())

    def test_a_bad_hook_answer_writes_no_env_file_at_all(self) -> None:
        self.make_profile()
        hook = self.make_hook(b"", 3)
        result = self.enroll(self.arch(gateway_key_master_refs=None), extra_env=self.hook_env(hook))
        self.assertIn("UNENROLLED", result.stderr)
        self.assertFalse(self.env_file().exists())

    def test_a_hook_that_is_not_an_absolute_executable_file_is_refused_not_ignored(self) -> None:
        self.make_profile()
        plain = Path(self.tmp.name) / "plain-file"
        plain.write_text("#!/bin/sh\n")
        plain.chmod(0o644)
        for label, value in (("relative", "hook.sh"), ("missing", "/nonexistent/hook"), ("not executable", str(plain)),
                             ("empty", ""), ("directory", self.tmp.name)):
            with self.subTest(case=label):
                result = self.enroll(self.arch(), extra_env={"KINERARY_RELAY_GATEWAY_KEY_HOOK": value,
                                                             "KINERARY_RELAY_GATEWAY_KEY_MODE": "derived"})
                self.assertIn("UNENROLLED", result.stderr)
                self.assertIn("RELAY_GATEWAY_KEY_HOOK", result.stderr)
                self.assertFalse(self.env_file().exists(), "a broken hook must not fall back to the file master or the shared secret")

    def test_a_hook_with_the_mode_shared_is_refused_not_silently_ignored(self) -> None:
        self.make_profile()
        hook = self.make_hook(("ab" * 32 + "\n").encode())
        for env in (self.hook_env(hook, "shared"), self.hook_env(hook, None)):
            with self.subTest(env=sorted(env)):
                result = self.enroll(self.arch(), extra_env=env)  # profile mode absent == shared
                self.assertIn("UNENROLLED", result.stderr)
                self.assertFalse(self.env_file().exists(), "a hook was named, so a shared secret is the downgrade to avoid")
                self.assertEqual(self.hook_argv.read_text(), "", "the hook is not run when it would not be used")

    def test_a_hook_with_an_id_the_derivation_does_not_accept_is_refused_without_running_it(self) -> None:
        refused = json.loads((REPO / "control-plane/api/test/fixtures/relay-key-vectors.json").read_text(encoding="utf-8"))["refused_ids"]
        for name in refused:
            with self.subTest(id=name):
                self.make_profile(name)
                hook = self.make_hook(("ab" * 32 + "\n").encode())
                result = self.enroll(self.arch(gateway_key_master_refs=None), name, extra_env=self.hook_env(hook))
                self.assertIn("UNENROLLED", result.stderr)
                self.assertFalse(self.env_file(name).exists())
                self.assertEqual(self.hook_argv.read_text(), "")

    def test_a_hook_key_equal_to_the_shared_secret_is_refused(self) -> None:
        shared_like = "cd" * 32
        self.secret_file.write_text(shared_like + "\n")
        self.make_profile()
        hook = self.make_hook((shared_like + "\n").encode())
        result = self.enroll(self.arch(gateway_key_master_refs=None), extra_env=self.hook_env(hook))
        self.assertIn("UNENROLLED", result.stderr)
        self.assertFalse(self.env_file().exists())
        self.assertNotIn(shared_like, result.stdout + result.stderr)

    def test_the_hook_replaces_the_file_master_even_when_one_is_configured(self) -> None:
        # A readable file master AND a hook: the hook wins, so a deployment that moves to the hook is not
        # half-moved by a stale file:// ref in its profile.
        self.make_profile()
        key = self.reference_key("hook-master", PROFILE)
        hook = self.make_hook((key + "\n").encode())
        result = self.enroll(self.arch(), extra_env=self.hook_env(hook))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.env_values()["GATEWAY_RELAY_SECRET"], key)
        self.assertNotEqual(key, self.reference_key(MASTER, PROFILE))

    def test_the_environment_mode_may_only_raise_the_profiles_mode(self) -> None:
        # shared < both < derived. A profile with no mode counts as shared.
        ranks = ("shared", "both", "derived")
        for profile_mode in (None, *ranks):
            for env_mode in ranks:
                rank_profile = ranks.index(profile_mode) if profile_mode else 0
                allowed = ranks.index(env_mode) >= rank_profile
                with self.subTest(profile=profile_mode, env=env_mode):
                    self.make_profile()
                    self.env_file().unlink(missing_ok=True)
                    arch = self.arch(gateway_key_mode=profile_mode) if profile_mode else self.arch()
                    result = self.enroll(arch, extra_env={"KINERARY_RELAY_GATEWAY_KEY_MODE": env_mode})
                    self.assertEqual(result.returncode, 0, result.stderr)
                    if allowed:
                        self.assertNotIn("UNENROLLED", result.stderr)
                        want = SHARED if env_mode == "shared" else self.reference_key(MASTER, PROFILE)
                        self.assertEqual(self.env_values()["GATEWAY_RELAY_SECRET"], want)
                    else:
                        self.assertIn("RELAY UNENROLLED " + PROFILE, result.stderr)
                        self.assertIn("may only raise", result.stderr)
                        self.assertFalse(self.env_file().exists(), "a lowering override must write nothing")
                        self.assertNotIn(SHARED, result.stdout + result.stderr)

    def test_a_raising_override_with_a_hook_over_a_profile_that_says_both(self) -> None:
        self.make_profile()
        key = self.reference_key("m", PROFILE)
        hook = self.make_hook((key + "\n").encode())
        result = self.enroll(self.arch(gateway_key_mode="both", gateway_key_master_refs=None),
                             extra_env=self.hook_env(hook, "derived"))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.env_values()["GATEWAY_RELAY_SECRET"], key)
        # ...and lowering it to shared with the hook named is refused (the profile says both).
        self.env_file().unlink()
        result = self.enroll(self.arch(gateway_key_mode="both", gateway_key_master_refs=None),
                             extra_env=self.hook_env(hook, "shared"))
        self.assertIn("RELAY UNENROLLED", result.stderr)
        self.assertFalse(self.env_file().exists())

    def test_an_invalid_profile_mode_is_refused_whatever_the_environment_says(self) -> None:
        for env_mode in (None, "shared", "derived"):
            with self.subTest(env=env_mode):
                self.make_profile()
                extra = {"KINERARY_RELAY_GATEWAY_KEY_MODE": env_mode} if env_mode else {}
                result = self.enroll(self.arch(gateway_key_mode="Derived"), extra_env=extra)
                self.assertIn("RELAY UNENROLLED " + PROFILE, result.stderr)
                self.assertIn("gateway_key_mode", result.stderr)
                self.assertFalse(self.env_file().exists())

    # -- one greppable line for every refusal --------------------------------------------------------------------

    def test_every_refusal_is_one_fixed_greppable_line(self) -> None:
        # The installer still ends INSTALLED/ALREADY_PRESENT (exit 0), so this line is the only trace of a companion
        # that is installed but not enrolled.
        refusals = {
            "no architecture profile": (lambda: Path(self.tmp.name) / "nope.json", {}),
            "bad mode variable": (lambda: self.arch(), {"KINERARY_RELAY_GATEWAY_KEY_MODE": "x"}),
            "no master": (lambda: self.arch(gateway_key_mode="derived", gateway_key_master_refs=None), {}),
            "bad hook path": (lambda: self.arch(), {"KINERARY_RELAY_GATEWAY_KEY_HOOK": "rel", "KINERARY_RELAY_GATEWAY_KEY_MODE": "derived"}),
            "unresolvable secret": (lambda: self.arch(gateway_secret_refs=["file:///nonexistent/x"]), {}),
            "equal master": (lambda: self.arch(gateway_key_mode="both", gateway_key_master_refs=[f"file://{self.secret_file}"]), {}),
            "hook with shared": (lambda: self.arch(), {"KINERARY_RELAY_GATEWAY_KEY_HOOK": str(self.make_hook(b"x"))}),
            "bad hook key": (lambda: self.arch(), {"KINERARY_RELAY_GATEWAY_KEY_HOOK": str(self.make_hook(b"junk\n")),
                                                   "KINERARY_RELAY_GATEWAY_KEY_MODE": "derived"}),
            "empty secret": (lambda: (self.secret_file.write_text("\n"), self.arch())[1], {}),
        }
        for label, (make_arch, env) in refusals.items():
            with self.subTest(case=label):
                self.secret_file.write_text(SHARED + "\n")
                self.make_profile()
                result = self.enroll(make_arch(), extra_env=env)
                self.assertEqual(result.returncode, 0, result.stderr)
                lines = [ln for ln in result.stderr.splitlines() if "UNENROLLED" in ln]
                self.assertEqual(len(lines), 1, result.stderr)
                self.assertRegex(lines[0], r"^companion-install-host: RELAY UNENROLLED " + PROFILE + r": \S")
                self.assertFalse(self.env_file().exists())

    # -- the hook is bounded -------------------------------------------------------------------------------------

    def stub_bin(self, name: str, body: str) -> Path:
        directory = Path(self.tmp.name) / "stubbin"
        directory.mkdir(exist_ok=True)
        stub = directory / name
        stub.write_text("#!/bin/sh\n" + body)
        stub.chmod(0o755)
        return directory

    def test_the_hook_is_run_under_a_timeout_when_one_exists_and_a_timeout_is_a_failure(self) -> None:
        self.make_profile()
        key = "ab" * 32
        hook = self.make_hook((key + "\n").encode())
        log = Path(self.tmp.name) / "timeout-argv.log"
        # A `timeout` that records what it was asked to bound and reports "timed out" (exit 124) without running it.
        directory = self.stub_bin("timeout", f"echo \"$1 $2 $3\" > '{log}'\nexit 124\n")
        env = {**self.hook_env(hook), "PATH": f"{directory}:/usr/bin:/bin"}
        result = self.enroll(self.arch(gateway_key_master_refs=None), extra_env=env)
        self.assertEqual(log.read_text().strip(), f"30 {hook} {PROFILE}")
        self.assertIn("RELAY UNENROLLED " + PROFILE, result.stderr)
        self.assertFalse(self.env_file().exists())
        self.assertNotIn(key, result.stdout + result.stderr)

    def test_without_a_timeout_command_the_hook_still_runs_and_the_missing_bound_is_said(self) -> None:
        import shutil
        self.make_profile()
        key = self.reference_key("m", PROFILE)
        hook = self.make_hook((key + "\n").encode())
        directory = Path(self.tmp.name) / "minbin"
        directory.mkdir()
        for tool in ("mktemp", "head", "tr", "touch", "mkdir", "chmod", "rm", "cat", "sh", "bash", "id", "dirname"):
            found = shutil.which(tool, path="/usr/bin:/bin")
            if found:
                (directory / tool).symlink_to(found)
        self.assertFalse((directory / "timeout").exists() or (directory / "gtimeout").exists())
        env = {**self.hook_env(hook), "PATH": str(directory)}
        result = self.enroll(self.arch(gateway_key_master_refs=None), extra_env=env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("without a time bound", result.stderr)
        self.assertEqual(self.env_values()["GATEWAY_RELAY_SECRET"], key)

    def test_an_environment_mode_that_is_set_but_not_one_of_the_three_is_refused(self) -> None:
        for value in ("", "Derived", "sharedd", " derived", "none"):
            with self.subTest(value=value):
                self.make_profile()
                result = self.enroll(self.arch(), extra_env={"KINERARY_RELAY_GATEWAY_KEY_MODE": value})
                self.assertIn("UNENROLLED", result.stderr)
                self.assertIn("KINERARY_RELAY_GATEWAY_KEY_MODE", result.stderr)
                self.assertFalse(self.env_file().exists(), "never fall back to shared when the environment names a mode")

    def test_with_neither_variable_set_nothing_changes(self) -> None:
        # The Mac and every existing test: the profile decides, the file master is read, no hook runs.
        self.make_profile()
        result = self.enroll(self.arch(gateway_key_mode="derived"))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.env_values()["GATEWAY_RELAY_SECRET"], self.reference_key(MASTER, PROFILE))


if __name__ == "__main__":
    unittest.main()
