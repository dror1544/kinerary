"""The sweep that turns an owner's accepted deletion request into a run of the host's teardown
(docs/specs/sprint-10/x-trip-delete.md, "How it runs"; slice S2, the close phase).

`control_plane.trip_deletion_requests` is the queue. On an idle poll the worker claims ONE request, commits the claim
(state `closing`, a lease under an owner name used for this run only), and sends exactly three strings to the forced
command (scripts/trip-teardown-host.py): the request id, the trip id and the phase. Everything else the host decides
from the database, on its own connection, so this module holds no lock and no open transaction while the command runs.
A side thread renews the lease: the host asks before every step whether the lease is still live and still this run's,
and an interviewer wait can last an hour.

WHAT THE RECORD IS FOR. Every run's steps are APPENDED to the request's `steps`, whoever holds the row by then. That
list is the only memory the next run has of what left no trace of its own (above all: that the group notice went out).

WHAT ENDS IT. Success: `closed`, with `closed_at` and `purge_after` seven days later. Anything else is tried again with
a growing wait, at most MAX_ATTEMPTS runs, then `close_failed` with one notice to the operator and one to the owner, on
Telegram only, and never to a chat the owner unlinked or replaced. An answer no later run can change (PERMANENT_CODES)
ends it at once.

ONLY THE HOST'S OWN WORDS ARE KEPT. A code is stored and shown when it is one the forced command can send (HOST_CODES,
held to the host's source by a test); anything else becomes `unrecognised`.

NEVER WHILE A BUILD MAY RUN. The deletion mark stops new builds (the worker's claim, the API's plan and approval
paths). A job cancelled or failed while a worker was running it can leave that worker deploying, with no heartbeat any
more; so a recently beaten one counts as running, as does a rollout in progress. A request held back this way waits
without using an attempt.

NOT CONFIGURED IS OFF, AND SAYS SO. TRIP_TEARDOWN_SSH_HOST, _USER, _KEY and _KNOWN_HOSTS have no default: with none
set the sweep claims nothing and the worker says so at start; with some set the worker refuses to start. The known_hosts
pin is required, because this channel removes trips. For the same reason its ssh reads no configuration and no global
known_hosts of the machine it runs on, gives a dead link up within minutes, and refuses a key that group or others can
open.

Keep memories ('archive', 'restore') is not this slice: such a request is never claimed.
"""
from __future__ import annotations

import builtins
import json
import logging
import os
import re
import secrets
import stat
import subprocess
import threading
import time
from dataclasses import dataclass, field
from typing import Any, Callable, Mapping

import psycopg
from psycopg.rows import dict_row

from .companion_profile import forced_command_argv
from .provisioner import ProvisionerWorker

logger = logging.getLogger("control_plane_worker")

PHASE = "close"
#: The choices whose close this slice runs. Keep memories takes a snapshot first (S4): a close with none would remove
#: what the archive was to keep.
CHOICES = ("remove_all", "delete_draft")
#: The forced command's step names and result words, so only its own vocabulary is ever stored. A test holds them to
#: scripts/trip_teardown.py.
STEP_NAMES = ("backup", "pin", "allowlist", "gateway", "bridge", "bridge route", "infra", "group notice", "database",
              "telegram links", "documents", "deploy dir", "profile", "confirm down")
RESULTS = ("done", "nothing to do", "failed")

#: A fixed product rule (owner, 2026-12-25), not a setting.
GRACE_DAYS = 7
MAX_ATTEMPTS = 8
BACKOFF_BASE_MINUTES = 5
BACKOFF_CAP_MINUTES = 60
#: Short, because a dead worker's run is picked up when it expires; renewed far more often than it lasts.
LEASE_SECONDS = 300
HEARTBEAT_SECONDS = 30
#: Longer than the host can take: up to an hour waiting for the interviewer, then the steps.
COMMAND_TIMEOUT_SECONDS = 3 * 3600
#: How long after its last heartbeat a cancelled or failed provision job is still taken to be building. Four job
#: leases: the heartbeat stops the moment the job leaves `leased`, and the deploy carries on for as long as it takes.
CANCELLED_BUILD_WINDOW_SECONDS = 4 * ProvisionerWorker.LEASE_SECONDS
#: scripts/trip-rollout.py's STALE_RUNNING_SECONDS: past it a `running` rollout is one that died. A test holds them equal.
ROLLOUT_STALE_SECONDS = 4 * 3600
#: Reasons no later run can change: what they are about is fixed in the request, its owner or the trip's own name. A
#: database, a host's settings or a version that can be put right later is not one of them.
PERMANENT_CODES = frozenset({"slug_taken", "profile_protected", "trip_not_marked", "not_owner", "not_confirmed",
                             "trip_mismatch", "unsafe_profile", "unsafe_slug", "unsafe_trip_id"})

#: Every code the forced command and the teardown it runs can send. A test reads both sources and holds this to them.
HOST_CODES = frozenset({
    # the forced command: the request, this host, and the request's row
    "bad_invocation", "bad_request", "env_unset", "env_malformed", "module_unavailable", "dependency_missing",
    "phase_unknown", "phase_not_implemented", "request_not_found", "trip_mismatch", "choice_mismatch", "state_mismatch",
    "not_claimed", "lease_expired", "not_confirmed", "not_owner", "trip_not_marked", "build_active", "rollout_active",
    # the teardown: what it refuses
    "already_running", "lock_unavailable", "no_such_trip", "state_refused", "bad_target", "unsafe_slug",
    "unsafe_profile", "unsafe_trip_id", "profile_protected", "profile_shared", "slug_taken", "topology_missing",
    "topology_mismatch", "topology_not_this_trip", "vmid_mismatch", "npm_foreign_host", "provisioner_unconfigured",
    "container_host_unconfigured", "deploy_root_unrecognised", "document_store_overlap", "document_store_symlink",
    "keep_container_not_applicable", "keep_needs_container", "kept_dir_exists",
    # the teardown: how a step fails, and why a group got no line
    "request_not_valid", "lease_lost", "pin_failed", "interviewer_restart_failed", "gateway_still_loaded",
    "gateway_still_running", "supervisor_still_running", "profile_came_back", "bridge_still_up", "route_not_removed",
    "infra_not_gone", "container_not_removed", "documents_not_removed", "no_sender", "send_failed", "no_token_file",
    "token_unreadable", "token_malformed", "api_root_refused", "host_probe_failed", "exception",
})
#: `exception:<Class>`, for one the teardown did not expect: the class's name, only when it is one of these (Python's own,
#: the ones this repository defines, and the libraries' the teardown calls).
_EXCEPTION_NAMES = frozenset(
    name for name, value in vars(builtins).items() if isinstance(value, type) and issubclass(value, BaseException)
) | frozenset({
    "BindingRefused", "BridgeProbeError", "ClientConfigError", "CompanionRelayUnenrolled", "GatewayHostError", "LeaseLost",
    "ModelReadRefused", "ProbeFailed", "ProvisioningError", "Refusal", "Refused", "ReleaseNotVerified", "ReleaseSourceError",
    "RouteHostError", "SenderUnavailable", "TeardownUnreachable", "TripContainerError", "TripContainerRefused",
    "TripContainerUnreachable", "TripImageMissing", "TripRetired", "TripStoreError", "UnsafeCleanupError",
    "VerificationFailed", "_LockBusy", "_LockLost",
    "BadStatusLine", "CalledProcessError", "HTTPError", "IncompleteRead", "InvalidURL", "JSONDecodeError",
    "ParserError", "ReadError", "RemoteDisconnected", "SSLCertVerificationError", "SSLError", "ScannerError",
    "SubprocessError", "TarError", "TimeoutExpired", "URLError", "YAMLError", "gaierror",
})
#: What any other word is stored and shown as.
UNRECOGNISED = "unrecognised"

SETTINGS = ("TRIP_TEARDOWN_SSH_HOST", "TRIP_TEARDOWN_SSH_USER", "TRIP_TEARDOWN_SSH_KEY", "TRIP_TEARDOWN_SSH_KNOWN_HOSTS")

_COUNT_KEY = re.compile(r"[a-z][a-z0-9_]{0,39}")
_AT = re.compile(r"\d{4}-\d{2}-\d{2}T[0-9:.+Z-]{5,32}")

Transport = Callable[[bytes], "tuple[int, bytes]"]


class TeardownUnreachable(RuntimeError):
    """The request could not be put to the host, or no answer came back. Says nothing about the trip."""


# ── the channel ───────────────────────────────────────────────────────────────

def ssh_teardown_transport(host: str, user: str, key_path: str, known_hosts: str) -> Transport:
    """One JSON object on stdin to the forced command; (exit status, stdout) back. stderr is not read: the host's log
    lines are for the host's log.

    The argv is the one every forced-command request uses, made stricter for this channel alone, because it removes trips:
    no ssh_config (`-F none`), no global known_hosts beside the pin, and keepalives, so a link that died is given up in
    about three minutes rather than at COMMAND_TIMEOUT_SECONDS. A command that is only slow is not affected: the server
    answers keepalives whatever it is running."""
    shared = forced_command_argv(host, user, key_path, 22, known_hosts)
    argv = [shared[0], "-F", "none", *shared[1:-1], "-o", "GlobalKnownHostsFile=/dev/null",
            "-o", "ServerAliveInterval=30", "-o", "ServerAliveCountMax=6", shared[-1]]

    def send(payload: bytes) -> "tuple[int, bytes]":
        try:
            result = subprocess.run(argv, input=payload, capture_output=True, timeout=COMMAND_TIMEOUT_SECONDS)
        except subprocess.TimeoutExpired:
            raise TeardownUnreachable("timeout") from None
        except OSError as exc:
            raise TeardownUnreachable(f"ssh could not start ({type(exc).__name__})") from None
        return result.returncode, result.stdout

    return send


def transport_from_settings(settings: Mapping[str, str]) -> "Transport | None":
    """None when not one of SETTINGS is set. Raises ValueError, naming variables and never a value, when only some are,
    when the host or the user begins with `-`, when the key or the pin is not a file, or when group or others can open
    the key."""
    values = {name: (settings.get(name) or "").strip() for name in SETTINGS}
    if not any(values.values()):
        return None
    missing = [name for name, value in values.items() if not value]
    if missing:
        raise ValueError("TRIP_TEARDOWN_SSH_* is set but incomplete; it needs " + ", ".join(missing))
    for name in ("TRIP_TEARDOWN_SSH_HOST", "TRIP_TEARDOWN_SSH_USER"):
        if values[name].startswith("-"):
            raise ValueError(f"{name} begins with '-', which ssh would read as an option")
    for name in ("TRIP_TEARDOWN_SSH_KEY", "TRIP_TEARDOWN_SSH_KNOWN_HOSTS"):
        values[name] = os.path.expanduser(values[name])
        if not os.path.isfile(values[name]):
            raise ValueError(f"{name} does not name a file this worker can see")
    if stat.S_IMODE(os.stat(values["TRIP_TEARDOWN_SSH_KEY"]).st_mode) & 0o077:
        raise ValueError("TRIP_TEARDOWN_SSH_KEY names a file that group or others can open; "
                         "make it readable by the worker's own user only (mode 0600)")
    return ssh_teardown_transport(*(values[name] for name in SETTINGS))


# ── the answer ────────────────────────────────────────────────────────────────

@dataclass(frozen=True)
class Answer:
    #: 'closed' | 'failed' (a step, or before any) | 'refused' (nothing changed) | 'unreachable'
    outcome: str
    steps: list = field(default_factory=list)
    failed_step: "str | None" = None
    code: "str | None" = None
    #: No later run can do better.
    permanent: bool = False


UNREACHABLE = Answer("unreachable", code="no_answer")


def known_code(value: str) -> bool:
    """Whether the forced command can send this word as a code."""
    kind, colon, name = value.partition(":")
    return name in _EXCEPTION_NAMES if colon and kind == "exception" else value in HOST_CODES


def _code(value: Any) -> "str | None":
    """None when no code was sent; the word itself when it is one the host can send; else UNRECOGNISED."""
    if not isinstance(value, str) or not value:
        return None
    return value if known_code(value) else UNRECOGNISED


def _stored_step(entry: Any) -> "dict | None":
    """The part of one step entry that may be stored: its name and result (required, from the fixed words), integer
    counts, the time and a code. Anything else is dropped: `steps` outlives the trip and holds no name."""
    if not isinstance(entry, dict) or entry.get("name") not in STEP_NAMES or entry.get("result") not in RESULTS:
        return None
    counts = entry.get("counts") if isinstance(entry.get("counts"), dict) else {}
    out: dict = {"name": entry["name"], "result": entry["result"],
                 "counts": {k: v for k, v in counts.items() if _COUNT_KEY.fullmatch(str(k)) and type(v) is int}}
    if isinstance(entry.get("at"), str) and _AT.fullmatch(entry["at"]):
        out["at"] = entry["at"]
    code = _code(entry.get("code"))
    if code:
        out["code"] = code
    return out


def parse_answer(status: int, stdout: bytes, request_id: str) -> Answer:
    """The last non-empty stdout line, as one of the forced command's three answers. `closed` needs all of it: exit 0,
    ok, this request and phase, a failed_step that is null, and every step of the close, each once, in the host's order,
    none failed."""
    lines = [line for line in (stdout or b"").decode("utf-8", "replace").splitlines() if line.strip()]
    try:
        body = json.loads(lines[-1]) if lines else None
    except ValueError:
        body = None
    if not isinstance(body, dict) or not isinstance(body.get("ok"), bool):
        return UNREACHABLE

    if status == 2 and body.get("error") == "refused":
        reason = _code(body.get("reason"))
        return Answer("refused", code=reason, permanent=reason in PERMANENT_CODES) if reason else UNREACHABLE
    if status == 1 and body.get("error") == "failed":
        return Answer("failed", code=_code(body.get("code")) or "failed")

    raw = body.get("steps")
    if body.get("request_id") != request_id or body.get("phase") != PHASE or not isinstance(raw, list) or not raw:
        return UNREACHABLE
    steps = [stored for stored in map(_stored_step, raw) if stored]
    failed = [s for s in steps if s["result"] == "failed"]
    if (status == 0 and body["ok"] and "failed_step" in body and body["failed_step"] is None and not failed
            and len(raw) == len(STEP_NAMES) and tuple(s["name"] for s in steps) == STEP_NAMES):
        return Answer("closed", steps=steps)
    failed_step = body.get("failed_step") if body.get("failed_step") in STEP_NAMES else None
    codes = [s.get("code") or "failed" for s in failed]
    named = next((s.get("code") for s in failed if s["name"] == failed_step and s.get("code")), None)
    return Answer("failed", steps=steps, failed_step=failed_step, code=named or (codes[0] if codes else "unreadable_answer"),
                  permanent=bool(codes) and all(code in PERMANENT_CODES for code in codes))


def backoff_minutes(attempts: int) -> int:
    """5, 10, 20, 40, then an hour."""
    return min(BACKOFF_CAP_MINUTES, BACKOFF_BASE_MINUTES * 2 ** min(max(0, attempts - 1), 10))


# ── the queue ─────────────────────────────────────────────────────────────────

#: The owner's private chat for the give-up notice: the Telegram account they signed up with, else the one they ran this
#: trip's interview in, newest first. A chat they took off is skipped. A live organizer link of this trip's own keeps a
#: chat. Without one, it is skipped when the last of this trip's links ended because the owner unlinked or replaced it
#: (as boundTelegramAccounts, control-plane/api/src/organizer-trips.ts, reads a trip); and when none of the links that
#: cover this trip (its own, the account-wide ones, any ended by a replacement) is live and the last one ended that way.
#: A link that ended with a membership, as the close's own link revoke does, is not one the owner took off.
_OWNER_CHAT_SQL = """
    SELECT c.chat
      FROM (SELECT ui.provider_subject_id AS chat, 0 AS source, NULL::timestamptz AS seen
              FROM control_plane.user_identities ui
             WHERE ui.user_id = %(user)s AND ui.provider = 'telegram'
            UNION ALL
            SELECT s.telegram_chat_id, 1, s.updated_at FROM control_plane.intake_sessions s
             WHERE s.trip_id = %(trip)s AND s.user_id = %(user)s) c
           CROSS JOIN LATERAL (
             SELECT bool_or(l.revoked_at IS NULL) FILTER (WHERE l.trip_id = %(trip)s) AS live_here,
                    (array_agg(l.revoked_reason ORDER BY l.revoked_at DESC)
                       FILTER (WHERE l.trip_id = %(trip)s AND l.revoked_at IS NOT NULL))[1] AS ended_here,
                    bool_or(l.revoked_at IS NULL) AS live,
                    (array_agg(l.revoked_reason ORDER BY l.revoked_at DESC) FILTER (WHERE l.revoked_at IS NOT NULL))[1] AS ended
               FROM control_plane.telegram_organizer_trip_links l
              WHERE l.user_id = %(user)s
                AND l.telegram_subject_digest = 'sha256:' || encode(sha256(convert_to(c.chat, 'UTF8')), 'hex')
                AND (l.trip_id = %(trip)s OR l.binding_scope = 'account' OR l.revoked_reason = 'main_telegram_replaced')) k
     WHERE c.chat ~ '^[0-9]{1,20}$'
       AND (k.live_here IS TRUE
            OR (COALESCE(k.ended_here, '') NOT IN ('owner_unlinked', 'main_telegram_replaced')
                AND (k.live IS TRUE OR COALESCE(k.ended, '') NOT IN ('owner_unlinked', 'main_telegram_replaced'))))
     ORDER BY c.source, c.seen DESC NULLS LAST
     LIMIT 1"""

#: A build that may still be running for this request's trip. Shared by the claim and by the line that says why a
#: request is waiting, so the two cannot disagree.
_BUILDING_SQL = """(
    EXISTS (SELECT 1 FROM control_plane.jobs j
             WHERE j.trip_id = q.trip_id AND j.job_type = 'provision'
               AND (j.state NOT IN ('succeeded', 'failed', 'cancelled')
                    OR (j.state IN ('failed', 'cancelled')
                        AND j.last_heartbeat_at > now() - make_interval(secs => %(build_window)s))))
    OR EXISTS (SELECT 1 FROM control_plane.trip_rollouts r
                WHERE r.trip_id = q.trip_id AND r.result = 'running'
                  AND r.started_at > now() - make_interval(secs => %(rollout_stale)s)))"""

#: Waiting, due and nobody's: `requested`, or `closing` with no lease (a retry) or an expired one (a dead run).
_WAITING_SQL = """q.choice = ANY(%(choices)s) AND q.state IN ('requested', 'closing')
      AND (q.lease_owner IS NULL OR q.lease_expires_at <= now())
      AND (q.next_attempt_at IS NULL OR q.next_attempt_at <= now())"""


class _Lease:
    """Renews one claim on a connection of its own while the command runs, by the database's clock. It stops when the
    row is no longer this run's (put on hold, or claimed by another run after this one's lease ran out); the host then
    stops before its next step."""

    def __init__(self, db_url: str, request_id: str, owner: str, lease_seconds: float, heartbeat_seconds: float) -> None:
        self._db_url, self._request_id, self._owner = db_url, request_id, owner
        self._lease_seconds, self._heartbeat_seconds = lease_seconds, heartbeat_seconds
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._run, name=f"trip-delete-lease-{request_id}", daemon=True)

    def __enter__(self) -> "_Lease":
        self._thread.start()
        return self

    def __exit__(self, *_exc: object) -> None:
        self._stop.set()
        self._thread.join(timeout=30)

    def _run(self) -> None:
        while not self._stop.wait(self._heartbeat_seconds):
            try:
                with psycopg.connect(self._db_url, autocommit=True, connect_timeout=10) as conn:
                    renewed = conn.execute(
                        "UPDATE control_plane.trip_deletion_requests "
                        "SET lease_expires_at = now() + make_interval(secs => %s::float8), updated_at = now() "
                        "WHERE id = %s AND lease_owner = %s AND state = 'closing'",
                        (self._lease_seconds, self._request_id, self._owner)).rowcount
                if not renewed:
                    logger.warning(f"trip_delete.lease_not_held request={self._request_id}")
                    return
            except Exception as exc:  # noqa: BLE001 — a database hiccup: the next beat tries again, and a lost lease stops the host
                logger.warning(f"trip_delete.lease_renewal_failed request={self._request_id} error={type(exc).__name__}")


class TripDeleteSweep:
    """One per worker process. `maybe_run` is what the poll loop calls on an idle poll; it runs at most one request."""

    def __init__(
        self,
        db_url: str,
        transport: "Transport | None",
        *,
        operator_chat_id: "str | None" = None,
        lease_seconds: float = LEASE_SECONDS,
        heartbeat_seconds: float = HEARTBEAT_SECONDS,
        max_attempts: int = MAX_ATTEMPTS,
    ) -> None:
        self._db_url, self._transport = db_url, transport
        self._operator_chat_id = (operator_chat_id or "").strip() or None
        self._lease_seconds, self._heartbeat_seconds = lease_seconds, heartbeat_seconds
        self._max_attempts = max_attempts
        self._said_waiting: set[str] = set()
        self.enabled = transport is not None

    def describe(self) -> str:
        if not self.enabled:
            return ("trip deletion: OFF — none of TRIP_TEARDOWN_SSH_HOST, _USER, _KEY and _KNOWN_HOSTS is set; "
                    "a removal request stays waiting")
        return ("trip deletion: ON — an owner's removal request is run over the teardown forced command"
                + ("" if self._operator_chat_id else " (no CONTROL_PLANE_OPERATOR_CHAT_ID: a failure reaches only this log)"))

    def maybe_run(self, should_stop: Callable[[], bool] = lambda: False) -> "dict | None":
        if not self.enabled or should_stop():
            return None
        owner = f"tripdel_{secrets.token_hex(8)}"
        claimed = self._claim(owner)
        if claimed is None:
            return None
        request_id = claimed["id"]
        if claimed["attempts"] > self._max_attempts:
            # Every earlier run was claimed and none recorded an end: do not start another.
            return self._record(claimed, owner, Answer("unreachable", code="attempts_exhausted", permanent=True))
        payload = json.dumps({"request_id": request_id, "trip_id": claimed["trip_id"], "phase": PHASE},
                             separators=(",", ":")).encode("utf-8")
        logger.info(f"trip_delete.run_started request={request_id} trip={claimed['trip_id']} attempt={claimed['attempts']}")
        try:
            with _Lease(self._db_url, request_id, owner, self._lease_seconds, self._heartbeat_seconds):
                status, stdout = self._transport(payload)
            answer = parse_answer(status, stdout, request_id)
        except TeardownUnreachable as exc:
            logger.warning(f"trip_delete.host_unreachable request={request_id} reason={exc}")
            answer = UNREACHABLE
        return self._record(claimed, owner, answer)

    # ── claim ─────────────────────────────────────────────────────────────────

    def _params(self) -> dict:
        return {"choices": list(CHOICES), "build_window": CANCELLED_BUILD_WINDOW_SECONDS, "rollout_stale": ROLLOUT_STALE_SECONDS}

    def _claim(self, owner: str) -> "dict | None":
        """One request, in a transaction of its own that is committed before anything is sent: the host reads the row on
        another connection and must find it `closing` under a live lease."""
        with psycopg.connect(self._db_url, row_factory=dict_row, connect_timeout=10) as conn:
            found = conn.execute(
                f"""SELECT q.id FROM control_plane.trip_deletion_requests q
                     WHERE {_WAITING_SQL} AND NOT {_BUILDING_SQL}
                     ORDER BY q.next_attempt_at NULLS FIRST, q.requested_at
                     LIMIT 1
                     FOR UPDATE OF q SKIP LOCKED""", self._params()).fetchone()
            if found is None:
                self._say_waiting(conn)
                return None
            return conn.execute(
                """UPDATE control_plane.trip_deletion_requests
                      SET state = 'closing', lease_owner = %s, lease_expires_at = now() + make_interval(secs => %s::float8),
                          attempts = attempts + 1, next_attempt_at = NULL, updated_at = now()
                    WHERE id = %s
                RETURNING id, trip_id, choice, requested_by, attempts""",
                (owner, self._lease_seconds, found["id"])).fetchone()

    def _say_waiting(self, conn: psycopg.Connection) -> None:
        rows = conn.execute(f"SELECT q.id FROM control_plane.trip_deletion_requests q WHERE {_WAITING_SQL} AND {_BUILDING_SQL}",
                            self._params()).fetchall()
        held = {row["id"] for row in rows}
        for request_id in sorted(held - self._said_waiting):
            logger.info(f"trip_delete.waiting_for_build request={request_id} effect=not started while a build or a rollout may run")
        self._said_waiting = held

    # ── record ────────────────────────────────────────────────────────────────

    def _record(self, claimed: dict, owner: str, answer: Answer) -> dict:
        """Tried more than once: a run's steps exist only here, and losing them sends the group notice again."""
        for delay in (1, 5, None):
            try:
                return self._record_once(claimed, owner, answer)
            except psycopg.OperationalError as exc:
                if delay is None:
                    raise
                logger.warning(f"trip_delete.record_retried request={claimed['id']} error={type(exc).__name__}")
                time.sleep(delay)
        raise AssertionError("unreachable")

    def _record_once(self, claimed: dict, owner: str, answer: Answer) -> dict:
        request_id, attempts = claimed["id"], claimed["attempts"]
        result = {"request_id": request_id, "code": answer.code}
        with psycopg.connect(self._db_url, row_factory=dict_row, connect_timeout=10) as conn:
            if answer.steps:
                # Whoever holds the row by now: these steps ran, and the next run has to know.
                conn.execute("UPDATE control_plane.trip_deletion_requests SET steps = steps || %s::jsonb, updated_at = now() "
                             "WHERE id = %s", (json.dumps(answer.steps), request_id))
            row = conn.execute("SELECT state, lease_owner FROM control_plane.trip_deletion_requests WHERE id = %s FOR UPDATE",
                               (request_id,)).fetchone()
            if not row or row["state"] != "closing" or row["lease_owner"] != owner:
                logger.warning(f"trip_delete.superseded request={request_id} outcome={answer.outcome} "
                               "effect=steps recorded, the state is left to whoever holds it now")
                return {**result, "outcome": "superseded"}

            if answer.outcome == "closed":
                conn.execute(
                    """UPDATE control_plane.trip_deletion_requests
                          SET state = 'closed', closed_at = now(), purge_after = now() + make_interval(days => %s),
                              lease_owner = NULL, lease_expires_at = NULL, updated_at = now()
                        WHERE id = %s""", (GRACE_DAYS, request_id))
                conn.execute(
                    """INSERT INTO control_plane.audit_events (id, actor_ref, action, target_ref, correlation_id, evidence, occurred_at)
                       VALUES (%s, 'worker:trip-delete', 'trip.deletion_closed', %s, %s, %s::jsonb, now())""",
                    (f"audit_{secrets.token_hex(12)}", claimed["trip_id"], f"corr_{secrets.token_hex(8)}",
                     json.dumps({"request": request_id, "choice": claimed["choice"]})))
                logger.info(f"trip_delete.closed request={request_id} trip={claimed['trip_id']}")
                return {**result, "outcome": "closed"}

            give_up = answer.permanent or attempts >= self._max_attempts
            conn.execute(
                """UPDATE control_plane.trip_deletion_requests
                      SET state = %s, lease_owner = NULL, lease_expires_at = NULL,
                          next_attempt_at = CASE WHEN %s THEN NULL ELSE now() + make_interval(mins => %s) END, updated_at = now()
                    WHERE id = %s""",
                ("close_failed" if give_up else "closing", give_up, backoff_minutes(attempts), request_id))
            what = f"request={request_id} attempt={attempts} step={answer.failed_step or '-'} code={answer.code}"
            if not give_up:
                logger.warning(f"trip_delete.will_retry {what} in_minutes={backoff_minutes(attempts)}")
                return {**result, "outcome": "retry"}
            logger.error(f"trip_delete.gave_up {what} effect=state close_failed; the trip stays marked")
            self._tell(conn, claimed, answer)
            return {**result, "outcome": "gave_up"}

    def _tell(self, conn: psycopg.Connection, claimed: dict, answer: Answer) -> None:
        """One notice to the operator and one to the owner, queued in the transaction that gives up, so there is exactly
        one of each. Telegram only: a recipient that is not a numeric Telegram user id is not written. A `not_owner`
        answer says the requester does not own the trip, so nothing about it goes to them: the operator alone is told."""
        trip_id, request_id = claimed["trip_id"], claimed["id"]

        def queue(kind: str, recipient: str, payload: dict) -> None:
            conn.execute(
                """INSERT INTO control_plane.notification_outbox
                     (id, trip_id, kind, recipient, payload, signup_request_id, notification_type, adapter, state)
                   VALUES (%s, %s, %s, %s, %s::jsonb, NULL, %s, 'trip_delete', 'pending')""",
                (f"notif_{secrets.token_hex(16)}", trip_id, kind, recipient, json.dumps(payload), kind))

        if self._operator_chat_id:
            queue("operator_trip_deletion_failed", self._operator_chat_id,
                  {"trip_id": trip_id, "request_id": request_id,
                   **({"failed_step": answer.failed_step} if answer.failed_step else {}),
                   "safe_error_code": answer.code or "failed"})
        else:
            logger.error(f"trip_delete.operator_not_told request={request_id} reason=no CONTROL_PLANE_OPERATOR_CHAT_ID")

        if answer.code == "not_owner":
            logger.warning(f"trip_delete.owner_not_told request={request_id} "
                           "reason=the host says the requester does not own the trip")
            return

        whose = {"user": claimed["requested_by"], "trip": trip_id}
        owner = conn.execute(
            """SELECT t.title, t.destination_label,
                      (SELECT iv.language FROM control_plane.intake_versions iv
                        WHERE iv.trip_id = t.id ORDER BY iv.version DESC LIMIT 1) AS language
                 FROM control_plane.trips t WHERE t.id = %(trip)s""", whose).fetchone()
        found = owner and conn.execute(_OWNER_CHAT_SQL, whose).fetchone()
        chat = found and found["chat"]
        if not chat:
            logger.warning(f"trip_delete.owner_not_told request={request_id} "
                           "reason=no Telegram chat known for the owner that they have not unlinked or replaced")
            return
        payload = {"trip_title": owner["title"] or owner["destination_label"] or ""}
        if owner["language"]:
            payload["language"] = owner["language"]
        queue("trip_deletion_failed", chat, payload)
