"""scripts/teardown-trip.py — the parts that can go wrong quietly.

Nothing here touches Docker, Proxmox, Hermes or launchd: psql and subprocess
are replaced. What is tested is the logic a mistake in which would not show up
as a failure — an allowlist edit that widens the interviewer instead of
narrowing it, a retired slug whose old resources are no longer found, a trip
real people used being accepted as a target.

    python3 -m unittest discover -s tests/scripts        (needs PyYAML)
"""
from __future__ import annotations

import importlib.util
import json
import re
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import yaml

# The teardown moved into an importable module (scripts/trip_teardown.py); scripts/teardown-trip.py is its command line.
SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "trip_teardown.py"
spec = importlib.util.spec_from_file_location("teardown_trip", SCRIPT)
teardown = importlib.util.module_from_spec(spec)
spec.loader.exec_module(teardown)


CONFIG = """model:
  default: claude-sonnet-5
gateway:
  multiplex_profiles: true
  multiplex_profile_allowlist:
    - japan2026
    - italy2026
  profile_routes: []
platforms:
  telegram:
    home_channel:
      chat_id: '391627336'
"""


class NarrowAllowlist(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.path = Path(self.dir.name) / "config.yaml"
        patcher = mock.patch.object(teardown, "INTERVIEWER_CONFIG", self.path)
        patcher.start()
        self.addCleanup(patcher.stop)
        run = mock.patch.object(teardown.subprocess, "run")
        self.run = run.start()
        self.addCleanup(run.stop)

    def tearDown(self):
        self.dir.cleanup()

    def test_removes_one_entry_and_leaves_every_other_line_alone(self):
        self.path.write_text(CONFIG)
        teardown.narrow_allowlist("japan2026")
        after = self.path.read_text()
        self.assertEqual(yaml.safe_load(after)["gateway"]["multiplex_profile_allowlist"], ["italy2026"])
        self.assertEqual(after, CONFIG.replace("    - japan2026\n", ""))

    def test_the_last_entry_leaves_an_empty_list_never_a_missing_key(self):
        # A MISSING key means serve-all in Hermes (gateway/config.py); [] means
        # the default profile only. Deleting the key would widen the gateway.
        self.path.write_text(CONFIG.replace("    - italy2026\n", ""))
        teardown.narrow_allowlist("japan2026")
        gateway = yaml.safe_load(self.path.read_text())["gateway"]
        self.assertIn("multiplex_profile_allowlist", gateway)
        self.assertEqual(gateway["multiplex_profile_allowlist"], [])

    def test_an_inline_list_is_handled_too(self):
        self.path.write_text(CONFIG.replace(
            "  multiplex_profile_allowlist:\n    - japan2026\n    - italy2026\n",
            "  multiplex_profile_allowlist: [japan2026, italy2026]\n"))
        teardown.narrow_allowlist("italy2026")
        self.assertEqual(yaml.safe_load(self.path.read_text())["gateway"]["multiplex_profile_allowlist"], ["japan2026"])

    def test_the_interviewer_is_restarted_so_its_ticker_for_the_profile_stops(self):
        self.path.write_text(CONFIG)
        teardown.narrow_allowlist("japan2026")
        argv = self.run.call_args.args[0]
        self.assertEqual(argv[1:], ["--profile", "trip-intake", "gateway", "restart"])


class RetireInDb(unittest.TestCase):
    def test_an_open_interview_is_closed_with_the_trip(self):
        # Left open, the relay would later message the organizer's chat that an
        # interview for a trip that no longer exists is about to close.
        seen: list[str] = []
        with mock.patch.object(teardown, "psql", side_effect=lambda sql: seen.append(sql) or "0"):
            teardown.retire_in_db({"id": "trip_abcdefgh12", "slug": "japan-2026", "orig": "japan-2026"})
        tx = seen[-1]
        self.assertIn("UPDATE control_plane.intake_sessions SET expired_at = now()", tx)
        self.assertIn("state <> 'confirmed'", tx)
        self.assertLess(tx.index("BEGIN"), tx.index("intake_sessions"))
        self.assertLess(tx.index("intake_sessions"), tx.index("COMMIT"))

    def test_a_live_group_binding_token_is_revoked_with_the_trip(self):
        # issue #175: a token issued into the organizer's DM stays redeemable
        # for up to its own TTL (7-30 days) with nothing on the trip row
        # saying it is gone. Revoking it here closes the reproduction path
        # `redeemGroupBindingToken`'s own retired-slug check narrows but does
        # not eliminate on its own.
        seen: list[str] = []
        with mock.patch.object(teardown, "psql", side_effect=lambda sql: seen.append(sql) or "0"):
            teardown.retire_in_db({"id": "trip_abcdefgh12", "slug": "japan-2026", "orig": "japan-2026"})
        tx = seen[-1]
        self.assertIn(
            "UPDATE control_plane.telegram_group_binding_tokens SET expires_at = now() "
            "WHERE trip_id = 'trip_abcdefgh12' AND expires_at > now()",
            tx,
        )
        self.assertLess(tx.index("BEGIN"), tx.index("telegram_group_binding_tokens"))
        self.assertLess(tx.index("telegram_group_binding_tokens"), tx.index("COMMIT"))

    def test_an_already_retired_trip_still_revokes_a_lingering_token(self):
        # The fast path for a trip that is already `retired-...` (e.g. a
        # rerun) must not skip revocation just because the slug rename is
        # already done.
        seen: list[str] = []
        with mock.patch.object(teardown, "psql", side_effect=lambda sql: seen.append(sql) or "0"):
            teardown.retire_in_db({"id": "trip_abcdefgh12", "slug": "retired-japan-2026-20260101", "orig": "japan-2026"})
        self.assertTrue(any("telegram_group_binding_tokens" in sql for sql in seen))

    def test_the_already_retired_fast_path_is_one_transaction_not_three_calls(self):
        # A process that died between separate bare psql() calls used to be
        # able to close bindings and sessions and still leave a live
        # group-binding token behind — reopening the exact gap this task
        # exists to close, by its own non-atomicity. One BEGIN...COMMIT call,
        # the same shape the rename branch below already uses, means a crash
        # anywhere in it leaves the database exactly as it was before.
        seen: list[str] = []
        with mock.patch.object(teardown, "psql", side_effect=lambda sql: seen.append(sql) or "0"):
            teardown.retire_in_db({"id": "trip_abcdefgh12", "slug": "retired-japan-2026-20260101", "orig": "japan-2026"})
        self.assertEqual(len(seen), 1, "exactly one psql() call for the whole fast path")
        tx = seen[0]
        self.assertLess(tx.index("BEGIN"), tx.index("telegram_group_binding_tokens"))
        self.assertLess(tx.index("telegram_group_binding_tokens"), tx.index("telegram_chat_bindings"))
        self.assertLess(tx.index("telegram_group_binding_tokens"), tx.index("intake_sessions"))
        self.assertLess(tx.index("intake_sessions"), tx.index("telegram_chat_bindings"))
        self.assertLess(tx.index("telegram_chat_bindings"), tx.index("COMMIT"))

    def test_the_revoke_runs_first_in_both_branches_to_avoid_a_real_deadlock(self):
        # regression-planner reproduced an actual `40P01: deadlock detected`
        # against real Postgres: redeemGroupBindingToken's INSERT takes a
        # FOR KEY SHARE lock on `trips` through its FK to it, so with the
        # revoke last this transaction locked bindings/trips first and the
        # token row last — the OPPOSITE order from a concurrent
        # redeemGroupBindingToken call, which locks the token row first (its
        # own FOR UPDATE) and then waits on `trips` through the same FK.
        # Revoking first here matches that other transaction's order instead
        # of opposing it, in BOTH branches — the already-retired fast path
        # and the slug-rename path.
        for trip in (
            {"id": "trip_abcdefgh12", "slug": "retired-japan-2026-20260101", "orig": "japan-2026"},
            {"id": "trip_abcdefgh12", "slug": "japan-2026", "orig": "japan-2026"},
        ):
            with self.subTest(slug=trip["slug"]):
                seen: list[str] = []
                with mock.patch.object(teardown, "psql", side_effect=lambda sql: seen.append(sql) or "0"):
                    teardown.retire_in_db(trip)
                tx = seen[-1]
                self.assertLess(
                    tx.index("BEGIN"), tx.index("telegram_group_binding_tokens"),
                    "the revoke is not before BEGIN",
                )
                self.assertLess(
                    tx.index("telegram_group_binding_tokens"), tx.index("telegram_chat_bindings"),
                    "the revoke must run before the bindings-close, not after",
                )

    def test_the_lock_order_agrees_with_execute_clear_in_both_branches(self):
        # issue #387: executeClear (control-plane/api/src/trip-clear.ts) locks
        # tokens, enrollments, SESSIONS, bindings, and `trips` LAST. This used to
        # run tokens, bindings, TRIPS, sessions - a real 40P01 on a trip with a
        # live unconfirmed session. Now: tokens -> sessions -> bindings -> trips
        # -> teardown-pin clear, and the pin clear stays the last statement
        # (#349/#461). control-plane/api/test/trip-clear.test.ts ("#387 AC-6")
        # mirrors this order against the real executeClear.
        for trip in (
            {"id": "trip_abcdefgh12", "slug": "retired-japan-2026-20260101", "orig": "japan-2026"},
            {"id": "trip_abcdefgh12", "slug": "japan-2026", "orig": "japan-2026"},
        ):
            with self.subTest(slug=trip["slug"]):
                seen: list[str] = []
                with mock.patch.object(teardown, "psql", side_effect=lambda sql: seen.append(sql) or "0"):
                    teardown.retire_in_db(trip)
                tx = seen[-1]
                order = ["BEGIN", "telegram_group_binding_tokens", "intake_sessions", "telegram_chat_bindings"]
                if trip["slug"] == "japan-2026":
                    order.append("UPDATE control_plane.trips SET slug")
                order += ["pin = 'teardown' AND pin_trip_id", "COMMIT"]
                positions = [tx.index(marker) for marker in order]
                self.assertEqual(positions, sorted(positions), f"statement order is not {order}")
                self.assertEqual(len(set(positions)), len(positions))

    def test_the_revocation_never_touches_an_already_expired_token(self):
        # The table's own CHECK forbids expires_at <= created_at; only
        # touching a still-live token (expires_at > now()) is what keeps this
        # from ever trying to set an expiry at or before creation.
        seen: list[str] = []
        with mock.patch.object(teardown, "psql", side_effect=lambda sql: seen.append(sql) or "0"):
            teardown.retire_in_db({"id": "trip_abcdefgh12", "slug": "japan-2026", "orig": "japan-2026"})
        tx = seen[-1]
        self.assertIn("AND expires_at > now()", tx)


class RetireInDbWhatsApp(unittest.TestCase):
    """AC-17 (docs/specs/sprint-9/625-whatsapp-via-relay.md): a torn-down trip's WhatsApp codes and addresses."""

    TRIPS = (
        {"id": "trip_abcdefgh12", "slug": "japan-2026", "orig": "japan-2026"},
        {"id": "trip_abcdefgh12", "slug": "retired-japan-2026-20260101", "orig": "japan-2026"},
    )

    def render(self, trip):
        seen: list[str] = []
        with mock.patch.object(teardown, "psql", side_effect=lambda sql: seen.append(sql) or "0"):
            teardown.retire_in_db(trip)
        return seen[-1]

    def test_AC17_the_trips_live_codes_are_expired_before_any_other_statement_in_the_transaction(self):
        for trip in self.TRIPS:
            tx = self.render(trip)
            first = tx.index("BEGIN;") + len("BEGIN;")
            self.assertIn("UPDATE control_plane.chat_binding_codes SET state = 'expired'", tx[first:].lstrip()[:400])
            self.assertIn("trip_id = 'trip_abcdefgh12' AND state = 'issued'", tx)
            # ...and so before REVOKE_GROUP_TOKENS, the sessions, the bindings and the slug rename (the lock order)
            for later in ("telegram_group_binding_tokens", "intake_sessions", "telegram_chat_bindings", "UPDATE control_plane.trips"):
                if later in tx:
                    self.assertLess(tx.index("chat_binding_codes"), tx.index(later), f"{later} comes first for {trip['slug']}")

    def test_AC17_the_code_expiry_locks_its_rows_in_the_issuers_order(self):
        # Issue #661: an UPDATE with no ORDER BY locks the trip's codes in plan order, `issueChatBindingCode` locks them
        # `ORDER BY created_at, id FOR UPDATE`, and the two met in a real 40P01. The rows are locked through a sorted sub-select.
        for trip in self.TRIPS:
            tx = self.render(trip)
            self.assertIn("WHERE id IN (SELECT id FROM control_plane.chat_binding_codes", tx)
            self.assertIn("ORDER BY created_at, id FOR UPDATE)", tx)
            self.assertLess(tx.index("trip_id = 'trip_abcdefgh12' AND state = 'issued'"), tx.index("ORDER BY created_at, id FOR UPDATE)"))

    def test_AC17_the_code_expiry_is_guarded_so_a_database_without_the_table_still_retires_a_trip(self):
        # A bare UPDATE of a table an older database does not have fails the whole transaction for every Telegram trip.
        for trip in self.TRIPS:
            tx = self.render(trip)
            self.assertIn("IF to_regclass('control_plane.chat_binding_codes') IS NOT NULL THEN", tx)

    def test_AC17_every_whatsapp_binding_is_closed_and_cleared_in_one_statement_with_the_same_reason(self):
        # The database requires `transport_address` on an OPEN WhatsApp row (group or private) and refuses it on a closed one,
        # so it cannot be cleared first and closed after: one UPDATE does both, before the statement every platform shares.
        for trip in self.TRIPS:
            tx = self.render(trip)
            self.assertIn("SET closed_at = now(), closed_reason = 'trip_destroyed', transport_address = NULL, phone_last4 = NULL", tx)
            self.assertIn("AND closed_at IS NULL AND platform = 'whatsapp'", tx)
            self.assertNotIn("SET transport_address = NULL, phone_last4 = NULL\n", tx, "no clear-then-close pair")
            wa = tx.index("platform = 'whatsapp'")
            shared = tx.index("UPDATE control_plane.telegram_chat_bindings SET closed_at = now(), closed_reason = 'trip_destroyed'")
            self.assertLess(wa, shared)
            # The WhatsApp close, and the shared close's two guarded branches (new schema / old schema): one reason throughout.
            self.assertEqual(tx.count("closed_reason = 'trip_destroyed'"), 3, "one reason for both platforms")
            self.assertEqual(tx.count("closed_reason = "), 3, "and no other reason")

    def test_655_F6_the_shared_close_also_clears_the_address_so_a_late_whatsapp_binding_cannot_abort_the_teardown(self):
        # A WhatsApp binding committed between the WhatsApp close and the shared close (READ COMMITTED: a fresh snapshot per
        # statement) reaches the shared close open and holding its address; closing it without clearing trips the CHECK.
        for trip in self.TRIPS:
            tx = self.render(trip)
            shared = tx[tx.index("DO $close_all$"):]
            self.assertIn("IF to_regclass('control_plane.chat_binding_codes') IS NOT NULL THEN", shared)
            self.assertIn(
                "SET closed_at = now(), closed_reason = 'trip_destroyed', transport_address = NULL, phone_last4 = NULL\n"
                "     WHERE trip_id = 'trip_abcdefgh12' AND closed_at IS NULL;",
                shared,
            )
            self.assertLess(tx.index("$wa_close$;"), tx.index("DO $close_all$"), "after the WhatsApp close")

    def test_AC17_the_dry_run_counts_live_whatsapp_codes_and_an_older_stack_counts_none(self):
        row = json.dumps({"id": "trip_abcdefgh12", "slug": "japan-2026", "lifecycle_state": "ready_private"})

        def psql_for(has_table: bool):
            def psql(sql: str) -> str:
                if "row_to_json" in sql:
                    return row
                if "to_regclass('control_plane.chat_binding_codes')" in sql:
                    return "t" if has_table else "f"
                if "FROM control_plane.chat_binding_codes" in sql:
                    return "3"
                if "SELECT hermes_profile" in sql:
                    return ""
                return "0"
            return psql
        with mock.patch.object(teardown, "psql", side_effect=psql_for(True)):
            self.assertEqual(teardown.resolve("japan-2026")["live_whatsapp_codes"], 3)
        with mock.patch.object(teardown, "psql", side_effect=psql_for(False)):
            self.assertEqual(teardown.resolve("japan-2026")["live_whatsapp_codes"], 0)


class OriginalSlug(unittest.TestCase):
    def test_a_retired_slug_still_names_its_old_resources(self):
        self.assertEqual(teardown.original_slug("retired-japan-2026-20260911"), "japan-2026")
        self.assertEqual(teardown.original_slug("retired-japan-2026-20260911-2"), "japan-2026")
        self.assertEqual(teardown.original_slug("italy-2026"), "italy-2026")


class ResourceSlug(unittest.TestCase):
    """Where a trip's container and deploy dir actually live."""

    def test_a_retired_trip_keeps_its_original_names(self):
        with tempfile.TemporaryDirectory() as d:
            (Path(d) / "japan-2026").mkdir()
            self.assertEqual(teardown.resource_slug("retired-japan-2026-20260911", Path(d)), "japan-2026")

    def test_a_trip_built_after_it_was_retired_is_found_under_the_retired_name(self):
        # 2026-09-12: `--stop-after confirm --teardown` retired the trip while
        # the build confirming had started was still running, and the worker
        # finished it under the retired slug. Looking only under the original
        # name reported "nothing to do" over a live container.
        slug = "retired-draft-sreq-ed12c0c6fe8c5a4bfe926c1493094675-20260912"
        with tempfile.TemporaryDirectory() as d:
            (Path(d) / slug).mkdir()
            self.assertEqual(teardown.resource_slug(slug, Path(d)), slug)

    def test_an_unretired_trip_is_its_own_slug(self):
        with tempfile.TemporaryDirectory() as d:
            self.assertEqual(teardown.resource_slug("italy-2026", Path(d)), "italy-2026")

    def test_the_container_name_is_cut_where_proxmox_cuts_it(self):
        # compute.py's `f"trip-{slug}"[:63]`. The live container was named
        # `trip-retired-draft-sreq-…-202609`; comparing against the uncut name
        # refused a topology that described the trip exactly.
        slug = "retired-draft-sreq-ed12c0c6fe8c5a4bfe926c1493094675-20260912"
        self.assertEqual(teardown.expected_lxc_name(slug),
                         "trip-retired-draft-sreq-ed12c0c6fe8c5a4bfe926c1493094675-202609")
        self.assertEqual(teardown.expected_lxc_name("japan-2026"), "trip-japan-2026")


class Resolve(unittest.TestCase):
    def fake_psql(self, trip: dict, bound: str = "", shared: str = "0", open_: str = "0", live_tokens: str = "0"):
        def psql(sql: str) -> str:
            if "row_to_json" in sql:
                return json.dumps(trip)
            if "SELECT hermes_profile" in sql:
                return bound
            if "trip_id <>" in sql:
                return shared
            if "telegram_group_binding_tokens" in sql:
                return live_tokens
            return open_
        return mock.patch.object(teardown, "psql", side_effect=psql)

    def test_a_trip_real_people_used_is_refused(self):
        for state in ("activation_approved", "active", "completed", "sealed"):
            with self.fake_psql({"id": "trip_abcdefgh12", "slug": "japan-2026", "lifecycle_state": state}):
                with self.assertRaises(teardown.Refused):
                    teardown.resolve("japan-2026")

    def test_a_profile_another_trip_still_uses_is_refused(self):
        with self.fake_psql({"id": "trip_abcdefgh12", "slug": "japan-2026", "lifecycle_state": "ready_private"},
                            bound="japan2026", shared="1"):
            with self.assertRaises(teardown.Refused):
                teardown.resolve("japan-2026")

    def test_the_interviewer_is_never_a_companion_to_delete(self):
        with self.fake_psql({"id": "trip_abcdefgh12", "slug": "x-2026", "lifecycle_state": "draft"}, bound="trip-intake"):
            with self.assertRaises(teardown.Refused):
                teardown.resolve("x-2026")

    def test_a_test_trip_resolves_to_its_profile(self):
        with self.fake_psql({"id": "trip_abcdefgh12", "slug": "japan-2026", "lifecycle_state": "ready_private"}):
            trip = teardown.resolve("japan-2026")
        self.assertEqual((trip["orig"], trip["profile"]), ("japan-2026", "japan2026"))

    def test_a_live_group_binding_token_is_counted_so_the_dry_run_shows_it(self):
        # Before this, the dry-run's "database" line could read "(nothing to
        # do)" for a trip with zero open bindings and an already-retired slug
        # that nonetheless still has a live group-binding token to revoke.
        with self.fake_psql(
            {"id": "trip_abcdefgh12", "slug": "japan-2026", "lifecycle_state": "ready_private"},
            live_tokens="1",
        ):
            trip = teardown.resolve("japan-2026")
        self.assertEqual(trip["live_group_tokens"], 1)

    def test_input_that_is_neither_id_nor_slug_is_refused_before_any_query(self):
        with mock.patch.object(teardown, "psql") as psql:
            with self.assertRaises(teardown.Refused):
                teardown.resolve("x'; DROP TABLE trips; --")
            psql.assert_not_called()


if __name__ == "__main__":
    unittest.main()


class KeepContainer(unittest.TestCase):
    """--keep-container: the renames that keep a kept site out of the next
    trip's way. Each one is a real hazard for the trip that takes the freed
    slug — see the docstring of scripts/teardown-trip.py."""

    RAW = {
        "version": 1, "name": "japan-2026",
        "proxmox": {"node": "proxmox", "vmid": "101", "lxc": {
            "name": "trip-japan-2026", "template": "local:vztmpl/debian.tar.zst", "storage": "local",
            "cores": 2, "memory_mb": 1024, "disk_gb": 8, "bridge": "vmbr0", "ipv4": "192.168.0.95/24",
            "gateway": "192.168.0.1", "nameserver": "192.168.0.41",
            "nfs_host_dir": "/mnt/pve/truenas-nfs/japan-2026", "nfs_mount_path": "/nfs/japan-2026"}},
        "npm": {"hostname": "japan-2026.example.store", "forward_host": "192.168.0.95", "forward_port": 8080},
        "cloudflare": {"tunnel_id": "t", "hostname": "japan-2026.example.store", "service": "http://localhost:80"},
    }

    def test_every_name_a_new_trip_of_the_slug_would_derive_is_moved_away(self):
        out = teardown.reference_topology(self.RAW, "japan-2026")
        lxc = out["proxmox"]["lxc"]
        self.assertEqual(out["name"], "ref-japan-2026")
        # provisioning finds a container by name: a kept trip-japan-2026 would be adopted
        self.assertNotEqual(lxc["name"], teardown.expected_lxc_name("japan-2026"))
        # a first provision of japan-2026 wipes nfs/japan-2026
        self.assertEqual(lxc["nfs_host_dir"], "/mnt/pve/truenas-nfs/ref-japan-2026")
        self.assertEqual(out["npm"]["hostname"], "ref-japan-2026.example.store")

    def test_a_data_dir_named_by_trip_id_is_left_where_it_is(self):
        # The rename exists so the next trip to take this slug cannot adopt
        # this family's data. A directory named by trip id cannot be adopted —
        # ids are never reused — so moving it would only break the kept site's
        # own mount for no gain.
        import copy
        raw = copy.deepcopy(self.RAW)
        raw["proxmox"]["lxc"]["nfs_host_dir"] = "/mnt/pve/truenas-nfs/trip_9f2c11aa4d"

        out = teardown.reference_topology(raw, "japan-2026")

        self.assertEqual(out["proxmox"]["lxc"]["nfs_host_dir"], "/mnt/pve/truenas-nfs/trip_9f2c11aa4d")
        self.assertEqual(out["name"], "ref-japan-2026", "everything else still moves")

    def test_the_address_and_the_path_inside_the_container_do_not_move(self):
        out = teardown.reference_topology(self.RAW, "japan-2026")
        # the site's own .env names the mount path; the IP allocator reads ipv4
        self.assertEqual(out["proxmox"]["lxc"]["nfs_mount_path"], "/nfs/japan-2026")
        self.assertIn("ipv4: 192.168.0.95/24", yaml.safe_dump(out))
        self.assertEqual(out["npm"]["forward_host"], "192.168.0.95")

    def test_the_input_is_not_changed_and_the_result_still_loads(self):
        before = json.dumps(self.RAW, sort_keys=True)
        out = teardown.reference_topology(self.RAW, "japan-2026")
        self.assertEqual(json.dumps(self.RAW, sort_keys=True), before)
        import sys
        sys.path.insert(0, str(SCRIPT.parents[1]))
        from provisioning.models import load_topology
        self.assertEqual(load_topology(out).lxc.name, "ref-japan-2026")

    def test_a_failure_after_stopping_still_starts_the_container_again(self):
        commands = []
        class Ssh:
            def run(self, command):
                commands.append(command)
                if command.startswith("mv "):
                    raise RuntimeError("mv failed")
                return ""
        class Proxmox:
            ssh = Ssh()
            def inspect(self, spec):
                return {"vmid": "101", "status": "running", "name": spec.name}
        prov = mock.Mock(proxmox=Proxmox())
        topo = mock.Mock(lxc=mock.Mock(name="trip-japan-2026", nfs_host_dir="/mnt/pve/truenas-nfs/japan-2026",
                                       nfs_mount_path="/nfs/japan-2026"))
        with self.assertRaises(RuntimeError):
            teardown.keep_container(prov, topo, "japan-2026")
        self.assertEqual(commands[-1], "pct start 101")
        self.assertIn("pct stop 101", commands)

    def test_an_existing_reference_dir_is_never_merged_into(self):
        class Ssh:
            def run(self, command):
                if command.startswith("test -e"):
                    return "EXISTS\n"
                raise AssertionError(f"ran {command!r} after finding the target exists")
        class Proxmox:
            ssh = Ssh()
            def inspect(self, spec):
                return {"vmid": "101", "status": "running", "name": "trip-japan-2026"}
        topo = mock.Mock(lxc=mock.Mock(nfs_host_dir="/mnt/pve/truenas-nfs/japan-2026", nfs_mount_path="/nfs/japan-2026"))
        with self.assertRaises(RuntimeError):
            teardown.keep_container(mock.Mock(proxmox=Proxmox()), topo, "japan-2026")


class DocumentTablesAlignment(unittest.TestCase):
    """DOCUMENT_TABLES must name every table the document-store feature owns —
    found independently here, from the TypeScript source, rather than from
    DOCUMENT_TABLES itself: a table added on one side and forgotten on the
    other must fail this test, not agree with itself.

    source_artifacts is real (created in 0001_foundation.sql, not a
    document-registry table by origin) and belongs here on its own terms —
    document-registry.ts reads and writes it, so the same backup-before-
    teardown obligation applies. An earlier report called it a phantom; it is
    not. Whether teardown SHOULD back it up is a separate product question,
    decided as: yes, for now — Dror, 2026-09-21.

    intake_sessions/intake_versions/trip_memberships are excluded:
    document-correction.ts joins against them, but they are pre-existing
    tables the document-store feature does not own, and this test's job is
    the tables it does.
    """

    REPO_ROOT = SCRIPT.parents[1]
    SOURCE_FILES = (
        "control-plane/api/src/document-registry.ts",
        "control-plane/api/src/document-intake.ts",
        "control-plane/api/src/answer-provenance.ts",
        "control-plane/api/src/document-correction.ts",
    )
    NOT_DOCUMENT_TABLES = {"intake_sessions", "intake_versions", "trip_memberships"}

    def test_document_tables_matches_every_table_the_ts_source_references(self):
        found: set[str] = set()
        for rel in self.SOURCE_FILES:
            text = (self.REPO_ROOT / rel).read_text(encoding="utf-8")
            found |= set(re.findall(r"control_plane\.([a-z_]+)", text))
        found -= self.NOT_DOCUMENT_TABLES
        self.assertEqual(
            found, set(teardown.DOCUMENT_TABLES),
            "DOCUMENT_TABLES has drifted from the tables document-registry.ts / "
            "document-intake.ts / answer-provenance.ts / document-correction.ts "
            "actually reference — a table added on one side and not the other "
            "would otherwise back up nothing for it, silently.",
        )


class BuildProvisioner(unittest.TestCase):
    """Teardown inspects and deletes; it never calls create_container, so it
    never allocates. The pool it passes is therefore dead input — and a dead
    default that names a real address is the kind that is believed later, on a
    host whose Proxmox is shared with another stack."""

    def patched_adapter(self):
        import sys
        sys.path[:0] = [str(teardown.REPO / "control-plane/worker"), str(teardown.REPO)]
        import control_plane_worker.compute as compute
        return mock.patch.object(compute, "LxcProvisionAdapter")

    def build(self, env):
        with tempfile.TemporaryDirectory() as d, \
                mock.patch.object(teardown, "DEPLOY_ROOT", Path(d)), \
                mock.patch.dict(teardown.os.environ, env), \
                self.patched_adapter() as adapter:
            teardown.os.environ.pop("PROVISIONER_LXC_IP_POOL", None)
            teardown.os.environ.update(env)
            teardown.build_provisioner()
        return adapter.call_args.kwargs

    def test_a_pool_in_the_environment_is_not_adopted(self):
        # the Mac's own pool spans .60-.99 and overlaps the VM's reserved .95-.99
        self.assertEqual(self.build({"PROVISIONER_LXC_IP_POOL": '["192.168.0.95"]'})["ip_pool"], [])

    def test_it_needs_no_pool_variable_at_all(self):
        self.assertEqual(self.build({})["ip_pool"], [])


class _FakeProfileDir:
    """A profile directory that may be recreated by an external ticker at
    chosen points in fake time — independent of when `delete()` runs, the way
    the interviewer's own cron ticker is independent of teardown's call."""

    def __init__(self, clock, recreate_at=()):
        self.clock = clock
        self.recreate_at = sorted(recreate_at)
        self.present = True
        self._fired = set()
        self.delete_calls = 0

    def is_dir(self):
        for t in self.recreate_at:
            if t not in self._fired and self.clock["t"] >= t:
                self.present = True
                self._fired.add(t)
        return self.present

    def delete(self):
        self.delete_calls += 1
        self.present = False


class DeleteProfileAndWatch(unittest.TestCase):
    """issue #352: a single delete-then-wait-then-check gave the interviewer's
    cron ticker exactly one free shot at recreating the profile directory. The
    fix re-deletes it every time it reappears, for the same total budget."""

    def _clock(self):
        clock = {"t": 0.0}
        sleep = lambda dt: clock.__setitem__("t", clock["t"] + dt)  # noqa: E731
        monotonic = lambda: clock["t"]  # noqa: E731
        return clock, sleep, monotonic

    def test_never_recreated_succeeds_with_exactly_one_delete(self):
        clock, sleep, monotonic = self._clock()
        fake = _FakeProfileDir(clock, recreate_at=())
        ok, redeletes = teardown.delete_profile_and_watch(
            Path("/irrelevant"), settle_seconds=70, delete=fake.delete, is_dir=fake.is_dir,
            sleep=sleep, monotonic=monotonic)
        self.assertTrue(ok)
        self.assertEqual(redeletes, 0)
        self.assertEqual(fake.delete_calls, 1)

    def test_recreated_once_mid_window_is_redeleted_and_still_succeeds(self):
        clock, sleep, monotonic = self._clock()
        fake = _FakeProfileDir(clock, recreate_at=(12.0,))
        ok, redeletes = teardown.delete_profile_and_watch(
            Path("/irrelevant"), settle_seconds=70, delete=fake.delete, is_dir=fake.is_dir,
            sleep=sleep, monotonic=monotonic)
        self.assertTrue(ok)
        self.assertEqual(redeletes, 1)
        self.assertEqual(fake.delete_calls, 2)

    def test_something_that_keeps_ticking_the_whole_window_still_fails(self):
        clock, sleep, monotonic = self._clock()
        ok, redeletes = teardown.delete_profile_and_watch(
            Path("/irrelevant"), settle_seconds=70, delete=lambda: None, is_dir=lambda: True,
            sleep=sleep, monotonic=monotonic)
        self.assertFalse(ok)
        self.assertEqual(redeletes, 14)  # 70s / 5s poll

    def test_zero_settle_seconds_skips_the_watch_and_never_sleeps(self):
        clock, sleep, monotonic = self._clock()
        sleep_calls = []
        fake = _FakeProfileDir(clock, recreate_at=())
        ok, redeletes = teardown.delete_profile_and_watch(
            Path("/irrelevant"), settle_seconds=0, delete=fake.delete, is_dir=fake.is_dir,
            sleep=lambda dt: sleep_calls.append(dt), monotonic=monotonic)
        self.assertTrue(ok)
        self.assertEqual(redeletes, 0)
        self.assertEqual(sleep_calls, [])
        self.assertEqual(fake.delete_calls, 1)


TRIP = {"id": "trip_abcdefgh12", "slug": "japan-2026", "orig": "japan-2026", "profile": "japan2026",
        "lifecycle_state": "ready_private", "open_bindings": 1, "live_group_tokens": 0}


class PinGatewayOff(unittest.TestCase):
    """Issue #349: the reconciler starts a gateway that should run. Between
    teardown stopping a gateway and the trip being retired a sweep that had not
    yet seen the retirement would start it again, so the first step is to write
    "this one is down" where the reconciler reads it - under the lock the
    reconciler holds for a sweep, so no sweep is mid-flight when it lands."""

    def run_pin(self, trip=TRIP, table=True):
        seen: list[str] = []
        with mock.patch.object(teardown, "table_exists", return_value=table), \
                mock.patch.object(teardown, "psql", side_effect=lambda sql: seen.append(sql) or ""):
            result = teardown.pin_gateway_off(trip)
        return result, seen

    def test_it_is_one_transaction_that_takes_the_lock_before_it_writes(self):
        result, seen = self.run_pin()
        self.assertEqual(result, "pinned")
        self.assertEqual(len(seen), 1, "one psql call: a crash anywhere leaves the database as it was")
        tx = seen[0]
        for earlier, later in (("BEGIN", "SET LOCAL lock_timeout"), ("SET LOCAL lock_timeout", "pg_advisory_xact_lock"),
                               ("pg_advisory_xact_lock", "INSERT INTO control_plane.companion_gateways"),
                               ("INSERT INTO control_plane.companion_gateways", "companion_gateway_events"),
                               ("companion_gateway_events", "COMMIT")):
            self.assertLess(tx.index(earlier), tx.index(later), f"{earlier} must come before {later}")
        self.assertIn("'teardown'", tx)
        self.assertIn("'TEARDOWN'", tx)
        self.assertIn("'japan2026'", tx)
        self.assertIn("trip_abcdefgh12", tx)

    def test_the_pin_is_for_this_trip_only(self):
        _result, seen = self.run_pin()
        tx = seen[0]
        self.assertIn("pin_trip_id", tx)
        self.assertRegex(tx, r"'teardown', 'trip_abcdefgh12', now\(\)")
        self.assertIn("pin_trip_id = excluded.pin_trip_id", tx)

    def test_the_trips_retirement_clears_its_pin_in_the_same_transaction(self):
        # A pin that outlived its trip would darken the next trip given the same
        # profile name once the slug is free. Both branches of retire_in_db.
        for trip in ({"id": "trip_abcdefgh12", "slug": "retired-japan-2026-20260101", "orig": "japan-2026"},
                     {"id": "trip_abcdefgh12", "slug": "japan-2026", "orig": "japan-2026"}):
            with self.subTest(slug=trip["slug"]):
                seen: list[str] = []
                with mock.patch.object(teardown, "psql", side_effect=lambda sql: seen.append(sql) or "0"):
                    teardown.retire_in_db(trip)
                tx = seen[-1]
                self.assertLess(tx.index("BEGIN"), tx.index("pin = 'teardown' AND pin_trip_id = 'trip_abcdefgh12'"))
                self.assertLess(tx.index("pin = 'teardown' AND pin_trip_id = 'trip_abcdefgh12'"), tx.index("COMMIT"))
                self.assertIn("to_regclass('control_plane.companion_gateways') IS NOT NULL", tx,
                              "a database from before the migration has nothing to clear and must not fail the retirement")
                self.assertIn("'PIN', hermes_profile, 'trip_abcdefgh12', 'clear'", tx)

    def test_the_protected_profiles_are_the_one_shared_list_plus_the_interviewer(self):
        root = Path(__file__).resolve().parents[2]
        listed = {line for line in (root / "scripts/protected-profiles.txt").read_text().splitlines()
                  if line and not line.startswith("#")}
        self.assertEqual(teardown.PROTECTED_PROFILES, listed | {"trip-intake"})
        self.assertIn("default", teardown.PROTECTED_PROFILES)

    def test_the_lock_is_the_one_the_reconciler_and_the_release_tool_take(self):
        root = Path(__file__).resolve().parents[2]
        worker = (root / "control-plane/worker/control_plane_worker/gateway_reconcile.py").read_text()
        release = (root / "control-plane/deployment/vm-release.py").read_text()
        for name, text in (("gateway_reconcile.py", worker), ("vm-release.py", release)):
            self.assertIn(f'"{teardown.GATEWAY_LOCK_TEXT}"', text, f"{name} names a different lock")
        _result, seen = self.run_pin()
        self.assertIn(f"hashtext('{teardown.GATEWAY_LOCK_TEXT}')", seen[0])

    def test_the_lock_wait_is_bounded_so_a_stuck_sweep_cannot_hang_a_teardown(self):
        _result, seen = self.run_pin()
        self.assertIn("lock_timeout = '120s'", seen[0])

    def test_a_database_from_before_the_migration_is_skipped_loudly_not_failed(self):
        result, seen = self.run_pin(table=False)
        self.assertEqual(result, "no-table")
        self.assertEqual(seen, [])

    def test_a_name_that_could_break_out_of_the_statement_is_refused_before_any_sql(self):
        for bad in ({**TRIP, "profile": "x'; DROP TABLE trips; --"}, {**TRIP, "profile": "Japan"},
                    {**TRIP, "id": "trip_x'--"}):
            with self.subTest(trip=bad), self.assertRaises(teardown.Refused):
                self.run_pin(bad)

    def test_a_pin_that_cannot_be_written_stops_the_teardown_before_anything_is_torn_down(self):
        events = self.run_main(pin=RuntimeError("psql failed: canceling statement due to lock timeout"))
        self.assertEqual(events["code"], 2)
        self.assertEqual(events["log"], ["backup", "pin"], "nothing after the failed pin ran")

    def test_the_pin_comes_after_the_backup_and_before_the_allowlist_the_gateway_and_the_database(self):
        events = self.run_main(pin="pinned")
        order = events["log"]
        self.assertEqual(order[:2], ["backup", "pin"])
        for later in ("allowlist", "gateway-uninstall", "database"):
            self.assertIn(later, order)
            self.assertLess(order.index("pin"), order.index(later), f"the pin must come before {later}")
        self.assertLess(order.index("gateway-uninstall"), order.index("database"))

    def test_the_last_gateway_step_confirms_the_gateway_is_down(self):
        events = self.run_main(pin="pinned")
        order = events["log"]
        self.assertEqual(order[-1], "confirm-down", order)
        self.assertLess(order.index("database"), order.index("confirm-down"))
        self.assertEqual(events["code"], 0)

    def test_a_gateway_that_is_still_up_at_the_end_fails_the_teardown_loudly(self):
        events = self.run_main(pin="pinned", confirm=False)
        self.assertEqual(events["code"], 1)
        self.assertIn("STILL RUNNING", events["stdout"])

    def test_confirm_gateway_down_stops_it_again_until_it_is_down(self):
        loaded = iter([True, True, False])
        stops: list[str] = []
        clock = [0.0]
        ok = teardown.confirm_gateway_down(
            "japan2026", seconds=30, loaded=lambda p: next(loaded), stop=stops.append,
            sleep=lambda s: clock.__setitem__(0, clock[0] + s), monotonic=lambda: clock[0])
        self.assertTrue(ok)
        self.assertEqual(stops, ["japan2026", "japan2026"], "a stop for each look that still found it up")

    def test_confirm_gateway_down_is_bounded_and_says_no_when_it_never_goes_down(self):
        stops: list[str] = []
        clock = [0.0]
        ok = teardown.confirm_gateway_down(
            "japan2026", seconds=10, loaded=lambda p: True, stop=stops.append,
            sleep=lambda s: clock.__setitem__(0, clock[0] + s), monotonic=lambda: clock[0])
        self.assertFalse(ok)
        self.assertLessEqual(clock[0], 12)
        self.assertGreaterEqual(len(stops), 2)

    def test_the_pin_resets_what_justified_the_gateway_to_running(self):
        _result, seen = self.run_pin()
        self.assertIn("justified_by = '{}'", seen[0])

    def test_the_plan_shows_the_pin_first(self):
        out = self.run_main(pin="pinned", execute=False)["stdout"]
        self.assertIn("pin ", out)
        self.assertLess(out.index("pin "), out.index("allowlist"))
        self.assertIn("TEARDOWN", out)

    def run_main(self, *, pin, execute=True, confirm=True):
        import contextlib
        import io
        import sys as _sys
        log: list[str] = []

        def record(name, result=None):
            def inner(*_a, **_k):
                log.append(name)
                if isinstance(result, Exception):
                    raise result
                return result
            return inner

        def run(argv, *a, **k):
            if "uninstall" in argv:
                log.append("gateway-uninstall")
            return mock.Mock(returncode=0, stdout="", stderr="")

        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            (tmp / "profiles").mkdir()
            out = io.StringIO()
            patches = [
                mock.patch.object(teardown, "reexec_with_yaml", lambda: None),
                mock.patch.object(teardown, "resolve", lambda target: dict(TRIP)),
                mock.patch.object(teardown, "DEPLOY_ROOT", tmp),
                mock.patch.object(teardown, "PROFILES", tmp / "profiles"),
                mock.patch.object(teardown, "bridge", lambda d: None),
                mock.patch.object(teardown, "LAUNCH_AGENTS", tmp / "no-launch-agents"),
                mock.patch.object(teardown, "document_store", lambda t: None),
                mock.patch.object(teardown, "kept_originals", lambda s: 0),
                mock.patch.object(teardown, "interviewer_allows", lambda p: True),
                mock.patch.object(teardown, "gateway_installed", lambda p: True),
                mock.patch.object(teardown, "gateway_loaded", lambda p: False),
                mock.patch.object(teardown, "table_exists", lambda t: True),
                mock.patch.object(teardown, "hermes", lambda: "hermes"),
                mock.patch.object(teardown, "backup", record("backup")),
                mock.patch.object(teardown, "pin_gateway_off", record("pin", pin)),
                mock.patch.object(teardown, "confirm_gateway_down", record("confirm-down", confirm)),
                mock.patch.object(teardown, "narrow_allowlist", record("allowlist")),
                mock.patch.object(teardown, "retire_in_db", record("database", "retired-japan-2026-20260101")),
                mock.patch.object(teardown.subprocess, "run", run),
                mock.patch.object(teardown.time, "sleep", lambda s: None),
                mock.patch.object(_sys, "argv", ["teardown", "--trip", "japan-2026"] + (["--execute"] if execute else [])),
            ]
            with contextlib.ExitStack() as stack:
                for p in patches:
                    stack.enter_context(p)
                with contextlib.redirect_stdout(out):
                    code = teardown.main()
        return {"code": code, "log": log, "stdout": out.getvalue()}


class BridgeLaunchAgents(unittest.TestCase):
    """A Mac bridge runs as a LaunchAgent (kinerary-deploy's setup-mcp.sh, 2026-11-15).
    Killing its pid is not enough: KeepAlive restarts it, and on 2026-11-15 a torn-down
    trip's agent stayed loaded, respawning against a directory that had been moved away.
    Teardown finds the agent by what it RUNS (a program inside the trip's directory), not
    by a label the deployment chose."""

    def _agent(self, agents: Path, label: str, program: str) -> Path:
        import plistlib
        path = agents / f"{label}.plist"
        path.write_bytes(plistlib.dumps({"Label": label, "ProgramArguments": ["/bin/bash", program]}))
        return path

    def test_finds_only_agents_whose_program_lives_in_the_trip_directory(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            agents, trip, other = root / "LaunchAgents", root / "trips/italy-2026", root / "trips/italy-2026-2"
            for d in (agents, trip / "mcp", other / "mcp"):
                d.mkdir(parents=True)
            mine = self._agent(agents, "com.example.bridge.italy", str(trip / "mcp/run-bridge.sh"))
            self._agent(agents, "com.example.bridge.italy2", str(other / "mcp/run-bridge.sh"))
            self._agent(agents, "ai.hermes.gateway-italy2026", "/usr/local/bin/hermes")
            (agents / "broken.plist").write_text("not a plist")
            with mock.patch.object(teardown, "LAUNCH_AGENTS", agents):
                found = teardown.bridge_launch_agents(trip)
            self.assertEqual(found, [("com.example.bridge.italy", mine)])

    def test_no_launch_agents_directory_means_none(self):
        with tempfile.TemporaryDirectory() as tmp:
            with mock.patch.object(teardown, "LAUNCH_AGENTS", Path(tmp) / "absent"):
                self.assertEqual(teardown.bridge_launch_agents(Path(tmp) / "trips/x"), [])

    def _unload(self, trip: Path, agents: Path, still_loaded: bool):
        calls = []
        def run(args, **kw):
            calls.append(args)
            return mock.Mock(returncode=0 if (args[1] == "print" and still_loaded) else (113 if args[1] == "print" else 0))
        with mock.patch.object(teardown, "LAUNCH_AGENTS", agents), mock.patch.object(teardown, "MACOS", True), \
             mock.patch.object(teardown.time, "sleep"), \
             mock.patch.object(teardown.subprocess, "run", side_effect=run):
            return teardown.unload_bridge_agents(trip), calls

    def _fixture(self, tmp: str):
        root = Path(tmp)
        agents, trip = root / "LaunchAgents", root / "trips/italy-2026"
        agents.mkdir(); (trip / "mcp").mkdir(parents=True)
        # The shape kinerary-deploy's setup-mcp.sh writes (2026-11-15): bash + the trip's runner.
        plist = self._agent(agents, "com.example.bridge.italy", str(trip / "mcp/run-bridge.sh"))
        return trip, agents, plist

    def test_unloading_boots_out_then_moves_the_plist_into_the_trip_directory(self):
        # #651: "present and not loaded" - the plist leaves LaunchAgents, and is kept.
        with tempfile.TemporaryDirectory() as tmp:
            trip, agents, plist = self._fixture(tmp)
            body = plist.read_bytes()
            done, calls = self._unload(trip, agents, still_loaded=False)
            self.assertEqual(done, [("com.example.bridge.italy", True)])
            self.assertEqual(calls[0][:2], ["launchctl", "bootout"])
            self.assertTrue(calls[0][2].endswith("/com.example.bridge.italy"))
            self.assertFalse(plist.exists())
            self.assertEqual((trip / "launch-agents-retired" / plist.name).read_bytes(), body)
            # nothing is left for the next plan to list
            with mock.patch.object(teardown, "LAUNCH_AGENTS", agents):
                self.assertEqual(teardown.bridge_launch_agents(trip), [])

    def test_a_plist_is_deleted_when_the_trip_directory_is_not_there_to_receive_it(self):
        with tempfile.TemporaryDirectory() as tmp:
            trip, agents, plist = self._fixture(tmp)
            with mock.patch.object(teardown, "LAUNCH_AGENTS", agents):
                teardown.retire_bridge_plist(plist, trip / "nowhere")
            self.assertFalse(plist.exists())
            self.assertFalse((trip / "nowhere").exists())

    def test_no_plist_and_not_loaded_is_done(self):
        # #651: "absent" - nothing is planned, nothing is booted out, nothing fails.
        with tempfile.TemporaryDirectory() as tmp:
            trip, agents, plist = self._fixture(tmp)
            plist.unlink()
            done, calls = self._unload(trip, agents, still_loaded=False)
            self.assertEqual(done, [])
            self.assertEqual(calls, [])
            with mock.patch.object(teardown, "LAUNCH_AGENTS", agents):
                self.assertEqual(teardown.bridge_launch_agents(trip), [])

    def test_an_agent_launchd_is_still_dropping_is_given_time_before_it_counts_as_loaded(self):
        # The bootout returns first; `launchctl print` can say "loaded" for a moment after it.
        with tempfile.TemporaryDirectory() as tmp:
            trip, agents, plist = self._fixture(tmp)
            prints = iter([0, 0, 113])
            def run(args, **kw):
                return mock.Mock(returncode=next(prints) if args[1] == "print" else 0)
            with mock.patch.object(teardown, "LAUNCH_AGENTS", agents), mock.patch.object(teardown, "MACOS", True), \
                 mock.patch.object(teardown.time, "sleep") as sleep, \
                 mock.patch.object(teardown.subprocess, "run", side_effect=run):
                done = teardown.unload_bridge_agents(trip)
            self.assertEqual(done, [("com.example.bridge.italy", True)])
            self.assertEqual(sleep.call_count, 2)
            self.assertFalse(plist.exists())

    def test_an_agent_still_loaded_after_bootout_keeps_its_plist_and_is_reported(self):
        with tempfile.TemporaryDirectory() as tmp:
            trip, agents, plist = self._fixture(tmp)
            done, _ = self._unload(trip, agents, still_loaded=True)
            self.assertEqual(done, [("com.example.bridge.italy", False)])
            self.assertTrue(plist.exists())
            self.assertFalse((trip / "launch-agents-retired").exists())

    def test_off_macos_nothing_is_unloaded(self):
        with tempfile.TemporaryDirectory() as tmp:
            trip, agents, plist = self._fixture(tmp)
            with mock.patch.object(teardown, "LAUNCH_AGENTS", agents), mock.patch.object(teardown, "MACOS", False), \
                 mock.patch.object(teardown.subprocess, "run") as run:
                self.assertEqual(teardown.unload_bridge_agents(trip), [])
            run.assert_not_called()
            self.assertTrue(plist.exists())

    def test_backup_copies_the_bridge_agent_it_will_delete(self):
        with tempfile.TemporaryDirectory() as tmp:
            trip, agents, plist = self._fixture(tmp)
            dest = Path(tmp) / "backup"
            with mock.patch.object(teardown, "LAUNCH_AGENTS", agents), \
                 mock.patch.object(teardown, "PROFILES", Path(tmp) / "profiles"), \
                 mock.patch.object(teardown, "INTERVIEWER_CONFIG", Path(tmp) / "none.yaml"), \
                 mock.patch.object(teardown, "DOCUMENT_TABLES", ()), \
                 mock.patch.object(teardown, "psql", lambda sql: ""), \
                 mock.patch.object(teardown, "kept_originals", lambda s: 0, create=True):
                try:
                    teardown.backup({"profile": "italy2026", "id": "trip_x"}, trip, dest)
                except Exception:
                    pass  # later backup steps need a real store; the copy happens before them
            self.assertEqual((dest / plist.name).read_bytes(), plist.read_bytes())
