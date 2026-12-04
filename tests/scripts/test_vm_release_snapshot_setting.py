"""kinerary-cp-release: the deployment's switch for the pre-upgrade VM snapshot.

KINERARY_RELEASE_SNAPSHOT in vm.env (owner decision, 2026-12-04):

- unset / empty / `on`: today's behaviour - the host's preflight (with its disk worst-case check), the
  pruning of older release snapshots, the snapshot itself;
- `off`: none of that, said plainly in the output as "snapshot: off (KINERARY_RELEASE_SNAPSHOT)", with the
  pg_dump still taken and recorded;
- anything else: REFUSED before anything is fetched or changed. It fails closed to "keep the snapshot",
  never silently to off.

cmd_upgrade is driven through a ControlPlane whose every outside call (git, docker, psql, ssh to Proxmox) is
a stub; what these tests look at is which Proxmox modes it asks for, and what it says.
"""
from __future__ import annotations

import importlib.util
import io
import os
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
TOOL = ROOT / "control-plane" / "deployment" / "vm-release.py"
RUNNER = ROOT / "control-plane" / "deployment" / "proxmox-snapshot-runner.sh"

_tmp = Path(tempfile.mkdtemp(prefix="vm-release-snapshot-test-"))
for key, sub in (("KINERARY_CP_STATE_DIR", "state"), ("KINERARY_CP_BACKUP_DIR", "backups"), ("KINERARY_CP_LOG_DIR", "log")):
    os.environ[key] = str(_tmp / sub)
_spec = importlib.util.spec_from_file_location("vm_release_snapshot_setting", TOOL)
vr = importlib.util.module_from_spec(_spec)
sys.modules["vm_release_snapshot_setting"] = vr
_spec.loader.exec_module(vr)

FULL, SHORT = "b" * 40, "bbbbbbb"


class StubCP(vr.ControlPlane):
    """Everything outside the process is a stub; the proxmox() calls are recorded."""

    def __init__(self, env, *, dry_run):
        self.out = io.StringIO()
        super().__init__(vr.Report(self.out, color=False), dry_run=dry_run)
        self.env = env
        self.modes = []          # the Proxmox runner modes asked for, in order
        self.calls = []
        self._site = {"CP_VMID": "999"}

    # --- the one thing under test: what is asked of the Proxmox host
    def proxmox(self, mode, *args, timeout=90, ignore_snapshots=()):
        self.modes.append(mode)
        return 0, "result=ok"

    def snapshot_list(self):
        self.modes.append("list")
        return [("pre-old1-202611010000", 1, ""), ("pre-old2-202611020000", 2, "")]

    def delete_snapshot(self, name):
        self.modes.append("delete")

    def vm_env(self):
        return {"KINERARY_REV": "aaaaaaa", "HERMES_REV": "h1", **self.env}

    # --- inert
    def fetch(self): pass
    def resolve(self, rev): return FULL, SHORT
    def subject(self, rev): return "a release"
    def git(self, *args, check=True): return "a" * 40
    def guard_checkout_clean(self): pass
    def applied_migrations(self): return []
    def migration_files(self, rev): return []
    def declaration_from(self, revs): return {}
    def image_exists(self, tag): return True
    def validate_compose(self, full): pass
    def guard_web(self, full): pass
    def guard_whatsapp(self, full, rollback=False): pass
    def guard_storage(self, extra_bytes=0): pass
    def db_size_bytes(self): return 0
    def build_images(self, full, short, only=None): pass
    def guard_jobs(self): pass
    def guard_interview(self, force): pass
    def take_baseline(self, label): return None
    def web_enabled(self): return False
    def whatsapp_enabled(self): return False
    def notify(self, *args, **kwargs): return True

    def take_backup(self, label, include_hermes):
        self.calls.append("backup")
        return Path("/backups/x")

    def switch_to(self, *args, **kwargs):
        self.calls.append("switch")

    def verify(self, baseline):
        return SimpleNamespace(ok=True, caused=[], unknown=[])

    def said(self):
        return self.out.getvalue()


def upgrade(env, *, dry_run=True):
    cp = StubCP(env, dry_run=dry_run)
    # __wrapped__: the gateway lock needs a database; the command does not.
    with mock.patch.object(vr, "install_tool_files"), mock.patch.object(vr, "prune_after_upgrade"), \
            mock.patch.object(vr, "append_history") as history, \
            mock.patch.object(vr, "preexisting_summary", return_value=""):
        code = vr.cmd_upgrade.__wrapped__(cp, "main", None, False)
    return cp, code, history


class SnapshotSettingParsing(unittest.TestCase):
    def test_unset_and_empty_and_on_keep_the_snapshot(self):
        for value in (None, "", "   ", "on", "ON", "On", '"on"', "'on'", "on   # the default"):
            self.assertTrue(vr.release_snapshot_enabled(value), repr(value))

    def test_off_turns_it_off_however_it_is_written(self):
        for value in ("off", "OFF", " Off ", '"off"', "'off'", "off  # no pool room"):
            self.assertFalse(vr.release_snapshot_enabled(value), repr(value))

    def test_anything_else_is_refused_never_read_as_off(self):
        for value in ("of", "0", "false", "no", "disabled", "skip", "off off", "1", "true", "yes", "offf"):
            with self.assertRaises(vr.Refused, msg=repr(value)) as refused:
                vr.release_snapshot_enabled(value)
            message = str(refused.exception)
            self.assertIn("KINERARY_RELEASE_SNAPSHOT", message)
            self.assertIn("'on' or 'off'", message)
            self.assertIn("never read as off", message)

    def test_it_is_read_from_vm_env(self):
        cp = StubCP({"KINERARY_RELEASE_SNAPSHOT": "off"}, dry_run=True)
        self.assertFalse(cp.release_snapshot_enabled())
        self.assertTrue(StubCP({}, dry_run=True).release_snapshot_enabled())


class SnapshotOn(unittest.TestCase):
    def test_default_asks_the_host_for_its_preflight_prunes_and_snapshots(self):
        for env in ({}, {"KINERARY_RELEASE_SNAPSHOT": "on"}):
            cp, code, _ = upgrade(env, dry_run=False)
            self.assertEqual(code, 0, cp.said())
            # list (what to prune), the host preflight (carries the worst-case check), the prune of the one older snapshot, the snapshot.
            self.assertEqual(cp.modes, ["list", "preflight", "delete", "create"], env)
            self.assertNotIn("snapshot: off", cp.said())
            self.assertIn("snapshot pre-bbbbbbb-", cp.said())

    def test_dry_run_still_runs_the_host_preflight_and_describes_the_snapshot(self):
        cp, code, _ = upgrade({})
        self.assertEqual(code, 0, cp.said())
        self.assertIn("preflight", cp.modes)
        self.assertNotIn("create", cp.modes)
        self.assertIn("would snapshot VM 999 as pre-bbbbbbb-", cp.said())
        self.assertNotIn("snapshot: off", cp.said())

    def test_the_history_row_names_the_snapshot(self):
        _, _, history = upgrade({}, dry_run=False)
        rows = [call.args[0] for call in history.call_args_list]
        self.assertTrue(rows)
        self.assertTrue(all(row["snapshot"].startswith("pre-bbbbbbb-") for row in rows if "snapshot" in row))


class SnapshotOff(unittest.TestCase):
    ENV = {"KINERARY_RELEASE_SNAPSHOT": "off"}

    def test_the_host_is_never_asked_anything(self):
        # No preflight (so no worst-case check), no list, no prune, no create: not one call to the host.
        cp, code, _ = upgrade(self.ENV, dry_run=False)
        self.assertEqual(code, 0, cp.said())
        self.assertEqual(cp.modes, [])
        self.assertIn("backup", cp.calls, "the pg_dump is still taken")
        self.assertIn("switch", cp.calls)

    def test_the_dry_run_says_so_plainly_and_asks_the_host_nothing(self):
        cp, code, _ = upgrade(self.ENV)
        said = cp.said()
        self.assertEqual(code, 0, said)
        self.assertEqual(cp.modes, [])
        self.assertIn("snapshot: off (KINERARY_RELEASE_SNAPSHOT)", said)
        self.assertIn("worst-case check", said)
        self.assertIn("skipped", said)
        self.assertNotIn("would snapshot VM", said)
        self.assertIn("1/5 Prepare", said)

    def test_the_real_run_says_so_in_the_prepare_and_safety_sections(self):
        cp, _, _ = upgrade(self.ENV, dry_run=False)
        said = cp.said()
        self.assertGreaterEqual(said.count("snapshot: off (KINERARY_RELEASE_SNAPSHOT)"), 2, said)
        self.assertIn("no snapshot taken", said)
        self.assertNotIn("snapshot pre-", said)

    def test_the_history_records_off_not_a_snapshot_name(self):
        _, _, history = upgrade(self.ENV, dry_run=False)
        rows = [call.args[0] for call in history.call_args_list]
        self.assertTrue(rows)
        self.assertTrue(all(row["snapshot"] == "off" for row in rows if "snapshot" in row), rows)

    def test_the_approval_summary_carries_it(self):
        # `request` shows the dry run's facts to the person approving; off must be visible there.
        cp, _, _ = upgrade(self.ENV)
        self.assertEqual(cp.r.facts["snapshot"], "off (KINERARY_RELEASE_SNAPSHOT)")
        self.assertEqual(upgrade({})[0].r.facts["snapshot"], "on")


class UnknownValueRefuses(unittest.TestCase):
    def test_an_unrecognised_value_stops_the_upgrade_before_anything_happens(self):
        for value in ("false", "0", "of", "disabled"):
            for dry_run in (True, False):
                cp = StubCP({"KINERARY_RELEASE_SNAPSHOT": value}, dry_run=dry_run)
                fetched = mock.Mock()
                cp.fetch = fetched
                with mock.patch.object(vr, "append_history") as history, self.assertRaises(vr.Refused) as refused:
                    vr.cmd_upgrade.__wrapped__(cp, "main", None, False)
                self.assertIn("KINERARY_RELEASE_SNAPSHOT", str(refused.exception))
                self.assertEqual(cp.modes, [], "refused with the host untouched, not 'off'")
                self.assertEqual(cp.calls, [], "no dump, no switch")
                fetched.assert_not_called()
                history.assert_not_called()


class RollbackStillWorks(unittest.TestCase):
    """A rollback never took a snapshot; what changes is what it tells the person about the upgrade it undoes."""

    def rollback(self, snapshot_value, *, keep_db=True):
        cp = StubCP({}, dry_run=True)
        cp.rollback_image_plan = lambda short, full: ([], [])
        cp.psql = lambda *a, **k: "0"
        row = {"utc": "2026-12-04T00:00:00Z", "action": "upgrade", "from_rev": "aaaaaaa", "to_rev": "bbbbbbb",
               "hermes_from": "h1", "hermes_to": "h1", "snapshot": snapshot_value, "backup_dir": "/backups/x",
               "verdict": "compatible", "result": "ok", "actor": "human", "baseline": ""}
        cp.vm_env = lambda: {"KINERARY_REV": "bbbbbbb", "HERMES_REV": "h1"}
        with mock.patch.object(vr, "read_history", return_value=[row]), \
                mock.patch.object(vr, "prepare_rollback", return_value=[]), \
                mock.patch.object(vr, "switch_with_undo"), mock.patch.object(vr, "append_history"):
            code = vr.cmd_rollback.__wrapped__(cp, None, False, keep_db, False, False)
        return cp, code

    def test_after_an_upgrade_made_with_the_snapshot_off_it_says_what_is_and_is_not_there(self):
        cp, code = self.rollback("off")
        said = cp.said()
        self.assertEqual(code, 0, said)
        self.assertIn("snapshot: off (KINERARY_RELEASE_SNAPSHOT)", said)
        self.assertIn("--restore-db uses the pre-upgrade dump, not a snapshot", said)
        self.assertIn("--keep-db keeps the database as it is", said)
        self.assertEqual(cp.modes, [], "a rollback never touches the Proxmox host")

    def test_after_an_ordinary_upgrade_it_says_nothing_about_it(self):
        cp, code = self.rollback("pre-bbbbbbb-202612040000")
        self.assertEqual(code, 0, cp.said())
        self.assertNotIn("snapshot: off", cp.said())


class RunnerScriptIsUntouched(unittest.TestCase):
    def test_the_host_runner_has_no_notion_of_the_setting(self):
        # The switch lives in vm-release.py: with it off the runner is never invoked, so the worst-case check
        # cannot run, and a runner invoked by hand (vm-restore-snapshot.sh) behaves as before.
        self.assertNotIn("KINERARY_RELEASE_SNAPSHOT", RUNNER.read_text())


class Documented(unittest.TestCase):
    def test_vm_env_example_and_runbook_name_the_setting(self):
        example = (ROOT / "control-plane" / "deployment" / "vm.env.example").read_text()
        self.assertRegex(example, r"(?m)^#?\s*KINERARY_RELEASE_SNAPSHOT=")
        runbook = (ROOT / "docs" / "control-plane-vm-deployment.md").read_text()
        self.assertIn("KINERARY_RELEASE_SNAPSHOT", runbook)


if __name__ == "__main__":
    unittest.main()
