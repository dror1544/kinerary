"""The companions' model usage, read into the owner's usage ledger (owner dashboard slice S2b, AC-3).

Three layers, as test_gateway_reconcile.py: the adapter's parsing of the host's lines (a forged or truncated answer is an error, never a
shorter list), the sweep against a real PostgreSQL (CONTROL_PLANE_TEST_DATABASE_URL; skipped without one) with a fake host that records
every call, and the switch. What the sweep must get right is arithmetic and honesty: a row is the DIFFERENCE since the last sweep, a
restart and a lost cursor never write a stretch twice, a counter that went down writes nothing, and what the host could not read is
said, not read as zero.
"""
from __future__ import annotations

import hashlib
import json
import logging
import secrets
import unittest
from decimal import Decimal
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from typing import Any
from unittest import mock

import psycopg
from psycopg.rows import dict_row

from control_plane_worker.companion_usage import (
    CompanionUsageSweep, ModelReadRefused, SeriesUsage, SshUsageAdapter, UsageRead, checked_model_state, usage_ledger_enabled,
)
from control_plane_worker.gateway_reconcile import GatewayHostError
from tests.support.test_database import test_database_url
from tests.test_provisioner import run_test_migrations

DB_URL = test_database_url()
SKIP = not DB_URL
NOW = datetime(2026, 12, 5, 12, 0, tzinfo=timezone.utc)
ON = {"USAGE_LEDGER_ENABLED": "1"}


def fmt(cost: Any) -> str | None:
    """A booked cost as six places: the column is a numeric, so only its value (not its trailing zeros) is the ledger's."""
    return None if cost is None else f"{cost:.6f}"


def rnd(n: int = 4) -> str:
    return secrets.token_hex(n)


def key(label: str) -> str:
    return hashlib.sha256(label.encode()).hexdigest()[:32]


# ── the adapter's parsing ─────────────────────────────────────────────────────

class AdapterParsing(unittest.TestCase):
    GOOD_SERIES = ("USAGE aa-one " + key("a") + " 1764000000 7 1000 200 300 50 openrouter anthropic/claude-sonnet-4\n"
                   "USAGE aa-one " + key("b") + " 1764000001 2 40 5 0 0 - -\n")

    def run_with(self, stdout: str, returncode: int = 0) -> tuple[SshUsageAdapter, mock.MagicMock]:
        proc = SimpleNamespace(returncode=returncode, stdout=stdout, stderr="")
        patcher = mock.patch("control_plane_worker.gateway_reconcile.subprocess.run", return_value=proc)
        run = patcher.start()
        self.addCleanup(patcher.stop)
        return SshUsageAdapter("host.invalid", "user", "/key", known_hosts="/kh"), run

    def test_a_good_answer_with_every_field_and_a_request_of_names_and_one_integer(self) -> None:
        adapter, run = self.run_with("PROFILE aa-one ok\nPROFILE bb-two absent\n" + self.GOOD_SERIES + "USAGE_END 2\n")
        got = adapter.usage(["aa-one", "bb-two"], 1_763_000_000)
        self.assertEqual(got.statuses, {"aa-one": "ok", "bb-two": "absent"})
        self.assertEqual(got.series[0], SeriesUsage("aa-one", key("a"), 1764000000, 7, 1000, 200, 300, 50, "openrouter", "anthropic/claude-sonnet-4"))
        self.assertEqual((got.series[1].provider, got.series[1].model), (None, None), "a dash is no provider and no model")
        sent = run.call_args.kwargs["input"]
        self.assertIn('"record_type": "companion_usage_read"', sent)
        self.assertIn('"since_epoch": 1763000000', sent)
        self.assertNotIn("/", sent, "the request carries names, never a path")
        self.assertEqual(run.call_args.args[0][-1], "user@host.invalid", "no remote command: the key's forced command decides")

    def test_the_cost_words_are_read_when_the_host_sends_them_and_a_host_that_does_not_is_still_understood(self) -> None:
        costed = ("USAGE aa-one " + key("a") + " 1764000000 7 1000 200 300 50 openrouter m 500000 700000\n"
                  "USAGE aa-one " + key("b") + " 1764000001 2 40 5 0 0 - - - 309241\n"
                  "USAGE aa-one " + key("c") + " 1764000002 2 40 5 0 0 - - - -\n")
        adapter, run = self.run_with("PROFILE aa-one ok\n" + costed + "USAGE_END 3\n")
        got = adapter.usage(["aa-one"], 0)
        self.assertEqual([(s.actual_cost_micros, s.estimated_cost_micros) for s in got.series], [(500000, 700000), (None, 309241), (None, None)])
        self.assertEqual([s.cost_words for s in got.series], [True, True, True], "a dash is still a word: the host knows about cost")
        self.assertIn('"schema_version": 2', run.call_args.kwargs["input"], "the worker asks for the cost words")
        adapter, _ = self.run_with("PROFILE aa-one ok\n" + self.GOOD_SERIES + "USAGE_END 2\n")
        old = adapter.usage(["aa-one"], 0)
        self.assertEqual([(s.actual_cost_micros, s.estimated_cost_micros) for s in old.series], [(None, None), (None, None)],
                         "a host from before S2c answers the old line: no cost, and the sweep still reads its tokens")
        self.assertEqual([s.cost_words for s in old.series], [False, False])

    def test_a_cost_word_that_is_not_whole_millionths_under_a_million_dollars_is_an_error(self) -> None:
        base = "PROFILE aa-one ok\nUSAGE aa-one " + key("a") + " 1 1 1 1 1 1 - - "
        for label, words in {"a decimal": "0.5 -", "negative": "-5 -", "13 digits": "1000000000000 -", "text": "lots -", "one word only": "5",
                             "three words": "5 6 7", "an exponent": "1e5 -"}.items():
            with self.subTest(label):
                adapter, _ = self.run_with(base + words + "\nUSAGE_END 1\n")
                with self.assertRaises(GatewayHostError):
                    adapter.usage(["aa-one"], 0)
        adapter, _ = self.run_with(base + "999999999999 -\nUSAGE_END 1\n")
        self.assertEqual(adapter.usage(["aa-one"], 0).series[0].actual_cost_micros, 999_999_999_999, "12 digits is the largest the host sends")

    def test_what_is_not_an_answer_is_an_error_not_a_shorter_list(self) -> None:
        series = self.GOOD_SERIES
        bad = {
            "no end marker (truncated)": "PROFILE aa-one ok\n" + series,
            "an end marker that lies": "PROFILE aa-one ok\n" + series + "USAGE_END 1\n",
            "a missing profile": "USAGE_END 0\n",
            "a profile not asked about": "PROFILE aa-one ok\nPROFILE zz-evil ok\n" + series + "USAGE_END 2\n",
            "a usage line for a profile that did not say ok": "PROFILE aa-one unsupported\n" + series + "USAGE_END 2\n",
            "a usage line for a profile never named": "PROFILE aa-one ok\n" + series.replace("aa-one", "zz-evil") + "USAGE_END 2\n",
            "a status line after usage": "PROFILE aa-one ok\n" + series + "PROFILE bb-two ok\nUSAGE_END 2\n",
            "the same profile twice": "PROFILE aa-one ok\nPROFILE aa-one ok\n" + series + "USAGE_END 2\n",
            "an unknown status": "PROFILE aa-one flourishing\nUSAGE_END 0\n",
            "a series that is not 32 hex": "PROFILE aa-one ok\nUSAGE aa-one XYZ 1 1 1 1 1 1 - -\nUSAGE_END 1\n",
            "a negative counter": "PROFILE aa-one ok\nUSAGE aa-one " + key("a") + " 1 1 -4 1 1 1 - -\nUSAGE_END 1\n",
            "a model with a space": "PROFILE aa-one ok\nUSAGE aa-one " + key("a") + " 1 1 1 1 1 1 openrouter two words\nUSAGE_END 1\n",
            "a trailing word": "PROFILE aa-one ok\nUSAGE aa-one " + key("a") + " 1 1 1 1 1 1 - - extra\nUSAGE_END 1\n",
            "a counter past 15 digits (the host's bound too)": "PROFILE aa-one ok\nUSAGE aa-one " + key("a") + " 1 1 1000000000000000 1 1 1 - -\nUSAGE_END 1\n",
            "lines after the end marker": "PROFILE aa-one ok\nUSAGE_END 0\nPROFILE aa-one ok\n",
            "prose": "all good, nothing is wrong\n",
            "empty": "",
        }
        for label, out in bad.items():
            with self.subTest(label):
                adapter, _ = self.run_with(out)
                with self.assertRaises(GatewayHostError):
                    adapter.usage(["aa-one", "bb-two"] if "bb-two" in label or label == "a missing profile" else ["aa-one"], 0)

    def test_a_script_that_exits_nonzero_is_an_error(self) -> None:
        adapter, _ = self.run_with("", returncode=2)
        with self.assertRaises(GatewayHostError):
            adapter.usage(["aa-one"], 0)

    def test_it_will_not_ask_about_a_name_the_host_would_refuse(self) -> None:
        adapter, run = self.run_with("USAGE_END 0\n")
        for names in ([], ["Aa-One"], ["../etc"], ["a"]):
            with self.assertRaises(GatewayHostError):
                adapter.usage(names, 0)
        run.assert_not_called()


class ModelReadParsing(unittest.TestCase):
    """`companion_model_read` (owner dashboard F2): the host's lines are matched in full and every value is checked again."""

    CHAIN = '{"chain":[{"provider":"anthropic","model":"claude-sonnet-5-5"},{"provider":"ollama-cloud","model":"glm-4.6"}],"delegation":{"provider":"openai-codex","model":"gpt-6.2-astra"}}'
    NONE = '{"chain":[],"delegation":null}'

    def adapter(self, stdout: str, returncode: int = 0, stderr: str = "") -> tuple[SshUsageAdapter, mock.MagicMock]:
        proc = SimpleNamespace(returncode=returncode, stdout=stdout, stderr=stderr)
        patcher = mock.patch("control_plane_worker.gateway_reconcile.subprocess.run", return_value=proc)
        run = patcher.start()
        self.addCleanup(patcher.stop)
        return SshUsageAdapter("host.invalid", "user", "/key", known_hosts="/kh"), run

    def test_a_good_answer_is_parsed_with_the_request_of_names_only(self) -> None:
        adapter, run = self.adapter(f"MODEL aa-one ok {self.CHAIN}\nMODEL bb-two absent {self.NONE}\nMODEL_READ 2\n")
        got = adapter.model_read(["aa-one", "bb-two"])
        self.assertEqual(got["aa-one"], ("ok", [{"provider": "anthropic", "model": "claude-sonnet-5-5"}, {"provider": "ollama-cloud", "model": "glm-4.6"}],
                                        {"provider": "openai-codex", "model": "gpt-6.2-astra"}))
        self.assertEqual(got["bb-two"], ("absent", None, None))
        sent = json.loads(run.call_args.kwargs["input"])
        self.assertEqual(sent, {"record_type": "companion_model_read", "schema_version": 1, "profiles": ["aa-one", "bb-two"]})

    def test_only_ok_carries_a_chain_and_an_ok_that_fails_its_shape_is_unreadable(self) -> None:
        good = '{"chain":[{"provider":"anthropic","model":"m"}],"delegation":null}'
        for label, body in {
            "not json": "{nope", "a list": "[]", "an empty chain": self.NONE, "ten entries": json.dumps({"chain": [{"provider": "anthropic", "model": f"m{i}"} for i in range(10)], "delegation": None}),
            "an extra key": '{"chain":[{"provider":"anthropic","model":"m","base_url":"x"}],"delegation":null}',
            "a provider in capitals": '{"chain":[{"provider":"Anthropic","model":"m"}],"delegation":null}',
            "a model with a space": '{"chain":[{"provider":"anthropic","model":"a b"}],"delegation":null}',
            "a bad delegation": '{"chain":[{"provider":"anthropic","model":"m"}],"delegation":{"provider":"x"}}',
            "a missing key": '{"chain":[{"provider":"anthropic","model":"m"}]}',
            "a key where a model name belongs": json.dumps({"chain": [{"provider": "openrouter", "model": "sk-" + "or-v1-" + "0123456789abcdef" * 4}], "delegation": None}),
        }.items():
            with self.subTest(label):
                self.assertEqual(checked_model_state("ok", body), ("unreadable", None, None))
        self.assertEqual(checked_model_state("ok", good)[0], "ok")
        for status in ("absent", "refused", "unsupported", "unreadable"):
            self.assertEqual(checked_model_state(status, self.CHAIN), (status, None, None), "a chain on any other status is dropped, never stored")

    def test_what_is_not_an_answer_is_an_error_not_a_shorter_list(self) -> None:
        one = f"MODEL aa-one ok {self.CHAIN}\n"
        bad = {
            "no end marker": one, "an end marker that lies": one + "MODEL_READ 2\n", "a missing profile": "MODEL_READ 0\n",
            "a profile not asked about": one + f"MODEL zz-evil ok {self.CHAIN}\nMODEL_READ 2\n",
            "the same profile twice": one + one + "MODEL_READ 2\n", "an unknown status": f"MODEL aa-one flourishing {self.NONE}\nMODEL_READ 1\n",
            "lines after the end": one + "MODEL_READ 1\n" + one, "prose": "all good\n", "empty": "",
            "a trailing word": f"MODEL aa-one ok {self.CHAIN} extra\nMODEL_READ 1\n",
        }
        for label, out in bad.items():
            with self.subTest(label):
                adapter, _ = self.adapter(out)
                with self.assertRaises(GatewayHostError):
                    adapter.model_read(["aa-one"])

    def test_AC12_a_refusal_is_told_from_a_host_that_could_not_be_asked(self) -> None:
        adapter, _ = self.adapter("", returncode=2, stderr="companion-install-host: handoff validation failed\n")
        with self.assertRaises(ModelReadRefused):
            adapter.model_read(["aa-one"])
        for code in (255, 1, 124):
            adapter, _ = self.adapter("", returncode=code)
            with self.assertRaises(GatewayHostError) as caught:
                adapter.model_read(["aa-one"])
            self.assertNotIsInstance(caught.exception, ModelReadRefused, f"exit {code} is not a refusal")

    def test_it_will_not_ask_about_a_name_the_host_would_refuse(self) -> None:
        adapter, run = self.adapter("MODEL_READ 0\n")
        for names in ([], ["Aa-One"], ["../etc"], ["a"]):
            with self.assertRaises(GatewayHostError):
                adapter.model_read(names)
        run.assert_not_called()


# ── the switch ────────────────────────────────────────────────────────────────

class FakeHost:
    def __init__(self) -> None:
        self.answers: list[Any] = []
        self.asked: list[tuple[list[str], int]] = []

    def usage(self, profiles: Any, since_epoch: int) -> UsageRead:
        self.asked.append((list(profiles), since_epoch))
        answer = self.answers.pop(0) if self.answers else UsageRead({p: "ok" for p in profiles}, [])
        if isinstance(answer, Exception):
            raise answer
        return answer


class ModelHost(FakeHost):
    """A host that also answers the model read: `models` is {profile: (status, chain, delegation)}; an exception in `model_errors` is raised."""

    def __init__(self) -> None:
        super().__init__()
        self.models: dict[str, Any] = {}
        self.model_errors: list[Exception] = []
        self.model_asked: list[list[str]] = []

    def model_read(self, profiles: Any) -> dict[str, Any]:
        self.model_asked.append(list(profiles))
        if self.model_errors:
            raise self.model_errors.pop(0)
        return {p: self.models.get(p, ("absent", None, None)) for p in profiles}


class Switch(unittest.TestCase):
    def test_only_exactly_one_turns_it_on(self) -> None:
        self.assertEqual(usage_ledger_enabled({"USAGE_LEDGER_ENABLED": "1"}), (True, False))
        self.assertEqual(usage_ledger_enabled({}), (False, False))
        self.assertEqual(usage_ledger_enabled({"USAGE_LEDGER_ENABLED": "0"}), (False, False))
        self.assertEqual(usage_ledger_enabled({"USAGE_LEDGER_ENABLED": "true"}), (False, True))

    def test_off_says_which_thing_is_missing_and_never_asks_the_host(self) -> None:
        host = FakeHost()
        for env, adapter, expect in (
            ({}, host, "USAGE_LEDGER_ENABLED is not 1"),
            ({"USAGE_LEDGER_ENABLED": "yes"}, host, "something other than 1"),
            (ON, object(), "no companion SSH host"),
            (ON, None, "no companion SSH host"),
        ):
            sweep = CompanionUsageSweep("postgres://unused", adapter, env=env)
            self.assertFalse(sweep.enabled)
            self.assertIn(expect, sweep.describe())
            self.assertIn("NOT in the usage ledger", sweep.describe()) if "something" not in expect else None
            self.assertIsNone(sweep.maybe_run())
        self.assertEqual(host.asked, [])
        zero = CompanionUsageSweep("postgres://unused", host, env=ON, interval_minutes=0)
        self.assertFalse(zero.enabled)
        self.assertIn("--companion-usage-minutes 0", zero.describe())
        self.assertTrue(CompanionUsageSweep("postgres://unused", host, env=ON).enabled)


# ── the sweep ─────────────────────────────────────────────────────────────────

def series(profile: str, label: str, *, last_seen: datetime = NOW, calls: int = 1, i: int = 0, o: int = 0, cr: int = 0, cw: int = 0,
           provider: str | None = "openrouter", model: str | None = "vendor/model-a",
           actual: int | None = None, estimated: int | None = None, words: bool | None = None) -> SeriesUsage:
    """`actual` and `estimated` are the host's cost words: cumulative millionths of a dollar, or None for a dash."""
    words = actual is not None or estimated is not None if words is None else words
    return SeriesUsage(profile, key(f"{profile}:{label}"), int(last_seen.timestamp()), calls, i, o, cr, cw, provider, model, actual, estimated, words)


@unittest.skipIf(SKIP, "CONTROL_PLANE_TEST_DATABASE_URL not set")
class SweepTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        run_test_migrations()
        cls.conn = psycopg.connect(DB_URL, row_factory=dict_row, autocommit=True)

    @classmethod
    def tearDownClass(cls) -> None:
        cls.conn.close()

    def setUp(self) -> None:
        self.host = FakeHost()
        self.trips: list[str] = []
        self.profiles: list[str] = []
        self.keys: list[str] = []

    def tearDown(self) -> None:
        c = self.conn
        salt = CompanionUsageSweep.load_salt(c)
        for host_hash in self.keys:
            k = CompanionUsageSweep.series_key(salt, host_hash)
            c.execute("DELETE FROM control_plane.model_usage_events WHERE source_key LIKE %s", (f"cmp:{k}:%",))
            c.execute("DELETE FROM control_plane.companion_usage_cursors WHERE series_key = %s", (k,))
        for profile in self.profiles:
            c.execute("DELETE FROM control_plane.companion_usage_reads WHERE profile = %s", (profile,))
        for trip_id in self.trips:
            c.execute("DELETE FROM control_plane.model_usage_events WHERE trip_id = %s", (trip_id,))
            c.execute("DELETE FROM control_plane.trips WHERE id = %s", (trip_id,))

    # ── fixtures ────────────────────────────────────────────────────────────

    def trip(self, profile: str, *, retired: bool = False) -> str:
        trip_id = f"trip_{rnd(8)}"
        slug = ("retired-" if retired else "usage-") + rnd(4)
        self.conn.execute(
            "INSERT INTO control_plane.trips(id, slug, lifecycle_state, hermes_profile) VALUES (%s, %s, 'ready_private', %s)",
            (trip_id, slug, profile))
        self.trips.append(trip_id)
        return trip_id

    def profile(self) -> str:
        profile = f"us{rnd(5)}"
        self.profiles.append(profile)
        return profile

    def sweep(self, now: datetime = NOW) -> CompanionUsageSweep:
        return CompanionUsageSweep(DB_URL, self.host, env=ON, interval_minutes=5, now_fn=lambda: now)

    def answer(self, profile: str, *items: SeriesUsage, status: str = "ok") -> UsageRead:
        for item in items:
            self.keys.append(item.series)
        return UsageRead({profile: status}, list(items))

    def sk(self, item: SeriesUsage) -> str:
        """The key a series is stored under: the host's hash, keyed with this deployment's salt."""
        return CompanionUsageSweep.series_key(CompanionUsageSweep.load_salt(self.conn), item.series)

    def rows(self, trip_id: str | None = None, profile_key: str | None = None) -> list[dict[str, Any]]:
        if profile_key is not None:
            return self.conn.execute(
                "SELECT * FROM control_plane.model_usage_events WHERE source_key LIKE %s ORDER BY occurred_at, calls",
                (f"cmp:{CompanionUsageSweep.series_key(CompanionUsageSweep.load_salt(self.conn), profile_key)}:%",)
            ).fetchall()
        return self.conn.execute("SELECT * FROM control_plane.model_usage_events WHERE trip_id = %s ORDER BY occurred_at", (trip_id,)).fetchall()

    def only_this_profile(self, profile: str) -> None:
        """The shared test database may hold other trips; ask the fake host about, and only about, this fixture's profile."""
        real = self.host.usage

        def usage(profiles: Any, since_epoch: int) -> UsageRead:
            return real([p for p in profiles if p == profile] or [profile], since_epoch)
        self.host.usage = usage  # type: ignore[method-assign]

    # ── first sight, then differences ───────────────────────────────────────

    def test_first_sight_writes_one_row_with_the_trip_the_models_and_the_ledgers_token_convention(self) -> None:
        profile = self.profile()
        trip_id = self.trip(profile)
        item = series(profile, "main", calls=7, i=1000, o=200, cr=300, cw=50, last_seen=NOW - timedelta(minutes=3))
        self.host.answers.append(self.answer(profile, item))
        self.only_this_profile(profile)
        summary = self.sweep().run()
        self.assertEqual((summary["written"], summary["calls"], summary["result"]), (1, 7, "ok"))
        [row] = self.rows(trip_id)
        self.assertEqual(row["service"], "companion")
        self.assertEqual((row["provider"], row["model"]), ("openrouter", "vendor/model-a"))
        self.assertEqual((row["input_tokens"], row["output_tokens"], row["cached_tokens"], row["calls"]), (1350, 200, 300, 7),
                         "input is the whole prompt (uncached + cache read + cache write), as the claude adapter folds it")
        self.assertIsNone(row["user_id"], "a companion's conversation is not one person's: never guessed")
        self.assertIsNone(row["total_tokens"])
        self.assertEqual(row["outcome"], "ok")
        self.assertEqual(row["occurred_at"], NOW - timedelta(minutes=3))
        self.assertEqual(row["source_key"], f"cmp:{self.sk(item)}:7")
        self.assertNotIn(item.series, row["source_key"], "the host's own hash is never stored: it is keyed first")
        asked_profiles, since = self.host.asked[0]
        self.assertIn(profile, asked_profiles)
        self.assertEqual(since, int((NOW - timedelta(days=7)).timestamp()))

    def test_the_next_sweep_writes_only_what_happened_since_and_an_unchanged_series_writes_nothing(self) -> None:
        profile = self.profile()
        trip_id = self.trip(profile)
        self.only_this_profile(profile)
        self.host.answers.append(self.answer(profile, series(profile, "main", calls=7, i=1000, o=200, cr=300, cw=50)))
        self.sweep().run()
        self.host.answers.append(self.answer(profile, series(profile, "main", calls=7, i=1000, o=200, cr=300, cw=50)))
        again = self.sweep().run()
        self.assertEqual((again["written"], again["unchanged"]), (0, 1))
        self.host.answers.append(self.answer(profile, series(profile, "main", calls=10, i=1500, o=260, cr=400, cw=50, last_seen=NOW + timedelta(minutes=5))))
        grown = self.sweep(NOW + timedelta(minutes=6)).run()
        self.assertEqual((grown["written"], grown["calls"]), (1, 3))
        rows = self.rows(trip_id)
        self.assertEqual([(r["calls"], r["input_tokens"], r["output_tokens"], r["cached_tokens"]) for r in rows],
                         [(7, 1350, 200, 300), (3, 500 + 100, 60, 100)])
        self.assertEqual(sum(r["calls"] for r in rows), 10, "the rows add up to the cumulative figure, exactly")
        self.assertEqual(sum(r["input_tokens"] for r in rows), 1500 + 400 + 50)

    def test_a_restart_with_the_same_figures_and_a_lost_cursor_never_write_a_stretch_twice(self) -> None:
        profile = self.profile()
        trip_id = self.trip(profile)
        self.only_this_profile(profile)
        item = series(profile, "main", calls=4, i=100, o=10)
        self.host.answers.append(self.answer(profile, item))
        self.sweep().run()
        self.host.answers.append(self.answer(profile, item))
        self.assertEqual(self.sweep().run()["written"], 0, "a new process, the same figures: the cursor is in the database")
        self.conn.execute("DELETE FROM control_plane.companion_usage_cursors WHERE series_key = %s", (self.sk(item),))
        self.host.answers.append(self.answer(profile, item))
        self.assertEqual(self.sweep().run()["written"], 0, "a lost cursor: the row's source key refuses the same stretch")
        self.assertEqual(len(self.rows(trip_id)), 1)
        cursor = self.conn.execute("SELECT api_calls FROM control_plane.companion_usage_cursors WHERE series_key = %s", (self.sk(item),)).fetchone()
        self.assertEqual(cursor["api_calls"], 4, "and the cursor is back")

    def test_R1_a_counter_that_went_down_is_a_bad_read_not_a_new_series_the_cursor_never_lowers_and_nothing_is_counted_twice(self) -> None:
        """The locked-writer case: the host reads a copy that lacks pages the live writer holds. Truth 10, a stale read of 5, then
        truth 12: the ledger must hold 12 in total, not 17."""
        profile = self.profile()
        trip_id = self.trip(profile)
        self.only_this_profile(profile)
        self.host.answers.append(self.answer(profile, series(profile, "main", calls=10, i=1000, o=100)))
        self.sweep().run()
        self.host.answers.append(self.answer(profile, series(profile, "main", calls=5, i=500, o=50)))
        stale = self.sweep().run()
        self.assertEqual((stale["written"], stale["stale"]), (0, 1))
        cursor = self.conn.execute("SELECT api_calls, input_tokens FROM control_plane.companion_usage_cursors WHERE series_key = %s",
                                   (self.sk(series(profile, "main")),)).fetchone()
        self.assertEqual((cursor["api_calls"], cursor["input_tokens"]), (10, 1000), "the cursor keeps the higher figure")
        self.host.answers.append(self.answer(profile, series(profile, "main", calls=12, i=1200, o=120, last_seen=NOW + timedelta(minutes=1))))
        self.assertEqual(self.sweep(NOW + timedelta(minutes=2)).run()["written"], 1)
        rows = self.rows(trip_id)
        self.assertEqual([(r["calls"], r["input_tokens"], r["output_tokens"]) for r in rows], [(10, 1000, 100), (2, 200, 20)])
        self.assertEqual(sum(r["calls"] for r in rows), 12, "12 in total, not 17")
        self.assertEqual(sum(r["input_tokens"] for r in rows), 1200)

    def test_one_series_per_model_provider_and_task_each_priced_by_its_own_model(self) -> None:
        profile = self.profile()
        trip_id = self.trip(profile)
        self.only_this_profile(profile)
        self.host.answers.append(self.answer(
            profile,
            series(profile, "main", calls=3, i=300, o=30, model="vendor/model-a"),
            series(profile, "aux", calls=1, i=10, o=1, model="vendor/small", provider="openrouter"),
            series(profile, "unknown", calls=2, i=20, o=2, model=None, provider=None),
        ))
        self.sweep().run()
        by_model = {r["model"]: r for r in self.rows(trip_id)}
        self.assertEqual(set(by_model), {"vendor/model-a", "vendor/small", None})
        self.assertIsNone(by_model[None]["provider"])

    # ── the cost Hermes keeps (slice S2c) ────────────────────────────────────

    def cursor(self, item: SeriesUsage) -> dict[str, Any]:
        return self.conn.execute("SELECT estimated_cost_micros, actual_cost_micros FROM control_plane.companion_usage_cursors WHERE series_key = %s",
                                 (self.sk(item),)).fetchone()

    def booked(self, trip_id: str) -> list[tuple[Any, Any, int]]:
        return [(r["reported_cost_usd"], r["cost_source"], r["calls"]) for r in self.rows(trip_id)]

    def test_a_new_series_books_its_estimate_whole_and_the_next_sweep_only_the_difference_and_the_rows_add_up_to_the_figure(self) -> None:
        profile = self.profile()
        trip_id = self.trip(profile)
        self.only_this_profile(profile)
        self.host.answers.append(self.answer(profile, series(profile, "main", calls=7, i=1000, o=200, estimated=309_241)))
        first = self.sweep().run()
        self.assertEqual((first["written"], first["costed"]), (1, 1))
        self.host.answers.append(self.answer(profile, series(profile, "main", calls=10, i=1500, o=260, estimated=1_000_000, last_seen=NOW + timedelta(minutes=5))))
        self.sweep(NOW + timedelta(minutes=6)).run()
        got = self.booked(trip_id)
        self.assertEqual([(fmt(c), s, n) for c, s, n in got], [("0.309241", "estimated", 7), ("0.690759", "estimated", 3)])
        self.assertEqual(sum(c for c, _, _ in got), Decimal("1.000000"), "exactly the cumulative figure, no float in between")
        self.assertEqual(self.cursor(series(profile, "main"))["estimated_cost_micros"], 1_000_000)

    def test_a_billed_cost_is_reported_and_wins_over_the_estimate_for_the_same_stretch(self) -> None:
        profile = self.profile()
        trip_id = self.trip(profile)
        self.only_this_profile(profile)
        self.host.answers.append(self.answer(profile, series(profile, "main", calls=2, i=10, o=1, actual=500_000, estimated=700_000)))
        self.sweep().run()
        self.assertEqual([(fmt(c), s) for c, s, _ in self.booked(trip_id)], [("0.500000", "reported")])
        c = self.cursor(series(profile, "main"))
        self.assertEqual((c["actual_cost_micros"], c["estimated_cost_micros"]), (500_000, 700_000), "each figure has its own cursor")

    def test_a_series_with_no_cost_words_books_null_never_zero_and_its_tokens_are_unchanged(self) -> None:
        profile = self.profile()
        trip_id = self.trip(profile)
        self.only_this_profile(profile)
        self.host.answers.append(self.answer(profile, series(profile, "sub", calls=4, i=100, o=10)))
        self.sweep().run()
        [row] = self.rows(trip_id)
        self.assertEqual((row["reported_cost_usd"], row["cost_source"], row["input_tokens"], row["calls"]), (None, None, 100, 4))

    def test_a_cost_that_went_down_is_a_bad_read_that_costs_only_the_cost_the_row_is_still_counted_and_the_cursor_keeps_the_higher_figure(self) -> None:
        profile = self.profile()
        trip_id = self.trip(profile)
        self.only_this_profile(profile)
        self.host.answers.append(self.answer(profile, series(profile, "main", calls=10, i=1000, o=100, estimated=2_000_000)))
        self.sweep().run()
        self.host.answers.append(self.answer(profile, series(profile, "main", calls=11, i=1100, o=110, estimated=1_000_000, last_seen=NOW + timedelta(minutes=1))))
        low = self.sweep(NOW + timedelta(minutes=2)).run()
        self.assertEqual((low["written"], low["stale"]), (1, 0), "Hermes resetting a cost must not stop its calls being counted")
        self.assertEqual(self.cursor(series(profile, "main"))["estimated_cost_micros"], 2_000_000, "never lowered")
        self.host.answers.append(self.answer(profile, series(profile, "main", calls=12, i=1200, o=120, estimated=2_500_000, last_seen=NOW + timedelta(minutes=3))))
        self.sweep(NOW + timedelta(minutes=4)).run()
        self.assertEqual([(fmt(c), n) for c, _, n in self.booked(trip_id)], [("2.000000", 10), (None, 1), ("0.500000", 1)])

    def test_cost_moving_alone_is_not_a_stretch_it_waits_for_the_next_row_with_calls_so_no_row_key_is_reused(self) -> None:
        profile = self.profile()
        trip_id = self.trip(profile)
        self.only_this_profile(profile)
        self.host.answers.append(self.answer(profile, series(profile, "main", calls=5, i=500, o=50, estimated=1_000_000)))
        self.sweep().run()
        self.host.answers.append(self.answer(profile, series(profile, "main", calls=5, i=500, o=50, estimated=1_400_000)))
        again = self.sweep().run()
        self.assertEqual((again["written"], again["unchanged"]), (0, 1))
        self.assertEqual(self.cursor(series(profile, "main"))["estimated_cost_micros"], 1_000_000, "the cursor did not move, so nothing is lost")
        self.host.answers.append(self.answer(profile, series(profile, "main", calls=6, i=600, o=60, estimated=1_500_000, last_seen=NOW + timedelta(minutes=1))))
        self.sweep(NOW + timedelta(minutes=2)).run()
        self.assertEqual([(fmt(c), n) for c, _, n in self.booked(trip_id)], [("1.000000", 5), ("0.500000", 1)])

    def test_a_series_from_before_S2c_gets_its_baseline_from_the_first_reading_and_the_history_is_not_booked_on_one_row(self) -> None:
        profile = self.profile()
        trip_id = self.trip(profile)
        self.only_this_profile(profile)
        old = series(profile, "main", calls=10, i=1000, o=100)
        self.host.answers.append(self.answer(profile, old))
        self.sweep().run()
        self.assertEqual(self.cursor(old), {"estimated_cost_micros": None, "actual_cost_micros": None}, "written by a host that sent no cost words")
        # The host is updated. Its first costed reading is 5 dollars for the whole session, and the series has moved by 2 calls.
        self.host.answers.append(self.answer(profile, series(profile, "main", calls=12, i=1200, o=120, estimated=5_000_000, last_seen=NOW + timedelta(minutes=1))))
        self.sweep(NOW + timedelta(minutes=2)).run()
        self.assertEqual(self.booked(trip_id), [(None, None, 10), (None, None, 2)], "no cost for the history, and none invented for the stretch")
        self.assertEqual(self.cursor(old)["estimated_cost_micros"], 5_000_000, "but the baseline is there")
        self.host.answers.append(self.answer(profile, series(profile, "main", calls=13, i=1300, o=130, estimated=5_250_000, last_seen=NOW + timedelta(minutes=3))))
        self.sweep(NOW + timedelta(minutes=4)).run()
        self.assertEqual([(fmt(c), s) for c, s, _ in self.booked(trip_id)][-1], ("0.250000", "estimated"))

    def test_a_baseline_fills_only_the_cursor_that_has_none_a_cost_that_moved_without_a_call_is_not_lost(self) -> None:
        profile = self.profile()
        trip_id = self.trip(profile)
        self.only_this_profile(profile)
        self.host.answers.append(self.answer(profile, series(profile, "main", calls=5, i=500, o=50, estimated=1_000_000)))
        self.sweep().run()
        self.assertEqual(self.cursor(series(profile, "main")), {"estimated_cost_micros": 1_000_000, "actual_cost_micros": None})
        # No call moved; the estimate moved by 0.4 and the first billed figure appears.
        self.host.answers.append(self.answer(profile, series(profile, "main", calls=5, i=500, o=50, estimated=1_400_000, actual=300_000)))
        self.sweep().run()
        self.assertEqual(self.cursor(series(profile, "main")), {"estimated_cost_micros": 1_000_000, "actual_cost_micros": 300_000},
                         "the billed figure got its baseline; the estimate stayed, so the 0.4 is still to be booked")
        self.host.answers.append(self.answer(profile, series(profile, "main", calls=6, i=600, o=60, estimated=1_500_000, actual=300_000, last_seen=NOW + timedelta(minutes=1))))
        self.sweep(NOW + timedelta(minutes=2)).run()
        self.assertEqual([(fmt(c), s) for c, s, _ in self.booked(trip_id)], [("1.000000", "estimated"), ("0.500000", "estimated")])

    def test_a_host_that_sends_no_cost_words_is_said_once_not_every_sweep_and_the_return_is_said_too(self) -> None:
        profile = self.profile()
        self.trip(profile)
        self.only_this_profile(profile)
        sweep = self.sweep()
        with self.assertLogs("control_plane_worker.companion_usage", level="INFO") as logs:
            self.host.answers.append(self.answer(profile, series(profile, "main", calls=1, i=1, o=1)))
            first = sweep.run()
            self.host.answers.append(self.answer(profile, series(profile, "main", calls=2, i=2, o=2, last_seen=NOW + timedelta(minutes=1))))
            sweep.run()
            self.host.answers.append(self.answer(profile, series(profile, "main", calls=3, i=3, o=3, estimated=10, last_seen=NOW + timedelta(minutes=2))))
            third = sweep.run()
        said = [line for line in logs.output if "companion_usage.host_sends_" in line]
        self.assertEqual(len(said), 2, said)
        self.assertIn("WARNING", said[0])
        self.assertIn("host_sends_no_cost", said[0])
        self.assertIn("INFO", said[1])
        self.assertIn("host_sends_cost", said[1])
        self.assertEqual((first["host_sends_cost"], third["host_sends_cost"]), (False, True))

    def test_a_series_that_has_not_moved_still_gets_its_baseline(self) -> None:
        profile = self.profile()
        self.trip(profile)
        self.only_this_profile(profile)
        self.host.answers.append(self.answer(profile, series(profile, "main", calls=10, i=1000, o=100)))
        self.sweep().run()
        self.host.answers.append(self.answer(profile, series(profile, "main", calls=10, i=1000, o=100, estimated=4_000_000)))
        again = self.sweep().run()
        self.assertEqual((again["written"], again["unchanged"]), (0, 1))
        self.assertEqual(self.cursor(series(profile, "main"))["estimated_cost_micros"], 4_000_000)

    def test_a_status_that_flips_to_no_reading_and_back_is_not_a_bad_read_and_books_the_gap_once(self) -> None:
        profile = self.profile()
        trip_id = self.trip(profile)
        self.only_this_profile(profile)
        self.host.answers.append(self.answer(profile, series(profile, "main", calls=2, i=20, o=2, estimated=1_000_000)))
        self.sweep().run()
        self.host.answers.append(self.answer(profile, series(profile, "main", calls=3, i=30, o=3, last_seen=NOW + timedelta(minutes=1))))   # a subscription for a while
        self.assertEqual(self.sweep(NOW + timedelta(minutes=2)).run()["stale"], 0)
        self.assertEqual(self.cursor(series(profile, "main"))["estimated_cost_micros"], 1_000_000, "the last true reading is kept")
        self.host.answers.append(self.answer(profile, series(profile, "main", calls=4, i=40, o=4, estimated=1_300_000, last_seen=NOW + timedelta(minutes=3))))
        self.sweep(NOW + timedelta(minutes=4)).run()
        self.assertEqual([fmt(c) for c, _, _ in self.booked(trip_id)], ["1.000000", None, "0.300000"])

    def test_a_row_written_while_the_cost_cursor_is_set_and_no_reading_comes_is_deferred_and_the_total_is_hermes_own_growth(self) -> None:
        """A price row is in force. Sweep 2 has no cost reading; sweep 3 has one and books everything since the cursor, sweep 2's calls
        included. Sweep 2's row must therefore carry NO cost of its own and say so (`deferred`), or the page would price it from the table
        as well: Hermes grew by 0.06, the ledger by 0.069."""
        profile = self.profile()
        trip_id = self.trip(profile)
        self.only_this_profile(profile)
        self.conn.execute(
            "INSERT INTO control_plane.model_prices (provider, model, effective_from, input_usd_per_million, output_usd_per_million, set_by) "
            "VALUES ('claude', 'deferred-model', %s, 3, 15, 'test') ON CONFLICT DO NOTHING", (NOW - timedelta(days=30),))
        try:
            def sweep_with(minute: int, calls: int, estimated: int | None) -> None:
                self.host.answers.append(self.answer(profile, series(
                    profile, "main", calls=calls, i=calls * 1000, o=0, model="deferred-model", provider="claude", estimated=estimated,
                    last_seen=NOW + timedelta(minutes=minute))))
                self.sweep(NOW + timedelta(minutes=minute + 1)).run()
            sweep_with(0, 5, 40_000)         # Hermes: 0.04
            sweep_with(2, 6, None)           # no cost reading for the 6th call
            sweep_with(4, 7, 100_000)        # Hermes: 0.10, so it grew by 0.06 since the cursor
            rows = self.rows(trip_id)
            self.assertEqual([(r["cost_source"], fmt(r["reported_cost_usd"]), r["calls"]) for r in rows],
                             [("estimated", "0.040000", 5), ("deferred", None, 1), ("estimated", "0.060000", 1)])
            self.assertEqual(sum(r["reported_cost_usd"] or 0 for r in rows), Decimal("0.100000"), "the ledger's costs add up to Hermes's own figure")
            priced_by_table = [r for r in rows if r["reported_cost_usd"] is None and r["cost_source"] != "deferred"]
            self.assertEqual(priced_by_table, [], "no row is left for the price table to price over a cost the next reading books")
        finally:
            self.conn.execute("DELETE FROM control_plane.model_prices WHERE model = 'deferred-model'")

    def test_a_series_that_never_had_a_cost_reading_is_not_deferred_the_table_may_price_it(self) -> None:
        profile = self.profile()
        trip_id = self.trip(profile)
        self.only_this_profile(profile)
        self.host.answers.append(self.answer(profile, series(profile, "sub", calls=2, i=20, o=2)))
        self.sweep().run()
        self.host.answers.append(self.answer(profile, series(profile, "sub", calls=3, i=30, o=3, last_seen=NOW + timedelta(minutes=1))))
        self.sweep(NOW + timedelta(minutes=2)).run()
        self.assertEqual([(r["cost_source"], r["reported_cost_usd"]) for r in self.rows(trip_id)], [(None, None), (None, None)])

    def test_a_cost_below_the_cursor_defers_its_row_too(self) -> None:
        profile = self.profile()
        trip_id = self.trip(profile)
        self.only_this_profile(profile)
        self.host.answers.append(self.answer(profile, series(profile, "main", calls=1, i=10, o=1, estimated=2_000_000)))
        self.sweep().run()
        self.host.answers.append(self.answer(profile, series(profile, "main", calls=2, i=20, o=2, estimated=1_000_000, last_seen=NOW + timedelta(minutes=1))))
        self.sweep(NOW + timedelta(minutes=2)).run()
        self.assertEqual([r["cost_source"] for r in self.rows(trip_id)], ["estimated", "deferred"])

    def test_the_cost_in_the_ledger_is_what_the_provider_said_and_a_price_added_later_never_moves_it(self) -> None:
        profile = self.profile()
        trip_id = self.trip(profile)
        self.only_this_profile(profile)
        self.host.answers.append(self.answer(profile, series(profile, "main", calls=2, i=1_000_000, o=0, model="priced-model", provider="claude", estimated=123_456)))
        self.sweep().run()
        self.conn.execute(
            "INSERT INTO control_plane.model_prices (provider, model, effective_from, input_usd_per_million, output_usd_per_million, set_by) "
            "VALUES ('claude', 'priced-model', %s, 99, 99, 'test') ON CONFLICT DO NOTHING", (NOW - timedelta(days=30),))
        try:
            [row] = self.rows(trip_id)
            self.assertEqual((fmt(row["reported_cost_usd"]), row["cost_source"]), ("0.123456", "estimated"), "the stored figure is the provider's, whatever a table says")
        finally:
            self.conn.execute("DELETE FROM control_plane.model_prices WHERE model = 'priced-model'")

    # ── profile to trip ──────────────────────────────────────────────────────

    def test_a_profile_naming_two_live_trips_is_booked_to_no_trip_and_a_retired_one_does_not_count(self) -> None:
        profile = self.profile()
        self.trip(profile)
        self.trip(profile)
        retired_profile, only_retired = self.profile(), self.profile()
        live = self.trip(retired_profile)
        self.trip(retired_profile, retired=True)
        gone = self.trip(only_retired, retired=True)
        mapping = CompanionUsageSweep.profile_trips(self.conn)
        self.assertIsNone(mapping[profile], "two live trips: no guess")
        self.assertEqual(mapping[retired_profile], live, "the retired one steps aside")
        self.assertEqual(mapping[only_retired], gone, "only a retired trip names it: its own")
        self.host.answers.append(self.answer(profile, series(profile, "main", calls=1, i=5, o=1)))
        self.only_this_profile(profile)
        summary = self.sweep().run()
        self.assertEqual((summary["written"], summary["unattributed"]), (1, 1))
        [row] = self.rows(profile_key=self.keys[-1])
        self.assertIsNone(row["trip_id"])

    # ── what could not be read ────────────────────────────────────────────────

    def test_a_profile_the_host_could_not_read_contributes_nothing_and_is_said_once_per_change(self) -> None:
        profile = self.profile()
        trip_id = self.trip(profile)
        self.only_this_profile(profile)
        sweep = self.sweep()
        with self.assertLogs("control_plane_worker.companion_usage", level="INFO") as logs:
            for status in ("unsupported", "unsupported", "ok", "unsupported"):
                self.host.answers.append(self.answer(profile, status=status))
                summary = sweep.run()
                self.assertEqual(summary["written"], 0)
        said = [line for line in logs.output if "profile_not_read" in line]
        self.assertEqual(len(said), 2, "named when it changes to unsupported, not on every sweep: " + "\n".join(said))
        self.assertTrue(all("status=unsupported" in line and "not in the usage ledger" in line for line in said))
        self.assertEqual(self.rows(trip_id), [])
        counts = [line for line in logs.output if "companion_usage.sweep " in line]
        self.assertTrue(all("not_read=" in line for line in counts) and any("not_read=1" in line for line in counts))

    def reads(self, profile: str) -> dict[str, Any] | None:
        return self.conn.execute("SELECT * FROM control_plane.companion_usage_reads WHERE profile = %s", (profile,)).fetchone()

    def test_F1_what_the_host_said_about_a_profile_is_kept_for_the_cost_page_with_since_when(self) -> None:
        profile = self.profile()
        trip_id = self.trip(profile)
        self.only_this_profile(profile)
        t0, t1, t2, t3 = (NOW + timedelta(minutes=5 * i) for i in range(4))
        self.host.answers.append(self.answer(profile, status="refused"))
        self.sweep(t0).run()
        self.assertEqual({k: self.reads(profile)[k] for k in ("trip_id", "status", "checked_at", "changed_at")},
                         {"trip_id": trip_id, "status": "refused", "checked_at": t0, "changed_at": t0})
        # Still refused: checked again, and "since" does not move.
        self.host.answers.append(self.answer(profile, status="refused"))
        self.sweep(t1).run()
        self.assertEqual((self.reads(profile)["checked_at"], self.reads(profile)["changed_at"]), (t1, t0))
        # Read now: the status and its "since" both move.
        self.host.answers.append(self.answer(profile, status="ok"))
        self.sweep(t2).run()
        self.assertEqual((self.reads(profile)["status"], self.reads(profile)["changed_at"]), ("ok", t2))
        # A host that cannot be asked leaves the last answer and its time standing: the page reads that age.
        self.host.answers.append(GatewayHostError("usage read over ssh exited 255"))
        self.sweep(t3).run()
        self.assertEqual((self.reads(profile)["status"], self.reads(profile)["checked_at"]), ("ok", t2))

    def test_F1_a_profile_with_no_single_trip_is_kept_with_no_trip_and_one_no_longer_known_loses_its_row(self) -> None:
        shared, gone = self.profile(), self.profile()
        self.trip(shared), self.trip(shared)
        gone_trip = self.trip(gone)
        real = self.host.usage
        self.host.usage = lambda profiles, since: real([p for p in profiles if p in (shared, gone)], since)  # type: ignore[method-assign]
        self.host.answers.append(UsageRead({shared: "unreadable", gone: "absent"}, []))
        self.sweep().run()
        self.assertEqual((self.reads(shared)["trip_id"], self.reads(shared)["status"]), (None, "unreadable"))
        self.assertEqual(self.reads(gone)["status"], "absent")
        self.conn.execute("UPDATE control_plane.trips SET hermes_profile = NULL WHERE id = %s", (gone_trip,))
        self.host.answers.append(UsageRead({shared: "unreadable"}, []))
        self.sweep().run()
        self.assertIsNone(self.reads(gone))
        self.assertIsNotNone(self.reads(shared))

    def test_F1_when_no_profile_is_known_any_more_the_old_rows_go_instead_of_ageing_into_a_false_warning(self) -> None:
        profile = self.profile()
        self.trip(profile)
        self.only_this_profile(profile)
        self.host.answers.append(self.answer(profile, status="ok"))
        self.sweep().run()
        self.assertIsNotNone(self.reads(profile))
        with mock.patch.object(CompanionUsageSweep, "profile_trips", return_value={}):
            summary = self.sweep().run()
        self.assertEqual(summary["profiles"], 0)
        self.assertIsNone(self.reads(profile))
        self.assertEqual(len(self.host.asked), 1, "with nothing known the host is not asked")

    def test_a_host_that_cannot_be_asked_records_nothing_and_says_why(self) -> None:
        profile = self.profile()
        trip_id = self.trip(profile)
        self.only_this_profile(profile)
        self.host.answers.append(GatewayHostError("usage read over ssh exited 255: REASON-MARKER"))
        with self.assertLogs("control_plane_worker.companion_usage", level="WARNING") as logs:
            summary = self.sweep().run()
        self.assertEqual((summary["result"], summary["written"]), ("host_unreachable", 0))
        self.assertIn("host_failed", logs.output[0])
        self.assertIn("REASON-MARKER", logs.output[0], "the adapter's own safe reason is the one text that is logged")
        self.assertEqual(self.rows(trip_id), [])

    def test_a_failure_part_way_through_a_profile_rolls_back_its_rows_and_cursors_together_and_the_next_profile_still_records(self) -> None:
        profile, other = self.profile(), self.profile()
        trip_id, other_trip = self.trip(profile), self.trip(other)
        first = series(profile, "first", calls=2, i=20, o=2)
        second = series(profile, "second", calls=3, i=30, o=3)
        fine = series(other, "fine", calls=4, i=40, o=4)
        real = CompanionUsageSweep._set_cursor
        seen: list[str] = []

        def failing(conn: Any, key: str, item: SeriesUsage, exists: bool, before: Any = None) -> None:
            seen.append(item.profile)
            if item.series == second.series:
                raise RuntimeError("DB-MARKER connection string")
            real(conn, key, item, exists, before)

        self.host.answers.append(UsageRead({profile: "ok", other: "ok"}, [first, second, fine]))
        self.keys += [first.series, second.series, fine.series]
        real_usage = self.host.usage
        self.host.usage = lambda profiles, since: real_usage([profile, other], since)  # type: ignore[method-assign]
        with mock.patch.object(CompanionUsageSweep, "_set_cursor", staticmethod(failing)):
            with self.assertLogs("control_plane_worker.companion_usage", level="ERROR") as logs:
                summary = self.sweep().run()
        self.assertEqual((summary["result"], summary["failed_profiles"], summary["written"]), ("partial", 1, 1))
        self.assertIn("profile_failed", logs.output[0])
        self.assertIn("RuntimeError", logs.output[0])
        self.assertNotIn("DB-MARKER", logs.output[0], "a driver's text can carry a connection string: class and SQLSTATE only")
        self.assertEqual(self.rows(trip_id), [], "the first series' row did not survive its neighbour's failure")
        self.assertEqual(self.conn.execute("SELECT count(*)::int AS n FROM control_plane.companion_usage_cursors WHERE series_key = %s",
                                           (self.sk(first),)).fetchone()["n"], 0, "and neither did its cursor")
        self.assertEqual(len(self.rows(other_trip)), 1, "one profile's failure does not stop the others")
        self.host.answers.append(UsageRead({profile: "ok", other: "ok"}, [first, second, fine]))
        again = self.sweep().run()
        self.assertEqual((again["written"], again["result"]), (2, "ok"), "the failed profile is written once, the other is unchanged")

    def test_F3_a_series_claiming_more_calls_than_a_row_holds_is_rejected_loudly_and_the_cursor_stays(self) -> None:
        profile = self.profile()
        trip_id = self.trip(profile)
        self.only_this_profile(profile)
        bogus = series(profile, "bogus", calls=3_000_000_000, i=1, o=1)
        self.host.answers.append(self.answer(profile, bogus))
        summary = self.sweep().run()
        self.assertEqual((summary["rejected"], summary["written"], summary["result"]), (1, 0, "ok"))
        self.assertEqual(self.rows(trip_id), [])
        self.assertEqual(self.conn.execute("SELECT count(*)::int AS n FROM control_plane.companion_usage_cursors WHERE series_key = %s",
                                           (self.sk(bogus),)).fetchone()["n"], 0)

    def test_F3_a_last_seen_far_in_the_future_or_past_the_calendar_is_booked_now_not_a_crash(self) -> None:
        profile = self.profile()
        trip_id = self.trip(profile)
        self.only_this_profile(profile)
        far = SeriesUsage(profile, key("far"), 999_999_999_999, 1, 5, 1, 0, 0, "openrouter", "vendor/model-a")
        self.host.answers.append(self.answer(profile, far))
        summary = self.sweep().run()
        self.assertEqual((summary["written"], summary["result"]), (1, "ok"))
        self.assertEqual(self.rows(trip_id)[0]["occurred_at"], NOW, "a time the host claims from the future is the time of the sweep")

    def test_the_salt_is_made_once_kept_and_changes_the_key(self) -> None:
        first = CompanionUsageSweep.load_salt(self.conn)
        self.assertEqual(len(first), 32)
        self.assertEqual(CompanionUsageSweep.load_salt(self.conn), first, "one salt per deployment, made on first use and kept")
        host_hash = key("x")
        self.assertNotEqual(CompanionUsageSweep.series_key(first, host_hash), host_hash)
        self.assertNotEqual(CompanionUsageSweep.series_key(first, host_hash), CompanionUsageSweep.series_key(b"\x01" * 32, host_hash))
        self.assertRegex(CompanionUsageSweep.series_key(first, host_hash), r"^[a-f0-9]{32}$")

    def test_nothing_but_counts_and_ids_reaches_the_ledger(self) -> None:
        profile = self.profile()
        trip_id = self.trip(profile)
        self.only_this_profile(profile)
        self.host.answers.append(self.answer(profile, series(profile, "main", calls=1, i=5, o=1)))
        self.sweep().run()
        [row] = self.rows(trip_id)
        text = " ".join(str(v) for v in row.values())
        self.assertNotIn(profile, text, "not even the profile's name")
        columns = {r["column_name"] for r in self.conn.execute(
            "SELECT column_name FROM information_schema.columns WHERE table_schema='control_plane' AND table_name='model_usage_events'").fetchall()}
        self.assertEqual(columns, {"id", "occurred_at", "trip_id", "user_id", "service", "provider", "model", "input_tokens", "output_tokens",
                                   "cached_tokens", "total_tokens", "latency_ms", "outcome", "used_fallback", "source_key", "calls",
                                   "reported_cost_usd", "cost_source"})

    def test_the_interval_holds_and_the_advisory_lock_makes_a_second_sweep_stand_down(self) -> None:
        profile = self.profile()
        self.trip(profile)
        self.only_this_profile(profile)
        ticks = iter([0.0, 10.0, 400.0])
        sweep = CompanionUsageSweep(DB_URL, self.host, env=ON, interval_minutes=5, clock=lambda: next(ticks), now_fn=lambda: NOW)
        self.assertIsNotNone(sweep.maybe_run())
        self.assertIsNone(sweep.maybe_run(), "ten seconds later: not due")
        self.assertIsNotNone(sweep.maybe_run(), "after the interval: due")
        holder = psycopg.connect(DB_URL, row_factory=dict_row, autocommit=True)
        try:
            from control_plane_worker.companion_usage import ADVISORY_LOCK_TEXT
            holder.execute("SELECT pg_advisory_lock(hashtext(%s))", (ADVISORY_LOCK_TEXT,))
            self.assertEqual(self.sweep().run()["result"], "lock_busy")
        finally:
            holder.close()


@unittest.skipIf(SKIP, "CONTROL_PLANE_TEST_DATABASE_URL not set")
class ModelSweepTests(unittest.TestCase):
    """AC-7 and AC-12: the sweep keeps what each profile holds, and the model read can never cost the usage reading anything."""

    CHAIN = [{"provider": "anthropic", "model": "claude-sonnet-5-5"}, {"provider": "openrouter", "model": "anthropic/claude-haiku-5.5"}]
    DELEGATION = {"provider": "openai-codex", "model": "gpt-6.2-astra"}

    @classmethod
    def setUpClass(cls) -> None:
        run_test_migrations()
        cls.conn = psycopg.connect(DB_URL, row_factory=dict_row, autocommit=True)

    @classmethod
    def tearDownClass(cls) -> None:
        cls.conn.close()

    def setUp(self) -> None:
        self.host = ModelHost()
        self.trips: list[str] = []
        self.profiles: list[str] = []
        self.keys: list[str] = []

    def tearDown(self) -> None:
        c = self.conn
        salt = CompanionUsageSweep.load_salt(c)
        for host_hash in self.keys:
            k = CompanionUsageSweep.series_key(salt, host_hash)
            c.execute("DELETE FROM control_plane.model_usage_events WHERE source_key LIKE %s", (f"cmp:{k}:%",))
            c.execute("DELETE FROM control_plane.companion_usage_cursors WHERE series_key = %s", (k,))
        for profile in self.profiles:
            c.execute("DELETE FROM control_plane.companion_usage_reads WHERE profile = %s", (profile,))
            c.execute("DELETE FROM control_plane.companion_model_states WHERE profile = %s", (profile,))
            c.execute("DELETE FROM control_plane.companion_model_deliveries WHERE profile = %s", (profile,))
        for trip_id in self.trips:
            c.execute("DELETE FROM control_plane.model_usage_events WHERE trip_id = %s", (trip_id,))
            c.execute("DELETE FROM control_plane.trips WHERE id = %s", (trip_id,))

    def profile_with_trip(self) -> tuple[str, str]:
        profile = f"mo{rnd(5)}"
        self.profiles.append(profile)
        trip_id = f"trip_{rnd(8)}"
        self.conn.execute("INSERT INTO control_plane.trips(id, slug, lifecycle_state, hermes_profile) VALUES (%s, %s, 'ready_private', %s)",
                          (trip_id, "model-" + rnd(4), profile))
        self.trips.append(trip_id)
        return profile, trip_id

    def sweep(self, now: datetime = NOW) -> CompanionUsageSweep:
        # The shared test database may hold other trips: the fake host answers for them as `absent`, which is harmless here.
        return CompanionUsageSweep(DB_URL, self.host, env=ON, interval_minutes=5, now_fn=lambda: now)

    def state(self, profile: str) -> dict[str, Any] | None:
        return self.conn.execute("SELECT * FROM control_plane.companion_model_states WHERE profile = %s", (profile,)).fetchone()

    def test_AC7_a_profile_never_rolled_shows_the_chain_it_holds_with_its_trip_and_when_it_was_read(self) -> None:
        profile, trip_id = self.profile_with_trip()
        self.host.models[profile] = ("ok", self.CHAIN, self.DELEGATION)
        summary = self.sweep().run()
        self.assertEqual(summary["result"], "ok")
        row = self.state(profile)
        self.assertEqual((row["trip_id"], row["status"], row["chain"], row["delegation"], row["read_at"]),
                         (trip_id, "ok", self.CHAIN, self.DELEGATION, NOW))
        self.assertIn(profile, self.host.model_asked[0], "every profile the sweep resolves is asked about")

    def test_a_later_sweep_moves_the_row_and_only_ok_keeps_a_chain(self) -> None:
        profile, _ = self.profile_with_trip()
        self.host.models[profile] = ("ok", self.CHAIN, None)
        self.sweep(NOW).run()
        self.host.models[profile] = ("unreadable", None, None)
        self.sweep(NOW + timedelta(minutes=5)).run()
        row = self.state(profile)
        self.assertEqual((row["status"], row["chain"], row["delegation"], row["read_at"]), ("unreadable", None, None, NOW + timedelta(minutes=5)))
        self.host.models[profile] = ("ok", [self.CHAIN[0]], None)
        self.sweep(NOW + timedelta(minutes=10)).run()
        self.assertEqual((self.state(profile)["status"], self.state(profile)["chain"]), ("ok", [self.CHAIN[0]]))

    def test_a_profile_the_control_plane_no_longer_knows_loses_its_row_and_the_deliveries_are_never_touched(self) -> None:
        gone, gone_trip = self.profile_with_trip()
        kept, _ = self.profile_with_trip()
        self.host.models.update({gone: ("ok", self.CHAIN, None), kept: ("ok", self.CHAIN, None)})
        self.conn.execute("INSERT INTO control_plane.companion_model_deliveries(profile, trip_id, outcome, wanted) VALUES (%s, %s, 'applied', '{}'::jsonb)",
                          (gone, gone_trip))
        self.sweep().run()
        self.assertIsNotNone(self.state(gone))
        self.conn.execute("UPDATE control_plane.trips SET hermes_profile = NULL WHERE id = %s", (gone_trip,))
        self.sweep().run()
        self.assertIsNone(self.state(gone))
        self.assertIsNotNone(self.state(kept))
        self.assertEqual(self.conn.execute("SELECT count(*) AS n FROM control_plane.companion_model_deliveries WHERE profile = %s", (gone,)).fetchone()["n"], 1)

    def test_a_profile_naming_no_single_trip_is_kept_with_no_trip(self) -> None:
        profile, _ = self.profile_with_trip()
        self.conn.execute("INSERT INTO control_plane.trips(id, slug, lifecycle_state, hermes_profile) VALUES (%s, %s, 'ready_private', %s)",
                          (f"trip_{rnd(8)}", "model-" + rnd(4), profile))
        self.trips.append(self.conn.execute("SELECT id FROM control_plane.trips WHERE slug LIKE 'model-%%' ORDER BY id DESC LIMIT 1").fetchone()["id"])
        self.host.models[profile] = ("ok", self.CHAIN, None)
        self.sweep().run()
        self.assertIsNone(self.state(profile)["trip_id"])

    def test_AC12_an_installer_that_refuses_the_request_stores_every_profile_unsupported_and_usage_is_unaffected(self) -> None:
        profile, trip_id = self.profile_with_trip()
        item = series(profile, "main", calls=3, i=100, o=20)
        self.keys.append(item.series)
        self.host.usage = lambda profiles, since: UsageRead({profile: "ok"}, [item])  # type: ignore[method-assign]
        self.host.model_errors.append(ModelReadRefused("model read over ssh exited 2: companion-install-host: handoff validation failed"))
        with self.assertLogs("control_plane_worker.companion_usage", level="INFO") as logs:
            summary = self.sweep().run()
        self.assertEqual((summary["result"], summary["written"], summary["calls"]), ("ok", 1, 3), "the usage row is written")
        row = self.state(profile)
        self.assertEqual((row["status"], row["chain"], row["delegation"]), ("unsupported", None, None))
        said = [line for line in logs.output if "model_read" in line]
        self.assertEqual(len(said), 1)
        self.assertIn("host_does_not_know_the_request", said[0])
        self.assertEqual(len(self.rows_for(trip_id)), 1)

    def rows_for(self, trip_id: str) -> list[dict[str, Any]]:
        return self.conn.execute("SELECT * FROM control_plane.model_usage_events WHERE trip_id = %s", (trip_id,)).fetchall()

    def test_a_host_that_cannot_be_asked_leaves_the_previous_rows_and_is_said_once_per_change(self) -> None:
        profile, _ = self.profile_with_trip()
        self.host.models[profile] = ("ok", self.CHAIN, None)
        sweep = self.sweep(NOW)
        sweep.run()
        self.host.model_errors += [GatewayHostError("model read over ssh timed out after 90s: REASON-MARKER"),
                                   GatewayHostError("model read over ssh timed out after 90s: REASON-MARKER")]
        with self.assertLogs("control_plane_worker.companion_usage", level="INFO") as logs:
            for _ in range(2):
                summary = sweep.run()
                self.assertEqual(summary["result"], "ok", "the usage sweep itself is fine")
        said = [line for line in logs.output if "model_read" in line]
        self.assertEqual(len(said), 1, "said when it changes, not every sweep: " + "\n".join(said))
        self.assertIn("REASON-MARKER", said[0])
        row = self.state(profile)
        self.assertEqual((row["status"], row["chain"], row["read_at"]), ("ok", self.CHAIN, NOW), "the last answer, and its time, stand")

    def test_a_failure_storing_the_models_never_costs_the_usage_rows_or_poisons_the_connection(self) -> None:
        profile, trip_id = self.profile_with_trip()
        item = series(profile, "main", calls=2, i=50, o=5)
        self.keys.append(item.series)
        self.host.usage = lambda profiles, since: UsageRead({profile: "ok"}, [item])  # type: ignore[method-assign]
        # A shape the table's own check refuses: the INSERT fails, and the next statements on the same connection must still run.
        self.host.models[profile] = ("ok", self.CHAIN, None)

        def broken(self_, conn, answers, trips):
            conn.execute("INSERT INTO control_plane.companion_model_states(profile, status) VALUES ('Not A Profile', 'ok')")
        with mock.patch.object(CompanionUsageSweep, "_store_model_states", broken), \
                self.assertLogs("control_plane_worker.companion_usage", level="WARNING") as logs:
            summary = self.sweep().run()
        self.assertEqual((summary["result"], summary["written"]), ("ok", 1))
        self.assertEqual(len(self.rows_for(trip_id)), 1)
        self.assertTrue(any("model_read_sweep_failed" in line and "error=" in line for line in logs.output), logs.output)
        self.assertNotIn("Not A Profile", " ".join(logs.output))
        again = self.sweep(NOW + timedelta(minutes=5)).run()       # the connection is a new one, but the sweep goes on as before
        self.assertEqual(again["result"], "ok")
        self.assertEqual(self.state(profile)["status"], "ok")

    def test_an_adapter_with_no_model_read_is_left_alone_and_a_failure_log_never_names_a_profile(self) -> None:
        profile, _ = self.profile_with_trip()
        plain = FakeHost()
        self.profiles.append(profile)
        sweep = CompanionUsageSweep(DB_URL, plain, env=ON, interval_minutes=5, now_fn=lambda: NOW)
        with self.assertNoLogs("control_plane_worker.companion_usage", level="WARNING"):
            self.assertEqual(sweep.run()["result"], "ok")
        self.assertIsNone(self.state(profile))
        self.host.model_errors.append(GatewayHostError("model read over ssh exited 255"))
        with self.assertLogs("control_plane_worker.companion_usage", level="INFO") as logs:
            self.sweep().run()
        self.assertTrue(any("model_read_host_failed" in line for line in logs.output))
        self.assertNotIn(profile, " ".join(line for line in logs.output if "model_read" in line), "a log never names a profile")


if __name__ == "__main__":
    unittest.main()
