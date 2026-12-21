"""The companions' model usage, read into the owner's usage ledger (owner dashboard slice S2b, AC-3).

A trip's companion is a Hermes profile. Hermes keeps CUMULATIVE token counters per session, model, provider and task in the profile's
`state.db` (`session_model_usage`); nothing there says "this turn". So this sweep, every few minutes on the worker's idle poll:

  1. asks the companion host (the same forced command every other companion request uses; `companion_usage_read` in
     scripts/companion-install-host.sh) for the counters of the profiles the control plane knows, changed since a lower bound;
  2. writes ONE ledger row per series that moved: the DIFFERENCE from what that series had reported at the last sweep
     (`service = 'companion'`, `calls` = the calls since, tokens = the tokens since, and the cost since when Hermes kept one: its own
     `estimated` figure, or what a provider billed, `reported`; else NULL and the row is priced at read time like any other);
  3. records the new cumulative figures in `companion_usage_cursors` in the SAME transaction as the row, so a crash between the two
     is a retry of the same difference, never a double count; and the row's `source_key` names the series and its cumulative call
     count, so even a lost cursor cannot write the same stretch twice.

THE COST (slice S2c). The host also sends, for a version-2 request, two cumulative figures in millionths of a dollar or `-`: `actual`
(a provider's bill) and `estimated` (Hermes's own estimate). Each has its own cursor; the row books the difference of `actual` when it
moved, else of `estimated`. A series with no cost baseline (its cursor predates this) gets one from its first reading and books
nothing for it; a cost moving without a call moving waits for the next row, because the row key is the call count; a cost that went
down is a bad read that costs only the cost (the row's calls and tokens are still booked, the cursor keeps the higher figure).

A row written while a cost cursor is set but the reading carries no cost (or a lower one) is marked `deferred`, with no figure:
the next reading books everything since the cursor, those calls included, so the owner's page must not also price the row from the
price table (it counts it as unknown).

WHAT NEVER CROSSES. The host sends integers, a provider id, a model id and a one-way hash of (profile, session, model, provider,
task) in place of the session id. No message text, no title, no chat or user id ever leaves the host, and none can be stored here:
the ledger has no column for one. The user is NOT attributed: a companion's session is a group's or a person's conversation, and a
guess would charge the wrong person; `user_id` stays NULL.

PROFILE TO TRIP. From `trips.hermes_profile`: the one live trip that names it (not a retired slug). A profile that names none or
more than one live trip is booked to NO trip (NULL), never to a guess.

NOTHING IS READ AS ZERO. A profile the host could not read in full (`unsupported`: a Hermes without the table or a column,
`unreadable`, `refused`, a counter that is not a number) is LOGGED, once each time its state changes, and contributes nothing; the
sweep's summary line counts them every time. A counter that went DOWN is a bad read, not a new series: it writes nothing and the cursor keeps its higher figure
(`stale` in the summary), so a stale read followed by the true one never counts the stretch twice.

WHAT EACH COMPANION RUNS (owner dashboard F2, docs/specs/sprint-10/x-owner-f2-companion-delivery.md). The same sweep also asks the host
what model chain each profile's config.yaml holds (`companion_model_read`: provider and model NAMES, nothing else a config holds) and
keeps the answer in `companion_model_states`, one row per profile, so the owner's page can say what a companion runs, not what last
served it. It never costs the usage reading anything: it runs after it, on its own try, and any failure of it is caught, said ONCE per
change (class and the adapter's safe reason, never a profile's content) and leaves the previous rows standing. A host that REFUSES the
request (an installer from before F2) is stored as `unsupported` for every profile. Only `ok` carries a chain: the table says so.

THE SWITCH is the ledger's own, `USAGE_LEDGER_ENABLED=1` (exactly "1"), read here from this process's environment: the sweep is OFF
and says so at startup unless it is set, and OFF when there is no companion SSH host, so shipping this code records nothing by itself.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import logging
import os
import re
import secrets
import time
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from typing import Any, Callable, Sequence

from .gateway_reconcile import GatewayHostError, SshGatewayAdapter
from .mcp_bridge import log_fields

logger = logging.getLogger(__name__)

LEDGER_SETTING = "USAGE_LEDGER_ENABLED"
SERVICE = "companion"
#: A series is read while it has moved within this many days: long enough that a worker down over a long weekend loses nothing.
LOOKBACK_DAYS = 7
STATEMENT_TIMEOUT_MS = 20_000
#: The ledger's `calls` column is an integer: a series that claims more calls than this since the last sweep is not a series.
MAX_CALLS_PER_ROW = 2_000_000_000
ADVISORY_LOCK_TEXT = "kinerary.companion_usage_sweep"

_PROFILE = re.compile(r"[a-z0-9][a-z0-9-]{1,62}")
_TRIP_ID = re.compile(r"trip_[A-Za-z0-9]{8,64}")
_PROVIDER = re.compile(r"[a-z0-9][a-z0-9_.-]{0,39}")
_MODEL = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:/@+-]{0,99}")
_STATUS_LINE = re.compile(r"PROFILE ([a-z0-9][a-z0-9-]{1,62}) (ok|absent|refused|unsupported|unreadable)")
_USAGE_LINE = re.compile(
    r"USAGE ([a-z0-9][a-z0-9-]{1,62}) ([a-f0-9]{32}) ([0-9]{1,12}) ([0-9]{1,15}) ([0-9]{1,15}) ([0-9]{1,15}) ([0-9]{1,15}) ([0-9]{1,15}) "
    r"(-|[a-z0-9][a-z0-9_.-]{0,39}) (-|[A-Za-z0-9][A-Za-z0-9_.:/@+-]{0,99})"
    # The cost words (slice S2c): two figures in millionths of a dollar, or `-`, present only when the host answers a version-2 request,
    # so the worker still reads a host that has not been updated, with no cost. At most 12 digits: under a million dollars.
    r"(?: (-|[0-9]{1,12}) (-|[0-9]{1,12}))?"
)
_USAGE_END = re.compile(r"USAGE_END ([0-9]{1,6})")
_MODEL_LINE = re.compile(r"MODEL ([a-z0-9][a-z0-9-]{1,62}) (ok|absent|refused|unsupported|unreadable) (\{.*\})")
_MODEL_END = re.compile(r"MODEL_READ ([0-9]{1,4})")
#: What a profile may HOLD: wider than what the owner may save (the host's own read pattern), checked again here before a row is stored.
_HELD_PROVIDER = re.compile(r"[a-z0-9][a-z0-9-]{0,39}")
_HELD_MODEL = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}")
#: A model id never looks like a credential: such an entry is not stored (the host refuses it too).
_HELD_KEYLIKE = re.compile(r"(?:^|/)(?:(?:sk|rk|pk)[-_]|ghp_|gho_|xox|AKIA|eyJ)|[A-Za-z0-9]{40,}")
_HELD_MAX_ENTRIES = 9


@dataclass(frozen=True)
class SeriesUsage:
    """One cumulative series as the host reports it. Every figure is a count since the session began."""

    profile: str
    series: str
    last_seen: int
    calls: int
    input_tokens: int
    output_tokens: int
    cache_read_tokens: int
    cache_write_tokens: int
    provider: str | None
    model: str | None
    #: Hermes's cumulative cost for the series in millionths of a dollar: what a provider billed, and Hermes's own estimate. None is
    #: "no reading" (a host that does not send them, a subscription, a status that says nothing), never 0.
    actual_cost_micros: int | None = None
    estimated_cost_micros: int | None = None
    #: The host's line carried the two cost words (a dash is still a word). False is a host from before slice S2c.
    cost_words: bool = False


@dataclass(frozen=True)
class UsageRead:
    #: profile -> ok | absent | refused | unsupported | unreadable, for EXACTLY the profiles asked.
    statuses: dict[str, str]
    series: list[SeriesUsage]


def _held_entry(item: Any) -> dict[str, str] | None:
    if (isinstance(item, dict) and set(item) == {"provider", "model"} and isinstance(item["provider"], str)
            and isinstance(item["model"], str) and _HELD_PROVIDER.fullmatch(item["provider"]) and _HELD_MODEL.fullmatch(item["model"])
            and not _HELD_KEYLIKE.search(item["model"])):
        return {"provider": item["provider"], "model": item["model"]}
    return None


def checked_model_state(status: str, body: str) -> tuple[str, list[dict[str, str]] | None, dict[str, str] | None]:
    """(status, chain, delegation) for one profile as the host said it, checked again here. Only `ok` carries a chain (the table's own
    rule); an `ok` whose body does not pass the shape is `unreadable`, never stored as it came."""
    if status != "ok":
        return status, None, None
    try:
        doc = json.loads(body)
    except ValueError:
        return "unreadable", None, None
    if (not isinstance(doc, dict) or set(doc) != {"chain", "delegation"} or not isinstance(doc["chain"], list)
            or not 1 <= len(doc["chain"]) <= _HELD_MAX_ENTRIES):
        return "unreadable", None, None
    chain = [_held_entry(item) for item in doc["chain"]]
    delegation = None if doc["delegation"] is None else _held_entry(doc["delegation"])
    if not all(chain) or (doc["delegation"] is not None and delegation is None):
        return "unreadable", None, None
    return "ok", [c for c in chain if c], delegation


class ModelReadRefused(GatewayHostError):
    """The host ANSWERED the model read with a refusal (its script exits 2 on a request it does not know): an installer from before F2."""


class SshUsageAdapter(SshGatewayAdapter):
    """The gateway adapter's forced-command connection, asking one more thing."""

    USAGE_TIMEOUT_SECONDS = 90

    def usage(self, profiles: Sequence[str], since_epoch: int) -> UsageRead:
        """The host's usage answer for `profiles`, parsed by FULL MATCH. Raises GatewayHostError unless the host answered for
        exactly the profiles asked, every USAGE line belongs to a profile that said `ok`, and the closing count matches: a
        truncated answer is not a shorter one."""
        names = list(dict.fromkeys(profiles))
        if not names or not all(_PROFILE.fullmatch(n) for n in names):
            raise GatewayHostError(f"refusing to ask about {len(names)} profile(s)")
        if len(names) > self.MAX_PROFILES:
            merged = UsageRead({}, [])
            for start in range(0, len(names), self.MAX_PROFILES):
                part = self.usage(names[start:start + self.MAX_PROFILES], since_epoch)
                merged = UsageRead({**merged.statuses, **part.statuses}, merged.series + part.series)
            return merged
        lines = self._ssh(
            {"record_type": "companion_usage_read", "schema_version": 2, "profiles": names, "since_epoch": int(since_epoch)},
            self.USAGE_TIMEOUT_SECONDS, "usage read",
        )
        statuses: dict[str, str] = {}
        series: list[SeriesUsage] = []
        ended: int | None = None
        for index, line in enumerate(lines):
            end = _USAGE_END.fullmatch(line)
            if end:
                if index != len(lines) - 1:
                    raise GatewayHostError("usage read had lines after its end marker")
                ended = int(end.group(1))
                continue
            status = _STATUS_LINE.fullmatch(line)
            if status:
                if status.group(1) not in names or status.group(1) in statuses or series:
                    raise GatewayHostError(f"usage read returned a status line that does not belong (line {index + 1})")
                statuses[status.group(1)] = status.group(2)
                continue
            row = _USAGE_LINE.fullmatch(line)
            if not row or statuses.get(row.group(1)) != "ok":
                raise GatewayHostError(f"usage read returned a line that is not usage (line {index + 1})")
            g = row.groups()
            series.append(SeriesUsage(
                profile=g[0], series=g[1], last_seen=int(g[2]), calls=int(g[3]), input_tokens=int(g[4]), output_tokens=int(g[5]),
                cache_read_tokens=int(g[6]), cache_write_tokens=int(g[7]),
                provider=None if g[8] == "-" else g[8], model=None if g[9] == "-" else g[9],
                actual_cost_micros=None if g[10] in (None, "-") else int(g[10]),
                estimated_cost_micros=None if g[11] in (None, "-") else int(g[11]),
                cost_words=g[10] is not None,
            ))
        if ended is None or ended != len(series) or set(statuses) != set(names):
            raise GatewayHostError(f"usage read answered for {len(statuses)} of {len(names)} profile(s), end marker {ended}")
        return UsageRead(statuses, series)

    def model_read(self, profiles: Sequence[str]) -> dict[str, tuple[str, list[dict[str, str]] | None, dict[str, str] | None]]:
        """What the host says each profile's config.yaml holds: {profile: (status, chain, delegation)}, every line matched in full, every
        value shape-checked again here. Raises ModelReadRefused when the host refuses the request (an older installer) and
        GatewayHostError for anything else: it was not asked, or what came back is not an answer for exactly the profiles asked."""
        names = list(dict.fromkeys(profiles))
        if not names or not all(_PROFILE.fullmatch(n) for n in names):
            raise GatewayHostError(f"refusing to ask about {len(names)} profile(s)")
        if len(names) > self.MAX_PROFILES:
            merged: dict[str, Any] = {}
            for start in range(0, len(names), self.MAX_PROFILES):
                merged.update(self.model_read(names[start:start + self.MAX_PROFILES]))
            return merged
        try:
            lines = self._ssh({"record_type": "companion_model_read", "schema_version": 1, "profiles": names},
                              self.USAGE_TIMEOUT_SECONDS, "model read")
        except GatewayHostError as exc:
            if " exited 2:" in exc.safe_reason:
                raise ModelReadRefused(exc.safe_reason) from None
            raise
        answers: dict[str, tuple[str, list[dict[str, str]] | None, dict[str, str] | None]] = {}
        ended: int | None = None
        for index, line in enumerate(lines):
            end = _MODEL_END.fullmatch(line)
            if end:
                if index != len(lines) - 1:
                    raise GatewayHostError("model read had lines after its end marker")
                ended = int(end.group(1))
                continue
            row = _MODEL_LINE.fullmatch(line)
            if not row or row.group(1) not in names or row.group(1) in answers:
                raise GatewayHostError(f"model read returned a line that is not a verdict (line {index + 1})")
            answers[row.group(1)] = checked_model_state(row.group(2), row.group(3))
        if ended is None or ended != len(answers) or set(answers) != set(names):
            raise GatewayHostError(f"model read answered for {len(answers)} of {len(names)} profile(s), end marker {ended}")
        return answers


def usage_ledger_enabled(env: dict[str, str] | os._Environ[str] = os.environ) -> tuple[bool, bool]:
    """(enabled, unrecognized): only exactly `1` turns it on, as in usage-ledger.ts."""
    raw = (env.get(LEDGER_SETTING) or "").strip()
    return raw == "1", raw not in ("", "0", "1")


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def new_event_id() -> str:
    return "usg_" + secrets.token_hex(12)


class CompanionUsageSweep:
    """Reads the companions' counters and writes the differences. One per worker process; `maybe_run` is what the poll loop calls on
    an idle poll, and it does nothing until the interval has passed."""

    def __init__(
        self, db_url: str, adapter: Any, *, interval_minutes: float = 5.0, lookback_days: int = LOOKBACK_DAYS,
        env: dict[str, str] | None = None, clock: Callable[[], float] = time.monotonic, now_fn: Callable[[], datetime] = _utcnow,
    ) -> None:
        self._db_url, self._adapter = db_url, adapter
        self._interval = max(0.0, float(interval_minutes)) * 60
        self._lookback = max(1, int(lookback_days))
        self._clock, self._now = clock, now_fn
        enabled, self._unrecognized = usage_ledger_enabled(env if env is not None else os.environ)
        self._last: float | None = None
        self._last_status: dict[str, str] = {}
        self._last_sends_cost: bool | None = None
        #: What the last model read said was wrong (a short closed word, or None): said when it changes, not every sweep.
        self._last_model_problem: str | None = None
        self.enabled = enabled and self._interval > 0 and callable(getattr(adapter, "usage", None))
        self._switch_on = enabled

    # -- startup line ---------------------------------------------------------

    def describe(self) -> str:
        if self.enabled:
            return (f"companion usage: ON every {self._interval / 60:g} min over the companion forced command "
                    "(counters and ids only; the user is never attributed)")
        if self._unrecognized:
            return f"companion usage: OFF ({LEDGER_SETTING} is set to something other than 1; only 1 turns it on)"
        if not self._switch_on:
            return f"companion usage: OFF ({LEDGER_SETTING} is not 1): the companions' model calls are NOT in the usage ledger"
        if self._interval <= 0:
            return "companion usage: OFF (--companion-usage-minutes 0): the companions' model calls are NOT in the usage ledger"
        return (f"companion usage: OFF ({type(self._adapter).__name__} cannot ask a host for usage: no companion SSH host is "
                "configured): the companions' model calls are NOT in the usage ledger")

    # -- scheduling -----------------------------------------------------------

    def maybe_run(self, should_stop: Callable[[], bool] = lambda: False) -> dict[str, Any] | None:
        if not self.enabled:
            return None
        now = self._clock()
        if self._last is not None and now - self._last < self._interval:
            return None
        self._last = now
        return self.run(should_stop)

    # -- one sweep ------------------------------------------------------------

    def _connect(self) -> Any:
        import psycopg
        from psycopg.rows import dict_row

        conn = psycopg.connect(self._db_url, row_factory=dict_row, connect_timeout=10)
        try:
            conn.execute(f"SET statement_timeout = {int(STATEMENT_TIMEOUT_MS)}")
            conn.commit()
        except Exception:
            conn.close()
            raise
        return conn

    @staticmethod
    def profile_trips(conn: Any) -> dict[str, str | None]:
        """profile -> the ONE live trip that names it, else None (none live, or several: never a guess)."""
        rows = conn.execute(
            "SELECT hermes_profile AS profile, id AS trip_id, (slug LIKE 'retired-%%') AS retired FROM control_plane.trips "
            "WHERE hermes_profile IS NOT NULL ORDER BY hermes_profile, id"
        ).fetchall()
        named: dict[str, list[tuple[str, bool]]] = {}
        for row in rows:
            if _PROFILE.fullmatch(row["profile"]):
                named.setdefault(row["profile"], []).append((row["trip_id"], bool(row["retired"])))
        out: dict[str, str | None] = {}
        for profile, trips in named.items():
            live = [trip for trip, retired in trips if not retired] or [trip for trip, _ in trips]
            out[profile] = live[0] if len(live) == 1 and _TRIP_ID.fullmatch(live[0]) else None
        return out

    def run(self, should_stop: Callable[[], bool] = lambda: False) -> dict[str, Any]:
        summary: dict[str, Any] = {
            "profiles": 0, "read": 0, "not_read": 0, "series": 0, "written": 0, "calls": 0, "unchanged": 0, "stale": 0,
            "unattributed": 0, "rejected": 0, "costed": 0, "failed_profiles": 0, "result": "ok",
        }
        conn = self._connect()
        try:
            if not conn.execute("SELECT pg_try_advisory_lock(hashtext(%s)) AS got", (ADVISORY_LOCK_TEXT,)).fetchone()["got"]:
                summary["result"] = "lock_busy"
                return summary
            try:
                trips = self.profile_trips(conn)
                conn.commit()
                summary["profiles"] = len(trips)
                if not trips:
                    # No profile is known any more: the rows of the ones that were go too, or the owner's page would go on
                    # showing them and, as their last check ages, warn that the sweep has stopped.
                    self._store_statuses(conn, {}, {})
                    try:
                        self._store_model_states(conn, {}, {})
                    except Exception as exc:
                        self._say_model_problem("sweep_failed", error=type(exc).__name__, sqlstate=getattr(exc, "sqlstate", None),
                                                effect="the owner's page shows the previous reading of what each companion runs")
                    return summary
                since = int((self._now() - timedelta(days=self._lookback)).timestamp())
                try:
                    answer = self._adapter.usage(sorted(trips), since)
                except GatewayHostError as exc:
                    # The host could not be ASKED or answered with something that is not a verdict: nothing is recorded, and it is
                    # said so, with the adapter's own safe reason.
                    summary["result"] = "host_unreachable"
                    logger.warning(log_fields("companion_usage.host_failed", reason=getattr(exc, "safe_reason", "see worker log")))
                    return summary
                self._note_statuses(answer.statuses, summary)
                self._store_statuses(conn, answer.statuses, trips)
                self._note_cost_support(answer.series, summary)
                salt = self.load_salt(conn)
                by_profile: dict[str, list[SeriesUsage]] = {}
                for item in answer.series:
                    by_profile.setdefault(item.profile, []).append(item)
                for profile in sorted(by_profile):
                    if should_stop():
                        summary["result"] = "stopped"
                        break
                    try:
                        self._record_profile(conn, profile, trips.get(profile), by_profile[profile], salt, summary)
                    except Exception as exc:
                        # One profile's rows and cursors rolled back together (its transaction); the others still record. Said, with the
                        # class and SQLSTATE only: a driver's text can carry a connection string.
                        summary["failed_profiles"] += 1
                        if summary["result"] == "ok":
                            summary["result"] = "partial"
                        logger.error(log_fields("companion_usage.profile_failed", profile=profile, error=type(exc).__name__,
                                                sqlstate=getattr(exc, "sqlstate", None), effect="its usage this sweep is not in the ledger"))
                if summary["result"] != "stopped":
                    self._sweep_models(conn, trips)
            finally:
                try:
                    conn.execute("SELECT pg_advisory_unlock(hashtext(%s))", (ADVISORY_LOCK_TEXT,))
                    conn.commit()
                except Exception:
                    pass
        except Exception as exc:  # the loop's own handler prints the class and SQLSTATE; the summary says it happened
            summary["result"] = "failed"
            logger.error(log_fields("companion_usage.sweep_failed", error=type(exc).__name__, sqlstate=getattr(exc, "sqlstate", None)))
        finally:
            conn.close()
        logger.info(log_fields("companion_usage.sweep", **summary))
        return summary

    def _note_cost_support(self, items: Sequence[SeriesUsage], summary: dict[str, Any]) -> None:
        """A host whose script predates slice S2c answers the old line: every companion row then books NO cost, and nothing else shows
        it. Said when it changes (not every five minutes), as a profile that cannot be read is. An answer with no series says nothing."""
        if not items:
            return
        sends = any(item.cost_words for item in items)
        summary["host_sends_cost"] = sends
        if sends != self._last_sends_cost and (not sends or self._last_sends_cost is not None):
            if sends:
                logger.info(log_fields("companion_usage.host_sends_cost", effect="companion rows now carry the cost Hermes kept"))
            else:
                logger.warning(log_fields(
                    "companion_usage.host_sends_no_cost",
                    effect="companion rows carry no cost; they are priced from the price table or unknown",
                    fix="install the companion host script from this release"))
        self._last_sends_cost = sends

    def _note_statuses(self, statuses: dict[str, str], summary: dict[str, Any]) -> None:
        for profile, status in statuses.items():
            if status == "ok":
                summary["read"] += 1
            else:
                summary["not_read"] += 1
                # Said when it CHANGES (a profile whose directory was torn down would otherwise be named every five minutes).
                # `unsupported` and `unreadable` are always worth a line the first time: a Hermes this reader does not understand
                # is the failure that must not look like a free companion.
                if self._last_status.get(profile) != status:
                    level = logging.WARNING if status in ("unsupported", "unreadable", "refused") else logging.INFO
                    logger.log(level, log_fields("companion_usage.profile_not_read", profile=profile, status=status,
                                                 effect="its model calls are not in the usage ledger"))
        self._last_status = dict(statuses)

    def _store_statuses(self, conn: Any, statuses: dict[str, str], trips: dict[str, str | None]) -> None:
        """What the host just said about each profile, kept where the owner's Cost page can read it (owner dashboard F1): the log
        line above is said once per change and is gone with the log. One row per profile: its trip as this sweep resolved it, the
        status, when it was checked, and since when it has had this status. A profile the control plane no longer knows loses its
        row. Only what the host ANSWERED about is touched, so a sweep that could not ask leaves the last answers, and their
        `checked_at`, standing: the page reads that age. Best effort: a failure here is logged and never costs the sweep its rows."""
        now = self._now()
        try:
            for profile, status in statuses.items():
                conn.execute(
                    "INSERT INTO control_plane.companion_usage_reads(profile, trip_id, status, checked_at, changed_at) "
                    "VALUES (%s, %s, %s, %s, %s) "
                    "ON CONFLICT (profile) DO UPDATE SET trip_id = EXCLUDED.trip_id, checked_at = EXCLUDED.checked_at, "
                    "changed_at = CASE WHEN companion_usage_reads.status = EXCLUDED.status THEN companion_usage_reads.changed_at "
                    "ELSE EXCLUDED.changed_at END, status = EXCLUDED.status",
                    (profile, trips.get(profile), status, now, now))
            conn.execute("DELETE FROM control_plane.companion_usage_reads WHERE NOT (profile = ANY(%s))", (sorted(trips),))
            conn.commit()
        except Exception as exc:
            try:
                conn.rollback()
            except Exception:
                pass
            logger.warning(log_fields("companion_usage.statuses_not_stored", error=type(exc).__name__,
                                      sqlstate=getattr(exc, "sqlstate", None), effect="the owner's cost page shows the previous reading"))

    # -- what each companion runs (owner dashboard F2) ----------------------------

    def _sweep_models(self, conn: Any, trips: dict[str, str | None]) -> None:
        """Ask the host what each known profile's config.yaml holds and keep it. Never raises: the usage reading above has already been
        recorded and must not be lost to this, so a failure is said (once per change) and the previous rows stand."""
        read = getattr(self._adapter, "model_read", None)
        if not callable(read):
            return
        try:
            try:
                answers = read(sorted(trips))
                problem = None
            except ModelReadRefused:
                # An installer from before F2 answers the request with a refusal: every profile is one this host cannot be read for.
                answers, problem = {profile: ("unsupported", None, None) for profile in trips}, "host_does_not_know_the_request"
            except GatewayHostError as exc:
                self._say_model_problem("host_failed", reason=getattr(exc, "safe_reason", "see worker log"),
                                        effect="the owner's page shows the previous reading of what each companion runs")
                return
            self._say_model_problem(problem, effect="every companion's model shows as not read (unsupported)")
            self._store_model_states(conn, answers, trips)
        except Exception as exc:
            try:
                conn.rollback()
            except Exception:
                pass
            self._say_model_problem("sweep_failed", error=type(exc).__name__, sqlstate=getattr(exc, "sqlstate", None),
                                    effect="the owner's page shows the previous reading of what each companion runs")

    def _say_model_problem(self, problem: str | None, **fields: Any) -> None:
        """One line when the model read's state CHANGES (a host that stays old would otherwise be named every five minutes); None clears
        it. Never a profile's name or content."""
        if problem == self._last_model_problem:
            return
        self._last_model_problem = problem
        if problem is not None:
            logger.warning(log_fields(f"companion_usage.model_read_{problem}", **fields))

    def _store_model_states(self, conn: Any, answers: dict[str, Any], trips: dict[str, str | None]) -> None:
        """One row per profile the host answered about: its trip as this sweep resolved it, the status, and, only for `ok`, the chain
        and delegation (as the table requires). A profile the control plane no longer knows loses its row. Only `companion_model_states`
        is touched, never the rollout's delivery record. A failure rolls back and raises to `_sweep_models`."""
        now = self._now()
        try:
            for profile, (status, chain, delegation) in answers.items():
                if profile not in trips:
                    continue
                ok = status == "ok" and chain is not None
                conn.execute(
                    "INSERT INTO control_plane.companion_model_states(profile, trip_id, status, chain, delegation, read_at) "
                    "VALUES (%s, %s, %s, %s::jsonb, %s::jsonb, %s) "
                    "ON CONFLICT (profile) DO UPDATE SET trip_id = EXCLUDED.trip_id, status = EXCLUDED.status, chain = EXCLUDED.chain, "
                    "delegation = EXCLUDED.delegation, read_at = EXCLUDED.read_at",
                    (profile, trips.get(profile), status if ok or status != "ok" else "unreadable",
                     json.dumps(chain) if ok else None, json.dumps(delegation) if ok and delegation is not None else None, now))
            conn.execute("DELETE FROM control_plane.companion_model_states WHERE NOT (profile = ANY(%s))", (sorted(trips),))
            conn.commit()
        except Exception:
            try:
                conn.rollback()
            except Exception:
                pass
            raise

    @staticmethod
    def load_salt(conn: Any) -> bytes:
        """The deployment's one random salt, made on first use. The host's series hash is of low-entropy ids (a session id is a
        date and six hex digits), so stored as it came it could be tested against guesses; keyed with this it cannot, by anyone
        who reads the ledger or the cursors but not this table."""
        conn.execute("INSERT INTO control_plane.companion_usage_salt (salt) VALUES (%s) ON CONFLICT DO NOTHING", (secrets.token_bytes(32),))
        row = conn.execute("SELECT salt FROM control_plane.companion_usage_salt WHERE only_row").fetchone()
        conn.commit()
        return bytes(row["salt"])

    @staticmethod
    def series_key(salt: bytes, host_hash: str) -> str:
        return hmac.new(salt, host_hash.encode(), hashlib.sha256).hexdigest()[:32]

    def _record_profile(
        self, conn: Any, profile: str, trip_id: str | None, rows: list[SeriesUsage], salt: bytes, summary: dict[str, Any],
    ) -> None:
        """One profile's series, in one transaction: each row and its cursor commit together or not at all."""
        summary["series"] += len(rows)
        # Counted locally and added only once the profile's transaction has committed: a rolled-back row is not a written one.
        local = {"written": 0, "calls": 0, "unchanged": 0, "stale": 0, "unattributed": 0, "rejected": 0, "costed": 0}
        with conn.transaction():
            for item in rows:
                key = self.series_key(salt, item.series)
                cursor = conn.execute(
                    "SELECT api_calls, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, "
                    "estimated_cost_micros, actual_cost_micros "
                    "FROM control_plane.companion_usage_cursors WHERE series_key = %s FOR UPDATE", (key,),
                ).fetchone()
                before = (0, 0, 0, 0, 0) if cursor is None else (
                    cursor["api_calls"], cursor["input_tokens"], cursor["output_tokens"],
                    cursor["cache_read_tokens"], cursor["cache_write_tokens"])
                now = (item.calls, item.input_tokens, item.output_tokens, item.cache_read_tokens, item.cache_write_tokens)
                # A cost that went DOWN is a bad read too, but it costs only the cost: the calls and tokens of the row are still true,
                # and a series whose cost Hermes reset must not stop being counted. Its cursor keeps the higher figure (`_set_cursor`).
                d_act = self._cost_difference(item.actual_cost_micros, cursor, "actual_cost_micros")
                d_est = self._cost_difference(item.estimated_cost_micros, cursor, "estimated_cost_micros")
                if any(n < b for n, b in zip(now, before)):
                    # A cumulative counter only goes up. A lower figure is a BAD READ (a copy read while a writer held pages
                    # the copy lacked, a restored backup), not a new series: nothing is written and the cursor stays where it is, so
                    # the next true reading is counted from the highest figure seen and nothing is counted twice.
                    local["stale"] += 1
                    continue
                d_calls, d_in, d_out, d_cr, d_cw = (n - b for n, b in zip(now, before))
                if not (d_calls or d_in or d_out or d_cr or d_cw):
                    # Cost moving alone is not a stretch: it is booked with the next row that has calls (a row for it would need a key of
                    # its own, and the cursor stays so nothing is lost). Only a series that has no cost baseline yet is given one.
                    if cursor is not None and self._lacks_baseline(cursor, item):
                        self._fill_baseline(conn, key, item)
                    local["unchanged"] += 1
                    continue
                if d_calls > MAX_CALLS_PER_ROW:
                    # Not a count of calls: said every sweep (the cursor does not move) and written never.
                    local["rejected"] += 1
                    continue
                now_ts = int(self._now().timestamp())
                occurred = datetime.fromtimestamp(min(item.last_seen, now_ts), tz=timezone.utc)
                calls = max(1, d_calls)
                cost, cost_source = self._booked_cost(d_act, d_est)
                if cost is None and self._deferred(item, cursor):
                    # The series has a cost cursor and this reading did not move it (no cost word, or one below it): the next reading
                    # books everything since the cursor, these calls included. The row must not ALSO be priced from the table.
                    cost_source = "deferred"
                written = conn.execute(
                    "INSERT INTO control_plane.model_usage_events "
                    "(id, occurred_at, trip_id, user_id, service, provider, model, input_tokens, output_tokens, cached_tokens, "
                    " total_tokens, latency_ms, outcome, used_fallback, source_key, calls, reported_cost_usd, cost_source) "
                    "VALUES (%s, %s, %s, NULL, %s, %s, %s, %s, %s, %s, NULL, NULL, 'ok', false, %s, %s, %s, %s) "
                    "ON CONFLICT (source_key) DO NOTHING",
                    (new_event_id(), occurred, trip_id, SERVICE,
                     item.provider if item.provider and _PROVIDER.fullmatch(item.provider) else None,
                     item.model if item.model and _MODEL.fullmatch(item.model) else None,
                     # The ledger's convention (the claude adapter's): input includes the cached prompt. Hermes reports the
                     # cache buckets separately, so they are added back; `cached_tokens` keeps the read share.
                     d_in + d_cr + d_cw, d_out, d_cr, f"cmp:{key}:{item.calls}", calls, cost, cost_source),
                ).rowcount
                self._set_cursor(conn, key, item, cursor is not None, cursor)
                if written:
                    local["written"] += 1
                    local["calls"] += calls
                    if cost is not None:
                        local["costed"] += 1
                    if trip_id is None:
                        local["unattributed"] += 1
        for name, value in local.items():
            summary[name] += value

    # -- the cost cursors (slice S2c) ------------------------------------------

    @staticmethod
    def _lacks_baseline(cursor: dict[str, Any], item: SeriesUsage) -> bool:
        """This reading has a cost figure the cursor has no baseline for."""
        return ((item.estimated_cost_micros is not None and cursor["estimated_cost_micros"] is None)
                or (item.actual_cost_micros is not None and cursor["actual_cost_micros"] is None))

    @staticmethod
    def _fill_baseline(conn: Any, key: str, item: SeriesUsage) -> None:
        """Gives a cost cursor that has no baseline its first reading and touches nothing else: a figure whose cursor is already set
        stays where it is, so a cost that moved without a call moving is still booked with the next row, not lost here."""
        conn.execute(
            "UPDATE control_plane.companion_usage_cursors SET estimated_cost_micros = coalesce(estimated_cost_micros, %s), "
            "actual_cost_micros = coalesce(actual_cost_micros, %s), updated_at = now() WHERE series_key = %s",
            (item.estimated_cost_micros, item.actual_cost_micros, key))

    @staticmethod
    def _cost_difference(reading: int | None, cursor: dict[str, Any] | None, column: str) -> int | None:
        """The cost since the cursor in millionths of a dollar, or None when there is none to book.

        No reading is no difference (a series whose status flips to a subscription's is not a bad read).
        A series new to the cursor table starts from 0, as its counters do. A series whose cursor predates the cost columns has no
        baseline: this reading is it, and nothing is booked, because its earlier rows carry no cost and the whole history on one row
        would put it on the wrong day. A reading below the cursor is a bad read: nothing is booked for it."""
        if reading is None:
            return None
        if cursor is None:
            return reading
        before = cursor[column]
        if before is None or reading < before:
            return None
        return reading - before

    @staticmethod
    def _deferred(item: SeriesUsage, cursor: dict[str, Any] | None) -> bool:
        """True when a later reading will book these calls' cost again: some cost cursor is set and this reading is absent or below it."""
        if cursor is None:
            return False
        for reading, column in ((item.actual_cost_micros, "actual_cost_micros"), (item.estimated_cost_micros, "estimated_cost_micros")):
            before = cursor[column]
            if before is not None and (reading is None or reading < before):
                return True
        return False

    @staticmethod
    def _booked_cost(d_actual: int | None, d_estimated: int | None) -> tuple[Decimal | None, str | None]:
        """What the row says its calls cost: what a provider billed when that moved, else Hermes's own estimate, else nothing. The two
        are separate cumulative figures with separate cursors, so a series that changed status between sweeps is never read as a
        jump in one of them. Whole millionths, exactly: no float is ever a dollar figure here."""
        for delta, source in ((d_actual, "reported"), (d_estimated, "estimated")):
            if delta is not None and delta > 0:
                return Decimal(delta) / Decimal(1_000_000), source
        return None, None

    @staticmethod
    def _set_cursor(conn: Any, key: str, item: SeriesUsage, exists: bool, before: dict[str, Any] | None = None) -> None:
        values = (item.calls, item.input_tokens, item.output_tokens, item.cache_read_tokens, item.cache_write_tokens)
        # A cost that was not read this time keeps the figure the cursor had: it is the last true reading, and a later one is
        # counted from it.
        def kept(reading: int | None, column: str) -> int | None:
            last = (before or {}).get(column)
            return last if reading is None else reading if last is None else max(reading, last)
        est, act = kept(item.estimated_cost_micros, "estimated_cost_micros"), kept(item.actual_cost_micros, "actual_cost_micros")
        if exists:
            conn.execute(
                "UPDATE control_plane.companion_usage_cursors SET api_calls = %s, input_tokens = %s, output_tokens = %s, "
                "cache_read_tokens = %s, cache_write_tokens = %s, estimated_cost_micros = %s, actual_cost_micros = %s, "
                "updated_at = now() WHERE series_key = %s",
                (*values, est, act, key))
        else:
            conn.execute(
                "INSERT INTO control_plane.companion_usage_cursors "
                "(series_key, api_calls, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, "
                " estimated_cost_micros, actual_cost_micros) VALUES (%s, %s, %s, %s, %s, %s, %s, %s)",
                (key, *values, est, act))
