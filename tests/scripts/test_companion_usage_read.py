"""scripts/companion-install-host.sh: `companion_usage_read` (owner dashboard slice S2b).

The request asks a companion host for its Hermes profiles' token COUNTERS so the control plane can put the companions' model calls in
the owner's usage ledger. `state.db` in a profile also holds every message a family wrote, so what these tests prove is about what is
NOT read: only one table, only integer counters and identifier-shaped ids, never a session id, never message text, only profiles the
caller named, and a profile it cannot read in full is refused out loud rather than read as zero. They run the real script in a
sandboxed HOME against real SQLite files.
"""
from __future__ import annotations

import hashlib
import json
import os
import shutil
import sqlite3
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
SCRIPT = REPO / "scripts" / "companion-install-host.sh"

sys.path.insert(0, str(Path(__file__).resolve().parent))
import trusted_python  # noqa: E402  (the interpreter the host script agrees to run)

MARKER = "MESSAGE-TEXT-MARKER-do-not-leak"
SESSION = "20261201_101010_abc123"

USAGE_DDL = """CREATE TABLE session_model_usage (
    session_id TEXT NOT NULL, model TEXT NOT NULL, billing_provider TEXT NOT NULL DEFAULT '', billing_base_url TEXT NOT NULL DEFAULT '',
    billing_mode TEXT NOT NULL DEFAULT '', task TEXT NOT NULL DEFAULT '', api_call_count INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0, reasoning_tokens INTEGER NOT NULL DEFAULT 0, estimated_cost_usd REAL NOT NULL DEFAULT 0,
    actual_cost_usd REAL NOT NULL DEFAULT 0, cost_status TEXT, cost_source TEXT, first_seen REAL, last_seen REAL,
    PRIMARY KEY (session_id, model, billing_provider, billing_base_url, billing_mode, task))"""


def series_key(profile: str, session: str, model: str, provider: str, task: str) -> str:
    return hashlib.sha256("\x1f".join([profile, session, model, provider, task]).encode()).hexdigest()[:32]


class UsageRead(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)
        self.trust_env = trusted_python.install(self.home)
        self.bin = self.home / "bin"
        self.bin.mkdir()
        self.hermes_calls = self.home / "hermes.calls"
        self._exe(self.bin / "hermes", f'#!/bin/sh\necho "$*" >> "{self.hermes_calls}"\nexit 0\n')
        self.profiles = self.home / ".hermes/profiles"
        self.profiles.mkdir(parents=True)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    @staticmethod
    def _exe(path: Path, body: str) -> None:
        path.write_text(body)
        path.chmod(path.stat().st_mode | stat.S_IXUSR)

    def profile(self, name: str, usage_rows=(), *, ddl: str | None = USAGE_DDL, marked: bool = True, wal: bool = False) -> Path:
        directory = self.profiles / name
        directory.mkdir(parents=True)
        if marked:
            (directory / "kinerary-managed").write_text("")
        db = directory / "state.db"
        conn = sqlite3.connect(db)
        if wal:
            conn.execute("PRAGMA journal_mode=WAL")
        # The table that holds what people wrote. The probe must never open it, and a test checks its text cannot appear in an answer.
        conn.execute("CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, content TEXT)")
        conn.execute("INSERT INTO messages (session_id, content) VALUES (?, ?)", (SESSION, MARKER))
        conn.execute("CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, chat_id TEXT)")
        conn.execute("INSERT INTO sessions VALUES (?, ?, ?)", (SESSION, MARKER, "5550123456"))
        if ddl:
            conn.execute(ddl)
            for row in usage_rows:
                conn.execute(
                    "INSERT INTO session_model_usage (session_id, model, billing_provider, task, api_call_count, input_tokens, output_tokens,"
                    " cache_read_tokens, cache_write_tokens, last_seen) VALUES (?,?,?,?,?,?,?,?,?,?)", row)
        conn.commit()
        conn.close()
        return db

    def send(self, request: dict) -> subprocess.CompletedProcess:
        env = {**self.trust_env, "HOME": str(self.home), "PATH": f"{self.bin}:/usr/bin:/bin"}
        return subprocess.run(["bash", str(SCRIPT)], input=json.dumps(request), capture_output=True, text=True, env=env, timeout=60)

    @staticmethod
    def ask(*names: str, since: int = 0, **over) -> dict:
        return {"record_type": "companion_usage_read", "schema_version": 1, "profiles": list(names), "since_epoch": since, **over}


class WhatItReads(UsageRead):
    def test_counters_per_series_and_a_closing_count_with_no_session_id_and_no_text(self) -> None:
        self.profile("alsace-companion", [
            (SESSION, "anthropic/claude-sonnet-4", "OpenRouter", "", 7, 1000, 200, 300, 50, 1_764_000_000.7),
            (SESSION, "small-model", "openrouter", "title", 2, 40, 5, 0, 0, 1_764_000_001.0),
        ])
        result = self.send(self.ask("alsace-companion"))
        self.assertEqual(result.returncode, 0, result.stderr)
        lines = result.stdout.splitlines()
        self.assertEqual(lines[0], "PROFILE alsace-companion ok")
        self.assertEqual(lines[1:3], [
            f"USAGE alsace-companion {series_key('alsace-companion', SESSION, 'anthropic/claude-sonnet-4', 'OpenRouter', '')} "
            "1764000000 7 1000 200 300 50 openrouter anthropic/claude-sonnet-4",
            f"USAGE alsace-companion {series_key('alsace-companion', SESSION, 'small-model', 'openrouter', 'title')} "
            "1764000001 2 40 5 0 0 openrouter small-model",
        ])
        self.assertEqual(lines[-1], "USAGE_END 2")
        self.assertNotIn(SESSION, result.stdout)
        self.assertNotIn(MARKER, result.stdout)
        self.assertNotIn("5550123456", result.stdout)
        self.assertFalse(self.hermes_calls.exists() and self.hermes_calls.read_text(), "no Hermes command was run")

    def test_only_series_seen_since_the_bound_are_read(self) -> None:
        self.profile("alsace-companion", [
            (SESSION, "m-old", "p", "", 1, 1, 1, 0, 0, 1000.0),
            (SESSION, "m-new", "p", "", 1, 1, 1, 0, 0, 2000.0),
        ])
        out = self.send(self.ask("alsace-companion", since=1500)).stdout.splitlines()
        self.assertEqual([line.split()[0] for line in out], ["PROFILE", "USAGE", "USAGE_END"])
        self.assertIn(" m-new", out[1])

    def test_an_id_that_is_not_identifier_shaped_is_shown_as_a_dash_never_as_text(self) -> None:
        self.profile("alsace-companion", [(SESSION, f"has space {MARKER}", "UPPER CASE!", "", 1, 1, 1, 0, 0, 5.0)])
        out = self.send(self.ask("alsace-companion")).stdout
        self.assertIn(" - -\n", out)
        self.assertNotIn(MARKER, out)

    def test_the_database_is_opened_read_only_and_left_as_it_was(self) -> None:
        db = self.profile("alsace-companion", [(SESSION, "m", "p", "", 1, 1, 1, 0, 0, 5.0)])
        before = db.read_bytes()
        self.assertEqual(self.send(self.ask("alsace-companion")).returncode, 0)
        self.assertEqual(db.read_bytes(), before)
        self.assertEqual(sorted(p.name for p in db.parent.iterdir()), ["kinerary-managed", "state.db"], "no journal or WAL file left behind")


class WhatItRefuses(UsageRead):
    ROW = (SESSION, "m", "p", "", 1, 1, 1, 0, 0, 5.0)

    def test_F4_a_profile_without_the_provenance_marker_is_refused_like_for_every_other_action(self) -> None:
        self.profile("not-ours", [self.ROW], marked=False)
        (self.profiles / "marker-is-a-dir" / "kinerary-managed").mkdir(parents=True)
        shutil_db = self.profile("ours", [self.ROW])
        self.assertTrue(shutil_db.exists())
        result = self.send(self.ask("not-ours", "marker-is-a-dir", "ours"))
        self.assertEqual(result.stdout.splitlines()[:3], ["PROFILE not-ours refused", "PROFILE marker-is-a-dir refused", "PROFILE ours ok"])
        self.assertNotIn("not-ours", "\n".join(line for line in result.stdout.splitlines() if line.startswith("USAGE ")))

    def test_F4_a_view_named_like_the_table_is_unsupported_and_no_message_text_leaves(self) -> None:
        db = self.profile("viewed", ddl=None)
        conn = sqlite3.connect(db)
        conn.execute(
            "CREATE VIEW session_model_usage AS SELECT session_id, content AS model, '' AS billing_provider, '' AS task, 1 AS api_call_count, "
            "1 AS input_tokens, 1 AS output_tokens, 0 AS cache_read_tokens, 0 AS cache_write_tokens, 5.0 AS last_seen FROM messages")
        conn.commit(); conn.close()
        result = self.send(self.ask("viewed"))
        self.assertEqual(result.stdout.splitlines(), ["PROFILE viewed unsupported", "USAGE_END 0"])
        self.assertNotIn(MARKER, result.stdout)

    def test_F4_an_empty_protected_list_stops_the_action_it_does_not_mean_nothing_is_protected(self) -> None:
        repo = self.home / "repo"
        (repo / "scripts").mkdir(parents=True)
        (repo / "profile-templates/familytrip-companion").mkdir(parents=True)
        (repo / "profile-templates/familytrip-companion/render_profile.py").write_text("")
        shutil.copy(SCRIPT, repo / "scripts/companion-install-host.sh")
        (repo / "scripts/protected-profiles.txt").write_text("# every line a comment\n\n")
        self.profile("ours", [self.ROW])
        env = {**self.trust_env, "HOME": str(self.home), "PATH": f"{self.bin}:/usr/bin:/bin"}
        result = subprocess.run(["bash", str(repo / "scripts/companion-install-host.sh")], input=json.dumps(self.ask("ours")),
                                capture_output=True, text=True, env=env, timeout=60)
        self.assertEqual(result.returncode, 2, result.stdout)
        self.assertEqual(result.stdout, "")
        self.assertIn("no entries", result.stderr)

    def test_F3_a_row_that_is_not_a_plain_bounded_number_marks_that_profile_unsupported_and_the_batch_goes_on(self) -> None:
        for name, row in {
            "inf-time": (SESSION, "m", "p", "", 1, 1, 1, 0, 0, float("inf")),
            "nan-time": (SESSION, "m", "p", "", 1, 1, 1, 0, 0, float("nan")),   # sqlite stores NaN as NULL: never selected, so nothing to read
            "far-time": (SESSION, "m", "p", "", 1, 1, 1, 0, 0, 9e18),
            "big-counter": (SESSION, "m", "p", "", 1, 10 ** 15, 1, 0, 0, 5.0),
            "near-2-53": (SESSION, "m", "p", "", 1, 2 ** 53 - 1, 1, 0, 0, 5.0),
            "text-time": (SESSION, "m", "p", "", 1, 1, 1, 0, 0, "soon"),
        }.items():
            self.profile(name, [row])
        self.profile("fine", [(SESSION, "m", "p", "", 1, 10 ** 15 - 1, 1, 0, 0, 5.0)])
        result = self.send(self.ask("inf-time", "nan-time", "far-time", "big-counter", "near-2-53", "text-time", "fine"))
        self.assertEqual(result.returncode, 0, result.stderr)
        lines = result.stdout.splitlines()
        self.assertEqual(lines[:7], ["PROFILE inf-time unsupported", "PROFILE nan-time ok"] + [f"PROFILE {n} unsupported" for n in ("far-time", "big-counter", "near-2-53", "text-time")] + ["PROFILE fine ok"])
        self.assertTrue(lines[7].startswith("USAGE fine ") and f" {10 ** 15 - 1} " in lines[7], "the largest counter the worker's 15 digits hold passes")
        self.assertEqual(lines[-1], "USAGE_END 1")

    def test_F5_a_database_closed_cleanly_in_wal_mode_reads_without_its_shm_and_wal_files_and_is_not_written(self) -> None:
        db = self.profile("walled", [(SESSION, "m", "p", "", 3, 30, 3, 0, 0, 5.0)], wal=True)
        self.assertEqual(sorted(p.name for p in db.parent.iterdir()), ["kinerary-managed", "state.db"], "no -wal or -shm left after a clean close")
        before = db.read_bytes()
        result = self.send(self.ask("walled"))
        self.assertEqual(result.stdout.splitlines()[0], "PROFILE walled ok", result.stdout + result.stderr)
        self.assertIn(" 3 30 3 0 0 ", result.stdout)
        self.assertEqual(db.read_bytes(), before)
        self.assertEqual(sorted(p.name for p in db.parent.iterdir()), ["kinerary-managed", "state.db"], "the read left nothing behind")

    def test_a_profile_it_cannot_read_in_full_is_named_not_read_as_zero(self) -> None:
        self.profile("no-usage-table", ddl=None)
        self.profile("old-hermes", ddl="CREATE TABLE session_model_usage (session_id TEXT, model TEXT, input_tokens INTEGER)")
        self.profile("bad-counter", [(SESSION, "m", "p", "", "seven", 1, 1, 0, 0, 5.0)])
        self.profile("negative", [(SESSION, "m", "p", "", 1, -4, 1, 0, 0, 5.0)])
        (self.profiles / "no-state-db").mkdir()
        (self.profiles / "no-state-db" / "kinerary-managed").write_text("")
        result = self.send(self.ask("no-usage-table", "old-hermes", "bad-counter", "negative", "no-state-db", "never-heard-of"))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.splitlines(), [
            "PROFILE no-usage-table unsupported", "PROFILE old-hermes unsupported", "PROFILE bad-counter unsupported",
            "PROFILE negative unsupported", "PROFILE no-state-db absent", "PROFILE never-heard-of absent", "USAGE_END 0",
        ])

    def test_a_symlinked_profile_or_database_is_refused_and_not_followed(self) -> None:
        real = self.profile("real-one", [(SESSION, "m", "p", "", 1, 1, 1, 0, 0, 5.0)])
        (self.profiles / "link-dir").symlink_to(real.parent)
        (self.profiles / "link-db").mkdir()
        (self.profiles / "link-db" / "state.db").symlink_to(real)
        result = self.send(self.ask("link-dir", "link-db"))
        self.assertEqual(result.stdout.splitlines(), ["PROFILE link-dir refused", "PROFILE link-db refused", "USAGE_END 0"])

    def test_a_protected_profile_is_refused_whatever_it_holds(self) -> None:
        names = [line.strip() for line in (REPO / "scripts/protected-profiles.txt").read_text().splitlines()
                 if line.strip() and not line.startswith("#")]
        self.assertTrue(names)
        protected = names[0]
        self.profile(protected, [(SESSION, "m", "p", "", 1, 1, 1, 0, 0, 5.0)])
        result = self.send(self.ask(protected))
        self.assertEqual(result.stdout.splitlines(), [f"PROFILE {protected} refused", "USAGE_END 0"])

    def test_a_request_that_is_not_names_and_an_integer_is_refused_before_anything_is_read(self) -> None:
        self.profile("alsace-companion", [(SESSION, "m", "p", "", 1, 1, 1, 0, 0, 5.0)])
        bad = [
            self.ask("../etc"), self.ask("a/b"), self.ask("UPPER"), self.ask("x"), self.ask(),
            self.ask("alsace-companion", "alsace-companion"), self.ask(*[f"p{i:03d}" for i in range(201)]),
            self.ask("alsace-companion", since=-1), self.ask("alsace-companion", since=4_200_000_000),
            {**self.ask("alsace-companion"), "since_epoch": "0"}, {**self.ask("alsace-companion"), "since_epoch": True},
            {**self.ask("alsace-companion"), "since_epoch": 1.5}, {**self.ask("alsace-companion"), "since_epoch": None},
            {"record_type": "companion_usage_read", "schema_version": 1, "profiles": "alsace-companion", "since_epoch": 0},
            {"record_type": "companion_usage_read", "schema_version": 1, "profiles": [1], "since_epoch": 0},
        ]
        for request in bad:
            with self.subTest(request=json.dumps(request)[:80]):
                result = self.send(request)
                self.assertEqual(result.returncode, 2, result.stdout)
                self.assertEqual(result.stdout, "")
                self.assertIn("unsafe usage read request", result.stderr)

    def test_no_request_field_chooses_a_path_a_table_or_a_column(self) -> None:
        self.profile("alsace-companion", [(SESSION, "m", "p", "", 1, 1, 1, 0, 0, 5.0)])
        result = self.send(self.ask("alsace-companion", table="messages", path="/etc/passwd", columns=["content"], db="x"))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn(MARKER, result.stdout)
        self.assertEqual(result.stdout.splitlines()[0], "PROFILE alsace-companion ok")

    def test_a_request_over_64_kib_is_refused_like_every_other_kind(self) -> None:
        result = self.send(self.ask("alsace-companion", pad="x" * 70000))
        self.assertEqual(result.returncode, 2)
        self.assertIn("larger than 64 KiB", result.stderr)


class CostWords(UsageRead):
    """Owner dashboard S2c: the cost Hermes keeps for a series. The words are whole millionths of a dollar or `-`, only when the request
    says schema_version 2, and only what the real Hermes databases showed is trusted: 0 is "worked nothing out", a subscription's estimate
    is not money spent, and a status other than actual/estimated says nothing."""

    def ask2(self, *names: str, **over) -> dict:
        return {**self.ask(*names), "schema_version": 2, **over}

    def costed(self, name: str, *rows) -> Path:
        """`rows`: (model, estimated, actual, status, mode). One session, one series per model."""
        db = self.profile(name, [(SESSION, model, "p", "", 4, 100, 10, 0, 0, 5.0) for model, *_ in rows])
        conn = sqlite3.connect(db)
        for model, estimated, actual, status, mode in rows:
            conn.execute("UPDATE session_model_usage SET estimated_cost_usd = ?, actual_cost_usd = ?, cost_status = ?, billing_mode = ? WHERE model = ?",
                         (estimated, actual, status, mode, model))
        conn.commit(); conn.close()
        return db

    def words(self, result: subprocess.CompletedProcess) -> dict[str, str]:
        self.assertEqual(result.returncode, 0, result.stderr)
        return {line.split()[-3]: " ".join(line.split()[-2:]) for line in result.stdout.splitlines() if line.startswith("USAGE ")}

    def test_an_old_worker_asking_with_version_1_gets_the_line_it_always_did_whatever_the_costs_are(self) -> None:
        self.costed("alsace-companion", ("m", 0.5, 0.0, "estimated", ""))
        line = [x for x in self.send(self.ask("alsace-companion")).stdout.splitlines() if x.startswith("USAGE ")][0]
        self.assertEqual(line.split()[-2:], ["p", "m"], "no cost words on the v1 line")

    def test_each_status_in_the_real_databases_books_what_it_should_and_nothing_more(self) -> None:
        self.costed(
            "alsace-companion",
            ("est", 0.30924125, 0.0, "estimated", ""),                                  # Hermes's own estimate: 309241 millionths (rounded)
            ("act", 0.7, 0.5, "actual", ""),                                            # a billed cost wins; the estimate rides along
            ("act-no-fig", 0.25, 0.0, "actual", ""),                                    # status says actual but there is no actual figure: the estimate
            ("sub", 19.338333749999997, 0.0, "estimated", "subscription_included"),     # a flat subscription: an estimate is not money spent
            ("incl", 0.0, 0.0, "included", ""),
            ("incl-est", 3.0, 0.0, "included", ""),                                     # whatever estimate it kept
            ("unk", 2.0, 0.0, "unknown", ""),
            ("blank", 5.047446, 0.0, "", ""),                                           # legacy rows: a cost and no status
            ("null-status", 5.0, 0.0, None, ""),
            ("zero", 0.0, 0.0, "estimated", ""),                                         # worked nothing out: not a free call
            ("tiny", 0.0000004, 0.0, "estimated", ""),                                  # rounds to nothing
        )
        got = self.words(self.send(self.ask2("alsace-companion")))
        self.assertEqual(got, {
            "est": "- 309241", "act": "500000 700000", "act-no-fig": "- 250000", "sub": "- -", "incl": "- -", "incl-est": "- -",
            "unk": "- -", "blank": "- -", "null-status": "- -", "zero": "- -", "tiny": "- -",
        })

    def test_the_words_are_only_digits_or_a_dash_and_the_text_columns_are_compared_never_sent(self) -> None:
        self.costed("alsace-companion", ("m", 1.5, 0.0, f"estimated {MARKER}", f"mode {MARKER}"), ("n", 1.5, 0.0, "estimated", "Subscription_x"))
        result = self.send(self.ask2("alsace-companion"))
        self.assertNotIn(MARKER, result.stdout)
        self.assertEqual(self.words(result), {"m": "- -", "n": "- -"}, "an unknown status is `-`; a subscription mode in any case is `-`")
        for line in result.stdout.splitlines():
            if line.startswith("USAGE "):
                self.assertRegex(line, r"^USAGE [a-z0-9-]+ [a-f0-9]{32} \d+ \d+ \d+ \d+ \d+ \d+ \S+ \S+ (-|\d{1,12}) (-|\d{1,12})$")

    def test_a_hermes_without_the_cost_columns_still_reports_its_counters_with_dashes(self) -> None:
        old = USAGE_DDL.replace("estimated_cost_usd REAL NOT NULL DEFAULT 0,\n    actual_cost_usd REAL NOT NULL DEFAULT 0, cost_status TEXT, cost_source TEXT,", "")
        self.assertNotIn("estimated_cost_usd", old)
        self.profile("alsace-companion", [(SESSION, "m", "p", "", 4, 100, 10, 0, 0, 5.0)], ddl=old)
        result = self.send(self.ask2("alsace-companion"))
        self.assertEqual(result.stdout.splitlines()[0], "PROFILE alsace-companion ok", result.stdout + result.stderr)
        self.assertEqual(self.words(result), {"m": "- -"})
        self.assertIn(" 4 100 10 0 0 ", result.stdout)

    def test_a_value_that_is_not_a_cost_refuses_that_profile_like_a_bad_counter_and_the_batch_goes_on(self) -> None:
        for name, row in {
            "negative": ("m", -0.5, 0.0, "estimated", ""),
            "over-a-million": ("m", 1_000_000.0, 0.0, "estimated", ""),
            "infinite": ("m", float("inf"), 0.0, "estimated", ""),
            "text-cost": ("m", "plenty", 0.0, "estimated", ""),
            "negative-actual": ("m", 0.0, -1.0, "actual", ""),
            "status-not-text": ("m", 1.0, 0.0, b"blob", ""),       # TEXT affinity turns a number into text, but a blob stays a blob
            "mode-not-text": ("m", 1.0, 0.0, "estimated", b"blob"),
        }.items():
            self.costed(name, row)
        self.costed("fine", ("m", 999_999.0, 0.0, "estimated", ""))
        names = ["negative", "over-a-million", "infinite", "text-cost", "negative-actual", "status-not-text", "mode-not-text", "fine"]
        result = self.send(self.ask2(*names))
        self.assertEqual(result.returncode, 0, result.stderr)
        lines = result.stdout.splitlines()
        self.assertEqual(lines[:8], [f"PROFILE {n} unsupported" for n in names[:-1]] + ["PROFILE fine ok"])
        self.assertTrue(lines[8].endswith(" - 999999000000"), lines[8])
        self.assertEqual(lines[-1], "USAGE_END 1")

    def test_the_same_bad_value_costs_nothing_for_a_worker_that_does_not_ask_for_cost(self) -> None:
        self.costed("alsace-companion", ("m", -0.5, 0.0, "estimated", ""))
        self.assertEqual(self.send(self.ask("alsace-companion")).stdout.splitlines()[0], "PROFILE alsace-companion ok")

    def test_the_version_is_one_or_two_and_a_whole_number(self) -> None:
        self.costed("alsace-companion", ("m", 1.0, 0.0, "estimated", ""))
        for version in (3, 0, "2", 2.0, True, None, [2]):
            with self.subTest(version=version):
                result = self.send(self.ask2("alsace-companion", schema_version=version))
                self.assertEqual(result.returncode, 2, result.stdout)
                self.assertIn("unsafe usage read request", result.stderr)
        self.assertEqual(self.send(self.ask2("alsace-companion")).returncode, 0)

    def test_the_database_is_still_left_as_it_was_and_the_messages_table_unread(self) -> None:
        db = self.costed("alsace-companion", ("m", 1.0, 0.0, "estimated", ""))
        before = db.read_bytes()
        result = self.send(self.ask2("alsace-companion"))
        self.assertNotIn(MARKER, result.stdout)
        self.assertEqual(db.read_bytes(), before)


class ImmutableFallback(UsageRead):
    """R1: the immutable fallback returns the main file as it is, ignoring a -wal, so it is taken only when nobody can have the
    database open (no -wal, no -shm) and never after a busy or locked error. The probe is run with sqlite3.connect replaced."""

    @staticmethod
    def probe_source() -> str:
        text = SCRIPT.read_text()
        body = text.split("<<'PYUSAGE'\n", 1)[1].split("\nPYUSAGE\n", 1)[0]
        return body.split("request = json.load", 1)[0]

    def attempts(self, db: Path, first_error: str) -> tuple[list[str], str]:
        namespace: dict = {"__name__": "usage_probe"}
        exec(compile(self.probe_source(), "usage_probe", "exec"), namespace)
        seen: list[str] = []
        real = sqlite3.connect

        def connect(target, *args, **kwargs):
            seen.append("immutable" if "immutable=1" in target else "ro")
            if "immutable=1" not in target:
                raise sqlite3.OperationalError(first_error)
            return real(target, *args, **kwargs)
        namespace["sqlite3"] = type("S", (), {"connect": staticmethod(connect), "Error": sqlite3.Error})
        status, _rows, _costed = namespace["fetch"](str(db), 0, False)
        return seen, status

    def test_it_falls_back_when_neither_wal_nor_shm_exists_and_the_error_was_not_a_lock(self) -> None:
        db = self.profile("closed", [(SESSION, "m", "p", "", 1, 1, 1, 0, 0, 5.0)], wal=True)
        self.assertEqual(self.attempts(db, "unable to open database file"), (["ro", "immutable"], "ok"))

    def test_it_does_not_fall_back_when_a_wal_or_shm_file_exists_a_writer_may_hold_pages_the_main_file_lacks(self) -> None:
        for suffix in ("-wal", "-shm"):
            db = self.profile(f"open{suffix[1:]}", [(SESSION, "m", "p", "", 1, 1, 1, 0, 0, 5.0)], wal=True)
            Path(str(db) + suffix).write_bytes(b"")
            self.assertEqual(self.attempts(db, "unable to open database file"), (["ro"], "unreadable"), suffix)

    def test_it_does_not_fall_back_after_a_busy_or_locked_error(self) -> None:
        db = self.profile("locked", [(SESSION, "m", "p", "", 1, 1, 1, 0, 0, 5.0)], wal=True)
        for error in ("database is locked", "database table is locked", "Busy timeout"):
            self.assertEqual(self.attempts(db, error), (["ro"], "unreadable"), error)


if __name__ == "__main__":
    unittest.main()
