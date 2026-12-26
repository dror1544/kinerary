"""Patch 0009: a profile that was asked for and cannot be applied stops the start, and each gateway logs its boundary state.

0007's boundary does nothing in the `default` state, and `hermes_cli.main._apply_profile_override()` used to fall into it
on an unexpected error (`Warning: profile override failed (...), using default`). This file starts the REAL
`hermes_cli.main` the way the VM starts a gateway (`HERMES_HOME` is the data root, the working directory is the data root,
the s6 slot's markers are set, the real `gateway run` dispatch and the real `start_gateway`) in a scratch data root, against
two trees made from a `git archive` of BASE_REV: STOCK (patches 0001-0008) and PATCHED (all of them), and asserts:

  1. a forced failure inside the profile override exits 1 with one stderr line and never reaches the gateway. The stock tree
     ends in the parser for a flag form (by accident, exit 2, after a warning) and RUNS ON in the default home for the sticky
     profile (the finding reproduces);
     The line names the exception TYPE only: text planted in the exception's message (a path, a second line) is asserted absent;
  2. the gateway's own gateway.log carries `profile boundary: profile` exactly once for `-p`, and `profile boundary: default`
     exactly once without it, and also for a PLAIN install (a HERMES_HOME outside any root with a profiles/ directory), which
     is `default`, not `none`; the stock tree logs none of them;
  3. unchanged: a valid `-p`, the CLI without `-p`, the `hermes profile` commands (also with a sticky profile that cannot be
     applied), and the two shapes of a cron child (`-p default`, and `HERMES_HOME` pinned to a profile with no flag).

The driver stops the gateway at the construction of `GatewayRunner`, where it would connect to a platform. The Mac checkout is
only read. Skipped when this machine has no Hermes install (CI).
"""
from __future__ import annotations

import calendar
import json
import os
import re
import shutil
import subprocess
import tempfile
import textwrap
import time
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
DEPLOYMENT = REPO / "control-plane/deployment"
PATCHES = DEPLOYMENT / "hermes-patches"
BUILD = DEPLOYMENT / "build-hermes-image.sh"
PATCH_0009 = PATCHES / "0009-requested-profile-must-apply.patch"
RUNBOOK = REPO / "docs/control-plane-vm-deployment.md"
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
            raise RuntimeError("forced failure in the profile override SECRET-PATH /data/profiles/alsace\\nsecond line")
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


def runbook_check() -> str:
    """The runbook's own post-rollout check: the body of the `<<'CHECK'` block, as an operator would paste it."""
    m = re.search(r"<<'CHECK'\n(.*?)\nCHECK\n", RUNBOOK.read_text(), re.S)
    assert m, "the runbook has no <<'CHECK' block"
    return m.group(1) + "\n"


def epoch(stamp: str) -> int:
    return calendar.timegm(time.strptime(stamp[:19], "%Y-%m-%d %H:%M:%S"))


def run_runbook_check(now: str, log_lines: list[str] | None, svstat: str = "up (pid 31) 300 seconds") -> subprocess.CompletedProcess:
    """Run the runbook's block as written, with the supervisor's answer and the clock (UTC, `now`) stubbed."""
    tmp = Path(tempfile.mkdtemp(prefix="runbook-check-"))
    try:
        bin_dir, home = tmp / "bin", tmp / "profile-home"
        bin_dir.mkdir()
        (home / "logs").mkdir(parents=True)
        (bin_dir / "date").write_text(textwrap.dedent(f'''\
            #!/bin/sh
            case "$1" in
              +%s) echo {epoch(now)} ;;
              -d) python3 -c 'import sys,time; print(time.strftime(sys.argv[2][1:], time.gmtime(int(sys.argv[1][1:]))))' "$2" "$3" ;;
              *) echo "unexpected date call: $*" >&2; exit 2 ;;
            esac
            '''))
        (bin_dir / "date").chmod(0o755)
        stub = tmp / "s6-svstat"
        stub.write_text(f"#!/bin/sh\necho '{svstat}'\n")
        stub.chmod(0o755)
        if log_lines is not None:
            (home / "logs" / "gateway.log").write_text("\n".join(log_lines) + "\n")
        script = runbook_check().replace("/command/s6-svstat", str(stub))
        env = {"PATH": f"{bin_dir}:/usr/bin:/bin", "LC_ALL": "C"}
        return subprocess.run(["sh", "-s", "alsace", str(home)], input=script, capture_output=True, text=True, env=env, timeout=60)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


class TheRunbookCheckIsNotFooledByAStaleLine(unittest.TestCase):
    """Runs everywhere. The runbook's check is run as written, with a stubbed supervisor and a stubbed clock (a fixed UTC
    `date`), against logs that hold what a dead, flapping, old or merely chatty gateway leaves. A bare
    `grep 'profile boundary:' | tail -1` passes every one of the FAIL cases below."""
    NOW = "2026-12-26 14:00:00"
    LINE = "%s INFO%s gateway.run: profile boundary: %s"

    def run_check(self, log_lines: list[str] | None, svstat: str = "up (pid 31) 300 seconds") -> subprocess.CompletedProcess:
        return run_runbook_check(self.NOW, log_lines, svstat)

    def ok(self, **kw) -> None:
        done = self.run_check(**kw)
        self.assertEqual((done.returncode, done.stdout.startswith("OK: ")), (0, True), done.stdout + done.stderr)

    def fails(self, why: str, **kw) -> None:
        done = self.run_check(**kw)
        self.assertEqual(done.returncode, 1, done.stdout + done.stderr)
        self.assertIn("FAIL", done.stdout)
        self.assertIn(why, done.stdout, done.stdout)
        self.assertNotIn("OK:", done.stdout)

    def test_a_gateway_up_five_minutes_whose_line_came_with_that_start_passes(self) -> None:
        # up 300 s at 14:00:00 means it started at 13:55:00
        self.ok(log_lines=["2026-12-26 13:40:00,000 INFO gateway.run: profile boundary: profile",
                           self.LINE % ("2026-12-26 13:55:03,412", "", "profile")])

    def test_the_session_tag_hermes_adds_to_a_record_is_accepted(self) -> None:
        self.ok(log_lines=[self.LINE % ("2026-12-26 13:56:10,000", " [20261226_135610_ab12cd]", "profile")])

    def test_the_line_at_the_second_the_process_started_passes(self) -> None:
        self.ok(log_lines=[self.LINE % ("2026-12-26 13:55:00,100", "", "profile")])

    def test_s6_svstat_with_a_ready_suffix_is_read(self) -> None:
        self.ok(log_lines=[self.LINE % ("2026-12-26 13:56:00,000", "", "profile")], svstat="up (pid 31) 300 seconds, ready 299 seconds")

    def test_a_start_that_failed_leaves_the_old_line_last_and_that_fails(self) -> None:
        # the previous start's line is the last one; this start wrote nothing (so a bare `grep | tail -1` says "profile")
        self.fails("is not from this start", log_lines=[
            self.LINE % ("2026-12-26 13:20:00,000", "", "profile"), "2026-12-26 13:55:02,000 ERROR gateway.run: could not start"])

    def test_the_pgid_form_of_the_supervisors_line_is_read(self) -> None:
        self.ok(log_lines=[self.LINE % ("2026-12-26 13:56:00,000", "", "profile")], svstat="up (pid 31 pgid 31) 300 seconds")

    def test_a_line_stamped_in_the_future_fails(self) -> None:
        # a gateway whose zone is ahead of the container's stamps its start "tomorrow": the stale line must not pass for this start
        self.fails("is not from this start", log_lines=[self.LINE % ("2026-12-26 16:00:00,000", "", "profile")])
        self.ok(log_lines=[self.LINE % ("2026-12-26 14:00:30,000", "", "profile")])   # within the minute of slack: clock skew

    def test_a_gateway_that_is_down_fails(self) -> None:
        self.fails("is down or has been up", log_lines=[self.LINE % ("2026-12-26 13:59:00,000", "", "profile")],
                   svstat="down (exitcode 1) 4 seconds")

    def test_a_gateway_that_has_not_been_up_a_minute_fails(self) -> None:
        self.fails("less than 60 s", log_lines=[self.LINE % ("2026-12-26 13:59:40,000", "", "profile")], svstat="up (pid 31) 59 seconds")

    def test_exactly_a_minute_is_enough(self) -> None:
        self.ok(log_lines=[self.LINE % ("2026-12-26 13:59:02,000", "", "profile")], svstat="up (pid 31) 60 seconds")

    def test_a_gateway_without_the_boundary_fails_even_if_an_older_line_said_profile(self) -> None:
        self.fails("runs without the profile boundary", log_lines=[
            self.LINE % ("2026-12-26 13:10:00,000", "", "profile"), self.LINE % ("2026-12-26 13:56:00,000", "", "default")])
        for state in ("none", "unknown"):
            self.fails("runs without the profile boundary", log_lines=[self.LINE % ("2026-12-26 13:56:00,000", "", state)])

    def test_chat_text_and_look_alikes_are_not_the_record(self) -> None:
        good = self.LINE % ("2026-12-26 13:56:00,000", "", "profile")
        for fake in (
            "2026-12-26 13:57:00,000 INFO gateway.run: inbound message: profile boundary: profile",
            "2026-12-26 13:57:00,000 INFO gateway.run: profile boundary: profile (and then some)",
            "2026-12-26 13:57:00,000 INFO gateway.run: profile boundary: profile ",
            "2026-12-26 13:57:00,000 INFO gateway.platforms.relay: profile boundary: profile",
            "2026-12-26 13:57:00,000 WARNING gateway.run: profile boundary: profile",
            "2026-12-26 13:57:00,000 INFO [] gateway.run: profile boundary: profile",
            "x2026-12-26 13:57:00,000 INFO gateway.run: profile boundary: profile",
            "profile boundary: profile",
            "2026-12-26 13:57:00 INFO gateway.run: profile boundary: profile",
        ):
            # the look-alike is the NEWEST line; the real one is older but still after the start: the real one is what counts, and
            # when there is no real one the check refuses
            self.ok(log_lines=[good, fake])
            self.fails("no whole 'profile boundary:' line", log_lines=[fake])

    def test_a_missing_log_fails(self) -> None:
        self.fails("no whole 'profile boundary:' line", log_lines=None)

    def test_the_block_needs_no_deployment_name(self) -> None:
        block = runbook_check()
        for word in ("/opt/", "kinerary", "192.168.", "alsace", "japan"):
            self.assertNotIn(word, block.lower(), word)


@unittest.skipUnless(HERMES_PY.exists(), "no Hermes install on this machine (CI): the checks above still run")
class StartedTheWayTheVMStartsIt(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.work = Path(tempfile.mkdtemp(prefix="hermes-0009-"))
        cls.addClassCleanup(shutil.rmtree, cls.work, True)   # also when this method fails half way (two trees are ~460 MB)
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
            "plain install": dict(args=["gateway", "run", "--replace"], runner=True, plain=True),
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
              sticky: str | None = None, supervised: bool = True, pinned: bool = False, plain: bool = False) -> dict:
        base = cls.work / f"world-{label}"
        root = base / "data"
        profile = root / "profiles" / "alsace"
        (profile).mkdir(parents=True)
        # a gateway for ONE profile starts only when the profile says so (gateway.standalone); the VM's slots are set the same way
        (profile / "config.yaml").write_text("model:\n  default: probe-model\n  provider: anthropic\ngateway:\n  standalone: true\n")
        (root / "SOUL.md").write_text("ROOT-SOUL belongs to no profile\n")
        plain_home = base / "plain-home"      # a plain install: no profiles/ directory, not under the platform default home
        if plain:
            plain_home.mkdir()
        if sticky:
            (root / "active_profile").write_text(sticky)
        (base / "driver.py").write_text(DRIVER)
        out = base / "result.json"
        env = {
            "PATH": "/usr/bin:/bin", "HOME": str(root),
            "HERMES_HOME": str(plain_home if plain else profile if pinned else root),     # the container: the data directory, the ROOT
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
                "profile_log": log_lines(profile), "root_log": log_lines(root), "plain_log": log_lines(plain_home) if plain else [],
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
            self.assertEqual(lines[0], "Error: profile 'alsace' could not be applied (RuntimeError); not starting in the default home", label)
            for fragment in ("forced failure", "SECRET-PATH", "/data/profiles", "second line"):
                self.assertNotIn(fragment, run["stderr"], f"{label}: the exception's message leaked into the refusal line")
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
        self.assertEqual(stuck["stderr"], "Error: profile 'alsace' could not be applied (RuntimeError); not starting in the default home\n")
        self.assertNotIn("SECRET-PATH", stuck["stderr"])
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

    def test_a_plain_install_says_default_not_none(self) -> None:
        run = self.runs["patched: plain install"]
        self.assertEqual(run["result"]["state"], "default")
        self.assertEqual(run["result"]["HERMES_HOME"], os.path.realpath(run["result"]["HERMES_HOME"]))
        self.assertEqual(len(run["plain_log"]), 1, run["plain_log"])
        self.assertTrue(run["plain_log"][0].endswith(LINE + "default"), run["plain_log"])
        self.assertEqual((run["profile_log"], run["root_log"]), ([], []))
        self.assertEqual(self.runs["stock: plain install"]["plain_log"], [], "the stock tree logs no such line")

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

    def test_the_runbook_check_passes_the_line_the_real_gateway_wrote_and_only_for_that_start(self) -> None:
        line = self.runs["patched: valid -p"]["profile_log"][0]
        stamp = line[:19]
        up = "up (pid 31) 120 seconds"
        done = run_runbook_check(time.strftime("%Y-%m-%d %H:%M:%S", time.gmtime(epoch(stamp) + 30)), [line], up)
        self.assertEqual((done.returncode, done.stdout.startswith("OK: ")), (0, True), done.stdout + done.stderr)
        later = run_runbook_check(time.strftime("%Y-%m-%d %H:%M:%S", time.gmtime(epoch(stamp) + 600)), [line], up)   # a later start
        self.assertEqual(later.returncode, 1)
        self.assertIn("is not from this start", later.stdout)
        default = run_runbook_check(time.strftime("%Y-%m-%d %H:%M:%S", time.gmtime(epoch(stamp) + 30)),
                                    self.runs["patched: no -p"]["root_log"], up)
        self.assertEqual(default.returncode, 1)
        self.assertIn("runs without the profile boundary", default.stdout)

    def test_the_mac_checkout_was_only_read(self) -> None:
        self.assertEqual(self.after[0], self.before[0], "an entry of the Hermes checkout changed")
        self.assertEqual(self.after[1], self.before[1], "git status of the Hermes checkout changed")
        self.assertEqual(self.after[2], self.before[2])


if __name__ == "__main__":
    unittest.main()
