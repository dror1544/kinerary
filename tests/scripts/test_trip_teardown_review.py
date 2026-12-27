"""The boundary review of the owner-request host command (trip delete S2, 2026-12-27): one class per finding, each test the
reproduction the reviewer made, turned into an assertion. Every test here FAILS on the commit the review was made against
(07aabbe7) and passes now; the handover says how that was shown.

  H1  a re-run of an old request after its slug was freed must not tear down the NEW trip that took the slug (LXC)
  H2  the request is asked about again before EVERY step; one run per trip at a time; the container's identity, the deploy
      directory's and the profile's owner are checked at the moment each is removed
  H3  the Telegram link revoke is a step of its own (the real-database races are in test_trip_teardown_host.AgainstPostgres)
  H4  a profile another live trip's own row names is not this trip's to delete
  H5  "nothing to do" is true: the trip's own profile name first, a built trip with no topology fails, a failed docker exec
      is a failed step
  H6  a group notice an earlier run sent is not sent again
  and the low findings: a symlinked document directory, leftovers the originals count does not see, a draft with an upload,
  an interviewer restart that fails, the Telegram API root, fullmatch and `..`, the install note, no person's name.

No test here touches Docker, Proxmox, Hermes, Telegram, launchd or the network (the harness of test_trip_teardown_host.py
makes every host-facing primitive a tripwire).

    python3 -m unittest tests/scripts/test_trip_teardown_review.py        (needs PyYAML)
"""
from __future__ import annotations

import copy
import json
import os
import shutil
import sys
import threading
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_trip_teardown_host as th  # noqa: E402  (the forced command's harness; a module, so its tests are not collected twice)

tm, host, ROOT = th.tm, th.host, th.ROOT
TID, RID, ENV, REQUEST = th.TID, th.RID, th.ENV, th.REQUEST
FakeDb, built_primitives, fake_run, forbidden = th.FakeDb, th.built_primitives, th.fake_run, th.forbidden
REAL_GATEWAY_INSTALLED, REAL_GATEWAY_LOADED = tm.gateway_installed, tm.gateway_loaded
REAL_DOCUMENT_STORE = tm.document_store

RETIRED = "retired-japan-2026-20261201"


class LxcCase(th.HostCase):
    """An LXC trip on disk: a topology, a profile directory, a provisioner that is a recorder."""

    def topology(self, *, data_dir=None, vmid="205"):
        import yaml
        raw = copy.deepcopy(th.LXC_RAW)
        raw["proxmox"]["vmid"] = vmid
        raw["proxmox"]["lxc"]["nfs_host_dir"] = data_dir or f"/mnt/pve/nfs/{TID}"
        d = self.tmp / "trips" / "japan-2026"
        d.mkdir(parents=True, exist_ok=True)
        (d / "topology.yaml").write_text(yaml.safe_dump(raw, sort_keys=False))
        (self.tmp / "profiles" / "japan2026").mkdir(exist_ok=True)

    def prov(self, log):
        outer = self

        class Proxmox:
            alive = True
            ssh = mock.Mock()
            vmid = "205"

            def inspect(inner, spec):
                return {"vmid": inner.vmid, "name": spec.name} if inner.alive else None

            def delete(inner, spec):
                log.append("lxc.delete")
                inner.alive = False

        class Npm:
            def inspect(inner, spec):
                return None

            def delete(inner, spec):
                log.append("npm.delete")

        class Cloudflare:
            def _dns_records(inner, spec):
                return []

            def _ingress_rule_present(inner, spec):
                return False

            def delete(inner, spec):
                log.append("cloudflare.delete")
        import types
        return types.SimpleNamespace(proxmox=Proxmox(), npm=Npm(), cloudflare=Cloudflare())

    def primitives(self, events, log, *, prov=None, infra=None, extra=None):
        prov = prov or self.prov(log)
        state = infra or (lambda p, t: {"lxc": prov.proxmox.inspect(t.lxc), "npm": None, "dns": [], "ingress": False})
        return {**built_primitives(events), "build_provisioner": lambda topo=None: prov, "infra_state": state, **(extra or {})}

    def run_lxc(self, *, db=None, events=None, log=None, **kw):
        events = [] if events is None else events
        log = [] if log is None else log
        db = db or FakeDb(slug="japan-2026", bound="japan2026")
        primitives = kw.pop("primitives", None) or self.primitives(events, log)
        return self.invoke(db=db, env={**ENV, **th.LXC_ENV}, primitives=primitives, subprocess_run=fake_run, **kw), db, events, log


# ── H1 ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

class SlugIsNotAnothers(LxcCase):
    def test_a_rerun_after_the_slug_was_taken_by_a_new_trip_removes_nothing_of_it(self):
        self.topology()
        db = FakeDb(slug=RETIRED, bound="japan2026", slug_held=1)
        events, log = [], []
        result, _, _, _ = self.run_lxc(db=db, events=events, log=log)
        self.assertRefused(result, "slug_taken")
        self.assertEqual((events, log), ([], []), "no step ran, no container, name or gateway was touched")
        self.nothing_was_done(db)
        self.assertTrue((self.tmp / "trips" / "japan-2026" / "topology.yaml").exists())
        self.assertTrue((self.tmp / "profiles" / "japan2026").is_dir())

    def test_the_operators_command_is_refused_the_same_way(self):
        self.topology()
        db = FakeDb(slug=RETIRED, bound="japan2026", slug_held=1, lifecycle="ready_private")
        with mock.patch.object(tm, "psql", db), mock.patch.object(tm, "DEPLOY_ROOT", self.tmp), \
                mock.patch.object(tm, "PROFILES", self.tmp / "profiles"), self.assertRaises(tm.Refused) as ctx:
            tm.prepare(tm.resolve(TID))
        self.assertEqual(ctx.exception.code, "slug_taken")

    def test_a_rerun_where_nobody_took_the_slug_still_works(self):
        self.topology()
        result, _, _, log = self.run_lxc(db=FakeDb(slug=RETIRED, bound="japan2026", slug_held=0))
        self.assertEqual(result.code, 0, result.stdout + result.stderr)
        self.assertEqual(log, ["cloudflare.delete", "npm.delete", "lxc.delete"])

    def test_a_legacy_trip_whose_data_directory_is_named_by_its_slug_is_still_removable(self):
        for slug in ("japan-2026", RETIRED):
            with self.subTest(slug=slug):
                shutil.rmtree(self.tmp / "retired-trips", ignore_errors=True)
                self.topology(data_dir="/mnt/pve/nfs/japan-2026")
                result, _, _, log = self.run_lxc(db=FakeDb(slug=slug, bound="japan2026", slug_held=0))
                self.assertEqual(result.code, 0, result.stdout + result.stderr)
                self.assertIn("lxc.delete", log)
                self.assertTrue((self.tmp / "trips").is_dir())
                (self.tmp / "profiles" / "japan2026").mkdir(exist_ok=True)

    def test_a_topology_that_names_another_trips_data_directory_or_none_of_this_trips_is_refused_on_both_paths(self):
        for named in ("/mnt/pve/nfs/trip_otherother1", "/mnt/pve/nfs/somebody-elses-2027", "/mnt/pve/nfs/trip_abcdefgh123"):
            with self.subTest(named=named):
                self.topology(data_dir=named)
                db = FakeDb(slug="japan-2026", bound="japan2026")
                result, _, events, log = self.run_lxc(db=db)
                self.assertRefused(result, "topology_not_this_trip")
                self.assertEqual((events, log), ([], []))
                with mock.patch.object(tm, "psql", FakeDb(slug="japan-2026", bound="japan2026")), \
                        mock.patch.object(tm, "DEPLOY_ROOT", self.tmp), mock.patch.object(tm, "PROFILES", self.tmp / "profiles"), \
                        mock.patch.object(tm, "build_provisioner", lambda topo=None: None), self.assertRaises(tm.Refused) as ctx:
                    tm.prepare(tm.resolve(TID))
                self.assertEqual(ctx.exception.code, "topology_not_this_trip")

    def test_the_topology_is_asked_again_at_the_moment_the_container_is_deleted(self):
        self.topology()
        events, log = [], []
        prov = self.prov(log)
        calls = []

        def infra(p, t):
            calls.append(1)
            if len(calls) == 1:           # run_request's own check, at the start: now the new trip's topology lands
                self.topology(data_dir="/mnt/pve/nfs/trip_otherother1")
            return {"lxc": prov.proxmox.inspect(t.lxc), "npm": None, "dns": [], "ingress": False}
        result, _, _, _ = self.run_lxc(db=FakeDb(slug="japan-2026", bound="japan2026"), events=events, log=log,
                                       primitives=self.primitives(events, log, prov=prov, infra=infra))
        self.assertEqual(result.answer["failed_step"], "infra", result.stdout)
        self.assertEqual(result.steps["infra"]["code"], "topology_not_this_trip")
        self.assertEqual(log, [], "nothing was deleted")
        self.assertNotIn("database", result.steps)

    def test_the_slug_is_asked_again_at_the_moment_the_container_is_deleted(self):
        self.topology()
        events, log = [], []
        db = FakeDb(slug=RETIRED, bound="japan2026", slug_held=0)
        base = built_primitives(events)
        primitives = self.primitives(events, log, extra={"unload_bridge_agents": lambda d: setattr(db, "slug_held", 1) or []})
        self.assertIn("unload_bridge_agents", base)
        result, _, _, _ = self.run_lxc(db=db, events=events, log=log, primitives=primitives)
        self.assertEqual(result.answer["failed_step"], "infra", result.stdout)
        self.assertEqual(result.steps["infra"]["code"], "slug_taken")
        self.assertEqual(log, [])
        self.assertTrue((self.tmp / "trips" / "japan-2026").is_dir())

    def test_the_containers_identity_is_asked_again_at_the_moment_it_is_deleted(self):
        self.topology()
        events, log = [], []
        prov = self.prov(log)
        calls = []

        def infra(p, t):
            calls.append(1)
            if len(calls) >= 2:           # the name now answers to a different container
                prov.proxmox.vmid = "999"
            return {"lxc": prov.proxmox.inspect(t.lxc), "npm": None, "dns": [], "ingress": False}
        result, _, _, _ = self.run_lxc(events=events, log=log, primitives=self.primitives(events, log, prov=prov, infra=infra))
        self.assertEqual(result.steps["infra"]["code"], "vmid_mismatch", result.stdout)
        self.assertEqual(log, [])

    def test_the_deploy_directory_is_not_moved_once_it_is_another_trips(self):
        self.topology()
        events, log = [], []

        def new_trip_arrives(_trip):
            self.topology(data_dir="/mnt/pve/nfs/trip_otherother1")
            return []
        result, _, _, _ = self.run_lxc(events=events, log=log, extra_patches=[mock.patch.object(tm, "open_telegram_groups", new_trip_arrives)])
        self.assertEqual(result.answer["failed_step"], "deploy dir", result.stdout)
        self.assertEqual(result.steps["deploy dir"]["code"], "topology_not_this_trip")
        self.assertTrue((self.tmp / "trips" / "japan-2026").is_dir(), "the directory stayed where it was")
        self.assertFalse((self.tmp / "retired-trips").exists())

    def test_the_profile_is_not_deleted_once_another_live_trip_names_it(self):
        self.topology()
        events, log = [], []
        db = FakeDb(slug="japan-2026", bound="japan2026")
        deleted = []
        primitives = self.primitives(events, log, extra={"delete_profile_and_watch": lambda *a, **k: deleted.append(1) or (True, 0)})
        result, _, _, _ = self.run_lxc(db=db, events=events, log=log, primitives=primitives,
                                       extra_patches=[mock.patch.object(tm, "open_telegram_groups",
                                                                        lambda t: setattr(db, "profile_named", 1) or [])])
        self.assertEqual(result.answer["failed_step"], "profile", result.stdout)
        self.assertEqual(result.steps["profile"]["code"], "profile_shared")
        self.assertEqual(deleted, [])


# ── H2 ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

class FlippingDb(FakeDb):
    """The request row, changed under a running request: after `flip_at` reads of it, `change` is applied."""

    def __init__(self, flip_at, change, **kw):
        super().__init__(**kw)
        self.flip_at, self.change, self.reads = flip_at, change, 0

    def __call__(self, sql):
        if "FROM control_plane.trip_deletion_requests q" in sql:
            self.reads += 1
            if self.reads == self.flip_at:
                self.request.update(self.change)
        return super().__call__(sql)


class AskedBeforeEveryStep(th.HostCase):
    CHANGES = {
        "put on hold": {"state": "held"},
        "lease ran out": {"lease_live": False},
        "lease moved to another worker": {"lease_owner": "worker-2"},
        "owner no longer an owner": {"by_owner": False},
        "mark removed": {"trip_marked": False},
        "confirmation gone": {"confirmed": False},
        "a build started": {"build_active": True},
    }

    def test_each_way_the_request_can_stop_being_valid_stops_the_very_next_step(self):
        names = [s.name for s in tm.STEPS if "request" in s.modes]
        database_at = names.index("database")
        for label, change in self.CHANGES.items():
            for before in range(len(names)):
                with self.subTest(change=label, before_step=names[before]):
                    # read 1 is the host's own check; read n+2 is the one made before step n (0-based)
                    db = FlippingDb(before + 2, change, request={"choice": "delete_draft", "lease_owner": "worker-1"})
                    result = self.invoke(db=db)
                    self.assertEqual(result.code, 1, result.stdout)
                    self.assertEqual([s["name"] for s in result.answer["steps"]], names[:before + 1])
                    stopped = result.steps[names[before]]
                    self.assertEqual((stopped["result"], stopped.get("code")), ("failed", "request_not_valid"))
                    self.assertEqual(result.answer["failed_step"], names[before])
                    self.assertEqual("database" in db.events, before > database_at,
                                     "the step after the change did not run, and nothing later did either")

    def test_a_run_given_no_way_to_ask_again_does_not_start(self):
        with mock.patch.object(tm, "DEPLOY_ROOT", self.tmp), mock.patch.object(tm, "PROFILES", self.tmp / "profiles"), \
                mock.patch.object(tm, "psql", FakeDb()), mock.patch.object(tm, "table_exists", lambda t: False):
            done = tm.run_request(TID, "delete_draft")
        self.assertEqual((done.failed_step, done.steps[0]["code"]), ("backup", "request_not_valid"))

    def test_a_recheck_that_cannot_reach_the_database_is_not_a_yes(self):
        def broken():
            raise RuntimeError("psql failed")
        with mock.patch.object(tm, "DEPLOY_ROOT", self.tmp), mock.patch.object(tm, "PROFILES", self.tmp / "profiles"), \
                mock.patch.object(tm, "psql", FakeDb()), mock.patch.object(tm, "table_exists", lambda t: False):
            done = tm.run_request(TID, "delete_draft", recheck=broken)
        self.assertEqual(done.steps[0]["code"], "request_not_valid")


class OneRunPerTrip(th.HostCase):
    def test_a_second_run_of_the_same_trip_while_the_first_is_going_is_refused_already_running(self):
        events: list[str] = []
        inner = {}
        primitives = built_primitives(events)
        recorder = primitives["backup"]

        def backup(*a, **k):
            recorder()
            inner["result"] = self.invoke(db=FakeDb(slug="sentinel-slug-zq9", bound="sentinelprofilezq9"),
                                          primitives={**built_primitives([]), "backup": lambda *a, **k: None},
                                          subprocess_run=fake_run)
        primitives["backup"] = backup
        (self.tmp / "profiles" / "sentinelprofilezq9").mkdir()
        outer = self.invoke(db=FakeDb(slug="sentinel-slug-zq9", bound="sentinelprofilezq9"), primitives=primitives,
                            subprocess_run=fake_run)
        self.assertEqual(outer.code, 0, outer.stdout + outer.stderr)
        self.assertRefused(inner["result"], "already_running")

    def setUp(self):
        super().setUp()
        patch = mock.patch.object(tm, "DEPLOY_ROOT", self.tmp)
        patch.start()
        self.addCleanup(patch.stop)

    def test_the_lock_is_released_when_the_run_ends_however_it_ends(self):
        for label, db in (("done", FakeDb()), ("refused", FakeDb(shared=1)),
                          ("failed", FlippingDb(3, {"state": "held"}, request={"choice": "delete_draft"}))):
            with self.subTest(label):
                self.invoke(db=db)
                with tm.request_lock(TID):
                    pass

    def test_the_lock_file_is_per_trip_private_and_under_the_deploy_root_or_the_directory_the_host_names(self):
        with tm.request_lock(TID):
            lock = self.tmp / ".teardown-locks" / f"{TID}.lock"
            self.assertTrue(lock.exists())
            self.assertEqual(oct(lock.stat().st_mode & 0o777), "0o600")
            self.assertEqual(oct(lock.parent.stat().st_mode & 0o777), "0o700")
            with self.assertRaises(tm.Refused) as ctx, tm.request_lock(TID):
                pass
            self.assertEqual(ctx.exception.code, "already_running")
            with tm.request_lock("trip_otherother1"):    # another trip is not held up
                pass

    def test_the_lock_directory_may_come_from_the_environment_and_is_held_to_the_path_rule(self):
        elsewhere = self.tmp / "locks"
        with mock.patch.dict(os.environ, {"KINERARY_TEARDOWN_LOCK_DIR": str(elsewhere)}):
            with tm.request_lock(TID):
                self.assertTrue((elsewhere / f"{TID}.lock").exists())
        for bad in (str(self.tmp) + "/../x", "relative/dir", "/srv/\nx"):
            with self.subTest(bad=bad):
                self.assertRefused(self.invoke(env={**ENV, "KINERARY_TEARDOWN_LOCK_DIR": bad}), "env_malformed")


# ── H4, H5 ────────────────────────────────────────────────────────────────────────────────────────────────────────────────

class ProfileIsOnlyThisTrips(th.HostCase):
    def test_another_live_trips_own_row_naming_the_profile_is_refused_on_both_paths(self):
        db = FakeDb(profile_named=1, lifecycle="ready_private")
        self.assertRefused(self.invoke(db=db), "profile_shared")
        self.nothing_was_done(db)
        with mock.patch.object(tm, "psql", FakeDb(profile_named=1)), self.assertRaises(tm.Refused) as ctx:
            tm.resolve(TID)
        self.assertEqual(ctx.exception.code, "profile_shared")

    def test_the_query_leaves_out_retired_trips_and_this_one(self):
        seen = []
        with mock.patch.object(tm, "psql", lambda sql: seen.append(sql) or "0"):
            tm.check_profile_not_shared({"id": TID, "profile": "japan2026"})
        named = [s for s in seen if "FROM control_plane.trips WHERE hermes_profile" in s][0]
        self.assertIn(f"id <> '{TID}'", named)
        self.assertIn("slug NOT LIKE 'retired-%'", named)


class NothingToDoIsTrue(th.HostCase):
    def test_the_trips_own_profile_name_is_used_before_a_guess_from_the_slug(self):
        db = FakeDb(slug="australia-new-zealand-fiji-tonga-2027", hermes_profile="the-real-profile", bound="")
        with mock.patch.object(tm, "psql", db):
            self.assertEqual(tm.resolve(TID, request_driven=True)["profile"], "the-real-profile")
            self.assertEqual(tm.resolve(TID)["profile"], "australianewzealandfijitonga2027",
                             "the operator's command guesses as it always did")

    def test_a_row_that_names_an_unsafe_profile_is_refused(self):
        with mock.patch.object(tm, "psql", FakeDb(hermes_profile="../x")), self.assertRaises(tm.Refused) as ctx:
            tm.resolve(TID, request_driven=True)
        self.assertEqual(ctx.exception.code, "unsafe_profile")

    def test_the_forced_command_acts_on_the_profile_the_row_names(self):
        events, asked = [], []
        primitives = {**built_primitives(events), "gateway_installed": lambda p: asked.append(p) or False}
        (self.tmp / "profiles" / "the-real-profile").mkdir()
        db = FakeDb(slug="australia-new-zealand-fiji-tonga-2027", hermes_profile="the-real-profile", bound="")
        result = self.invoke(db=db, primitives=primitives, subprocess_run=fake_run)
        self.assertEqual(result.code, 0, result.stdout)
        self.assertEqual(asked, ["the-real-profile"])

    def test_a_built_trip_with_no_topology_fails_instead_of_saying_nothing_to_do(self):
        db = FakeDb(slug="japan-2026", bound="japan2026", job_succeeded=1)
        result = self.invoke(db=db)
        self.assertRefused(result, "topology_missing")

    def test_a_live_trip_with_no_job_and_no_topology_fails_too(self):
        for state in ("ready_private", "active", "completed"):
            with self.subTest(state=state):
                db = FakeDb(slug="japan-2026", bound="japan2026", job_succeeded=0, lifecycle=state)
                self.assertRefused(self.invoke(db=db), "topology_missing")
        self.nothing_was_done(db)

    def test_but_not_when_an_earlier_run_of_this_request_already_took_the_infrastructure_down(self):
        for earlier in ({"name": "infra", "result": "done"}, {"name": "deploy dir", "result": "done"}):
            with self.subTest(earlier=earlier["name"]):
                events: list[str] = []
                (self.tmp / "profiles" / "japan2026").mkdir(exist_ok=True)
                db = FakeDb(slug=RETIRED, bound="japan2026", job_succeeded=1, request={"steps": [earlier]})
                result = self.invoke(db=db, primitives=built_primitives(events), subprocess_run=fake_run)
                self.assertEqual(result.code, 0, result.stdout + result.stderr)

    def test_a_trip_that_never_built_anything_is_still_a_nothing_to_do(self):
        for choice in ("remove_all", "delete_draft"):
            with self.subTest(choice=choice):
                events: list[str] = []
                (self.tmp / "profiles" / "sentinelprofilezq9").mkdir(exist_ok=True)
                result = self.invoke(db=FakeDb(job_succeeded=0, bound="sentinelprofilezq9", request={"choice": choice}),
                                     primitives=built_primitives(events), subprocess_run=fake_run)
                self.assertEqual(result.code, 0, result.stdout + result.stderr)

    def test_a_docker_exec_that_fails_is_a_failed_step_not_not_running(self):
        events: list[str] = []
        primitives = {**built_primitives(events), "gateway_installed": REAL_GATEWAY_INSTALLED, "gateway_loaded": REAL_GATEWAY_LOADED}
        (self.tmp / "profiles" / "sentinelprofilezq9").mkdir()
        calls = []

        def broken_docker(argv, *a, **k):
            calls.append(list(argv))
            return mock.Mock(returncode=1, stdout="", stderr="Error: No such container")
        db = FakeDb(slug="sentinel-slug-zq9", bound="sentinelprofilezq9")
        result = self.invoke(db=db, primitives=primitives, subprocess_run=broken_docker, extra_patches=[mock.patch.object(tm, "MACOS", False)])
        self.assertEqual((result.code, result.answer["failed_step"]), (1, "gateway"), result.stdout)
        self.assertEqual(result.steps["gateway"]["code"], "host_probe_failed")
        self.assertEqual(db.events, [], "the database step did not run")
        self.assertFalse([c for c in calls if "uninstall" in c], "and nothing was uninstalled on the strength of a blind answer")

    def test_the_operators_command_reads_a_failed_probe_as_it_always_did(self):
        with mock.patch.object(tm, "MACOS", False), \
                mock.patch.object(tm.subprocess, "run", lambda *a, **k: mock.Mock(returncode=1, stdout="", stderr="x")):
            self.assertFalse(REAL_GATEWAY_LOADED("japan2026"))
            with tm.strict_probes(), self.assertRaises(tm.ProbeFailed):
                REAL_GATEWAY_LOADED("japan2026")
            self.assertFalse(REAL_GATEWAY_LOADED("japan2026"), "strictness ended with the request")


# ── H6 ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

class NoticeIsNotRepeated(th.HostCase):
    GROUPS = ["-1001111111111", "-1002222222222"]

    def run_with(self, steps):
        sent = []
        db = FakeDb(groups=self.GROUPS, request={"steps": steps, "choice": "delete_draft"})
        result = self.invoke(db=db, sender=lambda: (lambda chat, text: sent.append(chat)))
        return result, sent

    def test_a_notice_the_row_says_was_sent_is_not_sent_again(self):
        result, sent = self.run_with([{"name": "group notice", "result": "done", "counts": {"groups": 2, "sent": 2, "failed": 0}}])
        self.assertEqual(sent, [])
        self.assertEqual(result.steps["group notice"]["result"], "nothing to do")
        self.assertEqual(result.steps["group notice"]["counts"], {"already_sent": 1})
        self.assertEqual(result.steps["database"]["result"], "done", "the close itself goes on")

    def test_a_partly_sent_notice_is_not_repeated_either_because_the_counts_do_not_say_which_group(self):
        result, sent = self.run_with([{"name": "group notice", "result": "done", "counts": {"groups": 2, "sent": 1, "failed": 1}, "code": "send_failed"}])
        self.assertEqual(sent, [])

    def test_a_notice_that_reached_nobody_is_tried_again(self):
        result, sent = self.run_with([{"name": "group notice", "result": "done", "counts": {"groups": 2, "sent": 0, "failed": 2}, "code": "send_failed"}])
        self.assertEqual(sent, self.GROUPS)

    def test_entries_that_are_not_step_records_are_ignored(self):
        junk = ["x", None, 3, {"name": "group notice"}, {"name": "group notice", "result": "done", "counts": "many"},
                {"name": "group notice", "result": "done", "counts": {"sent": True}}, {"name": "infra", "result": "done"}]
        result, sent = self.run_with(junk)
        self.assertEqual(sent, self.GROUPS)


# ── the low findings ─────────────────────────────────────────────────────────────────────────────────────────────────────

class DocumentDirectory(th.HostCase):
    def store(self):
        root = self.tmp / "docs"
        root.mkdir(exist_ok=True)
        return root

    def env(self):
        return {**ENV, "DOCUMENT_STORE_DIR": str(self.store())}

    def run_it(self, *, primitives=None, **kw):
        """The harness replaces document_store by a stub that finds nothing; here the real one is put back."""
        return self.invoke(db=FakeDb(request={"choice": "delete_draft"}), env=self.env(), primitives=primitives,
                           extra_patches=[mock.patch.object(tm, "document_store", REAL_DOCUMENT_STORE)], **kw)

    def test_a_symlinked_document_directory_is_refused_on_both_paths_and_its_target_is_left_alone(self):
        victim = self.store() / "trip_otherother1"
        victim.mkdir()
        (victim / "passport.pdf").write_text("v")
        (self.store() / TID).symlink_to(victim)
        self.assertRefused(self.run_it(), "document_store_symlink")
        with mock.patch.dict(os.environ, {"DOCUMENT_STORE_DIR": str(self.store())}), self.assertRaises(tm.Refused) as ctx:
            tm.document_store({"id": TID})
        self.assertEqual(ctx.exception.code, "document_store_symlink")
        self.assertTrue((victim / "passport.pdf").exists())

    def test_hidden_files_and_subfolders_go_with_the_directory_and_are_counted(self):
        d = self.store() / TID
        (d / "sub").mkdir(parents=True)
        (d / "a.pdf").write_text("a")
        (d / ".partial").write_text("p")
        (d / "sub" / "b.txt").write_text("b")
        result = self.run_it(primitives={"backup": lambda *a, **k: None})
        self.assertEqual(result.code, 0, result.stdout + result.stderr)
        self.assertEqual(result.steps["documents"]["counts"], {"originals": 1, "other_entries": 2})
        self.assertFalse(d.exists(), "the directory is gone, not left with its hidden files")

    def test_a_directory_with_only_leftovers_is_removed_not_called_nothing_to_do(self):
        d = self.store() / TID
        d.mkdir()
        (d / ".partial").write_text("p")
        result = self.run_it(primitives={"backup": lambda *a, **k: None})
        self.assertEqual((result.steps["documents"]["result"], result.steps["documents"]["counts"]),
                         ("done", {"originals": 0, "other_entries": 1}))
        self.assertFalse(d.exists())

    def test_the_operators_command_counts_originals_only_as_it_always_did(self):
        d = self.store() / TID
        d.mkdir()
        (d / ".partial").write_text("p")
        run = tm.Run({"id": TID, "slug": "x", "orig": "x", "profile": "x"}, mode="cli")
        run.store, run.originals = d, tm.kept_originals(d)
        self.assertEqual(tm.step_documents(run).result, "nothing to do")
        self.assertTrue(d.exists())

    def test_a_draft_with_an_uploaded_document_contacts_no_host_and_is_not_pinned(self):
        d = self.store() / TID
        d.mkdir()
        (d / "a.pdf").write_text("a")
        backed_up = []
        # every host-facing primitive is a tripwire; only the LOCAL backup (a tarball and the control plane's own rows) may run
        with mock.patch.object(tm, "_client", forbidden("_client")):
            result = self.run_it(primitives={"backup": lambda *a, **k: backed_up.append(1)})
        self.assertEqual(result.code, 0, result.stdout + result.stderr)
        self.assertEqual(backed_up, [1], "the document is archived before it is removed")
        for name in ("pin", "allowlist", "gateway", "bridge", "bridge route", "infra", "profile", "confirm down"):
            self.assertEqual(result.steps[name]["result"], "nothing to do", name)
        self.assertEqual(result.steps["documents"]["result"], "done")
        self.assertFalse(d.exists())


class InterviewerRestart(th.HostCase):
    def run_it(self, *, on_list, narrow=None, restart=None, steps=()):
        events: list[str] = []
        primitives = {**built_primitives(events), "interviewer_allows": lambda p: on_list}
        if narrow is not None:
            primitives["narrow_allowlist"] = narrow
        restarted = []
        (self.tmp / "profiles" / "sentinelprofilezq9").mkdir(exist_ok=True)
        db = FakeDb(slug="sentinel-slug-zq9", bound="sentinelprofilezq9", request={"steps": list(steps)})
        result = self.invoke(db=db, primitives=primitives, subprocess_run=fake_run, extra_patches=[
            mock.patch.object(tm, "restart_interviewer", lambda: restarted.append(1) or (True if restart is None else restart)),
            mock.patch.object(tm, "wait_for_quiet_interviewer", lambda *a, **k: {})])
        return result, restarted, db

    def test_a_restart_that_fails_is_a_failed_step_and_the_profile_is_not_deleted(self):
        result, _, db = self.run_it(on_list=True, narrow=lambda p: False)
        self.assertEqual((result.code, result.answer["failed_step"]), (1, "allowlist"), result.stdout)
        self.assertEqual(result.steps["allowlist"]["code"], "interviewer_restart_failed")
        self.assertNotIn("profile", result.steps)
        self.assertEqual(db.events, [])

    def test_a_rerun_after_that_failure_restarts_it_again_though_the_entry_is_already_gone(self):
        failed = [{"name": "allowlist", "result": "failed", "counts": {}, "code": "interviewer_restart_failed"}]
        result, restarted, _ = self.run_it(on_list=False, steps=failed)
        self.assertEqual(restarted, [1], "the restart is retried")
        self.assertEqual(result.steps["allowlist"]["result"], "done")
        self.assertEqual(result.code, 0, result.stdout)

    def test_and_a_retry_that_fails_again_is_failed_again(self):
        failed = [{"name": "allowlist", "result": "failed", "counts": {}, "code": "interviewer_restart_failed"}]
        result, restarted, _ = self.run_it(on_list=False, steps=failed, restart=False)
        self.assertEqual((result.answer["failed_step"], result.steps["allowlist"]["code"]), ("allowlist", "interviewer_restart_failed"))

    def test_with_nothing_owed_the_interviewer_is_left_alone(self):
        for steps in ([], [{"name": "allowlist", "result": "done", "counts": {}}]):
            with self.subTest(steps=steps):
                result, restarted, _ = self.run_it(on_list=False, steps=steps)
                self.assertEqual((restarted, result.steps["allowlist"]["result"]), ([], "nothing to do"))

    def test_the_restart_itself_reads_the_exit_code(self):
        with mock.patch.object(tm, "hermes", lambda: "hermes"), \
                mock.patch.object(tm.subprocess, "run", lambda *a, **k: mock.Mock(returncode=1)):
            self.assertFalse(tm.restart_interviewer())
        with mock.patch.object(tm, "hermes", lambda: "hermes"), \
                mock.patch.object(tm.subprocess, "run", lambda *a, **k: mock.Mock(returncode=0)):
            self.assertTrue(tm.restart_interviewer())


class TelegramRoot(unittest.TestCase):
    def sender(self, root):
        import tempfile
        with tempfile.TemporaryDirectory() as d:
            token = Path(d) / "token"
            token.write_text("123456789:" + "A" * 35)
            got = []

            class Resp:
                def __enter__(self):
                    return self

                def __exit__(self, *a):
                    pass

                def read(self):
                    return b'{"ok":true}'
            send = tm.telegram_sender({"KINERARY_TELEGRAM_TOKEN_FILE": str(token), "TELEGRAM_API_ROOT": root},
                                      urlopen=lambda r, timeout: got.append(r.full_url) or Resp())
            send("-1001", "x")
            return got[0]

    def test_only_telegrams_own_api_or_this_machines_loopback_gets_the_token(self):
        for ok in ("https://api.telegram.org", "https://api.telegram.org/", "http://127.0.0.1:9", "http://localhost:8081", "http://[::1]:9"):
            with self.subTest(ok=ok):
                self.assertTrue(self.sender(ok).startswith(ok.rstrip("/") + "/bot"))
        for bad in ("https://evil.example", "https://api.telegram.org.evil.example", "http://evil.example", "https://u:p@evil.example",
                    "http://127.0.0.1.evil.example", "https://api.telegram.org/x", "https://api.telegram.org\n", "http://api.telegram.org",
                    "https://api.telegram.org:444", "https://API.telegram.org.evil.example"):
            with self.subTest(bad=bad), self.assertRaises(tm.SenderUnavailable) as ctx:
                self.sender(bad)
            self.assertEqual(str(ctx.exception), "api_root_refused")


class ShapesAreWholeStrings(th.HostCase):
    def test_a_trailing_newline_is_not_part_of_an_id(self):
        for key, value in (("request_id", RID + "\n"), ("trip_id", TID + "\n"), ("request_id", RID + "\u2028")):
            with self.subTest(key=key, value=value):
                request = {**REQUEST, key: value}
                db = FakeDb()
                self.assertRefused(self.invoke(request, db=db), "bad_request")
                self.assertEqual(db.sql, [])

    def test_the_module_takes_a_target_whole_or_not_at_all(self):
        for bad in (TID + "\n", "japan-2026\n"):
            with self.subTest(bad=bad), mock.patch.object(tm, "psql", FakeDb()), self.assertRaises(tm.Refused) as ctx:
                tm.resolve(bad)
            self.assertEqual(ctx.exception.code, "bad_target")

    def test_a_host_setting_with_a_dot_dot_or_a_newline_is_refused(self):
        for name in ("KINERARY_DEPLOY_ROOT", "KINERARY_HERMES_HOME"):
            for bad in ("/srv/../etc", "/srv/x\n", "/srv/x/.."):
                with self.subTest(name=name, bad=bad):
                    self.assertRefused(self.invoke(env={**ENV, name: bad}), "env_unset")
        for name in host.OPTIONAL_PATHS:
            for bad in ("/srv/../etc", "/srv/x\n", "relative"):
                with self.subTest(name=name, bad=bad):
                    self.assertRefused(self.invoke(env={**ENV, name: bad}), "env_malformed")

    def test_a_setting_the_module_reads_itself_is_held_to_the_same_rule(self):
        with mock.patch.dict(os.environ, {"DOCUMENT_STORE_DIR": "/srv/docs/../../etc"}), self.assertRaises(tm.Refused) as ctx:
            tm.check_path_settings()
        self.assertEqual(ctx.exception.code, "env_malformed")


class TheFilesThemselves(unittest.TestCase):
    def text(self, name):
        return (ROOT / "scripts" / name).read_text(encoding="utf-8")

    def test_the_install_note_names_everything_the_command_loads_as_root(self):
        doc = host.__doc__
        for needed in ("protected-profiles.txt", "trip_container_client.py", "provisioning/", "control_plane_worker",
                       "root-owned", "KINERARY_TEARDOWN_LOCK_DIR", "KINERARY_TELEGRAM_TOKEN_FILE"):
            self.assertIn(needed, doc)

    def test_no_comment_in_the_module_or_the_command_names_a_person(self):
        for name in ("trip_teardown.py", "trip-teardown-host.py"):
            for person in ("Dror", "dror"):
                self.assertNotIn(person, self.text(name), name)

    def test_no_pattern_in_either_file_matches_with_a_dollar_that_forgives_a_newline(self):
        import re
        for name in ("trip_teardown.py", "trip-teardown-host.py"):
            for match in re.finditer(r"\b(TRIP_ID|SLUG|REQUEST_ID|_TELEGRAM_TOKEN|_TELEGRAM_ROOT|TELEGRAM_GROUP_CHAT_ID)\.match\(", self.text(name)):
                self.fail(f"{name}: {match.group(0)} (use fullmatch)")


if __name__ == "__main__":
    unittest.main()
