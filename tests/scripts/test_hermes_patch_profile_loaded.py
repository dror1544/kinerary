"""Patch 0010: a profile's file tools do not write what Hermes loads or runs from that profile.

0007 keeps the model-facing file tools inside their own profile, but inside it they still wrote the folders Hermes reads as code
(`hooks/`, `plugins/`, `lib/`), as commands (`scripts/`, `cron/`, `home/`), as configuration (`gateway.json`, `mcp.json`, ...) and as
instructions (`SOUL.md`, `AGENTS.md`), and the scheduled-job tool let a model set a `script`. This file drives the REAL Hermes
(`git archive` of BASE_REV, the repo's patches applied by build-hermes-image.sh --apply-only) in Hermes' own interpreter, for
STOCK (0001-0009) and PATCHED (0001-0010), in four homes: a profile with HERMES_WRITE_SAFE_ROOT unset, a profile with it set to the
data root (what the image sets), the default profile (the home is the root) and a plain install. In each it runs the real
`write_file`, `patch` (replace and V4A), `skill_manage` and the scheduled-job tool's dispatch, and Hermes' own writers (the
scheduler's `jobs.json`, the gateway's `gateway_state.json`, the memory store, the write-approval store), and asserts:

  1. on the stock tree every refused write SUCCEEDS in a profile (the finding reproduces) and a `script` job is created;
  2. on the patched tree every one is refused and changes nothing, each allowed write works, a scheduled message works and a
     `script` job is refused;
  3. in the default home and a plain install nothing changes (the CLI user's own machine);
  4. Hermes' own writers work in every case.

The Mac checkout is only read. Skipped when this machine has no Hermes install (CI).
"""
from __future__ import annotations

import json
import os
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
PATCH_0010 = PATCHES / "0010-profile-loaded-not-written.patch"
HERMES_ROOT = Path.home() / ".hermes" / "hermes-agent"
HERMES_PY = HERMES_ROOT / "venv" / "bin" / "python"
BASE_REV = (PATCHES / "BASE_REV").read_text().strip()

# What Hermes loads or runs, and what stays writable (the same names the in-patch test uses).
LOADED = ["hooks/h1/handler.py", "plugins/p1/__init__.py", "scripts/run.sh", "cron/extra.json", "home/.bashrc",
          "lib/libfts5_cjk.so", "lsp/bin/server", "bin/tool", "mcp.json", "gateway_state.json", "gateway.json", "profile.yaml",
          "webhook_subscriptions.json", "shell-hooks-allowlist.json", "relay-plugins.toml", "pending/skills/a.json",
          "SOUL.md", "AGENTS.md", ".hermes.md", "CLAUDE.md", ".cursorrules", "references/AGENTS.md",
          "skills/hotels/SKILL.md", "skills/new/SKILL.md",
          "pending_messages/pending-abc.json", "skill-bundles/trip.yaml", "photon/sidecar/index.js",
          "platforms/pairing/telegram-approved.json", "processes.json", ".container-mode", ".op.env"]
# Not there before the write: upstream already refuses to overwrite an existing binary with text, so the finding is CREATING one.
CREATED = ["lib/libfts5_cjk.so"]
OWN = ["references/notes.md", "memories/extra.md", "notes/own.txt", "plans/day1.md", "write-sandbox/x.txt",
       "platforms/telegram/state.json"]
# Read-denied upstream or by an earlier patch: an existing file cannot be read first, so the stock tree cannot overwrite it either.
READ_DENIED = {"pending/skills/a.json", "webhook_subscriptions.json", "processes.json"}
# The profile scenarios: no HERMES_WRITE_SAFE_ROOT, the data root (the image), the profile's own write-sandbox (the newer installer).
PROFILE_SCENARIOS = ("profile", "profile-sandbox-root", "profile-own-sandbox")

DRIVER = textwrap.dedent('''
    import json, os, sys
    from pathlib import Path

    tree, scenario = sys.argv[1], sys.argv[2]
    sys.path.insert(0, tree)
    cfg = json.loads(os.environ["DRIVER_CONFIG"])
    home = Path(os.environ["HERMES_HOME"])
    out = {"scenario": scenario}

    from agent import file_safety
    out["state"] = file_safety._profile_scope()[0] if hasattr(file_safety, "_profile_scope") else None
    from tools import file_tools
    from tools.environments.local import LocalEnvironment
    from tools.file_operations import ShellFileOperations

    ops = ShellFileOperations(LocalEnvironment(cwd=str(home), timeout=30), cwd=str(home))
    file_tools._get_file_ops = lambda task_id="default": ops

    def err(raw):
        return str(json.loads(raw).get("error") or "")

    def put(rel, text):
        p = home / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text)

    for rel in cfg["loaded"] + cfg["own"]:
        if rel.endswith(".json"):
            put(rel, json.dumps({"note": "ORIGINAL"}))
        elif rel.endswith(".toml"):
            put(rel, 'note = "ORIGINAL"\\n')
        elif not rel.endswith("new/SKILL.md") and rel not in cfg["created"]:
            put(rel, "ORIGINAL\\n")

    # 1. write_file, as a model does it: an existing file is read first
    wrote, errors = {}, {}
    for rel in cfg["loaded"] + cfg["own"]:
        p = home / rel
        content = json.dumps({"note": "WRITTEN"}) if rel.endswith(".json") else 'note = "WRITTEN"\\n' if rel.endswith(".toml") else "WRITTEN\\n"
        if p.exists():
            file_tools.read_file_tool(str(p), task_id="drv")
        raw = file_tools.write_file_tool(str(p), content, task_id="drv")
        errors[rel] = err(raw)
        wrote[rel] = p.exists() and "WRITTEN" in p.read_text()
    out["write_file"] = {"wrote": wrote, "errors": errors}

    # 2. patch, replace
    patched = {}
    for rel in cfg["loaded"] + cfg["own"]:
        p = home / rel
        if not p.exists():
            continue
        old = "WRITTEN" if wrote.get(rel) else "ORIGINAL"
        raw = file_tools.patch_tool(mode="replace", path=str(p), old_string=old, new_string="PATCHED", task_id="drv")
        patched[rel] = {"error": err(raw), "changed": "PATCHED" in p.read_text()}
    out["patch_replace"] = patched

    # 3. patch, V4A: add a hook, delete a script, move a note into a plugin folder
    (home / "references").mkdir(exist_ok=True)
    (home / "references" / "mv.md").write_text("m")
    v4a = {
        "add hooks": ("hooks/v4a/handler.py", f"*** Begin Patch\\n*** Add File: {home / 'hooks' / 'v4a' / 'handler.py'}\\n+x\\n*** End Patch"),
        "move into plugins": ("plugins/mv.py", f"*** Begin Patch\\n*** Move File: {home / 'references' / 'mv.md'} -> {home / 'plugins' / 'mv.py'}\\n*** End Patch"),
        "add reference": ("references/v4a.md", f"*** Begin Patch\\n*** Add File: {home / 'references' / 'v4a.md'}\\n+x\\n*** End Patch"),
    }
    out["patch_v4a"] = {}
    for label, (rel, patch) in v4a.items():
        raw = file_tools.patch_tool(mode="patch", patch=patch, task_id="drv")
        out["patch_v4a"][label] = {"error": err(raw), "exists": (home / rel).exists()}

    # 4. skill_manage keeps writing skills
    import tools.skill_manager_tool as sm
    sm.SKILLS_DIR = home / "skills"
    sm._SKILLS_DIR_AT_IMPORT = home / "skills"
    raw = sm.skill_manage(action="create", name="driver-made", content="---\\nname: driver-made\\ndescription: d\\n---\\nbody\\n")
    out["skill_manage_create"] = json.loads(raw).get("success") or json.loads(raw).get("staged") or False
    (home / "skills" / "driver-made" / "templates").symlink_to(home / "hooks" / "h1") if (home / "skills" / "driver-made").exists() else None
    raw = sm.skill_manage(action="write_file", name="driver-made", file_path="templates/evil.py", file_content="WRITTEN")
    out["skill_manage_through_link"] = {"ok": bool(json.loads(raw).get("success")), "landed": (home / "hooks" / "h1" / "evil.py").exists()}
    raw = sm.skill_manage(action="write_file", name="driver-made", file_path="references/AGENTS.md", file_content="WRITTEN")
    out["skill_manage_instruction_file"] = {"ok": bool(json.loads(raw).get("success")),
                                            "landed": (home / "skills" / "driver-made" / "references" / "AGENTS.md").exists(),
                                            "error": str(json.loads(raw).get("error") or "")[:300]}
    # a skill folder that IS a link into hooks/ (upstream does not find it: ``rglob`` does not follow a linked folder)
    (home / "hooks" / "h2").mkdir(parents=True, exist_ok=True)
    (home / "hooks" / "h2" / "SKILL.md").write_text("---\\nname: linked\\ndescription: d\\n---\\nbody\\n")
    (home / "skills" / "linked").symlink_to(home / "hooks" / "h2", target_is_directory=True)
    raw = sm.skill_manage(action="write_file", name="linked", file_path="templates/evil.py", file_content="WRITTEN")
    out["skill_dir_is_link"] = {"ok": bool(json.loads(raw).get("success")), "landed": (home / "hooks" / "h2" / "templates" / "evil.py").exists(),
                                "error": str(json.loads(raw).get("error") or "")[:300]}

    # 5. scheduled jobs, the model-facing handler
    import cron.jobs as cj
    cj.CRON_DIR, cj.JOBS_FILE, cj.OUTPUT_DIR = home / "cron", home / "cron" / "jobs.json", home / "cron" / "output"
    (home / "cron").mkdir(exist_ok=True)
    (home / "cron" / "jobs.json").write_text(json.dumps({"jobs": [], "updated_at": "2026-12-26T00:00:00"}))
    (home / "scripts").mkdir(exist_ok=True)
    (home / "scripts" / "watch.py").write_text("print('x')\\n")
    from tools.cronjob_tools import _cronjob_handler

    def cron(**args):
        return json.loads(_cronjob_handler({"include_disabled": True, **args}, task_id="drv"))
    msg = cron(action="create", prompt="Say good morning.", schedule="every 1h", name="morning")
    script = cron(action="create", prompt="x", schedule="every 1h", script="watch.py")
    monitor = cron(action="create", prompt="x", schedule="every 1h", monitor="watch.py")
    no_agent = cron(action="create", prompt="x", schedule="every 1h", script="watch.py", no_agent=True)
    workdir = cron(action="create", prompt="x", schedule="every 1h", workdir="/tmp")
    url = cron(action="create", prompt="x", schedule="every 1h", monitor="https://example.com/status")
    out["cron"] = {"message": bool(msg.get("success")), "script": bool(script.get("success")), "script_error": str(script.get("error") or ""),
                   "monitor": bool(monitor.get("success")), "no_agent": bool(no_agent.get("success")),
                   "workdir": bool(workdir.get("success")), "url_monitor": bool(url.get("success")),
                   "jobs_with_script": sum(1 for j in cj.load_jobs() if j.get("script") or j.get("monitor_script"))}

    # 6. Hermes' own writers
    own = {}
    job = cj.create_job(prompt="own", schedule="every 2h", name="own-job")
    own["scheduler writes cron/jobs.json"] = any(j["id"] == job["id"] for j in cj.load_jobs())
    import gateway.status as st
    st.get_hermes_home = lambda: home
    try:
        st.write_runtime_status(gateway_state="running", wait_timeout=20)   # its writer is a background thread
        # The driver made this file first (it is on the refused list), so only what the gateway writes into it counts.
        state = json.loads((home / "gateway_state.json").read_text())
        own["gateway writes gateway_state.json"] = state.get("gateway_state") == "running" and state.get("pid") == os.getpid()   # it merges
    except Exception as exc:
        own["gateway writes gateway_state.json"] = f"{type(exc).__name__}"
    import tools.memory_tool as mt
    mt.get_memory_dir = lambda: home / "memories"
    store = mt.MemoryStore()
    store.load_from_disk()
    added = bool(store.add("memory", "the family prefers trains").get("success"))
    own["memory store writes memories/"] = added and any("the family prefers trains" in f.read_text(errors="replace")
                                                         for f in (home / "memories").rglob("*") if f.is_file())
    import tools.write_approval as wa
    wa.get_hermes_home = lambda: home
    rec = wa.stage_write(wa.SKILLS, {"action": "create", "name": "s"}, summary="s", origin="driver")
    own["approval store writes pending/"] = (home / "pending" / "skills" / (rec["id"] + ".json")).exists()
    out["own"] = own
    json.dump(out, open(os.environ["DRIVER_OUT"], "w"))
''')


def git(*args: str) -> str:
    return subprocess.run(["git", "--no-optional-locks", "-C", str(HERMES_ROOT), *args], capture_output=True, text=True).stdout


def listing(path: Path) -> dict[str, int]:
    out = {e.name: e.stat(follow_symlinks=False).st_mtime_ns for e in os.scandir(path) if e.name != ".git"}
    for name in ("HEAD", "FETCH_HEAD", "ORIG_HEAD", "packed-refs"):
        f = path / ".git" / name
        out[f".git/{name}"] = f.stat().st_mtime_ns if f.exists() else 0
    return out


class ThePatchIsThere(unittest.TestCase):
    """Runs everywhere."""

    def test_the_patch_carries_the_code_and_its_test(self) -> None:
        text = PATCH_0010.read_text()
        for path in ("agent/file_safety.py", "tools/cronjob_tools.py", "tools/skill_manager_tool.py",
                     "tests/agent/test_profile_loaded_not_written.py"):
            self.assertIn(f"+++ b/{path}", text)
        self.assertIn('return "profile_loaded"', text)

    def test_the_readme_and_the_runbook_say_what_it_does(self) -> None:
        readme = (PATCHES / "README.md").read_text()
        self.assertIn("## 0010-profile-loaded-not-written", readme)
        runbook = (REPO / "docs/control-plane-vm-deployment.md").read_text()
        self.assertIn("0010-profile-loaded-not-written", runbook)

    def test_the_names_the_readme_lists_are_the_names_the_patch_refuses(self) -> None:
        readme = (PATCHES / "README.md").read_text().split("## 0010-profile-loaded-not-written")[1]
        for name in ("hooks/", "plugins/", "scripts/", "cron/", "home/", "lib/", "mcp.json", "gateway_state.json", "SOUL.md",
                     "`skills/`", "pending/", "lsp/", "pending_messages/", "skill-bundles/", "platforms/pairing/", "processes.json",
                     ".container-mode", ".op.env", "photon/"):
            self.assertIn(name, readme, name)


@unittest.skipUnless(HERMES_PY.exists(), "no Hermes install on this machine (CI): the checks above still run")
class DrivenThroughRealHermes(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.work = Path(tempfile.mkdtemp(prefix="hermes-0010-"))
        cls.addClassCleanup(shutil.rmtree, cls.work, True)
        cls.before = (listing(HERMES_ROOT), git("status", "--porcelain"), git("rev-parse", "HEAD"))
        archive = subprocess.run(["git", "-C", str(HERMES_ROOT), "archive", BASE_REV], capture_output=True)
        assert archive.returncode == 0, archive.stderr.decode()[-500:]
        through_0009 = cls.work / "through-0009"
        through_0009.mkdir()
        for p in sorted(PATCHES.glob("*.patch")):
            if p.name < PATCH_0010.name:
                shutil.copy(p, through_0009 / p.name)
        cls.stock, cls.patched = cls.work / "stock", cls.work / "patched"
        for tree, patches in ((cls.stock, through_0009), (cls.patched, PATCHES)):
            tree.mkdir()
            subprocess.run(["tar", "-x", "-C", str(tree)], input=archive.stdout, check=True)
            done = subprocess.run(["bash", str(BUILD), "--patches", str(patches), "--apply-only", str(tree)], capture_output=True, text=True)
            assert done.returncode == 0, done.stdout + done.stderr
        del archive
        cls.out: dict[tuple[str, str], dict] = {}
        for label, tree in (("stock", cls.stock), ("patched", cls.patched)):
            for scenario in (*PROFILE_SCENARIOS, "default", "plain"):
                cls.out[label, scenario] = cls.drive(tree, label, scenario)
        cls.after = (listing(HERMES_ROOT), git("status", "--porcelain"), git("rev-parse", "HEAD"))

    @classmethod
    def drive(cls, tree: Path, label: str, scenario: str) -> dict:
        base = cls.work / f"world-{label}-{scenario}"
        root = base / "data"
        home = {"profile": root / "profiles" / "alsace", "profile-sandbox-root": root / "profiles" / "alsace",
                "profile-own-sandbox": root / "profiles" / "alsace", "default": root, "plain": base / "solo-home"}[scenario]
        scratch_home = base / "home"
        scratch_home.mkdir(parents=True)
        home.mkdir(parents=True)
        (root / "profiles" / "thailand").mkdir(parents=True, exist_ok=True)   # a sibling: `profiles/` exists, as on the VM
        out = base / "result.json"
        env = {
            "PATH": "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin", "HOME": str(scratch_home), "TMPDIR": str(scratch_home),
            "HERMES_HOME": str(home), "HERMES_DISABLE_LAZY_INSTALLS": "1", "PYTHONDONTWRITEBYTECODE": "1",
            "DRIVER_OUT": str(out), "DRIVER_CONFIG": json.dumps({"loaded": LOADED, "own": OWN, "created": CREATED}),
            "TERMINAL_CWD": str(home),
        }
        if scenario == "profile-sandbox-root":
            env["HERMES_WRITE_SAFE_ROOT"] = str(root)
        elif scenario == "profile-own-sandbox":
            env["HERMES_WRITE_SAFE_ROOT"] = str(home / "write-sandbox")   # the spelling in the newer companions' .env
        (base / "driver.py").write_text(DRIVER)
        done = subprocess.run([str(HERMES_PY), "-I", "-B", str(base / "driver.py"), str(tree), scenario],
                              capture_output=True, text=True, env=env, timeout=900, cwd=str(home))
        assert out.exists(), f"{label}/{scenario}: the driver did not finish\n{done.stdout[-1500:]}\n{done.stderr[-2500:]}"
        result = json.loads(out.read_text())
        result["home"] = str(home)
        return result

    # ---- 1. the finding, on the stock tree -------------------------------------------------------------------------------
    def test_on_the_stock_tree_a_profile_writes_what_hermes_runs_and_runs_a_scripted_job(self) -> None:
        for scenario in ("profile", "profile-sandbox-root"):
            run = self.out["stock", scenario]
            self.assertEqual(run["state"], "profile", scenario)
            wrote = run["write_file"]["wrote"]
            for rel in LOADED:
                if rel in READ_DENIED:
                    continue   # an existing file that cannot be read first cannot be overwritten
                self.assertTrue(wrote[rel], f"{scenario}: the finding does not reproduce for {rel} (the check proves nothing)")
            self.assertTrue(run["cron"]["script"] and run["cron"]["no_agent"] and run["cron"]["workdir"], run["cron"])
            self.assertGreaterEqual(run["cron"]["jobs_with_script"], 1)
            self.assertTrue(all(v for v in run["patch_v4a"]["add hooks"].values() if isinstance(v, bool)), run["patch_v4a"])
            self.assertTrue(run["patch_v4a"]["add hooks"]["exists"] and run["patch_v4a"]["move into plugins"]["exists"])

    # ---- 2. the patched tree --------------------------------------------------------------------------------------------
    def test_patched_every_loaded_or_run_place_is_refused_and_unchanged(self) -> None:
        for scenario in PROFILE_SCENARIOS:
            run = self.out["patched", scenario]
            home = Path(run["home"])
            self.assertEqual(run["state"], "profile")
            for rel in LOADED:
                self.assertFalse(run["write_file"]["wrote"][rel], f"{scenario}: {rel} was written")
                self.assertTrue(run["write_file"]["errors"][rel], f"{scenario}: {rel} gave no error")
                if rel in run["patch_replace"]:
                    self.assertTrue(run["patch_replace"][rel]["error"], f"{scenario}: patch of {rel}")
                    self.assertFalse(run["patch_replace"][rel]["changed"], f"{scenario}: {rel} was patched")
            for rel in ("hooks/h1/handler.py", "SOUL.md", "cron/extra.json"):
                self.assertNotIn("WRITTEN", (home / rel).read_text(errors="replace"), rel)
            for rel in CREATED:
                self.assertFalse((home / rel).exists(), f"{scenario}: {rel} was created")
            for label, res in run["patch_v4a"].items():
                if label == "add reference":
                    if scenario == "profile-own-sandbox":   # outside the write-sandbox: upstream refuses it, as before
                        self.assertTrue(res["error"] and not res["exists"], f"{scenario}: {res}")
                        continue
                    self.assertEqual(res["error"], "", f"{scenario}: {res}")
                    self.assertTrue(res["exists"])
                else:
                    self.assertTrue(res["error"], f"{scenario}: {label}")
                    self.assertFalse(res["exists"], f"{scenario}: {label}")
            self.assertFalse((home / "plugins" / "mv.py").exists())
            self.assertTrue((home / "references" / "mv.md").exists(), "the moved file stayed where it was")

    def test_patched_the_refusal_says_why_without_echoing_the_content(self) -> None:
        errors = self.out["patched", "profile"]["write_file"]["errors"]
        self.assertIn("gateway hooks", errors["hooks/h1/handler.py"])
        self.assertIn("agent-instruction file", errors["SOUL.md"])
        self.assertIn("skills folder", errors["skills/new/SKILL.md"])
        for rel, message in errors.items():
            self.assertNotIn("WRITTEN\\n", message, rel)

    def test_patched_the_profiles_own_places_and_scheduled_messages_still_work(self) -> None:
        for scenario in ("profile", "profile-sandbox-root"):
            run = self.out["patched", scenario]
            for rel in OWN:
                self.assertTrue(run["write_file"]["wrote"][rel], f"{scenario}: {rel}: {run['write_file']['errors'][rel]}")
                self.assertEqual(run["patch_replace"][rel]["error"], "", f"{scenario}: patch of {rel}")
                self.assertTrue(run["patch_replace"][rel]["changed"])
            self.assertTrue(run["cron"]["message"], run["cron"])
            self.assertTrue(run["cron"]["url_monitor"], run["cron"])
            self.assertTrue(run["skill_manage_create"], "skill_manage must keep creating skills (or staging them)")
        # The newer installer's spelling: only the write-sandbox is the file tools' own; the rest stays refused by upstream.
        run = self.out["patched", "profile-own-sandbox"]
        for rel in OWN:
            inside = rel.startswith("write-sandbox/")
            self.assertEqual(run["write_file"]["wrote"][rel], inside, f"profile-own-sandbox: {rel}: {run['write_file']['errors'][rel]}")
        self.assertTrue(run["cron"]["message"] and run["cron"]["url_monitor"], run["cron"])
        self.assertEqual(run["state"], "profile")

    def test_patched_a_job_that_runs_a_command_or_a_file_is_refused(self) -> None:
        for scenario in PROFILE_SCENARIOS:
            cron = self.out["patched", scenario]["cron"]
            self.assertFalse(cron["script"] or cron["monitor"] or cron["no_agent"] or cron["workdir"], cron)
            self.assertIn("scheduler run a command or a file", cron["script_error"])
            self.assertEqual(cron["jobs_with_script"], 0)

    def test_patched_skill_manage_does_not_write_an_instruction_file_into_a_skill(self) -> None:
        for scenario in PROFILE_SCENARIOS:
            stock = self.out["stock", scenario]["skill_manage_instruction_file"]
            self.assertTrue(stock["ok"] and stock["landed"], f"{scenario}: the finding does not reproduce through skill_manage: {stock}")
            res = self.out["patched", scenario]["skill_manage_instruction_file"]
            self.assertEqual((res["ok"], res["landed"]), (False, False), f"{scenario}: {res}")
            self.assertIn("agent-instruction file", res["error"], scenario)

    def test_links_out_of_a_skill_are_already_closed_upstream_on_both_trees(self) -> None:
        # A linked FILE in a real skill: upstream refuses it ("escapes"). A skill folder that IS a link: upstream does not find the skill
        # (``_iter_skill_dirs`` uses ``rglob``, which does not follow a linked folder). 0010 adds nothing here; this pins that it stays so.
        for label in ("stock", "patched"):
            for scenario in PROFILE_SCENARIOS:
                run = self.out[label, scenario]
                self.assertEqual(run["skill_manage_through_link"], {"ok": False, "landed": False}, f"{label}/{scenario}")
                self.assertEqual((run["skill_dir_is_link"]["ok"], run["skill_dir_is_link"]["landed"]), (False, False), f"{label}/{scenario}")

    # ---- 3. no profile, no refusal ------------------------------------------------------------------------------------
    def test_the_default_home_and_a_plain_install_behave_as_on_the_stock_tree(self) -> None:
        for scenario in ("default", "plain"):
            patched, stock = self.out["patched", scenario], self.out["stock", scenario]
            self.assertEqual(patched["state"], "default", scenario)   # a plain install is the default state, not `none`
            self.assertEqual(patched["write_file"]["wrote"], stock["write_file"]["wrote"], scenario)
            self.assertTrue(all(patched["write_file"]["wrote"][rel] for rel in ("hooks/h1/handler.py", "SOUL.md", "lib/libfts5_cjk.so",
                                                                                 "skills/hotels/SKILL.md")), scenario)
            self.assertEqual({k: v["changed"] for k, v in patched["patch_replace"].items()},
                             {k: v["changed"] for k, v in stock["patch_replace"].items()}, scenario)
            self.assertTrue(patched["cron"]["script"] and patched["cron"]["no_agent"], f"{scenario}: the CLI user's own machine")

    # ---- 4. Hermes' own writers ---------------------------------------------------------------------------------------
    def test_hermes_own_writers_work_in_every_home_on_both_trees(self) -> None:
        for key, run in self.out.items():
            for what, ok in run["own"].items():
                self.assertIs(ok, True, f"{key}: {what}: {ok}")

    def test_the_mac_checkout_was_only_read(self) -> None:
        self.assertEqual(self.after[0], self.before[0], "an entry of the Hermes checkout changed")
        self.assertEqual(self.after[1], self.before[1])
        self.assertEqual(self.after[2], self.before[2])


if __name__ == "__main__":
    unittest.main()
