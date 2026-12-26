"""Patch 0009: a profile that was asked for and cannot be applied stops the start, and each gateway logs its boundary state.

0007's boundary does nothing in the `default` state, and `hermes_cli.main._apply_profile_override()` used to fall into it
on an unexpected error (`Warning: profile override failed (...), using default`). This file starts the REAL
`hermes_cli.main` the way the VM starts a gateway (`HERMES_HOME` is the data root, the working directory is the data root,
the s6 slot's markers are set, the real `gateway run` dispatch and the real `start_gateway`) in a scratch data root, against
two trees made from a `git archive` of BASE_REV: STOCK (patches 0001-0008) and PATCHED (all of them), and asserts:

  1. a forced failure inside the profile override exits 1 with one stderr line and never reaches the gateway. The stock tree
     ends in the parser for a flag form (by accident, exit 2, after a warning) and RUNS ON in the default home for the sticky
     profile (the finding reproduces);
  2. the gateway's own gateway.log carries `profile boundary: profile` exactly once for `-p`, and `profile boundary: default`
     exactly once without it; the stock tree logs neither;
  3. unchanged: a valid `-p`, the CLI without `-p`, the `hermes profile` commands (also with a sticky profile that cannot be
     applied), and the two shapes of a cron child (`-p default`, and `HERMES_HOME` pinned to a profile with no flag).

The driver stops the gateway at the construction of `GatewayRunner`, where it would connect to a platform. The Mac checkout is
only read. Skipped when this machine has no Hermes install (CI).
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
PATCH_0009 = PATCHES / "0009-requested-profile-must-apply.patch"
HERMES_ROOT = Path.home() / ".hermes" / "hermes-agent"
HERMES_PY = HERMES_ROOT / "venv" / "bin" / "python"
BASE_REV = (PATCHES / "BASE_REV").read_text().strip()
LINE = "profile boundary: "

# Runs INSIDE Hermes' interpreter. argv: tree, then the arguments `hermes` is started with. DRIVER_FAIL=1 makes the profile
# resolver raise before hermes_cli.main is imported (the import applies the profile). The result goes to DRIVER_OUT.
DRIVER = textwrap.dedent('''
    import json, os, sys

    tree = sys.argv[1]
    sys.path.insert(0, tree)
    sys.argv = ["hermes"] + sys.argv[2:]
    seen = {}
    out = os.environ["DRIVER_OUT"]

    if os.environ.get("DRIVER_FAIL") == "1":
        import hermes_cli.profiles as profiles
        def resolve_profile_env(name):
            raise RuntimeError("forced failure in the profile override\\nsecond line")
        profiles.resolve_profile_env = resolve_profile_env

    try:
        import hermes_cli.main as hermes_main     # the import applies -p / --profile, and may stop the process
        assert hermes_main.__file__.startswith(tree), ("imported the wrong Hermes", hermes_main.__file__)
        seen["home_after_import"] = os.environ.get("HERMES_HOME")

        if os.environ.get("DRIVER_STOP_AT_RUNNER") == "1":
            import gateway.run as run
            class Stop(BaseException):
                pass
            class Runner:
                def __init__(self, config):
                    from agent import file_safety as fs
                    scope = getattr(fs, "_profile_scope", None)
                    seen["reached_runner"] = True
                    seen["HERMES_HOME"] = os.environ.get("HERMES_HOME")
                    seen["state"] = scope()[0] if scope else None
                    json.dump(seen, open(out, "w"))
                    raise Stop()
            run.GatewayRunner = Runner
        hermes_main.main()
    except BaseException as exc:
        seen["ended_with"] = type(exc).__name__
        seen["exit_code"] = getattr(exc, "code", None)
        json.dump(seen, open(out + ".end", "w"))
        if not isinstance(exc, SystemExit) and type(exc).__name__ != "Stop":
            raise
        sys.exit(exc.code if isinstance(exc, SystemExit) else 0)
    json.dump(seen, open(out + ".end", "w"))
''')


def git(*args: str) -> str:
    return subprocess.run(["git", "--no-optional-locks", "-C", str(HERMES_ROOT), *args], capture_output=True, text=True).stdout


def listing(path: Path) -> dict[str, int]:
    out = {e.name: e.stat(follow_symlinks=False).st_mtime_ns for e in os.scandir(path) if e.name != ".git"}
    for name in ("HEAD", "FETCH_HEAD", "ORIG_HEAD", "packed-refs"):
        f = path / ".git" / name
        out[f".git/{name}"] = f.stat().st_mtime_ns if f.exists() else 0
    return out


def tree_files(root: Path) -> set[str]:
    return {str(p.relative_to(root)) for p in root.rglob("*")}


class TheMarkersAreInThePatchSet(unittest.TestCase):
    """Runs everywhere: the patch exists, carries its in-patch tests, and the README says what it does."""

    def test_the_patch_carries_both_sides_and_its_tests(self) -> None:
        text = PATCH_0009.read_text()
        for path in ("hermes_cli/main.py", "gateway/run.py", "tests/hermes_cli/test_requested_profile_must_apply.py",
                     "tests/gateway/test_profile_boundary_log.py"):
            self.assertIn(f"+++ b/{path}", text)
        self.assertIn("profile boundary: %s", text)

    def test_the_readme_has_a_section_for_it(self) -> None:
        readme = (PATCHES / "README.md").read_text()
        self.assertIn("## 0009-requested-profile-must-apply", readme)
        self.assertIn(LINE + "profile", readme)


@unittest.skipUnless(HERMES_PY.exists(), "no Hermes install on this machine (CI): the checks above still run")
class StartedTheWayTheVMStartsIt(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.work = Path(tempfile.mkdtemp(prefix="hermes-0009-"))
        cls.before = (listing(HERMES_ROOT), git("status", "--porcelain"), git("rev-parse", "HEAD"))
        archive = subprocess.run(["git", "-C", str(HERMES_ROOT), "archive", BASE_REV], capture_output=True)
        assert archive.returncode == 0, archive.stderr.decode()[-500:]
        through_0008 = cls.work / "through-0008"
        through_0008.mkdir()
        for p in sorted(PATCHES.glob("*.patch")):
            if p.name < PATCH_0009.name:
                shutil.copy(p, through_0008 / p.name)
        cls.stock, cls.patched = cls.work / "stock", cls.work / "patched"
        for tree, patches in ((cls.stock, through_0008), (cls.patched, PATCHES)):
            tree.mkdir()
            subprocess.run(["tar", "-x", "-C", str(tree)], input=archive.stdout, check=True)
            done = subprocess.run(["bash", str(BUILD), "--patches", str(patches), "--apply-only", str(tree)], capture_output=True, text=True)
            assert done.returncode == 0, done.stdout + done.stderr
        cls.runs: dict[str, dict] = {}
        for label, kw in {
            "valid -p": dict(args=["-p", "alsace", "gateway", "run", "--replace"], runner=True),
            "no -p": dict(args=["gateway", "run", "--replace"], runner=True),
            "failure with -p": dict(args=["-p", "alsace", "gateway", "run", "--replace"], runner=True, fail=True),
            "failure with --profile=": dict(args=["--profile=alsace", "gateway", "run"], runner=True, fail=True),
            "failure, sticky profile, gateway": dict(args=["gateway", "run"], runner=True, fail=True, sticky="alsace", supervised=False),
            "failure, no -p": dict(args=["gateway", "run", "--replace"], runner=True, fail=True),
            "profile list": dict(args=["profile", "list"]),
            "profile list, failure, no -p": dict(args=["profile", "list"], fail=True),
            "profile list, failure, sticky profile": dict(args=["profile", "list"], fail=True, sticky="alsace", supervised=False),
            "cron list, -p default": dict(args=["-p", "default", "cron", "list"]),
            "cron list, pinned profile home": dict(args=["cron", "list"], pinned=True),
        }.items():
            for tree_name, tree in (("patched", cls.patched), ("stock", cls.stock)):
                cls.runs[f"{tree_name}: {label}"] = cls.start(f"{tree_name}-{len(cls.runs)}", tree, **kw)
        cls.after = (listing(HERMES_ROOT), git("status", "--porcelain"), git("rev-parse", "HEAD"))

    @classmethod
    def start(cls, label: str, tree: Path, args: list[str], runner: bool = False, fail: bool = False,
              sticky: str | None = None, supervised: bool = True, pinned: bool = False) -> dict:
        base = cls.work / f"world-{label}"
        root = base / "data"
        profile = root / "profiles" / "alsace"
        (profile).mkdir(parents=True)
        # a gateway for ONE profile starts only when the profile says so (gateway.standalone); the VM's slots are set the same way
        (profile / "config.yaml").write_text("model:\n  default: probe-model\n  provider: anthropic\ngateway:\n  standalone: true\n")
        (root / "SOUL.md").write_text("ROOT-SOUL belongs to no profile\n")
        if sticky:
            (root / "active_profile").write_text(sticky)
        (base / "driver.py").write_text(DRIVER)
        out = base / "result.json"
        env = {
            "PATH": "/usr/bin:/bin", "HOME": str(root),
            "HERMES_HOME": str(profile if pinned else root),     # the container: the data directory, the ROOT
            "HERMES_WRITE_SAFE_ROOT": str(base), "HERMES_DISABLE_LAZY_INSTALLS": "1", "PYTHONDONTWRITEBYTECODE": "1",
            "DRIVER_OUT": str(out),
        }
        if supervised:
            env.update({"HERMES_S6_SUPERVISED_CHILD": "1", "HERMES_SUPERVISED_CHILD": "1"})   # the s6 slot's own markers
        if fail:
            env["DRIVER_FAIL"] = "1"
        if runner:
            env["DRIVER_STOP_AT_RUNNER"] = "1"
        done = subprocess.run([str(HERMES_PY), "-I", "-B", str(base / "driver.py"), str(tree), *args],
                              capture_output=True, text=True, env=env, timeout=600, cwd=str(root))
        result = json.loads(out.read_text()) if out.exists() else {}
        for key in ("HERMES_HOME",):
            if result.get(key):
                result[key] = os.path.realpath(result[key])     # macOS: /var is /private/var
        end = json.loads(Path(f"{out}.end").read_text()) if Path(f"{out}.end").exists() else {}

        def log_lines(home: Path) -> list[str]:
            f = home / "logs" / "gateway.log"
            return [ln for ln in f.read_text().splitlines() if LINE in ln] if f.exists() else []
        return {"rc": done.returncode, "stdout": done.stdout, "stderr": done.stderr, "result": result, "end": end,
                "root": os.path.realpath(root), "profile": os.path.realpath(profile),
                "profile_log": log_lines(profile), "root_log": log_lines(root),
                "files": tree_files(root)}

    @classmethod
    def tearDownClass(cls) -> None:
        shutil.rmtree(cls.work, ignore_errors=True)

    # --- 1. a requested profile that cannot be applied stops the start ---------------------------------------------
    def test_a_forced_failure_exits_non_zero_with_one_line_and_never_reaches_the_gateway(self) -> None:
        for label in ("failure with -p", "failure with --profile="):
            run = self.runs[f"patched: {label}"]
            self.assertNotEqual(run["rc"], 0, label + run["stderr"][-500:])
            self.assertEqual((run["rc"], run["end"]["exit_code"]), (1, 1), label)
            lines = [ln for ln in run["stderr"].splitlines() if ln.strip()]
            self.assertEqual(len(lines), 1, f"{label}: {run['stderr']}")
            self.assertIn("could not be applied", lines[0])
            self.assertNotIn("second line", lines[0])
            self.assertNotIn("using default", run["stderr"])
            self.assertEqual(run["result"], {}, f"{label}: the gateway was reached")
            self.assertEqual(run["files"] & {"logs", "logs/gateway.log", "profiles/alsace/logs"}, set(), f"{label}: something started up")

    def test_on_the_stock_tree_the_flag_forms_ended_in_the_parser_by_accident_and_the_sticky_form_ran_in_the_default_home(self) -> None:
        # The fallback returned before it stripped the flag, so argparse then rejected `-p alsace` (exit 2, "'alsace' is not a
        # `hermes` command"): a stop, but by accident, after the warning. The sticky profile has no flag in argv: it ran on.
        for label in ("failure with -p", "failure with --profile="):
            run = self.runs[f"stock: {label}"]
            self.assertIn("using default", run["stderr"], f"{label}: the finding does not reproduce: the check proves nothing")
            self.assertEqual((run["rc"], run["result"]), (2, {}), label)
        run = self.runs["stock: failure, sticky profile, gateway"]
        self.assertIn("using default", run["stderr"])
        self.assertEqual(run["result"]["HERMES_HOME"], run["root"])
        self.assertEqual(run["result"]["state"], "default")
        self.assertEqual(run["root_log"], [])

    def test_a_sticky_profile_that_cannot_be_applied_stops_a_gateway_and_not_the_recovery_commands(self) -> None:
        stuck = self.runs["patched: failure, sticky profile, gateway"]
        self.assertEqual(stuck["rc"], 1)
        self.assertEqual(stuck["result"], {}, "the gateway was reached")
        self.assertEqual(len([ln for ln in stuck["stderr"].splitlines() if ln.strip()]), 1, stuck["stderr"])
        self.assertNotIn("using default", stuck["stderr"])
        recover = self.runs["patched: profile list, failure, sticky profile"]
        stock = self.runs["stock: profile list, failure, sticky profile"]
        self.assertEqual((recover["rc"], recover["stdout"], recover["stderr"]), (stock["rc"], stock["stdout"], stock["stderr"]))
        self.assertEqual(recover["rc"], 0)
        self.assertIn("profile override failed", recover["stderr"])

    # --- 2. the boundary line ---------------------------------------------------------------------------------------
    def test_the_gateway_log_of_the_profile_has_the_line_once_with_profile(self) -> None:
        run = self.runs["patched: valid -p"]
        self.assertEqual(run["result"]["state"], "profile")
        self.assertEqual(run["result"]["HERMES_HOME"], run["profile"])
        self.assertEqual(len(run["profile_log"]), 1, run["profile_log"])
        self.assertTrue(run["profile_log"][0].endswith(LINE + "profile"), run["profile_log"])
        self.assertIn(" INFO ", run["profile_log"][0])
        self.assertIn("gateway.run", run["profile_log"][0])
        self.assertEqual(run["root_log"], [], "the line must land in the profile's own log")
        for fragment in (run["root"], "alsace", "probe-model"):
            self.assertNotIn(fragment, run["profile_log"][0].split(LINE)[1])

    def test_without_a_profile_the_gateway_says_default_once(self) -> None:
        run = self.runs["patched: no -p"]
        self.assertEqual(run["result"]["state"], "default")
        self.assertEqual(len(run["root_log"]), 1, run["root_log"])
        self.assertTrue(run["root_log"][0].endswith(LINE + "default"))
        self.assertEqual(run["profile_log"], [])

    def test_the_failure_without_a_request_is_a_default_start_that_says_so(self) -> None:
        run = self.runs["patched: failure, no -p"]   # nothing was asked for: nothing to refuse
        self.assertEqual(run["result"]["state"], "default")
        self.assertTrue(run["root_log"][0].endswith(LINE + "default"))
        self.assertEqual(run["stderr"].count("profile override failed"), 0)

    def test_the_stock_tree_logs_no_such_line(self) -> None:
        for label in ("valid -p", "no -p"):
            run = self.runs[f"stock: {label}"]
            self.assertEqual((run["profile_log"], run["root_log"]), ([], []), label)
            self.assertEqual(run["result"]["state"], "profile" if label == "valid -p" else "default")

    # --- 3. unchanged ------------------------------------------------------------------------------------------------
    def test_the_hermes_profile_commands_and_the_cron_shapes_behave_as_on_the_stock_tree(self) -> None:
        for label in ("profile list", "profile list, failure, no -p", "cron list, -p default", "cron list, pinned profile home"):
            patched, stock = self.runs[f"patched: {label}"], self.runs[f"stock: {label}"]
            self.assertEqual(patched["rc"], 0, f"{label}: {patched['stderr'][-500:]}")
            self.assertEqual((patched["rc"], patched["stdout"], patched["stderr"]), (stock["rc"], stock["stdout"], stock["stderr"]), label)
            self.assertEqual((patched["profile_log"], patched["root_log"]), ([], []), f"{label}: a CLI command logs no boundary line")

    def test_the_profile_list_shows_the_profile(self) -> None:
        self.assertIn("alsace", self.runs["patched: profile list"]["stdout"])

    def test_the_mac_checkout_was_only_read(self) -> None:
        self.assertEqual(self.after[0], self.before[0], "an entry of the Hermes checkout changed")
        self.assertEqual(self.after[1], self.before[1], "git status of the Hermes checkout changed")
        self.assertEqual(self.after[2], self.before[2])


if __name__ == "__main__":
    unittest.main()
