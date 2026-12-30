"""scripts/trip-teardown-host.py: the forced command for a trip owner's deletion request (docs/specs/sprint-10/x-trip-delete.md,
slice S2; AC-15, AC-21, AC-22, AC-23, AC-24).

WHAT THIS PROVES, in the order a reviewer would ask:

  * a request that is not what it must be is refused BEFORE any step runs, with a fixed reason code and nothing of what the
    caller sent in the answer (shape, phase, claim, lease, trip, choice, state, confirmation, owner, mark, build);
  * `SSH_ORIGINAL_COMMAND` changes nothing, and an unset host variable is a refusal, not a fallback to the home directory;
  * the answer is ONE JSON object, one entry per step (name, result, counts, at), counts and codes only: a leak test seeds a
    sentinel for every kind of name and greps the answer and the log;
  * a trip that was never built finishes with every host step "nothing to do" and contacts no host (AC-24);
  * the owner's Telegram links are revoked in the database step's transaction and the sessions they minted end; one line goes
    to each open Telegram group before that, and to nothing else (AC-23);
  * the same checks against a REAL PostgreSQL (CONTROL_PLANE_TEST_DATABASE_URL, a database whose name says it is for tests;
    skipped, loudly, without it), where the request row, the notice's selection and the transaction are the real ones.

No test here touches Docker, Proxmox, Hermes, Telegram, launchd or the network: every primitive a step uses is replaced by a
recorder, and `subprocess.run` and `urllib` raise if anything reaches them unplanned.

    python3 -m unittest tests/scripts/test_trip_teardown_host.py        (needs PyYAML; the real-database class needs psycopg)
"""
from __future__ import annotations

import contextlib
import hashlib
import importlib.util
import io
import json
import os
import re
import socket
import sys
import tempfile
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("trip_teardown_host_under_test", ROOT / "scripts" / "trip-teardown-host.py")
host = importlib.util.module_from_spec(spec)
spec.loader.exec_module(host)
tm = host._teardown()

RID = "tdr_abcdefgh12"
TID = "trip_abcdefgh12"
REQUEST = {"request_id": RID, "trip_id": TID, "phase": "close"}
ENV = {"KINERARY_DEPLOY_ROOT": "/srv/deploy", "KINERARY_HERMES_HOME": "/srv/hermes",
       "KINERARY_COMPOSE_PROJECT": "cp-test", "KINERARY_HERMES_CONTAINER": "hermes-test"}

# A name of every kind that must never come out of the forced command.
SENTINELS = {"slug": "sentinel-slug-zq9", "profile": "sentinelprofilezq9", "chat": "-100777000111",
             "path": "sentinelpathzq9", "token": "9876543210:SENTINELTOKENzq9aaaaaaaaaaaaaaaaaaaa"}

OPEN = {"id": RID, "trip_id": TID, "choice": "remove_all", "state": "closing", "sign_in_method": "password",
        "running_now": False, "safe_word_confirmed": False, "confirmed": True, "claimed": True, "lease_live": True,
        "by_owner": True, "trip_marked": True, "build_active": False, "rollout_active": False}


class FakeDb:
    """psql, answering the statements the forced command and the teardown module ask, and recording every one."""

    def __init__(self, *, request=None, lifecycle="provisioning_approved", slug="sentinel-slug-zq9", bound="", shared=0,
                 bindings=1, tokens=0, codes=0, groups=(), language="en", busy=(), pin_error=None, no_request=False,
                 trip_id=TID, links=(0, 0, 0), links_error=None, profile_named=0, slug_held=0, job_succeeded=0, hermes_profile="",
                 jobs_total=None, invites=0, enrollments=0):
        self.invites, self.enrollments = invites, enrollments
        self.request = None if no_request else {**OPEN, "trip_id": trip_id, **(request or {})}
        self.trip = {"id": trip_id, "slug": slug, "lifecycle_state": lifecycle}
        self.bound, self.shared, self.bindings, self.tokens, self.codes = bound, shared, bindings, tokens, codes
        self.groups, self.language, self.busy = list(groups), language, list(busy)
        self.pin_error = pin_error
        self.links, self.links_error = links, links_error
        self.profile_named, self.slug_held, self.job_succeeded, self.hermes_profile = profile_named, slug_held, job_succeeded, hermes_profile
        self.jobs_total = job_succeeded if jobs_total is None else jobs_total     # every provision job, whatever its state
        self.sql: list[str] = []
        self.events: list[str] = []

    def __call__(self, sql: str) -> str:
        self.sql.append(sql)
        if "FROM control_plane.trip_deletion_requests q" in sql:
            return json.dumps(self.request) if self.request else ""
        if sql.startswith("SELECT row_to_json(t) FROM (SELECT id, slug, lifecycle_state"):
            return json.dumps(self.trip)
        if sql.startswith("SELECT hermes_profile FROM control_plane.trips WHERE id"):
            return self.hermes_profile
        if sql.startswith("SELECT hermes_profile FROM control_plane.telegram_chat_bindings WHERE trip_id"):
            return self.bound
        if "FROM control_plane.trips WHERE hermes_profile =" in sql:
            return str(self.profile_named)
        if "WHERE hermes_profile =" in sql:
            return str(self.shared)
        if "FROM control_plane.trips WHERE slug = " in sql and "id <>" in sql:
            return str(self.slug_held)
        if "FROM control_plane.jobs WHERE trip_id" in sql and "state = 'succeeded'" in sql:
            # the one query counts both (succeeded | all); the form this file's earlier rounds asked is a single number
            return f"{self.job_succeeded}|{self.jobs_total}" if "FILTER" in sql else str(self.job_succeeded)
        if sql.startswith("BEGIN;\nSELECT count(*) FROM (SELECT id FROM control_plane.telegram_organizer_trip_links"):
            if self.links_error:
                raise RuntimeError("psql failed: " + self.links_error)
            self.events.append("telegram links")
            return f"BEGIN\n0\n0\nUPDATE 0\n{self.links[0]}|{self.links[1]}|{self.links[2]}\nCOMMIT"
        if "FROM control_plane.telegram_chat_bindings WHERE trip_id" in sql and "closed_at IS NULL" in sql and "count(*)" in sql:
            return str(self.bindings)
        if "telegram_group_binding_tokens" in sql and "count(*)" in sql:
            return str(self.tokens)
        if "to_regclass('control_plane.chat_binding_codes') IS NOT NULL" in sql and sql.startswith("SELECT"):
            return "t"
        if "FROM control_plane.chat_binding_codes" in sql and "count(*)" in sql:
            return str(self.codes)
        if "FROM control_plane.site_invites" in sql and "count(*)" in sql:
            return str(self.invites)
        if "FROM control_plane.interview_enrollments" in sql and "count(*)" in sql:
            return str(self.enrollments)
        if "SELECT chat_id FROM control_plane.telegram_chat_bindings" in sql:
            return "\n".join(self.groups)
        if "companion_intro ->> 'language'" in sql:
            return self.language
        if "FROM control_plane.intake_sessions" in sql and "count(*)" in sql:
            return str(self.busy.pop(0) if self.busy else 0)
        if "SELECT count(*) FROM control_plane.trips WHERE slug" in sql:
            return "0"
        if sql.startswith("BEGIN;"):
            self.events.append("database")
        return ""


class Tripwire(Exception):
    pass


def forbidden(name):
    def inner(*_a, **_k):
        raise Tripwire(f"{name} was called")
    return inner


class Result:
    def __init__(self, code, stdout, stderr):
        self.code, self.stdout, self.stderr = code, stdout, stderr
        lines = [l for l in stdout.splitlines() if l.strip()]
        self.answer = json.loads(lines[0]) if len(lines) == 1 else None
        self.lines = len(lines)

    @property
    def steps(self):
        return {s["name"]: s for s in (self.answer or {}).get("steps", [])}


class HostCase(unittest.TestCase):
    """The harness. By default NOTHING a step could reach is reachable: a tripwire on every host-facing primitive."""

    HOST_PRIMITIVES = ("backup", "pin_gateway_off", "narrow_allowlist", "gateway_installed", "gateway_loaded",
                       "interviewer_allows", "unload_bridge_agents", "build_provisioner", "container_adapter",
                       "confirm_gateway_down", "delete_profile_and_watch", "infra_state", "hermes", "s6_rescan")

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="sentinelpathzq9-"))
        self.addCleanup(lambda: __import__("shutil").rmtree(self.tmp, ignore_errors=True))
        (self.tmp / "profiles").mkdir()
        (self.tmp / "trips").mkdir()
        self.db = FakeDb()

    def invoke(self, request=REQUEST, *, db=None, env=None, argv=(), stdin=None, primitives=None,
               extra_patches=(), ssh_command=None, sender=None, subprocess_run=None):
        db = db or self.db
        raw = stdin if stdin is not None else json.dumps(request).encode("utf-8")
        environ = dict(ENV if env is None else env)
        if ssh_command is not None:
            environ["SSH_ORIGINAL_COMMAND"] = ssh_command
        patches = [
            mock.patch.dict(os.environ, environ, clear=False),
            mock.patch.object(host, "_teardown", lambda: tm),   # this file's copy, however many times it was loaded
            mock.patch.object(tm, "DEPLOY_ROOT", self.tmp), mock.patch.object(tm, "PROFILES", self.tmp / "profiles"),
            mock.patch.object(tm, "LAUNCH_AGENTS", self.tmp / "no-launch-agents"),
            mock.patch.object(tm, "MACOS", True),
            mock.patch.object(tm, "reexec_with_yaml", lambda: None),
            mock.patch.object(tm, "psql", db),
            mock.patch.object(tm, "document_store", lambda t: None),
            mock.patch.object(tm, "table_exists", lambda t: False),
            mock.patch.object(tm.subprocess, "run", subprocess_run or forbidden("subprocess.run")),
            mock.patch.object(tm.time, "sleep", lambda s: None),
            mock.patch.object(urllib.request, "urlopen", forbidden("urllib.request.urlopen")),
            mock.patch.object(socket.socket, "connect", forbidden("socket.connect")),
            mock.patch.object(tm, "telegram_sender", sender or forbidden("telegram_sender")),
        ]
        for name in self.HOST_PRIMITIVES:
            patches.append(mock.patch.object(tm, name, (primitives or {}).get(name, forbidden(name))))
        patches.extend(extra_patches)
        out, err = io.StringIO(), io.StringIO()
        with contextlib.ExitStack() as stack:
            for p in patches:
                stack.enter_context(p)
            stack.enter_context(contextlib.redirect_stdout(out))
            stack.enter_context(contextlib.redirect_stderr(err))
            code = host.main(list(argv), stdin=io.BytesIO(raw))
        return Result(code, out.getvalue(), err.getvalue())

    def assertRefused(self, result, reason):
        self.assertEqual(result.code, 2, result.stdout)
        self.assertEqual(result.answer, {"ok": False, "error": "refused", "reason": reason})

    def nothing_was_done(self, db=None):
        sql = (db or self.db).sql
        self.assertFalse([s for s in sql if s.startswith("BEGIN;") or s.lstrip().upper().startswith(("UPDATE", "INSERT", "DELETE"))],
                         "a refused request must change nothing")


def fake_run(*_a, **_k):
    """What `subprocess.run` is, for a built trip: the hermes and launchctl calls a step makes, none of them real."""
    return mock.Mock(returncode=0, stdout="", stderr="")


def built_primitives(events, *, interviewer=True, gateway=True):
    """A trip with a companion, an interviewer entry, a gateway and a profile: every host step has something to do."""
    def record(name, result=None):
        def inner(*_a, **_k):
            events.append(name)
            return result
        return inner
    return {
        "backup": record("backup"), "pin_gateway_off": record("pin", "pinned"),
        "interviewer_allows": lambda p: interviewer, "narrow_allowlist": record("allowlist"),
        "gateway_installed": lambda p: gateway, "gateway_loaded": lambda p: False,
        "unload_bridge_agents": lambda d: [], "confirm_gateway_down": record("confirm down", True),
        "delete_profile_and_watch": lambda *a, **k: (events.append("profile") or (True, 0)),
        "hermes": lambda: "hermes", "s6_rescan": record("s6"),
    }


# ── what is refused before any step ───────────────────────────────────────────────────────────────────────────────────────

class RefusedBeforeAnyStep(HostCase):
    def test_a_request_that_passes_every_check_runs(self):
        result = self.invoke(db=FakeDb(request={"choice": "delete_draft"}))
        self.assertEqual(result.code, 0, result.stdout)
        self.assertTrue(result.answer["ok"])

    def test_ssh_original_command_changes_nothing(self):
        plain = self.invoke()
        with_command = self.invoke(ssh_command="rm -rf / ; teardown-trip.py --trip x --execute", db=FakeDb())
        self.assertEqual((with_command.code, [s["name"] for s in with_command.answer["steps"]]),
                         (plain.code, [s["name"] for s in plain.answer["steps"]]))
        self.assertNotIn("rm -rf", with_command.stdout + with_command.stderr)

    def test_an_argument_is_refused(self):
        for argv in (["--trip", "x"], ["--execute"], ["anything"]):
            with self.subTest(argv=argv):
                self.assertRefused(self.invoke(argv=argv), "bad_invocation")
        self.nothing_was_done()
        self.assertEqual(self.db.sql, [])

    def test_a_host_variable_that_is_unset_or_malformed_is_a_refusal_not_a_default(self):
        for name in ENV:
            for bad in (None, "", "relative/path" if "ROOT" in name or "HOME" in name else "has space"):
                with self.subTest(name=name, bad=bad):
                    env = dict(ENV)
                    if bad is None:
                        env.pop(name)
                    else:
                        env[name] = bad
                    db = FakeDb()
                    with mock.patch.dict(os.environ, {}, clear=False):
                        for key in ENV:
                            os.environ.pop(key, None)
                        result = self.invoke(env=env, db=db)
                    self.assertRefused(result, "env_unset")
                    self.assertEqual(db.sql, [], "nothing is read from the database when the host is not set up")

    def test_a_request_that_is_not_exactly_the_three_strings_is_refused_before_the_database(self):
        good = dict(REQUEST)
        cases = {
            "not json": b"{not json", "a list": json.dumps([good]).encode(), "empty": b"",
            "a missing key": json.dumps({k: v for k, v in good.items() if k != "phase"}).encode(),
            "an extra key": json.dumps({**good, "path": "/etc"}).encode(),
            "a number for the phase": json.dumps({**good, "phase": 3}).encode(),
            "a null id": json.dumps({**good, "request_id": None}).encode(),
            "a request id that is not one": json.dumps({**good, "request_id": "tdr_x'; DROP TABLE t; --"}).encode(),
            "a trip id that is a slug": json.dumps({**good, "trip_id": "japan-2026"}).encode(),
            "a duplicate key": b'{"request_id":"tdr_abcdefgh12","request_id":"tdr_abcdefgh12","trip_id":"trip_abcdefgh12","phase":"close"}',
            "too long": json.dumps({**good, "phase": "close" + " " * 5000}).encode(),
            "not utf-8": b'{"request_id":"\xff"}',
        }
        for label, raw in cases.items():
            with self.subTest(label):
                db = FakeDb()
                result = self.invoke(stdin=raw, db=db)
                self.assertRefused(result, "bad_request")
                self.assertEqual(db.sql, [], f"{label}: nothing is read from the database for a malformed request")

    def test_a_phase_that_is_not_one_is_refused_by_name(self):
        self.assertRefused(self.invoke({**REQUEST, "phase": "wipe-everything"}), "phase_unknown")
        self.assertEqual(self.db.sql, [])

    def test_every_other_phase_is_refused_as_not_implemented(self):
        for phase in ("snapshot", "freeze", "purge", "restore"):
            with self.subTest(phase=phase):
                db = FakeDb()
                self.assertRefused(self.invoke({**REQUEST, "phase": phase}, db=db), "phase_not_implemented")
                self.assertEqual(db.sql, [], "refused on the phase alone, before the database is asked")

    def test_each_way_the_request_row_can_be_wrong_is_refused_with_its_own_code_and_nothing_runs(self):
        cases = [
            ("request_not_found", dict(no_request=True)),
            ("trip_mismatch", dict(request={"trip_id": "trip_zzzzzzzz99"})),
            ("trip_mismatch", dict(request={"id": "tdr_zzzzzzzz99"})),
            ("choice_mismatch", dict(request={"choice": "archive"})),
            ("choice_mismatch", dict(request={"choice": "restore"})),
            ("choice_mismatch", dict(request={"choice": "anything-else"})),
            ("not_claimed", dict(request={"claimed": False, "lease_live": False})),
            ("lease_expired", dict(request={"lease_live": False})),
            ("not_confirmed", dict(request={"confirmed": False})),
            ("not_confirmed", dict(request={"sign_in_method": "telegram"})),
            ("not_confirmed", dict(request={"sign_in_method": "email_link"})),
            ("not_confirmed", dict(request={"sign_in_method": None})),
            ("not_confirmed", dict(request={"running_now": True, "safe_word_confirmed": False})),
            ("not_confirmed", dict(request={"running_now": None})),
            ("not_owner", dict(request={"by_owner": False})),
            ("trip_not_marked", dict(request={"trip_marked": False})),
            ("build_active", dict(request={"build_active": True})),
            ("build_active", dict(request={"build_active": None})),
            ("rollout_active", dict(request={"rollout_active": True})),
            ("rollout_active", dict(request={"rollout_active": None})),
        ]
        for reason, kwargs in cases:
            with self.subTest(reason=reason, case=kwargs):
                db = FakeDb(**kwargs)
                result = self.invoke(db=db)       # every host primitive is a tripwire: a step that ran would raise
                self.assertRefused(result, reason)
                self.nothing_was_done(db)

    def test_a_request_in_any_state_but_the_one_close_runs_in_is_refused(self):
        states = ("requested", "snapshotting", "snapshot_failed", "closed", "frozen", "archived", "held", "purging",
                  "purged", "purge_failed", "restored", "an-unknown-state", None)
        for state in states:
            with self.subTest(state=state):
                db = FakeDb(request={"state": state})
                self.assertRefused(self.invoke(db=db), "state_mismatch")
                self.nothing_was_done(db)

    def test_a_running_trip_with_the_safe_word_recorded_is_accepted(self):
        db = FakeDb(request={"running_now": True, "safe_word_confirmed": True, "choice": "delete_draft"})
        self.assertEqual(self.invoke(db=db).code, 0)


# ── the trip's state, and the refusals that protect other trips ───────────────────────────────────────────────────────────

class ModuleCannotLoad(unittest.TestCase):
    """A protected-profiles list that is missing or malformed ends the teardown module's import. That is a refusal with an
    answer, never a traceback or a path on the way out; and the list is read before anything else runs."""

    def run_with_list(self, text):
        import shutil
        import subprocess
        with tempfile.TemporaryDirectory(prefix="sentinelpathzq9-") as d:
            for name in ("trip-teardown-host.py", "trip_teardown.py"):
                shutil.copy(ROOT / "scripts" / name, Path(d) / name)
            if text is not None:
                (Path(d) / "protected-profiles.txt").write_text(text, encoding="utf-8")
            env = {**os.environ, **ENV}
            return subprocess.run([sys.executable, str(Path(d) / "trip-teardown-host.py")], input=json.dumps(REQUEST).encode(),
                                  capture_output=True, env=env, timeout=60)

    def test_a_missing_or_malformed_list_is_a_refusal_with_one_json_answer_and_no_path(self):
        for label, text in (("missing", None), ("malformed", "not a valid entry !!\n")):
            with self.subTest(list=label):
                done = self.run_with_list(text)
                self.assertEqual(done.returncode, 2, done.stdout + done.stderr)
                self.assertEqual(json.loads(done.stdout), {"ok": False, "error": "refused", "reason": "module_unavailable"})
                self.assertNotIn(b"sentinelpathzq9", done.stdout + done.stderr)
                self.assertNotIn(b"Traceback", done.stderr)


class WhatTheRequestLiftsAndWhatItDoesNot(HostCase):
    def test_the_requests_trip_may_be_past_ready_private_and_the_command_line_still_refuses_it(self):
        for state in sorted(tm.REFUSED_STATES):
            with self.subTest(state=state):
                db = FakeDb(lifecycle=state, request={"choice": "delete_draft"})
                self.assertEqual(self.invoke(db=db).code, 0, state)
                with mock.patch.object(tm, "psql", FakeDb(lifecycle=state)), self.assertRaises(tm.Refused) as ctx:
                    tm.resolve(TID)
                self.assertEqual(ctx.exception.code, "state_refused")

    def test_a_profile_another_trips_open_binding_names_is_refused_here_too(self):
        db = FakeDb(lifecycle="active", shared=1)
        self.assertRefused(self.invoke(db=db), "profile_shared")
        self.nothing_was_done(db)

    def test_a_protected_profile_is_refused_here_too(self):
        for name in sorted(tm.PROTECTED_PROFILES):
            with self.subTest(profile=name):
                db = FakeDb(lifecycle="active", bound=name)
                self.assertRefused(self.invoke(db=db), "profile_protected")
                self.nothing_was_done(db)

    def test_a_trip_that_does_not_exist_is_refused(self):
        class NoTrip(FakeDb):
            def __call__(self, sql):
                if sql.startswith("SELECT row_to_json(t) FROM (SELECT id, slug, lifecycle_state"):
                    self.sql.append(sql)
                    return ""
                return super().__call__(sql)
        self.assertRefused(self.invoke(db=NoTrip()), "no_such_trip")


# ── what the answer says, and never says ──────────────────────────────────────────────────────────────────────────────────

class TheAnswer(HostCase):
    def built(self, **db_kwargs):
        (self.tmp / "profiles" / "sentinelprofilezq9").mkdir(exist_ok=True)
        (self.tmp / "trips" / SENTINELS["slug"]).mkdir(exist_ok=True)
        events: list[str] = []
        db = FakeDb(slug=SENTINELS["slug"], bound=SENTINELS["profile"], tokens=1, codes=1, invites=1, enrollments=1, **db_kwargs)
        return events, db

    def test_a_built_trip_answers_one_json_object_with_a_result_per_step(self):
        events, db = self.built()
        result = self.invoke(db=db, primitives=built_primitives(events), subprocess_run=fake_run)
        self.assertEqual(result.code, 0, result.stdout)
        self.assertEqual(result.lines, 1, "exactly one line, one object")
        self.assertEqual([s["name"] for s in result.answer["steps"]], [s.name for s in tm.STEPS])
        for step in result.answer["steps"]:
            self.assertEqual(set(step) - {"code"}, {"name", "result", "counts", "at"})
            self.assertIn(step["result"], ("done", "nothing to do", "failed"))
            self.assertTrue(all(isinstance(v, int) for v in step["counts"].values()), step)
            self.assertRegex(step["at"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+00:00$")
        self.assertEqual(result.answer["failed_step"], None)
        self.assertEqual((result.answer["request_id"], result.answer["phase"]), (RID, "close"))
        self.assertEqual(result.steps["database"]["counts"],
                         {"bindings": 1, "group_tokens": 1, "whatsapp_codes": 1, "site_invites": 1,
                          "interview_links": 1})
        self.assertEqual(result.steps["allowlist"]["result"], "done")
        # the order the module runs, observed: the allowlist before the profile, the pin before both
        self.assertLess(events.index("pin"), events.index("allowlist"))
        self.assertLess(events.index("allowlist"), events.index("profile"))
        self.assertEqual(db.events, ["database", "telegram links"])

    def test_the_answer_and_the_log_hold_no_name_a_path_a_chat_or_a_secret(self):
        events, db = self.built(groups=[SENTINELS["chat"]])
        sent = []
        sender = lambda: (lambda chat, text: sent.append((chat, text)))
        result = self.invoke(db=db, primitives=built_primitives(events), sender=sender, subprocess_run=fake_run)
        text = result.stdout + result.stderr
        for kind, value in SENTINELS.items():
            self.assertNotIn(value, text, f"the {kind} leaked")
        self.assertEqual(sent[0][0], SENTINELS["chat"], "the sentinel chat did get its line (so the scan above means something)")

    def test_a_failure_says_which_step_by_a_code_and_never_by_its_message(self):
        events, db = self.built()
        primitives = built_primitives(events)

        def explode(*_a, **_k):
            raise RuntimeError(f"boom {SENTINELS['slug']} {SENTINELS['path']} {SENTINELS['token']}")
        primitives["narrow_allowlist"] = explode
        result = self.invoke(db=db, primitives=primitives, subprocess_run=fake_run)
        self.assertEqual(result.code, 1)
        self.assertEqual(result.answer["ok"], False)
        self.assertEqual(result.answer["failed_step"], "allowlist")
        self.assertEqual(result.steps["allowlist"], {**result.steps["allowlist"], "result": "failed",
                                                     "code": "exception:RuntimeError"})
        for value in SENTINELS.values():
            self.assertNotIn(value, result.stdout + result.stderr)
        self.assertNotIn("profile", result.steps, "the steps after a failed one did not run")
        self.assertNotIn("database", result.steps, "and the database step in particular did not run")

    def test_a_pin_that_cannot_be_written_stops_everything_and_says_so_by_code(self):
        events, db = self.built()
        primitives = built_primitives(events)
        primitives["pin_gateway_off"] = lambda trip: (_ for _ in ()).throw(RuntimeError(f"psql failed {SENTINELS['slug']}"))
        result = self.invoke(db=db, primitives=primitives, subprocess_run=fake_run)
        self.assertEqual((result.code, result.answer["failed_step"]), (1, "pin"))
        self.assertEqual(result.steps["pin"]["code"], "pin_failed")
        self.assertNotIn(SENTINELS["slug"], result.stdout + result.stderr)
        self.assertEqual(sorted(result.steps), ["backup", "pin"])

    def test_a_step_that_fails_without_raising_stops_the_run_with_its_own_code(self):
        events, db = self.built()
        primitives = built_primitives(events)
        primitives["gateway_loaded"] = lambda p: True        # the gateway never goes down
        result = self.invoke(db=db, primitives=primitives, subprocess_run=fake_run)
        self.assertEqual((result.code, result.answer["failed_step"]), (1, "gateway"))
        self.assertEqual(result.steps["gateway"]["code"], "gateway_still_loaded")

    def test_stdout_is_only_the_answer_even_if_a_step_prints(self):
        events, db = self.built()
        primitives = built_primitives(events)
        primitives["narrow_allowlist"] = lambda p: print(f"chatty {SENTINELS['slug']}")
        result = self.invoke(db=db, primitives=primitives, subprocess_run=fake_run)
        self.assertEqual(result.lines, 1)
        self.assertNotIn("chatty", result.stdout)


# ── AC-24: a trip that was never built ────────────────────────────────────────────────────────────────────────────────────

class NeverBuilt(HostCase):
    def test_every_host_step_is_nothing_to_do_and_no_host_is_contacted(self):
        # Every host-facing primitive is a tripwire (HostCase), and so is subprocess, the network and the client of the
        # trip-container host: any call fails the test by name.
        with mock.patch.object(tm, "_client", forbidden("_client")):
            result = self.invoke(db=FakeDb(request={"choice": "delete_draft"}, bindings=1, tokens=1))
        self.assertEqual(result.code, 0, result.stdout + result.stderr)
        results = {name: step["result"] for name, step in result.steps.items()}
        for name in ("backup", "pin", "allowlist", "gateway", "bridge", "bridge route", "infra", "documents",
                     "deploy dir", "profile", "confirm down"):
            self.assertEqual(results[name], "nothing to do", name)
        self.assertEqual(results["group notice"], "nothing to do")
        self.assertIn("database", results, "the control plane's own rows are still closed")
        self.assertEqual([r for r in results.values() if r != "nothing to do"], ["done"], "only the database step did anything")

    def test_the_database_step_still_closes_what_the_control_plane_holds(self):
        db = FakeDb(request={"choice": "delete_draft"}, bindings=2, tokens=1)
        result = self.invoke(db=db)
        self.assertEqual(result.steps["database"]["result"], "done")
        self.assertEqual(db.events, ["database", "telegram links"])
        tx = [s for s in db.sql if s.startswith("BEGIN;\n") and "SET slug" in s][0]
        self.assertNotIn("telegram_organizer_trip_links", tx, "the links are a step of their own, not in this transaction")
        self.assertIn("SET slug = 'retired-sentinel-slug-zq9-", tx)

    def test_run_again_after_it_finished_everything_is_nothing_to_do(self):
        db = FakeDb(request={"choice": "delete_draft"}, slug="retired-sentinel-slug-zq9-20261227", bindings=0)
        result = self.invoke(db=db)
        self.assertEqual(result.code, 0)
        self.assertEqual({s["result"] for s in result.answer["steps"]}, {"nothing to do"})


    def test_a_removal_that_failed_late_and_lost_its_local_traces_is_asked_again_not_called_nothing_to_do(self):
        # Run one got as far as deleting the deploy dir, the profile dir and the originals, then failed at "confirm down".
        # Run two sees none of them. If it read that as "never built" it would answer "nothing to do" throughout while a
        # gateway might still be up. For a REMOVAL the hosts are asked; only a DRAFT is judged by what is on disk.
        events = []
        primitives = built_primitives(events)           # no profile dir, no deploy dir: nothing local at all
        result = self.invoke(db=FakeDb(slug=SENTINELS["slug"], bound=SENTINELS["profile"]), primitives=primitives,
                             subprocess_run=fake_run)
        self.assertIn("confirm down", events, "the gateway was asked about, not assumed gone")
        self.assertIn("backup", events)
        self.assertEqual(result.steps["confirm down"]["result"], "done")

    def test_the_same_second_run_fails_again_when_the_gateway_is_still_there(self):
        events = []
        primitives = built_primitives(events)
        primitives["confirm_gateway_down"] = lambda *a, **k: False
        result = self.invoke(db=FakeDb(slug=SENTINELS["slug"], bound=SENTINELS["profile"]), primitives=primitives,
                             subprocess_run=fake_run)
        self.assertEqual((result.code, result.answer["failed_step"]), (1, "confirm down"))


# ── AC-25: both placements ────────────────────────────────────────────────────────────────────────────────────────────────

sys.path.insert(0, str(Path(__file__).resolve().parent))
import trip_container_fixtures as fx  # noqa: E402

REAL_CONTAINER_ADAPTER = tm.container_adapter
LXC_RAW = {
    "version": 1, "name": "japan-2026",
    "proxmox": {"node": "pve", "vmid": "205", "lxc": {
        "name": "trip-japan-2026", "template": "t", "storage": "s", "cores": 2, "memory_mb": 1024, "disk_gb": 8,
        "bridge": "vmbr0", "ipv4": "192.0.2.210/24", "gateway": "192.0.2.1", "nameserver": "192.0.2.2",
        "nfs_host_dir": f"/mnt/pve/nfs/{TID}", "nfs_mount_path": f"/nfs/{TID}"}},
    "npm": {"hostname": "japan-2026.example.invalid", "forward_host": "192.0.2.210", "forward_port": 8080},
    "cloudflare": {"tunnel_id": "t", "hostname": "japan-2026.example.invalid", "service": "http://127.0.0.1:8080"},
}
LXC_ENV = {name: "set" for name in tm.LXC_ENV}


class Placements(HostCase):
    def write_topology(self, text):
        (self.tmp / "trips" / "japan-2026").mkdir(parents=True, exist_ok=True)
        (self.tmp / "trips" / "japan-2026" / "topology.yaml").write_text(text)

    def test_a_vm_container_trip_is_removed_through_the_hosts_remove_verb_and_its_store_stays(self):
        self.write_topology(fx.container_topology_text())
        store = self.tmp / "nfs"
        store.mkdir()
        host_double, adapter = fx.host_with_trip(store, "japan-2026")
        (self.tmp / "profiles" / "japan2026").mkdir()
        events: list[str] = []
        primitives = {**built_primitives(events), "container_adapter": lambda: adapter}
        db = FakeDb(trip_id=fx.TRIP_ID, slug="japan-2026", bound="japan2026", request={"trip_id": fx.TRIP_ID})
        request = {**REQUEST, "trip_id": fx.TRIP_ID}
        env = {**ENV, "KINERARY_NFS_ROOT": str(store)}
        result = self.invoke(request, db=db, env=env, primitives=primitives, subprocess_run=fake_run)
        self.assertEqual(result.code, 0, result.stdout + result.stderr)
        self.assertEqual(result.steps["infra"]["result"], "done")
        self.assertEqual(result.steps["infra"]["counts"], {"container_removed": 1})
        self.assertEqual([r["verb"] for r in host_double.requests], ["remove"], "one request to the host, and it was `remove`")
        self.assertTrue((store / fx.TRIP_ID).is_dir(), "the trip's directory on the document store stays (S3 retires it)")
        self.assertNotIn("japan-2026", result.stdout, "no slug in the answer")
        # and again: the container is already gone, which is a success that has nothing to do
        again = self.invoke(request, db=FakeDb(trip_id=fx.TRIP_ID, slug="retired-japan-2026-20261227", bindings=0,
                                               request={"trip_id": fx.TRIP_ID}), env=env,
                            primitives={**primitives}, subprocess_run=fake_run)
        self.assertEqual(again.code, 0, again.stdout + again.stderr)

    def test_a_vm_container_trip_on_a_host_that_is_not_set_up_is_refused_before_any_step(self):
        self.write_topology(fx.container_topology_text())
        db = FakeDb(trip_id=fx.TRIP_ID, slug="japan-2026", request={"trip_id": fx.TRIP_ID})
        with mock.patch.object(tm, "_client", lambda: fx.client):
            result = self.invoke({**REQUEST, "trip_id": fx.TRIP_ID}, db=db,
                                 primitives={"container_adapter": REAL_CONTAINER_ADAPTER})
        self.assertRefused(result, "container_host_unconfigured")
        self.nothing_was_done(db)

    def test_a_vm_container_topology_that_is_not_this_trips_is_refused(self):
        self.write_topology(fx.container_topology_text(trip_id="trip_ffffffffffffffffffffffffffffffff"))
        db = FakeDb(trip_id=fx.TRIP_ID, slug="japan-2026", request={"trip_id": fx.TRIP_ID})
        result = self.invoke({**REQUEST, "trip_id": fx.TRIP_ID}, db=db)
        self.assertRefused(result, "topology_mismatch")
        self.nothing_was_done(db)

    def fake_prov(self, log):
        class Proxmox:
            alive = True
            ssh = mock.Mock()

            def inspect(inner, spec):
                return {"vmid": "205", "name": spec.name} if inner.alive else None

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

    def test_an_lxc_trip_is_removed_outside_in_through_the_provisioner(self):
        import yaml
        self.write_topology(yaml.safe_dump(LXC_RAW, sort_keys=False))
        (self.tmp / "profiles" / "japan2026").mkdir()
        log: list[str] = []
        prov = self.fake_prov(log)
        events: list[str] = []
        primitives = {**built_primitives(events), "build_provisioner": lambda topo=None: prov,
                      "infra_state": lambda p, t: {"lxc": prov.proxmox.inspect(t.lxc), "npm": None, "dns": [], "ingress": False}}
        db = FakeDb(slug="japan-2026", bound="japan2026")
        result = self.invoke(db=db, env={**ENV, **LXC_ENV}, primitives=primitives, subprocess_run=fake_run)
        self.assertEqual(result.code, 0, result.stdout + result.stderr)
        self.assertEqual(log, ["cloudflare.delete", "npm.delete", "lxc.delete"])
        self.assertEqual(result.steps["infra"]["result"], "done")

    def test_an_lxc_trip_on_a_host_with_no_proxmox_settings_is_refused_not_pointed_at_a_default(self):
        import yaml
        self.write_topology(yaml.safe_dump(LXC_RAW, sort_keys=False))
        for missing in tm.LXC_ENV:
            with self.subTest(missing=missing):
                env = {**ENV, **{k: v for k, v in LXC_ENV.items() if k != missing}}
                with mock.patch.dict(os.environ, {}, clear=False):
                    os.environ.pop(missing, None)
                    db = FakeDb(slug="japan-2026", bound="japan2026")
                    result = self.invoke(db=db, env=env)
                self.assertRefused(result, "provisioner_unconfigured")
                self.nothing_was_done(db)

    def test_the_modules_deployment_defaults_are_empty_so_only_the_command_line_has_any(self):
        self.assertEqual(tm.DEPLOYMENT_DEFAULTS, {})
        text = (ROOT / "scripts" / "trip_teardown.py").read_text(encoding="utf-8") + (ROOT / "scripts" / "trip-teardown-host.py").read_text(encoding="utf-8")
        import re
        self.assertIsNone(re.search(r"192\.168\.|id_ed25519_[a-z]|/opt/(kinerary|hermes-data)", text),
                          "the module and the forced command name no host, address or key (hard rule 6)")


# ── the interviewer's quiet (spec point 6) ────────────────────────────────────────────────────────────────────────────────

class InterviewerQuiet(unittest.TestCase):
    def clock(self):
        now = [0.0]
        slept = []
        return (lambda s: (slept.append(s), now.__setitem__(0, now[0] + s)),), now, slept

    def wait(self, busy, *, recheck=None):
        (sleep,), now, slept = self.clock()
        answers = list(busy)
        with mock.patch.object(tm, "interviewer_busy", lambda trip: answers.pop(0) if answers else 0):
            result = tm.wait_for_quiet_interviewer(TID, sleep=sleep, monotonic=lambda: now[0], recheck=recheck)
        return result, slept

    def test_no_other_interview_in_the_last_five_minutes_means_no_wait(self):
        result, slept = self.wait([0])
        self.assertEqual((result, slept), ({"waited_s": 0, "gave_up": 0}, []))

    def test_it_waits_until_the_interviewer_has_been_quiet(self):
        result, slept = self.wait([2, 1, 1, 0])
        self.assertEqual(result["gave_up"], 0)
        self.assertEqual(slept, [tm.INTERVIEWER_POLL_SECONDS] * 3)
        self.assertEqual(result["waited_s"], 3 * tm.INTERVIEWER_POLL_SECONDS)

    def test_it_gives_up_after_an_hour_and_says_so(self):
        result, slept = self.wait([1] * 10000)
        self.assertEqual(result["gave_up"], 1)
        self.assertGreaterEqual(result["waited_s"], tm.INTERVIEWER_WAIT_LIMIT)
        self.assertLessEqual(sum(slept), tm.INTERVIEWER_WAIT_LIMIT)

    def test_a_lease_that_ends_during_the_wait_stops_it(self):
        leases = iter([True, False])
        with self.assertRaises(tm.LeaseLost):
            self.wait([1, 1, 1], recheck=lambda: next(leases))

    def test_the_query_is_about_other_trips_open_unconfirmed_interviews_with_a_recent_turn(self):
        seen = []
        with mock.patch.object(tm, "psql", lambda sql: seen.append(sql) or "3"):
            self.assertEqual(tm.interviewer_busy(TID), 3)
        self.assertIn(f"trip_id <> '{TID}'", seen[0])
        self.assertIn("expired_at IS NULL", seen[0])
        self.assertIn("state <> 'confirmed'", seen[0])
        self.assertIn(f"interval '{tm.INTERVIEWER_QUIET_SECONDS} seconds'", seen[0])

    def test_the_wait_happens_only_on_the_request_path_and_only_when_the_profile_is_listed(self):
        for mode, listed, waits in (("request", True, 1), ("request", False, 0), ("cli", True, 0)):
            with self.subTest(mode=mode, listed=listed):
                run = tm.Run({**{"id": TID, "slug": "s", "orig": "s", "profile": "sprofile"}}, mode=mode)
                waited = []
                with mock.patch.object(tm, "interviewer_allows", lambda p: listed), \
                        mock.patch.object(tm, "narrow_allowlist", lambda p: None), \
                        mock.patch.object(tm, "wait_for_quiet_interviewer", lambda *a, **k: waited.append(1) or {"waited_s": 0, "gave_up": 0}):
                    outcome = tm.step_allowlist(run)
                self.assertEqual(len(waited), waits)
                self.assertEqual(outcome.result, "done" if listed else "nothing to do")

    def test_a_lost_lease_means_the_interviewer_is_not_restarted(self):
        run = tm.Run({"id": TID, "slug": "s", "orig": "s", "profile": "sprofile"}, mode="request")
        narrowed = []
        with mock.patch.object(tm, "interviewer_allows", lambda p: True), \
                mock.patch.object(tm, "narrow_allowlist", lambda p: narrowed.append(p)), \
                mock.patch.object(tm, "wait_for_quiet_interviewer", forbidden_lease):
            outcome = tm.step_allowlist(run)
        self.assertEqual((outcome.result, outcome.code, narrowed), ("failed", "lease_lost", []))


def forbidden_lease(*_a, **_k):
    raise tm.LeaseLost()


# ── AC-23: one line per Telegram group, before the disconnect ─────────────────────────────────────────────────────────────

class GroupNotice(HostCase):
    GROUPS = ["-1001111111111", "-1002222222222"]

    def run_notice(self, *, language="en", choice="remove_all", fail=(), groups=None, sender_ok=True):
        sent, events = [], []
        db = FakeDb(request={"choice": choice}, language=language, groups=self.GROUPS if groups is None else groups)
        db.events = events

        def make_sender():
            def send(chat, text):
                events.append("send")
                if chat in fail:
                    raise urllib.error.URLError(f"https://api.telegram.org/bot{SENTINELS['token']}/sendMessage")
                sent.append((chat, text))
            return send
        (self.tmp / "profiles" / "sentinelprofilezq9").mkdir(exist_ok=True)
        (self.tmp / "trips" / "sentinel-slug-zq9").mkdir(exist_ok=True)
        db.bound = SENTINELS["profile"]
        result = self.invoke(db=db, primitives=built_primitives([]), sender=make_sender, subprocess_run=fake_run)
        return result, sent, events

    def test_one_line_to_each_open_telegram_group_in_the_trips_language_before_the_database_step(self):
        for language, expected in (("en", tm.GROUP_NOTICE[("remove", "en")]), ("he", tm.GROUP_NOTICE[("remove", "he")])):
            with self.subTest(language=language):
                result, sent, events = self.run_notice(language=language)
                self.assertEqual(result.code, 0)
                self.assertEqual(sent, [(g, expected) for g in self.GROUPS])
                self.assertEqual(events, ["send", "send", "database", "telegram links"], "both lines went before the transaction that closes the bindings, and the links end after it")
                self.assertEqual(result.steps["group notice"]["counts"], {"groups": 2, "sent": 2, "failed": 0})

    def test_the_texts_are_the_owners_words(self):
        self.assertEqual(tm.GROUP_NOTICE[("remove", "en")], "This trip was removed. Its site and companion are closed.")
        self.assertEqual(tm.GROUP_NOTICE[("remove", "he")], "הטיול הוסר. האתר והעוזר שלו נסגרו.")
        self.assertEqual(tm.GROUP_NOTICE[("archive", "en")], "This trip was moved to the archive. Its site and companion are closed.")
        self.assertEqual(tm.GROUP_NOTICE[("archive", "he")], "הטיול הועבר לארכיון. האתר והעוזר שלו נסגרו.")
        self.assertEqual(tm.notice_text("archive", "he"), tm.GROUP_NOTICE[("archive", "he")])
        self.assertEqual(tm.notice_text("delete_draft", "he"), tm.GROUP_NOTICE[("remove", "he")])
        self.assertEqual(tm.notice_text("remove_all", "fr"), tm.GROUP_NOTICE[("remove", "en")], "anything but he is English")

    def test_the_query_selects_open_telegram_groups_only(self):
        seen = []
        with mock.patch.object(tm, "psql", lambda sql: seen.append(sql) or "-1001\n-1002\nnot-a-chat"):
            self.assertEqual(tm.open_telegram_groups(TID), ["-1001", "-1002"])
        self.assertIn("platform = 'telegram'", seen[0])
        self.assertIn("chat_id ~ '^-[0-9]{1,20}$'", seen[0])
        self.assertIn("closed_at IS NULL", seen[0])

    def test_a_group_whose_send_fails_is_counted_and_logged_and_does_not_stop_the_close(self):
        result, sent, events = self.run_notice(fail=(self.GROUPS[0],))
        self.assertEqual(result.code, 0, "a failed notice is not a failed teardown")
        self.assertEqual([c for c, _ in sent], [self.GROUPS[1]])
        self.assertEqual(result.steps["group notice"]["counts"], {"groups": 2, "sent": 1, "failed": 1})
        self.assertEqual(result.steps["group notice"]["code"], "send_failed")
        self.assertEqual(result.steps["database"]["result"], "done", "the database step ran after the failed send")
        self.assertIn("URLError", result.stderr)
        self.assertNotIn(SENTINELS["token"], result.stdout + result.stderr, "the token is in the exception text and nowhere else")

    def test_no_sender_is_a_loud_count_not_a_silent_skip(self):
        db = FakeDb(groups=self.GROUPS, request={"choice": "delete_draft"})

        def unavailable():
            raise tm.SenderUnavailable("no_token_file")
        result = self.invoke(db=db, sender=unavailable)
        self.assertEqual(result.code, 0)
        self.assertEqual(result.steps["group notice"]["counts"], {"groups": 2, "sent": 0, "failed": 2})
        self.assertEqual(result.steps["group notice"]["code"], "no_token_file")

    def test_a_trip_with_no_open_telegram_group_sends_nothing(self):
        result, sent, _events = self.run_notice(groups=[])
        self.assertEqual((sent, result.steps["group notice"]["result"]), ([], "nothing to do"))

    def test_the_command_line_never_sends_one(self):
        self.assertEqual(next(s for s in tm.STEPS if s.name == "group notice").modes, ("request",))

    def test_the_real_sender_posts_one_message_and_keeps_the_token_to_itself(self):
        token_file = self.tmp / "token"
        token_file.write_text(SENTINELS["token"] + "\n")
        requests = []

        class Reply:
            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

            def read(self):
                return b'{"ok": true, "result": {}}'

        def fake_urlopen(request, timeout=None):
            requests.append((request.full_url, request.data, request.get_method(), timeout))
            return Reply()
        send = tm.telegram_sender({"KINERARY_TELEGRAM_TOKEN_FILE": str(token_file)}, urlopen=fake_urlopen)
        send("-1001111111111", "hello")
        (url, body, method, timeout), = requests
        self.assertEqual(url, f"https://api.telegram.org/bot{SENTINELS['token']}/sendMessage")
        self.assertEqual((json.loads(body), method), ({"chat_id": -1001111111111, "text": "hello"}, "POST"))
        self.assertTrue(timeout and timeout <= 30, "a send is bounded")

    def test_the_real_sender_is_unavailable_rather_than_guessing(self):
        good, junk = self.tmp / "good", self.tmp / "junk"
        good.write_text(SENTINELS["token"])
        junk.write_text("not a token")
        cases = [({}, "no_token_file"), ({"KINERARY_TELEGRAM_TOKEN_FILE": str(self.tmp / "absent")}, "token_unreadable"),
                 ({"KINERARY_TELEGRAM_TOKEN_FILE": str(junk)}, "token_malformed")]
        for root in ("http://example.invalid", "ftp://127.0.0.1", "https://"):
            cases.append(({"KINERARY_TELEGRAM_TOKEN_FILE": str(good), "TELEGRAM_API_ROOT": root}, "api_root_refused"))
        for env, code in cases:
            with self.subTest(code=code, env=sorted(env)):
                with self.assertRaises(tm.SenderUnavailable) as ctx:
                    tm.telegram_sender(env, urlopen=forbidden("urlopen"))
                self.assertEqual(str(ctx.exception), code)
                self.assertNotIn(SENTINELS["token"], str(ctx.exception))

    def test_a_telegram_reply_that_is_not_ok_is_a_failure(self):
        token_file = self.tmp / "token"
        token_file.write_text(SENTINELS["token"])

        class Reply:
            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

            def read(self):
                return b'{"ok": false}'
        send = tm.telegram_sender({"KINERARY_TELEGRAM_TOKEN_FILE": str(token_file)}, urlopen=lambda r, timeout=None: Reply())
        with self.assertRaises(RuntimeError):
            send("-1001111111111", "hello")


# ── the Telegram links and the database step's SQL ────────────────────────────────────────────────────────────────────────

class LinksAreRevokedInTheOneTransaction(unittest.TestCase):
    def transaction(self):
        seen = []
        with mock.patch.object(tm, "psql", lambda sql: seen.append(sql) or "0"):
            tm.retire_in_db({"id": TID, "slug": "japan-2026", "orig": "japan-2026"})
        return [s for s in seen if s.startswith("BEGIN;")][0], seen

    def test_the_owners_request_revokes_both_link_kinds_and_ends_their_sessions_in_a_transaction_of_their_own(self):
        seen = []
        with mock.patch.object(tm, "psql", lambda sql: seen.append(sql) or "0|0|0"):
            counts = tm.revoke_telegram_links(TID)
        self.assertEqual(counts, {"organizer_links": 0, "member_links": 0, "sessions": 0})
        tx = seen[0]
        for snippet in ("UPDATE control_plane.telegram_organizer_trip_links", "UPDATE control_plane.telegram_member_links",
                        "UPDATE control_plane.web_sessions", "telegram_link_id IN (", "ORDER BY id FOR UPDATE"):
            self.assertIn(snippet, tx)
        self.assertNotIn("control_plane.trips ", tx.replace("telegram_organizer_trip_links", "").replace("trip_id", ""),
                         "the link transaction never writes `trips`: that edge is what deadlocked")
        self.assertNotIn("UPDATE control_plane.trips", tx)
        self.assertLess(tx.index("FOR UPDATE"), tx.index("UPDATE control_plane.telegram_organizer_trip_links"),
                        "the rows are locked in id order BEFORE any is written")

    def test_neither_transaction_holds_the_other(self):
        db, tx = self.transaction()[1], self.transaction()[0]
        self.assertEqual(len([s for s in db if s.startswith("BEGIN;")]), 1, "the database step is still one transaction")
        for snippet in ("telegram_organizer_trip_links", "telegram_member_links", "web_sessions"):
            self.assertNotIn(snippet, tx)
        self.assertNotIn("revoke_telegram_links", tm.DB_ORDER)

    def test_a_link_revoke_that_says_nothing_is_a_failure_not_a_zero(self):
        with mock.patch.object(tm, "psql", lambda sql: "BEGIN\nCOMMIT"), self.assertRaises(RuntimeError):
            tm.revoke_telegram_links(TID)

    def test_the_reason_is_one_both_tables_already_allow(self):
        self.assertIn("revoked_reason = 'membership_ended'", tm.REVOKE_TELEGRAM_LINKS)
        migration = (ROOT / "control-plane" / "db" / "migrations").glob("*.sql")
        text = "\n".join(p.read_text(encoding="utf-8") for p in migration)
        self.assertGreaterEqual(text.count("'membership_ended'"), 2, "the reason this relies on exists in the schema")


# ── a real PostgreSQL ─────────────────────────────────────────────────────────────────────────────────────────────────────

def _db_url():
    url = os.environ.get("CONTROL_PLANE_TEST_DATABASE_URL")
    if not url:
        return None
    if "test" not in url.rsplit("/", 1)[-1].lower():
        raise RuntimeError("CONTROL_PLANE_TEST_DATABASE_URL does not name a database that says it is for tests")
    return url


try:
    import psycopg
except ImportError:  # pragma: no cover - the plain environment
    psycopg = None


@unittest.skipUnless(psycopg and _db_url(), "needs psycopg and CONTROL_PLANE_TEST_DATABASE_URL (a database whose name says test)")
class AgainstPostgres(HostCase):
    """The request row's checks, the notice's selection and the database step's transaction, run by the database that will
    run them. The schema is dropped and rebuilt from the migrations, so this database is the suite's own."""

    @classmethod
    def setUpClass(cls):
        cls.conn = psycopg.connect(_db_url(), autocommit=True)
        cls.conn.execute("DROP SCHEMA IF EXISTS control_plane CASCADE")
        for sql_file in sorted((ROOT / "control-plane" / "db" / "migrations").glob("*.sql")):
            with cls.conn.transaction():
                cls.conn.execute(sql_file.read_text(encoding="utf-8"))

    @classmethod
    def tearDownClass(cls):
        cls.conn.close()

    def real_psql(self, sql):
        try:
            cur = self.conn.execute(sql)
            rows = []
            while True:           # a multi-statement script has one result set per statement, as psql prints them all
                if cur.description:
                    rows.extend(cur.fetchall())
                if not cur.nextset():
                    break
        except Exception as exc:
            with contextlib.suppress(Exception):
                self.conn.execute("ROLLBACK")
            raise RuntimeError(f"psql failed: {str(exc)[:200]}") from None
        def cell(v):          # what psql -At prints: json as its text, booleans as t/f, NULL as nothing
            if v is None:
                return ""
            if isinstance(v, (dict, list)):
                return json.dumps(v)
            return "t" if v is True else "f" if v is False else str(v)
        return "\n".join("|".join(cell(v) for v in row) for row in rows)

    def setUp(self):
        super().setUp()
        self.reseed()

    def reseed(self):
        self.conn.execute("TRUNCATE control_plane.users, control_plane.trips, control_plane.trip_deletion_requests CASCADE")
        self.seed()

    def seed(self, *, lifecycle="active"):
        q = self.conn.execute
        q("INSERT INTO control_plane.users (id, status, display_name) VALUES ('user_owner0001', 'active', 'o'), "
          "('user_member001', 'active', 'm'), ('user_coorg0001', 'active', 'c')")
        q("INSERT INTO control_plane.trips (id, slug, lifecycle_state, companion_intro, deletion_requested_at) VALUES "
          "(%s, 'sentinel-slug-zq9', %s, '{\"language\": \"he\"}', now()), "
          "('trip_otherother1', 'other-trip', 'ready_private', NULL, NULL)", (TID, lifecycle))
        q("INSERT INTO control_plane.trip_memberships (id, trip_id, user_id, role, status, dashboard_access) VALUES "
          "('mem_owner00001', %s, 'user_owner0001', 'owner', 'active', true), "
          "('mem_coorg00001', %s, 'user_coorg0001', 'organizer', 'active', true), "
          "('mem_member0001', %s, 'user_member001', 'member', 'active', false)", (TID, TID, TID))
        wa_g, wa_p, wa_other = ("wa_" + c * 32 + suffix for c, suffix in (("a", "@g"), ("b", "@p"), ("c", "@g")))
        q("INSERT INTO control_plane.telegram_chat_bindings (id, chat_id, trip_id, platform, hermes_profile, transport_address, phone_last4) VALUES "
          "('bnd_tggroup01', '-1001111111111', %s, 'telegram', 'sentinelslugzq9', NULL, NULL), "
          "('bnd_tggroup02', '-1002222222222', %s, 'telegram', NULL, NULL, NULL), "
          "('bnd_tgprivate1', '4242424242', %s, 'telegram', NULL, NULL, NULL), "
          "('bnd_wagroup001', %s, %s, 'whatsapp', NULL, 'wa-address-1', NULL), "
          "('bnd_waprivate1', %s, %s, 'whatsapp', NULL, 'wa-address-2', '1234'), "
          "('bnd_othergroup1', '-1009999999999', 'trip_otherother1', 'telegram', NULL, NULL, NULL)",
          (TID, TID, TID, wa_g, TID, wa_p, TID))
        digest = "sha256:" + "d" * 64
        q("INSERT INTO control_plane.telegram_group_binding_tokens (id, trip_id, token_digest, issued_to_telegram_user_id, expires_at) "
          "VALUES ('gbt_abcdefgh12', %s, %s, '4242424242', now() + interval '7 days')", (TID, digest))
        q("INSERT INTO control_plane.chat_binding_codes (id, trip_id, platform, kind, issued_by_user_id, code_digest, expires_at) "
          "VALUES ('cbc_abcdefgh12', %s, 'whatsapp', 'group', 'user_owner0001', %s, now() + interval '1 day')", (TID, "sha256:" + "e" * 64))
        q("INSERT INTO control_plane.telegram_organizer_trip_links (id, user_id, trip_id, telegram_subject_digest, verified_via) "
          "VALUES ('otl_abcdefgh12', 'user_owner0001', %s, %s, 'dashboard_link_token')", (TID, digest))
        q("INSERT INTO control_plane.telegram_member_links (id, user_id, trip_id, telegram_subject_digest, verified_via) "
          "VALUES ('mtl_abcdefgh12', 'user_member001', %s, %s, 'mini_app_trip_password')", (TID, digest))
        for sid, link in (("wsess_organizer1", "otl_abcdefgh12"), ("wsess_member0001", "mtl_abcdefgh12"), ("wsess_plain00001", None)):
            q("INSERT INTO control_plane.web_sessions (id, user_id, token_digest, csrf_digest, expires_at, telegram_link_id) "
              "VALUES (%s, 'user_owner0001', %s, %s, now() + interval '1 day', %s)",
              (sid, "sha256:" + sid.encode().hex().ljust(64, "0")[:64], digest, link))
        self.new_request()

    def new_request(self, **overrides):
        row = {"id": RID, "choice": "delete_draft", "requested_by": "user_owner0001", "sign_in_method": "password",
               "running_now": False, "safe_word_confirmed": False, "state": "closing",
               "lease_owner": "worker-1", "lease": "now() + interval '10 minutes'"}
        row.update(overrides)
        self.conn.execute("DELETE FROM control_plane.trip_deletion_requests WHERE id = %s", (RID,))
        lease = row.pop("lease")
        owner = row.pop("lease_owner")
        self.conn.execute(
            f"INSERT INTO control_plane.trip_deletion_requests (id, trip_id, choice, requested_by, sign_in_method, running_now, "
            f"safe_word_confirmed, state, lease_owner, lease_expires_at) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, "
            f"{'NULL' if owner is None else lease})",
            (row["id"], TID, row["choice"], row["requested_by"], row["sign_in_method"], row["running_now"],
             row["safe_word_confirmed"], row["state"], owner))

    def count(self, sql, *args):
        return self.conn.execute(sql, args).fetchone()[0]

    def real_run(self, *, sender=None, db=None):
        class Real:
            sql: list = []

            def __call__(inner, sql):
                inner.sql.append(sql)
                return self.real_psql(sql)
        real = db or Real()
        real.sql = []
        return self.invoke(db=real, sender=sender), real

    # the request row's checks, by the database's own SQL

    def test_the_real_row_that_passes_runs_and_each_way_it_can_fail_is_refused_with_nothing_changed(self):
        open_before = self.count("SELECT count(*) FROM control_plane.telegram_chat_bindings WHERE closed_at IS NULL")
        mutations = [
            ("not_claimed", "UPDATE control_plane.trip_deletion_requests SET lease_owner = NULL, lease_expires_at = NULL"),
            ("lease_expired", "UPDATE control_plane.trip_deletion_requests SET lease_expires_at = now() - interval '1 minute'"),
            ("state_mismatch", "UPDATE control_plane.trip_deletion_requests SET state = 'requested'"),
            ("choice_mismatch", "UPDATE control_plane.trip_deletion_requests SET choice = 'archive'"),
            ("not_owner", "UPDATE control_plane.trip_deletion_requests SET requested_by = 'user_coorg0001'"),
            ("not_owner", "UPDATE control_plane.trip_deletion_requests SET requested_by = 'user_member001'"),
            ("not_owner", "UPDATE control_plane.trip_memberships SET status = 'revoked' WHERE id = 'mem_owner00001'"),
            ("not_owner", "UPDATE control_plane.trip_memberships SET dashboard_access = false WHERE id = 'mem_owner00001'"),
            ("trip_not_marked", "UPDATE control_plane.trips SET deletion_requested_at = NULL WHERE id = '%s'" % TID),
            ("request_not_found", "DELETE FROM control_plane.trip_deletion_requests"),
        ]
        for reason, sql in mutations:
            with self.subTest(reason=reason, sql=sql[:70]):
                self.conn.execute("DELETE FROM control_plane.trip_deletion_requests")
                self.conn.execute("UPDATE control_plane.trips SET deletion_requested_at = now() WHERE id = %s", (TID,))
                self.conn.execute("UPDATE control_plane.trip_memberships SET status = 'active', dashboard_access = true WHERE id = 'mem_owner00001'")
                self.new_request()
                self.conn.execute(sql)
                result, _ = self.real_run()
                self.assertRefused(result, reason)
                self.assertEqual(self.count("SELECT count(*) FROM control_plane.telegram_chat_bindings WHERE closed_at IS NULL"), open_before)
                self.assertEqual(self.count("SELECT slug FROM control_plane.trips WHERE id = %s", TID), "sentinel-slug-zq9")

    def test_the_database_will_not_even_record_a_request_without_a_full_session_or_the_safe_word(self):
        for bad in ({"sign_in_method": "telegram"}, {"sign_in_method": "email_link"},
                    {"running_now": True, "safe_word_confirmed": False}):
            with self.subTest(bad=bad), self.assertRaises(psycopg.errors.CheckViolation):
                self.new_request(**bad)

    def test_an_active_provision_job_is_refused_and_a_finished_one_is_not(self):
        # Every state the table's CHECK allows, read from the database itself: a state added later is judged here, and the
        # check fails closed (a provision job that is not in a terminal state is a build in flight), never open.
        allowed = self.conn.execute(
            "SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid = 'control_plane.jobs'::regclass "
            "AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%state = ANY%'").fetchone()[0]
        states = sorted(set(re.findall(r"'([a-z_]+)'::text", allowed)))
        terminal = {"succeeded", "failed", "cancelled"}
        self.assertTrue({"queued", "leased", "running", "waiting", "waiting_for_user_action"} <= set(states), states)
        for state, refused in [(st, st not in terminal) for st in states]:
            with self.subTest(state=state):
                self.reseed()
                self.conn.execute("INSERT INTO control_plane.plans (id, trip_id, kind, digest, status) VALUES "
                                  "('plan_abcdefgh12', %s, 'provision', %s, 'executed')", (TID, "sha256:" + "a" * 64))
                self.conn.execute("INSERT INTO control_plane.jobs (id, trip_id, plan_id, job_type, idempotency_key, correlation_id, "
                                  "state, safe_error_code) VALUES ('job_abcdefgh12', %s, 'plan_abcdefgh12', 'provision', 'k', "
                                  "'corr_abcdefgh12', %s, CASE WHEN %s = 'failed' THEN 'SOME_CODE' END)", (TID, state, state))
                result, _ = self.real_run(sender=lambda: (lambda chat, text: None))
                if refused:
                    self.assertRefused(result, "build_active")
                    self.assertEqual(self.count("SELECT count(*) FROM control_plane.telegram_chat_bindings WHERE trip_id = %s AND closed_at IS NULL", TID), 5)
                else:
                    self.assertEqual(result.code, 0, result.stdout)

    def test_a_job_that_is_not_a_provision_job_does_not_hold_a_removal_up_forever(self):
        # The route that took the request refuses on any job in a busy state; a job of another kind in a state that route
        # does not count must not make this command refuse for ever.
        self.reseed()
        self.conn.execute("INSERT INTO control_plane.plans (id, trip_id, kind, digest, status) VALUES "
                          "('plan_abcdefgh12', %s, 'provision', %s, 'executed')", (TID, "sha256:" + "a" * 64))
        self.conn.execute("INSERT INTO control_plane.jobs (id, trip_id, plan_id, job_type, idempotency_key, correlation_id, state) "
                          "VALUES ('job_abcdefgh12', %s, 'plan_abcdefgh12', 'cleanup', 'k', 'corr_abcdefgh12', 'waiting')", (TID,))
        result, _ = self.real_run(sender=lambda: (lambda chat, text: None))
        self.assertEqual(result.code, 0, result.stdout)

    # a rollout in progress (the other half of trip-rollout.py's own check of the removal mark)

    def add_rollout(self, *, trip_id=TID, started="now()", result="running"):
        self.conn.execute("INSERT INTO control_plane.releases (id, source_revision, artifact_digest, application_schema, "
                          "data_schema_min, data_schema_max, status) VALUES ('rls_abcdefgh12', %s, %s, 1, 1, 1, 'candidate') "
                          "ON CONFLICT DO NOTHING", ("a" * 40, "sha256:" + "1" * 64))
        self.conn.execute(
            f"INSERT INTO control_plane.trip_rollouts (id, trip_id, to_release_id, steps, result, actor, plan_digest, started_at, finished_at) "
            f"VALUES ('rollout_' || substr(md5(random()::text), 1, 16), %s, 'rls_abcdefgh12', '[\"site\"]', %s, 'cli:test', %s, {started}, "
            f"CASE WHEN %s = 'running' THEN NULL ELSE now() END)", (trip_id, result, "sha256:" + "2" * 64, result))

    def test_a_rollout_in_progress_is_refused_with_nothing_changed(self):
        self.add_rollout()
        result, _ = self.real_run()
        self.assertRefused(result, "rollout_active")
        self.assertEqual(self.count("SELECT count(*) FROM control_plane.telegram_chat_bindings WHERE trip_id = %s AND closed_at IS NULL", TID), 5)
        self.assertEqual(self.count("SELECT slug FROM control_plane.trips WHERE id = %s", TID), "sentinel-slug-zq9")

    def test_a_finished_rollout_an_abandoned_one_and_another_trips_do_not_hold_the_close_back(self):
        for label, kwargs in (("finished", dict(result="ok")), ("older than the rollout's own limit", dict(started="now() - interval '5 hours'")),
                              ("another trip's", dict(trip_id="trip_otherother1"))):
            with self.subTest(label):
                self.reseed()
                self.add_rollout(**kwargs)
                result, _ = self.real_run(sender=lambda: (lambda chat, text: None))
                self.assertEqual(result.code, 0, result.stdout + result.stderr)

    def test_a_rollout_that_appears_while_the_close_runs_stops_it_before_the_next_step(self):
        sent = []

        def make_sender():
            def send(chat, text):
                if not sent:
                    self.add_rollout()
                sent.append(chat)
            return send

        result, _ = self.real_run(sender=make_sender)
        self.assertEqual(result.code, 1, result.stdout + result.stderr)
        self.assertEqual(result.answer["failed_step"], "database")
        self.assertEqual(result.steps["database"]["code"], "request_not_valid")
        self.assertEqual(self.count("SELECT slug FROM control_plane.trips WHERE id = %s", TID), "sentinel-slug-zq9")

    # site invites

    def add_invite(self, ident, state, *, trip_id=TID):
        self.conn.execute(
            "INSERT INTO control_plane.site_invites (id, trip_id, created_by, intended_display_name, runtime_username, token_digest, "
            "state, expires_at, redeemed_at) VALUES (%s, %s, 'user_owner0001', 'n', %s, %s, %s, now() + interval '7 days', "
            "CASE WHEN %s = 'redeemed' THEN now() END)",
            (ident, trip_id, ident.replace("_", "-"), "sha256:" + hashlib.sha256(ident.encode()).hexdigest(), state, state))

    def test_the_close_revokes_the_trips_outstanding_site_invites_and_keeps_every_row(self):
        for ident, state, trip_id in (("invite_unused000001", "unused", TID), ("invite_redeemed0001", "redeemed", TID),
                                      ("invite_expired00001", "expired", TID), ("invite_othertrip001", "unused", "trip_otherother1")):
            self.add_invite(ident, state, trip_id=trip_id)
        result, _ = self.real_run(sender=lambda: (lambda chat, text: None))
        self.assertEqual(result.code, 0, result.stdout + result.stderr)
        self.assertEqual(result.steps["database"]["counts"]["site_invites"], 1)
        self.assertEqual(dict(self.conn.execute("SELECT id, state FROM control_plane.site_invites").fetchall()),
                         {"invite_unused000001": "revoked", "invite_redeemed0001": "redeemed",
                          "invite_expired00001": "expired", "invite_othertrip001": "unused"})

    def test_an_invite_alone_is_work_for_the_database_step_on_a_later_run(self):
        first, _ = self.real_run(sender=lambda: (lambda chat, text: None))
        self.assertEqual(first.code, 0, first.stdout + first.stderr)
        self.add_invite("invite_late00000001", "unused")
        second, _ = self.real_run()
        self.assertEqual(second.code, 0, second.stdout + second.stderr)
        self.assertEqual((second.steps["database"]["result"], second.steps["database"]["counts"]["site_invites"]), ("done", 1))
        self.assertEqual(self.count("SELECT state FROM control_plane.site_invites WHERE id = 'invite_late00000001'"), "revoked")

    # the mark, as trip-autostart.py asks for it

    def test_the_autostart_mark_query_runs_on_the_real_schema(self):
        spec = importlib.util.spec_from_file_location("trip_autostart_mark", ROOT / "scripts" / "trip-autostart.py")
        autostart = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(autostart)
        asked = lambda slug: self.count(autostart.MARK_SQL.format(slug=slug))
        self.assertEqual((asked("sentinel-slug-zq9"), asked("other-trip"), asked("no-such-trip")), (1, 0, 0))

    # interview links

    def add_enrollment(self, ident, state, *, trip_id=TID):
        self.conn.execute(
            "INSERT INTO control_plane.interview_enrollments (id, trip_id, user_id, token_digest, state, expires_at) "
            "VALUES (%s, %s, 'user_owner0001', %s, %s, now() + interval '7 days')",
            (ident, trip_id, "sha256:" + hashlib.sha256(ident.encode()).hexdigest(), state))

    def enrollment_states(self):
        return dict(self.conn.execute("SELECT id, state FROM control_plane.interview_enrollments").fetchall())

    def test_the_close_revokes_the_unused_interview_links_and_keeps_every_row(self):
        for ident, state, trip_id in (("enrl_issued000001", "issued", TID), ("enrl_consumed00001", "consumed", TID),
                                      ("enrl_expired000001", "expired", TID), ("enrl_othertrip00001", "issued", "trip_otherother1")):
            self.add_enrollment(ident, state, trip_id=trip_id)
        result, _ = self.real_run(sender=lambda: (lambda chat, text: None))
        self.assertEqual(result.code, 0, result.stdout + result.stderr)
        self.assertEqual(result.steps["database"]["counts"]["interview_links"], 1)
        self.assertEqual(self.enrollment_states(), {"enrl_issued000001": "revoked", "enrl_consumed00001": "consumed",
                                                    "enrl_expired000001": "expired", "enrl_othertrip00001": "issued"})

    def test_an_interview_link_alone_is_work_for_the_database_step_on_a_later_run(self):
        first, _ = self.real_run(sender=lambda: (lambda chat, text: None))
        self.assertEqual(first.code, 0, first.stdout + first.stderr)
        self.add_enrollment("enrl_late00000001", "issued")
        second, _ = self.real_run()
        self.assertEqual(second.code, 0, second.stdout + second.stderr)
        self.assertEqual((second.steps["database"]["result"], second.steps["database"]["counts"]["interview_links"]), ("done", 1))
        self.assertEqual(self.enrollment_states()["enrl_late00000001"], "revoked")

    # the owner's Telegram links and everything else the database step ends

    def test_the_whole_close_against_the_real_schema(self):
        events = []

        def make_sender():
            def send(chat, text):
                # AT THE MOMENT OF THE SEND the binding is still open: the line goes before the disconnect (AC-23)
                row = self.conn.execute("SELECT closed_at IS NULL FROM control_plane.telegram_chat_bindings WHERE chat_id = %s",
                                        (chat,)).fetchone()
                events.append((chat, text, row[0]))
            return send
        result, real = self.real_run(sender=make_sender)
        self.assertEqual(result.code, 0, result.stdout + result.stderr)
        # AC-23: exactly the two Telegram groups, the trip's language (he), each still open when written to
        self.assertEqual(events, [("-1001111111111", tm.GROUP_NOTICE[("remove", "he")], True),
                                  ("-1002222222222", tm.GROUP_NOTICE[("remove", "he")], True)])
        self.assertEqual(result.steps["group notice"]["counts"], {"groups": 2, "sent": 2, "failed": 0})
        self.assertEqual(result.steps["telegram links"]["counts"], {"organizer_links": 1, "member_links": 1, "sessions": 2})
        # AC-15: every binding of the trip closed with its address cleared, the other trip's untouched
        self.assertEqual(self.count("SELECT count(*) FROM control_plane.telegram_chat_bindings WHERE trip_id = %s AND closed_at IS NULL", TID), 0)
        self.assertEqual(self.count("SELECT count(DISTINCT closed_reason) FROM control_plane.telegram_chat_bindings WHERE trip_id = %s", TID), 1)
        self.assertEqual(self.count("SELECT count(*) FROM control_plane.telegram_chat_bindings WHERE trip_id = %s AND (transport_address IS NOT NULL OR phone_last4 IS NOT NULL)", TID), 0)
        self.assertEqual(self.count("SELECT count(*) FROM control_plane.telegram_chat_bindings WHERE trip_id = 'trip_otherother1' AND closed_at IS NULL"), 1)
        # tokens and codes: none live
        self.assertEqual(self.count("SELECT count(*) FROM control_plane.telegram_group_binding_tokens WHERE trip_id = %s AND expires_at > now()", TID), 0)
        self.assertEqual(self.count("SELECT count(*) FROM control_plane.chat_binding_codes WHERE trip_id = %s AND state = 'issued'", TID), 0)
        # the Telegram links are revoked, the sessions they minted ended, the other session untouched
        self.assertEqual(self.count("SELECT count(*) FROM control_plane.telegram_organizer_trip_links WHERE trip_id = %s AND revoked_at IS NULL", TID), 0)
        self.assertEqual(self.count("SELECT count(*) FROM control_plane.telegram_member_links WHERE trip_id = %s AND revoked_at IS NULL", TID), 0)
        sessions = dict(self.conn.execute("SELECT id, revoked_at IS NOT NULL FROM control_plane.web_sessions").fetchall())
        self.assertEqual(sessions, {"wsess_organizer1": True, "wsess_member0001": True, "wsess_plain00001": False})
        # the slug is retired, the memberships are the record of who was on the trip and stay
        self.assertTrue(self.count("SELECT slug FROM control_plane.trips WHERE id = %s", TID).startswith("retired-sentinel-slug-zq9-"))
        self.assertEqual(self.count("SELECT count(*) FROM control_plane.trip_memberships WHERE trip_id = %s AND status = 'active'", TID), 3)
        # and nothing in the answer names any of it
        for value in ("sentinel-slug-zq9", "-1001111111111", "-1002222222222", "wa-address", "otl_abcdefgh12"):
            self.assertNotIn(value, result.stdout + result.stderr)

    def test_running_it_again_after_it_finished_has_nothing_left_to_do(self):
        first, _ = self.real_run(sender=lambda: (lambda c, t: None))
        self.assertEqual(first.code, 0, first.stdout + first.stderr)
        second, _ = self.real_run(sender=lambda: (_ for _ in ()).throw(AssertionError("a group was written to twice")))
        self.assertEqual(second.code, 0, second.stdout + second.stderr)
        self.assertEqual(second.steps["group notice"]["result"], "nothing to do")
        self.assertEqual(second.steps["database"]["result"], "nothing to do")
        self.assertEqual({s["result"] for s in second.answer["steps"]}, {"nothing to do"})

    def test_a_group_whose_send_fails_does_not_stop_the_close_against_the_real_schema(self):
        def make_sender():
            def send(chat, text):
                raise OSError("down")
            return send
        result, _ = self.real_run(sender=make_sender)
        self.assertEqual(result.code, 0)
        self.assertEqual(result.steps["group notice"]["counts"], {"groups": 2, "sent": 0, "failed": 2})
        self.assertEqual(self.count("SELECT count(*) FROM control_plane.telegram_chat_bindings WHERE trip_id = %s AND closed_at IS NULL", TID), 0)

    def test_the_two_refusals_that_protect_another_trip_hold_against_the_real_schema(self):
        # another trip's OPEN binding names this trip's profile
        self.conn.execute("UPDATE control_plane.telegram_chat_bindings SET hermes_profile = 'sentinelslugzq9' WHERE id = 'bnd_othergroup1'")
        result, _ = self.real_run()
        self.assertRefused(result, "profile_shared")
        self.conn.execute("UPDATE control_plane.telegram_chat_bindings SET hermes_profile = NULL WHERE id = 'bnd_othergroup1'")
        self.conn.execute("UPDATE control_plane.telegram_chat_bindings SET hermes_profile = 'trip-monitor' WHERE id = 'bnd_tggroup01'")
        result, _ = self.real_run()
        self.assertRefused(result, "profile_protected")

    def test_another_live_trips_own_row_naming_the_profile_is_refused_and_a_retired_ones_is_not(self):
        # its binding closed when it switched chats; the row still names the profile (H4)
        self.conn.execute("UPDATE control_plane.trips SET hermes_profile = 'sentinelslugzq9' WHERE id = 'trip_otherother1'")
        result, _ = self.real_run()
        self.assertRefused(result, "profile_shared")
        self.assertEqual(self.count("SELECT count(*) FROM control_plane.telegram_chat_bindings WHERE trip_id = %s AND closed_at IS NULL", TID), 5)
        self.conn.execute("UPDATE control_plane.trips SET slug = 'retired-other-20261201' WHERE id = 'trip_otherother1'")
        result, _ = self.real_run(sender=lambda: (lambda c, t: None))
        self.assertEqual(result.code, 0, result.stdout + result.stderr)

    def test_the_trips_own_profile_name_is_read_from_its_row_by_the_real_query(self):
        self.conn.execute("UPDATE control_plane.trips SET hermes_profile = 'the-real-profile' WHERE id = %s", (TID,))
        with mock.patch.object(tm, "psql", self.real_psql):
            self.assertEqual(tm.resolve(TID, lift_refused_states=True, request_driven=True)["profile"], "the-real-profile")
            self.assertEqual(tm.resolve(TID, lift_refused_states=True)["profile"], "sentinelslugzq9")

    def test_a_trip_with_a_succeeded_provision_job_and_no_topology_is_refused_by_the_real_query(self):
        self.conn.execute("UPDATE control_plane.trip_deletion_requests SET choice = 'remove_all'")
        self.conn.execute("INSERT INTO control_plane.plans (id, trip_id, kind, digest, status) VALUES "
                          "('plan_abcdefgh12', %s, 'provision', %s, 'executed')", (TID, "sha256:" + "a" * 64))
        self.conn.execute("INSERT INTO control_plane.jobs (id, trip_id, plan_id, job_type, idempotency_key, correlation_id, state) "
                          "VALUES ('job_abcdefgh12', %s, 'plan_abcdefgh12', 'provision', 'k', 'corr_abcdefgh12', 'succeeded')", (TID,))
        result, _ = self.real_run()
        self.assertRefused(result, "topology_missing")

    def test_a_trip_whose_every_provision_job_failed_on_a_host_with_no_trips_directory_is_refused_by_the_real_query(self):
        self.conn.execute("UPDATE control_plane.trip_deletion_requests SET choice = 'remove_all'")
        self.conn.execute("INSERT INTO control_plane.plans (id, trip_id, kind, digest, status) VALUES "
                          "('plan_abcdefgh12', %s, 'provision', %s, 'executed')", (TID, "sha256:" + "a" * 64))
        self.conn.execute("INSERT INTO control_plane.jobs (id, trip_id, plan_id, job_type, idempotency_key, correlation_id, state, "
                          "safe_error_code) VALUES ('job_abcdefgh12', %s, 'plan_abcdefgh12', 'provision', 'k', 'corr_abcdefgh12', "
                          "'failed', 'BUILD_FAILED')", (TID,))
        self.conn.execute("UPDATE control_plane.trips SET lifecycle_state = 'provisioning_approved' WHERE id = %s", (TID,))
        import shutil
        shutil.rmtree(self.tmp / "trips")
        result, _ = self.real_run()
        self.assertRefused(result, "deploy_root_unrecognised")

    def test_the_requests_own_time_is_read_as_a_number_by_the_real_query(self):
        import time
        with mock.patch.object(tm, "psql", self.real_psql):
            row = host.fetch_request(tm, RID)
        self.assertIsInstance(row["requested_epoch"], (int, float))
        self.assertLess(abs(row["requested_epoch"] - time.time()), 600)

    # ── H3: the link revoke against the two live writers it deadlocked with, one connection each ──────────────────────────

    def race(self, b_first, b_second):
        """B takes `b_first` and keeps its transaction open; the whole request runs (A); B then asks for `b_second`. In the
        order the review found, the teardown held the link rows and then wanted `trips`, B held a share of `trips` and then
        wanted the link rows: a deadlock, and one of the two died. Both must now commit."""
        import threading
        import time
        other = psycopg.connect(_db_url())
        out: dict = {}
        for q in b_first:
            other.execute(q)

        def b():
            try:
                time.sleep(0.7)
                for q in b_second:
                    other.execute(q)
                other.commit()
                out["other"] = "committed"
            except Exception as exc:  # noqa: BLE001
                other.rollback()
                out["other"] = type(exc).__name__
        thread = threading.Thread(target=b)
        thread.start()
        try:
            result, _ = self.real_run(sender=lambda: (lambda c, t: None))
        finally:
            thread.join(60)
            other.close()
        return result, out

    def test_a_members_removal_that_records_the_username_does_not_deadlock_with_the_close(self):
        # removeMember: the username row's foreign key shares `trips`, then the membership-end trigger revokes the member's links
        result, out = self.race(
            [f"SELECT 1 FROM control_plane.trip_memberships WHERE trip_id = '{TID}' AND status = 'active' ORDER BY id FOR UPDATE",
             f"INSERT INTO control_plane.trip_removed_usernames (trip_id, runtime_username) VALUES ('{TID}', 'mm')"],
            [f"UPDATE control_plane.trip_memberships SET status = 'revoked' WHERE trip_id = '{TID}' AND user_id = 'user_member001'"])
        self.assertEqual(out, {"other": "committed"}, "the removal was not the deadlock's victim")
        self.assertEqual(result.code, 0, result.stdout + result.stderr)
        self.assertEqual(result.steps["telegram links"]["result"], "done")
        self.assertEqual(self.count("SELECT count(*) FROM control_plane.telegram_member_links WHERE trip_id = %s AND revoked_at IS NULL", TID), 0)

    def test_an_invite_redemption_does_not_deadlock_with_the_close(self):
        # redeem: a membership insert shares `trips`, then the trip-password change revokes the member links
        self.conn.execute("INSERT INTO control_plane.web_password_credentials (user_id, trip_id, runtime_username, password_hash) "
                          "VALUES ('user_member001', %s, 'mm', repeat('h', 40))", (TID,))
        self.conn.execute("INSERT INTO control_plane.users (id, status, display_name) VALUES ('user_joiner001', 'active', 'j')")
        result, out = self.race(
            [f"INSERT INTO control_plane.trip_memberships (id, trip_id, user_id, role, status) VALUES ('mem_joiner0001', '{TID}', 'user_joiner001', 'member', 'active')"],
            [f"UPDATE control_plane.web_password_credentials SET password_hash = repeat('k', 40) WHERE trip_id = '{TID}'"])
        self.assertEqual(out, {"other": "committed"}, "the redemption was not the deadlock's victim")
        self.assertEqual(result.code, 0, result.stdout + result.stderr)

    def test_the_link_step_alone_runs_against_the_real_schema_and_counts_what_it_changed(self):
        with mock.patch.object(tm, "psql", self.real_psql):
            first = tm.revoke_telegram_links(TID)
            second = tm.revoke_telegram_links(TID)
        self.assertEqual(first, {"organizer_links": 1, "member_links": 1, "sessions": 2})
        self.assertEqual(second, {"organizer_links": 0, "member_links": 0, "sessions": 0}, "idempotent: nothing left to end")

    def test_the_command_lines_refusal_of_a_past_ready_private_trip_holds_against_the_real_schema(self):
        with mock.patch.object(tm, "psql", self.real_psql), self.assertRaises(tm.Refused) as ctx:
            tm.resolve(TID)
        self.assertEqual(ctx.exception.code, "state_refused")
        with mock.patch.object(tm, "psql", self.real_psql):
            self.assertEqual(tm.resolve(TID, lift_refused_states=True)["id"], TID)

    def test_the_command_lines_own_transaction_runs_against_the_real_schema_and_leaves_the_links_alone(self):
        with mock.patch.object(tm, "psql", self.real_psql):
            tm.retire_in_db(tm.resolve(TID, lift_refused_states=True))
        self.assertEqual(self.count("SELECT count(*) FROM control_plane.telegram_organizer_trip_links WHERE trip_id = %s AND revoked_at IS NULL", TID), 1)
        self.assertEqual(self.count("SELECT count(*) FROM control_plane.web_sessions WHERE revoked_at IS NOT NULL"), 0)
        self.assertEqual(self.count("SELECT count(*) FROM control_plane.telegram_chat_bindings WHERE trip_id = %s AND closed_at IS NULL", TID), 0)

    def test_the_wait_query_runs_against_the_real_schema(self):
        with mock.patch.object(tm, "psql", self.real_psql):
            self.assertEqual(tm.interviewer_busy(TID), 0)
            self.assertEqual(tm.interviewer_busy("trip_otherother1"), 0)


if __name__ == "__main__":
    unittest.main()
