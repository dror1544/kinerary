"""control-plane/deployment/vm-profile-boundary-rollout.py, against a fake container and supervisor.

What is real: the two scripts the tool runs inside the container (the config comparison and the turn count), its boundary
check (with `date` and `s6-svstat` answered from the fake clock), every file it writes, and the release tool it borrows
the gateway list from. What is fake: docker, the supervisor, `hermes config set`, the database's answers and the clock.

Run: python3 -m unittest tests.scripts.test_vm_profile_boundary_rollout
"""
from __future__ import annotations

import hashlib
import importlib.util
import io
import json
import os
import re
import shlex
import shutil
import signal
import sqlite3
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from datetime import datetime
from pathlib import Path
from unittest import mock

try:
    import yaml                          # for the fake `config set` only; the image has none, and see image_python()
except ImportError:
    yaml = None

REPO = Path(__file__).resolve().parents[2]
TOOL = REPO / "control-plane/deployment/vm-profile-boundary-rollout.py"
RUNBOOK = REPO / "docs/control-plane-vm-deployment.md"
_spec = importlib.util.spec_from_file_location("vm_profile_boundary_rollout", TOOL)
tool = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(tool)
vr = tool.vr

LITERAL = "${HERMES_HOME}"
SECRET = "sk-canary-value-that-must-never-be-printed"
ALL_FOUR = "".join(f"{hashlib.sha256(f.read_bytes()).hexdigest()}  {f.name}\n" for f in sorted(tool.PATCHES_DIR.glob("*.patch")))
HERMES_ROOT = Path(os.environ.get("KINERARY_HERMES_ROOT", Path.home() / ".hermes" / "hermes-agent"))
HERMES_PY = HERMES_ROOT / "venv/bin/python"
BASE_REV = "4097709b0"


def image_python() -> str | None:
    """An interpreter with ruamel.yaml, as the image's has. The container's scripts run in it with PyYAML made unimportable,
    because the image has none: a machine that happens to have both must not hide an `import yaml`."""
    for candidate in (sys.executable, str(HERMES_PY)):
        if Path(candidate).exists() and subprocess.run([candidate, "-I", "-c", "import ruamel.yaml"], capture_output=True).returncode == 0:
            return candidate
    return None


IMAGE_PYTHON = image_python()
NO_PYYAML = "import sys; sys.modules['yaml'] = None\n"


class Clock:
    def __init__(self) -> None:
        self.now = time.time()

    def time(self) -> float:
        return self.now

    monotonic = time

    def sleep(self, seconds: float) -> None:
        self.now += seconds


class FakeVM:
    """docker, s6 and `hermes config set`; also the Shell the tool runs them through."""

    def __init__(self, data: Path, clock: Clock) -> None:
        self.data, self.clock = data, clock
        self.manifest: str | None = ALL_FOUR
        self.started: dict[str, float] = {}
        self.down: set[str] = set()
        self.retired: list[str] = []
        self.database_up = self.retired_query_works = True
        self.nobodys: set[str] = set()          # running, and no live trip's
        self.acts: list[list[str]] = []
        self.state = "profile"                  # what a restarted gateway logs
        self.after_set = lambda path: None      # a side effect of `config set`
        self.before_restart_check = lambda: None
        self.restart_works = True
        self.never_stays_up = False

    def profile(self, name: str, config: dict | None = None, up_for: int = 5000) -> Path:
        home = self.data / "profiles" / name
        (home / "logs").mkdir(parents=True)
        path = home / "config.yaml"
        path.write_text(yaml.safe_dump(config if config is not None else {"model": {"default": "m"}, "mcp": {"key": SECRET}}, sort_keys=False))
        path.chmod(0o640)
        os.utime(path, (self.clock.now - 9000, self.clock.now - 9000))
        self.start(name, up_for)
        return path

    def start(self, name: str, ago: int = 0) -> None:
        self.started[name] = self.clock.now - ago
        stamp = datetime.fromtimestamp(self.started[name] + 1).strftime("%Y-%m-%d %H:%M:%S")
        with (self.data / "profiles" / name / "logs" / "gateway.log").open("a") as log:
            log.write(f"{stamp},000 INFO gateway.run: profile boundary: {self.state}\n")

    def lease(self, name: str, seconds: int = 600) -> None:
        db = sqlite3.connect(self.data / "profiles" / name / "state.db")
        db.execute("CREATE TABLE IF NOT EXISTS session_turn_leases (conversation_id TEXT, holder TEXT, expires_at REAL)")
        db.execute("INSERT INTO session_turn_leases VALUES ('c', 'h', ?)", (time.time() + seconds,))
        db.commit()
        db.close()

    def svstat(self, name: str) -> str:
        if name in self.down:
            return "down (exitcode 1) 4 seconds"
        up = 3 if self.never_stays_up else int(self.clock.now - self.started[name])
        return f"up (pid 31 pgid 31) {up} seconds"

    @staticmethod
    def done(code: int = 0, out: str = "", err: str = "") -> subprocess.CompletedProcess:
        return subprocess.CompletedProcess([], code, out.encode(), err.encode())

    def text(self, argv, **kwargs) -> str:
        return self.read(argv, **kwargs).stdout.decode()

    def read(self, argv, *, input=None, timeout=None, check=False) -> subprocess.CompletedProcess:
        argv = list(argv)
        assert argv[:2] == ["docker", "exec"], argv
        if vr.PG_CONTAINER in argv:
            if not self.database_up:
                if check:
                    raise vr.Refused("psql: down")
                return self.done(2, err="could not connect")
            sql = argv[-1]
            if "HAVING" in sql and not self.retired_query_works:
                if check:
                    raise vr.Refused("psql: that query failed")
                return self.done(1, err="that query failed")
            return self.done(out="\n".join(self.retired) if "HAVING" in sql else "1" if sql == "SELECT 1" else "")
        rest = [a for a in argv[2:] if a != "-i"]
        if rest[:2] == ["-u", "hermes"]:
            rest = rest[2:]
            self.last_user = "hermes"
        assert rest[0] == "hermes", argv
        rest = rest[1:]
        if rest[0] == "cat":
            return self.done(1, err="No such file") if self.manifest is None else self.done(out=self.manifest)
        if rest[0] == "ls":
            return self.done(out="\n".join(["main-hermes", *(f"gateway-{n}" for n in {**self.started, **dict.fromkeys(self.down)})]))
        if rest[0].endswith("s6-svstat"):
            return self.done(out=self.svstat(rest[1].rsplit("gateway-", 1)[1]) + "\n")
        if rest[0] == tool.PYTHON_IN_IMAGE:
            path = rest[-1].replace("/opt/data", str(self.data))
            assert self.last_user == "hermes" and rest[1:3] == ["-I", "-c"], argv
            return subprocess.run([IMAGE_PYTHON, "-I", "-c", NO_PYYAML + rest[3], path], input=input, capture_output=True)
        if rest[0] == "sh":
            return self.boundary_check(input.decode(), rest[2], rest[3])
        raise AssertionError(f"unexpected read: {argv}")

    def boundary_check(self, script: str, name: str, home: str) -> subprocess.CompletedProcess:
        with tempfile.TemporaryDirectory() as raw:
            stub = Path(raw)
            (stub / "date").write_text(f'#!{sys.executable}\nimport sys, datetime\na = sys.argv[1:]\n'
                                       f'print({int(self.clock.now)} if a == ["+%s"] else datetime.datetime.fromtimestamp(int(a[1][1:])).strftime(a[2][1:]))\n')
            (stub / "svstat").write_text(f"#!/bin/sh\necho '{self.svstat(name)}'\n")
            for f in stub.iterdir():
                f.chmod(0o755)
            return subprocess.run(["sh", "-s", name, home.replace("/opt/data", str(self.data))],
                                  input=script.replace("/command/s6-svstat", str(stub / "svstat")).encode(), capture_output=True,
                                  env={"PATH": f"{stub}:/usr/bin:/bin"})

    def act(self, argv, *, describe="", input=None, timeout=None, check=True, env=None, stream_output=False):
        argv = list(argv)
        self.acts.append(argv)
        if argv[3:4] == ["hermes"]:
            assert argv == ["docker", "exec", "hermes", "hermes", "-p", argv[5], "config", "set", "terminal.cwd", LITERAL], argv
            path = self.data / "profiles" / argv[5] / "config.yaml"
            data = yaml.safe_load(path.read_text()) or {}
            data["terminal"] = {**(data.get("terminal") or {}), "cwd": argv[-1]}
            path.write_text("# rewritten by Hermes\n" + yaml.safe_dump(data, sort_keys=True))
            self.after_set(path)
            os.utime(path, (self.clock.now, self.clock.now))
            return self.done()
        assert argv[:5] == ["docker", "exec", "hermes", "/command/s6-svc", "-r"], argv
        if not self.restart_works:
            return self.done(111, err="unable to control")
        self.clock.now += 2
        self.start(argv[5].rsplit("gateway-", 1)[1])
        return self.done()

    def changes(self) -> list[str]:
        return [f"set {a[5]}" if a[3] == "hermes" else f"restart {a[5].rsplit('gateway-', 1)[1]}" for a in self.acts]


@unittest.skipIf(yaml is None or IMAGE_PYTHON is None, "needs PyYAML for the fake and an interpreter with ruamel.yaml for the image's side")
class RolloutCase(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="boundary-rollout-"))
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.clock = Clock()
        self.vm = FakeVM(self.tmp / "data", self.clock)
        self.aside = self.tmp / "state" / "profile-cwd"
        for target, name, value in ((tool, "time", self.clock), (vr, "HERMES_DATA", self.tmp / "data"),
                                    (tool, "ASIDE_DIR", self.aside), (vr, "STATE_DIR", self.tmp / "state"),
                                    (vr, "ON_THE_VM", False),
                                    (vr, "GatewayLock", lambda cp: vr.nolock())):
            patcher = mock.patch.object(target, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        def live_companions(cp):
            cp.psql("SELECT 1")
            return [("slug", n) for n in self.vm.started if n != "trip-intake" and n not in self.vm.nobodys and n not in self.vm.retired]
        live = mock.patch.object(vr.ControlPlane, "live_companions", live_companions)
        live.start()
        self.addCleanup(live.stop)

    def go(self, *argv: str) -> tuple[int, str]:
        out = io.StringIO()
        shell = mock.patch.object(vr, "Shell", lambda report, dry_run=False: self.shell(dry_run))
        report = vr.Report
        with shell, mock.patch.object(vr, "Report", lambda: report(stream=out)):
            code = tool.main(list(argv))
        text = out.getvalue()
        self.assertNotIn(SECRET, text)
        return code, text

    def shell(self, dry_run: bool) -> FakeVM:
        self.assertEqual(dry_run, not self.executing, "the shell's dry-run flag does not follow --execute")
        return self.vm

    executing = True

    def execute(self, *argv: str) -> tuple[int, str]:
        self.executing = True
        return self.go("--execute", *argv)

    def dry(self, *argv: str) -> tuple[int, str]:
        self.executing = False
        return self.go(*argv)

    def cwd(self, name: str):
        return (yaml.safe_load((self.tmp / "data/profiles" / name / "config.yaml").read_text()).get("terminal") or {}).get("cwd")


class TheDryRun(RolloutCase):
    def test_it_is_the_default_lists_the_order_and_the_skips_and_changes_nothing(self) -> None:
        for name in ("trip-intake", "trip-b", "trip-a", "trip-old", "trip-down"):
            self.vm.profile(name)
        self.vm.retired, self.vm.down = ["trip-old"], {"trip-down"}
        self.vm.started["left-over"] = self.clock.now       # a slot with no profile folder
        before = {p: p.read_bytes() for p in (self.tmp / "data").rglob("*") if p.is_file()}
        code, text = self.dry()
        self.assertEqual(code, 0, text)
        self.assertIn("order: trip-a, trip-b, trip-intake", text)
        self.assertRegex(text, r"trip-old: skipped, retired trip")
        self.assertRegex(text, r"trip-down: skipped, the supervisor says it is down")
        self.assertRegex(text, r"left-over: skipped, supervisor without a profile")
        self.assertIn("Nothing was changed", text)
        self.assertEqual(self.vm.acts, [])
        self.assertEqual(before, {p: p.read_bytes() for p in (self.tmp / "data").rglob("*") if p.is_file()})
        self.assertFalse(self.aside.exists())

    def test_it_says_what_the_key_is_now_and_that_a_turn_would_stop_it(self) -> None:
        self.vm.profile("trip-a", {"terminal": {"cwd": "/w"}})
        self.vm.profile("trip-b")
        code, text = self.dry()
        self.assertEqual(code, 0, text)
        self.assertIn("trip-a: would set terminal.cwd (now set to '/w')", text)
        self.assertIn("trip-b: would set terminal.cwd (now absent)", text)
        self.vm.lease("trip-b")
        code, text = self.dry()
        self.assertEqual(code, 1, "something a run would refuse is not a clear plan")
        self.assertIn("it would refuse trip-b: a turn is running (1)", text)

    def test_one_unreadable_profile_does_not_hide_the_others(self) -> None:
        self.vm.profile("trip-a").write_text("a: [")
        self.vm.profile("trip-b").unlink()
        self.vm.profile("trip-c")
        code, text = self.dry()
        self.assertEqual(code, 1)
        for says in ("would refuse trip-a: could not read config.yaml", "would refuse trip-b: it has no config.yaml", "3. trip-c: would set"):
            self.assertIn(says, text)

    def test_an_old_value_that_is_not_a_text_is_shown_by_its_type(self) -> None:
        self.vm.profile("trip-a", {"terminal": {"cwd": {"key": SECRET}}})
        self.assertIn("is not a text", self.dry()[1])       # go() asserts the canary is not in it

    def test_on_an_older_image_it_still_lists_the_profiles_and_exits_1(self) -> None:
        self.vm.profile("trip-a")
        self.vm.manifest = ALL_FOUR.replace("0010-", "0011-")
        code, text = self.dry()
        self.assertEqual(code, 1)
        self.assertIn("lacks patch 0010", text)
        self.assertIn("1. trip-a", text)


class WhatItRefuses(RolloutCase):
    def test_an_image_without_each_of_the_four_patches(self) -> None:
        self.vm.profile("trip-a")
        for number in ("0007", "0008", "0009", "0010"):
            self.vm.manifest = "".join(ln + "\n" for ln in ALL_FOUR.splitlines() if f" {number}-" not in ln)
            code, text = self.execute()
            self.assertEqual((code, self.vm.acts), (1, []), number)
            self.assertIn(f"lacks patch {number}", text)
        self.vm.manifest = None
        self.assertEqual(self.execute()[0], 1)
        self.assertEqual(self.vm.acts, [])

    def test_a_patch_with_the_right_name_and_other_contents(self) -> None:
        self.vm.profile("trip-a")
        self.vm.manifest = re.sub(r"^\w{64}(?=  0008-)", "0" * 64, ALL_FOUR, flags=re.M)
        code, text = self.execute()
        self.assertEqual((code, self.vm.acts), (1, []))
        self.assertIn("lacks patch 0008 as this checkout has it", text)
        self.assertIn("run this from the commit the image was built from", text)

    def test_when_only_the_retired_trips_cannot_be_read(self) -> None:
        self.vm.profile("trip-a")
        self.vm.retired_query_works = False
        self.assertEqual((self.execute()[0], self.vm.acts), (1, []))

    def test_a_folder_or_a_file_that_is_a_link_to_another_trips(self) -> None:
        self.vm.profile("trip-b")
        other = self.tmp / "data/profiles/trip-b"
        before = {p: p.read_bytes() for p in other.rglob("*") if p.is_file()}
        for name in ("", "config.yaml", "logs", "logs/gateway.log", "state.db"):
            self.vm.profile("trip-a")
            link = self.tmp / "data/profiles/trip-a" / name
            if link.is_dir():
                shutil.rmtree(link)
            else:
                link.unlink(missing_ok=True)
            link.symlink_to(other / name)
            self.assertEqual(self.dry("--profile", "trip-a")[0], 1, name)
            code, text = self.execute("--profile", "trip-a")
            self.assertEqual((code, self.vm.acts), (1, []), name)
            self.assertIn("is a link", text)
            self.assertEqual(before, {p: p.read_bytes() for p in other.rglob("*") if p.is_file()}, name)
            home = self.tmp / "data/profiles/trip-a"
            home.unlink() if home.is_symlink() else shutil.rmtree(home)

    def test_an_empty_config_before_it_is_written(self) -> None:
        path = self.vm.profile("trip-a")
        path.write_text("\n")
        self.assertEqual(self.dry()[0], 1)
        code, text = self.execute()
        self.assertEqual((code, self.vm.acts, path.read_text()), (1, [], "\n"))
        self.assertIn("config.yaml is empty", text)

    def test_an_unreachable_database_because_retired_trips_cannot_be_told_apart(self) -> None:
        self.vm.profile("trip-a")
        self.vm.database_up = False
        code, _ = self.execute()
        self.assertEqual((code, self.vm.acts), (1, []))

    def test_a_named_profile_that_is_retired_or_unknown_before_any_other_is_touched(self) -> None:
        self.vm.profile("trip-a")
        self.vm.profile("trip-old")
        self.vm.retired = ["trip-old"]
        for name, why in (("trip-old", "retired trip"), ("nobody", "no such gateway")):
            code, text = self.execute("--profile", "trip-a", "--profile", name)
            self.assertEqual((code, self.vm.acts), (1, []))
            self.assertIn(why, text)

    def test_a_turn_before_the_change(self) -> None:
        path = self.vm.profile("trip-intake")
        before = path.read_bytes()
        self.vm.lease("trip-intake")
        code, text = self.execute()
        self.assertEqual((code, self.vm.acts, path.read_bytes()), (1, [], before))
        self.assertIn("an interview turn is running", text)

    def test_a_turn_that_starts_between_the_change_and_the_restart_and_the_next_run_finishes(self) -> None:
        self.vm.profile("trip-a")
        self.vm.after_set = lambda path: self.vm.lease("trip-a")
        code, text = self.execute()
        self.assertEqual((code, self.vm.changes()), (1, ["set trip-a"]))
        self.assertIn("just before the restart", text)
        self.assertIn("config unset terminal.cwd", text)            # its undo is already known
        (self.tmp / "data/profiles/trip-a/state.db").unlink()
        self.vm.acts.clear()
        code, text = self.execute()
        self.assertEqual((code, self.vm.changes()), (0, ["restart trip-a"]), text)

    def test_an_old_value_the_undo_could_not_put_back(self) -> None:
        for value in (["x"], {"k": "v"}, True, 5, "-x"):
            path = self.vm.profile("trip-a", {"terminal": {"cwd": value}})
            before = path.read_bytes()
            code, text = self.execute()
            self.assertEqual((code, self.vm.acts, path.read_bytes()), (1, [], before))
            self.assertRegex(text, "could not (be put|put it) back")
            self.assertIn("it would refuse", self.dry()[1])
            shutil.rmtree(self.tmp / "data/profiles/trip-a")

    def test_a_config_that_does_not_parse_and_its_text_is_not_repeated(self) -> None:
        path = self.vm.profile("trip-a")
        for broken in (f"a: [\n{SECRET}: {{", f"{SECRET}\n", f"a: b: {SECRET}\n", f"!!python/{SECRET} x\n"):
            path.write_text(broken)
            code, text = self.execute()         # go() asserts the canary is not in the text
            self.assertEqual((code, self.vm.acts), (1, []))
            self.assertIn("could not read config.yaml", text)

    def test_an_expired_lease_is_not_a_turn(self) -> None:
        self.vm.profile("trip-a")
        self.vm.lease("trip-a", -5)
        self.assertEqual(self.execute()[0], 0)

    def test_an_unreadable_turn_count(self) -> None:
        self.vm.profile("trip-a")
        (self.tmp / "data/profiles/trip-a/state.db").write_bytes(b"not a database, long enough to be looked at" * 40)
        self.assertEqual((self.execute()[0], self.vm.acts), (1, []))

    @unittest.skipIf(os.geteuid() == 0, "running as root")
    def test_on_the_vm_anyone_but_root_even_for_a_dry_run(self) -> None:
        self.vm.profile("trip-a")
        with mock.patch.object(vr, "ON_THE_VM", True), mock.patch("sys.stderr", io.StringIO()):
            self.assertEqual((self.execute()[0], self.dry()[0], self.vm.acts), (2, 2, []))

    def test_while_another_release_action_runs(self) -> None:
        self.vm.profile("trip-a")
        with vr.lock():
            code, text = self.execute()
        self.assertEqual((code, self.vm.acts), (1, []))
        self.assertIn("another kinerary-cp-release action", text)


class TheChange(RolloutCase):
    def test_one_profile_at_a_time_the_interviewer_last(self) -> None:
        for name in ("trip-intake", "trip-b", "trip-a"):
            self.vm.profile(name)
        code, text = self.execute()
        self.assertEqual(code, 0, text)
        self.assertEqual(self.vm.changes(), ["set trip-a", "restart trip-a", "set trip-b", "restart trip-b", "set trip-intake", "restart trip-intake"])
        self.assertEqual({self.cwd(n) for n in ("trip-a", "trip-b", "trip-intake")}, {LITERAL})
        self.assertEqual(text.count("relative read not checked"), 3)

    def test_a_gateway_of_no_live_trip_is_left_alone_unless_it_is_named(self) -> None:
        self.vm.profile("trip-a")
        self.vm.profile("stray")
        self.vm.nobodys = {"stray"}
        _, text = self.execute()
        self.assertEqual(self.vm.changes(), ["set trip-a", "restart trip-a"])
        self.assertIn("stray: skipped, neither", text)
        self.assertEqual(self.execute("--profile", "stray")[0], 0)
        self.assertEqual(self.vm.changes()[2:], ["set stray", "restart stray"])

    def test_the_interviewer_is_last_even_when_named_first(self) -> None:
        for name in ("trip-intake", "trip-b"):
            self.vm.profile(name)
        self.execute("--profile", "trip-intake", "--profile", "trip-b")
        self.assertEqual(self.vm.changes()[-1], "restart trip-intake")

    def test_the_copy_keeps_the_bytes_and_the_mode_and_no_companion_can_reach_it(self) -> None:
        path = self.vm.profile("trip-a")
        before = path.read_bytes()
        self.execute()
        copies = list(self.aside.glob("trip-a.*.yaml"))
        self.assertEqual([c.read_bytes() for c in copies], [before])
        self.assertEqual(stat.S_IMODE(copies[0].stat().st_mode), 0o640)
        self.assertEqual(stat.S_IMODE(self.aside.stat().st_mode), 0o700)
        self.assertNotIn(self.tmp / "data", self.aside.parents)

    def test_another_key_that_changed_stops_it_by_name_and_so_does_the_next_run(self) -> None:
        def drift(path: Path) -> None:
            data = yaml.safe_load(path.read_text())
            data["mcp"]["key"], data["terminal"]["timeout"] = SECRET + "2", 5
            path.write_text(yaml.safe_dump(data))
        self.vm.profile("trip-a")
        self.vm.after_set = drift
        for _ in range(2):                  # the second run finds the key set, and must not take that for done
            code, text = self.execute()
            self.assertEqual((code, self.vm.changes()), (1, ["set trip-a"]))
            self.assertIn("more than terminal.cwd changed in config.yaml (mcp.key, terminal)", text)
            self.assertIn("NOT restarted", text)
            self.assertNotIn("config unset", text)      # it would leave mcp.key wrong, and restart the gateway with it
            self.assertNotIn("s6-svc", text)
            self.assertEqual(text.count("cp -p --remove-destination"), 1)
            self.assertNotIn("config unset", (self.aside / "trip-a.undo.txt").read_text())
        shutil.copy2(self.aside / "trip-a.pending.yaml", self.tmp / "data/profiles/trip-a/config.yaml")     # the printed way back
        self.vm.after_set = lambda path: None
        self.assertEqual(self.execute()[0], 0)
        self.assertIn("config unset", (self.aside / "trip-a.undo.txt").read_text())

    def test_a_value_that_changes_type_counts_as_a_change(self) -> None:
        self.vm.profile("trip-a", {"a": {"flag": True}})
        self.vm.after_set = lambda path: path.write_text(path.read_text().replace("flag: true", "flag: 1"))
        code, text = self.execute()
        self.assertEqual(code, 1)
        self.assertIn("(a.flag)", text)

    def test_a_value_an_expanding_shell_wrote_stops_it(self) -> None:
        self.vm.profile("trip-a")
        self.vm.after_set = lambda path: path.write_text(path.read_text().replace(LITERAL, "/opt/data"))
        code, text = self.execute()
        self.assertEqual((code, self.vm.changes()), (1, ["set trip-a"]))
        self.assertIn("does not read back as the literal", text)

    def test_a_changed_mode_stops_it(self) -> None:
        self.vm.profile("trip-a")
        self.vm.after_set = lambda path: path.chmod(0o600)
        code, text = self.execute()
        self.assertEqual((code, self.vm.changes()), (1, ["set trip-a"]))
        self.assertIn("owner or mode", text)


class WhatThePlanWarnsOf(RolloutCase):
    def test_an_edit_the_gateway_has_not_loaded(self) -> None:
        path = self.vm.profile("trip-a")
        self.vm.profile("trip-intake")
        for run in (self.dry, self.execute):
            os.utime(path, (self.clock.now - 100, self.clock.now - 100))
            text = run()[1]
            self.assertIn("trip-a: config.yaml was written after its gateway started", text)
            self.assertNotIn("trip-intake: config.yaml was written after", text)

    def test_also_for_a_profile_that_is_already_set(self) -> None:
        path = self.vm.profile("trip-a", {"terminal": {"cwd": LITERAL}})
        os.utime(path, (self.clock.now - 100, self.clock.now - 100))
        self.assertIn("a restart also applies", self.dry()[1])
        self.assertIn("a restart also applies", self.execute()[1])


class TheUndo(RolloutCase):
    def undo_of(self, text: str, name: str) -> list[list[str]]:
        block = text.split(f"# {name}\n", 1)[1].split("\n#", 1)[0].split("\n\n", 1)[0]
        return [shlex.split(ln) for ln in block.strip().splitlines()]

    def test_a_key_that_was_absent_is_removed_and_one_that_was_set_gets_its_value_back(self) -> None:
        self.vm.profile("trip-a")
        self.vm.profile("trip-b", {"terminal": {"cwd": "/srv/o'ne two", "timeout": 5}})
        _, text = self.execute()
        restart = ["docker", "exec", "hermes", "/command/s6-svc", "-r"]
        self.assertEqual(self.undo_of(text, "trip-a"), [["docker", "exec", "hermes", "hermes", "-p", "trip-a", "config", "unset", "terminal.cwd"],
                                                        [*restart, "/run/service/gateway-trip-a"]])
        self.assertEqual(self.undo_of(text, "trip-b")[0][-3:], ["set", "terminal.cwd", "/srv/o'ne two"])

    def test_a_run_stopped_right_after_the_write_leaves_the_undo_and_says_what_is_unfinished(self) -> None:
        # A shell starts a background job (`... &`) with Ctrl-C ignored: this test must not depend on how it was started.
        self.addCleanup(signal.signal, signal.SIGINT, signal.signal(signal.SIGINT, signal.default_int_handler))
        for number, stop in enumerate((signal.SIGINT, signal.SIGTERM, signal.SIGHUP)):
            name = f"trip-{number}"
            self.vm.profile(name)
            self.vm.acts.clear()
            old = {s: signal.getsignal(s) for s in (signal.SIGTERM, signal.SIGHUP)}
            self.vm.after_set = lambda path, stop=stop: os.kill(os.getpid(), stop)
            code, text = self.execute("--profile", name)
            for s, handler in old.items():
                signal.signal(s, handler)
            self.assertEqual((code, self.vm.changes()), (1, [f"set {name}"]))
            self.assertEqual(self.undo_of(text, name)[0][-2:], ["unset", "terminal.cwd"])
            self.assertIn("unset terminal.cwd", (self.aside / f"{name}.undo.txt").read_text())
            self.assertIn(f"{name}: UNFINISHED", text)
            self.vm.after_set = lambda path: None
            path = self.tmp / "data/profiles" / name / "config.yaml"
            os.utime(path, (self.clock.now, self.clock.now))
            self.vm.acts.clear()
            code, text = self.execute("--profile", name)
            self.assertEqual((code, self.vm.changes()), (0, [f"restart {name}"]), text)
            self.assertNotIn("UNFINISHED", text)

    def test_a_run_for_one_profile_names_another_that_was_left_unfinished(self) -> None:
        self.vm.profile("trip-a")
        self.vm.profile("trip-b")
        self.vm.after_set = lambda path: path.chmod(0o600)
        self.execute("--profile", "trip-a")
        self.vm.after_set = lambda path: None
        _, text = self.execute("--profile", "trip-b")
        self.assertIn("trip-a: UNFINISHED", text)
        self.assertIn("cp -p --remove-destination", text)

    def test_under_nohup_a_hangup_does_not_stop_it(self) -> None:
        self.vm.profile("trip-a")
        self.vm.after_set = lambda path: os.kill(os.getpid(), signal.SIGHUP)
        old = signal.signal(signal.SIGHUP, signal.SIG_IGN), signal.getsignal(signal.SIGTERM)
        try:
            code, text = self.execute()
        finally:
            signal.signal(signal.SIGHUP, old[0])
            signal.signal(signal.SIGTERM, old[1])
        self.assertEqual((code, self.vm.changes()), (0, ["set trip-a", "restart trip-a"]), text)

    def test_a_second_run_prints_the_same_undo(self) -> None:
        self.vm.profile("trip-a")
        first = self.undo_of(self.execute()[1], "trip-a")
        self.assertEqual(self.undo_of(self.execute()[1], "trip-a"), first)

    def test_a_profile_that_came_already_set_has_none(self) -> None:
        self.vm.profile("trip-a", {"terminal": {"cwd": LITERAL}})
        self.assertIn("was set before this tool came", self.execute()[1])


class RunningItAgain(RolloutCase):
    def test_a_finished_profile_is_checked_and_not_restarted(self) -> None:
        self.vm.profile("trip-a")
        self.execute()
        self.vm.acts.clear()
        code, text = self.execute()
        self.assertEqual((code, self.vm.acts), (0, []), text)
        self.assertIn("profile boundary: profile", text)

    def test_an_already_set_profile_restarts_only_if_its_gateway_is_older_than_its_config(self) -> None:
        path = self.vm.profile("trip-a", {"terminal": {"cwd": LITERAL}}, up_for=500)
        self.execute()
        self.assertEqual(self.vm.acts, [])
        os.utime(path, (self.clock.now - 100, self.clock.now - 100))
        self.execute()
        self.assertEqual(self.vm.changes(), ["restart trip-a"])

    def test_an_already_set_profile_outside_the_boundary_fails(self) -> None:
        self.vm.state = "default"
        self.vm.profile("trip-a", {"terminal": {"cwd": LITERAL}})
        code, text = self.execute()
        self.assertEqual(code, 1)
        self.assertIn("without the profile boundary", text)


class TheRestartAndTheCheck(RolloutCase):
    def stops_at_the_first(self, says: str) -> None:
        code, text = self.execute()
        self.assertEqual((code, self.vm.changes()), (1, ["set trip-a", "restart trip-a"]), text)
        self.assertIn(says, text)
        self.assertIn("NOT done: trip-a, trip-b", text)
        self.assertIn("config unset terminal.cwd", text)

    def setUp(self) -> None:
        super().setUp()
        self.vm.profile("trip-a")
        self.vm.profile("trip-b")

    def test_a_gateway_that_starts_outside_the_boundary(self) -> None:
        self.vm.state = "default"
        self.stops_at_the_first("without the profile boundary")

    def test_a_restart_the_supervisor_does_not_take(self) -> None:
        self.vm.restart_works = False
        self.stops_at_the_first("did not take the restart")

    def test_a_gateway_that_does_not_stay_up(self) -> None:
        self.vm.never_stays_up = True
        self.stops_at_the_first("was not up for 60 s")

    def test_a_restart_that_left_the_old_process_running_is_not_taken_for_a_new_one(self) -> None:
        self.vm.start = lambda name, ago=0: None
        self.stops_at_the_first("was not up for 60 s")


@unittest.skipIf(not HERMES_PY.exists(), "no Hermes install on this machine (CI)")
class TheRealConfigCommand(unittest.TestCase):
    """The pinned Hermes' own `config set` and `config unset`, on a scratch data root: the fake above must not flatter it."""

    def test_it_changes_the_one_key_and_the_undo_takes_it_back(self) -> None:
        work = Path(tempfile.mkdtemp(prefix="boundary-real-config-"))
        self.addCleanup(shutil.rmtree, work, ignore_errors=True)
        tree, home = work / "tree", work / "data/profiles/trip-a"
        tree.mkdir()
        home.mkdir(parents=True)
        archive = subprocess.run(["git", "-C", str(HERMES_ROOT), "archive", BASE_REV], capture_output=True, check=True)
        subprocess.run(["tar", "-x", "-C", str(tree)], input=archive.stdout, check=True)
        path = home / "config.yaml"

        def hermes(*args: str) -> None:
            code = "import sys; sys.path.insert(0, sys.argv.pop(1)); from hermes_cli.main import main; sys.exit(main())"
            done = subprocess.run([str(HERMES_PY), "-I", "-B", "-c", code, str(tree), "-p", "trip-a", *args], capture_output=True, text=True,
                                  env={"PATH": "/usr/bin:/bin", "HOME": str(work / "data"), "HERMES_HOME": str(work / "data"),
                                       "HERMES_DISABLE_LAZY_INSTALLS": "1"}, timeout=300)
            self.assertEqual(done.returncode, 0, done.stdout + done.stderr)

        def compare(before: bytes) -> dict:
            got = subprocess.run([str(HERMES_PY), "-I", "-c", NO_PYYAML + tool.CONFIG_PY, str(path)], input=before, capture_output=True)
            self.assertEqual(got.returncode, 0, got.stderr)
            return json.loads(got.stdout)

        for terminal in ("", "terminal:\n  cwd: /srv/old\n  timeout: 90\n"):
            before = ("# a comment\nmodel:\n  default: m\n  provider: anthropic\nmcp_servers:\n  trip:\n    url: http://x/mcp\n"
                      "    headers: {Authorization: 'Bearer ${TRIP_KEY}'}\ndisabled_toolsets: [terminal, browser]\nflags: {enabled: true, quiet: 'yes', ctx: 7, ratio: 0.50}\n"
                      + terminal).encode()
            path.write_bytes(before)
            path.chmod(0o640)
            hermes("config", "set", tool.KEY, LITERAL)
            got = compare(before)
            self.assertEqual((got["now"], got["changed"]), ({"set": True, "value": LITERAL}, []), path.read_text())
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o640)
            undo = tool.Rollout.undo_text(None, "trip-a", got["before"]["set"], got["before"]["value"]).splitlines()[0]
            hermes(*shlex.split(undo)[6:])
            got = compare(before)
            self.assertEqual((got["now"], got["changed"]), (got["before"], []), path.read_text())
        # a bare `n` is a truth value to Hermes, in the file it reads and in the one it writes; read any other way it "changed"
        before = b"model: {default: m}\nflags: {n: 7}\n"
        path.write_bytes(before)
        hermes("config", "set", tool.KEY, LITERAL)
        self.assertEqual(compare(before)["changed"], [], path.read_text())


class ThePieces(unittest.TestCase):
    def test_the_check_is_the_runbooks_word_for_word(self) -> None:
        block = re.search(r"<<'CHECK'\n(.*?)\nCHECK\n", RUNBOOK.read_text(), re.S).group(1)
        self.assertEqual(tool.CHECK_SH.strip(), block.strip())

    def test_the_supervisors_line(self) -> None:
        for line, want in (("up (pid 31) 300 seconds", 300), ("up (pid 31 pgid 31) 60 seconds, ready 59 seconds", 60),
                           ("down (exitcode 1) 4 seconds", None), ("", None), ("up (pid 3", None)):
            self.assertEqual(tool.up_seconds(line), want, line)

    def test_a_patch_is_named_by_its_file_not_by_a_mention(self) -> None:
        self.assertEqual(tool.missing_patches(ALL_FOUR), [])
        self.assertEqual(tool.missing_patches("# 0007- 0008- 0009- 0010-\n"), ["0007", "0008", "0009", "0010"])


if __name__ == "__main__":
    unittest.main()
