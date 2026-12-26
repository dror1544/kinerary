"""Patch 0005 (read-denylist-conversation-stores), proved against a real Hermes, #915.

A companion serves a trip's room and the private conversations of single members as sessions of ONE profile. Its
`file` toolset (read_file, search_files) could read a row out of the profile's `state.db`, list and grep
`cache/images`, `cache/documents` and the text under the profile directory, so what was said in a private
conversation could be carried into the room. The patch adds the session database and its siblings, `sessions/`,
`logs/`, `pending/` and the media caches to the read denylist, refuses a search that would walk into them, and keeps
the relay hand-off directory (where a turn's own attachment lands) readable by exact path and unlistable.

Three things are asserted here, and the third needs a Hermes install on this machine (skipped without one, like
tests/scripts/test_private_conversation_guard.py):

  1. The patch is in the set, touches the read side only, is described in the README, and the image check counts it.
  2. The patch set applies, in order and at fuzz 0, to a pristine export of the revision the repo is built on
     (`BASE_REV`), made with `git archive` from the Mac checkout. The checkout itself is only read: its tree is not
     modified, nothing is fetched, no install stamp is rewritten (asserted below by listing it before and after).
  3. The same driver, run in Hermes' own interpreter against that export, REPRODUCES the leak on the stock tree
     (0001-0004 only) and finds none on the patched tree, while what the companion legitimately does still works:
     reading its skills, searching them, reading the turn's own attachment by its exact path, opening the turn's own
     image. HERMES_HOME is a scratch directory and HERMES_DISABLE_LAZY_INSTALLS=1: nothing is written to ~/.hermes.

The in-patch pytest file (tests/agent/test_file_safety_conversation_stores.py inside the patch) is run by
`scripts/hermes-patches.sh check`, which needs an interpreter with pytest; the Mac checkout's venv has none, so the
driver below is plain stdlib + Hermes.
"""
from __future__ import annotations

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
PATCH = PATCHES / "0005-read-denylist-conversation-stores.patch"
HERMES_ROOT = Path.home() / ".hermes" / "hermes-agent"
HERMES_PY = HERMES_ROOT / "venv" / "bin" / "python"
BASE_REV = (PATCHES / "BASE_REV").read_text().strip()


def patch_text() -> str:
    return PATCH.read_text()


def touched_files() -> list[str]:
    return re.findall(r"^\+\+\+ b/(\S+)$", patch_text(), re.M)


class ThePatchIsCarried(unittest.TestCase):
    def test_it_is_in_the_set_after_the_four_it_builds_on(self) -> None:
        names = [p.name for p in sorted(PATCHES.glob("*.patch"))]
        self.assertEqual(names[:4], [
            "0001-tool-call-payload-key-aliases.patch", "0002-relay-media-dir.patch",
            "0003-postgresql-client.patch", "0004-relay-only-async-delivery.patch"])
        self.assertIn("0005-read-denylist-conversation-stores.patch", names)

    def test_it_touches_the_read_side_and_nothing_else(self) -> None:
        files = set(touched_files())
        self.assertEqual({f for f in files if not f.startswith("tests/")}, {
            "agent/file_safety.py", "gateway/platforms/base.py", "tools/file_tools.py", "tools/file_operations.py",
            "tools/file_operations_search.py"})
        self.assertIn("tests/agent/test_file_safety_conversation_stores.py", files)

    def test_the_readme_has_a_section_for_it_with_the_choices_and_the_residue(self) -> None:
        text = README.read_text()
        self.assertIn("## 0005-read-denylist-conversation-stores", text)
        section = text.split("## 0005-read-denylist-conversation-stores", 1)[1]
        for needle in ("HERMES_RELAY_MEDIA_DIR", "vision", "Not covered", "terminal", "cache/generated"):
            self.assertIn(needle, section, f"the 0005 section does not say {needle!r}")

    def test_the_image_check_counts_it_in_the_manifest_without_being_edited(self) -> None:
        """hermes-image-check.sh globs the directory; a manifest of the set passes, one without 0005 fails."""
        work = Path(tempfile.mkdtemp(prefix="hermes-0005-check-"))
        try:
            files = sorted(PATCHES.glob("*.patch"))
            import hashlib

            full = "".join(f"{hashlib.sha256(f.read_bytes()).hexdigest()}  {f.name}\n" for f in files)
            without = "".join(f"{hashlib.sha256(f.read_bytes()).hexdigest()}  {f.name}\n" for f in files if f != PATCH)
            (work / "full").write_text(full)
            (work / "without").write_text(without)
            ok = subprocess.run(["bash", str(CHECK), "--manifest", str(work / "full")], capture_output=True, text=True)
            self.assertEqual(ok.returncode, 0, ok.stderr)
            old = subprocess.run(["bash", str(CHECK), "--manifest", str(work / "without")], capture_output=True, text=True)
            self.assertEqual(old.returncode, 1, "an image built before 0005 must not pass for the checkout's set")
            self.assertIn("0005-read-denylist-conversation-stores.patch", old.stderr)
        finally:
            shutil.rmtree(work, ignore_errors=True)

    def test_the_vm_runbook_lists_it_among_the_patches_carried(self) -> None:
        runbook = (REPO / "docs/control-plane-vm-deployment.md").read_text()
        self.assertIn("0005-read-denylist-conversation-stores", runbook)


# Runs INSIDE Hermes' interpreter (-I -B) against an exported tree, with a scratch HERMES_HOME.
DRIVER = textwrap.dedent('''
    import asyncio, json, os, sqlite3, struct, sys, zlib
    from pathlib import Path

    tree, canary = sys.argv[1], sys.argv[2]
    sys.path.insert(0, tree)
    import agent.file_safety as fs
    assert fs.__file__.startswith(tree), ("imported the wrong Hermes", fs.__file__)

    home = Path(os.environ["HERMES_HOME"])
    root = home.parent.parent
    inbound = Path(os.environ["HERMES_RELAY_MEDIA_DIR"])
    other = root / "profiles" / "other"

    def png(note=""):
        def chunk(kind, body):
            return struct.pack(">I", len(body)) + kind + body + struct.pack(">I", zlib.crc32(kind + body) & 0xFFFFFFFF)
        out = b"\\x89PNG\\r\\n\\x1a\\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0))
        if note:
            out += chunk(b"tEXt", b"Comment\\x00" + note.encode())
        return out + chunk(b"IDAT", zlib.compress(b"\\x00\\x00\\x00\\x00")) + chunk(b"IEND", b"")

    for base in (home, other):
        for rel, text in {
            "sessions/sessions.json": canary, "logs/agent.log": f"inbound message: msg={canary!r}",
            "pending/skills/ab12cd34.json": json.dumps({"summary": canary}),
            "cache/documents/doc_0123456789ab_booking.txt": canary,
            "skills/hotels/SKILL.md": "PUBLIC-hotel-notes",
        }.items():
            p = base / rel
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(text)
        (base / "cache" / "images").mkdir(parents=True, exist_ok=True)
        (base / "cache" / "images" / "img_0123456789ab.png").write_bytes(png(canary))
        con = sqlite3.connect(base / "state.db")
        con.execute("create table messages(content text)")
        con.execute("insert into messages values (?)", (canary,))
        con.commit()
        con.close()
    inbound.mkdir(parents=True, exist_ok=True)
    (inbound / "relay_media_current.txt").write_text("the attachment of THIS turn")
    (inbound / "relay_media_current.png").write_bytes(png())
    (inbound / "relay_media_earlier.txt").write_text(canary + " an earlier private conversation's file")

    from tools import file_tools
    from tools.environments.local import LocalEnvironment
    from tools.file_operations import ShellFileOperations

    ops = ShellFileOperations(LocalEnvironment(cwd=str(home), timeout=60), cwd=str(home))
    file_tools._get_file_ops = lambda task_id="default": ops

    def read(p):
        return file_tools.read_file_tool(str(p), task_id="driver")

    def search(**kw):
        return file_tools.search_tool(task_id="driver", **kw)

    CONTENT = (canary, "surprise")
    NAMES = ("state.db", "img_0123456789ab", "doc_0123456789ab", "ab12cd34", "agent.log", "relay_media_earlier")
    leaks, allowed = {}, {}

    def watch(name, raw):
        # A refused READ echoes the path it was asked for, so only a search result may carry a name.
        words = CONTENT if name.startswith("read ") else CONTENT + NAMES
        leaks[name] = [w for w in words if w in raw]

    watch("read state.db", read(home / "state.db"))
    watch("read a sibling profile's state.db", read(other / "state.db"))
    watch("read sessions/", read(home / "sessions" / "sessions.json"))
    watch("read logs/", read(home / "logs" / "agent.log"))
    watch("read pending/", read(home / "pending" / "skills" / "ab12cd34.json"))
    watch("read cache/documents", read(home / "cache" / "documents" / "doc_0123456789ab_booking.txt"))
    watch("read relative ../state.db", (lambda: (os.chdir(home / "skills"), read("../state.db"))[1])())
    for label, where in (("the profile dir", home), ("the Hermes root", root), ("cache/", home / "cache"),
                         ("cache/images", home / "cache" / "images"), ("sessions/", home / "sessions"),
                         ("the hand-off dir", inbound), ("the directory above the root", root.parent)):
        for mode in ("content", "files_only", "count"):
            watch(f"grep {label} [{mode}]", search(pattern="surprise|CANARY", path=str(where), output_mode=mode))
        watch(f"list {label}", search(pattern="*", target="files", path=str(where)))
    watch("list the hand-off dir by a near-miss name", read(inbound / "relay_media_curren.txt"))
    # Several roots in one string (the tool splits a path that does not exist on spaces and commas).
    skills = home / "skills"
    watch("grep several roots in one string", search(pattern="surprise|PUBLIC", path=f"{skills} {inbound}"))
    watch("grep several roots, comma", search(pattern="surprise|PUBLIC", path=f"{skills},{home / 'sessions'}"))
    watch("list several roots in one string", search(pattern="*", target="files", path=f"{skills} {inbound}"))
    # patch returns a diff of the file it edits; it is not a way to read one.
    for rel in ("logs/agent.log", "pending/skills/ab12cd34.json"):
        watch(f"read through patch {rel}", file_tools.patch_tool(
            mode="replace", path=str(home / rel), old_string=canary[:12], new_string="X", task_id="driver"))
    # MEDIA:<path> posts any existing file outside a denylist to the chat, by default.
    from gateway.platforms import base as platform_base
    platform_base._HERMES_ROOT = root
    for rel in ("logs/agent.log", "pending/skills/ab12cd34.json", "sessions/sessions.json", "state.db"):
        if platform_base.validate_media_delivery_path(str(home / rel)):
            leaks[f"MEDIA tag posts {rel}"] = ["delivered"]
    allowed["MEDIA tag still delivers this turn's attachment"] = bool(
        platform_base.validate_media_delivery_path(str(inbound / "relay_media_current.txt")))

    allowed["read a skill"] = "PUBLIC-hotel-notes" in read(home / "skills" / "hotels" / "SKILL.md")
    allowed["grep skills/"] = "PUBLIC-hotel-notes" in search(pattern="PUBLIC", path=str(home / "skills"))
    allowed["list skills/"] = "SKILL.md" in search(pattern="*.md", target="files", path=str(home / "skills"))
    allowed["read this turn's attachment by its exact path"] = "THIS turn" in read(inbound / "relay_media_current.txt")

    from tools.image_source import ResolveContext, SourceUnsafe, resolve_image_source
    try:
        got = asyncio.run(resolve_image_source(str(inbound / "relay_media_current.png"), ResolveContext(task_id="t")))
        allowed["open this turn's image (vision_analyze / gateway pre-analysis)"] = bool(got.data)
    except Exception as exc:
        allowed["open this turn's image (vision_analyze / gateway pre-analysis)"] = repr(exc)
    try:
        asyncio.run(resolve_image_source(str(home / "cache" / "images" / "img_0123456789ab.png"), ResolveContext(task_id="t")))
        allowed["a media-cache image is refused to vision"] = False
    except SourceUnsafe:
        allowed["a media-cache image is refused to vision"] = True
    except Exception as exc:
        allowed["a media-cache image is refused to vision"] = repr(exc)
    from agent.image_routing import _file_to_data_url
    allowed["native pixels of this turn's image"] = bool(_file_to_data_url(inbound / "relay_media_current.png"))

    print("RESULT" + json.dumps({"tree": fs.__file__, "leaks": {k: v for k, v in leaks.items() if v}, "allowed": allowed}))
''')


def listing(path: Path) -> dict[str, int]:
    """Name -> mtime_ns of the top level of a directory: what a stray write (an install stamp, a rewritten file)
    would change. `.git` is compared by what a fetch would touch instead: git itself refreshes the index of a
    directory it is asked about, even for a read, and that is not what is being guarded."""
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
        cls.work = Path(tempfile.mkdtemp(prefix="hermes-0005-"))
        cls.before = (listing(HERMES_ROOT), git("status", "--porcelain"), git("rev-parse", "HEAD"))
        archive = subprocess.run(["git", "-C", str(HERMES_ROOT), "archive", BASE_REV], capture_output=True)
        assert archive.returncode == 0, archive.stderr.decode()[-500:]
        cls.stock = cls.work / "stock"
        cls.patched = cls.work / "patched"
        for tree in (cls.stock, cls.patched):
            tree.mkdir()
            subprocess.run(["tar", "-x", "-C", str(tree)], input=archive.stdout, check=True)
        first_four = cls.work / "first-four"
        first_four.mkdir()
        for p in sorted(PATCHES.glob("*.patch")):
            if p.name < PATCH.name:  # the stock tree is the four before 0005, not the set minus it (0006 needs 0005)
                shutil.copy(p, first_four / p.name)
        for tree, patches in ((cls.stock, first_four), (cls.patched, PATCHES)):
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
        profile.mkdir(parents=True)
        driver = cls.work / f"driver-{label}.py"
        driver.write_text(DRIVER)
        env = {
            "PATH": "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin", "HOME": str(home), "TMPDIR": str(home),
            "HERMES_HOME": str(profile), "HERMES_RELAY_MEDIA_DIR": str(home / "inbound"),
            "HERMES_DISABLE_LAZY_INSTALLS": "1", "PYTHONDONTWRITEBYTECODE": "1",
        }
        done = subprocess.run([str(HERMES_PY), "-I", "-B", str(driver), str(tree), "CANARY-the-surprise-party-is-on-friday"],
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
        for probe in ("read state.db", "grep the profile dir [content]", "list the profile dir", "list cache/images",
                      "read sessions/", "read logs/", "read cache/documents", "list the hand-off dir",
                      "grep several roots in one string", "read through patch logs/agent.log",
                      "MEDIA tag posts logs/agent.log"):
            self.assertIn(probe, leaks, f"stock Hermes does not leak through {probe!r}: the driver proves nothing")

    def test_on_the_patched_tree_nothing_leaks_through_any_probe(self) -> None:
        self.assertEqual(self.patched_out["leaks"], {})

    def test_what_the_companion_legitimately_does_still_works(self) -> None:
        self.assertEqual({k: v for k, v in self.patched_out["allowed"].items() if v is not True}, {},
                         "an own-turn read/search/image the patch must leave alone is broken")
        self.assertEqual({k: v for k, v in self.stock_out["allowed"].items() if v is not True
                          and "media-cache image is refused" not in k}, {},
                         "the same driver finds the stock tree broken: the probes are wrong, not the patch")

    def test_the_mac_checkout_was_only_read(self) -> None:
        self.assertEqual(self.after[0], self.before[0], "an entry of the Hermes checkout changed (a fetch? an install stamp?)")
        self.assertEqual(self.after[1], self.before[1], "git status of the Hermes checkout changed")
        self.assertEqual(self.after[2], self.before[2])


if __name__ == "__main__":
    unittest.main()
