"""scripts/relay-gateway-key-store.py — the root-only helper that derives one gateway's relay key.

It prints `hex(HMAC-SHA256(master, "kinerary-relay-gateway:v1:" + id))` and nothing else, and prints NOTHING on
stdout for every refusal. Pinned to the TypeScript derivation by the shared vector file.

Run in-process with the module's file constants and required owner patched to a temp directory and the test's own
uid (the real constants name root-owned paths): the owner check itself is exercised by setting REQUIRED_UID to a
uid the file does not have. One subprocess test runs the real script to see its argv handling and that stdout is
empty on a refusal.
"""
from __future__ import annotations

import contextlib
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
SCRIPT = REPO / "scripts" / "relay-gateway-key-store.py"
VECTORS = json.loads((REPO / "control-plane/api/test/fixtures/relay-key-vectors.json").read_text(encoding="utf-8"))
MASTER = "master-secret-one"
SHARED = "shared-secret-every-profile-holds"


def load():
    spec = importlib.util.spec_from_file_location("relay_gateway_key_store", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class KeyStore(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.mod = load()
        self.master = self.dir / "master"
        self.shared = self.dir / "shared"
        self.write(self.master, MASTER + "\n")
        self.mod.MASTER_FILE = str(self.master)
        self.mod.SHARED_SECRET_FILE = str(self.shared)  # absent until a test writes it
        self.mod.REQUIRED_UID = os.getuid()

    def tearDown(self) -> None:
        self.tmp.cleanup()

    @staticmethod
    def write(path: Path, text: str, mode: int = 0o600) -> None:
        path.write_text(text)
        path.chmod(mode)

    def run_main(self, *args: str) -> tuple[int, str, str]:
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = self.mod.main(["relay-gateway-key-store.py", *args])
        return code, out.getvalue(), err.getvalue()

    # -- the derivation -------------------------------------------------------------

    def test_prints_the_vector_key_for_every_vector_and_only_that(self) -> None:
        # The helper takes profile names only (what a companion's id always is); the relay's derivation also
        # accepts ids like `gw_abc`, so the vectors a profile name cannot be are refused here, with nothing printed.
        profile_like = [v for v in VECTORS["vectors"] if self.mod.PROFILE_NAME.fullmatch(v["id"])]
        self.assertGreaterEqual(len(profile_like), 3)
        for vector in VECTORS["vectors"]:
            with self.subTest(id=vector["id"]):
                self.write(self.master, vector["master"] + "\n")
                code, out, err = self.run_main(vector["id"])
                if vector in profile_like:
                    self.assertEqual(code, 0, err)
                    self.assertEqual(out, vector["derived"] + "\n")
                else:
                    self.assertNotEqual(code, 0)
                    self.assertEqual(out, "")
                self.assertNotIn(vector["master"], out + err)

    def test_a_shared_secret_that_differs_is_accepted(self) -> None:
        self.write(self.shared, SHARED + "\n")
        code, out, err = self.run_main("trip-example-a")
        self.assertEqual(code, 0, err)
        self.assertRegex(out, r"^[0-9a-f]{64}\n$")

    # -- the id --------------------------------------------------------------------

    def test_a_bad_id_or_argument_count_prints_nothing(self) -> None:
        bad = ["", "a", "Trip-Example", "trip:example", "kinerary-relay-gateway:v1:x", "-trip", "trip example",
               "trip/../x", "x" * 64, *VECTORS["refused_ids"]]
        for gateway_id in bad:
            with self.subTest(id=gateway_id):
                code, out, err = self.run_main(gateway_id)
                self.assertNotEqual(code, 0)
                self.assertEqual(out, "")
                self.assertNotIn(MASTER, err)
        for args in ((), ("trip-example-a", "trip-example-b"), ("trip-example-a", "/etc/other-master")):
            with self.subTest(args=args):
                code, out, _ = self.run_main(*args)
                self.assertNotEqual(code, 0)
                self.assertEqual(out, "")

    # -- the master file ------------------------------------------------------------

    def refuses(self, why: str) -> None:
        code, out, err = self.run_main("trip-example-a")
        self.assertNotEqual(code, 0, why)
        self.assertEqual(out, "", why)
        for secret in (MASTER, SHARED):
            self.assertNotIn(secret, err)

    def test_refuses_a_file_that_is_not_the_required_owner(self) -> None:
        self.mod.REQUIRED_UID = os.getuid() + 1
        self.refuses("owner")

    def test_refuses_a_file_others_can_write_or_read(self) -> None:
        for mode in (0o620, 0o602, 0o660, 0o666, 0o640, 0o604, 0o644):
            with self.subTest(mode=oct(mode)):
                self.master.chmod(mode)
                self.refuses(oct(mode))

    def test_refuses_a_symlinked_master(self) -> None:
        real = self.dir / "real"
        self.write(real, MASTER + "\n")
        self.master.unlink()
        self.master.symlink_to(real)
        self.refuses("symlink")

    def test_refuses_a_missing_empty_directory_or_non_text_master(self) -> None:
        self.master.unlink()
        self.refuses("missing")
        self.write(self.master, "\n  \n")
        self.refuses("empty")
        self.master.unlink()
        self.master.mkdir()
        self.refuses("directory")
        self.master.rmdir()
        self.master.write_bytes(b"\xff\xfe\x00bad")
        self.master.chmod(0o600)
        self.refuses("not text")
        self.write(self.master, "x" * 5000)
        self.refuses("too long")

    def test_refuses_a_master_equal_to_the_shared_secret(self) -> None:
        self.write(self.shared, MASTER + "\n")
        self.refuses("equal")

    def test_a_shared_secret_file_that_is_present_but_unusable_is_a_refusal_not_a_skip(self) -> None:
        self.write(self.shared, SHARED + "\n", 0o644)
        self.refuses("shared readable by others")
        self.shared.unlink()
        self.shared.symlink_to(self.master)
        self.refuses("shared is a symlink")

    # -- the real script ------------------------------------------------------------

    def run_script(self, *args: str) -> subprocess.CompletedProcess:
        return subprocess.run([sys.executable, "-I", str(SCRIPT), *args], capture_output=True, text=True, timeout=30)

    def test_the_script_itself_prints_nothing_without_root_files_and_never_a_key_on_stderr(self) -> None:
        # The constants name root-owned /etc paths. Unless this host has them, the real script refuses with an empty stdout.
        if Path(self.mod.__dict__.get("MASTER_FILE", "")) != self.master:  # pragma: no cover - always true here
            self.skipTest("constants patched")
        real = load()
        if Path(real.MASTER_FILE).exists():
            self.skipTest("this host has the real master file")
        result = self.run_script("trip-example-a")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, "")
        self.assertEqual(self.run_script().stdout, "")
        self.assertNotEqual(self.run_script().returncode, 0)

    def test_the_script_is_executable_with_an_isolated_interpreter(self) -> None:
        self.assertTrue(os.access(SCRIPT, os.X_OK))
        self.assertEqual(SCRIPT.read_text().splitlines()[0], "#!/usr/bin/python3 -I")


if __name__ == "__main__":
    unittest.main()
