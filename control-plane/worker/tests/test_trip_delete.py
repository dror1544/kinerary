"""The worker's half of trip deletion (docs/specs/sprint-10/x-trip-delete.md, slice S2): the sweep that turns an owner's
accepted request into a run of the host's forced command, and every other place in the worker that must leave a trip
marked for deletion alone.

Layers, cheapest first:

  * the answer the forced command prints is parsed by a pure function, so what counts as "closed" is a table;
  * the sweep against a real PostgreSQL (CONTROL_PLANE_TEST_DATABASE_URL, whose name must say it is for tests; skipped
    without one) with a fake transport that records every payload, so "claims nothing" is a fact about calls made;
  * the sweep driving the REAL scripts/trip-teardown-host.py: a stand-in `ssh` on PATH runs it, and stand-in `docker`,
    `hermes` and `launchctl` commands are the only other things on the host's PATH. `docker exec ... psql` speaks to the
    test database, every other command is recorded, and Telegram is a loopback server. Nothing reaches a real machine.
"""
from __future__ import annotations

import contextlib
import hashlib
import http.server
import importlib.util
import io
import json
import logging
import os
import secrets
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

import psycopg
from psycopg.rows import dict_row

from control_plane_worker import trip_delete as td
from control_plane_worker.companion_profile import forced_command_argv
from control_plane_worker.__main__ import build_parser, main, poll_loop, teardown_adapter
from control_plane_worker.gateway_reconcile import GatewayFacts, decide, load_facts
from control_plane_worker.provisioner import ProvisionerWorker
from control_plane_worker.transformer import derive_trip_slug

from tests.support.host_codes import exception_classes, host_codes
from tests.support.test_database import test_database_url
from tests.test_routing import _REQUIRED_BASE
from tests.test_provisioner import (
    JAPAN_INTAKE,
    FakeDeployAdapter,
    run_test_migrations,
    setup_fixture,
    teardown_fixture,
)

DB_URL = test_database_url()
SKIP = not DB_URL
ROOT = Path(__file__).resolve().parents[3]
HOST_SCRIPT = ROOT / "scripts" / "trip-teardown-host.py"

RID = "tdr_0123456789abcdef"


def _teardown_module():
    """scripts/trip_teardown.py, so the names and result words the worker accepts cannot drift from the ones it prints."""
    spec = importlib.util.spec_from_file_location("trip_teardown_for_the_worker_test", ROOT / "scripts" / "trip_teardown.py")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


def _rollout_module():
    spec = importlib.util.spec_from_file_location("trip_rollout_for_the_worker_test", ROOT / "scripts" / "trip-rollout.py")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


def step(name: str, result: str = "done", code: str | None = None, **counts: int) -> dict:
    out = {"name": name, "result": result, "counts": counts, "at": "2026-12-29T10:00:00+00:00"}
    if code:
        out["code"] = code
    return out


def full_steps(*given: dict) -> list:
    """Every step of a close, once, in the host's order; an entry in `given` replaces the plain one of its name."""
    by_name = {entry["name"]: entry for entry in given}
    return [by_name.get(name) or step(name, "nothing to do") for name in td.STEP_NAMES]


def closed_answer(request_id: str, steps: list | None = None) -> tuple[int, bytes]:
    body = {"ok": True, "request_id": request_id, "phase": "close",
            "steps": steps if steps is not None else full_steps(step("database")), "failed_step": None}
    return 0, (json.dumps(body) + "\n").encode()


def failed_answer(request_id: str, steps: list, failed_step: str) -> tuple[int, bytes]:
    body = {"ok": False, "request_id": request_id, "phase": "close", "steps": steps, "failed_step": failed_step}
    return 1, (json.dumps(body) + "\n").encode()


def refused_answer(reason: str) -> tuple[int, bytes]:
    return 2, (json.dumps({"ok": False, "error": "refused", "reason": reason}) + "\n").encode()


class FakeTransport:
    """Records every payload. `answers` are used in order, the last one for ever; a callable is asked with the request."""

    def __init__(self, *answers) -> None:
        self.answers = list(answers)
        self.sent: list[dict] = []

    def __call__(self, payload: bytes):
        request = json.loads(payload)
        self.sent.append(request)
        answer = self.answers.pop(0) if len(self.answers) > 1 else (self.answers[0] if self.answers else None)
        if answer is None:
            return closed_answer(request["request_id"])
        if callable(answer):
            return answer(request)
        return answer


# ── what the forced command said ──────────────────────────────────────────────

class ParseAnswer(unittest.TestCase):
    def parse(self, status, body):
        raw = body if isinstance(body, bytes) else json.dumps(body).encode()
        return td.parse_answer(status, raw, RID)

    def full(self, **over):
        return {"ok": True, "request_id": RID, "phase": "close", "steps": full_steps(step("database")), "failed_step": None, **over}

    def test_closed_is_exit_0_ok_no_failed_step_and_nothing_failed(self):
        answer = self.parse(0, self.full())
        self.assertEqual((answer.outcome, answer.failed_step, answer.code), ("closed", None, None))
        self.assertEqual([s["name"] for s in answer.steps], list(td.STEP_NAMES))

    def test_closed_needs_every_step_of_the_close_once_in_the_hosts_order(self):
        whole = full_steps()
        cases = {
            "one step only": [step("database")],
            "one step three times": [step("group notice", "nothing to do")] * 3,
            "one missing": whole[:-1],
            "one twice and one missing": whole[:-1] + [whole[0]],
            "one twice on top": whole + [whole[-1]],
            "out of order": [whole[1], whole[0], *whole[2:]],
        }
        for name, steps in cases.items():
            with self.subTest(name):
                answer = self.parse(0, self.full(steps=steps))
                self.assertEqual((answer.outcome, answer.code, answer.permanent), ("failed", "unreadable_answer", False))
        without = self.full()
        del without["failed_step"]
        self.assertNotEqual(self.parse(0, without).outcome, "closed", "an answer that does not say whether a step failed")

    def test_only_a_code_the_host_can_send_is_kept_and_any_other_is_one_fixed_word(self):
        for sent in ("Dana", "9725551234567", "exception:Dana", "Alsace_Christmas", "exception:"):
            with self.subTest(sent):
                refused = self.parse(2, {"ok": False, "error": "refused", "reason": sent})
                self.assertEqual((refused.outcome, refused.code, refused.permanent), ("refused", "unrecognised", False))
                early = self.parse(1, {"ok": False, "error": "failed", "code": sent})
                self.assertEqual(early.code, "unrecognised")
                failed = self.parse(1, self.full(ok=False, failed_step="database", steps=[step("database", "failed", sent)]))
                self.assertEqual((failed.code, failed.steps[0]["code"]), ("unrecognised", "unrecognised"))
                self.assertNotIn(sent, repr(refused) + repr(early) + repr(failed))
        for sent in ("request_not_valid", "exception:RuntimeError", "exception:CalledProcessError", "no_token_file",
                     "host_probe_failed", "infra_not_gone", "exception"):
            with self.subTest(sent):
                self.assertEqual(self.parse(2, {"ok": False, "error": "refused", "reason": sent}).code, sent)

    def test_the_known_codes_are_the_ones_the_hosts_own_source_sends(self):
        found, unread = host_codes(ROOT / "scripts" / "trip-teardown-host.py", ROOT / "scripts" / "trip_teardown.py")
        self.assertEqual(unread, [], "a code made in a way this test cannot read: give it a literal, or teach the test")
        self.assertEqual(sorted(found - td.HOST_CODES), [], "the host sends these and the worker would store them as unrecognised")
        self.assertEqual(sorted(td.HOST_CODES - found), [], "the worker lists codes the host does not send")

    def test_a_refusal_no_later_run_can_change_is_permanent(self):
        permanent = {"trip_not_marked", "not_owner", "not_confirmed", "trip_mismatch", "profile_protected", "slug_taken",
                     "unsafe_profile", "unsafe_slug", "unsafe_trip_id"}
        self.assertEqual(sorted(permanent - td.HOST_CODES), [])
        for reason in sorted(td.HOST_CODES):
            with self.subTest(reason):
                answered = self.parse(2, {"ok": False, "error": "refused", "reason": reason})
                self.assertEqual((answered.code, answered.permanent), (reason, reason in permanent))

    def test_anything_short_of_that_is_not_closed(self):
        cases = {
            "ok with exit 1": (1, self.full()),
            "exit 0 without ok": (0, self.full(ok=False)),
            "a failed step named": (0, self.full(failed_step="database")),
            "a failed entry": (0, self.full(steps=[step("database", "failed", "exception:X")])),
            "no steps at all": (0, self.full(steps=[])),
            "another request's answer": (0, self.full(request_id="tdr_ffffffffffffffff")),
            "another phase": (0, self.full(phase="purge")),
            "a step this worker does not know": (0, self.full(steps=[step("purge everything")])),
            "a result word it does not know": (0, self.full(steps=[step("database", "skipped")])),
            "not an object": (0, ["ok"]),
            "junk": (0, b"Warning: something\n"),
            "nothing": (0, b""),
            "ssh could not connect": (255, b""),
        }
        for name, (status, body) in cases.items():
            with self.subTest(name):
                self.assertNotEqual(self.parse(status, body).outcome, "closed")

    def test_the_three_answers_and_no_answer(self):
        failed = self.parse(1, self.full(ok=False, failed_step="database", steps=[step("database", "failed", "exception:RuntimeError")]))
        self.assertEqual((failed.outcome, failed.failed_step, failed.code, len(failed.steps)),
                         ("failed", "database", "exception:RuntimeError", 1))
        early = self.parse(1, {"ok": False, "error": "failed", "code": "exception:OSError"})
        self.assertEqual((early.outcome, early.code, early.steps), ("failed", "exception:OSError", []))
        refused = self.parse(2, {"ok": False, "error": "refused", "reason": "already_running"})
        self.assertEqual((refused.outcome, refused.code, refused.steps), ("refused", "already_running", []))
        for status, body in ((255, b""), (0, b"junk"), (2, {"ok": False, "error": "refused", "reason": None})):
            with self.subTest(status=status):
                self.assertEqual(self.parse(status, body).outcome, "unreachable")

    def test_only_the_last_line_counts(self):
        raw = b"noise\n" + json.dumps(self.full()).encode() + b"\n\n"
        self.assertEqual(self.parse(0, raw).outcome, "closed")

    def test_what_is_stored_is_names_results_integer_counts_times_and_codes_only(self):
        dirty = {"name": "database", "result": "done", "at": "2026-12-29T10:00:00+00:00", "code": "send failed: -1001",
                 "counts": {"bindings": 2, "slug": "japan-2026", "Bad Key": 1, "flag": True}, "slug": "japan-2026"}
        stored, = self.parse(0, self.full(steps=[dirty])).steps
        self.assertEqual(stored, {"name": "database", "result": "done", "at": "2026-12-29T10:00:00+00:00", "counts": {"bindings": 2},
                                  "code": "unrecognised"})

    def test_permanent_is_every_failed_step_saying_so(self):
        only = [step("backup", "failed", "slug_taken"), step("database"), step("profile", "failed", "slug_taken")]
        self.assertTrue(self.parse(1, self.full(ok=False, failed_step="backup", steps=only)).permanent)
        mixed = [step("backup", "failed", "slug_taken"), step("database", "failed", "exception:RuntimeError")]
        self.assertFalse(self.parse(1, self.full(ok=False, failed_step="backup", steps=mixed)).permanent)
        self.assertTrue(self.parse(2, {"ok": False, "error": "refused", "reason": "profile_protected"}).permanent)
        self.assertFalse(self.parse(2, {"ok": False, "error": "refused", "reason": "already_running"}).permanent)

    def test_every_exception_class_the_host_can_name_is_known(self):
        sources = [ROOT / "scripts" / name for name in ("trip-teardown-host.py", "trip_teardown.py", "trip_container_client.py")]
        sources += sorted((ROOT / "provisioning").glob("*.py"))
        sources += sorted((ROOT / "control-plane" / "worker" / "control_plane_worker").glob("*.py"))
        names = exception_classes(*sources)
        self.assertIn("ProvisioningError", names)
        self.assertEqual(sorted(n for n in names if not td.known_code(f"exception:{n}")), [])

    def test_the_step_names_and_result_words_are_the_teardowns_own(self):
        module = _teardown_module()
        self.assertEqual(td.STEP_NAMES, tuple(s.name for s in module.STEPS))
        self.assertEqual(td.RESULTS, (module.DONE, module.NOTHING, module.FAILED))


# ── how the host is reached ───────────────────────────────────────────────────

class TheSshTransport(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="trip-delete-settings-"))
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        (self.tmp / "key").write_text("k")
        (self.tmp / "key").chmod(0o600)
        (self.tmp / "known").write_text("h")
        self.settings = {"TRIP_TEARDOWN_SSH_HOST": "host.invalid", "TRIP_TEARDOWN_SSH_USER": "remover",
                         "TRIP_TEARDOWN_SSH_KEY": str(self.tmp / "key"), "TRIP_TEARDOWN_SSH_KNOWN_HOSTS": str(self.tmp / "known")}

    def test_all_unset_is_off_and_there_is_no_default_host(self):
        self.assertIsNone(td.transport_from_settings({name: "" for name in self.settings}))
        sweep = td.TripDeleteSweep("postgresql://unused.invalid/x_test", None)
        self.assertFalse(sweep.enabled)
        self.assertIn("OFF", sweep.describe())
        self.assertIn("TRIP_TEARDOWN_SSH_HOST", sweep.describe())
        with mock.patch.object(psycopg, "connect", side_effect=AssertionError("an unconfigured sweep opened a connection")):
            self.assertIsNone(sweep.maybe_run())

    def test_half_set_refuses_at_start_and_names_what_is_missing_never_a_value(self):
        with self.assertRaises(ValueError) as ctx:
            td.transport_from_settings({**self.settings, "TRIP_TEARDOWN_SSH_KNOWN_HOSTS": ""})
        self.assertIn("TRIP_TEARDOWN_SSH_KNOWN_HOSTS", str(ctx.exception))
        self.assertNotIn("host.invalid", str(ctx.exception))

    def test_a_key_or_pin_that_is_not_a_file_refuses_at_start(self):
        for name in ("TRIP_TEARDOWN_SSH_KEY", "TRIP_TEARDOWN_SSH_KNOWN_HOSTS"):
            with self.subTest(name), self.assertRaises(ValueError) as ctx:
                td.transport_from_settings({**self.settings, name: str(self.tmp / "absent")})
            self.assertIn(name, str(ctx.exception))

    def test_a_host_or_user_that_ssh_would_read_as_an_option_refuses_at_start(self):
        for name in ("TRIP_TEARDOWN_SSH_HOST", "TRIP_TEARDOWN_SSH_USER"):
            with self.subTest(name), self.assertRaises(ValueError) as ctx:
                td.transport_from_settings({**self.settings, name: "-xsentinel"})
            self.assertIn(name, str(ctx.exception))
            self.assertNotIn("xsentinel", str(ctx.exception))

    def test_it_is_the_forced_command_argv_with_a_pinned_host_and_the_request_on_stdin(self):
        send = td.transport_from_settings(self.settings)
        calls = []

        def fake_run(argv, **kwargs):
            calls.append((argv, kwargs))
            return subprocess.CompletedProcess(argv, 0, b"{}", b"")
        with mock.patch.object(td.subprocess, "run", fake_run):
            self.assertEqual(send(b'{"a":1}'), (0, b"{}"))
        (argv, kwargs), = calls
        self.assertEqual(argv[0], "ssh")
        self.assertEqual(argv[-1], "remover@host.invalid", "nothing follows the destination: the forced command decides")
        self.assertIn("StrictHostKeyChecking=yes", argv)
        self.assertNotIn("StrictHostKeyChecking=accept-new", argv)
        self.assertEqual(kwargs["input"], b'{"a":1}')
        self.assertGreater(kwargs["timeout"], 3600, "the host may wait an hour for the interviewer")

    def argv(self) -> list:
        send = td.transport_from_settings(self.settings)
        calls = []
        with mock.patch.object(td.subprocess, "run",
                               lambda argv, **_k: calls.append(argv) or subprocess.CompletedProcess(argv, 0, b"", b"")):
            send(b"{}")
        return calls[0]

    @unittest.skipUnless(shutil.which("ssh"), "needs the ssh client")
    def test_a_dead_link_ends_in_minutes_and_the_machines_own_ssh_settings_are_not_read(self):
        argv = self.argv()
        self.assertEqual(argv[1:3], ["-F", "none"], "no configuration file, the machine's or the user's")
        self.assertEqual(argv[-1], "remover@host.invalid")
        effective = subprocess.run([argv[0], "-G", *argv[1:]], capture_output=True, text=True, timeout=30)
        self.assertEqual(effective.returncode, 0, effective.stderr)
        seen = dict(line.split(" ", 1) for line in effective.stdout.splitlines() if " " in line)
        self.assertEqual((seen["serveraliveinterval"], seen["serveralivecountmax"]), ("30", "6"), "three minutes")
        self.assertEqual(seen["userknownhostsfile"], str(self.tmp / "known"), "the pin")
        self.assertEqual(seen["globalknownhostsfile"], "/dev/null", "and no other")
        self.assertIn(seen["stricthostkeychecking"], ("true", "yes"))

    def test_the_other_forced_command_channels_are_as_they_were(self):
        argv = forced_command_argv("h", "u", "/k", 22, "/kh")
        self.assertEqual(argv, ["ssh", "-i", "/k", "-p", "22", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10",
                                "-o", "IdentitiesOnly=yes", "-o", "UserKnownHostsFile=/kh", "-o", "StrictHostKeyChecking=yes", "u@h"])

    def test_a_key_that_others_on_the_machine_can_read_refuses_at_start_naming_only_the_variable(self):
        key = self.tmp / "key"
        for mode in (0o640, 0o604, 0o644, 0o660, 0o601):
            with self.subTest(mode=oct(mode)):
                key.chmod(mode)
                with self.assertRaises(ValueError) as ctx:
                    td.transport_from_settings(self.settings)
                self.assertIn("TRIP_TEARDOWN_SSH_KEY", str(ctx.exception))
                self.assertNotIn(str(self.tmp), str(ctx.exception))
        for mode in (0o600, 0o400):
            with self.subTest(mode=oct(mode)):
                key.chmod(mode)
                self.assertIsNotNone(td.transport_from_settings(self.settings))

    def test_a_timeout_and_a_missing_ssh_are_unreachable_not_a_crash(self):
        send = td.transport_from_settings(self.settings)
        for error in (subprocess.TimeoutExpired("ssh", 1), OSError("no ssh")):
            with mock.patch.object(td.subprocess, "run", side_effect=error), self.assertRaises(td.TeardownUnreachable):
                send(b"{}")

    def test_the_command_line_takes_the_four_settings_from_the_environment(self):
        with mock.patch.dict(os.environ, self.settings):
            args = build_parser().parse_args(["provision"])
        self.assertIsNotNone(teardown_adapter(args))
        with mock.patch.dict(os.environ, {name: "" for name in self.settings}):
            self.assertIsNone(teardown_adapter(build_parser().parse_args(["provision"])))


class ThePollLoop(unittest.TestCase):
    def run_loop(self, sweep, *, found=False):
        calls = []

        class Worker:
            def run_once(self):
                calls.append("run_once")
                return found

        class Quiet:
            def maybe_run(self, **_k):
                return None
        stop = iter([False, False, True, True, True, True])
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            poll_loop(Worker(), Quiet(), 0, lambda: next(stop, True), sleep=lambda _s: None, delete_sweep=sweep)
        return calls, out.getvalue()

    def test_the_sweep_runs_only_on_an_idle_poll_and_its_failure_is_its_own(self):
        ran = []

        class Sweep:
            def maybe_run(self, **_k):
                ran.append(1)
                raise RuntimeError("postgresql://user:secret@host/db")
        _calls, printed = self.run_loop(Sweep())
        self.assertTrue(ran)
        self.assertIn("provisioner.trip_delete_failed", printed)
        self.assertNotIn("secret", printed)
        ran.clear()
        self.run_loop(Sweep(), found=True)
        self.assertEqual(ran, [], "a poll that found a build does not also delete")


class TheWorkerStarts(unittest.TestCase):
    """`main(["provision"])` up to the loop, which is replaced: the sweep it builds has to be the one the loop is given."""

    def start(self, teardown: dict[str, str]):
        out = io.StringIO()
        with tempfile.TemporaryDirectory() as tmp:
            secret, key, pin = Path(tmp) / "db", Path(tmp) / "key", Path(tmp) / "known_hosts"
            for path in (secret, key, pin):
                path.write_text("postgres://unused.invalid/none")
                path.chmod(0o600)
            env = {**_REQUIRED_BASE, "TRIP_ROUTING": "wildcard", "CONTROL_PLANE_DATABASE_URL_FILE": str(secret),
                   "CONTROL_PLANE_OPERATOR_CHAT_ID": "900000001",
                   **{name: value.format(key=key, pin=pin) for name, value in teardown.items()}}
            with mock.patch.dict(os.environ, env, clear=True), \
                    mock.patch("control_plane_worker.compute.LxcProvisionAdapter", mock.Mock()), \
                    mock.patch("control_plane_worker.mcp_bridge.ShellMcpBridgeAdapter", mock.Mock()), \
                    mock.patch("control_plane_worker.__main__.poll_loop") as loop, mock.patch("signal.signal"), \
                    contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
                try:
                    code = main(["provision"])
                except SystemExit as exc:
                    code = exc.code
        return code, out.getvalue(), loop

    CONFIGURED = {"TRIP_TEARDOWN_SSH_HOST": "teardown.invalid", "TRIP_TEARDOWN_SSH_USER": "teardown",
                  "TRIP_TEARDOWN_SSH_KEY": "{key}", "TRIP_TEARDOWN_SSH_KNOWN_HOSTS": "{pin}"}

    def test_a_configured_worker_hands_the_loop_a_sweep_that_is_on(self):
        code, printed, loop = self.start(self.CONFIGURED)
        self.assertEqual(code, 0, printed)
        sweep = loop.call_args.kwargs.get("delete_sweep")
        self.assertIsInstance(sweep, td.TripDeleteSweep)
        self.assertTrue(sweep.enabled)
        self.assertEqual(sweep._operator_chat_id, "900000001")
        self.assertIn("trip deletion: ON", printed)

    def test_an_unconfigured_worker_says_at_start_that_it_is_off(self):
        code, printed, loop = self.start({})
        self.assertEqual(code, 0, printed)
        sweep = loop.call_args.kwargs.get("delete_sweep")
        self.assertIsInstance(sweep, td.TripDeleteSweep)
        self.assertFalse(sweep.enabled)
        self.assertIn("trip deletion: OFF", printed)

    def test_a_half_configured_worker_does_not_start(self):
        code, printed, loop = self.start({"TRIP_TEARDOWN_SSH_HOST": "teardown.invalid"})
        self.assertNotEqual(code, 0)
        loop.assert_not_called()
        self.assertIn("TRIP_TEARDOWN_SSH_KNOWN_HOSTS", printed)
        self.assertNotIn("teardown.invalid", printed)


class TheLeaseRenewal(unittest.TestCase):
    def test_a_database_error_does_not_end_the_renewal(self):
        """A beat that fails is followed by another: a lease that stopped being renewed over one hiccup would stop the
        host in the middle of a removal."""
        beats, renewed = [], threading.Event()

        class Connection:
            def __enter__(self):
                return self

            def __exit__(self, *_exc):
                return False

            def execute(self, *_args):
                renewed.set()
                return mock.Mock(rowcount=1)

        def connect(*_args, **_kwargs):
            beats.append(1)
            if len(beats) == 1:
                raise psycopg.OperationalError("the database went away")
            return Connection()

        with mock.patch.object(td.psycopg, "connect", connect), self.assertLogs("control_plane_worker", level="WARNING") as logs:
            with td._Lease("postgres://unused.invalid/none", "tdr_abcdefgh12345678", "tripdel_x", 5, 0.01):
                self.assertTrue(renewed.wait(5), "no renewal after the failed beat")
        self.assertTrue(any("lease_renewal_failed" in line for line in logs.output), logs.output)


class TheGatewayDecision(unittest.TestCase):
    """A trip marked for deletion is not one whose companion is started, whatever else says so."""

    def test_a_marked_trip_is_stopped_at_once(self):
        now = __import__("datetime").datetime(2026, 12, 29, tzinfo=__import__("datetime").timezone.utc)
        for extra in (dict(is_current=True), dict(pin="on"), dict(warm_at=now), dict(asked_at=now), dict(last_activity_at=now)):
            facts = GatewayFacts(profile="p1", kind="companion", trip_id="trip_x", slug="s", deleting=True, **extra)
            decision = decide(facts, now)
            self.assertEqual((decision.desired, decision.reason, decision.needs_confirmation), ("stopped", "TEARDOWN", False), extra)

    def test_the_interviewer_is_never_stopped_by_it_and_retired_still_speaks_first(self):
        now = __import__("datetime").datetime(2026, 12, 29, tzinfo=__import__("datetime").timezone.utc)
        self.assertEqual(decide(GatewayFacts(profile="i", kind="interviewer", deleting=True), now).desired, "running")
        self.assertEqual(decide(GatewayFacts(profile="p", kind="companion", deleting=True, retired=True), now).reason, "RETIRED")


# ── against a real database ───────────────────────────────────────────────────

def hex_id(prefix: str) -> str:
    return f"{prefix}_{secrets.token_hex(8)}"


class DbCase(unittest.TestCase):
    OPERATOR = "900000001"

    @classmethod
    def setUpClass(cls) -> None:
        run_test_migrations()
        cls.conn = psycopg.connect(DB_URL, row_factory=dict_row, autocommit=True)

    @classmethod
    def tearDownClass(cls) -> None:
        cls.conn.close()

    def setUp(self) -> None:
        # The request table is the queue: a row another test left would be claimed instead of this test's.
        self.conn.execute("TRUNCATE control_plane.trip_deletion_requests")
        self.made: list[dict] = []
        self.addCleanup(self._remove_made)

    def _remove_made(self) -> None:
        self.conn.execute("TRUNCATE control_plane.trip_deletion_requests")
        # A rollout row is never deleted (a trigger refuses it); this is this suite's own database.
        self.conn.execute("TRUNCATE control_plane.trip_rollouts")
        for trip in self.made:
            trip_id, user_id = trip["trip_id"], trip["user_id"]
            for table in ("notification_outbox", "telegram_chat_bindings", "telegram_group_binding_tokens"):
                self.conn.execute(f"DELETE FROM control_plane.{table} WHERE trip_id = %s", (trip_id,))
            self.conn.execute("DELETE FROM control_plane.plan_approvals WHERE plan_id IN "
                              "(SELECT id FROM control_plane.plans WHERE trip_id = %s)", (trip_id,))
            for table in ("jobs", "plans", "intake_sessions", "interview_enrollments", "intake_versions", "trip_memberships"):
                self.conn.execute(f"DELETE FROM control_plane.{table} WHERE trip_id = %s", (trip_id,))
            self.conn.execute("DELETE FROM control_plane.companion_gateways WHERE trip_id = %s", (trip_id,))
            self.conn.execute("DELETE FROM control_plane.trips WHERE id = %s", (trip_id,))
            if trip.get("release_id"):
                self.conn.execute("DELETE FROM control_plane.releases WHERE id = %s", (trip["release_id"],))
            self.conn.execute("DELETE FROM control_plane.user_identities WHERE user_id = %s", (user_id,))
            self.conn.execute("DELETE FROM control_plane.users WHERE id = %s", (user_id,))

    def interview_in(self, trip: dict, chat_id: str) -> None:
        """A confirmed interview held in `chat_id`."""
        enrollment_id = hex_id("enrol")
        self.conn.execute(
            "INSERT INTO control_plane.interview_enrollments(id, trip_id, user_id, token_digest, state, expires_at, consumed_at) "
            "VALUES (%s, %s, %s, %s, 'consumed', now() + interval '1 day', now())",
            (enrollment_id, trip["trip_id"], trip["user_id"], "sha256:" + secrets.token_hex(32)))
        self.conn.execute(
            "INSERT INTO control_plane.intake_sessions(id, trip_id, user_id, enrollment_id, state, telegram_chat_id) "
            "VALUES (%s, %s, %s, %s, 'confirmed', %s)",
            (hex_id("sess"), trip["trip_id"], trip["user_id"], enrollment_id, chat_id))

    def make_trip(self, *, choice="remove_all", slug=None, lifecycle="ready_private", telegram="", marked=True,
                  state="requested", request=True) -> dict:
        user_id, trip_id, request_id = hex_id("user"), hex_id("trip"), hex_id("tdr")
        slug = slug or f"sweep-{secrets.token_hex(6)}"
        self.conn.execute("INSERT INTO control_plane.users(id, status, display_name) VALUES (%s, 'active', 'Owner')", (user_id,))
        self.conn.execute(
            "INSERT INTO control_plane.trips(id, slug, lifecycle_state, title, deletion_requested_at) "
            "VALUES (%s, %s, %s, 'Alsace Christmas', CASE WHEN %s THEN now() END)", (trip_id, slug, lifecycle, marked))
        self.conn.execute(
            "INSERT INTO control_plane.trip_memberships(id, trip_id, user_id, role, status, dashboard_access) "
            "VALUES (%s, %s, %s, 'owner', 'active', true)", (hex_id("memb"), trip_id, user_id))
        if telegram:
            digest = "sha256:" + hashlib.sha256(telegram.encode()).hexdigest()
            self.conn.execute(
                "INSERT INTO control_plane.user_identities(id, user_id, provider, provider_subject_digest, provider_subject_id, verified_at) "
                "VALUES (%s, %s, 'telegram', %s, %s, now())", (hex_id("idnt"), user_id, digest, telegram))
        if request:
            self.conn.execute(
                "INSERT INTO control_plane.trip_deletion_requests(id, trip_id, choice, requested_by, sign_in_method, running_now, state) "
                "VALUES (%s, %s, %s, %s, 'password', false, %s)", (request_id, trip_id, choice, user_id, state))
        trip = {"trip_id": trip_id, "user_id": user_id, "request_id": request_id, "slug": slug}
        self.made.append(trip)
        return trip

    def row(self, trip) -> dict:
        return self.conn.execute(
            "SELECT *, lease_expires_at > now() AS lease_live FROM control_plane.trip_deletion_requests WHERE id = %s",
            (trip["request_id"],)).fetchone()

    def due_now(self, trip) -> None:
        self.conn.execute("UPDATE control_plane.trip_deletion_requests SET next_attempt_at = now() - interval '1 second' "
                          "WHERE id = %s", (trip["request_id"],))

    def notices(self, trip) -> list[dict]:
        return self.conn.execute(
            "SELECT notification_type, recipient, payload, state FROM control_plane.notification_outbox WHERE trip_id = %s "
            "ORDER BY notification_type", (trip["trip_id"],)).fetchall()

    def sweep(self, transport, **kwargs) -> "td.TripDeleteSweep":
        kwargs.setdefault("operator_chat_id", self.OPERATOR)
        return td.TripDeleteSweep(DB_URL, transport, **kwargs)


@unittest.skipIf(SKIP, "CONTROL_PLANE_TEST_DATABASE_URL not set")
class ClaimAndClose(DbCase):
    def test_with_no_request_the_sweep_does_nothing(self):
        self.make_trip(request=False, marked=False)
        transport = FakeTransport()
        self.assertIsNone(self.sweep(transport).maybe_run())
        self.assertEqual(transport.sent, [])

    def test_a_request_is_claimed_run_with_exactly_three_strings_and_closed(self):
        trip = self.make_trip()
        seen = {}

        def during(request):
            seen.update(self.row(trip))
            return closed_answer(request["request_id"])
        transport = FakeTransport(during)
        result = self.sweep(transport).maybe_run()
        self.assertEqual(result["outcome"], "closed")
        self.assertEqual(transport.sent, [{"request_id": trip["request_id"], "trip_id": trip["trip_id"], "phase": "close"}])
        # While the command ran the row said what the host requires, COMMITTED (this is another connection).
        self.assertEqual((seen["state"], seen["lease_live"], seen["attempts"]), ("closing", True, 1))
        self.assertTrue(seen["lease_owner"])
        row = self.row(trip)
        self.assertEqual((row["state"], row["lease_owner"], row["lease_expires_at"], row["next_attempt_at"]), ("closed", None, None, None))
        self.assertIsNotNone(row["closed_at"])
        self.assertEqual((row["purge_after"] - row["closed_at"]).total_seconds(), 7 * 24 * 3600)
        self.assertEqual([s["name"] for s in row["steps"]], list(td.STEP_NAMES))
        audit = self.conn.execute(
            "SELECT evidence FROM control_plane.audit_events WHERE target_ref = %s AND action = 'trip.deletion_closed'",
            (trip["trip_id"],)).fetchall()
        self.assertEqual(audit, [{"evidence": {"request": trip["request_id"], "choice": "remove_all"}}])
        self.assertEqual(self.notices(trip), [], "a close that worked tells nobody here: the group line is the host's")
        self.assertIsNone(self.sweep(transport).maybe_run(), "a closed request is not claimed again")

    def test_a_delete_draft_request_is_run_too(self):
        trip = self.make_trip(choice="delete_draft", lifecycle="draft")
        self.sweep(FakeTransport()).maybe_run()
        self.assertEqual(self.row(trip)["state"], "closed")

    def test_keep_memories_and_restore_are_not_this_slices(self):
        rows = [self.make_trip(choice=c) for c in ("archive", "restore")]
        rows.append(self.make_trip(state="held"))
        transport = FakeTransport()
        self.assertIsNone(self.sweep(transport).maybe_run())
        self.assertEqual(transport.sent, [])
        self.assertEqual([(self.row(t)["state"], self.row(t)["attempts"], self.row(t)["lease_owner"]) for t in rows],
                         [("requested", 0, None), ("requested", 0, None), ("held", 0, None)])

    def test_steps_are_appended_run_after_run_never_replaced(self):
        trip = self.make_trip()
        first = failed_answer(trip["request_id"], [step("group notice", sent=2, groups=2, failed=0),
                                                   step("database", "failed", "exception:RuntimeError")], "database")
        whole = full_steps(step("group notice", "nothing to do", already_sent=1), step("database"))
        second = closed_answer(trip["request_id"], whole)
        sweep = self.sweep(FakeTransport(first, second))
        sweep.maybe_run()
        self.due_now(trip)
        sweep.maybe_run()
        self.assertEqual([(s["name"], s["result"]) for s in self.row(trip)["steps"]],
                         [("group notice", "done"), ("database", "failed")] + [(s["name"], s["result"]) for s in whole])
        self.assertEqual(self.row(trip)["state"], "closed")


@unittest.skipIf(SKIP, "CONTROL_PLANE_TEST_DATABASE_URL not set")
class RetriesAndGivingUp(DbCase):
    def infra_fails(self, trip):
        return failed_answer(trip["request_id"], [step("infra", "failed", "infra_not_gone")], "infra")

    def test_a_failed_run_waits_longer_each_time(self):
        trip = self.make_trip()
        transport = FakeTransport(self.infra_fails(trip))
        sweep = self.sweep(transport)
        waits = []
        for _ in range(3):
            self.assertEqual(sweep.maybe_run()["outcome"], "retry")
            row = self.conn.execute(
                "SELECT state, lease_owner, extract(epoch FROM next_attempt_at - now())/60 AS minutes "
                "FROM control_plane.trip_deletion_requests WHERE id = %s", (trip["request_id"],)).fetchone()
            self.assertEqual((row["state"], row["lease_owner"]), ("closing", None))
            waits.append(round(float(row["minutes"])))
            self.assertIsNone(sweep.maybe_run(), "not before it is due")
            self.due_now(trip)
        self.assertEqual(waits, [5, 10, 20])
        self.assertEqual(len(transport.sent), 3)
        self.assertEqual(self.notices(trip), [])

    def test_the_wait_is_capped(self):
        self.assertEqual([td.backoff_minutes(n) for n in (1, 2, 3, 4, 5, 6, 20)], [5, 10, 20, 40, 60, 60, 60])

    def test_after_the_last_attempt_it_is_close_failed_with_one_notice_to_each_and_never_again(self):
        trip = self.make_trip(telegram="555000111")
        transport = FakeTransport(self.infra_fails(trip))
        sweep = self.sweep(transport, max_attempts=3)
        outcomes = []
        for _ in range(5):
            result = sweep.maybe_run()
            outcomes.append(result and result["outcome"])
            if outcomes[-1] == "gave_up":
                self.assertIsNone(self.row(trip)["next_attempt_at"], "nothing is scheduled once it is given up")
            self.due_now(trip)
        self.assertEqual(outcomes, ["retry", "retry", "gave_up", None, None])
        self.assertEqual(len(transport.sent), 3)
        row = self.row(trip)
        self.assertEqual((row["state"], row["lease_owner"]), ("close_failed", None))
        self.assertIsNone(row["closed_at"])
        operator, owner = self.notices(trip)
        self.assertEqual((operator["notification_type"], operator["recipient"], operator["state"]),
                         ("operator_trip_deletion_failed", self.OPERATOR, "pending"))
        self.assertEqual(operator["payload"], {"trip_id": trip["trip_id"], "request_id": trip["request_id"],
                                               "failed_step": "infra", "safe_error_code": "infra_not_gone"})
        self.assertEqual((owner["notification_type"], owner["recipient"]), ("trip_deletion_failed", "555000111"))
        self.assertEqual(owner["payload"], {"trip_title": "Alsace Christmas"})

    def test_slug_taken_gives_up_at_once(self):
        trip = self.make_trip()
        steps = [step("backup", "failed", "slug_taken"), step("database"), step("profile", "failed", "slug_taken")]
        transport = FakeTransport(failed_answer(trip["request_id"], steps, "backup"))
        self.assertEqual(self.sweep(transport).maybe_run()["outcome"], "gave_up")
        self.assertEqual((self.row(trip)["state"], self.row(trip)["attempts"], len(self.row(trip)["steps"])), ("close_failed", 1, 3))

    def test_a_refusal_no_later_run_can_change_gives_up_at_the_first_one(self):
        for reason in ("trip_not_marked", "not_owner", "not_confirmed"):
            with self.subTest(reason):
                self.conn.execute("TRUNCATE control_plane.trip_deletion_requests")
                trip = self.make_trip()
                transport = FakeTransport(refused_answer(reason))
                self.assertEqual(self.sweep(transport).maybe_run()["outcome"], "gave_up")
                row = self.row(trip)
                self.assertEqual((row["state"], row["attempts"], row["next_attempt_at"], len(transport.sent)),
                                 ("close_failed", 1, None, 1))

    def test_a_requester_the_host_says_is_not_the_owner_is_sent_nothing_and_the_operator_is_told(self):
        trip = self.make_trip(telegram="555000111")
        with self.assertLogs("control_plane_worker", level="WARNING") as logs:
            self.assertEqual(self.sweep(FakeTransport(refused_answer("not_owner"))).maybe_run()["outcome"], "gave_up")
        (operator,) = self.notices(trip)
        self.assertEqual((operator["notification_type"], operator["recipient"]), ("operator_trip_deletion_failed", self.OPERATOR))
        self.assertEqual(operator["payload"]["safe_error_code"], "not_owner")
        self.assertNotIn("Alsace Christmas", repr(self.notices(trip)))
        self.assertTrue(any("owner_not_told" in line for line in logs.output), logs.output)

    def test_a_word_the_host_never_sends_reaches_neither_the_row_nor_the_notice(self):
        trip = self.make_trip(telegram="555000111")
        self.sweep(FakeTransport(refused_answer("9725551234567")), max_attempts=1).maybe_run()
        operator = self.notices(trip)[0]
        self.assertEqual(operator["payload"]["safe_error_code"], "unrecognised")
        self.assertNotIn("9725551234567", repr(self.row(trip)) + repr(self.notices(trip)))

    def test_a_host_that_is_busy_or_unreachable_is_retried_and_bounded(self):
        def unreachable(_request):
            raise td.TeardownUnreachable("timed out")
        for name, answer in (("already_running", refused_answer("already_running")), ("ssh", (255, b"")), ("raised", unreachable)):
            with self.subTest(name):
                self.conn.execute("TRUNCATE control_plane.trip_deletion_requests")
                trip = self.make_trip()
                sweep = self.sweep(FakeTransport(answer), max_attempts=2)
                self.assertEqual(sweep.maybe_run()["outcome"], "retry")
                self.due_now(trip)
                self.assertEqual(sweep.maybe_run()["outcome"], "gave_up")
                self.assertEqual(self.row(trip)["state"], "close_failed")

    def test_runs_that_never_recorded_an_answer_are_counted_and_end_without_another_run(self):
        trip = self.make_trip()
        self.conn.execute("UPDATE control_plane.trip_deletion_requests SET state = 'closing', attempts = 8, lease_owner = 'dead', "
                          "lease_expires_at = now() - interval '1 minute' WHERE id = %s", (trip["request_id"],))
        transport = FakeTransport()
        self.assertEqual(self.sweep(transport).maybe_run()["outcome"], "gave_up")
        self.assertEqual(transport.sent, [])
        self.assertEqual(self.row(trip)["state"], "close_failed")
        self.assertEqual(self.notices(trip)[0]["payload"]["safe_error_code"], "attempts_exhausted")

    def test_nothing_goes_to_whatsapp(self):
        trip = self.make_trip()
        # The owner's only chat is a WhatsApp one: an interview held there.
        self.interview_in(trip, "wa_" + "a" * 32 + "@p")
        sweep = self.sweep(FakeTransport(refused_answer("profile_protected")))
        with self.assertLogs("control_plane_worker", level="WARNING") as logs:
            self.assertEqual(sweep.maybe_run()["outcome"], "gave_up")
        notices = self.notices(trip)
        self.assertEqual([n["notification_type"] for n in notices], ["operator_trip_deletion_failed"])
        self.assertTrue(any("owner_not_told" in line for line in logs.output), logs.output)

    def test_the_owner_without_a_telegram_identity_is_told_in_the_chat_the_interview_was_held_in(self):
        trip = self.make_trip()
        self.interview_in(trip, "777888999")
        self.sweep(FakeTransport(refused_answer("profile_protected"))).maybe_run()
        self.assertEqual([n["recipient"] for n in self.notices(trip)], [self.OPERATOR, "777888999"])

    def test_an_interview_somebody_else_held_is_not_the_owners_chat(self):
        trip = self.make_trip()
        other = self.make_trip(request=False, marked=False)
        self.interview_in({"trip_id": trip["trip_id"], "user_id": other["user_id"]}, "666555444")
        with self.assertLogs("control_plane_worker", level="WARNING") as logs:
            self.sweep(FakeTransport(refused_answer("profile_protected"))).maybe_run()
        self.assertEqual([n["recipient"] for n in self.notices(trip)], [self.OPERATOR])
        self.assertTrue(any("owner_not_told" in line for line in logs.output), logs.output)

    # ── a chat the owner has since unlinked or replaced is not written to ─────

    def link(self, trip: dict, chat_id: str, *, reason: str | None = None, scope: str = "trip", ago: int = 60,
             on: dict | None = None) -> None:
        """An organizer link of the owner's to `chat_id`, made on trip `on` (default: the trip itself); revoked for `reason`."""
        self.conn.execute(
            "INSERT INTO control_plane.telegram_organizer_trip_links(id, user_id, trip_id, telegram_subject_digest, "
            "verified_via, binding_scope, created_at, revoked_at, revoked_reason) VALUES (%s, %s, %s, %s, 'enrollment_redemption', "
            "%s, now() - make_interval(mins => %s + 1), CASE WHEN %s::text IS NULL THEN NULL ELSE now() - make_interval(mins => %s) END, %s)",
            (f"otl_{secrets.token_hex(16)}", trip["user_id"], (on or trip)["trip_id"],
             "sha256:" + hashlib.sha256(chat_id.encode()).hexdigest(), scope, ago, reason, ago, reason))
        self.addCleanup(self.conn.execute, "DELETE FROM control_plane.telegram_organizer_trip_links WHERE user_id = %s",
                        (trip["user_id"],))

    def told(self, trip: dict) -> list:
        self.sweep(FakeTransport(refused_answer("profile_protected"))).maybe_run()
        return [n["recipient"] for n in self.notices(trip) if n["notification_type"] == "trip_deletion_failed"]

    def test_the_interview_chat_the_owner_unlinked_or_replaced_is_skipped(self):
        for reason in ("owner_unlinked", "main_telegram_replaced"):
            with self.subTest(reason):
                self.conn.execute("TRUNCATE control_plane.trip_deletion_requests")
                trip = self.make_trip()
                self.interview_in(trip, "700000001")
                self.link(trip, "700000001", reason=reason)
                with self.assertLogs("control_plane_worker", level="WARNING") as logs:
                    self.assertEqual(self.told(trip), [])
                self.assertTrue(any("owner_not_told" in line for line in logs.output), logs.output)

    def test_an_account_wide_link_revoked_on_another_trip_closes_the_chat_for_this_one(self):
        for reason in ("owner_unlinked", "main_telegram_replaced"):
            with self.subTest(reason):
                self.conn.execute("TRUNCATE control_plane.trip_deletion_requests")
                trip = self.make_trip()
                other = self.make_trip(request=False, marked=False)
                self.interview_in(trip, "700000002")
                self.link(trip, "700000002", reason=reason, scope="account", on=other)
                self.assertEqual(self.told(trip), [])

    def test_a_chat_taken_off_this_trip_stays_off_although_another_trips_account_link_is_live(self):
        for reason in ("owner_unlinked", "main_telegram_replaced"):
            with self.subTest(reason):
                self.conn.execute("TRUNCATE control_plane.trip_deletion_requests")
                trip = self.make_trip()
                other = self.make_trip(request=False, marked=False)
                self.interview_in(trip, "700000004")
                self.link(trip, "700000004", reason=reason)
                self.link(trip, "700000004", scope="account", on=other)
                self.assertEqual(self.told(trip), [])

    def test_the_sign_up_identity_that_was_replaced_is_skipped_too(self):
        trip = self.make_trip(telegram="555000111")
        self.link(trip, "555000111", reason="main_telegram_replaced", scope="account")
        self.assertEqual(self.told(trip), [])

    def test_another_chat_of_the_owners_that_was_not_revoked_is_told_instead(self):
        trip = self.make_trip(telegram="555000111")
        self.interview_in(trip, "700000003")
        self.link(trip, "555000111", reason="main_telegram_replaced", scope="account")
        self.assertEqual(self.told(trip), ["700000003"])

    def test_a_chat_linked_again_after_an_unlink_is_told(self):
        trip = self.make_trip()
        self.interview_in(trip, "700000004")
        self.link(trip, "700000004", reason="owner_unlinked", ago=120)
        self.link(trip, "700000004")
        self.assertEqual(self.told(trip), ["700000004"])

    def test_the_links_the_close_itself_ended_do_not_silence_the_notice(self):
        # The close ends every link of the trip (`membership_ended`) before a later step can fail.
        trip = self.make_trip()
        self.interview_in(trip, "700000005")
        self.link(trip, "700000005", reason="owner_unlinked", ago=600)
        self.link(trip, "700000005", reason="membership_ended", ago=1)
        self.assertEqual(self.told(trip), ["700000005"])

    def test_an_unlink_of_one_other_trip_only_does_not_close_the_chat_for_this_one(self):
        trip = self.make_trip()
        other = self.make_trip(request=False, marked=False)
        self.interview_in(trip, "700000006")
        self.link(trip, "700000006", reason="owner_unlinked", scope="trip", on=other)
        self.assertEqual(self.told(trip), ["700000006"])

    def test_no_operator_chat_is_said_loudly_not_dropped_quietly(self):
        trip = self.make_trip()
        sweep = self.sweep(FakeTransport(refused_answer("profile_protected")), operator_chat_id="")
        with self.assertLogs("control_plane_worker", level="ERROR") as logs:
            sweep.maybe_run()
        self.assertEqual([n for n in self.notices(trip) if n["notification_type"].startswith("operator_")], [])
        self.assertTrue(any("operator_not_told" in line and trip["request_id"] in line for line in logs.output), logs.output)


@unittest.skipIf(SKIP, "CONTROL_PLANE_TEST_DATABASE_URL not set")
class Races(DbCase):
    def test_a_row_another_worker_is_claiming_is_skipped_not_waited_for(self):
        trip = self.make_trip()
        transport = FakeTransport()
        with psycopg.connect(DB_URL) as other:
            other.execute("SELECT 1 FROM control_plane.trip_deletion_requests WHERE id = %s FOR UPDATE", (trip["request_id"],))
            started = time.monotonic()
            self.assertIsNone(self.sweep(transport).maybe_run())
            self.assertLess(time.monotonic() - started, 5)
            other.rollback()
        self.assertEqual(transport.sent, [])

    def test_two_workers_and_one_request_make_one_run(self):
        for _ in range(5):
            self.conn.execute("TRUNCATE control_plane.trip_deletion_requests")
            trip = self.make_trip()
            release, sent = threading.Event(), []

            def slow(request):
                sent.append(request)
                release.wait(10)
                return closed_answer(request["request_id"])
            barrier = threading.Barrier(2)
            results = []

            def go():
                sweep = self.sweep(FakeTransport(slow))
                barrier.wait(10)
                results.append(sweep.maybe_run())
            threads = [threading.Thread(target=go) for _ in range(2)]
            for t in threads:
                t.start()
            deadline = time.monotonic() + 10
            while len(results) < 1 and time.monotonic() < deadline:
                time.sleep(0.02)
            release.set()
            for t in threads:
                t.join(15)
            self.assertEqual(len(sent), 1)
            self.assertEqual(sorted(str(r and r["outcome"]) for r in results), ["None", "closed"])
            self.assertEqual(self.row(trip)["attempts"], 1)

    def test_a_live_lease_is_left_alone_and_an_expired_one_is_picked_up_under_a_new_owner(self):
        trip = self.make_trip()
        self.conn.execute("UPDATE control_plane.trip_deletion_requests SET state = 'closing', attempts = 1, lease_owner = 'gone', "
                          "lease_expires_at = now() + interval '1 minute' WHERE id = %s", (trip["request_id"],))
        owners = []

        def during(request):
            owners.append(self.row(trip)["lease_owner"])
            return closed_answer(request["request_id"])
        sweep = self.sweep(FakeTransport(during))
        self.assertIsNone(sweep.maybe_run())
        self.conn.execute("UPDATE control_plane.trip_deletion_requests SET lease_expires_at = now() - interval '1 second' WHERE id = %s",
                          (trip["request_id"],))
        self.assertEqual(sweep.maybe_run()["outcome"], "closed")
        self.assertNotEqual(owners, ["gone"])
        self.assertEqual(self.row(trip)["attempts"], 2)

    def test_the_lease_is_renewed_while_the_command_runs(self):
        trip = self.make_trip()
        live = []

        def long_run(request):
            for _ in range(6):
                time.sleep(0.5)
                live.append(self.row(trip)["lease_live"])
            return closed_answer(request["request_id"])
        self.assertEqual(self.sweep(FakeTransport(long_run), lease_seconds=1, heartbeat_seconds=0.2).maybe_run()["outcome"], "closed")
        self.assertEqual(live, [True] * 6, "three seconds under a one-second lease")

    def test_a_lease_taken_mid_run_keeps_the_steps_and_changes_no_state(self):
        for takeover in ("lease_owner = 'another', lease_expires_at = now() + interval '1 minute'",
                         "state = 'held', held_by = 'operator', held_at = now()"):
            with self.subTest(takeover):
                self.conn.execute("TRUNCATE control_plane.trip_deletion_requests")
                trip = self.make_trip()

                def stolen(request):
                    self.conn.execute(f"UPDATE control_plane.trip_deletion_requests SET {takeover} WHERE id = %s",
                                      (request["request_id"],))
                    return closed_answer(request["request_id"], [step("group notice", sent=1, groups=1, failed=0)])
                before = None
                result = self.sweep(FakeTransport(stolen)).maybe_run()
                self.assertEqual(result["outcome"], "superseded")
                row = self.row(trip)
                self.assertEqual([s["name"] for s in row["steps"]], ["group notice"], "what ran is recorded whoever holds the row now")
                self.assertNotEqual(row["state"], "closed")
                self.assertEqual((row["closed_at"], self.notices(trip)), (before, []))


@unittest.skipIf(SKIP, "CONTROL_PLANE_TEST_DATABASE_URL not set")
class NeverWhileABuildMayRun(DbCase):
    def add_job(self, trip, state: str, heartbeat_ago_seconds: "int | None") -> None:
        release_id, plan_id = hex_id("rls"), hex_id("plan")
        trip["release_id"] = release_id
        self.conn.execute(
            "INSERT INTO control_plane.releases(id, source_revision, artifact_digest, application_schema, data_schema_min, "
            "data_schema_max, status, promoted_to_available_at, promoted_by) VALUES (%s, %s, %s, 1, 1, 1, 'available', now(), 'test')",
            (release_id, secrets.token_hex(20), "sha256:" + secrets.token_hex(32)))
        self.conn.execute(
            "INSERT INTO control_plane.plans(id, trip_id, release_id, kind, digest, status, desired, updated_at) "
            "VALUES (%s, %s, %s, 'provision', %s, 'approved', '{}'::jsonb, now())",
            (plan_id, trip["trip_id"], release_id, "sha256:" + secrets.token_hex(32)))
        self.conn.execute(
            "INSERT INTO control_plane.jobs(id, trip_id, plan_id, job_type, idempotency_key, correlation_id, state, max_attempts, "
            "safe_error_code, last_heartbeat_at) VALUES (%s, %s, %s, 'provision', %s, %s, %s, 3, "
            "CASE WHEN %s::text = 'failed' THEN 'PROVISION_FAILED' END, "
            "CASE WHEN %s::int IS NULL THEN NULL ELSE now() - make_interval(secs => %s::int) END)",
            (hex_id("job"), trip["trip_id"], plan_id, hex_id("idem"), hex_id("corr"), state, state, heartbeat_ago_seconds, heartbeat_ago_seconds))

    def attempt(self, state, ago):
        self.conn.execute("TRUNCATE control_plane.trip_deletion_requests")
        trip = self.make_trip()
        self.add_job(trip, state, ago)
        transport = FakeTransport()
        self.sweep(transport).maybe_run()
        return len(transport.sent), self.row(trip)

    def test_an_unfinished_job_holds_the_close_back_and_counts_no_attempt(self):
        for state in ("queued", "leased", "running", "waiting_for_user_action"):
            with self.subTest(state):
                sent, row = self.attempt(state, None)
                self.assertEqual((sent, row["state"], row["attempts"]), (0, "requested", 0))

    def test_a_cancelled_or_failed_job_that_beat_recently_may_still_be_running(self):
        for state in ("cancelled", "failed"):
            with self.subTest(state):
                self.assertEqual(self.attempt(state, 60)[0], 0)
                self.assertEqual(self.attempt(state, 2000)[0], 0, "longer than one lease: the deploy runs on after the job was cancelled")
                self.assertEqual(self.attempt(state, td.CANCELLED_BUILD_WINDOW_SECONDS + 60)[0], 1)
                self.assertEqual(self.attempt(state, None)[0], 1, "never claimed, so never ran")

    def test_the_window_is_longer_than_a_builds_lease(self):
        self.assertGreaterEqual(td.CANCELLED_BUILD_WINDOW_SECONDS, 4 * ProvisionerWorker.LEASE_SECONDS)

    def test_a_finished_build_does_not_hold_it_back(self):
        self.assertEqual(self.attempt("succeeded", 1)[0], 1)

    def test_a_build_held_back_is_said_once_not_silently(self):
        trip = self.make_trip()
        self.add_job(trip, "leased", 1)
        sweep = self.sweep(FakeTransport())
        with self.assertLogs("control_plane_worker", level="INFO") as logs:
            sweep.maybe_run()
            sweep.maybe_run()
        self.assertEqual(sum("trip_delete.waiting_for_build" in line for line in logs.output), 1, logs.output)

    def test_a_rollout_in_progress_holds_it_back_too(self):
        self.assertEqual(td.ROLLOUT_STALE_SECONDS, _rollout_module().STALE_RUNNING_SECONDS)
        spec = importlib.util.spec_from_file_location("trip_teardown_host_for_the_worker_test", HOST_SCRIPT)
        host = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(host)
        self.assertEqual(getattr(host, "ROLLOUT_STALE_SECONDS", None), td.ROLLOUT_STALE_SECONDS)
        trip = self.make_trip()
        release_id = hex_id("rls")
        trip["release_id"] = release_id
        self.conn.execute(
            "INSERT INTO control_plane.releases(id, source_revision, artifact_digest, application_schema, data_schema_min, "
            "data_schema_max, status, promoted_to_available_at, promoted_by) VALUES (%s, %s, %s, 1, 1, 1, 'available', now(), 'test')",
            (release_id, secrets.token_hex(20), "sha256:" + secrets.token_hex(32)))
        self.conn.execute(
            "INSERT INTO control_plane.trip_rollouts(id, trip_id, to_release_id, steps, result, actor, plan_digest) "
            "VALUES (%s, %s, %s, '[\"site\"]', 'running', 'cli:test', %s)",
            (f"rollout_{secrets.token_hex(8)}", trip["trip_id"], release_id, "sha256:" + secrets.token_hex(32)))
        transport = FakeTransport()
        self.assertIsNone(self.sweep(transport).maybe_run())
        self.conn.execute("UPDATE control_plane.trip_rollouts SET result = 'ok', finished_at = now() WHERE trip_id = %s",
                          (trip["trip_id"],))
        self.assertEqual(self.sweep(transport).maybe_run()["outcome"], "closed")


@unittest.skipIf(SKIP, "CONTROL_PLANE_TEST_DATABASE_URL not set")
class NoSlugOfAnUnfinishedDeletion(DbCase):
    """The database step renames the old trip's slug away while the deploy directory and the profile under that name are
    still there to be removed. A new trip that took the name then would hold what the deletion still has to delete."""

    def promote(self) -> str:
        draft = self.make_trip(request=False, marked=False, slug=f"draft-{secrets.token_hex(8)}")
        worker = ProvisionerWorker(db_url=DB_URL, deploy=FakeDeployAdapter(), worker_id="test-slug")
        with psycopg.connect(DB_URL) as conn:
            slug = worker._promote_draft_slug(conn, draft["trip_id"], draft["slug"], self.answers)
        return slug

    def setUp(self):
        super().setUp()
        # A destination nobody else in this database uses.
        self.answers = {**JAPAN_INTAKE, "destination": {"kind": "text", "schema_version": 1,
                                                        "text": "Qz" + "".join(c for c in secrets.token_hex(12) if c.isalpha())}}
        self.base = derive_trip_slug(self.answers)

    def test_the_old_name_is_withheld_until_the_close_has_finished(self):
        old = self.make_trip(slug=f"retired-{self.base}-20261229", state="closing")
        self.assertEqual(self.promote(), f"{self.base}-2")
        self.conn.execute("UPDATE control_plane.trip_deletion_requests SET state = 'close_failed' WHERE id = %s", (old["request_id"],))
        self.assertEqual(self.promote(), f"{self.base}-3")

    def test_a_numbered_retirement_of_the_name_counts(self):
        self.make_trip(slug=f"retired-{self.base}-20261229-2")
        self.assertEqual(self.promote(), f"{self.base}-2")

    def test_once_closed_the_name_is_free_again(self):
        old = self.make_trip(slug=f"retired-{self.base}-20261229")
        self.conn.execute("UPDATE control_plane.trip_deletion_requests SET state = 'closed', closed_at = now(), "
                          "purge_after = now() + interval '7 days' WHERE id = %s", (old["request_id"],))
        self.assertEqual(self.promote(), self.base)

    def test_an_operators_retirement_with_no_request_and_another_name_do_not_count(self):
        self.make_trip(slug=f"retired-{self.base}-20261229", request=False)
        self.make_trip(slug=f"retired-{self.base}extra-20261229")
        self.assertEqual(self.promote(), self.base)


@unittest.skipIf(SKIP, "CONTROL_PLANE_TEST_DATABASE_URL not set")
class TheRestOfTheWorkerLeavesAMarkedTripAlone(DbCase):
    def marked_provisionable(self):
        fix = setup_fixture(self.conn)
        self.addCleanup(teardown_fixture, self.conn, fix)
        self.conn.execute("UPDATE control_plane.trips SET deletion_requested_at = now() WHERE id = %s", (fix["trip_id"],))
        return fix

    def test_reconcile_companion_refuses_it_before_touching_anything(self):
        trip = self.make_trip()
        companion = mock.Mock()
        worker = ProvisionerWorker(db_url=DB_URL, deploy=FakeDeployAdapter(), worker_id="t", companion=companion)
        with self.assertRaises(ValueError) as ctx:
            worker.reconcile_companion(trip["trip_id"])
        self.assertIn("deletion", str(ctx.exception))
        self.assertEqual(companion.method_calls, [])

    def test_a_deletion_cannot_be_requested_while_reconcile_companion_is_attaching(self):
        """The request route takes `FOR UPDATE` on the trip and waits half a second. Attaching a companion runs for
        minutes outside any job, so the route must find the row held."""
        fix = setup_fixture(self.conn)
        self.addCleanup(teardown_fixture, self.conn, fix)
        worker = ProvisionerWorker(db_url=DB_URL, deploy=FakeDeployAdapter(), worker_id="t")
        worker.run_once()
        self.conn.execute("UPDATE control_plane.trips SET lifecycle_state = 'ready_private' WHERE id = %s", (fix["trip_id"],))
        asked = []

        def attach(_conn, **_kwargs):
            with psycopg.connect(DB_URL) as other:
                try:
                    other.execute("SELECT set_config('lock_timeout', '200ms', true)")
                    other.execute("SELECT 1 FROM control_plane.trips WHERE id = %s FOR UPDATE", (fix["trip_id"],))
                    asked.append("got it")
                except psycopg.errors.LockNotAvailable:
                    asked.append("busy")
                other.rollback()
            return "profile"
        with mock.patch.object(worker, "_attach_companion", attach), \
             mock.patch("control_plane_worker.provisioner.transform_intake", return_value={"agent": {"organizers": ["o"]}}):
            worker.reconcile_companion(fix["trip_id"])
        self.assertEqual(asked, ["busy"])

    def test_the_claim_refuses_a_build_of_it(self):
        fix = self.marked_provisionable()
        deploy = FakeDeployAdapter()
        ProvisionerWorker(db_url=DB_URL, deploy=deploy, worker_id="t").run_once()
        self.assertEqual([d for d in deploy.deployed if d["trip_id"] == fix["trip_id"]], [])

    def test_the_gateway_facts_carry_the_mark(self):
        trip = self.make_trip(request=False)
        other = self.make_trip(request=False, marked=False)
        for t in (trip, other):
            self.conn.execute("UPDATE control_plane.trips SET hermes_profile = %s WHERE id = %s",
                              ("p" + t["trip_id"][-12:], t["trip_id"]))
        now = self.conn.execute("SELECT now() AS n").fetchone()["n"]
        facts = {f.trip_id: f for f in load_facts(self.conn, now)}
        self.assertEqual((facts[trip["trip_id"]].deleting, facts[other["trip_id"]].deleting), (True, False))


# ── the REAL forced command, behind a stand-in for ssh ────────────────────────

SHIM_DOCKER = r'''
import json, os, sys
import psycopg
argv = sys.argv[1:]
log = open(LOG, "a")
log.write("docker " + " ".join(argv) + "\n")
# On Linux the teardown asks the Hermes container which gateways run (the Mac asks launchd): here, none.
if argv[:2] == ["exec", "hermes-sweep-e2e-none"] and argv[2:] in (["ps", "-eo", "args"],
                                                                  ["/command/s6-svscanctl", "-an", "/run/service"]):
    sys.exit(0)
if argv[:2] != ["exec", "-i"] or argv[2] != "cp-sweep-e2e-none-postgres-1" or argv[3] != "psql":
    sys.stderr.write("unexpected docker command\n")
    sys.exit(97)
sql = sys.stdin.read()
if os.path.exists(FAIL):
    needle = open(FAIL).read()
    if needle and needle in sql:
        os.unlink(FAIL)
        sys.stderr.write("ERROR: injected\n")
        sys.exit(1)
def cell(v):
    if v is None:
        return ""
    if isinstance(v, (dict, list)):
        return json.dumps(v)
    return "t" if v is True else "f" if v is False else str(v)
try:
    with psycopg.connect(DB, autocommit=True) as conn:
        cur = conn.execute(sql)
        rows = []
        while True:
            if cur.description:
                rows.extend(cur.fetchall())
            if not cur.nextset():
                break
except Exception as exc:
    sys.stderr.write("ERROR: " + str(exc)[:200] + "\n")
    sys.exit(1)
print("\n".join("|".join(cell(v) for v in row) for row in rows))
'''

SHIM_SSH = r'''
import subprocess, sys, time, os
with open(LOG, "a") as log:
    log.write("ssh " + " ".join(sys.argv[1:]) + "\n")
payload = sys.stdin.buffer.read()
if os.path.exists(DELAY):
    time.sleep(float(open(DELAY).read()))
if os.path.exists(BEFORE):
    sql = open(BEFORE).read()
    os.unlink(BEFORE)
    import psycopg
    with psycopg.connect(DB, autocommit=True) as conn:
        conn.execute(sql)
with open(HOSTLOG, "ab") as hostlog:
    done = subprocess.run([PYTHON, SCRIPT], input=payload, stdout=subprocess.PIPE, stderr=hostlog, env=HOST_ENV)
sys.stdout.buffer.write(done.stdout)
sys.exit(done.returncode)
'''

SHIM_RECORD = r'''
import sys
with open(LOG, "a") as log:
    log.write(NAME + " " + " ".join(sys.argv[1:]) + "\n")
'''


class Telegram:
    """Telegram's sendMessage, on this machine's loopback."""

    def __init__(self) -> None:
        sent = self.sent = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):  # noqa: N802
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                sent.append((str(body["chat_id"]), body["text"]))
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b'{"ok": true}')

            def log_message(self, *_a):
                pass
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()


@unittest.skipIf(SKIP, "CONTROL_PLANE_TEST_DATABASE_URL not set")
class AgainstTheRealForcedCommand(DbCase):
    def setUp(self):
        super().setUp()
        self.tmp = Path(tempfile.mkdtemp(prefix="trip-delete-e2e-")).resolve()
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        for name in ("bin", "home", "deploy/trips", "hermes/profiles"):
            (self.tmp / name).mkdir(parents=True)
        self.telegram = Telegram()
        self.addCleanup(self.telegram.close)
        (self.tmp / "token").write_text("1234567:" + "A" * 35)
        (self.tmp / "key").write_text("not a key")
        (self.tmp / "key").chmod(0o600)
        (self.tmp / "known_hosts").write_text("not a pin")
        self.log = self.tmp / "commands.log"
        self.log.write_text("")
        host_env = {
            "PATH": str(self.tmp / "bin"), "HOME": str(self.tmp / "home"),
            "KINERARY_DEPLOY_ROOT": str(self.tmp / "deploy"), "KINERARY_HERMES_HOME": str(self.tmp / "hermes"),
            "KINERARY_COMPOSE_PROJECT": "cp-sweep-e2e-none", "KINERARY_HERMES_CONTAINER": "hermes-sweep-e2e-none",
            "KINERARY_TELEGRAM_TOKEN_FILE": str(self.tmp / "token"), "TELEGRAM_API_ROOT": self.telegram.url,
        }
        common = {"LOG": str(self.log), "DB": DB_URL}
        self.shim("docker", SHIM_DOCKER, FAIL=str(self.tmp / "fail-sql"), **common)
        self.shim("ssh", SHIM_SSH, DELAY=str(self.tmp / "delay"), BEFORE=str(self.tmp / "before-sql"),
                  HOSTLOG=str(self.tmp / "host.log"), PYTHON=sys.executable, SCRIPT=str(HOST_SCRIPT), HOST_ENV=host_env, **common)
        for name in ("hermes", "launchctl"):
            self.shim(name, SHIM_RECORD, NAME=name, LOG=str(self.log))
        patch = mock.patch.dict(os.environ, {"PATH": f"{self.tmp / 'bin'}{os.pathsep}{os.environ['PATH']}"})
        patch.start()
        self.addCleanup(patch.stop)

    def shim(self, name, body, **constants):
        head = f"#!{sys.executable}\n" + "".join(f"{key} = {value!r}\n" for key, value in constants.items())
        path = self.tmp / "bin" / name
        path.write_text(head + body)
        path.chmod(0o755)

    def transport(self):
        return td.transport_from_settings({
            "TRIP_TEARDOWN_SSH_HOST": "host.invalid", "TRIP_TEARDOWN_SSH_USER": "remover",
            "TRIP_TEARDOWN_SSH_KEY": str(self.tmp / "key"), "TRIP_TEARDOWN_SSH_KNOWN_HOSTS": str(self.tmp / "known_hosts")})

    def bind_groups(self, trip, *chats):
        for chat in chats:
            self.conn.execute(
                "INSERT INTO control_plane.telegram_chat_bindings(id, chat_id, trip_id, platform) VALUES (%s, %s, %s, 'telegram')",
                (hex_id("tcb"), chat, trip["trip_id"]))

    def commands(self):
        return self.log.read_text().splitlines()

    def explain(self):
        host = self.tmp / "host.log"
        return f"host log: {host.read_text() if host.exists() else ''}\ncommands: {self.log.read_text()[-2000:]}"

    def test_a_delete_draft_is_closed_by_the_real_command_and_no_host_is_contacted(self):
        trip = self.make_trip(choice="delete_draft", lifecycle="draft")
        result = self.sweep(self.transport()).maybe_run()
        self.assertEqual(result["outcome"], "closed", self.explain())
        row = self.row(trip)
        self.assertEqual((row["state"], row["lease_owner"]), ("closed", None))
        self.assertEqual([s["name"] for s in row["steps"]], list(td.STEP_NAMES))
        by_name = {s["name"]: s["result"] for s in row["steps"]}
        self.assertEqual(by_name["database"], "done")
        for name in ("backup", "pin", "allowlist", "gateway", "bridge", "bridge route", "infra", "profile", "confirm down"):
            self.assertEqual(by_name[name], "nothing to do", name)
        slug = self.conn.execute("SELECT slug FROM control_plane.trips WHERE id = %s", (trip["trip_id"],)).fetchone()["slug"]
        self.assertTrue(slug.startswith(f"retired-{trip['slug']}-"), slug)
        self.assertEqual({line.split(" ")[0] for line in self.commands()}, {"ssh", "docker"}, "AC-24: the database and nothing else")
        self.assertTrue(all(line.startswith("docker exec -i cp-sweep-e2e-none-postgres-1 psql") for line in self.commands()
                            if line.startswith("docker")), self.commands())

    def test_a_built_trip_gets_its_group_told_once_over_a_failed_run_and_the_retry(self):
        trip = self.make_trip(lifecycle="draft")          # no topology to need, so the host steps run against the stand-ins
        self.bind_groups(trip, "-1001111111111", "-1002222222222")
        (self.tmp / "fail-sql").write_text("SET closed_at")     # the database step's binding close, once
        sweep = self.sweep(self.transport())
        first = sweep.maybe_run()
        row = self.row(trip)
        self.assertEqual((first["outcome"], row["state"]), ("retry", "closing"), self.explain())
        self.assertEqual(len(self.telegram.sent), 2, self.explain())
        ran_first = len(row["steps"])
        self.assertEqual((row["steps"][-1]["name"], row["steps"][-1]["result"]), ("database", "failed"))
        self.due_now(trip)
        second = sweep.maybe_run()
        row = self.row(trip)
        self.assertEqual((second["outcome"], row["state"]), ("closed", "closed"), self.explain())
        self.assertEqual(len(self.telegram.sent), 2, "one line per group, over both runs")
        self.assertEqual(sorted(chat for chat, _ in self.telegram.sent), ["-1001111111111", "-1002222222222"])
        notice = [s for s in row["steps"][ran_first:] if s["name"] == "group notice"][0]
        self.assertEqual(notice["counts"], {"already_sent": 1})
        open_bindings = self.conn.execute("SELECT count(*) AS n FROM control_plane.telegram_chat_bindings "
                                          "WHERE trip_id = %s AND closed_at IS NULL", (trip["trip_id"],)).fetchone()["n"]
        self.assertEqual(open_bindings, 0)
        self.assertTrue(any(line.startswith("launchctl ") or line.startswith("docker exec hermes") for line in self.commands()),
                        "a removal asks the host whether the gateway is down")

    def test_a_built_trip_whose_topology_is_not_there_is_refused_and_ends_close_failed(self):
        trip = self.make_trip()
        sweep = self.sweep(self.transport(), max_attempts=2)
        self.assertEqual(sweep.maybe_run()["code"], "topology_missing", self.explain())
        self.due_now(trip)
        self.assertEqual(sweep.maybe_run()["outcome"], "gave_up")
        self.assertEqual((self.row(trip)["state"], self.row(trip)["steps"]), ("close_failed", []))
        self.assertEqual(self.conn.execute("SELECT slug FROM control_plane.trips WHERE id = %s", (trip["trip_id"],)).fetchone()["slug"],
                         trip["slug"], "nothing was torn down")

    def test_a_slug_another_trip_holds_ends_at_once_with_the_steps_keyed_by_id_done(self):
        slug = f"sweep-{secrets.token_hex(6)}"
        trip = self.make_trip(slug=f"retired-{slug}-20261229")
        self.make_trip(slug=slug, request=False, marked=False)
        result = self.sweep(self.transport()).maybe_run()
        self.assertEqual((result["outcome"], result["code"]), ("gave_up", "slug_taken"), self.explain())
        by_name = {s["name"]: (s["result"], s.get("code")) for s in self.row(trip)["steps"]}
        self.assertEqual(by_name["profile"], ("failed", "slug_taken"))
        self.assertNotEqual(by_name["database"][0], "failed")
        self.assertEqual(self.row(trip)["attempts"], 1)

    def test_the_real_command_accepts_a_run_that_outlives_the_lease_because_it_is_renewed(self):
        trip = self.make_trip(choice="delete_draft", lifecycle="draft")
        (self.tmp / "delay").write_text("3")
        result = self.sweep(self.transport(), lease_seconds=1, heartbeat_seconds=0.2).maybe_run()
        self.assertEqual(result["outcome"], "closed", self.explain())
        self.assertEqual(self.row(trip)["state"], "closed")

    def test_the_real_command_stops_when_another_worker_has_taken_the_request(self):
        trip = self.make_trip(choice="delete_draft", lifecycle="draft")
        (self.tmp / "before-sql").write_text(
            "UPDATE control_plane.trip_deletion_requests SET state = 'held', held_by = 'operator', held_at = now() "
            f"WHERE id = '{trip['request_id']}'")
        result = self.sweep(self.transport()).maybe_run()
        self.assertEqual(result["outcome"], "superseded", self.explain())
        self.assertEqual(self.row(trip)["state"], "held")
        self.assertEqual(self.conn.execute("SELECT slug FROM control_plane.trips WHERE id = %s", (trip["trip_id"],)).fetchone()["slug"],
                         trip["slug"], "nothing was torn down")


if __name__ == "__main__":
    unittest.main()
