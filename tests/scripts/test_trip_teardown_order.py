"""AC-16: the order of a teardown is DATA, and a test reads it (docs/specs/sprint-10/x-trip-delete.md, "How it runs" point 1).

Two orders matter and a reorder of either is the kind of mistake that does not fail, it quietly undoes itself:

  1. The interviewer's allowlist entry goes, and the interviewer restarts, BEFORE the profile is deleted. On 2026-09-11 its
     cron ticker recreated profiles/japan2026/ minutes after `hermes profile delete`; an empty directory is enough to break
     the next trip of that name.
  2. Live group-binding tokens and WhatsApp codes are revoked BEFORE chat bindings close and the slug is renamed (#175,
     #387, #661): the other order is a real 40P01 against a concurrent redemption.

What is read here is what RUNS: `STEPS` is iterated by `execute()` (both callers), and the database step's one transaction is
built from `DB_ORDER` and nothing else. So the checker below is also run against deliberately swapped copies, to show it is
not a test that can only ever agree with itself.

    python3 -m unittest tests/scripts/test_trip_teardown_order.py        (needs PyYAML)
"""
from __future__ import annotations

import contextlib
import importlib.util
import re
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("trip_teardown_order_under_test", ROOT / "scripts" / "trip_teardown.py")
tm = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tm)

SPEC_DOC = ROOT / "docs" / "specs" / "sprint-10" / "x-trip-delete.md"

# Every pair is (must come first, must come after, why).
STEP_ORDER = (
    ("allowlist", "profile", "the interviewer's ticker recreates a profile it still has an allowlist entry for"),
    ("pin", "allowlist", "the reconciler restarts the gateway between a stop and the retirement unless it is pinned off first"),
    ("pin", "gateway", "the same, for the gateway uninstall"),
    ("pin", "database", "the pin is cleared by the database step, so it must have been set before it"),
    ("backup", "pin", "nothing is stopped before the backup that could undo it"),
    ("infra", "database", "the site is removed before its bindings and slug are released"),
    ("group notice", "database", "the line goes to a group while the group is still bound"),
    ("database", "telegram links", "the links end in a transaction of their own AFTER the one that holds `trips` (H3)"),
    ("database", "profile", "the profile is deleted after the trip is retired"),
    ("profile", "confirm down", "the last step confirms nothing came back"),
)
DB_REVOKES = ("expire_codes", "revoke_group_tokens", "revoke_site_invites", "revoke_enrollments")
DB_AFTER = ("close_sessions", "close_whatsapp", "close_all_bindings", "clear_runtime_route", "rename_slug")
#: The lock order `executeClear` and the redemption of an interview link take: tokens, enrollments, sessions, bindings, `trips` last.
LOCK_ORDER = ("revoke_group_tokens", "revoke_enrollments", "close_sessions", "close_all_bindings", "rename_slug")


def step_violations(names) -> list[str]:
    names = list(names)
    return [f"{a!r} must come before {b!r}: {why}" for a, b, why in STEP_ORDER if names.index(a) >= names.index(b)]


def db_violations(names) -> list[str]:
    names = list(names)
    out = [f"{r!r} must come before {c!r}" for r in DB_REVOKES if r in names for c in DB_AFTER if c in names
           if names.index(r) >= names.index(c)]
    out += [f"lock order: {a!r} must come before {b!r}" for a, b in zip(LOCK_ORDER, LOCK_ORDER[1:])
            if a in names and b in names and names.index(a) >= names.index(b)]
    if "revoke_telegram_links" in names:
        out.append("the Telegram link revoke is not a statement of the database transaction: it deadlocked there (H3)")
    if "clear_pin" in names and names.index("clear_pin") != len(names) - 1:
        out.append("the pin clear is the last statement (#349/#461)")
    return out


def swapped(seq, a, b):
    out = list(seq)
    i, j = out.index(a), out.index(b)
    out[i], out[j] = out[j], out[i]
    return out


class TheOrderAsData(unittest.TestCase):
    def test_the_step_list_is_the_one_the_spec_names(self):
        text = " ".join(SPEC_DOC.read_text(encoding="utf-8").split())
        named = re.search(r"ordered step list as data: `([^`]+)`", text)
        self.assertIsNotNone(named, "the spec no longer names the step list in that sentence")
        spec_steps = [s.strip() for s in named.group(1).split(",")]
        self.assertEqual([s.name for s in tm.STEPS], spec_steps)
        for name in ("group notice", "telegram links"):
            self.assertEqual([s.name for s in tm.STEPS].count(name), 1)

    def test_the_two_order_sensitive_facts_hold_in_the_step_list(self):
        self.assertEqual(step_violations(s.name for s in tm.STEPS), [])

    def test_the_two_order_sensitive_facts_hold_in_the_database_statements(self):
        for retired in (False, True):
            for request in (False, True):
                names = tm.db_statements(already_retired=retired)
                self.assertEqual(db_violations(names), [], (retired, request))

    def test_the_group_notice_and_the_telegram_links_are_the_owners_request_only(self):
        self.assertEqual(next(s for s in tm.STEPS if s.name == "group notice").modes, ("request",))
        self.assertEqual(next(s for s in tm.STEPS if s.name == "telegram links").modes, ("request",))
        self.assertNotIn("revoke_telegram_links", tm.DB_ORDER, "a step of its own, not a statement of the database transaction")

    def test_the_interview_link_revoke_runs_whether_or_not_the_slug_is_already_retired(self):
        for retired in (False, True):
            self.assertIn("revoke_enrollments", tm.db_statements(already_retired=retired), retired)

    def test_an_already_retired_slug_is_not_renamed_again(self):
        self.assertNotIn("rename_slug", tm.db_statements(already_retired=True))

    def test_every_step_the_command_line_ran_before_is_still_run_by_it(self):
        cli = [s.name for s in tm.STEPS if "cli" in s.modes]
        self.assertEqual(cli, ["backup", "pin", "allowlist", "gateway", "bridge", "bridge route", "infra", "database",
                               "documents", "deploy dir", "profile", "confirm down"])


class TheCheckerCanFail(unittest.TestCase):
    """A reorder must be seen. Each swap below is one a person could make while tidying."""

    def test_every_ordered_step_pair_is_caught_when_swapped(self):
        names = [s.name for s in tm.STEPS]
        for a, b, _why in STEP_ORDER:
            with self.subTest(a=a, b=b):
                self.assertTrue(step_violations(swapped(names, a, b)), f"swapping {a!r} and {b!r} went unseen")

    def test_every_revoke_is_caught_when_moved_behind_a_close(self):
        names = list(tm.db_statements(already_retired=False))
        for revoke in DB_REVOKES:
            for close in DB_AFTER:
                with self.subTest(revoke=revoke, close=close):
                    self.assertTrue(db_violations(swapped(names, revoke, close)))

    def test_every_lock_order_pair_is_caught_when_swapped(self):
        names = list(tm.db_statements(already_retired=False))
        for a, b in zip(LOCK_ORDER, LOCK_ORDER[1:]):
            with self.subTest(a=a, b=b):
                self.assertTrue(db_violations(swapped(names, a, b)))

    def test_the_pin_clear_moving_up_is_caught(self):
        names = list(tm.db_statements(already_retired=False))
        self.assertTrue(db_violations(swapped(names, "clear_pin", "rename_slug")))


# ── what RUNS follows the data ────────────────────────────────────────────────────────────────────────────────────────────

TRIP = {"id": "trip_abcdefgh12", "slug": "japan-2026", "orig": "japan-2026", "profile": "japan2026",
        "lifecycle_state": "ready_private", "open_bindings": 1, "live_group_tokens": 1, "live_whatsapp_codes": 1}


class WhatRuns(unittest.TestCase):
    def run_steps(self, *, mode, steps=None, run_real_db=True):
        """execute() with every primitive replaced by a recorder. Returns the events in the order they happened."""
        events: list[str] = []
        transactions: list[str] = []

        def record(name, result=None):
            def inner(*_a, **_k):
                events.append(name)
                return result
            return inner

        def psql(sql):
            if sql.startswith("BEGIN;"):
                events.append("database")
                transactions.append(sql)
            return "0"

        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            (tmp / "profiles" / "japan2026").mkdir(parents=True)
            (tmp / "trips" / "japan-2026").mkdir(parents=True)
            patches = [
                mock.patch.object(tm, "DEPLOY_ROOT", tmp), mock.patch.object(tm, "PROFILES", tmp / "profiles"),
                mock.patch.object(tm, "MACOS", True),
                mock.patch.object(tm, "backup", record("backup")),
                mock.patch.object(tm, "pin_gateway_off", record("pin", "pinned")),
                mock.patch.object(tm, "interviewer_allows", lambda p: True),
                mock.patch.object(tm, "narrow_allowlist", record("allowlist")),
                mock.patch.object(tm, "wait_for_quiet_interviewer", lambda *a, **k: {}),
                mock.patch.object(tm, "gateway_installed", lambda p: False),
                mock.patch.object(tm, "gateway_loaded", lambda p: False),
                mock.patch.object(tm, "unload_bridge_agents", lambda d: []),
                mock.patch.object(tm, "delete_profile_and_watch", lambda *a, **k: (events.append("profile") or (True, 0))),
                mock.patch.object(tm, "confirm_gateway_down", record("confirm down", True)),
                mock.patch.object(tm, "open_telegram_groups", lambda t: events.append("group notice") or []),
                mock.patch.object(tm, "revoke_telegram_links", lambda t: events.append("telegram links") or {}),
                mock.patch.object(tm, "table_exists", lambda t: False),
                mock.patch.object(tm, "psql", psql),
                mock.patch.object(tm.time, "sleep", lambda s: None),
            ]
            if steps is not None:
                patches.append(mock.patch.object(tm, "STEPS", steps))
            with contextlib.ExitStack() as stack:
                for p in patches:
                    stack.enter_context(p)
                run = tm.Run(dict(TRIP), mode=mode, choice="remove_all")
                run.recheck = lambda: True
                run.trip_dir = tmp / "trips" / "japan-2026"
                run.originals = 0
                run.b = None
                run.shared_route = None
                done = tm.execute(run, catch=(mode == "request"))
        return events, transactions, done

    def test_the_command_line_runs_the_steps_in_the_order_of_the_list(self):
        events, _tx, done = self.run_steps(mode="cli")
        self.assertEqual([e["name"] for e in done.steps], [s.name for s in tm.STEPS if "cli" in s.modes])
        self.assertLess(events.index("allowlist"), events.index("profile"), events)
        self.assertLess(events.index("pin"), events.index("allowlist"), events)
        self.assertLess(events.index("database"), events.index("profile"), events)
        self.assertEqual(events[-1], "confirm down")

    def test_the_owners_request_runs_the_same_list_with_the_notice_before_the_database(self):
        events, _tx, done = self.run_steps(mode="request")
        self.assertEqual([e["name"] for e in done.steps], [s.name for s in tm.STEPS])
        self.assertLess(events.index("group notice"), events.index("database"), events)
        self.assertLess(events.index("database"), events.index("telegram links"), events)
        self.assertLess(events.index("telegram links"), events.index("profile"), events)
        self.assertLess(events.index("allowlist"), events.index("profile"), events)

    def test_reordering_the_list_reorders_what_runs_and_the_checker_sees_it(self):
        """The list is not a description of the order, it IS the order: swap two entries and the run follows."""
        for a, b in (("allowlist", "profile"), ("database", "profile")):
            with self.subTest(a=a, b=b):
                reordered = tuple(swapped(list(tm.STEPS), next(s for s in tm.STEPS if s.name == a),
                                          next(s for s in tm.STEPS if s.name == b)))
                _events, _tx, done = self.run_steps(mode="cli", steps=reordered)
                ran = [e["name"] for e in done.steps]
                self.assertEqual(ran, [s.name for s in reordered if "cli" in s.modes])
                self.assertTrue(step_violations([s.name for s in reordered]))

    def test_the_transaction_is_built_from_the_statement_list_in_its_order(self):
        for mode in ("cli", "request"):
            _events, transactions, _done = self.run_steps(mode=mode)
            self.assertEqual(len(transactions), 1)
            sql = transactions[0]
            markers = [
                ("expire_codes", "UPDATE control_plane.chat_binding_codes SET state = 'expired'"),
                ("revoke_group_tokens", "UPDATE control_plane.telegram_group_binding_tokens SET expires_at = now()"),
                ("revoke_site_invites", "UPDATE control_plane.site_invites SET state = 'revoked'"),
                ("revoke_enrollments", "UPDATE control_plane.interview_enrollments SET state = 'revoked'"),
                ("close_sessions", "UPDATE control_plane.intake_sessions SET expired_at = now()"),
                ("close_whatsapp", "AND platform = 'whatsapp'"),
                ("close_all_bindings", "UPDATE control_plane.telegram_chat_bindings SET closed_at = now(), closed_reason = 'trip_destroyed', transport_address = NULL, phone_last4 = NULL"),
                ("clear_runtime_route", "UPDATE control_plane.runtime_routes"),
                ("rename_slug", "UPDATE control_plane.trips SET slug = 'retired-japan-2026-"),
                ("clear_pin", "UPDATE control_plane.companion_gateways"),
            ]
            at = {}
            for name, snippet in markers:
                self.assertIn(snippet, sql, name)
                at[name] = sql.index(snippet)
            present = [n for n, _ in markers if n in at]
            self.assertEqual(sorted(present, key=at.get), present, "the SQL is not in the statement list's order")
            self.assertEqual(db_violations(present), [])
            self.assertTrue(sql.startswith("BEGIN;") and sql.rstrip().endswith("COMMIT;"))
            self.assertNotIn("telegram_organizer_trip_links", sql, "neither caller's database transaction ends Telegram links")

    def test_reordering_the_statement_list_reorders_the_sql_and_the_checker_sees_it(self):
        swapped_order = tuple(swapped(tm.DB_ORDER, "revoke_group_tokens", "close_all_bindings"))
        with mock.patch.object(tm, "DB_ORDER", swapped_order):
            captured = []
            with mock.patch.object(tm, "psql", lambda sql: captured.append(sql) or "0"):
                tm.retire_in_db({"id": "trip_abcdefgh12", "slug": "retired-x-20260101", "orig": "x"})
            sql = captured[-1]
            self.assertLess(sql.index("closed_reason = 'trip_destroyed'"), sql.index("telegram_group_binding_tokens SET"))
            self.assertTrue(db_violations(tm.db_statements(already_retired=True)))


if __name__ == "__main__":
    unittest.main()
