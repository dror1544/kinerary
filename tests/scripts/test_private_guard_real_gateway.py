"""The private-conversation guard's armed check, against a REAL `hermes gateway run`.

Why this file exists. Guard 1.3.1 made the installer (`check_plugin_armed`) and the prompt refresh
(scripts/companion-refresh-prompts.sh) read the plugin's armed line from the profile's gateway.log. A reviewer started real
gateways and the line never landed there: Hermes loads plugins while the command line starts, before the gateway opens
gateway.log (gateway/run.py `setup_logging(mode="gateway")`), so the line is only in agent.log, and the refresh exited 7 on a
healthy gateway after 45 s. The tests of 1.3.1 missed it because each wrote the line into gateway.log itself, or opened the
gateway log before the plugin loaded. Nothing here writes a log line: the only writer is Hermes.

What it does. For a scratch profile (scratch HOME and HERMES_HOME, the guard copied into the profile's plugins directory and
named in plugins.enabled, which is what the installer does; no platform credentials, `gateway.standalone: true` so the gateway
runs by itself) it starts the real gateway with the Mac's ~/.hermes/hermes-agent interpreter and code, READ-ONLY (`-B`, no
bytecode written into it, HERMES_DISABLE_LAZY_INSTALLS=1, never an install, an update or a git command in it, never
~/.hermes itself), then runs the scripts' own checks over the logs that gateway wrote:

  * the refresh script, end to end, with a `launchctl` stand-in that stops the first real gateway and starts a second one
    (the restart), on a profile name that cannot exist live: guard enabled -> exit 0; guard disabled -> exit 7;
  * the installer's `check_plugin_armed`, its real functions lifted out of the script: guard enabled -> armed; disabled ->
    `WARN PRIVATE_GUARD_INACTIVE <profile> not_armed`.

Every negative case first proves that the gateway DID come up (a new "Starting Hermes Gateway" line in gateway.log after the
restart mark, the process alive), so that a failure is about the guard and not about a gateway that never started.

Skipped without a Hermes install on the machine (CI has none and never runs it): the skip says so. Every process started here is
in its own session and is stopped by its process group when the test ends; the test fails if one survives.
"""
from __future__ import annotations

import glob
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import textwrap
import time
import unittest
import uuid
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
PLUGIN = REPO / ".agents" / "hermes-plugins" / "private-conversation-guard"
PLUGIN_NAME = "hermes-private-conversation-guard"
INSTALLED_FILES = ("__init__.py", "plugin.yaml", "LICENSE")
GUARD_LIST = "profile-templates/familytrip-companion/hermes-plugins.txt"
HERMES_ROOT = Path.home() / ".hermes" / "hermes-agent"
HERMES_PY = HERMES_ROOT / "venv" / "bin" / "python"

# What the gateway runs: Hermes' own entry point, the way the launch agent's `hermes gateway run` reaches it, without the
# launcher's dependency-environment step (which would build one under the scratch home).
LAUNCH = ("import sys; sys.path.insert(0, %r); from hermes_cli.main import main; sys.argv = ['hermes', 'gateway', 'run']; "
          "sys.exit(main())" % str(HERMES_ROOT))

# The stand-in for launchd. `launchctl --spawn`: start the real gateway detached (its own session, reparented to init, which
# reaps it) and print its pid. `launchctl kickstart -k gui/<uid>/ai.hermes.gateway-<profile>`: the one call the Mac form of the
# refresh makes; anything else is refused, so a stand-in that is not the one on PATH cannot be mistaken for it. It stops the
# gateway whose pid is in the pidfile (its process group, until it is gone) and starts another.
FAKE_LAUNCHCTL = '''#!{python}
import json, os, signal, subprocess, sys, time
conf = json.load(open({conf!r}))
def spawn():
    out = open(conf["stdout"], "ab")
    p = subprocess.Popen([conf["python"], "-B", "-I", "-c", conf["launch"]], env=conf["env"], stdin=subprocess.DEVNULL,
                         stdout=out, stderr=out, start_new_session=True, close_fds=True)
    open(conf["pidfile"], "w").write(str(p.pid))
    open(conf["pids"], "a").write(str(p.pid) + "\\n")
    return p.pid
def gone(pgid):
    # On macOS, for a few milliseconds after a process dies, asking about its group answers PermissionError: not gone yet, ask again.
    try:
        os.killpg(pgid, 0)
    except ProcessLookupError:
        return True
    except PermissionError:
        return False
    return False
args = sys.argv[1:]
if args == ["--spawn"]:
    print(spawn()); sys.exit(0)
open(conf["calls"], "a").write("launchctl " + " ".join(args) + "\\n")
if args != ["kickstart", "-k", "gui/%d/ai.hermes.gateway-%s" % (os.getuid(), conf["profile"])]:
    sys.exit(64)
old = int(open(conf["pidfile"]).read())
try:
    os.killpg(old, signal.SIGTERM)
except (ProcessLookupError, PermissionError):
    pass    # already gone, or in the moment after it died (macOS): the wait below decides
deadline = time.time() + 60
while not gone(old) and time.time() < deadline:
    time.sleep(0.2)
if not gone(old):
    os.killpg(old, signal.SIGKILL)
    time.sleep(1)
spawn()
sys.exit(0)
'''


@unittest.skipUnless(HERMES_PY.exists(), "no Hermes install on this machine (CI has none): the real-gateway checks did NOT run here")
class TheArmedCheckAgainstARealGateway(unittest.TestCase):
    def setUp(self) -> None:
        # A short root: the gateway binds unix sockets under HERMES_HOME and a long path is refused (AF_UNIX path too long).
        self.root = Path(tempfile.mkdtemp(prefix="kg", dir="/tmp")).resolve()
        self.addCleanup(shutil.rmtree, self.root, True)
        self.profile = "kgtest-" + uuid.uuid4().hex[:8]    # no live profile can have this name
        self.home = self.root / "home"
        self.pdir = self.home / ".hermes" / "profiles" / self.profile
        (self.pdir / "plugins" / PLUGIN_NAME).mkdir(parents=True)
        for name in INSTALLED_FILES:
            shutil.copy(PLUGIN / name, self.pdir / "plugins" / PLUGIN_NAME / name)
        self.write_config(guard=True)
        (self.home / ".hermes" / "hermes-agent" / "venv" / "bin").mkdir(parents=True)   # the refresh's own python (Mac form)
        (self.home / ".hermes" / "hermes-agent" / "venv" / "bin" / "python").symlink_to(sys.executable)
        self.bin = self.root / "bin"
        self.bin.mkdir()
        self.pidfile, self.pids, self.calls = self.root / "pid", self.root / "pids", self.root / "calls"
        self.sockets_before = set(glob.glob("/tmp/hermes-gw-*.sock"))
        env = {"PATH": "/usr/bin:/bin", "HOME": str(self.home), "HERMES_HOME": str(self.pdir), "TMPDIR": str(self.root),
               "HERMES_DISABLE_LAZY_INSTALLS": "1"}
        conf = self.root / "launchctl.json"
        conf.write_text(json.dumps({"python": str(HERMES_PY), "launch": LAUNCH, "env": env, "stdout": str(self.root / "gateway.out"),
                                    "pidfile": str(self.pidfile), "pids": str(self.pids), "calls": str(self.calls), "profile": self.profile}))
        launchctl = self.bin / "launchctl"
        launchctl.write_text(FAKE_LAUNCHCTL.format(python=sys.executable, conf=str(conf)))
        launchctl.chmod(0o755)
        uname = self.bin / "uname"
        uname.write_text("#!/bin/sh\necho Darwin\n")
        uname.chmod(0o755)
        self.addCleanup(self.stop_every_gateway)
        # The repo the refresh runs from: the script, the template's plugin list and the vendored manifest.
        self.repo = self.root / "repo"
        for rel in ("scripts/companion-refresh-prompts.sh", GUARD_LIST, ".agents/hermes-plugins/private-conversation-guard/plugin.yaml"):
            (self.repo / rel).parent.mkdir(parents=True, exist_ok=True)
            shutil.copy(REPO / rel, self.repo / rel)
        self.version = re.search(r"(?m)^version:\s*(\S+)", (PLUGIN / "plugin.yaml").read_text()).group(1)
        self.needle = f"private-conversation-guard v{self.version} armed (pre_tool_call, transform_tool_result)"

    # -- the scratch profile and its gateways

    def write_config(self, guard: bool) -> None:
        """What the installer's `record_plugin_enabled` leaves: the plugin named in plugins.enabled (or, for the negative case, not)."""
        enabled = f"  enabled:\n    - {PLUGIN_NAME}\n" if guard else "  enabled: []\n"
        (self.pdir / "config.yaml").write_text(f"plugins:\n{enabled}gateway:\n  standalone: true\n")

    @property
    def agent_log(self) -> Path:
        return self.pdir / "logs" / "agent.log"

    @property
    def gateway_log(self) -> Path:
        return self.pdir / "logs" / "gateway.log"

    @staticmethod
    def text(path: Path) -> str:
        return path.read_text(errors="replace") if path.exists() else ""

    def spawn_gateway(self) -> int:
        done = subprocess.run([str(self.bin / "launchctl"), "--spawn"], capture_output=True, text=True, timeout=30)
        self.assertEqual(done.returncode, 0, done.stderr)
        return int(done.stdout.strip())

    def current_pid(self) -> int:
        return int(self.pidfile.read_text())

    def alive(self, pid: int) -> bool:
        try:
            os.killpg(pid, 0)
        except ProcessLookupError:
            return False
        return True

    def wait_for(self, what: str, check, timeout: float = 90) -> None:
        deadline = time.time() + timeout
        while time.time() < deadline:
            if check():
                return
            time.sleep(0.5)
        self.fail(f"{what} did not happen within {timeout:.0f}s\n--- gateway.log\n{self.text(self.gateway_log)[-1500:]}\n--- gateway output\n"
                  f"{self.text(self.root / 'gateway.out')[-1500:]}")

    def wait_until_up(self, pid: int, after: int = 0) -> None:
        """The gateway process is alive and gateway.log has a 'Starting Hermes Gateway' line past byte `after`: it came up."""
        self.wait_for("the gateway's startup line", lambda: self.alive(pid) and "Starting Hermes Gateway" in self.text(self.gateway_log)[after:])

    def stop_every_gateway(self) -> None:
        pids = [int(x) for x in self.text(self.pids).split()]
        for pid in pids:
            if self.alive(pid):
                try:
                    os.killpg(pid, signal.SIGTERM)
                except ProcessLookupError:
                    pass
        deadline = time.time() + 60
        while time.time() < deadline and any(self.alive(p) for p in pids):
            time.sleep(0.3)
        for pid in pids:
            if self.alive(pid):
                os.killpg(pid, signal.SIGKILL)
        time.sleep(0.5)
        survivors = [p for p in pids if self.alive(p)]
        leftover = sorted(set(glob.glob("/tmp/hermes-gw-*.sock")) - self.sockets_before)
        self.assertEqual(survivors, [], "a gateway this test started is still running")
        self.assertEqual(leftover, [], "a control socket this test's gateway made is still there")

    # -- the refresh script, end to end

    def run_refresh(self, *args: str) -> subprocess.CompletedProcess:
        env = {"PATH": f"{self.bin}:/usr/bin:/bin", "HOME": str(self.home), "TMPDIR": str(self.root)}
        return subprocess.run(["bash", str(self.repo / "scripts" / "companion-refresh-prompts.sh"), *args],
                              capture_output=True, text=True, env=env, timeout=300)

    def refresh_scenario(self, guard_at_restart: bool, registration_wait: str):
        first = self.spawn_gateway()
        self.wait_until_up(first)
        self.wait_for("the first gateway's state.db", lambda: (self.pdir / "state.db").exists())
        self.assertIn(self.needle, self.text(self.agent_log), "the premise: the first gateway loaded the guard")
        agent_mark, gateway_mark = len(self.text(self.agent_log)), len(self.text(self.gateway_log))
        if not guard_at_restart:
            self.write_config(guard=False)          # disabled between the first start and the restart
        result = self.run_refresh("--registration-wait", registration_wait, self.profile)
        calls = self.text(self.calls).splitlines()
        self.assertEqual(calls, [f"launchctl kickstart -k gui/{os.getuid()}/ai.hermes.gateway-{self.profile}"],
                         "the restart went through the stand-in, once, with the call the script makes on the Mac")
        second = self.current_pid()
        self.assertNotEqual(first, second, result.stdout + result.stderr)
        self.assertFalse(self.alive(first), "the restart stopped the first gateway")
        return result, second, agent_mark, gateway_mark

    def test_the_refresh_confirms_a_real_gateway_that_loaded_the_guard(self) -> None:
        result, second, agent_mark, gateway_mark = self.refresh_scenario(guard_at_restart=True, registration_wait="60")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(result.stdout.strip().splitlines()[-1].split(" prompts=")[0], f"REFRESHED {self.profile}")
        self.assertIn(f"{PLUGIN_NAME} v{self.version} armed for {self.profile}", result.stderr)
        self.wait_until_up(second, gateway_mark)
        self.assertIn(self.needle, self.text(self.agent_log)[agent_mark:], "the line the script found is in agent.log, written by the second gateway")
        self.assertNotIn(self.needle, self.text(self.gateway_log), "and, as measured, a real gateway never writes it to gateway.log")

    def test_the_refresh_fails_for_a_real_gateway_without_the_guard(self) -> None:
        result, second, agent_mark, gateway_mark = self.refresh_scenario(guard_at_restart=False, registration_wait="15")
        self.wait_until_up(second, gateway_mark)    # the gateway DID come up: the failure below is about the guard, not about a dead gateway
        self.assertEqual(result.returncode, 7, result.stdout + result.stderr)
        self.assertIn(f"PRIVATE_GUARD_INACTIVE {self.profile} not_armed", result.stderr)
        self.assertNotIn("REFRESHED", result.stdout)
        self.assertIn(self.needle, self.text(self.agent_log)[:agent_mark], "the first gateway's line is there, before the restart mark")
        self.assertNotIn(self.needle, self.text(self.agent_log)[agent_mark:], "and the second gateway wrote none: an older line is not evidence")

    # -- the installer's check, its own functions

    def installer_harness(self) -> str:
        script = (REPO / "scripts" / "companion-install-host.sh").read_text()
        parts = [re.search(r"(?m)^GATEWAY_LOG_FILES=.*$", script).group(0)]
        for name in ("install_warn", "private_guard_armed_pattern", "snapshot_gateway_logs", "new_gateway_log_text", "check_plugin_armed"):
            found = re.search(rf"(?ms)^{name}\(\) \{{.*?^\}}", script)
            self.assertIsNotNone(found, f"companion-install-host.sh has no {name}()")
            parts.append(found.group(0))
        return "\n".join(["set -u", "INSTALL_WARNINGS=()", "ARMED_PLUGIN=''; ARMED_LINE_RE=''", *parts])

    def installer_scenario(self, guard: bool, wait: str) -> subprocess.CompletedProcess:
        harness = self.installer_harness()
        work = self.root / "work"
        work.mkdir()
        env = {"PATH": "/usr/bin:/bin", "HOME": str(self.home), "WORK": str(work), "KINERARY_GATEWAY_LOG_WAIT": wait,
               "PLUGIN": PLUGIN_NAME, "VERSION": self.version, "PROFILE": self.profile}
        subprocess.run(["bash", "-c", harness + '\nsnapshot_gateway_logs "$PROFILE"'], env=env, check=True, capture_output=True, text=True)
        if not guard:
            self.write_config(guard=False)
        pid = self.spawn_gateway()                  # the install's `hermes gateway start`
        self.pidfile.write_text(str(pid))
        check = harness + ('\nARMED_PLUGIN="$PLUGIN"; ARMED_LINE_RE="$(private_guard_armed_pattern "$VERSION")"; '
                           'GATEWAY_STARTED=1; STARTUP_LOG_SEEN=1\ncheck_plugin_armed "$PROFILE"\n'
                           'for w in ${INSTALL_WARNINGS[@]+"${INSTALL_WARNINGS[@]}"}; do echo "$w"; done')
        done = subprocess.run(["bash", "-c", check], env=env, capture_output=True, text=True, timeout=120)
        self.wait_until_up(pid)
        return done

    def test_the_installers_check_confirms_a_real_gateway_that_loaded_the_guard(self) -> None:
        done = self.installer_scenario(guard=True, wait="40")
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertIn(f"plugin {PLUGIN_NAME} armed for {self.profile}", done.stderr)
        self.assertNotIn("WARN", done.stdout + done.stderr)
        self.assertNotIn(self.needle, self.text(self.gateway_log), "it was agent.log that said so")

    def test_the_installers_check_warns_for_a_real_gateway_without_the_guard(self) -> None:
        done = self.installer_scenario(guard=False, wait="12")
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(done.stdout.strip().splitlines(), [f"WARN PRIVATE_GUARD_INACTIVE {self.profile} not_armed"], done.stdout + done.stderr)
        self.assertNotIn(self.needle, self.text(self.agent_log), "the premise: nothing loaded the guard")
        self.assertIn("Starting Hermes Gateway", self.text(self.gateway_log), "the gateway did come up")


if __name__ == "__main__":
    unittest.main()
