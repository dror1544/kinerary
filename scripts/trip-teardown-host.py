#!/usr/bin/env python3
"""The forced command for a trip owner's deletion request: it runs the teardown (scripts/trip_teardown.py) for ONE request.

THIS IS A TRUST BOUNDARY, and a new one (docs/specs/sprint-10/x-trip-delete.md, "Security and boundary notes"). What it can
do (remove a container, delete a Hermes profile, rewrite the interviewer's config, retire a slug) is what an operator's
`teardown-trip.py --execute` does, so it is written on the assumption that nothing arriving from the other side is to be
believed beyond its shape. Like the other forced commands (trip-container-host.sh, companion-install-host.sh):

  - `$SSH_ORIGINAL_COMMAND` is never read. No argument is accepted.
  - The request is ONE JSON object on stdin, at most 4 KiB, with exactly the keys request_id, trip_id and phase, each a
    string of a fixed shape, and no key twice. Anything else is refused before anything is read from the database.
  - Every path, name and slug is derived HERE, on the host, from the trip's own row. The request names a request row and
    a trip id, nothing else.
  - THE DATABASE DECIDES, not the caller. Before ANY step the request row is read and every one of these must hold, or
    the answer is a refusal with a fixed reason code and nothing was touched (AC-21):
      * the request exists and names this trip;
      * the phase is implemented, and the request's choice and state are the ones that phase runs in;
      * the worker has claimed it and its lease is still live (judged by the database's clock, not this host's);
      * it records the owner's confirmation from a full session (password or Google), and the safe word when the trip was
        running now;
      * it was made by this trip's OWNER (an active owner membership with dashboard access);
      * the trip carries the deletion mark (so nothing starts building it), and no provision job is in any state but a
        finished one (succeeded, failed, cancelled): a state this command does not know counts as a build in flight;
      * no rollout of the trip is running (a `running` trip_rollouts row younger than the rollout's own limit): a later run
        finds it closed.
  - The request is asked about AGAIN before every step (still claimed by the same worker, lease live, in its state,
    confirmed, owner's, marked, no build, no rollout): a run that outlives its lease, or whose request was put on hold, stops with the
    code `request_not_valid` before the next step. One run per trip at a time on this host (a non-blocking file lock): a
    second is refused `already_running`. What a step is about to remove (the container, the deploy directory, the profile)
    is checked to be this trip's immediately before, not only at the start. The operator's `teardown-trip.py --execute` takes
    the same lock, so the two never run on one trip at once.
  - The worker APPENDS each run's steps to the request row's `steps` and never replaces them: a re-run reads them to know
    whether the group notice went out (`sent` or `already_sent`), whether the infrastructure is already down and whether an
    interviewer restart is still owed. A re-run whose slug another trip's row now holds refuses the steps that name it
    (`slug_taken`) and still runs the ones keyed by the trip's id.
  - Only this command lifts `REFUSED_STATES` (a trip past ready_private), and only for the trip of the request that passed
    the checks above. The two refusals that protect ANOTHER trip stay: a profile another trip's open chat binding names,
    and a protected profile (AC-22).
  - The deployment's own values (deploy root, Hermes home, compose project, Hermes container; for an LXC trip its Proxmox
    host and keys) come from the environment the wrapper sets, and there is NO default: a host that forgot one is refused.
    This repository names no host (hard rule 6).
  - The answer is ONE JSON object on stdout and nothing else: for each step its name, result ("done", "nothing to do" or
    "failed"), counts and time, plus a fixed code for a failure. Never a name, a chat id, a path or a secret. Exit 0: every
    step done or nothing to do. 1: a step failed (the later steps did not run; running it again carries on, because every
    step reads what is left first). 2: refused, nothing changed.

Only the phase "close" is implemented. "snapshot", "freeze", "purge" and "restore" are refused by name until their slices
(S3, S4, S7) exist; none of them is a stub that reports success.

Input:   {"request_id": "tdr_...", "trip_id": "trip_...", "phase": "close"}
Install: like the other forced commands: a user of its own, a sudoers line, and `restrict,command=` in that user's
         authorized_keys. Everything this command runs or reads as code is ROOT-OWNED and not writable by the user that
         calls it, because the command runs as root and loads it by path:
           scripts/trip-teardown-host.py, scripts/trip_teardown.py and scripts/protected-profiles.txt (side by side);
           scripts/trip_container_client.py (a vm-container trip's remove verb);
           provisioning/ and the worker package (control-plane/worker/control_plane_worker/), which an LXC trip's
           provisioner is imported from, with PyYAML in the interpreter that runs it.
         The wrapper (the deployment's) sets the variables in REQUIRED_ENV; for the group notice
         KINERARY_TELEGRAM_TOKEN_FILE (a root-readable file holding the bare bot token); optionally
         KINERARY_TEARDOWN_LOCK_DIR (a root-owned directory for the one-run-per-trip locks; default: under the deploy root).
"""
from __future__ import annotations

import contextlib
import importlib.util
import io
import json
import os
import re
import sys
from pathlib import Path

MAX_REQUEST = 4096
REQUEST_KEYS = ("request_id", "trip_id", "phase")
REQUEST_ID = re.compile(r"^tdr_[A-Za-z0-9]{8,64}$")
TRIP_ID = re.compile(r"^trip_[A-Za-z0-9]{8,64}$")

#: Every phase the spec names. Anything else is not a phase at all.
KNOWN_PHASES = ("snapshot", "close", "freeze", "purge", "restore")

#: What each IMPLEMENTED phase runs for: the request's choices and the one state it is in while the worker runs it.
#: One table, so the phase, the choice and the state are checked together and cannot drift apart.
#: "archive" is deliberately NOT a choice of "close" yet: Keep memories runs snapshot first (S4), and a close for it that
#: no snapshot preceded would remove what the archive was to keep.
PHASES = {
    "close": {"choices": ("remove_all", "delete_draft"), "states": ("closing",)},
}

#: The host's own settings. Read from the environment the wrapper sets (sudo's env_reset leaves a caller nothing to inject),
#: never defaulted: the module's own fallbacks are the home directory's, and they would report "nothing to do" on a built trip.
REQUIRED_ENV = {
    "KINERARY_DEPLOY_ROOT": re.compile(r"^/[A-Za-z0-9_./-]{1,200}$"),
    "KINERARY_HERMES_HOME": re.compile(r"^/[A-Za-z0-9_./-]{1,200}$"),
    "KINERARY_COMPOSE_PROJECT": re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$"),
    "KINERARY_HERMES_CONTAINER": re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$"),
}

FULL_SIGN_INS = ("password", "google")

#: A `running` rollout younger than this is one that may still be deploying the trip, and holds a close back. The figure is
#: scripts/trip-rollout.py's STALE_RUNNING_SECONDS and the worker's ROLLOUT_STALE_SECONDS; a test holds the three equal.
ROLLOUT_STALE_SECONDS = 4 * 3600


class Refusal(Exception):
    """The request, or this host, is outside the contract. Nothing was changed. `reason` is a fixed code."""

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


def answer(obj: dict) -> None:
    sys.stdout.write(json.dumps(obj, separators=(",", ":"), ensure_ascii=True) + "\n")
    sys.stdout.flush()


def refuse(reason: str) -> int:
    answer({"ok": False, "error": "refused", "reason": reason})
    return 2


def _teardown():
    """scripts/trip_teardown.py, loaded by path: it computes the deploy root and the Hermes home when it is imported, so
    this is called only AFTER the environment has been checked."""
    if "trip_teardown" not in sys.modules:
        spec = importlib.util.spec_from_file_location("trip_teardown", Path(__file__).with_name("trip_teardown.py"))
        module = importlib.util.module_from_spec(spec)
        sys.modules["trip_teardown"] = module
        spec.loader.exec_module(module)
    return sys.modules["trip_teardown"]


#: Optional settings that name a path. When one is set it is held to the same rule as the required ones: absolute, no `..`.
OPTIONAL_PATHS = ("KINERARY_TELEGRAM_TOKEN_FILE", "KINERARY_TEARDOWN_LOCK_DIR", "DOCUMENT_STORE_DIR", "KINERARY_NFS_ROOT",
                  "KINERARY_SHARED_BRIDGE_ROUTES_DIR")


def check_environment() -> None:
    for name, shape in REQUIRED_ENV.items():
        value = os.environ.get(name) or ""
        if not shape.fullmatch(value) or ".." in value.split("/"):
            raise Refusal("env_unset")
    for name in OPTIONAL_PATHS:
        value = os.environ.get(name) or ""
        if value and (not re.fullmatch(r"/[^\x00-\x1f\x7f]*", value) or ".." in value.split("/")):
            raise Refusal("env_malformed")


def read_request(stream) -> dict:
    """One JSON object, exactly the three keys, each a string of its fixed shape. Nothing of it is ever echoed back except
    the two ids (which have matched their pattern) and a phase name from KNOWN_PHASES."""
    raw = stream.read(MAX_REQUEST + 1)
    if len(raw) > MAX_REQUEST:
        raise Refusal("bad_request")

    def no_duplicates(pairs):
        keys = [k for k, _ in pairs]
        if len(set(keys)) != len(keys):
            raise ValueError("duplicate key")
        return dict(pairs)

    try:
        request = json.loads(raw.decode("utf-8"), object_pairs_hook=no_duplicates)
    except (ValueError, UnicodeDecodeError):
        raise Refusal("bad_request") from None
    if not isinstance(request, dict) or set(request) != set(REQUEST_KEYS):
        raise Refusal("bad_request")
    if not all(isinstance(request[k], str) for k in REQUEST_KEYS):
        raise Refusal("bad_request")
    if not REQUEST_ID.fullmatch(request["request_id"]) or not TRIP_ID.fullmatch(request["trip_id"]):
        raise Refusal("bad_request")
    return request


def fetch_request(td, request_id: str) -> dict | None:
    """The request row, and every fact the checks below need, in ONE read. The lease is judged by the database's clock.
    `request_id` has matched REQUEST_ID, so it cannot break out of the statement."""
    raw = td.psql(f"""SELECT row_to_json(r) FROM (
  SELECT q.id, q.trip_id, q.choice, q.state, q.sign_in_method, q.running_now, q.safe_word_confirmed,
         (q.confirmed_at IS NOT NULL) AS confirmed,
         (q.lease_owner IS NOT NULL) AS claimed, q.lease_owner, q.steps,
         extract(epoch FROM q.requested_at) AS requested_epoch,
         (q.lease_owner IS NOT NULL AND q.lease_expires_at > now()) AS lease_live,
         EXISTS (SELECT 1 FROM control_plane.trip_memberships m
                  WHERE m.trip_id = q.trip_id AND m.user_id = q.requested_by AND m.role = 'owner'
                    AND m.status = 'active' AND m.dashboard_access) AS by_owner,
         EXISTS (SELECT 1 FROM control_plane.trips t
                  WHERE t.id = q.trip_id AND t.deletion_requested_at IS NOT NULL) AS trip_marked,
         EXISTS (SELECT 1 FROM control_plane.jobs j
                  WHERE j.trip_id = q.trip_id AND j.job_type = 'provision'
                    AND j.state NOT IN ('succeeded', 'failed', 'cancelled')) AS build_active,
         EXISTS (SELECT 1 FROM control_plane.trip_rollouts o
                  WHERE o.trip_id = q.trip_id AND o.result = 'running'
                    AND o.started_at >= now() - make_interval(secs => {ROLLOUT_STALE_SECONDS})) AS rollout_active
    FROM control_plane.trip_deletion_requests q WHERE q.id = '{request_id}') r""")
    return json.loads(raw) if raw else None


def verify(row: dict | None, request: dict) -> str | None:
    """None when the row lets `request` run; otherwise the fixed reason it does not. In this order, and every test is on a
    value that must be exactly what is expected: a missing or odd value is a refusal (fail safe)."""
    if row is None:
        return "request_not_found"
    if row.get("id") != request["request_id"] or row.get("trip_id") != request["trip_id"]:
        return "trip_mismatch"
    phase = PHASES[request["phase"]]
    if row.get("choice") not in phase["choices"]:
        return "choice_mismatch"
    if row.get("state") not in phase["states"]:
        return "state_mismatch"
    if row.get("claimed") is not True:
        return "not_claimed"
    if row.get("lease_live") is not True:
        return "lease_expired"
    if row.get("sign_in_method") not in FULL_SIGN_INS or row.get("confirmed") is not True:
        return "not_confirmed"
    if row.get("running_now") is not False and row.get("safe_word_confirmed") is not True:
        return "not_confirmed"
    if row.get("by_owner") is not True:
        return "not_owner"
    if row.get("trip_marked") is not True:
        return "trip_not_marked"
    if row.get("build_active") is not False:
        return "build_active"
    if row.get("rollout_active") is not False:
        return "rollout_active"
    return None


def main(argv: list[str] | None = None, stdin=None) -> int:
    # $SSH_ORIGINAL_COMMAND is not read, here or anywhere below: what the caller typed is irrelevant by design.
    argv = sys.argv[1:] if argv is None else argv
    if argv:
        return refuse("bad_invocation")
    try:
        check_environment()
    except Refusal as exc:
        return refuse(exc.reason)
    try:
        td = _teardown()
    except (SystemExit, Exception) as exc:   # noqa: BLE001 — a missing or malformed protected-profiles list ends the import
        # with a message that names a path; the answer is one fixed reason, and the class is all that is logged.
        sys.stderr.write(f"trip-teardown: the teardown module could not be loaded: {type(exc).__name__}\n")
        return refuse("module_unavailable")
    try:
        td.reexec_with_yaml()        # before stdin is read: a re-exec must find it whole
    except SystemExit:
        return refuse("dependency_missing")

    try:
        request = read_request(stdin if stdin is not None else sys.stdin.buffer)
        phase = request["phase"]
        if phase not in KNOWN_PHASES:
            raise Refusal("phase_unknown")
        if phase not in PHASES:
            raise Refusal("phase_not_implemented")    # named in the spec, built in a later slice: refused, not stubbed
        row = fetch_request(td, request["request_id"])
        reason = verify(row, request)
        if reason:
            raise Refusal(reason)
        choice = row["choice"]       # from the row that has just passed every check, never from the caller

        leaseholder = row.get("lease_owner")
        earlier = row.get("steps") if isinstance(row.get("steps"), list) else []
        made = row.get("requested_epoch")
        made = float(made) if isinstance(made, (int, float)) and not isinstance(made, bool) else None

        def still_valid() -> bool:
            """Asked before every step: the request is still this one, claimed, in its state, owner-confirmed, marked - and
            the lease is still the SAME worker's. A lease that moved to another worker means this run's claim is over."""
            again = fetch_request(td, request["request_id"])
            return verify(again, request) is None and again is not None and again.get("lease_owner") == leaseholder

        with contextlib.redirect_stdout(io.StringIO()):    # one JSON object on stdout, whatever a step prints
            done = td.run_request(request["trip_id"], choice, prior_steps=earlier, recheck=still_valid,
                                 requested_at=made)
    except Refusal as exc:
        return refuse(exc.reason)
    except td.Refused as exc:
        return refuse(exc.code)
    except Exception as exc:  # noqa: BLE001 — a failure to even start: the class, never the text (it may hold a name)
        td.log(f"request failed before any step: {type(exc).__name__}")
        answer({"ok": False, "error": "failed", "code": td._exception_code(exc)})
        return 1

    answer({"ok": done.failed_step is None, "request_id": request["request_id"], "phase": phase,
            "steps": done.steps, "failed_step": done.failed_step})
    return 0 if done.failed_step is None else 1


if __name__ == "__main__":
    sys.exit(main())
