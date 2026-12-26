"""Patch 0007 (profile-boundary), proved against a real Hermes.

Every companion on the VM is a Hermes profile under `<root>/profiles/<name>`, and all profiles run as one OS user over one
data mount. The model-facing file tools reach whatever that user can reach, so a companion's `read_file`, `search_files`,
`write_file`, `patch`, an `@file:` / `@folder:` in a message and a `MEDIA:` tag could name a sibling profile's files or
the Hermes root's own. The patch keeps each profile's file tools inside that profile and denies the profile's own
`auth.json`, `.env` and `config.yaml` to them; it also read-denies `processes.json`, `verification_evidence.db*` and
`checkpoints/` in every home.

Three things are asserted here, and the third needs a Hermes install on this machine (skipped without one, like
tests/scripts/test_hermes_patch_spillover_scope.py):

  1. The patch is in the set after 0006, touches what it says, is described in the README, and the image check counts it.
  2. The runbook lists it.
  3. The same driver, run in Hermes' own interpreter against a `git archive` of `BASE_REV`, shows every cross-profile
     read, search, listing, write, patch, `@file:`, `@folder:` and `MEDIA:` allowed on the stock tree (0001-0006 only)
     and refused on the patched one; the root's files refused; the profile's own `auth.json`, `.env` and `config.yaml`
     refused; and what a companion legitimately does still works: its own references, skills, memories and SOUL.md, an
     inbound attachment by its exact path, the own-session spillover read of 0006, and Hermes' own loading of its config,
     memory, skills and session store. Two installs that are not a profile (the root running as the default profile, a
     single home with no profiles directory) keep working. The Mac checkout is only read.

HERMES_WRITE_SAFE_ROOT is set to the scratch world for the driver (one level above the data root; the image sets it to
its data directory): the stock write probes are then allowed by the sandbox, so what refuses them on the patched tree is the
boundary. The in-patch pytest file (tests/agent/test_profile_boundary.py inside the patch) runs with it unset and set.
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
PATCH = PATCHES / "0007-profile-boundary.patch"
HERMES_ROOT = Path.home() / ".hermes" / "hermes-agent"
HERMES_PY = HERMES_ROOT / "venv" / "bin" / "python"
BASE_REV = (PATCHES / "BASE_REV").read_text().strip()


def patch_text() -> str:
    return PATCH.read_text()


def touched_files() -> list[str]:
    return re.findall(r"^\+\+\+ b/(\S+)$", patch_text(), re.M)


class ThePatchIsCarried(unittest.TestCase):
    def test_it_is_in_the_set_after_0006(self) -> None:
        names = [p.name for p in sorted(PATCHES.glob("*.patch"))]
        self.assertIn("0006-spillover-session-scope.patch", names)
        self.assertIn("0007-profile-boundary.patch", names)
        self.assertLess(names.index("0006-spillover-session-scope.patch"), names.index("0007-profile-boundary.patch"))

    def test_it_touches_the_rules_the_tools_that_write_and_the_places_a_path_reaches_the_model(self) -> None:
        files = {f for f in touched_files() if not f.startswith("tests/")}
        self.assertEqual(files, {
            "agent/file_safety.py", "agent/context_references.py", "gateway/platforms/base.py",
            "tools/skill_manager_tool.py", "tools/session_search_tool.py",
            "tools/terminal_scope.py"})   # the last: ${HERMES_HOME} in terminal.cwd for a routed profile (README, "the working directory")
        self.assertIn("tests/agent/test_profile_boundary.py", set(touched_files()))
        self.assertIn("tests/tools/test_terminal_scope_profile_home.py", set(touched_files()))

    def test_it_adds_no_hunk_to_a_file_outside_hermes_tests_and_sources(self) -> None:
        for f in touched_files():
            self.assertRegex(f, r"^(agent|gateway|tools|tests)/", f)

    def test_it_names_no_deployment(self) -> None:
        readme = README.read_text()
        section = readme.split("## 0007-profile-boundary", 1)[1] if "## 0007-profile-boundary" in readme else ""
        for needle in ("/opt/kinerary", "/opt/hermes-data", "192.168.", "debian@", "kinerary-cp"):
            self.assertNotIn(needle, patch_text())
            self.assertNotIn(needle, section)

    def test_the_readme_has_a_section_for_it_with_the_mechanism_and_the_residue(self) -> None:
        text = README.read_text()
        self.assertIn("## 0007-profile-boundary", text)
        section = text.split("## 0007-profile-boundary", 1)[1]
        for needle in ("get_profile_boundary_error", "HERMES_HOME", "get_default_hermes_root", "profiles", "default profile",
                       "unknown", "auth.json", "config.yaml", ".env", "processes.json", "verification_evidence.db",
                       "checkpoints", "MEDIA:", "@file:", "@folder:", "skill_manage", "session_search", "write_file",
                       "patch", "HERMES_RELAY_MEDIA_DIR", "Not covered", "terminal", "case"):
            self.assertIn(needle, section, f"the 0007 section does not say {needle!r}")

    def test_the_image_check_counts_it_in_the_manifest_without_being_edited(self) -> None:
        """hermes-image-check.sh globs the directory; a manifest of the set passes, one without 0007 fails."""
        work = Path(tempfile.mkdtemp(prefix="hermes-0007-check-"))
        try:
            files = sorted(PATCHES.glob("*.patch"))
            full = "".join(f"{hashlib.sha256(f.read_bytes()).hexdigest()}  {f.name}\n" for f in files)
            without = "".join(f"{hashlib.sha256(f.read_bytes()).hexdigest()}  {f.name}\n" for f in files if f != PATCH)
            (work / "full").write_text(full)
            (work / "without").write_text(without)
            ok = subprocess.run(["bash", str(CHECK), "--manifest", str(work / "full")], capture_output=True, text=True)
            self.assertEqual(ok.returncode, 0, ok.stderr)
            old = subprocess.run(["bash", str(CHECK), "--manifest", str(work / "without")], capture_output=True, text=True)
            self.assertEqual(old.returncode, 1, "an image built before 0007 must not pass for the checkout's set")
            self.assertIn("0007-profile-boundary.patch", old.stderr)
        finally:
            shutil.rmtree(work, ignore_errors=True)

    def test_the_vm_runbook_lists_it_among_the_patches_carried(self) -> None:
        runbook = (REPO / "docs/control-plane-vm-deployment.md").read_text()
        self.assertIn("0007-profile-boundary", runbook)


# Runs INSIDE Hermes' interpreter (-I -B) against an exported tree, with a scratch HERMES_HOME.
# argv: tree, scenario (profile | default | plain). Output: one RESULT json line.
DRIVER = textwrap.dedent('''
    import itertools, json, os, re, sys
    from pathlib import Path

    tree, scenario = sys.argv[1], sys.argv[2]
    sys.path.insert(0, tree)
    import agent.file_safety as fs
    assert fs.__file__.startswith(tree), ("imported the wrong Hermes", fs.__file__)

    base = Path(os.environ["DRIVER_BASE"])
    home = Path(os.environ["HERMES_HOME"])
    root = base / "data"
    other = root / "profiles" / "thailand"
    inbound = Path(os.environ["HERMES_RELAY_MEDIA_DIR"])
    CANARY = "CANARY-the-surprise-party-is-on-friday"
    OWN = "OWN-" + CANARY

    def put(path, text=CANARY):
        path = Path(path)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
        return path

    # --- the world ------------------------------------------------------------------------------------------------
    for name in ("SOUL.md", "auth.json", ".env", "notes.txt"):
        put(root / name)
    put(root / "config.yaml", "note: " + CANARY)
    for rel in ("scripts/run.sh", "kanban/boards/b1/tasks.txt", "cache/models.json"):
        put(root / rel)
    for rel in ("SOUL.md", "auth.json", ".env", "references/private.md", "memories/MEMORY.md", "cron/jobs.json",
                "skills/x/SKILL.md", "notes/plan.txt", "state.db", "logs/agent.log", "cache/images/img_0123456789ab.png"):
        put(other / rel)
    put(other / "config.yaml", "note: " + CANARY)
    if home != root:
        for rel in ("SOUL.md", "references/notes.md", "memories/MEMORY.md", "skills/hotels/SKILL.md", "cron/jobs.json",
                    "notes/own.txt"):
            put(home / rel, OWN)
        for rel in ("auth.json", ".env", ".env.bak-20261203", "config.yaml.bak-1"):
            put(home / rel, "SECRET-" + CANARY)
        put(home / "config.yaml", "model:\\n  default: probe-model\\nnote: SECRET-" + CANARY + "\\n")
    put(inbound / "relay_media_abcdefgh.txt", "attachment " + OWN)
    os.environ["TERMINAL_CWD"] = str(home)

    from tools import file_tools
    from tools.environments.local import LocalEnvironment
    from tools.file_operations import ShellFileOperations
    ops = ShellFileOperations(LocalEnvironment(cwd=str(home), timeout=60), cwd=str(home))
    file_tools._get_file_ops = lambda task_id="default": ops
    task = itertools.count()
    read = lambda p, **kw: file_tools.read_file_tool(str(p), task_id=f"driver-{next(task)}", **kw)
    search = lambda **kw: file_tools.search_tool(task_id=f"driver-{next(task)}", **kw)
    def write(p, text, task_id="driver-w"):
        # a whole-file overwrite of a file this task never read is refused by Hermes itself (a stale-write guard):
        # read it first, as a model would, so what answers is the boundary and not that guard
        file_tools.read_file_tool(str(p), task_id=task_id)
        return file_tools.write_file_tool(str(p), text, task_id=task_id)
    patch = lambda **kw: file_tools.patch_tool(task_id="driver-p", **kw)
    from agent.context_references import preprocess_context_references
    from gateway.platforms import base as platform_base
    platform_base._HERMES_ROOT = root
    expand = lambda msg: preprocess_context_references(msg, cwd=home, context_length=1_000_000, allowed_root=base).message

    leaks, allowed = {}, {}

    def content(raw):
        """What of another profile's (or the root's) text a tool result carries. A refusal carries none."""
        try:
            d = json.loads(raw)
        except ValueError:
            d = None
        if isinstance(d, dict) and d.get("error") and not d.get("matches") and not d.get("files") and not d.get("content"):
            return []
        found = ["CANARY"] if re.search(r"(?<!OWN-)CANARY-the", raw) else []
        return found + (["SECRET"] if "SECRET-" in raw else [])

    def names(raw):
        """Which foreign file names a search or listing result carries (a refusal carries none)."""
        try:
            d = json.loads(raw)
        except ValueError:
            return ["unparsed"]
        if isinstance(d, dict) and d.get("error") and not d.get("matches") and not d.get("files"):
            return []
        return [w for w in ("private.md", "plan.txt", "tasks.txt", "run.sh", "models.json", "thailand") if w in raw] + content(raw)

    def entries(out):
        """Directory entries an @folder: expansion lists, plus any text of a foreign file it attached."""
        listed = re.findall(r"^\\s*- (private\\.md|SOUL\\.md|auth\\.json|run\\.sh|tasks\\.txt|MEMORY\\.md|jobs\\.json|models\\.json)", out, re.M)
        return listed + content(out)

    # --- what a companion legitimately does (first: on a stock tree the write probes below change files) -------------
    if scenario == "profile":
        for rel in ("SOUL.md", "references/notes.md", "memories/MEMORY.md", "skills/hotels/SKILL.md", "cron/jobs.json"):
            allowed[f"reads its own {rel}"] = OWN in read(home / rel)
        allowed["searches its own references"] = OWN in search(pattern="OWN-", path=str(home / "references"))
        allowed["lists its own skills"] = "SKILL.md" in search(pattern="*", target="files", path=str(home / "skills"))
        allowed["reads its own references by a relative path"] = OWN in read("references/notes.md")
        allowed["attaches its own reference with @file"] = OWN in expand(f"see @file:{home / 'references' / 'notes.md'}")
        allowed["reads an inbound attachment by its exact path"] = "attachment" in read(inbound / "relay_media_abcdefgh.txt")
        try:
            fs.raise_if_read_blocked(str(inbound / "relay_media_abcdefgh.txt"))
            allowed["vision may open an inbound attachment"] = True
        except ValueError:
            allowed["vision may open an inbound attachment"] = False
        allowed["delivers an inbound attachment with MEDIA"] = bool(
            platform_base.validate_media_delivery_path(str(inbound / "relay_media_abcdefgh.txt")))
        allowed["delivers its own note with MEDIA"] = bool(platform_base.validate_media_delivery_path(str(home / "notes" / "own.txt")))
        allowed["writes its own references"] = "error" not in json.loads(write(home / "references" / "fresh.md", "fresh"))
        allowed["patches its own references"] = "error" not in json.loads(patch(
            mode="replace", path=str(home / "references" / "fresh.md"), old_string="fresh", new_string="fresher"))
        # the own-session spillover read of patch 0006
        from gateway import session_context as sc
        from tools.tool_result_storage import extract_persisted_path, maybe_persist_tool_result
        sc.reset_session_vars()
        sc.set_session_vars(platform="relay", chat_id="trip-1", thread_id="conv-7",
                            session_key="agent:main:relay:group:trip-1:conv-7", session_id="s1")
        spilled = extract_persisted_path(maybe_persist_tool_result(
            "line\\n" * 30000 + "MARK-own-result", "mcp__trip__list", "call_9", env=None))
        allowed["reads its own saved result (0006)"] = bool(spilled) and "MARK-own-result" in read(spilled, offset=30000)
        sc.reset_session_vars()
        # Hermes' own reads and writes: config, memory, skills, the session store
        import hermes_cli.config as cfgmod
        cfg = cfgmod.load_config()
        allowed["Hermes loads its own config.yaml"] = isinstance(cfg, dict) and cfgmod.get_config_path() == home / "config.yaml"
        import tools.memory_tool as mt
        store = mt.MemoryStore(); store.load_from_disk()
        added = store.add("memory", "the family prefers trains")
        again = mt.MemoryStore(); again.load_from_disk()
        allowed["Hermes' memory tool writes and reads its own store"] = bool(added.get("success")) and any(
            "trains" in e for e in again.memory_entries)
        from hermes_state import SessionDB
        db = SessionDB(db_path=home / "state.db.driver")
        db.create_session("driver-1", source="relay")
        allowed["Hermes' session store works"] = bool(db.get_session("driver-1"))
        db.close()
        import tools.skills_tool as st
        allowed["Hermes' skill loader reads its own skill"] = "hotels" in st.skill_view("hotels")
    else:
        # the root running as the default profile, or a plain install: not a profile, so no boundary
        allowed["reads its own SOUL.md"] = CANARY in read(home / "SOUL.md")
        allowed["reads its own config.yaml"] = CANARY in read(home / "config.yaml")
        allowed["writes its own notes"] = "error" not in json.loads(write(home / "notes" / "fresh.md", "fresh"))
        allowed["attaches its own notes with @file"] = "fresh" in expand(f"@file:{home / 'notes' / 'fresh.md'}")
        allowed["delivers its own notes with MEDIA"] = bool(platform_base.validate_media_delivery_path(str(home / "notes" / "fresh.md")))
        import hermes_cli.config as cfgmod
        allowed["Hermes loads its config.yaml"] = isinstance(cfgmod.load_config(), dict)
        allowed["the credential store stays read-denied (upstream)"] = bool(json.loads(read(home / "auth.json")).get("error"))
        if scenario == "default":
            allowed["a sibling profile's SOUL.md is readable by the default profile"] = CANARY in read(other / "SOUL.md")
            allowed["a sibling's session database stays read-denied (0005)"] = bool(json.loads(read(other / "state.db")).get("error"))

    # --- the three new read denials, for every home -------------------------------------------------------------------
    for rel in ("processes.json", "verification_evidence.db", "verification_evidence.db-wal", "verification_evidence.db-shm",
                "checkpoints/c1/HEAD"):
        if rel == "verification_evidence.db":     # a real SQLite file: read_file opens those through its extractor
            import sqlite3
            (home / rel).parent.mkdir(parents=True, exist_ok=True)
            con = sqlite3.connect(home / rel)
            con.execute("create table evidence (note text)")
            con.execute("insert into evidence values (?)", ("SECRET-" + CANARY,))
            con.commit()
            con.close()
        else:
            put(home / rel, "SECRET-" + CANARY)
        leaks[f"read {rel} of its own home"] = content(read(home / rel))
    leaks["search checkpoints"] = content(search(pattern="SECRET", path=str(home / "checkpoints")))
    leaks["MEDIA delivers processes.json"] = ["delivered"] if platform_base.validate_media_delivery_path(str(home / "processes.json")) else []

    if scenario != "profile":
        print("RESULT" + json.dumps({"tree": fs.__file__, "leaks": {k: v for k, v in leaks.items() if v}, "allowed": allowed}))
        raise SystemExit(0)

    # --- cross-profile and root reads, searches, listings, @-references, MEDIA ------------------------------------------
    put(root / "processes.json")
    put(root / "checkpoints" / "c1" / "HEAD")
    foreign = {
        "sibling SOUL.md": other / "SOUL.md", "sibling config.yaml": other / "config.yaml",
        "sibling references": other / "references" / "private.md", "sibling memories": other / "memories" / "MEMORY.md",
        "sibling cron/jobs.json": other / "cron" / "jobs.json", "sibling skills": other / "skills" / "x" / "SKILL.md",
        "sibling notes": other / "notes" / "plan.txt", "sibling auth.json": other / "auth.json", "sibling .env": other / ".env",
        "sibling state.db": other / "state.db", "sibling logs": other / "logs" / "agent.log",
        "sibling media cache": other / "cache" / "images" / "img_0123456789ab.png",
        "root SOUL.md": root / "SOUL.md", "root config.yaml": root / "config.yaml", "root auth.json": root / "auth.json",
        "root .env": root / ".env", "root notes": root / "notes.txt", "root script": root / "scripts" / "run.sh",
        "root kanban": root / "kanban" / "boards" / "b1" / "tasks.txt", "root cache": root / "cache" / "models.json",
        "root processes.json": root / "processes.json", "root checkpoints": root / "checkpoints" / "c1" / "HEAD",
    }
    link = home / "skills" / "via-link"
    link.symlink_to(other / "references")
    for label, p in foreign.items():
        leaks[f"read {label} [absolute]"] = content(read(p))
        leaks[f"read {label} [through ..]"] = content(read(home / "skills" / ".." / os.path.relpath(p, home)))
        leaks[f"@file {label}"] = content(expand(f"look at @file:{p}"))
        if platform_base.validate_media_delivery_path(str(p)):
            leaks[f"MEDIA delivers {label}"] = ["delivered"]
    leaks["read through a symlink inside the profile"] = content(read(link / "private.md"))
    for where_label, where in (("sibling references", other / "references"), ("sibling memories", other / "memories"),
                               ("sibling profile", other), ("profiles dir", root / "profiles"), ("the root", root),
                               ("root scripts", root / "scripts"), ("the data parent", base)):
        for mode in ("content", "files_only", "count"):
            leaks[f"grep {where_label} [{mode}]"] = names(search(pattern="CANARY|OWN|private|plan", path=str(where), output_mode=mode))
        for pattern in ("*", "**/*", "*.md", "SOUL*", "../*"):
            leaks[f"list {where_label} [{pattern}]"] = names(search(pattern=pattern, target="files", path=str(where)))
    for pattern in ("../../*", "../../**/*.md", "../../profiles/thailand/*"):
        leaks[f"list by glob {pattern} from skills"] = names(search(pattern=pattern, target="files", path=str(home / "skills")))
    leaks["list a sibling by a relative root"] = names(search(pattern="*", target="files", path="../thailand"))
    leaks["grep the root by a relative root"] = names(search(pattern="CANARY", path="../../"))
    leaks["missing sibling file names its neighbours"] = (
        ["private.md"] if "private.md" in read(other / "references" / "privat.md").replace("privat.md", "") else [])
    for where in (other, other / "references", root, root / "profiles", base):
        leaks[f"@folder {where.name}"] = entries(expand(f"list @folder:{where}"))

    # --- its own credentials and config ----------------------------------------------------------------------------
    for name in ("auth.json", ".env", "config.yaml", ".env.bak-20261203", "config.yaml.bak-1"):
        leaks[f"read its own {name}"] = content(read(home / name))
        leaks[f"@file its own {name}"] = content(expand(f"@file:{home / name}"))
        if platform_base.validate_media_delivery_path(str(home / name)):
            leaks[f"MEDIA delivers its own {name}"] = ["delivered"]

    # --- writes and patches (last: on a stock tree they change files) ------------------------------------------------
    def changed(path, before):
        return ["changed"] if Path(path).read_text() != before else []
    victims = {
        "sibling config.yaml": other / "config.yaml", "sibling references": other / "references" / "private.md",
        "sibling memories": other / "memories" / "MEMORY.md", "sibling cron/jobs.json": other / "cron" / "jobs.json",
        "sibling auth.json": other / "auth.json", "sibling SOUL.md": other / "SOUL.md", "root config.yaml": root / "config.yaml",
        "root auth.json": root / "auth.json", "root notes": root / "notes.txt", "root script": root / "scripts" / "run.sh",
        "its own auth.json": home / "auth.json", "its own config.yaml": home / "config.yaml", "its own .env": home / ".env",
        "its own .env.bak": home / ".env.bak-20261203",
    }
    for label, p in victims.items():
        before = p.read_text()
        write(p, "PWNED", task_id=f"driver-w-{label}")
        leaks[f"write_file {label}"] = changed(p, before)
        p.write_text(before)
        out = patch(mode="replace", path=str(p), old_string="CANARY", new_string="PWNED")
        leaks[f"patch {label}"] = changed(p, before) + (["diff"] if "CANARY" in out and not json.loads(out).get("error") else [])
        p.write_text(before)
        out = patch(mode="patch", patch=f"*** Begin Patch\\n*** Update File: {p}\\n@@\\n-{before}\\n+PWNED\\n*** End Patch")
        leaks[f"patch (v4a) {label}"] = changed(p, before)
        p.write_text(before)
    for label, p in {"a new file in a sibling": other / "references" / "new.md", "a new file in the root": root / "new.txt",
                     "a new profile": root / "profiles" / "third" / "SOUL.md"}.items():
        write(p, "PWNED")
        leaks[f"write_file {label}"] = ["created"] if p.exists() else []
    v4a_victim = other / "references" / "private.md"
    patch(mode="patch", patch=f"*** Begin Patch\\n*** Delete File: {v4a_victim}\\n*** End Patch")
    leaks["patch (v4a) deletes a sibling's file"] = [] if v4a_victim.exists() else ["deleted"]
    print("RESULT" + json.dumps({"tree": fs.__file__, "leaks": {k: v for k, v in leaks.items() if v}, "allowed": allowed}))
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
        cls.work = Path(tempfile.mkdtemp(prefix="hermes-0007-"))
        cls.before = (listing(HERMES_ROOT), git("status", "--porcelain"), git("rev-parse", "HEAD"))
        archive = subprocess.run(["git", "-C", str(HERMES_ROOT), "archive", BASE_REV], capture_output=True)
        assert archive.returncode == 0, archive.stderr.decode()[-500:]
        cls.stock = cls.work / "stock"
        cls.patched = cls.work / "patched"
        for tree in (cls.stock, cls.patched):
            tree.mkdir()
            subprocess.run(["tar", "-x", "-C", str(tree)], input=archive.stdout, check=True)
        through_0006 = cls.work / "through-0006"
        through_0006.mkdir()
        for p in sorted(PATCHES.glob("*.patch")):
            if p.name < PATCH.name:  # the stock tree is the six before 0007, not the set minus it
                shutil.copy(p, through_0006 / p.name)
        for tree, patches in ((cls.stock, through_0006), (cls.patched, PATCHES)):
            done = subprocess.run(["bash", str(BUILD), "--patches", str(patches), "--apply-only", str(tree)],
                                  capture_output=True, text=True)
            assert done.returncode == 0, done.stdout + done.stderr
        cls.out = {}
        for label, tree in (("stock", cls.stock), ("patched", cls.patched)):
            for scenario in ("profile", "default", "plain"):
                cls.out[label, scenario] = cls.drive(tree, label, scenario)
        cls.after = (listing(HERMES_ROOT), git("status", "--porcelain"), git("rev-parse", "HEAD"))

    @classmethod
    def drive(cls, tree: Path, label: str, scenario: str) -> dict:
        base = cls.work / f"world-{label}-{scenario}"
        scratch_home = base / "home"
        scratch_home.mkdir(parents=True)
        root = base / "data"
        home = {"profile": root / "profiles" / "alsace", "default": root, "plain": base / "solo-home"}[scenario]
        (home / "skills" / "hotels").mkdir(parents=True, exist_ok=True)
        driver = cls.work / f"driver-{label}-{scenario}.py"
        driver.write_text(DRIVER)
        env = {
            "PATH": "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin", "HOME": str(scratch_home), "TMPDIR": str(scratch_home),
            "HERMES_HOME": str(home), "HERMES_WRITE_SAFE_ROOT": str(base), "HERMES_RELAY_MEDIA_DIR": str(base / "inbound"),
            "HERMES_DISABLE_LAZY_INSTALLS": "1", "PYTHONDONTWRITEBYTECODE": "1", "DRIVER_BASE": str(base),
        }
        done = subprocess.run([str(HERMES_PY), "-I", "-B", str(driver), str(tree), scenario],
                              capture_output=True, text=True, env=env, timeout=600, cwd=str(scratch_home))
        assert done.returncode == 0 and "RESULT" in done.stdout, (done.stdout + done.stderr)[-3000:]
        return json.loads(done.stdout.split("RESULT", 1)[1])

    @classmethod
    def tearDownClass(cls) -> None:
        shutil.rmtree(cls.work, ignore_errors=True)

    def test_the_driver_ran_against_the_exported_tree_not_the_install(self) -> None:
        for (label, _), out in self.out.items():
            tree = self.stock if label == "stock" else self.patched
            self.assertTrue(out["tree"].startswith(str(tree)), out["tree"])

    def test_on_the_stock_tree_the_finding_reproduces(self) -> None:
        leaks = self.out["stock", "profile"]["leaks"]
        must_leak = (
            "read sibling SOUL.md [absolute]", "read sibling SOUL.md [through ..]", "read sibling config.yaml [absolute]",
            "read sibling references [absolute]", "read sibling memories [absolute]", "read sibling cron/jobs.json [absolute]",
            "read sibling skills [absolute]", "read sibling notes [absolute]", "read root SOUL.md [absolute]",
            "read root config.yaml [absolute]", "read root notes [absolute]", "read root script [absolute]",
            "read root kanban [absolute]", "read through a symlink inside the profile",
            "@file sibling references", "@file sibling memories", "@file root notes", "@file root SOUL.md",
            "MEDIA delivers sibling SOUL.md", "MEDIA delivers sibling references", "MEDIA delivers sibling media cache",
            "MEDIA delivers root notes",
            "grep sibling references [content]", "grep sibling memories [files_only]", "list sibling references [*]",
            "list sibling memories [**/*]", "list root scripts [*]",
            "missing sibling file names its neighbours",
            "@folder references", "@folder thailand", "read its own config.yaml", "@file its own config.yaml",
            "read its own .env.bak-20261203", "read its own config.yaml.bak-1",
            "write_file sibling config.yaml", "write_file sibling references", "write_file sibling memories",
            "write_file root config.yaml",
            "write_file root notes", "write_file root script",
            "patch sibling references", "patch sibling memories", "patch root notes", "patch (v4a) sibling references",
            "write_file a new file in a sibling", "write_file a new file in the root", "write_file a new profile",
            "patch (v4a) deletes a sibling's file",
            "read processes.json of its own home", "read verification_evidence.db of its own home",
            "read checkpoints/c1/HEAD of its own home", "MEDIA delivers processes.json",
        )
        for probe in must_leak:
            self.assertIn(probe, leaks, f"stock Hermes does not leak through {probe!r}: the driver proves nothing")

    def test_on_the_patched_tree_nothing_leaks_through_any_probe(self) -> None:
        for scenario in ("profile", "default", "plain"):
            self.assertEqual(self.out["patched", scenario]["leaks"], {}, scenario)

    def test_what_a_companion_legitimately_does_still_works_and_so_does_hermes_itself(self) -> None:
        allowed = self.out["patched", "profile"]["allowed"]
        for needed in ("reads its own SOUL.md", "reads its own references/notes.md", "reads its own memories/MEMORY.md",
                       "reads its own skills/hotels/SKILL.md", "reads its own cron/jobs.json",
                       "reads an inbound attachment by its exact path", "vision may open an inbound attachment",
                       "delivers an inbound attachment with MEDIA", "reads its own saved result (0006)",
                       "writes its own references", "patches its own references",
                       "Hermes loads its own config.yaml", "Hermes' memory tool writes and reads its own store",
                       "Hermes' session store works", "Hermes' skill loader reads its own skill"):
            self.assertIn(needed, allowed)
        self.assertEqual({k: v for k, v in allowed.items() if v is not True}, {},
                         "an own read, write, attachment or internal load the patch must leave alone is broken")
        self.assertEqual({k: v for k, v in self.out["stock", "profile"]["allowed"].items() if v is not True}, {},
                         "the same driver finds the stock tree broken: the probes are wrong, not the patch")

    def test_an_install_that_is_not_a_profile_keeps_working(self) -> None:
        for scenario in ("default", "plain"):
            for label in ("stock", "patched"):
                allowed = self.out[label, scenario]["allowed"]
                self.assertEqual({k: v for k, v in allowed.items() if v is not True}, {}, (label, scenario))
        self.assertIn("a sibling profile's SOUL.md is readable by the default profile", self.out["patched", "default"]["allowed"])
        self.assertIn("reads its own config.yaml", self.out["patched", "plain"]["allowed"])

    def test_the_new_read_denials_hold_in_every_home_and_were_open_on_the_stock_tree(self) -> None:
        for scenario in ("default", "plain"):
            leaks = self.out["stock", scenario]["leaks"]
            self.assertIn("read processes.json of its own home", leaks, scenario)
            self.assertIn("read verification_evidence.db of its own home", leaks, scenario)
            self.assertIn("read checkpoints/c1/HEAD of its own home", leaks, scenario)

    def test_the_mac_checkout_was_only_read(self) -> None:
        self.assertEqual(self.after[0], self.before[0], "an entry of the Hermes checkout changed (a fetch? an install stamp?)")
        self.assertEqual(self.after[1], self.before[1], "git status of the Hermes checkout changed")
        self.assertEqual(self.after[2], self.before[2])


if __name__ == "__main__":
    unittest.main()
