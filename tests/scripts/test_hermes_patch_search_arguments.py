"""Patch 0008 (search arguments are values), carried and proved against a real Hermes.

`search_files` builds a command line for ripgrep, grep or find from text a model supplies: the pattern, the file filter, the
directory. ripgrep and grep read an argument that begins with `-` as an option wherever it stands, so a pattern such as
`--pre=<program>` made ripgrep run that program on every file it read, `-f<file>` loaded the search patterns from a file and
`--files` turned a search into a listing. 0008 passes a pattern with `--regexp=`, a filter with `--glob=` / `--include=`,
every path after `--`, and puts `./` in front of a directory that begins with `-` before `find`, `ls` or `test`.

Three things are asserted, and the third needs a Hermes install on this machine (skipped without one, like
tests/scripts/test_hermes_patch_profile_boundary.py):

  1. The patch is in the set after 0007, edits only the search module and carries its own test, is described in the
     README, and the runbook lists it.
  2. It names no deployment.
  3. The patch's own pytest file, run in Hermes' interpreter against a `git archive` of BASE_REV: on the tree with 0001-0007
     (stock for this patch) the unsafe cases FAIL, and with 0008 every case passes. Run with ripgrep on PATH the rg
     backends take part; without it they are skipped and the grep and find backends still decide. The interpreter needs
     pytest: where it has none, put pytest on PYTHONPATH (this test passes PYTHONPATH through) or the run is skipped.
"""
from __future__ import annotations

import os
import re
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
DEPLOYMENT = REPO / "control-plane/deployment"
PATCHES = DEPLOYMENT / "hermes-patches"
BUILD = DEPLOYMENT / "build-hermes-image.sh"
README = PATCHES / "README.md"
PATCH = PATCHES / "0008-search-arguments-are-values.patch"
HERMES_ROOT = Path.home() / ".hermes" / "hermes-agent"
HERMES_PY = HERMES_ROOT / "venv" / "bin" / "python"
BASE_REV = (PATCHES / "BASE_REV").read_text().strip()
TEST_FILE = "tests/tools/test_search_arguments_are_values.py"


def touched_files() -> list[str]:
    return re.findall(r"^\+\+\+ b/(\S+)$", PATCH.read_text(), re.M)


class ThePatchIsCarried(unittest.TestCase):
    def test_it_is_in_the_set_after_0007_and_edits_only_the_search_module(self) -> None:
        names = [p.name for p in sorted(PATCHES.glob("*.patch"))]
        self.assertIn("0007-profile-boundary.patch", names)
        self.assertIn(PATCH.name, names)
        self.assertLess(names.index("0007-profile-boundary.patch"), names.index(PATCH.name))
        self.assertEqual(sorted(touched_files()), sorted(["tools/file_operations_search.py", TEST_FILE]))

    def test_it_names_no_deployment(self) -> None:
        readme = README.read_text()
        section = readme.split("## 0008-search-arguments-are-values", 1)[1] if "## 0008-search-arguments-are-values" in readme else ""
        self.assertTrue(section, "the README has no 0008 section")
        for needle in ("/opt/kinerary", "/opt/hermes-data", "192.168.", "debian@", "kinerary-cp", "/opt/data"):
            self.assertNotIn(needle, PATCH.read_text())
            self.assertNotIn(needle, section)

    def test_the_readme_section_names_the_mechanism_every_backend_and_the_residue(self) -> None:
        text = README.read_text()
        self.assertIn("## 0008-search-arguments-are-values", text)
        section = text.split("## 0008-search-arguments-are-values", 1)[1].split("\n## ", 1)[0]
        for needle in ("--regexp=", "--glob=", "--include=", "--pre", "-f", "--files", "ripgrep", "grep", "find", "./",
                       "native", "shell", "Not covered", "test_search_arguments_are_values", "cat", "--"):
            self.assertIn(needle, section, f"the 0008 section does not say {needle!r}")

    def test_the_vm_runbook_lists_it_among_the_patches_carried(self) -> None:
        self.assertIn("0008-search-arguments-are-values", (REPO / "docs/control-plane-vm-deployment.md").read_text())

    def test_the_image_check_counts_it_without_being_edited(self) -> None:
        import hashlib
        work = Path(tempfile.mkdtemp(prefix="hermes-0008-check-"))
        try:
            files = sorted(PATCHES.glob("*.patch"))
            (work / "full").write_text("".join(f"{hashlib.sha256(f.read_bytes()).hexdigest()}  {f.name}\n" for f in files))
            (work / "without").write_text("".join(f"{hashlib.sha256(f.read_bytes()).hexdigest()}  {f.name}\n" for f in files if f != PATCH))
            ok = subprocess.run(["bash", str(DEPLOYMENT / "hermes-image-check.sh"), "--manifest", str(work / "full")], capture_output=True, text=True)
            self.assertEqual(ok.returncode, 0, ok.stderr)
            old = subprocess.run(["bash", str(DEPLOYMENT / "hermes-image-check.sh"), "--manifest", str(work / "without")], capture_output=True, text=True)
            self.assertEqual(old.returncode, 1)
            self.assertIn(PATCH.name, old.stderr)
        finally:
            shutil.rmtree(work, ignore_errors=True)


def pytest_available(env: dict[str, str]) -> bool:
    done = subprocess.run([str(HERMES_PY), "-c", "import pytest"], capture_output=True, env=env)
    return done.returncode == 0


@unittest.skipUnless(HERMES_PY.exists(), "no Hermes install on this machine (CI): the checks above still run")
class StockFailsWherePatchedPasses(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.work = Path(tempfile.mkdtemp(prefix="hermes-0008-"))
        archive = subprocess.run(["git", "-C", str(HERMES_ROOT), "archive", BASE_REV], capture_output=True)
        assert archive.returncode == 0, archive.stderr.decode()[-500:]
        through_0007 = cls.work / "through-0007"
        through_0007.mkdir()
        for p in sorted(PATCHES.glob("*.patch")):
            if p.name < PATCH.name:
                shutil.copy(p, through_0007 / p.name)
        cls.stock, cls.patched = cls.work / "stock", cls.work / "patched"
        for tree, patches in ((cls.stock, through_0007), (cls.patched, PATCHES)):
            tree.mkdir()
            subprocess.run(["tar", "-x", "-C", str(tree)], input=archive.stdout, check=True)
            done = subprocess.run(["bash", str(BUILD), "--patches", str(patches), "--apply-only", str(tree)], capture_output=True, text=True)
            assert done.returncode == 0, done.stdout + done.stderr
        # the patch's own test file, into the stock tree (it is the patch that adds it)
        shutil.copy(cls.patched / TEST_FILE, cls.stock / TEST_FILE)
        cls.scratch_home = cls.work / "home"
        cls.scratch_home.mkdir()
        cls.out = {}
        for label, tree in (("stock", cls.stock), ("patched", cls.patched)):
            cls.out[label] = cls.run_tests(tree)

    @classmethod
    def run_tests(cls, tree: Path) -> dict:
        env = {
            "PATH": os.pathsep.join([*([os.path.dirname(shutil.which("rg"))] if shutil.which("rg") else []), "/usr/bin", "/bin"]),
            "HOME": str(cls.scratch_home), "HERMES_DISABLE_LAZY_INSTALLS": "1", "PYTHONDONTWRITEBYTECODE": "1",
            "PYTHONPATH": os.pathsep.join(p for p in (str(tree), os.environ.get("PYTHONPATH", "")) if p),
        }
        if not pytest_available(env):
            raise unittest.SkipTest("Hermes' interpreter has no pytest: put it on PYTHONPATH to run this check")
        done = subprocess.run([str(HERMES_PY), "-B", "-m", "pytest", "-p", "no:cacheprovider", "-q", "--no-header", "-rfs", TEST_FILE],
                              capture_output=True, text=True, env=env, cwd=str(tree), timeout=900)
        text = done.stdout + done.stderr
        summary = re.findall(r"(\d+) (passed|failed|skipped)", text.splitlines()[-1] if text.strip() else "")
        counts = {kind: int(n) for n, kind in summary}
        failed = sorted(set(re.findall(r"^FAILED \S+?::(test_\w+)", text, re.M)))
        return {"counts": counts, "failed": failed, "text": text[-3000:]}

    @classmethod
    def tearDownClass(cls) -> None:
        shutil.rmtree(cls.work, ignore_errors=True)

    def test_the_patched_tree_passes_every_case_it_runs(self) -> None:
        out = self.out["patched"]
        self.assertEqual(out["counts"].get("failed", 0), 0, out["text"])
        self.assertGreater(out["counts"].get("passed", 0), 25, out["text"])

    def test_the_stock_tree_fails_where_an_argument_was_read_as_an_option(self) -> None:
        out = self.out["stock"]
        for case in ("test_a_pattern_that_looks_like_a_pattern_file_option_does_not_load_the_file",
                     "test_a_pattern_that_looks_like_a_preprocessor_option_is_searched_for_not_run",
                     "test_a_pattern_that_looks_like_a_listing_option_is_the_text_to_find",
                     "test_a_directory_named_with_a_leading_dash_is_a_directory",
                     "test_a_missing_root_under_a_dash_directory_lists_that_directory_for_its_hint",
                     "test_the_commands_are_built_with_values_attached_and_paths_after_double_dash"):
            self.assertIn(case, out["failed"], f"stock Hermes does not fail {case}: the test proves nothing\n{out['text']}")
        self.assertGreaterEqual(out["counts"].get("failed", 0), 8, out["text"])   # grep alone (no ripgrep installed) fails 10

    def test_what_was_already_safe_stays_safe_and_ordinary_searches_still_work_on_both(self) -> None:
        for label in ("stock", "patched"):
            failed = self.out[label]["failed"]
            for case in ("test_an_ordinary_search_and_an_ordinary_filter_still_work",
                         "test_a_file_filter_that_looks_like_an_option_filters_by_that_name",
                         "test_a_file_name_search_treats_its_text_and_its_roots_as_values"):
                self.assertNotIn(case, failed, f"{label}: {case}\n{self.out[label]['text']}")


if __name__ == "__main__":
    unittest.main()
