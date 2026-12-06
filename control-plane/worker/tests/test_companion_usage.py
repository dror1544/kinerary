"""The companions' model usage, read into the owner's usage ledger (owner dashboard slice S2b, AC-3).

Three layers, as test_gateway_reconcile.py: the adapter's parsing of the host's lines (a forged or truncated answer is an error, never a
shorter list), the sweep against a real PostgreSQL (CONTROL_PLANE_TEST_DATABASE_URL; skipped without one) with a fake host that records
every call, and the switch. What the sweep must get right is arithmetic and honesty: a row is the DIFFERENCE since the last sweep, a
restart and a lost cursor never write a stretch twice, a counter that went down writes nothing, and what the host could not read is
said, not read as zero.
"""
from __future__ import annotations

import hashlib
import logging
import secrets
import unittest
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from typing import Any
from unittest import mock

import psycopg
from psycopg.rows import dict_row

from control_plane_worker.companion_usage import (
    CompanionUsageSweep, SeriesUsage, SshUsageAdapter, UsageRead, usage_ledger_enabled,
)
from control_plane_worker.gateway_reconcile import GatewayHostError
from tests.support.test_database import test_database_url
from tests.test_provisioner import run_test_migrations

DB_URL = test_database_url()
SKIP = not DB_URL
NOW = datetime(2026, 12, 5, 12, 0, tzinfo=timezone.utc)
ON = {"USAGE_LEDGER_ENABLED": "1"}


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
           provider: str | None = "openrouter", model: str | None = "vendor/model-a") -> SeriesUsage:
    return SeriesUsage(profile, key(f"{profile}:{label}"), int(last_seen.timestamp()), calls, i, o, cr, cw, provider, model)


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

        def failing(conn: Any, key: str, item: SeriesUsage, exists: bool) -> None:
            seen.append(item.profile)
            if item.series == second.series:
                raise RuntimeError("DB-MARKER connection string")
            real(conn, key, item, exists)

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
                                   "cached_tokens", "total_tokens", "latency_ms", "outcome", "used_fallback", "source_key", "calls"})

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


if __name__ == "__main__":
    unittest.main()
