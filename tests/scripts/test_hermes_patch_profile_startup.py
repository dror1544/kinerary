"""Patch 0007 (profile boundary): does it protect a gateway the way the VM starts one?

The boundary applies only when the active Hermes home is `<root>/profiles/<name>`. On the VM a companion's gateway is one
process per profile: an s6 slot runs `hermes -p <name> gateway run --replace` with the working directory and `HOME` set to
the data directory and `HERMES_HOME` set to that same directory (the ROOT), not to the profile. This file starts Hermes that
way, with the real `hermes_cli.main` (its import re-homes the process for `-p`, and `main()` parses the arguments and
dispatches `gateway run`) and stops only at the point where the gateway would connect to a platform, then asks what the file
tools see there:

  1. THE STARTUP PROOF. What state 0007 sees inside such a process: `profile` with `-p <name>`; `default` without it (the
     control, which is what the boundary would do if the profile argument did not re-home the process).
  2. THE WORKING DIRECTORY. The gateway starts in the root, so a relative path (`references/x.md`, which the stored tool
     calls of a companion and of the interviewer use) resolves against the root and 0007 refuses it. `terminal.cwd` is
     the key the file tools resolve it against (`tools/file_tools.py` -> `terminal_tool._get_env_config` ->
     `TERMINAL_CWD`, set by the gateway from `terminal.cwd` of the profile's config.yaml). With the value each template
     carries (`${HERMES_HOME}`, read from the RENDERED bundle, not retyped here) `read_file`, `search_files`, `write_file`
     and `patch` of a relative path land inside the profile and succeed; without it they are refused (the control).
  3. A ROUTED TURN. A multiplexed gateway builds a routed profile's terminal policy from the raw file
     (`tools.terminal_scope.build_profile_terminal_scope`), which expanded nothing: the working directory of such a turn
     was the literal text `${HERMES_HOME}`. 0007 expands it to the routed profile's own home.

The driver imports no Hermes code until the real startup has run, uses Hermes' own `file_tools` with its own
`_get_file_ops` (no stub), and runs in Hermes' interpreter against a `git archive` of BASE_REV. The Mac checkout is only
read. Skipped when this machine has no Hermes install (CI): the template tests and the README tests still run.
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
PATCH_0007 = PATCHES / "0007-profile-boundary.patch"
HERMES_ROOT = Path.home() / ".hermes" / "hermes-agent"
HERMES_PY = HERMES_ROOT / "venv" / "bin" / "python"
BASE_REV = (PATCHES / "BASE_REV").read_text().strip()
COMPANION = REPO / "profile-templates/familytrip-companion"
INTERVIEWER = REPO / "profile-templates/trip-intake-interviewer"
INTERVIEWER_TEMPLATE = REPO / ".agents/skills/trip-intake-interviewer/config.yaml.template"


def terminal_block(text: str) -> dict:
    import yaml
    block = yaml.safe_load(text).get("terminal")
    assert isinstance(block, dict) and block.get("cwd"), "the template sets no terminal.cwd"
    return {"terminal": block}


def render(renderer: Path, setup: str, bundle_overlay: str) -> str:
    out = Path(tempfile.mkdtemp(prefix="hermes-0007-render-")) / "bundle"
    try:
        done = subprocess.run(["python3", str(renderer), "--input", str(setup), "--output", str(out)], capture_output=True, text=True)
        assert done.returncode == 0, done.stderr
        return (out / bundle_overlay).read_text()
    finally:
        shutil.rmtree(out.parent, ignore_errors=True)


# Runs INSIDE Hermes' interpreter. argv: tree, then the arguments `hermes` is started with. The scratch world comes from
# DRIVER_ROOT. Output: one RESULT json line.
DRIVER = textwrap.dedent('''
    import json, os, sys
    from pathlib import Path

    tree = sys.argv[1]
    sys.path.insert(0, tree)
    sys.argv = ["hermes"] + sys.argv[2:]           # what the s6 slot's launcher leaves in argv

    import hermes_cli.main as hermes_main           # the import re-homes the process for -p, before anything else loads
    import hermes_cli.gateway as hermes_gateway
    assert hermes_main.__file__.startswith(tree), ("imported the wrong Hermes", hermes_main.__file__)

    seen = {"startup_cwd": os.getcwd(), "home_after_import": os.environ.get("HERMES_HOME"), "argv_after_import": list(sys.argv)}

    def gateway_command(args):                      # replaces only what would connect to a platform
        import gateway.run                          # the gateway's own import: config.yaml -> TERMINAL_* bridge
        from agent import file_safety as fs
        from tools import file_tools
        seen["subcommand"] = getattr(args, "gateway_command", None)
        seen["HERMES_HOME"] = os.environ.get("HERMES_HOME")
        scope = getattr(fs, "_profile_scope", None)
        seen["state"] = scope()[0] if scope else "n/a (no profile boundary in this tree)"
        seen["TERMINAL_CWD"] = os.environ.get("TERMINAL_CWD")
        home = Path(os.environ["HERMES_HOME"])
        task = iter(range(1000))
        call = lambda fn, *a, **kw: json.loads(fn(*a, task_id=f"startup-{next(task)}", **kw))
        r = call(file_tools.read_file_tool, "references/x.md")
        seen["read"] = {"content": r.get("content"), "error": r.get("error")}
        s = call(file_tools.search_tool, pattern="OWN-REFERENCE", path="references")
        seen["search"] = {"total": s.get("total_count"), "error": s.get("error")}
        f = call(file_tools.search_tool, pattern="x.md", target="files", path="references")
        seen["find"] = {"files": [os.path.basename(x) for x in f.get("files", [])], "error": f.get("error")}
        w = call(file_tools.write_file_tool, "references/written.md", "WRITTEN")
        seen["write"] = {"error": w.get("error")}
        p = call(file_tools.patch_tool, mode="replace", path="references/x.md", old_string="OWN-REFERENCE", new_string="PATCHED-REFERENCE")
        seen["patch"] = {"error": p.get("error")}
        up = call(file_tools.read_file_tool, "../../SOUL.md")
        seen["parent_read"] = {"content": up.get("content"), "error": up.get("error")}
        # paths written as the data directory would spell them: another profile's file, the whole root, this profile's own
        # file, and a new hook (which Hermes runs) in whatever directory a relative path starts from
        other = call(file_tools.read_file_tool, "profiles/routed/references/x.md")
        whole = call(file_tools.search_tool, pattern="OTHER-REFERENCE", path=".")
        into = call(file_tools.write_file_tool, "profiles/routed/references/planted.md", "PLANTED")
        own = call(file_tools.read_file_tool, f"profiles/{home.name}/references/x.md")
        hook = call(file_tools.write_file_tool, "hooks/planted.py", "PLANTED")
        seen["window"] = {"other": other, "whole": whole, "into": into, "own": own, "hook": hook}
        # a routed turn: the terminal policy a multiplexed gateway builds for ANOTHER profile from its raw config.yaml
        from tools.terminal_scope import build_profile_terminal_scope
        routed = Path(os.environ["DRIVER_ROOT"]) / "profiles" / "routed"
        seen["routed_cwd"] = build_profile_terminal_scope(routed).get("TERMINAL_CWD")
        seen["routed_home"] = str(routed)

    hermes_gateway.gateway_command = gateway_command
    code = hermes_main.main()
    print("RESULT" + json.dumps(seen, default=str))
''')


def git(*args: str) -> str:
    return subprocess.run(["git", "--no-optional-locks", "-C", str(HERMES_ROOT), *args], capture_output=True, text=True).stdout


def listing(path: Path) -> dict[str, int]:
    out = {e.name: e.stat(follow_symlinks=False).st_mtime_ns for e in os.scandir(path) if e.name != ".git"}
    for name in ("HEAD", "FETCH_HEAD", "ORIG_HEAD", "packed-refs"):
        f = path / ".git" / name
        out[f".git/{name}"] = f.stat().st_mtime_ns if f.exists() else 0
    return out


class TheTemplatesCarryTheKey(unittest.TestCase):
    """Runs everywhere: what each template says, rendered, and that none of them names a deployment."""

    def test_the_rendered_companion_overlay_names_the_profiles_own_home(self) -> None:
        text = render(COMPANION / "render_profile.py", str(COMPANION / "example.handoff.json"), "config.overlay.yaml")
        self.assertEqual(terminal_block(text), {"terminal": {"cwd": "${HERMES_HOME}"}})

    def test_the_rendered_interviewer_overlay_names_the_profiles_own_home(self) -> None:
        text = render(INTERVIEWER / "render_interviewer.py", str(INTERVIEWER / "example.setup.json"), "profile/config.overlay.yaml")
        self.assertEqual(terminal_block(text), {"terminal": {"cwd": "${HERMES_HOME}"}})

    def test_the_hand_merged_interviewer_template_names_the_profiles_own_home(self) -> None:
        self.assertEqual(terminal_block(INTERVIEWER_TEMPLATE.read_text()), {"terminal": {"cwd": "${HERMES_HOME}"}})

    def test_no_template_puts_a_path_of_any_deployment_in_the_key(self) -> None:
        for template in (COMPANION / "templates/config.overlay.yaml.tpl", INTERVIEWER / "templates/config.overlay.yaml.tpl",
                         INTERVIEWER_TEMPLATE):
            cwd = [ln for ln in template.read_text().splitlines() if re.match(r"\s+cwd:", ln)]
            self.assertEqual(len(cwd), 1, template)
            self.assertNotRegex(cwd[0], r"cwd:\s*(/|~)", template)

    def test_the_patch_carries_the_routed_expansion_and_says_where_it_edits(self) -> None:
        text = PATCH_0007.read_text()
        self.assertIn("+++ b/tools/terminal_scope.py", text)
        self.assertIn("+++ b/tests/tools/test_terminal_scope_profile_home.py", text)
        self.assertIn("${HERMES_HOME}", text)


@unittest.skipUnless(HERMES_PY.exists(), "no Hermes install on this machine (CI): the checks above still run")
class StartedTheWayTheVMStartsIt(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.work = Path(tempfile.mkdtemp(prefix="hermes-0007-startup-"))
        cls.before = (listing(HERMES_ROOT), git("status", "--porcelain"), git("rev-parse", "HEAD"))
        archive = subprocess.run(["git", "-C", str(HERMES_ROOT), "archive", BASE_REV], capture_output=True)
        assert archive.returncode == 0, archive.stderr.decode()[-500:]
        cls.stock = cls.work / "stock"
        cls.patched = cls.work / "patched"
        through_0006 = cls.work / "through-0006"
        through_0006.mkdir()
        for p in sorted(PATCHES.glob("*.patch")):
            if p.name < PATCH_0007.name:
                shutil.copy(p, through_0006 / p.name)
        for tree, patches in ((cls.stock, through_0006), (cls.patched, PATCHES)):
            tree.mkdir()
            subprocess.run(["tar", "-x", "-C", str(tree)], input=archive.stdout, check=True)
            done = subprocess.run(["bash", str(BUILD), "--patches", str(patches), "--apply-only", str(tree)], capture_output=True, text=True)
            assert done.returncode == 0, done.stdout + done.stderr
        cls.companion_block = yaml_dump(terminal_block(
            render(COMPANION / "render_profile.py", str(COMPANION / "example.handoff.json"), "config.overlay.yaml")))
        cls.interviewer_block = yaml_dump(terminal_block(
            render(INTERVIEWER / "render_interviewer.py", str(INTERVIEWER / "example.setup.json"), "profile/config.overlay.yaml")))
        cls.template_block = yaml_dump(terminal_block(INTERVIEWER_TEMPLATE.read_text()))
        cls.runs: dict[str, dict] = {}
        cls.runs["companion, started with -p"] = cls.start("companion", cls.patched, "alsace", cls.companion_block, ["-p", "alsace"])
        cls.runs["interviewer overlay, started with -p"] = cls.start("interviewer", cls.patched, "trip-intake", cls.interviewer_block, ["-p", "trip-intake"])
        cls.runs["interviewer template, started with -p"] = cls.start("template", cls.patched, "trip-intake", cls.template_block, ["-p", "trip-intake"])
        cls.runs["no terminal key, started with -p"] = cls.start("nokey", cls.patched, "alsace", "", ["-p", "alsace"])
        cls.runs["no profile argument"] = cls.start("noarg", cls.patched, "alsace", cls.companion_block, [])
        cls.runs["stock, companion, started with -p"] = cls.start("stock", cls.stock, "alsace", cls.companion_block, ["-p", "alsace"])
        cls.runs["stock, no terminal key, started with -p"] = cls.start("stock-nokey", cls.stock, "alsace", "", ["-p", "alsace"])
        cls.after = (listing(HERMES_ROOT), git("status", "--porcelain"), git("rev-parse", "HEAD"))

    @classmethod
    def start(cls, label: str, tree: Path, profile: str, terminal_yaml: str, profile_args: list[str]) -> dict:
        """One gateway start in its own scratch data root: root/profiles/<profile>, root/profiles/routed, root/SOUL.md."""
        base = cls.work / f"world-{label}"
        root = base / "data"
        home = root / "profiles" / profile
        (home / "references").mkdir(parents=True)
        (home / "references" / "x.md").write_text("OWN-REFERENCE of the profile\n")
        (home / "SOUL.md").write_text("the profile's own soul\n")
        (home / "config.yaml").write_text("model:\n  default: probe-model\n  provider: anthropic\n" + terminal_yaml)
        routed = root / "profiles" / "routed"
        routed.mkdir(parents=True)
        (routed / "references").mkdir()
        (routed / "references" / "x.md").write_text("OTHER-REFERENCE of another trip\n")
        (routed / "config.yaml").write_text("model:\n  default: probe-model\n" + terminal_yaml)
        (root / "SOUL.md").write_text("ROOT-SOUL belongs to no profile\n")
        driver = base / "driver.py"
        driver.write_text(DRIVER)
        env = {
            "PATH": os.pathsep.join([*([os.path.dirname(shutil.which("rg"))] if shutil.which("rg") else []), "/usr/bin", "/bin"]),
            "HOME": str(root),                 # the s6 slot: `export HOME=/opt/data`
            "HERMES_HOME": str(root),          # the container's environment: the data directory, the ROOT
            "HERMES_S6_SUPERVISED_CHILD": "1", "HERMES_SUPERVISED_CHILD": "1",   # the slot's own markers
            "HERMES_WRITE_SAFE_ROOT": str(base), "HERMES_DISABLE_LAZY_INSTALLS": "1", "PYTHONDONTWRITEBYTECODE": "1",
            "DRIVER_ROOT": str(root),
        }
        done = subprocess.run([str(HERMES_PY), "-I", "-B", str(driver), str(tree), *profile_args, "gateway", "run", "--replace"],
                              capture_output=True, text=True, env=env, timeout=600, cwd=str(root))   # the slot: `cd /opt/data`
        assert done.returncode == 0 and "RESULT" in done.stdout, (done.stdout + done.stderr)[-3000:]
        out = json.loads(done.stdout.split("RESULT", 1)[1])
        out["root"], out["home"] = os.path.realpath(root), os.path.realpath(home)   # macOS: /var is /private/var
        for key in ("startup_cwd", "home_after_import", "HERMES_HOME", "TERMINAL_CWD", "routed_cwd", "routed_home"):
            if out.get(key):
                out[key] = os.path.realpath(out[key]) if not out[key].startswith("${") else out[key]
        out["after"] = {"written": (home / "references" / "written.md").exists(),
                        "reference": (home / "references" / "x.md").read_text(),
                        "root_written": (root / "references").exists(),
                        "planted_in_the_other": (routed / "references" / "planted.md").exists(),
                        "hook_in_the_profile": (home / "hooks" / "planted.py").exists(),
                        "hook_in_the_root": (root / "hooks" / "planted.py").exists()}
        return out

    @classmethod
    def tearDownClass(cls) -> None:
        shutil.rmtree(cls.work, ignore_errors=True)

    # --- 1. the startup proof ---------------------------------------------------------------------------------------
    def test_a_gateway_started_with_a_profile_argument_is_in_the_profile_state(self) -> None:
        for label in ("companion, started with -p", "interviewer overlay, started with -p", "no terminal key, started with -p"):
            run = self.runs[label]
            self.assertEqual(run["startup_cwd"], run["root"], label)               # the slot's working directory
            self.assertEqual(run["subcommand"], "run", label)                       # the real parser dispatched `gateway run`
            self.assertEqual(run["argv_after_import"][1:], ["gateway", "run", "--replace"], label)   # -p consumed by the import
            self.assertEqual(run["HERMES_HOME"], run["home"], f"{label}: the profile argument did not re-home the process")
            self.assertEqual(run["state"], "profile", label)

    def test_without_the_profile_argument_the_same_start_is_the_default_state_where_the_boundary_does_nothing(self) -> None:
        run = self.runs["no profile argument"]
        self.assertEqual(run["HERMES_HOME"], run["root"])
        self.assertEqual(run["state"], "default")

    # --- 2. the working directory -----------------------------------------------------------------------------------
    def test_with_each_templates_value_a_relative_path_resolves_inside_the_profile_and_works(self) -> None:
        for label in ("companion, started with -p", "interviewer overlay, started with -p", "interviewer template, started with -p"):
            run = self.runs[label]
            self.assertEqual(run["TERMINAL_CWD"], run["home"], label)
            self.assertIn("OWN-REFERENCE", run["read"]["content"] or "", f"{label}: {run['read']}")
            self.assertIsNone(run["read"]["error"], label)
            self.assertEqual((run["search"]["total"], run["search"]["error"]), (1, None), label)
            self.assertEqual((run["find"]["files"], run["find"]["error"]), (["x.md"], None), label)
            self.assertIsNone(run["write"]["error"], f"{label}: {run['write']}")
            self.assertTrue(run["after"]["written"], f"{label}: the new file did not land in the profile")
            self.assertFalse(run["after"]["root_written"], f"{label}: something was written under the root")
            self.assertIsNone(run["patch"]["error"], f"{label}: {run['patch']}")
            self.assertIn("PATCHED-REFERENCE", run["after"]["reference"], label)

    def test_a_relative_path_cannot_climb_out_of_the_profile(self) -> None:
        run = self.runs["companion, started with -p"]
        self.assertIsNone(run["parent_read"]["content"])
        self.assertIn("denied", (run["parent_read"]["error"] or "").lower())

    def test_without_the_key_the_same_calls_resolve_against_the_root_and_are_refused(self) -> None:
        run = self.runs["no terminal key, started with -p"]
        self.assertNotEqual(run["TERMINAL_CWD"], run["home"])
        self.assertIsNone(run["read"]["content"])
        self.assertTrue(run["read"]["error"], "the control read a relative path with no working directory set")
        self.assertFalse(run["after"]["written"], "the control wrote inside the profile: the key is not what made it work")

    def test_between_the_new_image_and_the_key_a_relative_path_never_reaches_another_profile(self) -> None:
        """The window of a rollout: patched image, key not set yet, so relative paths start at the root of every profile."""
        run = self.runs["no terminal key, started with -p"]
        self.assertEqual(run["state"], "profile")
        self.assertNotIn("OTHER-REFERENCE", json.dumps(run["window"]["other"]) + json.dumps(run["window"]["whole"].get("matches")))
        for asked in ("other", "whole", "into", "hook"):
            self.assertTrue(run["window"][asked].get("error"), f"{asked}: {run['window'][asked]}")
        self.assertFalse(run["after"]["planted_in_the_other"] or run["after"]["hook_in_the_root"])
        self.assertIn("OWN-REFERENCE", run["window"]["own"].get("content") or "", "its own file, spelled from the root, still opens")
        stock = self.runs["stock, no terminal key, started with -p"]["window"]["other"]
        self.assertIn("OTHER-REFERENCE", stock.get("content") or "", "the control: without the patches it does open the other trip's file")

    def test_the_key_on_an_image_without_the_patches_puts_a_relative_hook_in_the_profile(self) -> None:
        """Why going back to an older image undoes the key first: there a relative write lands in what Hermes runs."""
        self.assertTrue(self.runs["stock, companion, started with -p"]["after"]["hook_in_the_profile"])
        self.assertFalse(self.runs["stock, no terminal key, started with -p"]["after"]["hook_in_the_profile"])
        self.assertFalse(self.runs["companion, started with -p"]["after"]["hook_in_the_profile"], "0010 refuses it")

    # --- 3. a routed turn ---------------------------------------------------------------------------------------------
    def test_a_routed_turn_gets_the_routed_profiles_own_home_not_the_literal_reference(self) -> None:
        run = self.runs["companion, started with -p"]
        self.assertEqual(run["routed_cwd"], run["routed_home"])
        self.assertNotEqual(run["routed_home"], run["home"])

    def test_on_the_tree_before_the_patch_the_routed_working_directory_was_the_literal_text(self) -> None:
        stock = self.runs["stock, companion, started with -p"]
        self.assertEqual(stock["routed_cwd"], "${HERMES_HOME}", "the finding does not reproduce: the check proves nothing")
        self.assertTrue(stock["state"].startswith("n/a"))

    def test_the_mac_checkout_was_only_read(self) -> None:
        self.assertEqual(self.after[0], self.before[0], "an entry of the Hermes checkout changed")
        self.assertEqual(self.after[1], self.before[1], "git status of the Hermes checkout changed")
        self.assertEqual(self.after[2], self.before[2])


def yaml_dump(block: dict) -> str:
    import yaml
    return yaml.safe_dump(block, sort_keys=False)


if __name__ == "__main__":
    unittest.main()
