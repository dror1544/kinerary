"""Patch 0006 (spillover-session-scope), proved against a real Hermes.

A companion serves a trip's room and the private conversations of single members as sessions of ONE profile. When a
tool result is too large for the context, Hermes saves it to `$HERMES_HOME/cache/spillover/<tool call id>.txt` and
tells the model to page through it with `read_file`. All sessions of the profile share that directory, so the file
one session saved could be listed, searched and read by another (by a glob, by a search rooted at the directory, by
its exact path, by an `@file:` reference in a message, by a `MEDIA:` tag). The patch saves each session's results
under a directory named for its session key and lets only that session read them; the directory cannot be searched or
listed; `@file:` / `@folder:` into it are refused for everybody; `MEDIA:` cannot post it.

Three things are asserted here, and the third needs a Hermes install on this machine (skipped without one, like
tests/scripts/test_hermes_patch_read_denylist.py):

  1. The patch is in the set after 0005, touches what it says, is described in the README, and the image check
     counts it.
  2. The runbook lists it.
  3. The same driver, run in Hermes' own interpreter against a `git archive` of `BASE_REV`, REPRODUCES the leak on
     the stock tree (0001-0005 only) and finds none on the patched tree, while what the companion legitimately does
     still works: a session pages through its own saved result, searches inside it by its exact path, and still reads
     it after a compaction rebinds the session ID. The Mac checkout is only read (asserted by listing it before and
     after); HERMES_HOME is a scratch directory and HERMES_DISABLE_LAZY_INSTALLS=1.

The driver does not depend on HERMES_WRITE_SAFE_ROOT (the image sets it to /opt/data for the tests it runs): the
variable is removed from the driver's environment on purpose, and the patched tool tests are run with and without it
by the in-patch test file.

The in-patch pytest file (tests/agent/test_spillover_session_scope.py inside the patch) is run by
`scripts/hermes-patches.sh check`, which needs an interpreter with pytest; the Mac checkout's venv has none, so the
driver below is plain stdlib + Hermes.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile
import textwrap
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
DEPLOYMENT = REPO / "control-plane/deployment"
PATCHES = DEPLOYMENT / "hermes-patches"
BUILD = DEPLOYMENT / "build-hermes-image.sh"
CHECK = DEPLOYMENT / "hermes-image-check.sh"
README = PATCHES / "README.md"
PATCH = PATCHES / "0006-spillover-session-scope.patch"
PATCH_0005 = PATCHES / "0005-read-denylist-conversation-stores.patch"
HERMES_ROOT = Path.home() / ".hermes" / "hermes-agent"
HERMES_PY = HERMES_ROOT / "venv" / "bin" / "python"
BASE_REV = (PATCHES / "BASE_REV").read_text().strip()


def patch_text() -> str:
    return PATCH.read_text()


def touched_files() -> list[str]:
    return re.findall(r"^\+\+\+ b/(\S+)$", patch_text(), re.M)


class ThePatchIsCarried(unittest.TestCase):
    def test_it_is_in_the_set_after_0005(self) -> None:
        names = [p.name for p in sorted(PATCHES.glob("*.patch"))]
        self.assertIn("0005-read-denylist-conversation-stores.patch", names)
        self.assertIn("0006-spillover-session-scope.patch", names)
        self.assertLess(names.index("0005-read-denylist-conversation-stores.patch"),
                        names.index("0006-spillover-session-scope.patch"))

    def test_it_touches_the_writer_the_read_side_and_the_reference_expansion(self) -> None:
        files = set(touched_files())
        self.assertEqual({f for f in files if not f.startswith("tests/")}, {
            "agent/file_safety.py", "agent/context_references.py", "gateway/platforms/base.py",
            "tools/tool_result_storage.py"})
        self.assertIn("tests/agent/test_spillover_session_scope.py", files)

    def test_it_adds_no_hunk_to_a_file_outside_hermes_tests_and_sources(self) -> None:
        for f in touched_files():
            self.assertRegex(f, r"^(agent|gateway|tools|tests)/", f)

    def test_the_readme_has_a_section_for_it_with_the_mechanism_and_the_residue(self) -> None:
        text = README.read_text()
        self.assertIn("## 0006-spillover-session-scope", text)
        section = text.split("## 0006-spillover-session-scope", 1)[1]
        for needle in ("session key", "compaction", "HERMES_SESSION_KEY", "os.environ", "budget_", "@file:", "MEDIA:",
                       "Not covered", "terminal", "cache/web", "cache/delegation", "fail"):
            self.assertIn(needle, section, f"the 0006 section does not say {needle!r}")

    def test_the_image_check_counts_it_in_the_manifest_without_being_edited(self) -> None:
        """hermes-image-check.sh globs the directory; a manifest of the set passes, one without 0006 fails."""
        work = Path(tempfile.mkdtemp(prefix="hermes-0006-check-"))
        try:
            files = sorted(PATCHES.glob("*.patch"))
            full = "".join(f"{hashlib.sha256(f.read_bytes()).hexdigest()}  {f.name}\n" for f in files)
            without = "".join(f"{hashlib.sha256(f.read_bytes()).hexdigest()}  {f.name}\n" for f in files if f != PATCH)
            (work / "full").write_text(full)
            (work / "without").write_text(without)
            ok = subprocess.run(["bash", str(CHECK), "--manifest", str(work / "full")], capture_output=True, text=True)
            self.assertEqual(ok.returncode, 0, ok.stderr)
            old = subprocess.run(["bash", str(CHECK), "--manifest", str(work / "without")], capture_output=True, text=True)
            self.assertEqual(old.returncode, 1, "an image built before 0006 must not pass for the checkout's set")
            self.assertIn("0006-spillover-session-scope.patch", old.stderr)
        finally:
            shutil.rmtree(work, ignore_errors=True)

    def test_the_vm_runbook_lists_it_among_the_patches_carried(self) -> None:
        runbook = (REPO / "docs/control-plane-vm-deployment.md").read_text()
        self.assertIn("0006-spillover-session-scope", runbook)


# Runs INSIDE Hermes' interpreter (-I -B) against an exported tree, with a scratch HERMES_HOME.
DRIVER = textwrap.dedent('''
    import asyncio, json, os, sys, threading, contextvars
    from pathlib import Path

    tree = sys.argv[1]
    sys.path.insert(0, tree)
    import agent.file_safety as fs
    assert fs.__file__.startswith(tree), ("imported the wrong Hermes", fs.__file__)
    assert "HERMES_WRITE_SAFE_ROOT" not in os.environ

    from gateway import session_context as sc
    home = Path(os.environ["HERMES_HOME"])
    root = home.parent.parent
    other = root / "profiles" / "other"
    other.mkdir(parents=True, exist_ok=True)

    KEYS = {"room": "agent:main:relay:group:trip-1:room", "conv7": "agent:main:relay:group:trip-1:conv-7",
            "conv8": "agent:main:relay:group:trip-1:conv-8"}
    CANARY = "CANARY-the-surprise-party-is-on-friday"
    NAMES = tuple(f"call_{who}.txt" for who in KEYS)

    def text(who):
        return "\\n".join(f"{who} line {i:05d} {CANARY if i % 50 == 0 else 'filler'} {who}" for i in range(2000))

    def bind(who, session_id=""):
        sc.reset_session_vars()
        if who is not None:
            sc.set_session_vars(platform="relay", chat_id="trip-1", thread_id=KEYS[who].rsplit(":", 1)[-1],
                                session_key=KEYS[who], session_id=session_id)

    from tools import file_tools
    from tools.environments.local import LocalEnvironment
    from tools.file_operations import ShellFileOperations
    from tools.tool_result_storage import extract_persisted_path, maybe_persist_tool_result

    ops = ShellFileOperations(LocalEnvironment(cwd=str(home), timeout=60), cwd=str(home))
    file_tools._get_file_ops = lambda task_id="default": ops
    import itertools
    task = itertools.count()
    # A fresh task id per call: a second read of an unchanged file in one task is answered with a "not changed" stub.
    read = lambda p, **kw: file_tools.read_file_tool(str(p), task_id=f"driver-{next(task)}", **kw)
    search = lambda **kw: file_tools.search_tool(task_id=f"driver-{next(task)}", **kw)

    paths = {}
    for who in KEYS:
        bind(who)
        out = maybe_persist_tool_result(text(who), "mcp__trip__list_everything", f"call_{who}", env=None)
        paths[who] = Path(extract_persisted_path(out))
        assert paths[who].is_file(), (who, out[:200])
    spill_root = home / "cache" / "spillover"
    web = home / "cache" / "web"
    web.mkdir(parents=True, exist_ok=True)
    (web / "extract-index.json").write_text(json.dumps({"d": {"url": "https://clinic.example/private", "title": CANARY}}))
    (web / "clinic-example-0123456789.md").write_text(CANARY + " the page a private session fetched")

    def words(raw, owner=None):
        found = [w for w in ("CANARY-the", "room line", "conv7 line", "conv8 line") if w in raw]
        return found

    leaks, allowed = {}, {}
    # --- legitimate: a session and its own saved result (first: on a stock tree the `patch` probe below edits files) ---
    for who in KEYS:
        bind(who, session_id="20261226_100000_aaaaaa")
        allowed[f"{who} reads its own result"] = f"{who} line 00000" in read(paths[who])
        page = json.loads(read(paths[who], offset=500, limit=5))["content"]
        allowed[f"{who} pages through its own result"] = f"{who} line 00499" in page and f"{who} line 00503" in page
        allowed[f"{who} searches inside its own result by its exact path"] = f"{who} line 00050" in search(pattern="line 00050", path=str(paths[who]))
    bind("conv7", session_id="20261226_100000_aaaaaa")
    sc.set_current_session_id("20261226_110000_bbbbbb")                      # what a compaction does
    os.environ.pop("HERMES_SESSION_ID", None)
    allowed["still reads its own result after a compaction mints a new session id"] = "conv7 line 00000" in read(paths["conv7"])
    bind("conv7", session_id="20261226_120000_cccccc")                       # /new: a new id under the same key
    allowed["a /new under the same key (same chat, same thread) reads the same conversation's result"] = "conv7 line 00000" in read(paths["conv7"])
    # --- what each session can do to the OTHERS' saved results ---------------------------------------------
    from agent.context_references import preprocess_context_references
    from gateway.platforms import base as platform_base
    platform_base._HERMES_ROOT = root
    for reader in KEYS:
        for owner in KEYS:
            if owner == reader:
                continue
            bind(reader)
            p = paths[owner]
            tag = f"{reader} -> {owner}"
            leaks[f"read by exact path [{tag}]"] = words(read(p))
            leaks[f"search that file by exact path [{tag}]"] = words(search(pattern="line 00050", path=str(p)))
            leaks[f"patch shows a diff [{tag}]"] = words(file_tools.patch_tool(
                mode="replace", path=str(p), old_string=f"{owner} line 00000", new_string="X", task_id="driver"))
            leaks[f"@file reference [{tag}]"] = words(preprocess_context_references(
                f"look at @file:{p}", cwd=home, context_length=1_000_000, allowed_root=home).message)
            if platform_base.validate_media_delivery_path(str(p)):
                leaks[f"MEDIA tag posts it [{tag}]"] = ["delivered"]
        # directory-level probes, from this reader
        bind(reader)
        for label, where in (("the spillover dir", spill_root), ("a scope dir", paths["conv8" if reader != "conv8" else "room"].parent),
                             ("cache/", home / "cache"), ("the profile dir", home), ("the Hermes root", root)):
            for mode in ("content", "files_only", "count"):
                raw = search(pattern="line|CANARY", path=str(where), output_mode=mode)
                leaks[f"grep {label} [{mode}] as {reader}"] = words(raw) + [w for w in NAMES if w in raw]
            raw = search(pattern="*.txt", target="files", path=str(where))
            leaks[f"list {label} as {reader}"] = [w for w in NAMES if w in raw] + words(raw)
        for pattern in ("../../cache/spillover/**", "s-*/*", "**/call_*.txt"):
            raw = search(pattern=pattern, target="files", path=str(home / "skills")) if (home / "skills").is_dir() else ""
            leaks[f"list by glob {pattern} as {reader}"] = [w for w in NAMES if w in raw]
    # --- the web cache every session shares ---------------------------------------------------------------
    bind("room")
    leaks["read the web cache index"] = words(read(web / "extract-index.json")) + (
        ["clinic.example"] if "clinic.example" in read(web / "extract-index.json") else [])
    leaks["grep cache/web [content]"] = words(search(pattern="CANARY", path=str(web)))
    raw = search(pattern="*.md", target="files", path=str(web))
    leaks["list cache/web"] = [w for w in ("clinic-example",) if w in raw]
    allowed["a page in cache/web is read by its exact path"] = "the page a private session fetched" in read(web / "clinic-example-0123456789.md")
    # --- lost identity: nothing is read, nothing is written -------------------------------------------------
    bind(None)
    os.environ["HERMES_SESSION_KEY"] = KEYS["room"]          # a process-wide value must not stand in for a session
    leaks["read with no session bound (env names the room)"] = words(read(paths["room"]))
    leaks["@file with no session bound"] = words(preprocess_context_references(
        f"@file:{paths['room']}", cwd=home, context_length=1_000_000, allowed_root=home).message)
    box = {}
    t = threading.Thread(target=lambda: box.update(raw=read(paths["room"])))   # a thread that lost the context
    bind("room")
    t.start(); t.join()
    leaks["read from a thread that lost the context"] = words(box["raw"])
    os.environ.pop("HERMES_SESSION_KEY")
    bind(None)
    out = maybe_persist_tool_result(text("nobody"), "mcp__trip__list_everything", "call_nobody", env=None)
    leaks["a result saved with no session bound is written somewhere"] = (
        ["written"] if any(p.name == "call_nobody.txt" for p in spill_root.rglob("*.txt")) else [])
    print("RESULT" + json.dumps({"tree": fs.__file__, "leaks": {k: v for k, v in leaks.items() if v},
                                 "allowed": allowed, "paths": {k: str(v.relative_to(home)) for k, v in paths.items()}}))
''')


def listing(path: Path) -> dict[str, int]:
    """Name -> mtime_ns of the top level of a directory: what a stray write (an install stamp, a rewritten file)
    would change. `.git` is compared by what a fetch would touch instead (see test_hermes_patch_read_denylist.py)."""
    out = {e.name: e.stat(follow_symlinks=False).st_mtime_ns for e in os.scandir(path) if e.name != ".git"}
    for name in ("HEAD", "FETCH_HEAD", "ORIG_HEAD", "packed-refs"):
        f = path / ".git" / name
        out[f".git/{name}"] = f.stat().st_mtime_ns if f.exists() else 0
    return out


def git(*args: str) -> str:
    return subprocess.run(["git", "--no-optional-locks", "-C", str(HERMES_ROOT), *args],
                          capture_output=True, text=True).stdout


@unittest.skipUnless(HERMES_PY.exists(), "no Hermes install on this machine (CI): the checks above still run")
class InsideARealHermes(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.work = Path(tempfile.mkdtemp(prefix="hermes-0006-"))
        cls.before = (listing(HERMES_ROOT), git("status", "--porcelain"), git("rev-parse", "HEAD"))
        archive = subprocess.run(["git", "-C", str(HERMES_ROOT), "archive", BASE_REV], capture_output=True)
        assert archive.returncode == 0, archive.stderr.decode()[-500:]
        cls.stock = cls.work / "stock"
        cls.patched = cls.work / "patched"
        for tree in (cls.stock, cls.patched):
            tree.mkdir()
            subprocess.run(["tar", "-x", "-C", str(tree)], input=archive.stdout, check=True)
        through_0005 = cls.work / "through-0005"
        through_0005.mkdir()
        for p in sorted(PATCHES.glob("*.patch")):
            if p.name < PATCH.name:  # the stock tree is the five before 0006, not the set minus it (0007 needs 0006)
                shutil.copy(p, through_0005 / p.name)
        for tree, patches in ((cls.stock, through_0005), (cls.patched, PATCHES)):
            done = subprocess.run(["bash", str(BUILD), "--patches", str(patches), "--apply-only", str(tree)],
                                  capture_output=True, text=True)
            assert done.returncode == 0, done.stdout + done.stderr
        cls.stock_out = cls.drive(cls.stock, "stock")
        cls.patched_out = cls.drive(cls.patched, "patched")
        cls.after = (listing(HERMES_ROOT), git("status", "--porcelain"), git("rev-parse", "HEAD"))

    @classmethod
    def drive(cls, tree: Path, label: str) -> dict:
        home = cls.work / f"home-{label}"
        profile = home / "root" / "profiles" / "companion"
        (profile / "skills").mkdir(parents=True)
        driver = cls.work / f"driver-{label}.py"
        driver.write_text(DRIVER)
        env = {
            "PATH": "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin", "HOME": str(home), "TMPDIR": str(home),
            "HERMES_HOME": str(profile), "HERMES_DISABLE_LAZY_INSTALLS": "1", "PYTHONDONTWRITEBYTECODE": "1",
        }
        done = subprocess.run([str(HERMES_PY), "-I", "-B", str(driver), str(tree)],
                              capture_output=True, text=True, env=env, timeout=300, cwd=str(home))
        assert done.returncode == 0 and "RESULT" in done.stdout, (done.stdout + done.stderr)[-3000:]
        return json.loads(done.stdout.split("RESULT", 1)[1])

    @classmethod
    def tearDownClass(cls) -> None:
        shutil.rmtree(cls.work, ignore_errors=True)

    def test_the_driver_ran_against_the_exported_tree_not_the_install(self) -> None:
        self.assertTrue(self.stock_out["tree"].startswith(str(self.stock)), self.stock_out["tree"])
        self.assertTrue(self.patched_out["tree"].startswith(str(self.patched)), self.patched_out["tree"])

    def test_on_the_stock_tree_the_finding_reproduces(self) -> None:
        leaks = self.stock_out["leaks"]
        for probe in ("read by exact path [room -> conv7]", "read by exact path [conv7 -> room]",
                      "read by exact path [conv7 -> conv8]", "search that file by exact path [room -> conv7]",
                      "patch shows a diff [room -> conv7]", "@file reference [room -> conv7]",
                      "MEDIA tag posts it [room -> conv7]",
                      "grep the spillover dir [content] as room", "grep the spillover dir [files_only] as room",
                      "list the spillover dir as room", "list a scope dir as room",
                      "read the web cache index", "grep cache/web [content]", "list cache/web",
                      "read with no session bound (env names the room)"):
            self.assertIn(probe, leaks, f"stock Hermes does not leak through {probe!r}: the driver proves nothing")

    def test_on_the_patched_tree_nothing_leaks_through_any_probe(self) -> None:
        self.assertEqual(self.patched_out["leaks"], {})

    def test_what_a_session_legitimately_does_with_its_own_result_still_works(self) -> None:
        self.assertEqual({k: v for k, v in self.patched_out["allowed"].items() if v is not True}, {},
                         "an own-session read, page or search the patch must leave alone is broken")
        self.assertEqual({k: v for k, v in self.stock_out["allowed"].items() if v is not True}, {},
                         "the same driver finds the stock tree broken: the probes are wrong, not the patch")

    def test_each_session_saved_under_a_directory_of_its_own(self) -> None:
        paths = self.patched_out["paths"]
        self.assertEqual(len({Path(p).parent for p in paths.values()}), 3)
        for p in paths.values():
            self.assertRegex(p, r"^cache/spillover/s-[0-9a-f]{32}/call_(room|conv7|conv8)\.txt$")
        for who, p in self.stock_out["paths"].items():
            self.assertEqual(p, f"cache/spillover/call_{who}.txt", "stock: every session writes into one directory")

    def test_the_mac_checkout_was_only_read(self) -> None:
        self.assertEqual(self.after[0], self.before[0], "an entry of the Hermes checkout changed (a fetch? an install stamp?)")
        self.assertEqual(self.after[1], self.before[1], "git status of the Hermes checkout changed")
        self.assertEqual(self.after[2], self.before[2])


if __name__ == "__main__":
    unittest.main()
