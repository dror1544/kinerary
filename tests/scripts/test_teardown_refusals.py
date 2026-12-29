"""AC-21 and AC-22: what the teardown refuses, on both of its paths (docs/specs/sprint-10/x-trip-delete.md).

  AC-21  The operator's command line (scripts/teardown-trip.py) still refuses every trip past ready_private, with no override.
         Through the forced command the same trips are accepted ONLY for a request the worker has claimed, for this trip and
         phase, with the owner's confirmation on it: anything less is refused before any step runs.
  AC-22  A profile that ANOTHER trip's open chat binding names, and a protected profile (scripts/protected-profiles.txt), are
         refused on both paths, whatever else is true of the request. Lifting the first refusal lifts nothing of these.

The host half of AC-21 (every way a request row can be wrong, one by one, and against a real PostgreSQL) is in
test_trip_teardown_host.py; this file is the two paths side by side, so a change to one that forgets the other fails here.

    python3 -m unittest tests/scripts/test_teardown_refusals.py        (needs PyYAML)
"""
from __future__ import annotations

import contextlib
import importlib.util
import io
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_trip_teardown_host as th  # noqa: E402  (the forced command's harness; a module, so its tests are not collected twice)

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("teardown_refusals_under_test", ROOT / "scripts" / "trip_teardown.py")
tm = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tm)

TID = th.TID


class CommandLine(unittest.TestCase):
    """The operator's command: `tm.main()` with its argv, its psql and every host-facing primitive replaced. A tripwire on each
    primitive proves the refusal came before any step."""

    STEP_PRIMITIVES = ("backup", "pin_gateway_off", "narrow_allowlist", "retire_in_db", "confirm_gateway_down",
                       "delete_profile_and_watch", "unload_bridge_agents")

    def run_main(self, db, *argv):
        out = io.StringIO()
        with tempfile.TemporaryDirectory() as tmp, contextlib.ExitStack() as stack:
            tmp = Path(tmp)
            (tmp / "profiles").mkdir()
            patches = [
                mock.patch.object(tm, "reexec_with_yaml", lambda: None), mock.patch.object(tm, "psql", db),
                mock.patch.object(tm, "DEPLOY_ROOT", tmp), mock.patch.object(tm, "PROFILES", tmp / "profiles"),
                mock.patch.object(tm, "LAUNCH_AGENTS", tmp / "none"), mock.patch.object(tm, "document_store", lambda t: None),
                mock.patch.object(tm, "interviewer_allows", lambda p: False), mock.patch.object(tm, "gateway_installed", lambda p: False),
                mock.patch.object(tm, "table_exists", lambda t: False), mock.patch.object(tm, "bridge", lambda d: None),
                mock.patch.object(tm.subprocess, "run", th.forbidden("subprocess.run")),
                mock.patch.object(sys, "argv", ["teardown", *argv]),
                *[mock.patch.object(tm, name, th.forbidden(name)) for name in self.STEP_PRIMITIVES],
            ]
            for p in patches:
                stack.enter_context(p)
            stack.enter_context(contextlib.redirect_stdout(out))
            code = tm.main()
        return code, out.getvalue()

    def test_every_trip_past_ready_private_is_refused_with_or_without_execute(self):
        self.assertEqual(sorted(tm.REFUSED_STATES), ["activation_approved", "active", "completed", "sealed"])
        for state in sorted(tm.REFUSED_STATES):
            for extra in ((), ("--execute",)):
                with self.subTest(state=state, execute=bool(extra)):
                    code, text = self.run_main(th.FakeDb(lifecycle=state), "--trip", "japan-2026", *extra)
                    self.assertEqual(code, 2)
                    self.assertIn("refused", text)
                    self.assertIn("real people have used it", text)

    def test_there_is_no_flag_that_lifts_it(self):
        for flag in ("--force", "--lift", "--owner-request", "--request-id"):
            with self.subTest(flag=flag), self.assertRaises(SystemExit):
                with contextlib.redirect_stderr(io.StringIO()):
                    self.run_main(th.FakeDb(lifecycle="active"), "--trip", "japan-2026", flag)

    def test_a_trip_up_to_ready_private_is_planned(self):
        for state in ("ready_private", "intake_in_progress"):
            with self.subTest(state=state):
                code, text = self.run_main(th.FakeDb(lifecycle=state), "--trip", "japan-2026")
                self.assertEqual(code, 0, text)
                self.assertIn("dry run", text)

    def test_a_profile_another_trips_open_binding_names_is_refused(self):
        code, text = self.run_main(th.FakeDb(shared=1), "--trip", "japan-2026", "--execute")
        self.assertEqual(code, 2)
        self.assertIn("is still bound to another trip's open chat", text)

    def test_a_protected_profile_is_refused(self):
        self.assertIn("trip-intake", tm.PROTECTED_PROFILES)
        for name in sorted(tm.PROTECTED_PROFILES):
            with self.subTest(profile=name):
                code, text = self.run_main(th.FakeDb(bound=name), "--trip", "japan-2026", "--execute")
                self.assertEqual(code, 2)
                self.assertIn("is not a trip companion", text)


class LiftingTheStateLiftsNothingElse(unittest.TestCase):
    def test_resolve_with_the_lift_still_refuses_both_profile_cases(self):
        with mock.patch.object(tm, "psql", th.FakeDb(lifecycle="active", shared=1)), self.assertRaises(tm.Refused) as ctx:
            tm.resolve(TID, lift_refused_states=True)
        self.assertEqual(ctx.exception.code, "profile_shared")
        for name in sorted(tm.PROTECTED_PROFILES):
            with self.subTest(profile=name), mock.patch.object(tm, "psql", th.FakeDb(lifecycle="active", bound=name)):
                with self.assertRaises(tm.Refused) as ctx:
                    tm.resolve(TID, lift_refused_states=True)
                self.assertEqual(ctx.exception.code, "profile_protected")

    def test_the_lift_is_a_parameter_of_one_call_never_a_setting(self):
        with mock.patch.object(tm, "psql", th.FakeDb(lifecycle="active")):
            self.assertEqual(tm.resolve(TID, lift_refused_states=True)["lifecycle_state"], "active")
            with self.assertRaises(tm.Refused):
                tm.resolve(TID)                     # the very next call, without it, refuses again
            with self.assertRaises(tm.Refused):
                tm.resolve(TID, lift_refused_states=False)

    def test_an_unsafe_profile_name_is_refused_with_the_lift_too(self):
        with mock.patch.object(tm, "psql", th.FakeDb(lifecycle="active", bound="x'; DROP TABLE trips; --")):
            with self.assertRaises(tm.Refused) as ctx:
                tm.resolve(TID, lift_refused_states=True)
            self.assertEqual(ctx.exception.code, "unsafe_profile")


class ForcedCommand(th.HostCase):
    """The same trips through the forced command: accepted only with a request that passed every check, and the profile
    refusals still stand."""

    def test_every_state_the_command_line_refuses_is_run_for_a_confirmed_claimed_request(self):
        for state in sorted(tm.REFUSED_STATES):
            with self.subTest(state=state):
                self.assertEqual(self.invoke(db=th.FakeDb(lifecycle=state, request={"choice": "delete_draft"})).code, 0)

    def test_without_the_request_the_same_trip_is_refused_before_any_step(self):
        cases = {"request_not_found": dict(no_request=True), "not_claimed": dict(request={"claimed": False, "lease_live": False}),
                 "lease_expired": dict(request={"lease_live": False}), "trip_mismatch": dict(request={"trip_id": "trip_zzzzzzzz99"}),
                 "state_mismatch": dict(request={"state": "requested"}), "choice_mismatch": dict(request={"choice": "archive"}),
                 "not_confirmed": dict(request={"confirmed": False}), "not_owner": dict(request={"by_owner": False})}
        for reason, kwargs in cases.items():
            with self.subTest(reason=reason):
                db = th.FakeDb(lifecycle="active", **kwargs)
                self.assertRefused(self.invoke(db=db), reason)
                self.nothing_was_done(db)

    def test_the_profile_refusals_stand_for_a_perfectly_good_request(self):
        self.assertRefused(self.invoke(db=th.FakeDb(lifecycle="active", shared=2)), "profile_shared")
        for name in sorted(tm.PROTECTED_PROFILES):
            with self.subTest(profile=name):
                self.assertRefused(self.invoke(db=th.FakeDb(lifecycle="active", bound=name)), "profile_protected")


if __name__ == "__main__":
    unittest.main()
