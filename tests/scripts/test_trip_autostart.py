"""scripts/trip-autostart.py — which container it changes, and to what.

No Proxmox: the ssh call is replaced. What is tested is what a mistake would
hide — reading the wrong container out of a topology, or changing a VMID that
now belongs to some other container.

    python3 -m unittest discover -s tests/scripts
"""
from __future__ import annotations

import importlib.util
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import trip_container_fixtures as fx  # noqa: E402

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "trip-autostart.py"
spec = importlib.util.spec_from_file_location("trip_autostart", SCRIPT)
autostart = importlib.util.module_from_spec(spec)
spec.loader.exec_module(autostart)

# The shape compute.py's _write_topology writes, trimmed.
TOPOLOGY = """version: 1
name: japan-2026
proxmox:
  node: proxmox
  vmid: '101'
  lxc:
    name: trip-japan-2026
    template: local:vztmpl/debian-12.tar.zst
    ipv4: 192.168.0.95/24
npm:
  hostname: japan-2026.example.store
  forward_host: 192.168.0.95
"""

PCT_CONFIG = """arch: amd64
hostname: trip-japan-2026
onboot: 1
startup: order=3
mp0: /mnt/pve/truenas-nfs/japan-2026,mp=/nfs/japan-2026
"""


class Parsing(unittest.TestCase):
    def test_the_container_is_the_topologys_vmid_and_lxc_name(self):
        self.assertEqual(autostart.parse_topology(TOPOLOGY), ("101", "trip-japan-2026"))

    def test_the_trip_name_is_never_mistaken_for_the_container_name(self):
        # `name: japan-2026` sits above `lxc:`; only the name inside lxc counts.
        vmid, name = autostart.parse_topology(TOPOLOGY)
        self.assertNotEqual(name, "japan-2026")

    def test_a_topology_without_a_vmid_is_an_error_not_a_guess(self):
        with self.assertRaises(ValueError):
            autostart.parse_topology(TOPOLOGY.replace("  vmid: '101'\n", ""))

    def test_pct_config_reads_onboot_and_startup(self):
        config = autostart.parse_pct_config(PCT_CONFIG)
        self.assertEqual((config["onboot"], config["startup"]), ("1", "order=3"))

    def test_on_sets_the_boot_order_off_clears_onboot(self):
        self.assertEqual(autostart.set_command("101", on=True), "pct set 101 --onboot 1 --startup order=3")
        self.assertEqual(autostart.set_command("101", on=False), "pct set 101 --onboot 0")


class Main(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        root = Path(self.dir.name)
        (root / "trips" / "japan-2026").mkdir(parents=True)
        (root / "trips" / "japan-2026" / "topology.yaml").write_text(TOPOLOGY)
        for patcher in (mock.patch.object(autostart, "DEPLOY_ROOT", root),
                        mock.patch.object(autostart, "load_provisioning_env", lambda: None),
                        mock.patch.object(autostart, "marked_for_deletion", lambda slug: False)):
            patcher.start()
            self.addCleanup(patcher.stop)

    def tearDown(self):
        self.dir.cleanup()

    def test_a_vmid_now_holding_another_container_is_refused_and_left_alone(self):
        calls = []
        def proxmox(command):
            calls.append(command)
            return PCT_CONFIG.replace("hostname: trip-japan-2026", "hostname: trip-someone-else")
        with mock.patch.object(autostart, "proxmox", proxmox):
            self.assertEqual(autostart.main(["--trip", "japan-2026", "--off"]), 2)
        self.assertEqual(calls, ["pct config 101"], "nothing but the read ran")

    def test_off_changes_this_trips_container_and_checks_it_took(self):
        state = {"config": PCT_CONFIG}
        calls = []
        def proxmox(command):
            calls.append(command)
            if command.startswith("pct set"):
                state["config"] = PCT_CONFIG.replace("onboot: 1", "onboot: 0")
                return ""
            return state["config"]
        with mock.patch.object(autostart, "proxmox", proxmox):
            self.assertEqual(autostart.main(["--trip", "japan-2026", "--off"]), 0)
        self.assertIn("pct set 101 --onboot 0", calls)

    def test_input_that_is_not_a_slug_is_refused_before_any_call(self):
        with mock.patch.object(autostart, "proxmox", side_effect=AssertionError("called")):
            self.assertEqual(autostart.main(["--trip", "../etc"]), 2)


class VmContainer(unittest.TestCase):
    """`placement: vm-container`: the restart policy is `unless-stopped`, so `--off` is a `stop` (it stays down through a
    reboot) and `--on` a `start`. No `pct`, no Proxmox."""

    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        root = Path(self.dir.name)
        (root / "trips" / "japan-2026").mkdir(parents=True)
        (root / "trips" / "japan-2026" / "topology.yaml").write_text(fx.container_topology_text())
        self.store = root / "nfs"
        self.store.mkdir()
        self.host, self.adapter = fx.host_with_trip(self.store, "japan-2026")
        for patcher in (mock.patch.object(autostart, "DEPLOY_ROOT", root),
                        mock.patch.object(autostart, "load_provisioning_env", lambda: None),
                        mock.patch.object(autostart, "marked_for_deletion", lambda slug: False),
                        mock.patch.object(autostart, "container_adapter", lambda: self.adapter),
                        mock.patch.object(autostart, "proxmox", side_effect=AssertionError("a container trip never reaches Proxmox"))):
            patcher.start()
            self.addCleanup(patcher.stop)

    def run_main(self, *args):
        import contextlib
        import io
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            code = autostart.main(["--trip", "japan-2026", *args])
        return code, out.getvalue()

    def verbs(self):
        return [r["verb"] for r in self.host.requests]

    def test_show_asks_the_host_and_changes_nothing(self):
        code, text = self.run_main()
        self.assertEqual(0, code, text)
        self.assertEqual(["check"], self.verbs())
        self.assertIn("trip-japan-2026", text)
        self.assertIn("running: yes", text)
        self.assertTrue(self.host.containers["japan-2026"]["running"])

    def test_off_stops_the_container_and_says_it_is_stopped_now_and_stays_down_after_a_reboot(self):
        code, text = self.run_main("--off")
        self.assertEqual(0, code, text)
        self.assertEqual(["check", "stop", "check"], self.verbs())
        self.assertFalse(self.host.containers["japan-2026"]["running"])
        self.assertIn("stopped now", text)
        self.assertIn("reboot", text)

    def test_on_starts_it_again(self):
        self.host.containers["japan-2026"]["running"] = False
        code, text = self.run_main("--on")
        self.assertEqual(0, code, text)
        self.assertEqual("start", self.verbs()[1])
        self.assertTrue(self.host.containers["japan-2026"]["running"])

    def test_off_on_a_container_already_stopped_is_a_success(self):
        self.host.containers["japan-2026"]["running"] = False
        code, text = self.run_main("--off")
        self.assertEqual(0, code, text)

    def test_a_container_the_host_does_not_have_is_a_failure_that_says_so(self):
        self.host.containers.clear()
        code, text = self.run_main("--off")
        self.assertEqual(1, code, text)
        self.assertIn("no container", text)
        self.assertNotIn("stop", self.verbs())

    def test_a_host_that_refuses_the_change_is_a_failure(self):
        self.host.refuse_with["stop"] = "the container labels are not this trips"
        code, text = self.run_main("--off")
        self.assertEqual(1, code, text)
        self.assertTrue(self.host.containers["japan-2026"]["running"])

    def test_a_topology_that_does_not_describe_this_trip_is_refused_before_any_request(self):
        path = Path(self.dir.name) / "trips" / "japan-2026" / "topology.yaml"
        path.write_text(path.read_text().replace("name: trip-japan-2026", "name: trip-someone-else"))
        code, text = self.run_main("--off")
        self.assertEqual(2, code, text)
        self.assertEqual([], self.host.requests)

    def test_a_host_not_set_up_for_the_client_is_refused_by_name(self):
        with mock.patch.object(autostart, "container_adapter", side_effect=autostart.Refused("unset: TRIP_CONTAINER_SSH_USER")):
            code, text = self.run_main("--off")
        self.assertEqual(2, code, text)
        self.assertIn("TRIP_CONTAINER_SSH_USER", text)

    # a trip its owner asked to delete

    def test_on_is_refused_for_a_trip_marked_for_deletion_and_nothing_is_asked_of_the_host(self):
        self.host.containers["japan-2026"]["running"] = False
        with mock.patch.object(autostart, "marked_for_deletion", lambda slug: slug == "japan-2026"):
            code, text = self.run_main("--on")
        self.assertEqual(2, code, text)
        self.assertIn("marked for deletion", text)
        self.assertEqual([], self.host.requests)
        self.assertFalse(self.host.containers["japan-2026"]["running"])

    def test_on_is_refused_when_the_mark_cannot_be_read(self):
        def unreadable(slug):
            raise autostart.Refused("the control-plane database could not be read")
        with mock.patch.object(autostart, "marked_for_deletion", unreadable):
            code, text = self.run_main("--on")
        self.assertEqual(2, code, text)
        self.assertEqual([], self.host.requests)

    def test_off_and_show_do_not_ask_about_the_mark(self):
        with mock.patch.object(autostart, "marked_for_deletion", side_effect=AssertionError("asked")):
            self.assertEqual(0, self.run_main()[0])
            self.assertEqual(0, self.run_main("--off")[0])


class TheMark(unittest.TestCase):
    """How the mark is read: the control-plane database, as the teardown reads it."""

    def read(self, *, returncode=0, stdout="0\n", raises=None):
        calls = []

        def run(args, **kwargs):
            calls.append((args, kwargs))
            if raises:
                raise raises
            return subprocess.CompletedProcess(args, returncode, stdout, "boom")

        with mock.patch.object(autostart, "load_provisioning_env", lambda: None), \
                mock.patch.object(autostart.subprocess, "run", run), \
                mock.patch.dict(os.environ, {"KINERARY_COMPOSE_PROJECT": "someproject"}):
            return autostart.marked_for_deletion("japan-2026"), calls

    def test_a_count_is_the_answer_and_the_slug_is_in_the_query_only(self):
        marked, calls = self.read(stdout="1\n")
        self.assertTrue(marked)
        (args, kwargs), = calls
        self.assertIn("someproject-postgres-1", args)
        self.assertIn("'japan-2026'", kwargs["input"])
        # a database from before the column reads as "not marked" instead of failing
        self.assertIn("to_jsonb(t)->>'deletion_requested_at'", kwargs["input"])
        self.assertFalse(self.read(stdout="0\n")[0])

    def test_a_database_that_does_not_answer_is_a_refusal_and_never_not_marked(self):
        for kwargs in ({"returncode": 1, "stdout": ""}, {"stdout": ""}, {"raises": FileNotFoundError("docker")},
                       {"raises": subprocess.TimeoutExpired("docker", 1)}):
            with self.subTest(**{k: str(v) for k, v in kwargs.items()}), self.assertRaises(autostart.Refused):
                self.read(**kwargs)
