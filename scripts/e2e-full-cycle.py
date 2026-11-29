#!/usr/bin/env python3
"""One trip, signup to working companion, asserted at every stage.

WHY THIS EXISTS. On 2026-09-10 a provisioning job reported `succeeded` while
delivering a site with no assistant behind it. It was not lying about any one
step — each step was best-effort by design and each failure was recorded as a
warning. What nothing did was ask, afterwards, whether the thing was actually
built. Four separate faults hid in that gap for a whole day:

  * the MCP transport patch died on a missing PyYAML and left the entry
    DISABLED, while provisioning reported success;
  * `setup-mcp.sh` was killed at 180s by a timeout set to a third of its work;
  * the companion installer treated a bare `hermes profile create` skeleton as
    a finished companion and skipped rendering;
  * the companion had no relay identity, so every message it should have
    answered was served by the interviewer instead.

Every one is invisible from the job's own status and obvious from outside. So
this checks from outside, and each stage FAILS LOUDLY rather than warning.

    scripts/e2e-full-cycle.py --scenario multi               # leave it running
    scripts/e2e-full-cycle.py --scenario japan --teardown    # remove it afterwards
    scripts/e2e-full-cycle.py --scenario own                 # a person's OWN trip

The scenarios are fixtures: `japan`, `multi` and `manual` each have documents
and answers written down in control-plane/api/test/fixtures/make_documents.py,
so the run can assert that a place named in a document reached the phase page.
`star` (needs --auto) is a couples trip from ONE base with day trips: it checks
the SHAPE of the built site, then tells the companion in chat about a hotel
booking and a change of stops, asks it to plan one day, and checks the site
followed (on macOS it first restarts the trip's bridge from this process, which
holds the Local Network grant the worker's SSH-launched one lacks). What cannot pass
yet is a named deferral that still runs and reports as a known gap.
`own` is the other case — a person answering about a trip they actually mean to
take. Nothing about it is scripted and nothing here knows the destination, so
what the site is checked against is the intake THEY confirmed, read back from
control_plane.intake_versions after the fact.

Leaving the trip running is the default, for a trip someone wants to poke at
afterwards. `--teardown` removes exactly the trip this run created — by the id
signup returned, never by name — through scripts/teardown-trip.py, which undoes
every reference provisioning left: container, DNS, proxy host, profile,
gateway, bridge, allowlist entry, chat bindings, slug. It runs whether the
cycle passed or failed, because a failed run leaves the most behind.
"""
from __future__ import annotations

import argparse
import base64
import datetime as dt
import hashlib
import json
import os
import platform
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime
from pathlib import Path
from typing import NamedTuple

REPO = Path(__file__).resolve().parents[1]
API = os.environ.get("KINERARY_API", "http://127.0.0.1:4310")
# Which stack this run inspects. The Mac's local compose project by default;
# `kinerary-cp` on the Proxmox VM (control-plane/deployment/compose.vm.yml),
# where the runner runs ON the VM so loopback addresses mean the VM's own.
PROJECT = os.environ.get("KINERARY_COMPOSE_PROJECT", "kinerary-control-plane-local")
MAC_STACK = PROJECT == "kinerary-control-plane-local"
PG = f"{PROJECT}-postgres-1"
# Where that stack keeps trips and companions, and how to reach its Hermes.
# The Mac's home directory and venv by default; on the VM these are root-only
# paths under /opt and a `hermes` wrapper into the container — which is why the
# VM runs this through control-plane/deployment/vm-e2e.sh, as root.
DEPLOY_ROOT = Path(os.environ.get("KINERARY_DEPLOY_ROOT") or Path.home() / "kinerary-deploy")
HERMES_HOME = Path(os.environ.get("KINERARY_HERMES_HOME") or Path.home() / ".hermes")
# Where a chaos run's report is kept, pass or fail.
REPORTS = Path(os.environ.get("KINERARY_E2E_REPORTS") or "/tmp/kinerary-e2e-reports")


def hermes_cli() -> list[str]:
    exe = os.environ.get("KINERARY_HERMES_BIN")
    return [exe] if exe else [os.path.expanduser("~/.hermes/hermes-agent/venv/bin/python"), "-m", "hermes_cli.main"]

GREEN, RED, YELLOW, DIM, RESET = "\033[32m", "\033[31m", "\033[33m", "\033[2m", "\033[0m"


# The scenario that is not a fixture: a person's own trip. Named once so the
# places that must treat it differently cannot drift apart.
OWN = "own"
# Dror's manual Sprint 8 test with the tickets sent as photos — see the section
# "The `gatecity` scenario" below and docs/specs/sprint-8/e2e-photo-tickets-scenario.md.
GATECITY = "gatecity"


class Failed(Exception):
    """A stage that did not deliver what it claims to deliver."""


# What `--scenario all` runs. `star` is deliberately not here: it cannot go
# green until the interview-shape fix lands and the companion can edit stops,
# and `all` is what hands-off runs use — a scenario that is red for known
# reasons must be asked for by name.
#
# `gatecity` is not here either, for a reason of the same kind: it judges fixes
# that are still being built, so it is red until they merge. Ask for it by name.
ALL_SCENARIOS = ["japan", "multi", "manual"]


# ── Expectations that can be deferred ────────────────────────────────────────
#
# A `Verdict` is one expectation's outcome, computed by a pure function from
# what the site served. Whether a failing verdict fails the RUN is decided
# separately, by the scenario's `deferred` map (name -> reason): a deferred
# expectation still runs, reports as a known gap with its reason, and says so
# the day it starts passing. A deferral is never a deletion, which is why a
# reason is required of every new one (test_e2e_star.py enforces it).

class Verdict(NamedTuple):
    name: str
    passed: bool
    good: str
    bad: str
    # A passing verdict that is information rather than a tick: printed as a
    # note ("· ..."), not a pass mark. The check behind it was still made.
    reported: bool = False


def deferred_with_reasons(expect: dict) -> dict[str, str]:
    """`expect["deferred"]` as {name: reason}. A bare list is the older form
    (vietnam's) and means "deferred, no reason written down"."""
    raw = expect.get("deferred") or {}
    if isinstance(raw, dict):
        return {str(k): str(v) for k, v in raw.items()}
    return {str(name): "" for name in raw}


def sort_verdicts(verdicts: "list[Verdict]", deferred: dict[str, str]):
    """(hard failures, known gaps with reasons, deferred ones that now pass)."""
    hard, gaps, now_passing = [], [], []
    for v in verdicts:
        if v.name in deferred:
            (now_passing if v.passed else gaps).append((v, deferred[v.name]))
        elif not v.passed:
            hard.append(v)
    return hard, gaps, now_passing


def report_verdicts(verdicts: "list[Verdict]", deferred: dict[str, str], ctx: dict,
                    raise_on_hard: bool = True) -> "list[Verdict]":
    """Print every verdict, record the known gaps on the run, and fail on the
    hard ones. All of them are printed before anything is raised, so a run with
    three defects names three, not the first.

    Returns the hard failures (empty when none), for a caller that has more to
    check before it raises.
    """
    for v in verdicts:
        if v.name in deferred:
            reason = deferred[v.name]
            if v.passed:
                print(f"  {YELLOW}!{RESET} deferred check now PASSES ({v.name}): {v.good} "
                      f"— take it off the deferred list")
            else:
                note(f"known gap, deferred ({v.name}): {v.bad}" + (f" — {reason}" if reason else ""))
                ctx.setdefault("known_gaps", []).append((v.name, reason))
        elif v.passed:
            (note if v.reported else ok)(v.good)
        else:
            print(f"  {RED}✗{RESET} {v.name}: {v.bad}")
    hard, _, _ = sort_verdicts(verdicts, deferred)
    if hard and raise_on_hard:
        raise Failed(f"{len(hard)} expectation(s) failed: " + "; ".join(f"{v.name}: {v.bad}" for v in hard))
    return hard


_stage = 0


def stage(title: str) -> None:
    global _stage
    _stage += 1
    print(f"\n{DIM}── {_stage}. {title} ──{RESET}")


def ok(msg: str) -> None:
    print(f"  {GREEN}✓{RESET} {msg}")


def note(msg: str) -> None:
    print(f"  {DIM}·{RESET} {msg}")


def check(condition: bool, good: str, bad: str) -> None:
    if condition:
        ok(good)
    else:
        raise Failed(bad)


# ── plumbing ─────────────────────────────────────────────────────────────────

def psql(sql: str) -> str:
    out = subprocess.run(
        ["docker", "exec", PG, "psql", "-U", "kinerary_control_plane",
         "-d", "kinerary_control_plane", "-At", "-c", sql],
        capture_output=True, text=True,
    )
    return out.stdout.strip()


def auth_header(email: str, password: str) -> dict[str, str]:
    blob = base64.urlsafe_b64encode(
        json.dumps({"email": email, "password": password}).encode()
    ).decode().rstrip("=")
    return {"X-Portal-Password-Login": blob}


def api(method: str, path: str, body: dict | None = None, headers: dict | None = None) -> dict:
    req = urllib.request.Request(
        API + path,
        data=json.dumps(body or {}).encode() if method == "POST" else None,
        headers={"content-type": "application/json", **(headers or {})},
        method=method,
    )
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            raw = resp.read().decode()
            return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as exc:
        raise Failed(f"{method} {path} -> {exc.code}: {exc.read().decode(errors='replace')[:200]}") from exc


def wait_for(what: str, probe, timeout: int, interval: int = 10):
    """Poll until `probe()` returns something truthy. Prints as it waits, so a
    long provision does not look like a hang."""
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        last = probe()
        if last:
            return last
        print(f"    {DIM}waiting for {what}… ({int(deadline - time.time())}s left){RESET}", end="\r")
        time.sleep(interval)
    print()
    raise Failed(f"timed out after {timeout}s waiting for {what} (last: {last!r})")


# ── the stages ───────────────────────────────────────────────────────────────

def stage_preflight() -> None:
    stage("Preflight — the stack is the one we think it is")
    ready = api("GET", "/readyz")
    check(ready.get("status") == "ready", f"API ready ({ready.get('schema_migrations')} migrations)",
          f"API not ready: {ready}")

    # The trap that cost a whole run: containers mount a checkout from the HOST,
    # so `docker compose up` in the wrong directory runs the wrong branch in
    # silence. Read the markers off the RUNNING containers.
    markers = [
        (f"{PROJECT}-api-1", ["ls", "/app/dist/interpret.js"], "document reading"),
        (f"{PROJECT}-api-1",
         ["grep", "-l", "provisionOnConfirm", "/app/dist/relay/poller.js"], "confirm starts the build"),
        (f"{PROJECT}-worker-1",
         ["grep", "-l", "_planned_as_venues", "/app/control_plane_worker/transformer.py"],
         "planned places reach the site"),
    ]
    for container, cmd, what in markers:
        rc = subprocess.run(["docker", "exec", container, *cmd], capture_output=True).returncode
        check(rc == 0, f"deployed code carries: {what}", f"the running stack is missing: {what}")

    relay_container = os.environ.get("KINERARY_RELAY_CONTAINER")
    if relay_container:
        # The relay as a compose service (the VM): its environment is read inside
        # the container. Space-joined so the checks below read it like `ps eww`.
        running = subprocess.run(["docker", "inspect", "-f", "{{.State.Running}}", relay_container],
                                 capture_output=True, text=True).stdout.strip()
        check(running == "true", f"relay container {relay_container} running",
              "the relay is down — nothing will answer")
        env = " ".join(subprocess.run(["docker", "exec", relay_container, "env"],
                                      capture_output=True, text=True).stdout.splitlines()) + " "
    else:
        relay_pid = subprocess.run(
            ["lsof", "-nP", "-iTCP:4312", "-sTCP:LISTEN", "-t"], capture_output=True, text=True
        ).stdout.split("\n")[0].strip()
        check(bool(relay_pid), "relay listening on :4312", "the relay is down — nothing will answer")
        env = subprocess.run(["ps", "eww", relay_pid], capture_output=True, text=True).stdout
    check("INTERPRET_PATH_DEFAULT=1" in env,
          "interview is agentless (INTERPRET_PATH_DEFAULT=1)",
          "INTERPRET_PATH_DEFAULT is unset — new sessions would run WITH the Hermes agent")
    for var in ("INTERPRET_RUNNER", "EXTRACT_RUNNER"):
        check(f"{var}=" in env and f"{var}= " not in env,
              f"{var} configured", f"{var} unset — that task returns NOT_CONFIGURED")


def stage_signup(trip_name: str) -> dict:
    stage("Signup — a new organizer, a new trip")
    stamp = datetime.now().strftime("%m%d%H%M%S")
    email = f"dror.elul+e2e{stamp}@gmail.com"
    password = secrets.token_urlsafe(12)
    # A FRESH email every run, because startSignup returns the caller's existing
    # approved row — reusing one hands back an OLD trip and tests nothing.
    result = api("POST", "/v1/signup", {
        "password": {"email": email, "password": password},
        "trip_name_request": trip_name,
    })
    check(result.get("status") == "approved" and result.get("tripId"),
          f"auto-approved -> {result.get('tripId')}",
          f"signup did not auto-approve: {result} (is signup.auto_approve true in the API's profile?)")
    return {"trip_id": result["tripId"], "email": email, "password": password}


def stage_existing_account(path: str) -> dict:
    """Sign in as an account that already exists, instead of signing one up.

    For a stack that serves the web dashboard (the VM): there `/v1/signup` is
    retired (410 TELEGRAM_WEB_AUTH_RETIRED) and a dashboard sign-up mails a
    verification link nobody here can open. A person makes the account once and
    stores it in a root-only file, e-mail on the first line and password on the
    second; the password is read here and never printed.

    The stand-in Telegram chat is fixed per account rather than fresh per run:
    one account is one main Telegram (#519), so a second run from a new chat
    would be a stranger opening the organizer's link and be asked about.
    """
    stage("Account — an existing one, from a file")
    lines = Path(path).read_text(encoding="utf-8").splitlines()
    if len(lines) < 2 or "@" not in lines[0] or not lines[1]:
        raise Failed(f"{path}: expected the e-mail on line 1 and the password on line 2")
    email, password = lines[0].strip(), lines[1]
    digest = int(hashlib.sha256(email.lower().encode()).hexdigest()[:12], 16)
    ok(f"signing in as {email}")
    return {"trip_id": None, "email": email, "password": password, "password_from_file": True,
            "fixed_chat": str(9_000_000_000_000 + digest % 10**9)}


def login_line(ctx: dict) -> str:
    """The summary's sign-in line. A password read from --account-file is a kept credential and never shown;
    one this run made up for a throw-away account is, so a person can sign in and look."""
    shown = "(from the account file)" if ctx.get("password_from_file") else ctx.get("password")
    return f"  login: {ctx.get('email')} / {shown}"


def stage_interview(ctx: dict, scenario: str, work: Path, auto: "Auto | None" = None) -> None:
    stage(f"Interview — scenario '{scenario}'" + (" (automated organizer)" if auto else ""))
    photos = None
    if scenario == OWN:
        docs = None
        ok("your own trip — nothing is scripted; answer about a trip you mean to take")
        note("the checks afterwards come from the intake you confirm, not from a fixture")
    elif scenario == GATECITY:
        docs = None
        photos = _ticket_photos(ctx, work)
    else:
        docs = _fixture_documents(scenario, work)
    if ctx.get("enrollment"):
        # The dashboard issued the link (stage_dashboard_trip), as its button does.
        enrollment = ctx["enrollment"]
        ok(f"interview link from the dashboard ({enrollment.get('enrollmentId')})")
    else:
        enrollment = api("POST", f"/v1/trips/{ctx['trip_id']}/enrollment", {},
                         auth_header(ctx["email"], ctx["password"]))
        ctx["enrollment"] = enrollment
        ok(f"enrollment issued ({enrollment['enrollmentId']})")
    if auto:
        auto.interview(ctx, scenario, enrollment["token"], docs, photos)
        return
    print(f"\n  {YELLOW}🧍 HUMAN{RESET} open this, answer the interview, and CONFIRM:\n")
    print(f"     https://t.me/{bot_username()}?start={enrollment['token']}\n")
    if docs:
        print(f"     send the scenario's document(s) when the bot asks: {docs}\n")


def _fixture_documents(scenario: str, work: Path) -> "Path | None":
    sys.path.insert(0, str(REPO / "control-plane/api/test/fixtures"))
    from make_documents import SCENARIOS, build  # noqa: E402

    spec = SCENARIOS[scenario]
    docs = None
    if spec["documents"]:
        docs = work / scenario
        files = build(scenario, docs)
        ok(f"generated {len(files)} document(s): {', '.join(f.name for f in files)}")
    else:
        ok("no documents — every answer typed, which is the control case")
    return docs


def _ticket_photos(ctx: dict, work: Path) -> Path:
    """Draw the scenario's ticket photos into the run's own directory — never the tree.

    The sha256 of each is kept in the run's context: the finished trip is
    judged against exactly the bytes that were sent."""
    import hashlib
    out = work / "gatecity-photos"
    paths = _gatecity().build(out)
    ctx["ticket_shas"] = {t["ref"]: hashlib.sha256((out / t["file"]).read_bytes()).hexdigest()
                          for t in _gatecity().TICKETS}
    ok(f"drew {len(paths)} ticket photo(s): {', '.join(p.name for p in paths)}")
    return out


class Auto:
    """The person on Telegram, automated — see tools/auto-organizer.ts.

    For the length of the run the relay is pointed at a Telegram stand-in
    (tools/fake-telegram.ts) instead of api.telegram.org, and the organizer
    types, uploads and taps through it. That is the ONLY substitution: the
    relay, router, model calls, API, worker, provisioning, companion and MCP are
    the production code, doing production work. `end()` puts the relay back on
    real Telegram, and it is called from a `finally` — a failed run must not
    leave the bot answering a stand-in nobody is watching.
    """

    def __init__(self, work: Path) -> None:
        import socket
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            self.port = s.getsockname()[1]
        self.root = f"http://127.0.0.1:{self.port}"
        self.proc: subprocess.Popen | None = None
        self.work = work
        self.log = work / "fake-telegram.log"

    def start(self) -> None:
        """Run the Telegram stand-in and wait until it answers. Touches no relay."""
        self.proc = subprocess.Popen(
            ["node", "--import", "tsx", "tools/fake-telegram.ts", "--port", str(self.port)],
            cwd=REPO / "control-plane/api", stdout=self.log.open("w"), stderr=subprocess.STDOUT,
        )

        def healthy() -> bool:
            try:
                with urllib.request.urlopen(f"{self.root}/_control/health", timeout=2) as r:
                    return r.status == 200
            except Exception:  # noqa: BLE001
                return False
        wait_for("the Telegram stand-in", healthy, timeout=30, interval=1)
        ok(f"Telegram stand-in on {self.root}")

    def begin(self) -> None:
        stage("Automated organizer — relay pointed at the Telegram stand-in")
        self.start()
        relay_restart(self.root)
        ok("relay restarted against the stand-in (agentless, runners set, gateways reconnected)")

    def interview(self, ctx: dict, scenario: str, token: str, docs: Path | None,
                  photos: Path | None = None) -> None:
        # A private-chat id no real Telegram user has (real ids are ~10 digits),
        # fresh per run so no earlier session or binding is inherited -- except
        # for an existing account, whose chat stays the same (stage_existing_account).
        chat = ctx.get("fixed_chat") or str(9_000_000_000_000 + secrets.randbelow(10**9))
        ctx["chat"] = chat
        env = {**os.environ, "CONTROL_PLANE_DATABASE_URL": live_database_url(),
               "PATH": f"/opt/homebrew/bin:{os.environ.get('PATH', '')}"}
        cmd = ["node", "--import", "tsx", "tools/auto-organizer.ts", "--scenario", scenario,
               "--token", token, "--chat", chat, "--telegram", self.root]
        if docs:
            cmd += ["--docs", str(docs)]
        if photos:
            cmd += ["--photos", str(photos)]
        report = None
        if scenario == "chaos":
            # Outside the run's work dir on purpose: that goes away with a passing
            # run, and whether a chaotic interview made SENSE is for a person to read.
            report = REPORTS / f"chaos-{datetime.now().strftime('%Y%m%d-%H%M%S')}.md"
            report.parent.mkdir(parents=True, exist_ok=True)
            cmd += ["--report", str(report)]
        findings = None
        if scenario in ("star", GATECITY):
            # What the organizer saw about ITSELF — whether its typed trip type
            # had to fall back to the button. Read back after the build and turned
            # into a verdict, so it fails alongside the site's own expectations
            # rather than stopping the run at the first question.
            findings = self.work / f"organizer-findings-{scenario}.json"
            cmd += ["--findings", str(findings)]
        result = subprocess.run(cmd, cwd=REPO / "control-plane/api", env=env)
        if findings is not None and findings.is_file():
            ctx["organizer_findings"] = json.loads(findings.read_text())
        if report:
            note(f"chaos report (kept): {report}")
        check(result.returncode == 0, "the organizer answered every question and confirmed"
              + (" — and the interview recovered from every misbehaviour" if report else ""),
              "the automated organizer stalled or a chaos check failed — its transcript is above")

    def end(self) -> None:
        stage("Automated organizer — relay back on real Telegram")
        try:
            relay_restart(None)
            ok("relay restarted against api.telegram.org")
        finally:
            if self.proc and self.proc.poll() is None:
                self.proc.terminate()
                try:
                    self.proc.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    self.proc.kill()


    # ── The person, once the trip exists: sending files and talking ──────────
    #
    # The interview is auto-organizer.ts's job. Everything below is this
    # script's, because it is about a companion that is already running.

    def control(self, path: str, payload: dict) -> dict:
        request = urllib.request.Request(
            f"{self.root}/_control/{path}", method="POST",
            data=json.dumps(payload).encode(), headers={"content-type": "application/json"},
        )
        with urllib.request.urlopen(request, timeout=15) as response:
            return json.loads(response.read() or "{}").get("result", {})

    def say(self, chat: str, text: str, from_id: str | None = None) -> None:
        self.control("message", {"chatId": chat, "text": text,
                                 **({"fromId": from_id} if from_id else {})})

    def send_document(self, chat: str, document: Path, caption: str | None = None,
                      from_id: str | None = None) -> None:
        self.control("document", {
            "chatId": chat, "filename": document.name, "mime": "application/pdf",
            "base64": base64.b64encode(document.read_bytes()).decode(),
            **({"caption": caption} if caption else {}),
            **({"fromId": from_id} if from_id else {}),
        })

    def join_group(self, chat: str, from_id: str) -> None:
        self.control("join", {"chatId": chat, "fromId": from_id})

    def said(self, chat: str, after: int = 0) -> list[dict]:
        """What the bot has sent to a chat since `after` (a seq from a previous call)."""
        with urllib.request.urlopen(f"{self.root}/_control/sent?chatId={chat}&after={after}", timeout=15) as response:
            return json.loads(response.read() or "{}").get("result", {}).get("messages", [])

    def seq_now(self, chat: str) -> int:
        """Where this chat has got to — take it BEFORE prompting, then wait from it.

        A chat is never empty by the time a document goes in: the router posts
        and pins a welcome in a new group, and the companion has already spoken
        in the DM. Waiting from 0 matches that history on the first poll.
        """
        return max((m["seq"] for m in self.said(chat)), default=0)


def finish_workdir(work: Path, passed: bool) -> None:
    """This run's documents and stand-in log: gone when every scenario passed,
    kept and named when one did not — the rule preflight-deploy.sh's
    housekeeping applies to its own logs."""
    if passed:
        shutil.rmtree(work, ignore_errors=True)
    else:
        print(f"  {DIM}kept this run's documents and logs: {work}{RESET}")


def relay_restart(telegram_root: str | None) -> None:
    # scripts/relay-restart.sh restarts the MAC's host relay. Any other stack names
    # a twin with the same interface (the VM: control-plane/deployment/
    # vm-relay-restart.sh); main() refuses --auto on a non-Mac stack without one,
    # because the default would bounce the Mac's live relay onto a stand-in.
    script = os.environ.get("KINERARY_RELAY_RESTART") or str(REPO / "scripts/relay-restart.sh")
    cmd = [script] + (["--telegram-root", telegram_root] if telegram_root else [])
    result = subprocess.run(cmd, capture_output=True, text=True)
    if result.returncode != 0:
        raise Failed(f"relay restart failed: {(result.stderr or result.stdout).strip()[-400:]}")


def live_database_url() -> str:
    """The live control-plane DB, reached from the host — for the organizer's
    READ-ONLY view of its own session (it opens the connection read-only)."""
    path = REPO / "control-plane/deployment/.local-secrets/control_plane_database_url_host"
    if not path.is_file():
        raise Failed(f"no {path} — the organizer needs the host URL of the live control-plane DB")
    return path.read_text().strip()


def bot_username() -> str:
    override = os.environ.get("KINERARY_BOT_USERNAME")
    if override:
        return override.lstrip("@")
    token_path = REPO / "control-plane/deployment/.local-secrets/telegram_creds"
    if token_path.exists():
        token = token_path.read_text().strip()
        out = subprocess.run(
            ["curl", "-s", "--max-time", "10", f"https://api.telegram.org/bot{token}/getMe"],
            capture_output=True, text=True,
        )
        try:
            return json.loads(out.stdout)["result"]["username"]
        except Exception:  # noqa: BLE001
            pass
    return "<your-bot>"


def stage_confirm_and_build(ctx: dict, wait_minutes: int, build: bool = True) -> None:
    stage("Confirm → build (provisionOnConfirm)" if build else "Confirm")
    trip = ctx["trip_id"]
    wait_for("the intake to be confirmed",
             lambda: psql(f"SELECT 1 FROM control_plane.intake_versions WHERE trip_id='{trip}' LIMIT 1") == "1",
             timeout=wait_minutes * 60, interval=15)
    ok("intake version written (immutable)")
    if not build:
        return

    # Confirming SHOULD start the build on its own. If it did not, say so and
    # drive it by hand — a green run must not hide that the hook failed.
    def planned() -> bool:
        return psql(f"SELECT state FROM control_plane.jobs WHERE trip_id='{trip}' LIMIT 1") != ""

    if not planned():
        note("no job yet — waiting a little for provisionOnConfirm")
        time.sleep(20)
    if planned():
        ok("confirming started the build by itself")
    else:
        raise Failed(
            "confirming produced no plan or job — provisionOnConfirm did not fire. "
            "Check the relay log for `interview.provisioning_started`; a "
            "NO_COMPATIBLE_RELEASE there means the RELAY lacks "
            "CONTROL_PLANE_ALLOW_UNSEALED_RELEASE."
        )

    state = wait_for("provisioning to finish",
                     lambda: (lambda s: s if s in ("succeeded", "failed") else None)(
                         psql(f"SELECT state FROM control_plane.jobs WHERE trip_id='{trip}' ORDER BY created_at DESC LIMIT 1")),
                     timeout=20 * 60, interval=15)
    print()
    check(state == "succeeded", "provisioning job succeeded", f"provisioning job {state}")
    ctx["slug"] = psql(f"SELECT slug FROM control_plane.trips WHERE id='{trip}'")
    ok(f"slug promoted to '{ctx['slug']}'")

    # The verification aggregator (PR #343) is what makes "provisioning job
    # succeeded" above actually mean something — on 2026-09-06 a trip reached
    # exactly that state with no working companion behind it. Confirm the gate
    # really ran and really recorded evidence for this trip, not just that the
    # job didn't throw.
    rows = psql(
        f"SELECT check_name || '=' || outcome FROM control_plane.verification_evidence "
        f"WHERE trip_id='{trip}' ORDER BY check_name"
    ).splitlines()
    evidence = dict(r.split("=", 1) for r in rows if "=" in r)
    topology = DEPLOY_ROOT / "trips" / ctx["slug"] / "topology.yaml"
    placement = topology_placement(topology) if topology.exists() else "lxc"
    problems = evidence_problems(evidence, shared_bridge_required=placement == PLACEMENT_VM_CONTAINER)
    check(not problems, f"{len(evidence)} verification check(s) recorded",
          f"verification_evidence is not what a build records: {'; '.join(problems)} — {evidence}")
    for hard_gated in ("release_compatibility", "runtime_health", "rendered_data"):
        check(evidence.get(hard_gated) == "passed", f"{hard_gated}: passed",
              f"{hard_gated}: {evidence.get(hard_gated, 'MISSING')} (this blocks ready_private — how did provisioning succeed?)")


#: Recorded for every build.
BASE_EVIDENCE = ("backup_checkpoint", "mcp_isolation", "messaging_binding",
                 "release_compatibility", "rendered_data", "runtime_health")
#: Recorded only for a trip built on the shared trip-mcp bridge (TRIP_MCP_BRIDGE=shared), and then it
#: must have passed: the site could not reach the bridge it was given otherwise.
SHARED_BRIDGE_EVIDENCE = "site_to_bridge"


def evidence_problems(evidence: dict, shared_bridge_required: bool = False) -> "list[str]":
    """What is wrong with one trip's verification_evidence rows; empty when nothing is.

    `shared_bridge_required`: the trip is a vm-container one, which only exists on the shared bridge
    (TRIP_MCP_BRIDGE=shared is a precondition of that placement), so a missing site_to_bridge is a problem
    there and not merely an absent optional check."""
    problems = [f"{name} missing" for name in BASE_EVIDENCE if name not in evidence]
    problems += [f"{name} is not a check a build records" for name in evidence
                 if name not in BASE_EVIDENCE and name != SHARED_BRIDGE_EVIDENCE]
    if shared_bridge_required and SHARED_BRIDGE_EVIDENCE not in evidence:
        problems.append(f"{SHARED_BRIDGE_EVIDENCE} missing (a vm-container trip is always on the shared bridge)")
    if SHARED_BRIDGE_EVIDENCE in evidence and evidence[SHARED_BRIDGE_EVIDENCE] != "passed":
        problems.append(f"{SHARED_BRIDGE_EVIDENCE}: {evidence[SHARED_BRIDGE_EVIDENCE]}")
    return problems


#: `placement:` in a trip's topology.yaml (docs/specs/sprint-9/x-trip-vm-container-placement.md).
PLACEMENT_LXC, PLACEMENT_VM_CONTAINER = "lxc", "vm-container"


def topology_placement(topology: Path) -> str:
    """The trip's recorded placement; absent means lxc, as everywhere else."""
    for line in topology.read_text().splitlines():
        if line.startswith("placement:"):          # top level only: nothing nested is indented to column 0
            return line.split(":", 1)[1].strip().strip("'\"")
    return PLACEMENT_LXC


def trip_store_dir(topology: Path, root: "str | None" = None) -> Path:
    """A vm-container trip's directory on the document store, as THIS host sees it: <KINERARY_NFS_ROOT>/<trip id>.
    The topology's nfs_host_dir is the worker's view of the export; only its last segment (the trip id) is portable."""
    root = root if root is not None else os.environ.get("KINERARY_NFS_ROOT", "")
    if not root:
        raise Failed("KINERARY_NFS_ROOT is not set: a vm-container trip's .env and config are read from the document "
                     "store, and the harness has to be told where this host mounts it (vm-e2e.sh passes vm.env's value)")
    for line in topology.read_text().splitlines():
        if line.strip().startswith("nfs_host_dir:"):
            segment = line.split(":", 1)[1].strip().strip("'\"").rstrip("/").rsplit("/", 1)[-1]
            if re.fullmatch(r"trip_[0-9a-f]{8,64}", segment):
                return Path(root) / segment
            break
    raise Failed("topology.yaml names no trip-id directory (container.nfs_host_dir)")


def read_site_file(ctx: dict, name: str, run=subprocess.run) -> str:
    """A file the TRIP SITE holds - its own `.env` or `trip.config.json` - read where that placement keeps it:
    inside the LXC through pct for an lxc trip, from the trip's directory on the document store for a
    vm-container one (the container mounts exactly that directory). Not the Mac's copy: that was right on a run
    where the site's own was not."""
    if name not in (".env", "trip.config.json"):
        raise ValueError(name)
    if ctx.get("placement") == PLACEMENT_VM_CONTAINER:
        return (ctx["store"] / ("trip/" + name if name == "trip.config.json" else name)).read_text()
    remote = "/opt/kinerary/.env" if name == ".env" else f"/opt/kinerary/trips/{ctx['slug']}/trip.config.json"
    return run(
        ["ssh", "-i", os.path.expanduser("~/.ssh/id_ed25519_proxmox_hermes"), "root@192.168.0.40",
         f"pct exec {ctx['vmid']} -- cat {remote}"],
        capture_output=True, text=True,
    ).stdout


def stage_site(ctx: dict) -> None:
    stage("The site — up, and serving THIS trip")
    slug = ctx["slug"]
    topology = DEPLOY_ROOT / "trips" / slug / "topology.yaml"
    check(topology.exists(), f"topology written ({topology})", f"no topology.yaml for {slug}")
    ip = next((l.split("ipv4:")[1].strip().split("/")[0]
               for l in topology.read_text().splitlines() if "ipv4:" in l), "")
    check(bool(ip), f"container ip {ip}", "no ipv4 in topology")
    ctx["ip"] = ip
    ctx["placement"] = topology_placement(topology)
    if ctx["placement"] == PLACEMENT_VM_CONTAINER:
        # No container id to pct into and no vmid: the site's own files are on the document store.
        ctx["vmid"] = None
        ctx["store"] = trip_store_dir(topology)
        ok(f"a vm-container trip: its directory is {ctx['store']}")
    else:
        ctx["vmid"] = vmid_for(topology)

    code = subprocess.run(
        ["curl", "-s", "-o", "/dev/null", "-m", "10", "-w", "%{http_code}", f"http://{ip}:8080/"],
        capture_output=True, text=True,
    ).stdout.strip()
    check(code == "200", f"site answers {code} on the LAN", f"site returned {code}")

    # The config the CONTAINER holds, not the copy on this Mac — that copy was
    # right on a run where the container's was not.
    cfg = read_site_file(ctx, "trip.config.json")
    check(bool(cfg.strip()), "container holds a trip.config.json", "no config inside the container")
    data = json.loads(cfg)
    title = (data.get("meta") or {}).get("title", "")
    check(bool(title), f"config titled {title!r}", "config has no title")
    ctx["config"] = data


def vmid_for(topology: Path) -> str:
    for line in topology.read_text().splitlines():
        if "vmid:" in line:
            return line.split("vmid:")[1].strip().strip("'\"")
    raise Failed("no vmid in topology.yaml")


def stage_content(ctx: dict, scenario: str) -> None:
    stage("Content — what the documents said reached the site")
    sys.path.insert(0, str(REPO / "control-plane/api/test/fixtures"))
    from make_documents import SCENARIOS  # noqa: E402
    spec = SCENARIOS[scenario]
    phases = ctx["config"].get("phases", [])
    check(bool(phases), f"{len(phases)} phase(s) on the site", "the site has no phases")

    names = " ".join(json.dumps(p, ensure_ascii=False) for p in phases)
    for expected in spec.get("expect_in_phases", []):
        check(expected in names, f"phase present: {expected}", f"expected a phase mentioning {expected!r}")

    # The regression that started all of this: a place named in a document must
    # survive to the phase page, not be dropped by the transformer.
    #
    # As a venue OR as a day-plan item. The schema files a place by evidence of
    # booking: named in an itinerary it is `planned` and becomes a venue; with a
    # ticket reference it is a `travel_anchor`, and a dated anchor becomes a day
    # item (derive_days_from_anchors). Either is the place reaching the page —
    # the only failure is it reaching neither.
    venues = [v for p in phases for v in (p.get("venues") or [])]
    day_items = [i for p in phases for d in (p.get("days") or []) for i in (d.get("items") or [])]
    for expected in spec.get("expect_planned", []):
        # A string, or several spellings of the same place when the organizer's
        # language and the site's may differ. The question this asks is "did
        # the place survive", so ANY spelling of it answers yes — requiring a
        # particular one turns a content check into a translation check, which
        # is a different assertion and belongs somewhere else.
        spellings = [expected] if isinstance(expected, str) else list(expected)
        found_in = None
        for spelling in spellings:
            needle = spelling.lower()
            if any(needle in json.dumps(v, ensure_ascii=False).lower() for v in venues):
                found_in = "venue"
                break
            if any(needle in json.dumps(i, ensure_ascii=False).lower() for i in day_items):
                found_in = "day plan"
                break
        check(found_in is not None,
              f"place survived to the site: {spellings[0]} ({found_in})",
              f"{spellings[0]!r} was in the interview and is on no phase — "
              f"neither a venue nor a day item (tried: {spellings})")

    # Every venue link the site renders must be a real http(s) URL. `maps` and
    # `waze` are derived from the place name, so they are the ones that must
    # always be there and always be well-formed.
    for v in venues:
        for field in ("maps", "waze"):
            url = v.get(field)
            if url:
                check(url.startswith("https://"), f"{v['id']}.{field} is https",
                      f"{v['id']}.{field} is not a real URL: {url!r}")
    if venues:
        ok(f"{len(venues)} venue(s), links well-formed")

    # A booking reference the organizer gave has to be findable on the site.
    # This key sat in the fixtures unread until 2026-09-20 — declared like a
    # check, asserting nothing.
    #
    # THE CONFIG IS NOT THE WHOLE SITE. `bookings.json` is served beside it and
    # is where a booking actually belongs, which is where the return flight of
    # the vietnam scenario lives: its date falls outside every phase, so no day
    # item carries it, and a config-only search called it missing when the site
    # was serving it correctly. Both files count.
    whole = json.dumps(ctx["config"], ensure_ascii=False)
    bookings = DEPLOY_ROOT / "trips" / str(ctx.get("slug") or "") / "bookings.json"
    ctx["bookings"] = []
    if bookings.is_file():
        bookings_text = bookings.read_text(encoding="utf-8")
        whole += bookings_text
        try:
            rows = json.loads(bookings_text)
        except json.JSONDecodeError as exc:
            raise Failed(f"bookings.json is not JSON: {exc}") from exc
        ctx["bookings"] = rows if isinstance(rows, list) else []
    for expected in spec.get("expect_anchor_text", []):
        check(expected in whole, f"booking reference on the site: {expected}",
              f"{expected!r} was given in the interview and is nowhere in the config")

    _check_site_expectations(ctx, spec.get("expect_site") or {})
    ctx["planned_places"] = list(spec.get("expect_planned", []))


def _check_site_expectations(ctx: dict, expect: dict) -> None:
    """Facts about the finished site that are not about a named place.

    These come from the 2026-09-20 baseline run, where the site was wrong in
    ways no place-by-place check could see: it was internally consistent, it
    just did not say true things. Each one fails loudly on its own line so the
    report names the defect rather than "content check failed".
    """
    if not expect:
        return
    config = ctx["config"]
    deferred = deferred_with_reasons(expect)

    # The shape of the finished site (trip type, stops, anchors, rooms): every
    # verdict is printed before anything is raised. The older expectations below
    # raise on their own, so a hard failure here is held until they have run and
    # then reported together with whatever they found.
    shape = site_shape_verdicts(
        config,
        ctx.get("bookings") if ctx.get("bookings") is not None else [],
        ((ctx["intake"] if "intake" in ctx else _load_intake(ctx)) if "trip_type" in expect else {}),
        ctx.get("organizer_findings"),
        expect,
    )
    for what in expect.get("report") or ():
        if what == "car":
            note(car_note(ctx.get("bookings") or []))
    shape_failures = report_verdicts(shape, deferred, ctx, raise_on_hard=False)
    held = ("; ".join(f"{v.name}: {v.bad}" for v in shape_failures)
            if shape_failures else "")

    try:
        _check_account_expectations(ctx, expect, deferred)
    except Failed as exc:
        if held:
            raise Failed(f"{len(shape_failures)} expectation(s) failed: {held}; and: {exc}") from exc
        raise
    if held:
        raise Failed(f"{len(shape_failures)} expectation(s) failed: {held}")


def _check_account_expectations(ctx: dict, expect: dict, deferred: dict) -> None:
    """The expectations that predate the shape verdicts: timezone, language,
    confirmed-booking count, days covered. Each raises on its own."""
    config = ctx["config"]
    agent = config.get("agent") or {}

    def check_or_note(name: str, condition: bool, good: str, bad: str) -> None:
        """`check`, unless this expectation is a KNOWN gap someone has already
        triaged. A deferred item still runs — the value of asserting it is that
        it goes green the day the work lands, and that nobody has to remember
        it exists — but it reports as a note rather than failing the run."""
        if condition or name not in deferred:
            check(condition, good, bad)
        else:
            note(f"known gap, deferred: {bad}")
            ctx.setdefault("known_gaps", []).append((name, deferred[name]))

    if expect.get("timezone_is_iana"):
        from zoneinfo import ZoneInfo, ZoneInfoNotFoundError
        tz = str(agent.get("timezone") or "")
        try:
            ZoneInfo(tz)
            valid = True
        except (ZoneInfoNotFoundError, ValueError):
            valid = False
        check(valid, f"agent.timezone is a real zone: {tz}",
              f"agent.timezone is {tz!r}, which no clock can use — the companion "
              f"schedules its briefing off this field")

    want_lang = expect.get("agent_language")
    if want_lang:
        got = agent.get("default_language")
        check(got == want_lang,
              f"the companion speaks the trip's language: {got}",
              f"the interview ran in {want_lang!r} and meta.defaultLang is "
              f"{(config.get('meta') or {}).get('defaultLang')!r}, but the companion "
              f"defaults to {got!r}")

    if "confirmed_bookings" in expect:
        # Count what the site CLAIMS, against what it can evidence.
        claimed = 0
        for stat in config.get("stats") or []:
            if "confirmed" in str((stat.get("description") or {}).get("en", "")):
                claimed = int(str(stat.get("number") or 0))
        placeholders = {"", "-", "\u2013", "\u2014", "none", "n/a"}
        evidenced = sum(
            1 for stop in (config.get("map") or {}).get("stops", [])
            if str(stop.get("conf") or "").strip().lower() not in placeholders
        )
        # THE NUMBER, not merely a self-consistent one. Comparing the stat
        # against the confirmations the site renders was the first version of
        # this check, and #131 satisfies it while still lying: with flight
        # numbers written into `confirmation`, claimed and evidenced agree at
        # 2 on a trip where nothing is booked. A check that a defect can
        # satisfy is not a check.
        want = int(expect["confirmed_bookings"])
        check_or_note("confirmed_bookings", claimed == want,
              f"the site claims {claimed} confirmed booking(s), which is the truth",
              f"the site tells the family {claimed} booking(s) are confirmed on a trip with "
              f"{want}; it renders {evidenced} confirmation(s) of its own")

    if expect.get("days_covered") == "all":
        covered, missing = uncovered_days(config)
        # The failure text is built only when there IS a failure. Python
        # evaluates both arguments, so `missing[0]` in the message raised
        # IndexError the first time this check passed — a latent crash that
        # only a green run could reach.
        span = f" ({missing[0]}..{missing[-1]})" if missing else ""
        check_or_note("days_covered", not missing,
              f"every day of the trip is on the site ({len(covered)} days)",
              f"{len(missing)} day(s) of the trip are on no phase at all"
              f"{span} — the trip shows as shorter than it is")
        # AND the open ones say they are open. Covering a gap with a phase that
        # looks authored would satisfy the count above while telling the family
        # something was planned when nothing was.
        gaps = [p for p in config.get("phases") or [] if p.get("unplanned")]
        for gap in gaps:
            note_text = (gap.get("note") or {}).get("en") or ""
            check(bool(note_text.strip()),
                  f"the open stretch {gap['dates']['start']}..{gap['dates']['end']} says it is open",
                  f"phase {gap.get('id')!r} covers days nobody planned and says nothing about it")
        if gaps:
            ok(f"{len(gaps)} open stretch(es), shown rather than dropped")


def uncovered_days(config: dict, start: str = "", end: str = "") -> "tuple[set, list]":
    """(days some phase covers, days of the trip no phase covers).

    The trip's bounds are meta.departure / meta.returnDate unless given — a
    served config may not carry `meta`, and the caller then knows the dates.
    """
    meta = config.get("meta") or {}
    start = start or str(meta.get("departure") or "")[:10]
    end = end or str(meta.get("returnDate") or "")[:10]
    covered: set = set()
    for phase in config.get("phases") or []:
        dates = phase.get("dates") or {}
        a, b = str(dates.get("start") or "")[:10], str(dates.get("end") or "")[:10]
        if a and b:
            day = dt.date.fromisoformat(a)
            while day <= dt.date.fromisoformat(b):
                covered.add(day.isoformat())
                day += dt.timedelta(days=1)
    missing: list = []
    if start and end:
        day = dt.date.fromisoformat(start)
        while day <= dt.date.fromisoformat(end):
            if day.isoformat() not in covered:
                missing.append(day.isoformat())
            day += dt.timedelta(days=1)
    return covered, missing


# ── The shape of a built site: pure verdicts ─────────────────────────────────
#
# Written for the `star` scenario (a base town with day trips), but about the
# site rather than the scenario: each takes what the site holds and what was
# expected, and says whether they agree.

def _spellings(name: "str | list") -> "list[str]":
    return [name] if isinstance(name, str) else list(name)


def _mentions(text: str, spelling: str) -> bool:
    """Whether `text` names `spelling`. A Latin spelling must stand as a word —
    the airport code FRA is inside "France" — while a Hebrew one is a plain
    substring, because prefixes (בפרנקפורט, לפרנקפורט) attach to the word."""
    if spelling.isascii():
        return re.search(r"(?<![A-Za-z0-9])" + re.escape(spelling) + r"(?![A-Za-z0-9])",
                         text, re.IGNORECASE) is not None
    return spelling in text


def _stop_name(phase: dict) -> str:
    """A stop's NAME as the site shows it — title, id, tab — and nothing else.
    Its notes may legitimately mention the airport the family lands at."""
    title = phase.get("title") or {}
    return " ".join(str(x) for x in (title.get("he"), title.get("en"), phase.get("id"), phase.get("tabLabel")) if x)


def _stop_label(phase: dict) -> str:
    title = phase.get("title") or {}
    dates = phase.get("dates") or {}
    name = title.get("en") or title.get("he") or phase.get("id") or "?"
    return f"{name} {dates.get('start') or '(undated)'}..{dates.get('end') or '(undated)'}"


def stops_verdict(phases: list, stops: list, name: str = "stops") -> Verdict:
    """The site has exactly these stops, in order, each with these dates."""
    problems = []
    if len(phases) != len(stops):
        problems.append(f"{len(phases)} stop(s) where {len(stops)} expected")
    for i, want in enumerate(stops):
        spellings = _spellings(want["name"])
        if i >= len(phases):
            problems.append(f"no stop #{i + 1} ({spellings[0]} {want['start']}..{want['end']})")
            continue
        have = phases[i]
        dates = have.get("dates") or {}
        if not any(_mentions(_stop_name(have), s) for s in spellings):
            problems.append(f"stop #{i + 1} is not {spellings[0]}")
        got = (str(dates.get("start") or "")[:10], str(dates.get("end") or "")[:10])
        if got != (want["start"], want["end"]):
            problems.append(f"{spellings[0]} is dated {got[0] or '(undated)'}..{got[1] or '(undated)'}, "
                            f"expected {want['start']}..{want['end']}")
    labels = "; ".join(_stop_label(p) for p in phases) or "none"
    return Verdict(
        name, not problems,
        f"the site has the expected stop(s): {', '.join(_stop_label(p) for p in phases)}",
        f"{'; '.join(problems)} (the site has: {labels})")


def not_stops_verdict(phases: list, spellings: "str | list") -> Verdict:
    """None of these places is a stop — the gateway city, where flights land."""
    wanted = _spellings(spellings)
    named = [_stop_label(p) for p in phases if any(_mentions(_stop_name(p), s) for s in wanted)]
    return Verdict("not_stops", not named,
                   f"{wanted[0]} is not a stop",
                   f"{wanted[0]} is a stop on the site ({'; '.join(named)}) — it is where the "
                   f"flights land, not where the family stays")


def flight_verdicts(bookings: list, want: dict) -> "list[Verdict]":
    """A dated flight in and one out, with the gateway on them.

    Arrival and departure are travel_anchors; the site shows them as flight
    rows in bookings.json. An undated flight is not an arrival.
    """
    flights = [b for b in bookings if str(b.get("type") or "") == "flight"]
    dates = {str(b.get("date_from") or "")[:10] for b in flights}
    missing = [f"{label} on {day}" for label, day in (("a flight in", want["in"]), ("a flight out", want["out"]))
               if day not in dates]
    text = " ".join(f"{b.get('name') or ''} {b.get('notes') or ''}" for b in flights)
    gateway = _spellings(want.get("gateway") or [])
    return [
        Verdict("flight_anchors", not missing,
                f"flights in ({want['in']}) and out ({want['out']}) are on the site",
                f"missing {', '.join(missing)}; the site has {len(flights)} flight(s), "
                f"dated {sorted(d for d in dates if d) or 'none'}"),
        Verdict("gateway_in_anchors", any(_mentions(text, g) for g in gateway),
                f"the gateway ({gateway[0]}) is named on the flights",
                f"the gateway city ({gateway[0]}) is named on none of {len(flights)} flight(s) — the "
                f"flights should carry it, since it is not a stop"),
    ]


_CAR_RE = re.compile(r"rental car|car rental|\brent(?:ed)? a car\b|רכב", re.IGNORECASE)


def car_note(bookings: list) -> str:
    """What the site says about a rental car. REPORT ONLY: the owner calls the
    one car "usually not mandatory", so neither presence nor absence is a verdict."""
    found = [b for b in bookings
             if str(b.get("type") or "") == "car"
             or _CAR_RE.search(f"{b.get('name') or ''} {b.get('notes') or ''}")]
    if not found:
        return "rental car: none recorded on the site (optional, not a failure)"
    return "rental car: " + "; ".join(str(b.get("name") or b.get("type")) for b in found) + " (optional, reported only)"


_ROOMS_RE = re.compile(r"\b(?:2|two)\s+rooms?\b|שני\s+חדרים|2\s+חדרים|שתי\s+יחידות", re.IGNORECASE)


def rooms_verdict(config: dict, bookings: list) -> Verdict:
    """"Two rooms" survives somewhere a traveller can read it. Where is not
    decided — no field on a stop holds a room count — so anywhere on the config
    or in a booking counts."""
    text = json.dumps(config.get("phases") or [], ensure_ascii=False) + json.dumps(bookings, ensure_ascii=False)
    return Verdict("rooms_visible", _ROOMS_RE.search(text) is not None,
                   "the two rooms are visible on the site",
                   "the organizer said one hotel, two rooms; 'two rooms' is on no stop and in no booking")


def trip_type_flagged(config: "dict | None", words: str) -> bool:
    """The companion was told the trip type is an open question: the config's
    agent block carries a standing instruction marked `open_question:
    "trip_type"` that quotes the organizer's words in both languages."""
    agent = (config or {}).get("agent")
    if not isinstance(agent, dict):
        return False
    for ins in agent.get("standing_instructions") or ():
        if not isinstance(ins, dict) or ins.get("open_question") != "trip_type":
            continue
        text = ins.get("text") if isinstance(ins.get("text"), dict) else {}
        if words and all(words in str(text.get(lang) or "") for lang in ("en", "he")):
            return True
    return False


def trip_type_verdict(intake: dict, want: str, config: "dict | None" = None) -> Verdict:
    """The trip type is the option, or, when the organizer's words matched no
    option, those words kept and flagged for the companion.

    Owner decision 2026-10-15: the trip type never blocks the build. Free text
    is no longer a failure; it is REPORTED, and the run still fails when the
    words did not reach the companion as an open question (a free-text trip
    type that is unflagged would be silently treated as settled). Any other
    recorded option than `want`, or nothing, still fails.
    """
    answer = (intake or {}).get("trip_type") or {}
    kind = answer.get("kind")
    if kind == "choice_other":
        words = str(answer.get("other_text") or "").strip()
        return Verdict(
            "trip_type", trip_type_flagged(config, words),
            f"trip_type left as the organizer's words {words!r}; flagged for the companion",
            f"trip_type was left as the organizer's words {words!r} but the config carries no "
            f"open-question instruction for the companion (agent.standing_instructions entry "
            f"with open_question=trip_type quoting those words), so it would be treated as settled",
            reported=True)
    if kind == "choice":
        recorded = f"option {answer.get('option_id')!r}"
    else:
        recorded = "nothing"
    return Verdict("trip_type", kind == "choice" and answer.get("option_id") == want,
                   f"trip_type is the {want!r} option",
                   f"trip_type was recorded as {recorded}, expected the {want!r} option")


def typed_choice_verdict(findings: "dict | None") -> Verdict:
    """The organizer typed its trip type in words and the interview understood it.

    `findings` is what the organizer wrote about itself (tools/auto-organizer.ts
    --findings). Absent is a failure: silence must not read as understood.
    """
    if findings is None:
        return Verdict("typed_choice_understood", False, "",
                       "the organizer wrote no findings file, so nobody knows whether its typed answer was understood")
    fallbacks = findings.get("typed_fallbacks") or []
    return Verdict(
        "typed_choice_understood", not fallbacks,
        "the typed trip type was understood without tapping the button",
        "; ".join(f"typed {f.get('question')!r} {f.get('tries')} time(s), the interview kept asking, "
                  "and the button had to be tapped" for f in fallbacks))


def site_shape_verdicts(config: dict, bookings: list, intake: dict, findings: "dict | None",
                        expect: dict) -> "list[Verdict]":
    out: "list[Verdict]" = []
    phases = config.get("phases") or []
    if "trip_type" in expect:
        out.append(trip_type_verdict(intake, expect["trip_type"], config))
    if "stops" in expect:
        out.append(stops_verdict(phases, expect["stops"]))
    if "not_stops" in expect:
        out.append(not_stops_verdict(phases, expect["not_stops"]))
    if "flight_anchors" in expect:
        out.extend(flight_verdicts(bookings, expect["flight_anchors"]))
    if expect.get("typed_choice_understood"):
        out.append(typed_choice_verdict(findings))
    if expect.get("rooms_visible"):
        out.append(rooms_verdict(config, bookings))
    return out


def _load_intake(ctx: dict) -> dict:
    """The confirmed intake, as the organizer's answers were recorded."""
    return json.loads(psql(
        f"SELECT data FROM control_plane.intake_versions "
        f"WHERE trip_id='{ctx['trip_id']}' ORDER BY version DESC LIMIT 1") or "{}")


def stage_own_content(ctx: dict) -> None:
    """The other half of stage_content, for a trip nobody here scripted.

    A fixture run knows what the answers were, so it asserts on them by name.
    A person's run cannot: the destination is theirs and this script is told
    nothing about it. So the expectation is READ BACK from the intake version
    they confirmed — immutable, written at confirm — and checked against the
    config the container is actually serving. That is the same property the
    fixture scenarios test (what was answered reached the site), asserted
    without anyone here having to know the trip.

    Their answers are their own: the passing lines say THAT a thing matched,
    never what it was. A failure prints the values, because a mismatch cannot
    be diagnosed without them.
    """
    stage("Content — what YOU confirmed reached the site")
    data = json.loads(psql(
        f"SELECT data FROM control_plane.intake_versions "
        f"WHERE trip_id='{ctx['trip_id']}' ORDER BY version DESC LIMIT 1") or "{}")
    check(bool(data), "the confirmed intake was read back", "no intake version to check the site against")

    config = ctx["config"]
    meta = config.get("meta") or {}
    phases = config.get("phases") or []
    blob = json.dumps(config, ensure_ascii=False).lower()

    destination = _answer_text(data.get("destination")).strip()
    check(bool(destination), "you answered a destination", "the intake has no destination answer")
    check(destination.lower() in blob, "your destination is on the site",
          f"the destination you confirmed ({destination!r}) appears nowhere in the site's config")

    # Both date questions are required now, so absent means an older intake —
    # skipped rather than failed, since the transformer then legitimately
    # derives dates instead of carrying them.
    departure = _answer_text(data.get("departure_date")).strip()
    returning = _answer_text(data.get("return_date")).strip()
    if departure and returning:
        check(str(meta.get("departure", "")).startswith(departure),
              "your departure date is the site's departure date",
              f"you confirmed {departure} and the site departs {meta.get('departure')!r}")
        check(meta.get("returnDate") == returning,
              "your return date is the site's return date",
              f"you confirmed {returning} and the site returns {meta.get('returnDate')!r}")
    else:
        note("no explicit dates in the intake — the site's dates are derived, nothing to compare")

    # Every stop named in the interview has to be findable on some phase. Phases
    # with the same name collapse into one (_derive_phases), so this asks for
    # presence, never for a count.
    # The places the organizer named per leg — "Tokyo Skytree", "TeamLab
    # Planets". The transformer files them as venues (`_planned_as_venues`), and
    # a place that reaches neither a venue nor a day item has been dropped
    # between the interview and the site. Carried into ctx for stage_served,
    # which asks the SITE for them rather than the file.
    planned = [str(place).strip()
               for raw in _structured_items(data, "phases") if isinstance(raw, dict)
               for place in (raw.get("planned") or []) if str(place).strip()]
    ctx["planned_places"] = planned
    for place in planned:
        check(place.lower() in json.dumps(phases, ensure_ascii=False).lower(),
              f"a place you named is on the site: {place}",
              f"{place!r} was named in the interview and is on no phase")

    named = [n for n in (_phase_name(raw) for raw in _structured_items(data, "phases")) if n]
    check(bool(phases), f"{len(phases)} phase(s) on the site", "the site has no phases")
    missing = [n for n in named if n.lower() not in json.dumps(phases, ensure_ascii=False).lower()]
    if named:
        check(not missing, f"every stop you named has a phase ({len(named)})",
              f"named in the interview and on no phase: {missing}")
    else:
        note("you named no separate stops — the single phase above is the whole trip")


def _answer_text(answer: object) -> str:
    """The display value of one intake answer — transformer._text_value, which
    lives in the worker image and is not importable from here."""
    if not isinstance(answer, dict):
        return ""
    kind = answer.get("kind")
    if kind == "choice":
        return str(answer.get("option_id") or "")
    if kind == "choice_other":
        return str(answer.get("other_text") or "")
    if kind == "text":
        return str(answer.get("text") or "")
    return ""


def _structured_items(data: dict, question_id: str) -> list:
    """A structured answer's array payload — transformer._structured_list."""
    answer = data.get(question_id)
    if not isinstance(answer, dict) or answer.get("kind") != "structured":
        return []
    payload = answer.get("data")
    return payload if isinstance(payload, list) else []


def _phase_name(raw: object) -> str:
    if not isinstance(raw, dict):
        return ""
    return str(raw.get("name") or raw.get("name_en") or "").strip()


def stage_served(ctx: dict) -> None:
    """What a traveller actually gets, asked for the way a traveller asks.

    Every content check before this one read `trip.config.json` — off the disk,
    then out of the container. Both can be perfect while the site shows nothing,
    and on 2026-09-12 they were: five phases with their dates and their places
    sat in the config of a trip whose itinerary rendered empty, and the run had
    called it green. So this logs in and reads what the site serves.
    """
    stage("The site serves it — logged in, the way a traveller reads it")
    ip, slug = ctx["ip"], ctx["slug"]
    env = read_site_file(ctx, ".env")
    password = next((l.split("=", 1)[1].strip() for l in env.splitlines() if l.startswith("SEED_PASSWORD=")), "")
    check(bool(password), "the site has a password to log in with",
          "no SEED_PASSWORD in the container's .env — nobody can log in to this trip at all")
    # One password PER TRIP since 2026-10-15, generated at bootstrap. What the
    # organizer is told (companion_intro, delivered in their private chat) has to
    # be the one this site accepts - the worker reads it back from the container
    # for exactly that reason - or the introduction hands out a login that fails.
    told = psql(
        f"SELECT companion_intro->>'login_password' FROM control_plane.trips WHERE id='{ctx['trip_id']}'") or ""
    check(told == password, "the password the organizer is told is the one the site accepts",
          "companion_intro.login_password differs from the container's SEED_PASSWORD "
          "(or is missing) - the organizer's introduction carries a login that will not work")

    username = next((p.get("username") for p in (ctx["config"].get("participants") or []) if p.get("username")), "")
    check(bool(username), f"a traveller to log in as ({username})", "the config has no participant with a username")

    def site(path: str, token: str = "") -> dict:
        out = subprocess.run(
            ["curl", "-s", "-m", "15", f"http://{ip}:8080{path}"]
            + (["-H", f"Authorization: Bearer {token}"] if token else []),
            capture_output=True, text=True,
        ).stdout
        try:
            return json.loads(out)
        except json.JSONDecodeError:
            raise Failed(f"{path} did not answer JSON: {out[:200]!r}")

    # Logged out, the config is refused — the reason a locked site and a broken
    # one look identical from outside, and worth asserting rather than assuming.
    check(site("/api/config").get("error") == "unauthorized",
          "logged out, the trip's data is refused", "the site served its config to nobody in particular")

    login = subprocess.run(
        ["curl", "-s", "-m", "15", "-X", "POST", f"http://{ip}:8080/api/auth/login",
         "-H", "Content-Type: application/json",
         "-d", json.dumps({"username": username, "password": password})],
        capture_output=True, text=True,
    ).stdout
    token = (json.loads(login or "{}") or {}).get("token", "")
    check(bool(token), f"'{username}' can log in with the trip password",
          f"login refused for '{username}' — the credentials the introduction hands out do not work")

    served = site("/api/config", token)
    phases = served.get("phases") or []
    check(len(phases) == len(ctx["config"].get("phases") or []),
          f"the site serves all {len(phases)} phase(s)",
          f"the container holds {len(ctx['config'].get('phases') or [])} phases and the site serves {len(phases)}")

    # THE THING THE PAGE IS MADE OF. A phase with neither a day plan nor a place
    # renders as an empty tab, which is what "the site has no data" looked like.
    #
    # Per phase this is a note, not a failure: an organizer who names Hakone as
    # a stop and nothing to do there yet has said something true, and a test
    # that refuses it would refuse every honest interview. A trip where NO
    # phase has anything is the regression — that is a site showing nothing.
    bare = [p.get("id") for p in phases if not (p.get("days") or p.get("venues"))]
    if bare:
        note(f"{len(bare)} phase(s) carry no plan and no places yet: {', '.join(str(b) for b in bare)}")
    # An empty trip is only a regression when something was NAMED. The places an
    # organizer gave are checked one by one below, so a named place that fails to
    # reach the site still fails the run. A trip where nothing was named — the
    # `manual` scenario types stops and dates and no attractions — renders empty
    # because it IS empty, and failing it made a correct result permanently red.
    # Filling it is the companion's job, and only with approval (Dror,
    # 2026-09-13): it offers a draft and writes nothing until someone says yes.
    if ctx.get("planned_places"):
        check(any(p.get("days") or p.get("venues") for p in phases),
              "the phases have something on them — a day plan or the places they are planned around",
              "every phase the site serves is empty: the trip renders as nothing at all")
    elif not any(p.get("days") or p.get("venues") for p in phases):
        note("nothing was named, so nothing is served — the companion offers a draft, and writes only on approval")

    blob = json.dumps(served, ensure_ascii=False).lower()
    for place in ctx.get("planned_places", []):
        # Same shape as expect_planned: a string, or several spellings of one
        # place. Any of them answers "is it served" — see stage_content.
        spellings = [place] if isinstance(place, str) else list(place)
        check(any(s.lower() in blob for s in spellings),
              f"the site serves a place you named: {spellings[0]}",
              f"{spellings[0]!r} was in the interview, is not in what the site "
              f"serves (tried: {spellings})")

    itinerary = site("/api/itinerary/active", token)
    check("days" in itinerary or "items" in itinerary,
          "the living itinerary answers for a signed-in traveller",
          f"/api/itinerary/active returned {str(itinerary)[:120]}")


# ── The trip-mcp bridge on macOS (Local Network grant) ───────────────────────
#
# CLAUDE.md, "A Mac-provisioned companion that cannot read its own trip": the
# worker wires the bridge over SSH, and macOS grants Local Network access per
# responsible process, so that bridge serves MCP on loopback and fails every
# call through to the trip's LAN address with EHOSTUNREACH. A process launched
# from THIS run's own context has the grant, so on a Mac the run restarts the
# bridge itself — with the deploy wrapper's documented command — and then asks
# the bridge's /health whether it can reach its trip. Anywhere else the
# provisioner's own check (companion-install-host.sh) already did that.

def bridge_restart_command(system: str, deploy_root: Path, slug: str, repo: Path) -> "dict | None":
    """The command that restarts this trip's bridge from the run's own process,
    or None when this is not macOS. Pure: it decides, it does not run."""
    if system != "Darwin":
        return None
    trip_dir = deploy_root / "trips" / slug
    return {"argv": [str(deploy_root / "setup-mcp.sh"), "--restart-only", "--trip-dir", str(trip_dir)],
            "env": {"REPO_ROOT": str(repo)}, "trip_dir": trip_dir}


def _env_file_value(path: Path, key: str) -> str:
    try:
        lines = path.read_text().splitlines()
    except OSError:
        return ""
    for line in lines:
        if line.startswith(f"{key}="):
            return line.split("=", 1)[1].strip().strip('"').strip("\r")
    return ""


def bridge_health(port: str, key: str, run=subprocess.run) -> "tuple[bool, str]":
    """Ask the bridge's /health whether it can reach its trip. The key goes to
    curl on STDIN (`--config -`), never on the command line where `ps` shows it."""
    config = (f'url = "http://127.0.0.1:{port}/health"\nheader = "X-API-Key: {key}"\n'
              "silent\nshow-error\nmax-time = 15\n")
    body = run(["curl", "--config", "-"], input=config, capture_output=True, text=True).stdout or ""
    try:
        parsed = json.loads(body)
    except json.JSONDecodeError:
        return False, body.strip()[:200] or "no answer from the bridge"
    return (isinstance(parsed, dict) and parsed.get("ok") is True), body.strip()[:200]


def stage_bridge_reach(ctx: dict, system: "str | None" = None, run=subprocess.run, sleep=time.sleep,
                       deploy_root: "Path | None" = None, repo: "Path | None" = None) -> bool:
    """On macOS, restart the trip's bridge from this process and assert that it
    can reach the trip. Returns whether it ran (False off macOS, doing nothing)."""
    if ctx.get("placement") == PLACEMENT_VM_CONTAINER:
        # A container trip is on the shared bridge, which is its own service: there is no per-trip bridge to
        # restart from here, and the site-to-bridge check the worker recorded is what proves the reach.
        return False
    plan = bridge_restart_command(platform.system() if system is None else system, deploy_root or DEPLOY_ROOT,
                                  str(ctx["slug"]), repo or REPO)
    if plan is None:
        return False
    stage("The bridge — restarted from this process, so it holds the Local Network grant (macOS)")
    trip_dir: Path = plan["trip_dir"]
    key = _env_file_value(trip_dir / "mcp" / ".env", "MCP_API_KEY")
    check(bool(key), "the bridge has an MCP key beside the trip",
          f"no MCP_API_KEY in {trip_dir}/mcp/.env — the provisioner never wired this trip's bridge")
    log = Path(tempfile.mkdtemp(prefix="kinerary-e2e-bridge-")) / "setup-mcp.log"
    with open(log, "w") as out:
        result = run(plan["argv"], env={**os.environ, **plan["env"]}, stdin=subprocess.DEVNULL,
                     stdout=out, stderr=subprocess.STDOUT, timeout=180)
    tail = log.read_text()[-400:].replace(key, "***")
    shutil.rmtree(log.parent, ignore_errors=True)
    check(result.returncode == 0, "setup-mcp.sh --restart-only restarted the bridge",
          f"setup-mcp.sh --restart-only failed:\n{tail}")
    port = _env_file_value(trip_dir / "mcp" / ".env", "MCP_PORT") or (str(3000 + int(ctx["vmid"])) if ctx.get("vmid") else "")
    healthy, body = False, ""
    for _ in range(5):
        healthy, body = bridge_health(port, key, run=run)
        if healthy:
            break
        sleep(2)
    check(healthy, f"the bridge on :{port} reaches the trip site (/health ok)",
          f"the bridge on :{port} cannot reach the trip even when restarted from this process "
          f"— /health said: {body.replace(key, '***')}")
    return True


def relay_log_lines() -> "list[str] | None":
    """The relay's log, one entry per line: `docker logs` of KINERARY_RELAY_CONTAINER (the VM's compose service),
    else the file scripts/relay-restart.sh writes (RELAY_LOG, /tmp/relay.log). None when it cannot be read."""
    container = os.environ.get("KINERARY_RELAY_CONTAINER")
    if container:
        result = subprocess.run(["docker", "logs", container], capture_output=True, text=True, errors="replace")
        if result.returncode != 0:
            return None
        return (result.stdout + result.stderr).splitlines()
    try:
        return Path(os.environ.get("RELAY_LOG") or "/tmp/relay.log").read_text(errors="replace").splitlines()
    except OSError:
        return None


def gateway_connected_since(lines: "list[str]", mark: int, gateway_id: str) -> bool:
    """Did the relay accept a gateway key for exactly `gateway_id` after line `mark`? The relay logs
    `relay.gateway_authenticated` when a bearer token verifies and `relay.gateway_connected` once the socket is up;
    a key the relay refuses (HTTP 401) logs neither. The log has no timestamps, so a run's start is a line count; a
    log shorter than the mark was restarted since, and all of it is newer."""
    if mark > len(lines):
        mark = 0
    for raw in lines[mark:]:
        start = raw.find("{")
        if start < 0:
            continue
        try:
            event = json.loads(raw[start:])
        except ValueError:
            continue
        if (isinstance(event, dict) and event.get("gateway_id") == gateway_id
                and event.get("event") in ("relay.gateway_authenticated", "relay.gateway_connected")):
            return True
    return False


def stage_companion(ctx: dict) -> None:
    stage("The companion — installed, rendered, running, routable")
    slug = ctx["slug"]
    profile = "".join(ch for ch in slug if ch.isalnum())
    home = HERMES_HOME / "profiles" / profile
    check(home.is_dir(), f"profile directory exists ({profile})", f"no profile at {home}")

    # A BARE `hermes profile create` skeleton is a directory too. The installer
    # could not tell the difference and reported success on an empty shell four
    # times, so this asks for the parts only a RENDERED companion has.
    for part in ("SOUL.md", "config.yaml", "profile.yaml"):
        check((home / part).is_file(), f"rendered: {part}",
              f"{part} missing — this is a skeleton, not a companion")
    soul = (home / "SOUL.md").read_text()
    check("trip companion for" in soul, "SOUL is this trip's, not stock Hermes boilerplate",
          "SOUL.md is the default Hermes persona — the profile was never rendered")

    # launchd runs `--profile X gateway run`; an s6 slot in the VM's Hermes
    # container runs `-p X gateway run`, visible to the host's pgrep.
    running = subprocess.run(["pgrep", "-f", f"(-p|--profile) {profile} gateway run"],
                             capture_output=True).returncode == 0
    check(running, "companion gateway is running", "the companion's gateway is not running")

    # Identity, not just connectivity. `socketsFor()` looks a gateway up BY
    # PROFILE NAME, so a gateway enrolled under any other id can only ever be
    # the fallback — which is how the interviewer ended up answering messages
    # meant for the companion.
    env = (home / ".env").read_text() if (home / ".env").is_file() else ""
    check(f"GATEWAY_RELAY_ID={profile}" in env,
          f"enrolled with the relay as '{profile}' (exact routing)",
          f"GATEWAY_RELAY_ID is not '{profile}' — messages will fall back to the interviewer")

    bound = psql(
        f"SELECT hermes_profile FROM control_plane.telegram_chat_bindings "
        f"WHERE trip_id='{ctx['trip_id']}' AND closed_at IS NULL LIMIT 1")
    check(bound == profile, f"chat bound to {profile}",
          f"no open binding for this trip (got {bound!r})")

    # Enrolled and running is not connected. A relay in `derived` mode answers 401 to a key it does not derive, and
    # the companion then sits up and unreachable (2026-11-28). Here, while the trip exists and before any teardown
    # (this stage is the last the run does with the companion before it is torn down): the relay accepted THIS id's
    # key after this run began. Which relay Telegram is pointed at does not matter; the gateway socket is the same.
    mark = ctx.get("relay_log_mark")
    if mark is None or relay_log_lines() is None:
        message = ("the relay's log cannot be read here (set KINERARY_RELAY_CONTAINER, or RELAY_LOG to its file): "
                   "that the companion CONNECTED to the relay is NOT verified")
        # Quiet only where the log has no fixed home (a Mac relay someone started by hand). On the VM, or wherever a
        # relay container is named, an unreadable log is exactly how this hid, so it fails the run.
        if os.environ.get("KINERARY_RELAY_CONTAINER") or not MAC_STACK:
            raise Failed(message)
        note(message)
        return

    def connected() -> bool:
        lines = relay_log_lines()
        return lines is not None and gateway_connected_since(lines, mark, profile)

    try:
        wait_for(f"the relay to accept {profile}'s key", connected, timeout=120, interval=5)
    except Failed:
        raise Failed(f"the relay never accepted a key for gateway '{profile}': the companion is enrolled and running "
                     "but NOT connected (a relay in derived mode answers 401 to a key it does not derive — check "
                     "GATEWAY_RELAY_SECRET in the profile's .env against relay.gateway_key_mode)") from None
    ok(f"the relay accepted {profile}'s key (relay.gateway_authenticated)")


def stage_mcp(ctx: dict) -> None:
    stage("MCP — the companion can actually read the trip")
    slug = ctx["slug"]
    profile = "".join(ch for ch in slug if ch.isalnum())
    home = HERMES_HOME / "profiles" / profile
    cfg = (home / "config.yaml").read_text() if (home / "config.yaml").is_file() else ""
    check("trip-mcp" in cfg, "trip-mcp registered in the profile",
          "no trip-mcp entry — setup-mcp.sh never completed")
    # `hermes mcp add` saves the entry DISABLED when its probe fails, which it
    # always does (Hermes speaks Streamable HTTP, mcp.js speaks SSE). The patch
    # that enables it is the step that died on a missing PyYAML, silently.
    check("disabled: true" not in cfg.replace(" ", ""),
          "the entry is enabled, not saved-and-disabled",
          "trip-mcp is present but DISABLED — the SSE transport patch did not run")

    out = subprocess.run(
        [*hermes_cli(), "--profile", profile, "mcp", "test", "trip-mcp"],
        capture_output=True, text=True, timeout=300,
    )
    blob = out.stdout + out.stderr
    check("get_phase_plan" in blob or "get_bookings" in blob,
          "trip-mcp answers and exposes the trip tools",
          f"`hermes mcp test trip-mcp` did not list trip tools:\n{blob[-400:]}")


def site_login(ctx: dict) -> "tuple[str, str]":
    """A traveller's own session on the trip site: (base url, bearer token).

    The same door stage_served uses — the trip's own password out of the
    container's own .env, and a participant from the trip's config.
    """
    base = f"http://{ctx['ip']}:8080"
    env = read_site_file(ctx, ".env")
    password = next((l.split("=", 1)[1].strip() for l in env.splitlines() if l.startswith("SEED_PASSWORD=")), "")
    username = next((p.get("username") for p in (ctx["config"].get("participants") or []) if p.get("username")), "")
    login = subprocess.run(
        ["curl", "-s", "-m", "15", "-X", "POST", f"{base}/api/auth/login",
         "-H", "Content-Type: application/json",
         "-d", json.dumps({"username": username, "password": password})],
        capture_output=True, text=True,
    ).stdout
    token = (json.loads(login or "{}") or {}).get("token", "")
    check(bool(token), f"signed in to the site as '{username}'", f"could not sign in as '{username}'")
    return base, token


def _confirmation_digests(base: str, token: str) -> dict:
    """sha256 → booking name, for every booking whose confirmation the site serves."""
    import hashlib
    bookings = json.loads(subprocess.run(
        ["curl", "-s", "-m", "15", f"{base}/api/bookings", "-H", f"Authorization: Bearer {token}"],
        capture_output=True, text=True).stdout or "[]")
    digests: dict[str, str] = {}
    for booking in bookings:
        name = booking.get("conf_file")
        if not name:
            continue
        blob = subprocess.run(
            ["curl", "-s", "-m", "30", f"{base}/api/bookings/confirmation/{urllib.parse.quote(name)}",
             "-H", f"Authorization: Bearer {token}"],
            capture_output=True).stdout
        digests[hashlib.sha256(blob).hexdigest()] = booking.get("name") or name
    return digests


def stage_documents(ctx: dict, auto: "Auto", work: Path) -> None:
    """A booking PDF sent on Telegram ends up on the trip site.

    Two ways, because they fail differently. In a PRIVATE chat every message is
    for the assistant. In a GROUP a file with no caption addresses nobody, and
    until 2026-09-17 it was dropped before the assistant saw it — the case a
    real organizer hit with his trip's itinerary.

    What is asserted is the site, not the chat: a booking whose confirmation a
    signed-in traveller can download, byte for byte the PDF that was sent.
    """
    stage("Files sent on Telegram — a booking PDF from a private chat, and from the group")
    sys.path.insert(0, str(REPO / "control-plane/api/test/fixtures"))
    from make_documents import write_pdf  # type: ignore[import-not-found]

    assistant = psql(
        f"SELECT companion_intro->>'assistant_name' FROM control_plane.trips WHERE id='{ctx['trip_id']}'") or ""
    check(bool(assistant), f"the trip's assistant has a name ({assistant})",
          "no assistant name on the trip — nothing to address in a group")

    dm = ctx["chat"]
    group = f"-100{secrets.randbelow(10**10):010d}"
    marks = {"dm": f"DM-{secrets.token_hex(3).upper()}", "group": f"GRP-{secrets.token_hex(3).upper()}"}

    # A real confirmation, not a token: the companion is told to match a
    # document to the itinerary item it belongs to and never to invent a
    # booking, so a PDF with no hotel and no dates is correctly refused — it
    # asks for them instead, and the run times out on a question. Each phase
    # of the trip gets its own, with that phase's dates.
    phases = [p for p in (ctx["config"].get("phases") or []) if (p.get("dates") or {}).get("start")]
    stays = {
        "dm": ("Hotel Baixa House", phases[0] if phases else {}),
        "group": ("Torel Avantgarde", phases[-1] if len(phases) > 1 else (phases[0] if phases else {})),
    }
    pdfs = {}
    for where, mark in marks.items():
        hotel, phase = stays[where]
        dates = phase.get("dates") or {}
        path = work / f"confirmation-{where}.pdf"
        write_pdf(path, [
            f"{hotel} - booking confirmation",
            f"Confirmation number: {mark}",
            "Guest: Noa Cohen   Guests: 4",
            f"City: {(phase.get('title') or {}).get('en') or phase.get('id') or 'Lisbon'}",
            f"Check-in: {dates.get('start', '')}    Check-out: {dates.get('end', '')}",
            "Room: Family room, breakfast included",
        ])
        pdfs[where] = path
    note(f"confirmations: {stays['dm'][0]} ({marks['dm']}), {stays['group'][0]} ({marks['group']})")

    def approve_until(what: str, chat: str, deadline_minutes: int, done, since: int) -> None:
        """Answer whatever the companion asks until the site shows the file.

        It asks before it writes — that is the rule in its SOUL — so a run that
        never answers proves nothing. Anything it says gets the same yes.

        `since` is where the chat stood before the document went in, so the
        first thing answered is a reply to THAT document. Starting from 0 would
        answer the welcome the router pinned, send the approval before the
        companion had asked anything, and let a run that never demonstrated
        "it asks before it writes" pass as if it had.
        """
        seen, deadline = since, time.time() + deadline_minutes * 60
        while time.time() < deadline:
            time.sleep(15)
            if done():
                ok(f"{what}: the file is on the site")
                return
            fresh = [m for m in auto.said(chat, seen) if m["kind"] == "send"]
            if fresh:
                seen = max(m["seq"] for m in fresh)
                note(f"{what}: {fresh[-1]['text'][:110]}")
                auto.say(chat, "Yes, go ahead — I approve.", from_id=dm if chat != dm else None)
        raise Failed(f"{what}: the PDF never reached the site (waited {deadline_minutes} min)")

    base, token = site_login(ctx)
    before = _confirmation_digests(base, token)

    def landed(where: str):
        import hashlib
        digest = hashlib.sha256(pdfs[where].read_bytes()).hexdigest()
        return lambda: digest in _confirmation_digests(base, token) and digest not in before

    # ── A private chat: the file and what to do with it, in one message ──────
    since_dm = auto.seq_now(dm)
    auto.send_document(dm, pdfs["dm"], caption=(
        f"{assistant}, here is our hotel confirmation. Please add the booking to the trip "
        "and attach this PDF to it."))
    approve_until("private chat", dm, 12, landed("dm"), since_dm)

    # ── The family group: bind it, then the file, then the instruction ───────
    seq_before = auto.seq_now(dm)
    auto.say(dm, "/group")
    token_line = ""
    for _ in range(20):
        time.sleep(3)
        for message in auto.said(dm, seq_before):
            if "KIN-" in message["text"]:
                token_line = message["text"].strip().splitlines()[-1].strip()
        if token_line:
            break
    check(bool(token_line), "the organizer was given a line to post in the group",
          "no group-binding token came back from /group")

    auto.join_group(group, dm)
    time.sleep(2)
    auto.say(group, token_line, from_id=dm)
    bound = wait_for("the group to be bound to this trip",
                     lambda: psql(f"SELECT 1 FROM control_plane.telegram_chat_bindings "
                                  f"WHERE trip_id='{ctx['trip_id']}' AND chat_id='{group}' AND closed_at IS NULL") == "1",
                     timeout=120, interval=5)
    check(bool(bound), "the family group is bound to the trip", "the group never bound")

    # The live case: a file with no caption, then — separately — the ask.
    since_group = auto.seq_now(group)   # the binding reply and the pinned welcome are behind us
    auto.send_document(group, pdfs["group"], from_id=dm)
    time.sleep(5)
    auto.say(group, (f"{assistant}, please add this hotel booking to the trip and attach "
                     "the confirmation I just sent."), from_id=dm)
    approve_until("family group", group, 12, landed("group"), since_group)


# ── Changing the trip through the companion (the `star` scenario) ────────────

#: Said to the companion whenever it asks for permission. Both languages: the
#: organizer writes Hebrew, and the companion's own rule is to ask before it writes.
APPROVAL = "כן, בבקשה תמשיך, אני מאשר. Yes, go ahead — I approve."

_CHECK_IN_RE = re.compile(r"check[\s\-]*in\b|צ[׳'’`]?ק[\s\-]*אין|כניסה למלון|הגעה למלון", re.IGNORECASE)
_CHECK_OUT_RE = re.compile(r"check[\s\-]*out\b|צ[׳'’`]?ק[\s\-]*(?:אאוט|אוט)|עזיבת המלון|יציאה מהמלון", re.IGNORECASE)


def asks_permission(text: str) -> bool:
    """Whether the companion's message is a question (and so waits for a yes)."""
    return "?" in text


def converse(auto, chat: str, text: str, *, quiet_seconds: int = 90, max_minutes: int = 10,
             max_approvals: int = 3, poll: int = 10, sleep=time.sleep, clock=time.time) -> dict:
    """Say `text` to the companion and stay until it has gone quiet.

    A question is answered with an approval — the companion asks before it
    writes — but at most `max_approvals` times, so two chatty parties cannot
    keep each other going. The chat has gone quiet when it has said something
    and then nothing for `quiet_seconds`. No reply at all within `max_minutes`
    is returned as `timed_out` with no replies: the caller decides, and a
    companion that never answered must not read as one that had nothing to add.

    Everything is measured from the chat's position BEFORE the message, so
    history (the welcome, earlier turns) is never mistaken for an answer.
    """
    seen = auto.seq_now(chat)
    auto.say(chat, text)
    started = clock()
    deadline = started + max_minutes * 60
    last_activity = started
    replies: list[str] = []
    approvals = 0
    while clock() < deadline:
        sleep(poll)
        new = auto.said(chat, seen)
        fresh = [m for m in new if m["kind"] == "send"]
        if new:
            seen = max(m["seq"] for m in new)
        if fresh:
            replies.extend(m["text"] for m in fresh)
            last_activity = clock()
            if approvals < max_approvals and asks_permission(fresh[-1]["text"]):
                approvals += 1
                auto.say(chat, APPROVAL)
        elif replies and clock() - last_activity >= quiet_seconds:
            return {"replies": replies, "approvals": approvals, "timed_out": False}
    return {"replies": replies, "approvals": approvals, "timed_out": True}


def hotel_booking_verdict(bookings: list, hotel: dict) -> Verdict:
    """A hotel booking for this hotel with both its dates is on the site."""
    needle = hotel["name"].casefold()
    rows = [b for b in bookings if str(b.get("type") or "") == "hotel"]
    named = [b for b in rows if needle in f"{b.get('name') or ''} {b.get('notes') or ''}".casefold()]
    exact = [b for b in named if str(b.get("date_from") or "")[:10] == hotel["check_in"]
             and str(b.get("date_to") or "")[:10] == hotel["check_out"]]
    seen = "; ".join(f"{b.get('name')} {b.get('date_from')}..{b.get('date_to')}" for b in rows) or "no hotel bookings"
    return Verdict("hotel_booking_recorded", bool(exact),
                   f"the hotel booking is on the site ({hotel['name']}, {hotel['check_in']}..{hotel['check_out']})",
                   f"no hotel booking for {hotel['name']} dated {hotel['check_in']}..{hotel['check_out']} "
                   f"(the site has: {seen})")


def stop_accommodation_verdict(phases: list, hotel: dict) -> Verdict:
    """The stop itself names the hotel — what a traveller sees on the Journey tab."""
    needle = hotel["name"].casefold()
    held = [(p.get("accommodation") or {}) for p in phases]
    return Verdict("base_stop_accommodation",
                   any(needle in f"{a.get('name') or ''} {a.get('name_en') or ''}".casefold() for a in held),
                   f"the base stop's accommodation is {hotel['name']}",
                   f"the base stop's accommodation is "
                   f"{[a['name'] for a in held if a.get('name')] or 'absent'}, not {hotel['name']}")


def plan_item_verdict(items: list, day: str, kind: str) -> Verdict:
    """The plan has a check-in (kind "in") or check-out (kind "out") item on `day`."""
    pattern = _CHECK_IN_RE if kind == "in" else _CHECK_OUT_RE
    name = "checkin_plan_item" if kind == "in" else "checkout_plan_item"
    word = "check-in" if kind == "in" else "check-out"
    on_day = [i for i in items if str(i.get("date") or "")[:10] == day]
    hit = [i for i in on_day if pattern.search(f"{i.get('text_en') or ''} {i.get('text_he') or ''}")]
    return Verdict(name, bool(hit), f"the plan has a {word} item on {day}",
                   f"the plan has no {word} item on {day} ({len(on_day)} item(s) that day, "
                   f"{len(items)} in the plan)")


def _item_text(item: dict) -> str:
    return f"{item.get('text_en') or ''} {item.get('text_he') or ''}"


def day_plan_verdict(items: list, day: str, places: list, name: str = "day_plan_applied") -> Verdict:
    """`day` of the ACTIVE itinerary has an item naming every place in `places`.

    `items` are GET /api/itinerary/active's `items`; each entry of `places` is
    one place's spellings (Latin and Hebrew), and either names it. A place found
    only on another day is reported as such: the companion planned it, on the
    wrong day, which is a different defect from not planning it.
    """
    on_day = [i for i in items if str(i.get("date") or "")[:10] == day]
    missing, elsewhere = [], []
    for place in places:
        spellings = _spellings(place)
        if any(_mentions(_item_text(i), s) for i in on_day for s in spellings):
            continue
        missing.append(spellings[0])
        days = sorted({str(i.get("date") or "(undated)")[:10] for i in items
                       if any(_mentions(_item_text(i), s) for s in spellings)})
        if days:
            elsewhere.append(f"{spellings[0]} is planned on {', '.join(days)}")
    first = [_spellings(p)[0] for p in places]
    if not missing:
        return Verdict(name, True, f"{day} has plan items for {' and '.join(first)} ({len(on_day)} item(s) that day)",
                       "")
    detail = f"{day} has no plan item naming {' or '.join(missing)} ({len(on_day)} item(s) that day, " \
             f"{len(items)} in the plan)"
    if elsewhere:
        detail += "; wrong day: " + "; ".join(elsewhere)
    return Verdict(name, False, "", detail)


def _checkin_out_keys(plan: list) -> "set[tuple]":
    return {(str(i.get("date") or "")[:10], i.get("text_en") or "", i.get("text_he") or "")
            for i in plan if _CHECK_IN_RE.search(_item_text(i)) or _CHECK_OUT_RE.search(_item_text(i))}


def checkin_out_kept_verdict(before: list, after: list) -> Verdict:
    """Planning a day must not take away the hotel's check-in / check-out items
    that were on the plan before it. Compared to the plan just BEFORE the day
    plan, not to the booking's dates: the change of stops legitimately moves the
    check-out, and that is not this step's doing."""
    was, now = _checkin_out_keys(before), _checkin_out_keys(after)
    lost = sorted(was - now)
    return Verdict("checkin_checkout_kept", bool(was) and not lost,
                   f"the day plan left the {len(was)} check-in/check-out item(s) as they were",
                   "there were no check-in/check-out items to keep" if not was else
                   "the day plan removed or changed check-in/check-out item(s): "
                   + "; ".join(f"{d} {en or he}" for d, en, he in lost))


def days_verdict(config: dict, start: str, end: str, name: str = "days_covered") -> Verdict:
    """Every day from `start` to `end` is on some stop."""
    if not (start and end):
        return Verdict(name, False, "", "no trip dates to check coverage against")
    covered, missing = uncovered_days(config, start, end)
    return Verdict(name, not missing, f"every day of the trip is on the site ({len(covered)} days)",
                   f"{len(missing)} day(s) are on no stop at all"
                   + (f" ({missing[0]}..{missing[-1]})" if missing else ""))


def after_booking_verdicts(expect: dict, hotel: dict, config: dict, bookings: list, plan: list) -> "list[Verdict]":
    out = []
    if expect.get("hotel_booking_recorded"):
        out.append(hotel_booking_verdict(bookings, hotel))
    if expect.get("base_stop_accommodation"):
        out.append(stop_accommodation_verdict((config.get("phases") or [])[:1], hotel))
    if expect.get("checkin_plan_item"):
        out.append(plan_item_verdict(plan, hotel["check_in"], "in"))
    if expect.get("checkout_plan_item"):
        out.append(plan_item_verdict(plan, hotel["check_out"], "out"))
    return out


def after_change_verdicts(expect: dict, config: dict, start: str, end: str) -> "list[Verdict]":
    out = []
    if "stops_after_change" in expect:
        out.append(stops_verdict(config.get("phases") or [], expect["stops_after_change"], "stops_after_change"))
    if expect.get("days_covered") == "all":
        out.append(days_verdict(config, start, end))
    return out


def after_plan_verdicts(expect: dict, day_plan: dict, active_items: list,
                        plan_before: list, plan_after: list) -> "list[Verdict]":
    out = []
    if expect.get("day_plan_applied"):
        out.append(day_plan_verdict(active_items, day_plan["date"], day_plan["places"]))
    if expect.get("checkin_plan_item") or expect.get("checkout_plan_item"):
        out.append(checkin_out_kept_verdict(plan_before, plan_after))
    return out


def site_get(base: str, path: str, token: str):
    out = subprocess.run(["curl", "-s", "-m", "30", f"{base}{path}", "-H", f"Authorization: Bearer {token}"],
                         capture_output=True, text=True).stdout
    try:
        return json.loads(out)
    except json.JSONDecodeError:
        raise Failed(f"{path} did not answer JSON: {out[:200]!r}")


def served_state(base: str, token: str) -> "tuple[dict, list, list]":
    """What a signed-in traveller is served now: the config (stops, with their
    dates and accommodation), the bookings, and every phase's plan items."""
    config = site_get(base, "/api/config", token)
    if not isinstance(config, dict) or not config.get("phases"):
        raise Failed(f"/api/config served no phases: {str(config)[:160]}")
    bookings = site_get(base, "/api/bookings", token)
    plan: list = []
    for phase in config["phases"]:
        rows = site_get(base, f"/api/phases/{phase['id']}/plan", token)
        if isinstance(rows, list):
            plan.extend(rows)
    return config, bookings if isinstance(bookings, list) else [], plan


def stage_companion_changes(ctx: dict, auto: "Auto", spec: dict) -> None:
    """Tell the companion about a hotel booking, then a change of stops, then ask
    it to plan one day, and check the SITE followed — never the chat's words.

    Most of what the second half asks for cannot pass today: no companion tool
    or site route edits a stop's dates, boundaries or accommodation. Those are
    named deferrals in the scenario (make_documents.py), so this stage reports
    them as known gaps rather than failing, and keeps asserting them for the day
    they go green.
    """
    stage("The companion — a hotel booking, a change of stops, then a day plan, through chat")
    after = spec["after_companion"]
    hotel, expect = after["hotel"], after["expect"]
    chat = ctx["chat"]
    base, token = site_login(ctx)
    trip_start, trip_end = spec["departure_date"], spec["return_date"]

    def tell(what: str, message: str) -> None:
        result = converse(auto, chat, message)
        check(bool(result["replies"]), f"the companion answered the {what}",
              f"the companion never answered the {what} (waited 10 min)")
        note(f"{what}: {len(result['replies'])} reply(ies), {result['approvals']} approval(s) given; "
             f"last: {result['replies'][-1][:110]!r}")

    verdicts: "list[Verdict]" = []
    tell("hotel booking", after["booking_message"])
    config, bookings, plan = served_state(base, token)
    verdicts += after_booking_verdicts(expect, hotel, config, bookings, plan)

    tell("change of stops", after["change_message"])
    config, bookings, plan = served_state(base, token)
    verdicts += after_change_verdicts(expect, config, trip_start, trip_end)

    if "plan_message" in after:
        # The organizer asks for one day's plan. What is read back is the ACTIVE
        # itinerary — what the site renders — not the chat, and not only the
        # per-phase plan the hotel step read.
        plan_before = plan
        tell("day plan", after["plan_message"])
        _, _, plan_after = served_state(base, token)
        active = site_get(base, "/api/itinerary/active", token)
        if not isinstance(active, dict) or not isinstance(active.get("items"), list):
            raise Failed(f"/api/itinerary/active served no items: {str(active)[:160]}")
        verdicts += after_plan_verdicts(expect, after["day_plan"], active["items"], plan_before, plan_after)

    report_verdicts(verdicts, deferred_with_reasons(expect), ctx)


# ── The `gatecity` scenario: Dror's manual Sprint 8 test, with ticket PHOTOS ──
#
# docs/specs/sprint-8/e2e-photo-tickets-scenario.md. A trip made on the dashboard,
# a Hebrew interview, two tickets for one flight sent as an album of photos, a
# correction in words at the summary — then the finished trip is read back.
#
# Every check is its own Verdict, NAMED BY THE ISSUE IT PROTECTS, so a red run
# says which fix regressed. They are not deferred: several are red until the
# fixes land, and a red check is the point. All of them are printed, at the stage
# that can judge them and again in one scorecard at the end, before anything is
# raised; a stage that cannot run says so instead of hiding the rest.

#: What the opening to the organizer may be (#548, Dror's wording of 2026-11-13): ONE
#: message -- the greeting and the trip, then the short-questions-and-send-documents
#: paragraph (a returning account's note between them) -- with one button under it.
#: Four lines at most, and short; the old greeting was a page.
GREETING_MAX_LINES = 4
GREETING_MAX_CHARS = 700
#: The one button on the opening ("Let's start"; the same callback "I don't have one" uses).
DOCUMENT_OFFER_BUTTON = "c:nodoc"
_ISO_DATE_RE = re.compile(r"\b\d{4}-\d{2}-\d{2}\b")
_WELCOME_BACK_RE = re.compile(r"welcome back|ברוכים השבים|ברוך השב|ברוכה השבה", re.IGNORECASE)
_HEBREW_RE = re.compile(r"[֐-׿]")
#: The interview's "I'm building your trip site now" (intake-copy.ts intakeConfirmed /
#: intakeConfirmedNoName), the message sent once when the intake is confirmed (#543).
_CONFIRMATION_RE = re.compile(r"אני מקים לכם עכשיו את אתר הטיול|building your trip site now", re.IGNORECASE)
#: Questions a dashboard-created trip answers before the interview begins (#438).
SEEDED_QUESTIONS = ("destination", "departure_date", "return_date", "trip_type")


def _gatecity() -> dict:
    """The scenario's facts and the ticket drawing, from control-plane/api/tools/ticket_photos.py."""
    tools = str(REPO / "control-plane/api/tools")
    if tools not in sys.path:
        sys.path.insert(0, tools)
    import ticket_photos  # noqa: E402
    return ticket_photos  # type: ignore[return-value]


def _preview(text: str, limit: int = 110) -> str:
    one_line = " ⏎ ".join(line for line in text.splitlines() if line.strip())
    return one_line if len(one_line) <= limit else one_line[:limit] + "…"


def _sends(messages: list) -> list:
    return [m for m in messages if m.get("kind") == "send"]


def greeting_verdicts(messages: list, organizer: str, destination: str) -> "list[Verdict]":
    """The first message of a dashboard-seeded interview (#548, #546).

    Judged on shape, not on exact words — the copy is the product's to change:
    one short message, four lines at most, whose one button moves on to the first
    question (the document invitation is inside it, not a second message);
    the organizer and the destination in Hebrew, not as typed; no "welcome back"
    for a first trip and no ISO date.
    """
    sends = _sends(messages)
    if not sends:
        gone = "the organizer was sent nothing at all"
        return [Verdict(name, False, "", gone) for name in (
            "greeting_shape_548", "greeting_names_in_hebrew_546", "greeting_clean_548")]
    first = sends[0]
    text = str(first.get("text") or "")
    lines = [line for line in text.splitlines() if line.strip()]
    buttons = [b.get("data") for b in (first.get("buttons") or [])]
    one_button = buttons == [DOCUMENT_OFFER_BUTTON]
    # The old shape sent the offer as its own message; now nothing with that button follows the opening.
    offer_after = any(b.get("data") == DOCUMENT_OFFER_BUTTON
                      for m in sends[1:3] for b in (m.get("buttons") or []))
    shape_ok = (len(lines) <= GREETING_MAX_LINES and len(text) <= GREETING_MAX_CHARS
                and one_button and not offer_after)
    reasons = []
    if len(lines) > GREETING_MAX_LINES or len(text) > GREETING_MAX_CHARS:
        reasons.append(f"it is {len(lines)} line(s) and {len(text)} characters "
                       f"(at most {GREETING_MAX_LINES} and {GREETING_MAX_CHARS})")
    if not one_button:
        reasons.append(f"its buttons are {buttons}, not the one {DOCUMENT_OFFER_BUTTON} button")
    if offer_after:
        reasons.append("a separate document offer follows it")
    latin = [w for w in (organizer, destination) if re.search(re.escape(w), text, re.IGNORECASE)]
    hebrew = bool(_HEBREW_RE.search(text))
    stale = _WELCOME_BACK_RE.search(text) or _ISO_DATE_RE.search(text)
    return [
        Verdict("greeting_shape_548", shape_ok,
                f"the opening is one short message ({len(lines)} line(s), {len(text)} characters) "
                "with its one Let's-start button",
                "the opening is not one short message with one button: " + "; ".join(reasons)
                + f" — it reads {_preview(text)!r}"),
        Verdict("greeting_names_in_hebrew_546", hebrew and not latin,
                "the greeting names the organizer and the destination in Hebrew",
                ("the greeting has no Hebrew in it" if not hebrew else
                 f"the greeting says {', '.join(latin)} as typed, not in Hebrew (the native-name "
                 f"translation fell back to the English)") + f" — it reads {_preview(text)!r}"),
        Verdict("greeting_clean_548", not stale,
                "the greeting says nothing about welcoming them back, and prints no ISO date",
                f"the greeting says {stale.group(0)!r}" if stale else ""),
    ]


def duplicate_reply_verdict(messages: list, after_seq: "int | None") -> Verdict:
    """Nothing the bot said after the album was said twice (#543).

    "The reply for each ticket arrived twice". Judged as: no two messages after
    the album share text and buttons. A re-ask of a question the organizer has
    NOT answered would too, but the interview is not meant to repeat itself
    verbatim, and a stand-in that asks twice is the symptom.
    """
    name = "ticket_replies_once_543"
    if after_seq is None:
        return Verdict(name, False, "", "the organizer never reported where the album was sent — it did not get that far")
    window = [m for m in _sends(messages) if int(m.get("seq", 0)) > after_seq]
    if not window:
        return Verdict(name, False, "", "the bot said nothing at all after the album was sent")
    groups: "dict[tuple, list]" = {}
    for m in window:
        text = " ".join(str(m.get("text") or "").split())
        if len(text) < 20:
            continue
        key = (text, tuple((b.get("text"), b.get("data")) for b in (m.get("buttons") or [])))
        groups.setdefault(key, []).append(m)
    twice = [(key, ms) for key, ms in groups.items() if len(ms) > 1]
    if not twice:
        return Verdict(name, True, f"nothing the bot said after the album was said twice ({len(window)} message(s))", "")
    detail = "; ".join(f"{len(ms)}x {_preview(key[0], 70)!r} (seq {', '.join(str(m['seq']) for m in ms)})"
                       for key, ms in twice)
    return Verdict(name, False, "", f"the same message was sent more than once after the album: {detail}")


def confirmation_once_verdict(messages: list) -> Verdict:
    """Confirming the trip is answered once (#543)."""
    sent = [m for m in _sends(messages) if _CONFIRMATION_RE.search(str(m.get("text") or ""))]
    if len(sent) == 1:
        return Verdict("confirmation_once_543", True, "confirming the trip was answered once", "")
    if not sent:
        return Verdict("confirmation_once_543", False, "",
                       "no confirmation message ('I'm building your trip site now') reached the organizer")
    return Verdict("confirmation_once_543", False, "",
                   f"the confirmation was sent {len(sent)} times (seq {', '.join(str(m['seq']) for m in sent)})")


def seeded_not_reasked_verdict(findings: "dict | None") -> Verdict:
    """The dashboard's destination, dates and type were not asked again (#438)."""
    name = "seeded_values_not_reasked_438"
    if not isinstance(findings, dict) or "asked" not in findings:
        return Verdict(name, False, "", "the organizer reported no list of questions it was asked")
    reasked = [q for q in SEEDED_QUESTIONS if q in findings["asked"]]
    return Verdict(name, not reasked, "the interview did not ask for what the dashboard already held",
                   f"the interview asked again for {', '.join(reasked)}, which the dashboard trip already had")


def chat_verdicts(messages: list, findings: "dict | None", facts: dict) -> "list[Verdict]":
    after = (findings or {}).get("album_after_seq")
    return [
        *greeting_verdicts(messages, facts["organizer_name"], facts["destination"]),
        seeded_not_reasked_verdict(findings),
        duplicate_reply_verdict(messages, after if isinstance(after, int) else None),
        confirmation_once_verdict(messages),
    ]


def _flight_row(row: dict, flight: dict) -> bool:
    text = f"{row.get('name') or ''} {row.get('notes') or ''}"
    return re.search(re.escape(flight["number"]).replace(r"\ ", r"\s?"), text, re.IGNORECASE) is not None


def ticket_photo_verdicts(bookings: list, digest_by_file: dict, tickets: list) -> "list[Verdict]":
    """Each ticket's photo is stored and attached to the reservation it produced (#544).

    `tickets` are {ref, sha}: the booking reference printed on the photo and the
    sha256 of the bytes that were sent. `digest_by_file` is sha256 by `conf_file`
    name as the SITE serves it, so what is compared is what a traveller can
    download, byte for byte — not what a database says it holds.
    """
    out = []
    for ticket in tickets:
        ref, sha = ticket["ref"], ticket["sha"]
        name = f"photo_{ref}_attached_544"
        rows = [b for b in bookings if ref.lower() in json.dumps(b, ensure_ascii=False).lower()]
        if not rows:
            out.append(Verdict(name, False, "", f"no reservation carries {ref}; the site has {len(bookings)} booking(s)"))
            continue
        attached = [b.get("conf_file") for b in rows if b.get("conf_file")]
        if not attached:
            out.append(Verdict(name, False, "",
                               f"the reservation for {ref} exists but has no ticket attached "
                               "(the photo was read and not kept)"))
        elif any(digest_by_file.get(f) == sha for f in attached):
            out.append(Verdict(name, True, f"the reservation for {ref} carries its own photo, byte for byte", ""))
        else:
            out.append(Verdict(name, False, "",
                               f"the reservation for {ref} has {attached[0]!r} attached, which is not the photo "
                               "that was sent (or could not be downloaded)"))
    return out


def same_flight_verdicts(bookings: list, plan_items: list, flight: dict, tickets: list) -> "list[Verdict]":
    """One flight, booked twice: two Reservations rows told apart, one Plan entry (#549)."""
    rows = [b for b in bookings if _flight_row(b, flight)]
    out = [Verdict("flight_twice_on_reservations_549", len(rows) == 2,
                   f"{flight['number']} is on Reservations twice, once per booking",
                   f"{flight['number']} is on Reservations {len(rows)} time(s), not 2 "
                   f"(the site has {len(bookings)} booking(s))")]
    # Told apart the way Reservations tells them apart (#551; Dror, 2026-11-15, "keep the site as it is"):
    # each row carries its OWN booking reference and not the other's. The trip builder stores no passengers
    # on a reservation, so passengers are judged only when a row has some: then they must be its own.
    unclear = []
    for ticket in tickets:
        mine = next((r for r in rows if ticket["ref"].lower() in json.dumps(r, ensure_ascii=False).lower()), None)
        if mine is None:
            unclear.append(f"no {flight['number']} row carries {ticket['ref']}")
            continue
        text = json.dumps(mine, ensure_ascii=False).lower()
        other_refs = [t["ref"] for t in tickets if t is not ticket and t["ref"].lower() in text]
        shown = str(mine.get("passengers") or "")
        others = [s for t in tickets if t is not ticket for s in t["surnames"]]
        if other_refs:
            unclear.append(f"{ticket['ref']}'s row also carries the other booking's reference ({', '.join(other_refs)})")
        elif shown and not any(_mentions(shown, s) for s in ticket["surnames"]):
            unclear.append(f"{ticket['ref']}'s row names {shown!r}, not {ticket['surnames'][0]}")
        elif any(_mentions(shown, s) for s in others):
            unclear.append(f"{ticket['ref']}'s row also names the other booking's passengers ({shown!r})")
    out.append(Verdict("reservations_tell_bookings_apart_549", not unclear,
                       "each reservation row says which booking it is (its own reference)",
                       "the two rows cannot be told apart: " + "; ".join(unclear)))
    day = flight["date"]
    on_plan = [i for i in plan_items if str(i.get("date") or "")[:10] == day and _is_this_flight(_item_text(i), flight)]
    # What the Plan board shows, not the rows behind it: collapseSameFlight (trip-web/src/same-flight.ts)
    # draws one line for lines of one flight and day that read the same, and keeps differently worded
    # ones apart (one number can be two legs of a day).
    shown_lines = {re.sub(r"\s+", " ", str(i.get("text_en") or i.get("text_he") or "")).strip().lower() for i in on_plan}
    out.append(Verdict("flight_once_on_plan_549", len(shown_lines) == 1,
                       f"the plan shows {flight['number']} on {day} once",
                       f"the plan shows {flight['number']} on {day} {len(shown_lines)} time(s), not once "
                       f"({sum(1 for i in plan_items if str(i.get('date') or '')[:10] == day)} item(s) that day, "
                       f"{len(plan_items)} in the plan)"))
    return out


def _is_this_flight(text: str, flight: dict) -> bool:
    if re.search(re.escape(flight["number"]).replace(r"\ ", r"\s?"), text, re.IGNORECASE):
        return True
    airports = re.findall(r"\((\w{3})\)", f"{flight['from']} {flight['to']}")
    return bool(re.search(r"\bflight\b|טיסה", text, re.IGNORECASE)
                and any(re.search(rf"\b{a}\b", text) for a in airports))


def trip_dates_verdict(config: dict, start: str, end: str) -> Verdict:
    meta = config.get("meta") or {}
    got = (str(meta.get("departure") or "")[:10], str(meta.get("returnDate") or "")[:10])
    return Verdict("trip_dates_14_22_nov", got == (start, end),
                   f"the trip runs {start} to {end}, the return date as corrected at the summary",
                   f"the trip runs {got[0] or '(no departure)'} to {got[1] or '(no return)'}, not {start} to {end}")


def travellers_verdict(intake: dict, want: int) -> Verdict:
    """Both tickets' passengers reached the roster (#412)."""
    got = len(_structured_items(intake, "travelers"))
    return Verdict("travellers_from_both_tickets_412", got == want,
                   f"the roster holds all {want} passengers of the two tickets",
                   f"the roster holds {got} traveller(s), not {want}")


def gatecity_scorecard(verdicts: "list[Verdict]") -> str:
    """Every check, one line, in the order judged — what to read first on a red run."""
    lines = []
    for v in verdicts:
        lines.append(f"  {GREEN}✓{RESET} {v.name}" if v.passed else f"  {RED}✗{RESET} {v.name} — {v.bad}")
    failed = sum(1 for v in verdicts if not v.passed)
    lines.append(f"  {len(verdicts) - failed} of {len(verdicts)} checks pass" + (f", {failed} fail" if failed else ""))
    return "\n".join(lines)


# ── The dashboard half: sign up, give a name, make the trip, get the link ────

def portal_session(email: str, password: str) -> dict:
    """The cookies the dashboard holds after a sign-in, as a browser would keep them."""
    request = urllib.request.Request(
        API + "/v1/auth/email-password", method="POST",
        data=json.dumps({"email": email, "password": password}).encode(),
        headers={"content-type": "application/json"})
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            cookies = response.headers.get_all("Set-Cookie") or []
    except urllib.error.HTTPError as exc:
        raise Failed(f"dashboard sign-in -> {exc.code}: {exc.read().decode(errors='replace')[:200]}") from exc
    jar = {}
    for line in cookies:
        name, _, rest = line.partition("=")
        jar[name.strip()] = rest.split(";")[0]
    if not (jar.get("kit_session") and jar.get("kit_csrf")):
        raise Failed(f"dashboard sign-in set no session/CSRF cookies (got {sorted(jar)})")
    return jar


def portal_call(method: str, path: str, body: dict, jar: dict) -> dict:
    request = urllib.request.Request(
        API + path, method=method, data=json.dumps(body).encode() if method == "POST" else None,
        headers={"content-type": "application/json", "X-CSRF-Token": jar["kit_csrf"],
                 "Cookie": "; ".join(f"{k}={v}" for k, v in jar.items())})
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            raw = response.read().decode()
            return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as exc:
        raise Failed(f"{method} {path} -> {exc.code}: {exc.read().decode(errors='replace')[:200]}") from exc


def stage_dashboard_trip(ctx: dict) -> None:
    """What the owner did on the dashboard before opening Telegram.

    Signs in as the account signup just made (the e-mail sign-up needs a mailbox
    nobody here has; the account is the same kind), gives it a name, creates the
    trip with destination, dates and type — which is what seeds the interview
    (#438) — and asks for its interview link, the way the "Start interview"
    button does. The trip this builds is the NEW one, not signup's own.
    """
    stage("Dashboard — a name, a trip, and its interview link")
    facts = _gatecity().GATECITY
    jar = portal_session(ctx["email"], ctx["password"])
    ok("signed in to the dashboard")
    portal_call("POST", "/v1/account/name", {"displayName": facts["organizer_name"]}, jar)
    ok(f"the account is named {facts['organizer_name']!r}")
    trip = portal_call("POST", "/v1/trips", {
        "destination": facts["destination"], "tripType": facts["trip_type"],
        "startDate": facts["departure_date"], "endDate": facts["seed_return_date"],
    }, jar)
    trip_id = trip.get("id") or trip.get("tripId") or (trip.get("trip") or {}).get("id")
    check(bool(trip_id), f"trip created on the dashboard -> {trip_id}", f"POST /v1/trips returned no trip id: {str(trip)[:200]}")
    link = portal_call("POST", f"/v1/trips/{trip_id}/interview-link", {}, jar)
    start = urllib.parse.parse_qs(urllib.parse.urlparse(str(link.get("deepLink") or "")).query).get("start") or []
    check(bool(start), "the interview link carries a start token",
          f"the interview link has no token: {str(link)[:160]}")
    ctx["signup_trip_id"] = ctx["trip_id"]  # signup's own placeholder trip: never interviewed, never built
    ctx["trip_id"] = trip_id
    ctx["enrollment"] = {"token": start[0], "enrollmentId": link.get("enrollmentId")}


def stage_gatecity_chat(ctx: dict, auto: "Auto", settle: bool = True) -> None:
    """What the organizer was actually told, read off the stand-in's record of it.

    `settle` is False when the interview did not finish: nothing more is coming,
    so there is nothing to wait for."""
    stage("What the organizer was told — greeting, replies, confirmation")
    chat = ctx["chat"]
    findings = ctx.get("organizer_findings") or {}
    if settle:
        # The confirmation follows the last tap, and a duplicate follows its twin
        # within seconds; give both time to land before counting.
        wait_for_confirmation = time.time() + 120
        while time.time() < wait_for_confirmation:
            if any(_CONFIRMATION_RE.search(str(m.get("text") or "")) for m in _sends(auto.said(chat))):
                break
            time.sleep(5)
        time.sleep(25)
    verdicts = chat_verdicts(auto.said(chat), findings, _gatecity().GATECITY)
    ctx.setdefault("gatecity_verdicts", []).extend(verdicts)
    report_verdicts(verdicts, {}, ctx, raise_on_hard=False)


def _digests_by_file(base: str, token: str, bookings: list) -> dict:
    """sha256 of what the site serves for each booking's attached ticket, by file name."""
    import hashlib
    out = {}
    for booking in bookings:
        name = booking.get("conf_file")
        if not name or name in out:
            continue
        blob = subprocess.run(
            ["curl", "-s", "-m", "30", f"{base}/api/bookings/confirmation/{urllib.parse.quote(name)}",
             "-H", f"Authorization: Bearer {token}"], capture_output=True).stdout
        out[name] = hashlib.sha256(blob).hexdigest()
    return out


def stage_gatecity_site(ctx: dict) -> None:
    """The finished trip, read the way a traveller reads it: dates, reservations, plan."""
    stage("The trip — dates, reservations with their photos, the plan")
    facts = _gatecity().GATECITY
    base, token = site_login(ctx)
    config, bookings, _ = served_state(base, token)
    active = site_get(base, "/api/itinerary/active", token)
    items = active.get("items") if isinstance(active, dict) else None
    if not isinstance(items, list):
        raise Failed(f"/api/itinerary/active served no items: {str(active)[:160]}")
    tickets = [{"ref": t["ref"], "sha": ctx["ticket_shas"][t["ref"]], "surnames": t["surnames"]}
               for t in facts["tickets"]]
    verdicts = [
        trip_dates_verdict(config, facts["departure_date"], facts["return_date"]),
        travellers_verdict(ctx.get("intake") or _load_intake(ctx), facts["travellers"]),
        *ticket_photo_verdicts(bookings, _digests_by_file(base, token, bookings), tickets),
        *same_flight_verdicts(bookings, items, facts["flight"], tickets),
    ]
    ctx.setdefault("gatecity_verdicts", []).extend(verdicts)
    report_verdicts(verdicts, {}, ctx, raise_on_hard=False)


def finish_gatecity(ctx: dict) -> None:
    """Every check in one place, and the run fails if any did."""
    verdicts = ctx.get("gatecity_verdicts") or []
    print(f"\n{DIM}── scorecard: the Sprint 8 manual test, by issue ──{RESET}")
    print(gatecity_scorecard(verdicts))
    failed = [v for v in verdicts if not v.passed]
    if failed:
        raise Failed(f"{len(failed)} of {len(verdicts)} gatecity check(s) failed: " + ", ".join(v.name for v in failed))


def dry_run_gatecity() -> int:
    """Everything the scenario can prove without a stack: nothing is signed up, built or restarted.

    Draws the two tickets, starts the Telegram stand-in, sends them as an album,
    and reads them back the way the relay does — getUpdates, the last photo size,
    getFile, then the download — comparing every byte. If the stand-in could not
    carry the photos to the relay, no run against a stack could have worked.
    """
    import hashlib
    facts = _gatecity()
    work = Path(tempfile.mkdtemp(prefix="kinerary-e2e-dry-", dir="/tmp"))
    auto = Auto(work)
    try:
        stage("Dry run — the ticket photos, and the stand-in that carries them")
        paths = facts.build(work / "photos")
        sent = {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in paths}
        for p in paths:
            ok(f"drew {p.name}: {p.stat().st_size} bytes, sha256 {sent[p.name][:12]}…")
        auto.start()
        chat = "9000000000001"
        album = auto.control("album", {"chatId": chat, "languageCode": "he",
                                       "photos": [{"base64": base64.b64encode(p.read_bytes()).decode()} for p in paths]})
        ok(f"album sent: messages {album['messageIds']}, media_group_id {album['mediaGroupId']}")
        def bot(method: str, params: dict) -> dict:
            """A Bot API call as the relay makes it: POST, JSON, the token in the path."""
            call = urllib.request.Request(f"{auto.root}/bot0:dry/{method}", method="POST",
                                          data=json.dumps(params).encode(),
                                          headers={"content-type": "application/json"})
            return json.loads(urllib.request.urlopen(call, timeout=15).read())["result"]

        messages = [u["message"] for u in bot("getUpdates", {"offset": 0, "timeout": 0})]
        check(len(messages) == len(paths) and len({m.get("media_group_id") for m in messages}) == 1,
              f"getUpdates hands over {len(messages)} messages sharing one media_group_id, in one poll",
              f"expected {len(paths)} messages in one media group, got {messages!r}")
        for message, path in zip(messages, paths):
            largest = message["photo"][-1]
            info = bot("getFile", {"file_id": largest["file_id"]})
            with urllib.request.urlopen(f"{auto.root}/file/bot0:dry/{info['file_path']}") as download:
                body, mime = download.read(), download.headers.get("content-type")
            check(hashlib.sha256(body).hexdigest() == sent[path.name] and mime == "image/jpeg",
                  f"{path.name} comes back through getFile byte for byte ({mime})",
                  f"{path.name} came back different from what was sent")
        names = [v for v in (
            "greeting_shape_548", "greeting_names_in_hebrew_546", "greeting_clean_548",
            "seeded_values_not_reasked_438", "ticket_replies_once_543", "confirmation_once_543",
            "trip_dates_14_22_nov", "travellers_from_both_tickets_412",
            *(f"photo_{t['ref']}_attached_544" for t in facts.TICKETS),
            "flight_twice_on_reservations_549", "reservations_tell_bookings_apart_549", "flight_once_on_plan_549")]
        note(f"a real run judges {len(names)} checks: {', '.join(names)}")
        print(f"\n{GREEN}✓ dry run green (gatecity){RESET}: the photos are drawn and the stand-in delivers them; "
              "no stack was touched.")
        return 0
    except Failed as exc:
        print(f"\n{RED}✗ FAILED (gatecity dry run){RESET}: {exc}\n")
        return 1
    finally:
        if auto.proc and auto.proc.poll() is None:
            auto.proc.terminate()
        shutil.rmtree(work, ignore_errors=True)


def _scenario_spec(scenario: str) -> dict:
    sys.path.insert(0, str(REPO / "control-plane/api/test/fixtures"))
    from make_documents import SCENARIOS  # noqa: E402
    return SCENARIOS[scenario]


TRIP_NAMES = {"japan": "Japan 2026", "multi": "Italy 2026", "manual": "Portugal 2026", "chaos": "Greece 2027",
              "vietnam": "Vietnam 2028", "star": "Alsace 2027",
              # signup's own placeholder trip; the one that is interviewed is made on the dashboard.
              GATECITY: "Signup placeholder",
              # A placeholder the organizer would have typed on the signup form,
              # deliberately not a destination: naming it would be this script
              # deciding what an `own` run is about. --trip-name replaces it.
              OWN: "My trip"}


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--scenario", default="multi", choices=["japan", "multi", "manual", "chaos", "vietnam", "star", GATECITY, OWN, "all"],
                    help="a fixture (japan, multi, manual), 'gatecity' — Dror's manual Sprint 8 test with the "
                         "two tickets sent as PHOTOS in one album, judged check by check against the issue each "
                         "protects (needs --auto; red until those fixes land; not part of `all`), "
                         "'chaos' — an automated organizer who does "
                         "not follow the interview (tools/organizer-chaos.ts), 'star' — a couples trip "
                         "from one base with day trips, then a change of stops through the companion "
                         "(needs --auto; known gaps are reported, not failed), or 'own' — a person's real "
                         "trip, checked against the intake they confirm")
    ap.add_argument("--trip-name", default=None)
    ap.add_argument("--wait-minutes", type=int, default=30,
                    help="how long to wait for the human half of the interview")
    ap.add_argument("--keep", action="store_true",
                    help="leave the trip running afterwards — the default; kept for old invocations")
    ap.add_argument("--teardown", action="store_true",
                    help="afterwards, tear down the trip THIS run created (scripts/teardown-trip.py), "
                         "whether the run passed or failed")
    ap.add_argument("--auto", action="store_true",
                    help="play the organizer automatically through a Telegram stand-in instead of a person")
    ap.add_argument("--documents", action="store_true",
                    help="after the companion is up, send it a booking PDF in a private chat and in "
                         "the family group, and check the file lands on the site (needs --auto)")
    ap.add_argument("--stop-after", choices=["confirm"], default=None,
                    help="stop once the intake is confirmed, before the build — for a stack that must "
                         "not provision (the Proxmox VM while the Mac stack is live)")
    ap.add_argument("--account-file", default=None, metavar="PATH",
                    help="gatecity only: sign in as an existing account (e-mail, then password, one per "
                         "line) instead of signing up -- for a stack that serves the web dashboard, where "
                         "/v1/signup is retired")
    ap.add_argument("--dry-run", action="store_true",
                    help="gatecity only: draw the ticket photos, send them through the Telegram stand-in and read "
                         "them back as the relay does. Touches no stack: nothing is signed up, built or restarted")
    args = ap.parse_args()
    if args.dry_run:
        if args.scenario != GATECITY:
            ap.error("--dry-run is for --scenario gatecity only")
        return dry_run_gatecity()
    if args.scenario == GATECITY and not args.auto:
        ap.error("--scenario gatecity needs --auto: it sends the tickets as photos and taps through "
                 "the interview as the organizer")
    if not MAC_STACK and args.auto and not os.environ.get("KINERARY_RELAY_RESTART"):
        ap.error(f"--auto on {PROJECT} needs KINERARY_RELAY_RESTART: the default, scripts/relay-restart.sh, "
                 "restarts the Mac's live relay")
    if not MAC_STACK and args.teardown and not os.environ.get("KINERARY_TEARDOWN"):
        ap.error(f"--teardown on {PROJECT} needs KINERARY_TEARDOWN: scripts/teardown-trip.py's defaults "
                 "are the Mac's (~/kinerary-deploy, ~/.hermes); on the VM use "
                 "control-plane/deployment/vm-teardown-trip.sh")
    if args.scenario == OWN and args.auto:
        ap.error("--scenario own is a person answering about their own trip; the automated "
                 "organizer can only play a fixture (japan, multi, manual, chaos)")
    if args.scenario == "chaos" and not args.auto:
        ap.error("--scenario chaos is the automated organizer misbehaving on purpose; it needs --auto")
    if args.scenario == "star" and not args.auto:
        ap.error("--scenario star needs --auto: it types its trip type in words and then talks to the "
                 "companion as the organizer")
    if args.account_file and args.scenario != GATECITY:
        ap.error("--account-file is for --scenario gatecity: the other scenarios interview signup's own trip")
    if args.scenario == "all" and not args.auto:
        ap.error("--scenario all needs --auto: three interviews back to back are not a thing to ask a person for")

    scenarios = list(ALL_SCENARIOS) if args.scenario == "all" else [args.scenario]
    results: list[tuple[str, int, dict]] = []
    try:
        stage_preflight()
    except Failed as exc:
        print(f"\n{RED}✗ FAILED{RESET}: {exc}\n")
        return 1
    # The scenario documents and the stand-in's log, in one place that goes
    # away with a passing run. /tmp, not $TMPDIR: a person running a manual
    # scenario has to find the documents in Telegram's file picker.
    work = Path(tempfile.mkdtemp(prefix="kinerary-e2e-", dir="/tmp"))
    auto = Auto(work) if args.auto else None
    try:
        if auto:
            auto.begin()
        for scenario in scenarios:
            ctx: dict = {}
            code = run_scenario(scenario, args, auto, ctx, work)
            if args.teardown:
                code = stage_teardown(ctx) or code
            elif ctx.get("trip_id"):
                print(f"  {DIM}left running — `scripts/teardown-trip.py --trip {ctx['trip_id']} --execute` removes it{RESET}")
            results.append((scenario, code, ctx))
    except KeyboardInterrupt:
        print(f"\n{YELLOW}interrupted{RESET} — nothing torn down.")
        finish_workdir(work, passed=False)
        return 130
    except Failed as exc:
        print(f"\n{RED}✗ FAILED{RESET}: {exc}\n")
        results.append(("setup", 1, {}))
    finally:
        if auto:
            try:
                auto.end()
            except Failed as exc:
                print(f"\n{RED}✗ THE RELAY IS NOT BACK ON REAL TELEGRAM{RESET}: {exc}\n")
                results.append(("restore", 1, {}))

    if len(results) > 1 or args.scenario == "all":
        print(f"\n{'scenario':<10} result")
        for name, code, ctx in results:
            print(f"{name:<10} {GREEN + 'green' + RESET if code == 0 else RED + 'FAILED' + RESET}  "
                  f"{ctx.get('trip_id', '')} {ctx.get('slug', '')}")
    passed = bool(results) and all(code == 0 for _, code, _ in results)
    finish_workdir(work, passed)
    return 0 if passed else 1


def run_scenario(scenario: str, args: argparse.Namespace, auto: "Auto | None", ctx: dict, work: Path) -> int:
    trip_name = args.trip_name if (args.trip_name and args.scenario != "all") else TRIP_NAMES[scenario]
    # Where the relay's log stands before this trip exists, so a stale line from an earlier run with the same
    # profile name cannot pass for this one's connection (stage_companion).
    existing = relay_log_lines()
    ctx["relay_log_mark"] = None if existing is None else len(existing)
    try:
        ctx.update(stage_existing_account(args.account_file) if args.account_file else stage_signup(trip_name))
        if scenario == GATECITY:
            if auto is None:
                raise Failed("--scenario gatecity needs --auto: it sends photos and taps as the organizer")
            stage_dashboard_trip(ctx)
            interviewed = False
            try:
                stage_interview(ctx, scenario, work, auto)
                interviewed = True
            finally:
                # Judged even when the organizer stalled: what the bot said up to
                # that point is the most useful thing a stalled run has.
                if ctx.get("chat"):
                    try:
                        stage_gatecity_chat(ctx, auto, settle=interviewed)
                    except Exception as exc:  # noqa: BLE001 — never hide the stall behind this
                        note(f"could not read back what the organizer was told: {exc}")
        else:
            stage_interview(ctx, scenario, work, auto)
        stage_confirm_and_build(ctx, args.wait_minutes, build=args.stop_after != "confirm")
        if args.stop_after == "confirm":
            print(f"\n{GREEN}✓ interview green ({scenario}){RESET}: signup, interview and confirm verified; "
                  "stopped before the build as asked.")
            print(f"  trip:  {ctx['trip_id']}")
            if scenario == GATECITY:
                finish_gatecity(ctx)
            return 0
        stage_site(ctx)
        if scenario == GATECITY:
            stage_gatecity_site(ctx)
        elif scenario == OWN:
            stage_own_content(ctx)
        else:
            stage_content(ctx, scenario)
        stage_served(ctx)
        stage_bridge_reach(ctx)
        stage_companion(ctx)
        stage_mcp(ctx)
        if getattr(args, "documents", False):
            if auto is None:
                raise Failed("--documents needs --auto: sending a file is a person's action")
            stage_documents(ctx, auto, work)
        if scenario == GATECITY:
            finish_gatecity(ctx)
        elif scenario != OWN and "after_companion" in _scenario_spec(scenario):
            if auto is None:
                raise Failed(f"--scenario {scenario} changes the trip through the companion; it needs --auto")
            stage_companion_changes(ctx, auto, _scenario_spec(scenario))
        print(f"\n{GREEN}✓ full cycle green ({scenario}){RESET}: site, content, companion and MCP all verified.")
        if ctx.get("known_gaps"):
            print(f"  {YELLOW}known gaps, deferred and tracked ({len(ctx['known_gaps'])}):{RESET}")
            for name, reason in ctx["known_gaps"]:
                print(f"    - {name}" + (f": {reason}" if reason else ""))
        print(f"  trip:  {ctx['trip_id']}  ({ctx['slug']})")
        print(login_line(ctx))
        return 0
    except Failed as exc:
        print(f"\n{RED}✗ FAILED ({scenario}){RESET}: {exc}\n")
        if scenario == GATECITY and ctx.get("gatecity_verdicts") and "gatecity check(s) failed" not in str(exc):
            # Stopped before the scorecard: show what had been judged by then.
            print(f"{DIM}── scorecard so far: the Sprint 8 manual test, by issue ──{RESET}")
            print(gatecity_scorecard(ctx["gatecity_verdicts"]) + "\n")
        if ctx.get("trip_id"):
            print(f"  trip:  {ctx['trip_id']}  ({ctx.get('slug', 'no slug yet')})")
            print(login_line(ctx))
        return 1


TEARDOWN_ATTEMPTS = 3
TEARDOWN_RETRY_SECONDS = 60


def stage_teardown(ctx: dict) -> int:
    """Only ever the trip this run signed up — its id came back from /v1/signup
    above. Anything that existed before the run is not this function's to touch."""
    stage("Teardown — remove what this run created")
    if not ctx.get("trip_id"):
        note("no trip was created — nothing to tear down")
        return 0
    # KINERARY_TEARDOWN names a twin with the same arguments for a non-Mac stack
    # (the VM: control-plane/deployment/vm-teardown-trip.sh).
    script = os.environ.get("KINERARY_TEARDOWN") or str(REPO / "scripts/teardown-trip.py")
    # NAME THE INTERPRETER. `teardown-trip.py` opens `#!/usr/bin/env python3`,
    # so running it as a bare script hands it whichever python is first on the
    # caller's PATH — and on 2026-09-18 that was a stray venv (3.9.6, CA store
    # never populated). All three scenarios of a full run ended in
    # CERTIFICATE_VERIFY_FAILED while teardown was still READING Cloudflare,
    # which left three fully provisioned trips on shared infrastructure.
    # Nothing was wrong with the teardown; it was handed an interpreter that
    # cannot speak TLS.
    #
    # `sys.executable` is the interpreter running this cycle — the preflight's
    # own venv, with the dependencies it installed and a trust store that
    # works. A shell's PATH no longer decides. The `.py` test is deliberate:
    # the VM's twin is a shell script and must keep being run as itself.
    argv = [sys.executable, script] if script.endswith(".py") else [script]
    # A teardown that fails part-way is run again. It picks up where it stopped (every step reads what is left
    # before acting), so a second run is safe, and a short outage no longer fails the night: on 2026-11-18 one
    # SSH connect to the Proxmox host timed out mid-teardown, and the same command finished cleanly hours later.
    for attempt in range(1, TEARDOWN_ATTEMPTS + 1):
        result = subprocess.run([*argv, "--trip", ctx["trip_id"], "--execute"])
        if result.returncode == 0:
            ok(f"{ctx['trip_id']} torn down" + (f" (attempt {attempt})" if attempt > 1 else ""))
            return 0
        if attempt < TEARDOWN_ATTEMPTS:
            note(f"teardown exited {result.returncode} — running it again in {TEARDOWN_RETRY_SECONDS}s "
                 f"(attempt {attempt + 1} of {TEARDOWN_ATTEMPTS})")
            time.sleep(TEARDOWN_RETRY_SECONDS)
    print(f"  {RED}✗{RESET} teardown exited {result.returncode} — see above; the trip may be half-removed")
    return result.returncode


if __name__ == "__main__":
    raise SystemExit(main())
