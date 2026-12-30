"""Tear a provisioned TEST trip all the way down — the inverse of provisioning.

Nothing did this before 2026-09-11. `e2e-full-cycle.py` called teardown "not
yet automated", so the first one was done by hand (italy-2026, japan-2026) and
found a step that quietly undoes itself. This is that run's order, as a command:

  1. backup     profile tarball, launchd plist, interviewer config, DB rows
  1b. pin       pin the trip's gateway OFF (reason TEARDOWN) in the control
                plane's companion_gateways record, under the advisory lock the
                gateway reconciler holds for a sweep (issue #349). Without it a
                sweep could start the gateway again between step 3 and step 6,
                undoing the stop with nothing watching. If the pin cannot be
                written the teardown stops here, before anything is torn down.
  2. allowlist  drop the profile from the interviewer's multiplex allowlist and
                restart the interviewer — BEFORE the profile is deleted. The
                interviewer runs a cron ticker for every allowlisted profile,
                and on 2026-09-11 that ticker recreated profiles/japan2026/
                minutes after `hermes profile delete`. An empty directory is
                enough to break the next trip of that name:
                companion-install-host.sh only tests that the directory exists,
                reports ALREADY_PRESENT, and skips rendering the companion.
  3. gateway    hermes gateway uninstall (+ launchctl bootout if launchd lags)
  4. bridge     unload any LaunchAgent whose program lives in this trip's
                directory (a Mac bridge under launchd; KeepAlive would restart
                a killed pid) and move its plist aside, into the trip's
                directory (launch-agents-retired/); then stop this trip's
                trip-mcp, by its pid file, after checking the pid really is
                the listener on this trip's port
  4b. bridge route  when KINERARY_SHARED_BRIDGE_ROUTES_DIR is set and holds
                <slug>.json as a regular file: delete that one file (the shared
                trip-mcp bridge's route for this trip, which another process
                owns; a symlink of that name is left alone)
  5. infra      Cloudflare DNS + ingress rule, NPM host, LXC — through the
                worker's own provisioner (LxcProvisionAdapter), outside-in, so
                auth and adapters are exactly provisioning's. A topology with
                no `npm:` / `cloudflare:` section (wildcard routing) has no such
                step; one that has the section gets it, whatever `routing` says
                A `placement: vm-container` trip has none of that: its site is a Docker
                container on the control-plane host, so this step is ONE request to the
                host's forced command (`remove`, scripts/trip-container-host.sh) through the
                worker's own client - the container goes, the bind and its mount point go,
                and the trip's directory on the document store STAYS (as NFS stays for an
                LXC). No Proxmox, NPM or Cloudflare call is made or needed. A container
                already gone is a success: a teardown is run again after a partial failure.
                --keep-container has nothing to keep there and is refused.
  6. database   revoke any still-live group-binding token FIRST (issue #175)
                any unused site invite and any unused interview link (the rows
                stay), then close the open interview and the chat bindings
                (closed_reason 'trip_destroyed'),
                clear the gateway route (runtime_routes: no public_host, no
                upstream_url, state 'suspended' — the gateway then answers the
                name with the 404 of a name that never existed),
                then slug -> retired-<slug>-<yyyymmdd>, which frees the slug —
                the revoke-first order avoids a real deadlock against a
                concurrent redemption; see REVOKE_GROUP_TOKENS's comment
  7. deploy dir move kinerary-deploy/trips/<slug> out of trips/ — the IP
                allocator claims every address it finds in there
  8. profile    hermes profile delete, then check it stays gone

    scripts/teardown-trip.py --trip italy-2026                      # the plan
    scripts/teardown-trip.py --trip trip_1e35d697ca... --execute    # do it
    scripts/teardown-trip.py --trip japan-2026 --keep-container --execute

--keep-container tears the TRIP down and keeps its SITE running on the LAN, as a
reference beside newer builds (2026-09-13, japan-2026). Everything above runs,
except that the container is not destroyed: the public hostname goes (DNS,
ingress, NPM), and the container is renamed ref-<slug> with its NFS data moved
to a ref-<slug> directory under the same mount path inside it. Its deploy dir
becomes trips/ref-<slug> with a rewritten topology. All three renames exist for
the next trip that takes the freed slug: provisioning finds a container BY NAME
(it would adopt, and its teardown would destroy, a kept trip-<slug>), a first
provision WIPES nfs/<slug>, and the IP allocator only knows an address is taken
from a topology under trips/.

REFUSES a trip past ready_private (activation_approved, active, completed,
sealed) — real people have used those — and a profile that another trip's open
chat binding still points at. There is no --force. NFS data is left where it
is: the next first-provision of the same slug wipes it, and until then it is
the only copy of whatever the trip held.
"""
# THIS FILE IS THE TEARDOWN (docs/specs/sprint-10/x-trip-delete.md, "How it runs: one teardown, two callers").
# The docstring above is the command's --help; this comment is about the file.
#
#   scripts/teardown-trip.py       the operator's command line: a few lines that call main() here. The move to this file
#                                  changed none of its arguments, output, exit codes or refusals.
#   scripts/trip-teardown-host.py  the forced command the worker runs for a trip's OWNER's deletion request
#                                  (run_request() here, after the request row has been checked against the database).
#
# The order lives in ONE place: STEPS, below. Both callers run it; neither has a copy. The two order-sensitive facts
# are DATA that a test reads (tests/scripts/test_trip_teardown_order.py, AC-16): the position of "allowlist" before
# "profile" in STEPS, and the position of the revokes before the closes and the slug rename in DB_ORDER.
from __future__ import annotations

import argparse
import contextlib
import copy
import dataclasses
import fcntl
import importlib.util
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import tarfile
import time
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable, NamedTuple

REPO = Path(__file__).resolve().parents[1]
HOME = Path.home()
# Where this stack keeps its state: the Mac's home directory by default. On the
# Proxmox VM the deploy root and the Hermes volume live under /opt and this runs
# as root — control-plane/deployment/vm-teardown-trip.sh sets these.
DEPLOY_ROOT = Path(os.environ.get("KINERARY_DEPLOY_ROOT") or HOME / "kinerary-deploy")
PROFILES = Path(os.environ.get("KINERARY_HERMES_HOME") or HOME / ".hermes") / "profiles"
INTERVIEWER_CONFIG = PROFILES / "trip-intake/config.yaml"
LAUNCH_AGENTS = HOME / "Library/LaunchAgents"
PG = f"{os.environ.get('KINERARY_COMPOSE_PROJECT', 'kinerary-control-plane-local')}-postgres-1"
# macOS runs each companion gateway as a launchd agent. The VM runs Hermes in a
# container whose gateways are s6 slots (compose.vm.yml, container `hermes`).
MACOS = sys.platform == "darwin"
HERMES_CONTAINER = os.environ.get("KINERARY_HERMES_CONTAINER", "hermes")

TRIP_ID = re.compile(r"^trip_[A-Za-z0-9]{8,64}$")
SLUG = re.compile(r"^[a-z0-9]+(-[a-z0-9]+)*$")
# Past ready_private, a trip has been handed to real people. Tearing one of
# those down is a decision about a family's trip, not test housekeeping.
REFUSED_STATES = {"activation_approved", "active", "completed", "sealed"}
# Profiles that are not a trip's companion at all: the shared list the forced
# command (companion-install-host.sh) reads too, plus the interviewer, which that
# script manages (always running) and so keeps off the shared list. A list that
# cannot be read refuses the teardown rather than protecting nothing.
PROTECTED_FILE = Path(__file__).resolve().parent / "protected-profiles.txt"


def _protected_profiles() -> set[str]:
    names = {"trip-intake"}
    for raw in PROTECTED_FILE.read_text(encoding="utf-8").splitlines():
        if not raw or raw.startswith("#"):
            continue
        if not re.fullmatch(r"[a-z0-9-]+", raw):
            raise SystemExit(f"malformed entry in {PROTECTED_FILE}: refusing to run")
        names.add(raw)
    return names


PROTECTED_PROFILES = _protected_profiles()

GREEN, RED, YELLOW, DIM, RESET = "\033[32m", "\033[31m", "\033[33m", "\033[2m", "\033[0m"


class Refused(Exception):
    """The trip, or something about it, must not be torn down by this tool.

    `code` is a short fixed word for the forced command's answer, which never carries the message (a message may name a
    trip, a profile or a path). The command line prints the message and ignores the code."""

    def __init__(self, message: str = "", code: str = "refused") -> None:
        super().__init__(message)
        self.code = code


def reexec_with_yaml() -> None:
    """The infra step imports the worker's provisioner, which needs PyYAML.
    macOS's python3 does not have it; the Hermes venv does."""
    try:
        import yaml  # noqa: F401
        return
    except ImportError:
        pass
    for candidate in (
        os.environ.get("KINERARY_PYTHON", ""),
        str(HOME / ".cache/kinerary-preflight/venv/bin/python"),
        str(HOME / ".hermes/hermes-agent/venv/bin/python"),
    ):
        if candidate and Path(candidate).is_file() and candidate != sys.executable:
            probe = subprocess.run([candidate, "-c", "import yaml"], capture_output=True)
            if probe.returncode == 0:
                os.execv(candidate, [candidate, *sys.argv])
    sys.exit("teardown-trip: no python with PyYAML found (set KINERARY_PYTHON)")


def say(mark: str, msg: str) -> None:
    print(f"  {mark} {msg}")


def psql(sql: str) -> str:
    out = subprocess.run(
        ["docker", "exec", "-i", PG, "psql", "-U", "kinerary_control_plane", "-d", "kinerary_control_plane",
         "-v", "ON_ERROR_STOP=1", "-At"],
        input=sql, capture_output=True, text=True,
    )
    if out.returncode != 0:
        raise RuntimeError(f"psql failed: {out.stderr.strip()[:300]}")
    return out.stdout.strip()


def hermes() -> str:
    local = HOME / ".local/bin/hermes"
    return str(local) if local.exists() else "hermes"


def original_slug(slug: str) -> str:
    """A retired trip still names its old resources by its old slug."""
    if not slug.startswith("retired-"):
        return slug
    return re.sub(r"-\d{8}(-\d+)?$", "", slug[len("retired-"):])


def resource_slug(slug: str, trips_root: Path) -> str:
    """The name a trip's RESOURCES were built under — container, host, deploy dir.

    Normally the original slug: retirement renames the database row, and the
    container it named stays named what it was. But a trip can also be BUILT
    after it was retired, and then everything it owns carries the retired name.
    Live on 2026-09-12: an automated run with `--stop-after confirm --teardown`
    retired its trip while the build that confirming had started was still
    running; the worker finished it under `retired-draft-sreq-…-20260912`, and
    this script, looking only under the original name, reported "infra: nothing
    to do" over a running container, an NPM host and a Cloudflare record.

    So: the original name when that is where the deploy dir is, the current slug
    when only it has one. Both existing is the ordinary retired case and keeps
    the original, which is what every earlier teardown relied on.
    """
    orig = original_slug(slug)
    if orig != slug and not (trips_root / orig).is_dir() and (trips_root / slug).is_dir():
        return slug
    return orig


def expected_lxc_name(name: str) -> str:
    """compute.py's rule, mirrored: Proxmox hostnames stop at 63 characters.

    Without the cut, any slug long enough to be truncated — every `draft-sreq-`
    trip, and every retired one — failed the "does this topology describe this
    trip" check and was refused, however correct the topology was.
    """
    return f"trip-{name}"[:63]


def reference_name(orig: str) -> str:
    """What a kept container, its data dir and its deploy dir are renamed to."""
    return f"ref-{orig}"[:63]


def reference_topology(raw: dict, orig: str) -> dict:
    """The topology a kept site lives under: every name that a new trip of the
    same slug would derive is moved to ref-<slug>; the address, the mount path
    inside the container and everything else stay what they are."""
    ref = reference_name(orig)
    out = copy.deepcopy(raw)
    out["name"] = ref
    lxc = out["proxmox"]["lxc"]
    lxc["name"] = ref
    # A data directory named by TRIP ID cannot be adopted by the next trip of
    # this slug — the id is unique and never reused — so it stays where it is.
    # A slug-named one (every trip provisioned before that change) still has to
    # move: freeing the slug is the whole point of a teardown, and the next
    # family to name their trip the same way would land on this family's data.
    base, _, current = lxc["nfs_host_dir"].rstrip("/").rpartition("/")
    if not current.startswith("trip_"):
        lxc["nfs_host_dir"] = f"{base}/{ref}"
    for section in ("npm", "cloudflare"):
        host = out.get(section, {}).get("hostname", "")
        if host.startswith(f"{orig}."):
            out[section]["hostname"] = ref + host[len(orig):]
    # A wildcard topology keeps its hostname here instead (no npm: section).
    own = lxc.get("public_hostname", "")
    if isinstance(own, str) and own.startswith(f"{orig}."):
        lxc["public_hostname"] = ref + own[len(orig):]
    out["reference"] = {"of": orig, "kept": f"{datetime.now():%Y-%m-%d}",
                        "note": "a kept site, not a live trip: no DNS, no NPM host, no companion"}
    return out


def keep_container(prov, topo, orig: str) -> dict:
    """Stop, rename, move its data, start. The container is left running on any
    failure after it was stopped, so a half-done keep never takes a site down."""
    ref = reference_name(orig)
    live = prov.proxmox.inspect(topo.lxc)
    if not live:
        raise RuntimeError(f"no container named {topo.lxc.name} to keep")
    vmid = shlex.quote(live["vmid"])
    old_dir = topo.lxc.nfs_host_dir.rstrip("/")
    new_dir = f"{old_dir.rsplit('/', 1)[0]}/{ref}"
    run = prov.proxmox.ssh.run
    if run(f"test -e {shlex.quote(new_dir)} && echo EXISTS || true").strip() == "EXISTS":
        raise RuntimeError(f"{new_dir} already exists — refusing to merge two sites' data")
    run(f"pct stop {vmid}")
    try:
        run(f"mv {shlex.quote(old_dir)} {shlex.quote(new_dir)}")
        run(f"pct set {vmid} --hostname {shlex.quote(ref)} "
            f"--mp0 {shlex.quote(f'{new_dir},mp={topo.lxc.nfs_mount_path}')}")
    finally:
        run(f"pct start {vmid}")
    return {"vmid": live["vmid"], "name": ref, "nfs_host_dir": new_dir}


def site_answers(host: str, port: int, seconds: int = 90) -> bool:
    deadline = time.time() + seconds
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(f"http://{host}:{port}/", timeout=5) as r:
                if r.status == 200:
                    return True
        except Exception:
            pass
        time.sleep(3)
    return False


def load_provisioning_env() -> None:
    """The env the worker's compose up is given: provisioning.env, and on the VM
    vm.env over it. Compose's later --env-file wins; here setdefault keeps the
    first value seen, so the override is read first."""
    for name in ("vm.env", "provisioning.env"):
        env_file = DEPLOY_ROOT / name
        if not env_file.is_file():
            continue
        for line in env_file.read_text().splitlines():
            m = re.fullmatch(r"([A-Z_][A-Z0-9_]*)=(.*)", line.strip())
            if m:
                os.environ.setdefault(m.group(1), m.group(2).strip().strip('"').strip("'"))


def _client():
    """scripts/trip_container_client.py, loaded by path: this file may be run, or imported, from anywhere."""
    if "trip_container_client" not in sys.modules:
        spec = importlib.util.spec_from_file_location("trip_container_client", Path(__file__).with_name("trip_container_client.py"))
        module = importlib.util.module_from_spec(spec)
        sys.modules["trip_container_client"] = module
        spec.loader.exec_module(module)
    return sys.modules["trip_container_client"]


def container_adapter():
    """The worker's client of this host's trip-container forced command. Refused, naming every unset variable, when the
    host is not set up for it: the same refusal for a plan as for an execution, so a plan is never a promise the
    execution cannot keep."""
    load_provisioning_env()
    try:
        return _client().adapter(os.environ, repo=REPO)
    except _client().ClientConfigError as exc:
        raise Refused(str(exc), "container_host_unconfigured") from None


def is_vm_container(topo) -> bool:
    return topo is not None and topo.placement == "vm-container"


# ── what is there ────────────────────────────────────────────────────────────

def resolve(target: str, *, lift_refused_states: bool = False, request_driven: bool = False) -> dict:
    """What is there to tear down, and the refusals that protect it.

    `lift_refused_states` is the ONE thing the owner's deletion request changes about who may be torn down (spec, "How it
    runs" point 3): the forced command passes True for the trip and phase a confirmed, claimed request names, and nothing
    else does. It lifts REFUSED_STATES and only that. The refusals below it protect a DIFFERENT trip (a profile another
    trip's open binding names, a profile another live trip's own row names, a protected profile) and are asked on both
    paths, whatever this says (AC-22, H4).

    `request_driven` is the owner's request: the profile is the one the trip's own row records (`trips.hermes_profile`)
    before any guess from the slug, which the operator's command has always made."""
    if TRIP_ID.fullmatch(target):
        where = f"id = '{target}'"
    elif SLUG.fullmatch(target):
        where = f"slug = '{target}'"
    else:
        raise Refused(f"{target!r} is neither a trip id nor a slug", "bad_target")
    raw = psql(f"SELECT row_to_json(t) FROM (SELECT id, slug, lifecycle_state FROM control_plane.trips WHERE {where}) t")
    if not raw:
        raise Refused(f"no trip {target!r} in the control plane", "no_such_trip")
    trip = json.loads(raw)
    if trip["lifecycle_state"] in REFUSED_STATES and not lift_refused_states:
        raise Refused(f"{trip['slug']} is {trip['lifecycle_state']} — real people have used it; not a teardown target",
                      "state_refused")

    trip["orig"] = resource_slug(trip["slug"], DEPLOY_ROOT / "trips")
    own = ""
    if request_driven:
        # The name the trip itself records. A long slug is cut differently by the companion's builder than by the guess below,
        # and a trip whose companion was installed before any chat was bound has no binding to read it from: guessing then
        # meant "nothing to do" over a profile and a gateway that were really there.
        own = psql(f"SELECT hermes_profile FROM control_plane.trips WHERE id = '{trip['id']}' AND hermes_profile IS NOT NULL")
    bound = own or psql(
        f"SELECT hermes_profile FROM control_plane.telegram_chat_bindings WHERE trip_id = '{trip['id']}' "
        "AND hermes_profile IS NOT NULL ORDER BY created_at DESC LIMIT 1")
    trip["profile"] = bound or "".join(ch for ch in trip["orig"] if ch.isalnum())
    # The same rule companion-install-host.sh applies: this name becomes a path
    # under ~/.hermes/profiles and goes into SQL below.
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{1,62}", trip["profile"]):
        raise Refused(f"unsafe profile name {trip['profile']!r}", "unsafe_profile")
    if trip["profile"] in PROTECTED_PROFILES:
        raise Refused(f"profile {trip['profile']!r} is not a trip companion", "profile_protected")
    check_profile_not_shared(trip)
    trip["open_bindings"] = int(psql(
        f"SELECT count(*) FROM control_plane.telegram_chat_bindings WHERE trip_id = '{trip['id']}' AND closed_at IS NULL") or 0)
    trip["live_group_tokens"] = int(psql(
        f"SELECT count(*) FROM control_plane.telegram_group_binding_tokens "
        f"WHERE trip_id = '{trip['id']}' AND expires_at > now()") or 0)
    trip["live_site_invites"] = int(psql(
        f"SELECT count(*) FROM control_plane.site_invites WHERE trip_id = '{trip['id']}' AND state = 'unused'") or 0)
    trip["live_interview_links"] = int(psql(
        f"SELECT count(*) FROM control_plane.interview_enrollments WHERE trip_id = '{trip['id']}' AND state = 'issued'") or 0)
    trip["live_whatsapp_codes"] = int(psql(
        f"SELECT count(*) FROM control_plane.chat_binding_codes "
        f"WHERE trip_id = '{trip['id']}' AND state = 'issued' AND expires_at > now()")
        if psql("SELECT to_regclass('control_plane.chat_binding_codes') IS NOT NULL") == "t" else 0) or 0
    return trip


def check_profile_not_shared(trip: dict) -> None:
    """Both callers, and again just before a request deletes the profile: the companion profile is not another trip's. Two
    ways it can be: another trip's OPEN chat binding names it, or another LIVE trip's own row does (`trips.hermes_profile`)
    - a chat the other trip switched away from closes its binding and still leaves the row (H4)."""
    shared = psql(
        f"SELECT count(*) FROM control_plane.telegram_chat_bindings WHERE hermes_profile = '{trip['profile']}' "
        f"AND trip_id <> '{trip['id']}' AND closed_at IS NULL")
    if shared and int(shared) > 0:
        raise Refused(f"profile {trip['profile']!r} is still bound to another trip's open chat", "profile_shared")
    named = psql(
        f"SELECT count(*) FROM control_plane.trips WHERE hermes_profile = '{trip['profile']}' "
        f"AND id <> '{trip['id']}' AND slug NOT LIKE 'retired-%'")
    if named and int(named) > 0:
        raise Refused(f"profile {trip['profile']!r} is named by another trip that has not been retired", "profile_shared")


def interviewer_allows(profile: str) -> bool:
    if not INTERVIEWER_CONFIG.is_file():
        return False
    import yaml
    cfg = yaml.safe_load(INTERVIEWER_CONFIG.read_text()) or {}
    allow = (cfg.get("gateway") or {}).get("multiplex_profile_allowlist")
    return isinstance(allow, list) and profile in allow


class ProbeFailed(Exception):
    """A question the teardown asks of the machine (is the gateway running? is the supervisor still there?) could not be
    asked. The request path treats that as a FAILED step: an answer of "not running" built on a failed question is how a
    gateway stays up under a step that says "nothing to do" (H5). The operator's command has always read a failed question
    as an empty answer and still does."""


_STRICT = {"on": False}


@contextlib.contextmanager
def strict_probes():
    """The request path's: a probe whose command fails raises ProbeFailed instead of reading as an empty answer."""
    was = _STRICT["on"]
    _STRICT["on"] = True
    try:
        yield
    finally:
        _STRICT["on"] = was


def gateway_loaded(profile: str) -> bool:
    if MACOS:
        done = subprocess.run(["launchctl", "list"], capture_output=True, text=True)
        if _STRICT["on"] and done.returncode != 0:
            raise ProbeFailed("launchctl could not be asked")
        return f"ai.hermes.gateway-{profile}" in done.stdout
    # The gateway process itself, in the Hermes container. Anchored so
    # japan2026 never matches japan20262.
    return bool(re.search(rf"-p {re.escape(profile)} gateway run\b", _container_ps()))


def s6_slot(profile: str) -> bool:
    """The profile's s6 supervisor. It legitimately outlives a stopped gateway
    and goes only once the profile is deleted AND s6 rescans — so it is the last
    thing checked, not what the gateway step waits on."""
    return not MACOS and bool(re.search(rf"gateway-{re.escape(profile)}(?![A-Za-z0-9-])", _container_ps()))


def _container_ps() -> str:
    done = subprocess.run(["docker", "exec", HERMES_CONTAINER, "ps", "-eo", "args"], capture_output=True, text=True)
    if _STRICT["on"] and done.returncode != 0:
        raise ProbeFailed("the Hermes container could not be asked")
    return done.stdout


def gateway_installed(profile: str) -> bool:
    return gateway_loaded(profile) or s6_slot(profile) or (
        MACOS and (LAUNCH_AGENTS / f"ai.hermes.gateway-{profile}.plist").exists())


def s6_rescan() -> None:
    """Stop the supervisors of slots whose service directory is gone. Hermes's
    own delete does not, so they would otherwise linger (and pile up across
    test runs) until the container restarts."""
    if not MACOS:
        subprocess.run(["docker", "exec", HERMES_CONTAINER, "/command/s6-svscanctl", "-an", "/run/service"],
                       capture_output=True)


def delete_profile_and_watch(
    home: Path, *, settle_seconds: float, poll_s: float = 5.0,
    delete: Callable[[], None], is_dir: Callable[[], bool] | None = None,
    sleep: Callable[[float], None] = time.sleep, monotonic: Callable[[], float] = time.monotonic,
) -> tuple[bool, int]:
    """Delete, then keep deleting it back for the whole settle window.

    A single delete-then-wait-then-check gave the interviewer's cron ticker
    exactly one free shot at recreating `home` (issue #352): the ticker can
    fire once between the allowlist restart and it actually taking effect,
    and that one recreation used to fail the whole teardown even when
    nothing was left ticking by the end of the window. Re-deleting each time
    it reappears, for the same total budget, only fails now if something
    keeps recreating it — a real still-running supervisor, not a single lost
    race. Returns `(ok, redeletes)`.
    """
    is_dir = is_dir or Path(home).is_dir
    delete()
    redeletes = 0
    if settle_seconds > 0:
        deadline = monotonic() + settle_seconds
        while monotonic() < deadline:
            sleep(min(poll_s, max(0.0, deadline - monotonic())))
            if is_dir():
                redeletes += 1
                delete()
    return not is_dir(), redeletes


def listeners(port: str) -> list[str]:
    """Pids listening on a TCP port. lsof on the Mac; the Debian VM ships ss."""
    if shutil.which("lsof"):
        return subprocess.run(["lsof", "-nP", f"-iTCP:{port}", "-sTCP:LISTEN", "-t"],
                              capture_output=True, text=True).stdout.split()
    out = subprocess.run(["ss", "-ltnpH", f"sport = :{port}"], capture_output=True, text=True).stdout
    return re.findall(r"pid=(\d+)", out)


def bridge_launch_agents(trip_dir: Path) -> list[tuple[str, Path]]:
    """(label, plist) for every LaunchAgent whose program lives inside this trip's
    directory. A Mac bridge may run under launchd (the deployment's setup-mcp.sh,
    2026-11-15), and KeepAlive restarts a killed pid, so the agent itself has to go.
    Matched by what it RUNS, never by a label the deployment chose: a second
    deployment names its agents however it likes. No agents directory (the VM): none."""
    import plistlib
    if not LAUNCH_AGENTS.is_dir():
        return []
    root = trip_dir.resolve()
    found = []
    for plist in sorted(LAUNCH_AGENTS.glob("*.plist")):
        try:
            doc = plistlib.loads(plist.read_bytes())
        except Exception:
            continue
        label, argv = doc.get("Label"), doc.get("ProgramArguments") or []
        if not isinstance(label, str) or not isinstance(argv, list):
            continue
        for arg in argv:
            if isinstance(arg, str) and arg.startswith("/"):
                p = Path(arg).resolve()
                if p == root or root in p.parents:
                    found.append((label, plist))
                    break
    return found


def agent_loaded(label: str) -> bool:
    return subprocess.run(["launchctl", "print", f"gui/{os.getuid()}/{label}"],
                          capture_output=True, text=True).returncode == 0


def agent_gone(label: str, tries: int = 10, pause: float = 0.5) -> bool:
    """True once launchd no longer knows *label*. A bootout returns before the service
    is gone from `launchctl print` (a KeepAlive agent is torn down asynchronously), so a
    single look straight after it can say "loaded" for an agent that is leaving. That read
    left a plist behind on two staging trips on 2026-11-23 (#651): the run ended
    "something remains", and every re-plan still listed the agent."""
    for attempt in range(tries):
        if not agent_loaded(label):
            return True
        if attempt + 1 < tries:
            time.sleep(pause)
    return False


def retire_bridge_plist(plist: Path, trip_dir: Path) -> Path | None:
    """Take a booted-out agent's plist out of ~/Library/LaunchAgents. It moves into the
    trip's own directory (`launch-agents-retired/`), which teardown renames into
    retired-trips, so nothing is lost; with no directory to receive it, it is deleted
    (backup() has already copied it). Returns where it went, None if deleted."""
    if trip_dir.is_dir():
        aside = trip_dir / "launch-agents-retired"
        try:
            aside.mkdir(exist_ok=True)
            target = aside / plist.name
            shutil.move(str(plist), str(target))
            return target
        except OSError:
            pass  # could not move it aside: removing it is what matters, the backup has a copy
    plist.unlink(missing_ok=True)
    return None


def unload_bridge_agents(trip_dir: Path) -> list[tuple[str, bool]]:
    """Boot each of this trip's LaunchAgents out, then take its plist out of
    ~/Library/LaunchAgents so a reboot or a login cannot load it again. (label,
    unloaded) per agent. An agent still loaded after the bootout KEEPS its plist:
    removing it would leave a running agent with nothing left to name it or boot it out
    by. "Not loaded and no plist" is done: an agent is found by its plist, so with none
    there is nothing to plan and nothing to do."""
    if not MACOS:
        return []
    done = []
    for label, plist in bridge_launch_agents(trip_dir):
        subprocess.run(["launchctl", "bootout", f"gui/{os.getuid()}/{label}"], capture_output=True, text=True)
        if not agent_gone(label):
            done.append((label, False))
            continue
        retire_bridge_plist(plist, trip_dir)
        done.append((label, True))
    return done


def bridge(trip_dir: Path) -> tuple[str, str] | None:
    pid_file, env_file = trip_dir / "mcp/trip-mcp.pid", trip_dir / "mcp/.env"
    if not pid_file.is_file():
        return None
    port = next((l.split("=", 1)[1].strip() for l in env_file.read_text().splitlines()
                 if l.startswith("MCP_PORT=")), "") if env_file.is_file() else ""
    return pid_file.read_text().strip(), port


def put_repo_on_path() -> None:
    sys.path[:0] = [str(REPO / "control-plane/worker"), str(REPO)]


def shared_bridge_route(slug: str) -> Path | None:
    """The shared trip-mcp bridge's route file for this trip, if there is one to
    remove: KINERARY_SHARED_BRIDGE_ROUTES_DIR is set and <dir>/<slug>.json is a
    REGULAR FILE. A symlink of that name is not this script's to follow or
    delete (the bridge itself ignores one), and a directory is not a route.
    The file belongs to another process and this removes that one name only."""
    root = os.environ.get("KINERARY_SHARED_BRIDGE_ROUTES_DIR", "").strip()
    if not root or not SLUG.fullmatch(slug):
        return None
    path = Path(root) / f"{slug}.json"
    if path.is_symlink() or not path.is_file():
        return None
    return path


#: Values the operator's command line falls back to when the environment does not set them. EMPTY here on purpose
#: (hard rule 6): scripts/teardown-trip.py, whose entry in .preflight-allow records why it still carries them, fills this
#: in at startup. The forced command never does, so a host that forgets a variable is refused, not pointed at somebody
#: else's home lab.
DEPLOYMENT_DEFAULTS: dict[str, str] = {}

#: What an LXC trip's provisioner needs from the environment when nothing supplies a default (the forced command).
LXC_ENV = ("PROXMOX_HOST", "PROXMOX_SSH_USER", "KINERARY_PROXMOX_SSH_KEY",
           "RPI_HOST", "RPI_SSH_USER", "KINERARY_RPI_SSH_KEY")


def _setting(name: str) -> str:
    return os.environ[name] if name in os.environ else DEPLOYMENT_DEFAULTS.get(name, "")


def build_provisioner(topo=None):
    """The provisioner for this trip's topology. A topology with no npm: /
    cloudflare: section gets no NPM or Cloudflare adapter, so teardown of a
    wildcard-routed trip needs none of those credentials."""
    put_repo_on_path()
    from control_plane_worker.compute import LxcProvisionAdapter
    load_provisioning_env()
    e = os.environ.get
    adapter = LxcProvisionAdapter(
        deploy_root=str(DEPLOY_ROOT),  # the HOST path; provisioning.env's is the container's
        node=e("PROXMOX_NODE", ""), template=e("PROXMOX_LXC_TEMPLATE", ""), storage=e("PROXMOX_STORAGE", ""),
        bridge=e("PROXMOX_BRIDGE", ""), ip_pool=[],  # teardown removes resources; it never allocates an IP
        hostname_domain=e("PROVISIONER_LXC_HOSTNAME_DOMAIN", ""), tunnel_id=e("PROVISIONER_LXC_TUNNEL_ID", ""),
        npm_url=e("NPM_URL", ""), npm_api_token=e("NPM_API_TOKEN", ""),
        npm_identity=e("NPM_IDENTITY", ""), npm_secret=e("NPM_SECRET", ""),
        cloudflare_zone_id=e("CLOUDFLARE_ZONE_ID", ""), cloudflare_api_token=e("CLOUDFLARE_API_TOKEN", ""),
        proxmox_host=_setting("PROXMOX_HOST"), proxmox_ssh_user=_setting("PROXMOX_SSH_USER"),
        proxmox_ssh_key=os.path.expanduser(_setting("KINERARY_PROXMOX_SSH_KEY")),
        rpi_host=_setting("RPI_HOST"), rpi_ssh_user=_setting("RPI_SSH_USER"),
        rpi_ssh_key=os.path.expanduser(_setting("KINERARY_RPI_SSH_KEY")),
    )
    return adapter._build_provisioner(topo)


def infra_state(prov, topo) -> dict:
    """What exists now. A section the topology does not have is reported as
    absent without asking anyone: there is no NPM host or DNS record of this
    trip's to find, and no adapter (or credentials) to ask with."""
    dns = ([r for r in prov.cloudflare._dns_records(topo.cloudflare) if r.get("name") == topo.cloudflare.hostname]
           if topo.cloudflare is not None else [])
    return {
        "lxc": prov.proxmox.inspect(topo.lxc),
        "npm": prov.npm.inspect(topo.proxy) if topo.proxy is not None else None,
        "dns": dns,
        "ingress": prov.cloudflare._ingress_rule_present(topo.cloudflare) if topo.cloudflare is not None else False,
    }


def public_steps(topo) -> str:
    """What the infra step undoes outside the container, for the plan: only what
    the topology has a section for."""
    names = (["Cloudflare"] if topo.cloudflare is not None else []) + (["NPM"] if topo.proxy is not None else [])
    return " + ".join(names) if names else "no public records (wildcard routing)"


def delete_public_names(prov, topo) -> None:
    """Cloudflare first, then NPM, each only if the topology has the section —
    by presence, never by the `routing` label: a section that is there is a
    record that exists, whatever the file says about how it is routed."""
    if topo.cloudflare is not None:
        prov.cloudflare.delete(topo.cloudflare)
    if topo.proxy is not None:
        prov.npm.delete(topo.proxy)


def site_address(topo) -> tuple[str, int]:
    """Where the kept site answers on the LAN: the proxy host's own target when
    the topology has one (as it always has), otherwise the container's address
    and the forward port the topology records under lxc."""
    if topo.proxy is not None:
        return topo.proxy.forward_host, topo.proxy.forward_port
    return topo.lxc.ipv4.split("/", 1)[0], topo.lxc.forward_port


# ── the steps ────────────────────────────────────────────────────────────────

def narrow_allowlist(profile: str) -> bool:
    """Remove one entry, keeping the key: a MISSING key means serve-all
    (gateway/config.py), `[]` means default only. Line-level, so the rest of a
    file Hermes itself also writes is left byte for byte."""
    import yaml
    text = INTERVIEWER_CONFIG.read_text()
    before = yaml.safe_load(text) or {}
    lines = text.splitlines(keepends=True)
    out, i = [], 0
    while i < len(lines):
        m = re.match(r"^(\s*)multiplex_profile_allowlist:\s*(.*)$", lines[i].rstrip("\n"))
        if not m:
            out.append(lines[i]); i += 1; continue
        indent, inline = m.group(1), m.group(2).strip()
        if inline:
            entries = [x for x in (yaml.safe_load(inline) or []) if x != profile]
            out.append(f"{indent}multiplex_profile_allowlist: {json.dumps(entries) if entries else '[]'}\n")
            i += 1; continue
        i += 1
        kept = []
        while i < len(lines) and re.match(rf"^{indent}\s+-\s", lines[i]):
            if lines[i].split("-", 1)[1].strip().strip("'\"") != profile:
                kept.append(lines[i])
            i += 1
        out.append(f"{indent}multiplex_profile_allowlist:\n" if kept else f"{indent}multiplex_profile_allowlist: []\n")
        out.extend(kept)
    new_text = "".join(out)
    after = yaml.safe_load(new_text) or {}
    # Prove only that one list changed before writing anything.
    expected = json.loads(json.dumps(before))
    allow = expected.setdefault("gateway", {}).get("multiplex_profile_allowlist") or []
    expected["gateway"]["multiplex_profile_allowlist"] = [x for x in allow if x != profile]
    if json.dumps(after, sort_keys=True) != json.dumps(expected, sort_keys=True):
        raise RuntimeError("allowlist edit would change more than the one entry — left untouched")
    INTERVIEWER_CONFIG.write_text(new_text)
    return restart_interviewer()


def restart_interviewer() -> bool:
    """Restart the interviewer so the narrowed allowlist takes effect. True when the restart command exited 0. The command
    line has never looked at the answer; the request path does, because an interviewer that kept its old list keeps the
    ticker that recreates the profile."""
    done = subprocess.run([hermes(), "--profile", "trip-intake", "gateway", "restart"], capture_output=True, text=True)
    return getattr(done, "returncode", 0) == 0


# The document registry and what was derived from it (migrations 0052, 0053,
# and trip_document_corrections's own). Backed up with the trip because a
# registry row without its bytes, or bytes without their row, cannot be put
# back together later.
#
# source_artifacts is NOT a phantom — it is a real per-trip provenance table
# created in 0001_foundation.sql, unrelated to the document-registry work
# despite the similar name, and it belongs here on its own terms. An earlier
# report called it a phantom; that was wrong. Whether teardown SHOULD back it
# up is a separate product question and out of scope for this port
# (2026-09-21).
DOCUMENT_TABLES = (
    "trip_documents",
    "source_artifacts",
    "trip_document_extractions",
    "trip_answer_sources",
    "trip_answer_conflicts",
    "trip_document_corrections",
)


def table_exists(table: str) -> bool:
    """An older stack has no document tables; backing one up must not fail on that."""
    return psql(f"SELECT to_regclass('control_plane.{table}') IS NOT NULL") == "t"


def document_store(trip: dict) -> Path | None:
    """This trip's kept originals — DOCUMENT_STORE_DIR/<trip_id> — when a store is configured.

    The same variable the relay writes originals under and the provisioner reads
    them from. The trip id is the only path component, and it has already been
    checked against TRIP_ID; the resolved directory must still sit directly under
    the root.
    """
    load_provisioning_env()
    root = os.environ.get("DOCUMENT_STORE_DIR", "").strip()
    if not root or not TRIP_ID.fullmatch(trip["id"]):
        return None
    base = Path(root).resolve()
    if (base / trip["id"]).is_symlink():
        # A link is somebody else's directory under this trip's name: the resolved path would pass the check below and
        # the documents step would remove what it points at (another trip's originals, say).
        raise Refused("the trip's document directory is a symbolic link; not followed, nothing was torn down",
                      "document_store_symlink")
    store = (base / trip["id"]).resolve()
    return store if store.parent == base else None


def kept_originals(store: Path | None) -> int:
    if not store or not store.is_dir():
        return 0
    return sum(1 for p in store.iterdir() if p.is_file() and not p.name.startswith("."))


def backup(trip: dict, trip_dir: Path, dest: Path, *, all_entries: bool = False) -> None:
    dest.mkdir(parents=True, exist_ok=True)
    os.chmod(dest, 0o700)
    home = PROFILES / trip["profile"]
    if home.is_dir():
        # Sockets cannot be archived and are runtime-only; skip them quietly.
        def regular(ti: tarfile.TarInfo) -> tarfile.TarInfo | None:
            return ti if (ti.isfile() or ti.isdir() or ti.issym()) else None
        with tarfile.open(dest / f"{trip['profile']}.tar.gz", "w:gz") as tar:
            tar.add(home, arcname=trip["profile"], filter=regular)
    plist = LAUNCH_AGENTS / f"ai.hermes.gateway-{trip['profile']}.plist"
    if plist.is_file():
        shutil.copy2(plist, dest / plist.name)
    # The bridge's own agents, which the bridge step deletes (and nothing else keeps).
    for _, agent in bridge_launch_agents(trip_dir):
        shutil.copy2(agent, dest / agent.name)
    if INTERVIEWER_CONFIG.is_file():
        shutil.copy2(INTERVIEWER_CONFIG, dest / "trip-intake-config.yaml")
    for table in ("trips", "telegram_chat_bindings", *DOCUMENT_TABLES):
        if table in DOCUMENT_TABLES and not table_exists(table):
            continue
        key = "id" if table == "trips" else "trip_id"
        rows = psql(f"SELECT row_to_json(r) FROM control_plane.{table} r WHERE {key} = '{trip['id']}'")
        (dest / f"db-{table}.jsonl").write_text(rows + "\n" if rows else "")
    # The originals themselves, as one archive: the uploads a trip was built from
    # are the one thing about it that cannot be regenerated.
    store = document_store(trip)
    # The request path removes the whole directory, so it archives the whole directory: a store holding only subfolders or
    # hidden files is archived like one holding files. The command line keeps its own count (originals only).
    if kept_originals(store) or (all_entries and store is not None and store.is_dir() and any(store.iterdir())):
        with tarfile.open(dest / "documents.tar.gz", "w:gz") as tar:
            tar.add(store, arcname=f"documents/{trip['id']}")
    for f in dest.iterdir():
        os.chmod(f, 0o600)


# An interview left open on a torn-down trip is still a session the relay
# works: it would warn it "about to close" and then close it, messaging the
# organizer's chat about a trip that no longer exists. Marking it expired is
# what the relay's own expiry does, without the message.
CLOSE_SESSIONS = ("UPDATE control_plane.intake_sessions SET expired_at = now() "
                  "WHERE trip_id = '{id}' AND expired_at IS NULL AND state <> 'confirmed'")

# The teardown pin (pin_gateway_off, below) is a statement about THIS trip. It
# is cleared in the very transaction that retires the trip, so it cannot outlive
# it: once teardown frees a slug, a new trip can be given the same profile name,
# and a pin left behind would darken it. (The decider also ignores a pin whose
# trip is not the one it is deciding, which covers a pin this step never got to
# clear.) Guarded: a database from before the companion_gateways migration has
# nothing to clear, and a bare UPDATE would fail the whole transaction.
CLEAR_TEARDOWN_PIN = """DO $clear$
BEGIN
  IF to_regclass('control_plane.companion_gateways') IS NOT NULL THEN
    WITH cleared AS (
      UPDATE control_plane.companion_gateways
         SET pin = NULL, pin_trip_id = NULL, pin_set_at = NULL, updated_at = now()
       WHERE pin = 'teardown' AND pin_trip_id = '{id}'
      RETURNING hermes_profile)
    INSERT INTO control_plane.companion_gateway_events (event, hermes_profile, trip_id, pin)
      SELECT 'PIN', hermes_profile, '{id}', 'clear' FROM cleared;
  END IF;
END
$clear$"""


# A group-binding token (issue #175, migration 0045) is issued into the
# organizer's DM and stays redeemable for up to its own TTL — 7 to 30 days —
# with nothing in `trips.lifecycle_state` to say the trip it names is gone.
# `redeemGroupBindingToken` now refuses it once the trip's slug reads
# `retired-...` (control-plane/api/src/group-binding.ts), but that still
# leaves a live token sitting in the table for someone to try, and try again,
# until it expires on its own. Revoking it here — the same moment its
# bindings and sessions close — is the proactive half of the same fix.
# `expires_at > now()` is not protecting a CHECK constraint (the table's
# `expires_at > created_at` cannot actually fire from this UPDATE in
# practice) — it is there so a token that is already expired is not written
# again for no reason.
#
# ORDER MATTERS: this runs FIRST in both transaction branches below, before
# the bindings-close and slug-rename, not after. `redeemGroupBindingToken`'s
# `INSERT INTO telegram_chat_bindings` takes a `FOR KEY SHARE` lock on the
# referenced `trips` row as a side effect of its foreign key — regardless of
# that function's own `NOT EXISTS` subquery correctly avoiding a direct lock
# on `trips`. With the revoke last, this transaction locked
# `telegram_chat_bindings`/`trips` first and `telegram_group_binding_tokens`
# last, while a concurrent `redeemGroupBindingToken` locked its token row
# first (via its own `FOR UPDATE`) and then, through the FK, waited on
# `trips` — tokens-then-trips here, trips-then-tokens there: a real
# `40P01: deadlock detected`, reproduced against Postgres by
# regression-planner. Revoking the token FIRST here matches the OTHER
# transaction's own lock order (token row, then anything that touches
# `trips`), so the two can only ever queue for the same row in the same
# order rather than each other's.
REVOKE_GROUP_TOKENS = ("UPDATE control_plane.telegram_group_binding_tokens SET expires_at = now() "
                       "WHERE trip_id = '{id}' AND expires_at > now()")

# A site invite is a way onto the trip too: the ones nobody has used yet are revoked, and every row is kept. Only `unused`:
# a redeemed invite is a person on the trip (revoking one ends their Telegram links, by trigger), and that is the "telegram
# links" step's job. It runs with the other revokes, before `trips`: redemption locks the invite row first and only then
# reaches `trips` through the foreign key.
REVOKE_SITE_INVITES = ("UPDATE control_plane.site_invites SET state = 'revoked', updated_at = now() "
                       "WHERE trip_id = '{id}' AND state = 'unused'")

# An interview link nobody has used is a way onto the trip too (it starts an interview): revoked, the row kept. Only
# `issued`: a consumed or expired link opens nothing. Its place is the lock order `executeClear` and the link's redemption
# take: after the tokens, BEFORE the sessions and `trips` (redemption locks the link's row first, then the trip, then writes
# the session). Under READ COMMITTED a redemption that won the row leaves it `consumed` for this statement to skip, and the
# session it committed is closed by the next statement.
REVOKE_ENROLLMENTS = ("UPDATE control_plane.interview_enrollments SET state = 'revoked' "
                      "WHERE trip_id = '{id}' AND state = 'issued'")

# WhatsApp (spec 625, S2). A one-time code (chat_binding_codes) is a way to bind a chat to this trip, so it is expired in
# the same transaction as everything else - and FIRST, before REVOKE_GROUP_TOKENS and every other statement: the code row
# is the first lock redemption takes (code row, then the binding, then `trips` through the foreign key), so teardown must
# queue for it in that same order or the two meet in a 40P01, the way issue #175's did.
#
# ROW ORDER (issue #661): a statement that locks several rows of one table with no ORDER BY visits them in whatever order its
# plan yields (heap order, index order), and `issueChatBindingCode` locks the same rows `ORDER BY created_at, id FOR UPDATE`. The
# two met in a real 40P01 in CI. The rows are therefore locked through a sorted sub-select, in the issuer's
# order; the outer UPDATE then writes rows it already holds. `executeClear` takes the same order (trip-clear.ts).
#
# GUARDED like CLEAR_TEARDOWN_PIN: a database from before the WhatsApp migration has no such table, and a bare UPDATE would
# fail the whole transaction for every Telegram trip. plpgsql plans a statement when it first runs, so the branch not taken
# is never resolved against the missing table.
EXPIRE_CHAT_BINDING_CODES = """DO $wa_codes$
BEGIN
  IF to_regclass('control_plane.chat_binding_codes') IS NOT NULL THEN
    UPDATE control_plane.chat_binding_codes SET state = 'expired'
     WHERE id IN (SELECT id FROM control_plane.chat_binding_codes
                   WHERE trip_id = '{id}' AND state = 'issued'
                   ORDER BY created_at, id FOR UPDATE);
  END IF;
END
$wa_codes$"""

# EVERY open WhatsApp binding, group or private, holds the chat's real address in `transport_address` (spec 625; for an old
# group it contains its creator's number), and the database both REQUIRES it on an open WhatsApp row and REFUSES it on a
# closed one. So a WhatsApp binding cannot be cleared first and closed after: it is CLOSED AND CLEARED IN ONE STATEMENT, here,
# with the same reason as every other binding. The statement after it (the shared close) then finds only Telegram rows.
# Guarded like the code expiry, for a database without the columns.
CLOSE_WHATSAPP_BINDINGS = """DO $wa_close$
BEGIN
  IF to_regclass('control_plane.chat_binding_codes') IS NOT NULL THEN
    UPDATE control_plane.telegram_chat_bindings
       SET closed_at = now(), closed_reason = 'trip_destroyed', transport_address = NULL, phone_last4 = NULL
     WHERE trip_id = '{id}' AND closed_at IS NULL AND platform = 'whatsapp';
  END IF;
END
$wa_close$"""

# The close every platform shares, run right after CLOSE_WHATSAPP_BINDINGS. It ALSO clears `transport_address` and
# `phone_last4` (#655 F6): under READ COMMITTED each statement takes a fresh snapshot, so a WhatsApp binding that a
# concurrent add-to-bind or code redemption commits BETWEEN the two statements is found here, open and holding its address,
# and closing it without clearing would trip the CHECK (23514) and abort the whole teardown. On a database without the
# columns it is the plain close it always was (the same guard as above; the branch not taken is never planned).
CLOSE_ALL_BINDINGS = """DO $close_all$
BEGIN
  IF to_regclass('control_plane.chat_binding_codes') IS NOT NULL THEN
    UPDATE control_plane.telegram_chat_bindings SET closed_at = now(), closed_reason = 'trip_destroyed', transport_address = NULL, phone_last4 = NULL
     WHERE trip_id = '{id}' AND closed_at IS NULL;
  ELSE
    UPDATE control_plane.telegram_chat_bindings SET closed_at = now(), closed_reason = 'trip_destroyed'
     WHERE trip_id = '{id}' AND closed_at IS NULL;
  END IF;
END
$close_all$"""


# The trip's gateway route (control_plane.runtime_routes): its hostname and LAN
# upstream are cleared and the route is suspended, so the runtime gateway
# answers the name with the same 404 as one that never existed — and so the
# unique public_host is free for the next trip that takes the slug. `suspended`
# is a state the table has always allowed; nothing deleted, the row and its
# route_ref stay. Guarded for a database from before the columns existed
# (migration runtime_route_hosts): there the route is only suspended, which is
# all it could say. A trip that never had a route row matches nothing.
#
# Runs after the group-binding revoke and the bindings close, before `trips`
# (rename branch): the row's only foreign key is to `trips`, and updating its
# other columns takes no lock on the parent, so it adds no edge to the lock
# order below — it is placed where a child table of `trips` already sits.
CLEAR_RUNTIME_ROUTE = """DO $route$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'control_plane'
               AND table_name = 'runtime_routes' AND column_name = 'public_host') THEN
    UPDATE control_plane.runtime_routes
       SET public_host = NULL, upstream_url = NULL, state = 'suspended', updated_at = now()
     WHERE trip_id = '{id}';
  ELSE
    UPDATE control_plane.runtime_routes SET state = 'suspended', updated_at = now()
     WHERE trip_id = '{id}';
  END IF;
END
$route$"""


# The deletion request also ends the Telegram access the trip's people hold (spec, "How it runs" point 4, third bullet;
# AC-15's "no live token or code remains"). The operator's command line never did, and still does not: an operator tearing
# down a test trip is not a family's trip going away.
#
#   telegram_organizer_trip_links, telegram_member_links   a person's Telegram link to THIS trip: revoked
#   web_sessions.telegram_link_id                          the sessions those links minted: ended, whichever link of
#                                                          the trip (live or revoked a moment ago) minted them, so a
#                                                          re-run ends a session the first run's race missed
#
# IT IS A STEP OF ITS OWN, with a transaction of its own, right after "database" (H3). It used to be a statement of the
# database step's transaction, and there it deadlocked with two live writers: a member's removal that records the removed
# username (its foreign key takes FOR KEY SHARE on `trips`, then the membership-end trigger wants the link rows) and an
# invite redemption (a membership insert takes the same share, then the trip-password trigger wants the link rows). This
# transaction held the link rows and then updated `trips` - the slug is in a unique index, so that is a key update, which
# conflicts with FOR KEY SHARE - the opposite order of both, a real 40P01 in either direction. Out of that transaction it
# never touches `trips`, so there is no edge to cycle on; and it locks the rows of each table in id order, first, so two
# runs (or a run and an owner's Unlink that holds one link) meet in one order.
#
# The reason is 'membership_ended', and what that value does is READ, not assumed (2026-12-27): the restore path
# (telegram-link-token.ts, telegram-mini-app.ts) offers only 'owner_unlinked' rows, so a link ended this way is never
# brought back by an owner's Restore, which is what a removed trip needs; the dashboard readers join ACTIVE membership
# and live links, so a revoked row is invisible to them; and the one thing that reads the value back, the
# membership-end trigger (migrations 20261022120000 and 20261023120000), only re-ends sessions and demotes bot person links
# when a MEMBERSHIP changes, which this statement never does (the trip_memberships rows stay as the record of who was
# on the trip). Neither table's CHECK list has a reason for "the trip was removed" ('owner_unlinked', 'membership_ended',
# 'main_telegram_replaced' / 'owner_unlinked', 'trip_password_changed', 'membership_ended', 'invite_revoked'); a
# dedicated one would need a migration, which is not part of this slice.
#
# Sessions: only those a link OF THIS TRIP minted are ended (`telegram_link_id` in the trip's two link tables). A session
# minted by a legacy account-wide link (telegram_organizer_links, pre-per-trip) names that older id and spans the owner's
# other trips; ending it here would sign the person out of trips that are not going away. Its reach into THIS trip is
# decided live from the per-trip links (readSessionScope), which are all revoked by the statements below.
#
# Idempotent: only rows still live are revoked, and the sessions of every link of the trip are ended whenever they are
# still live. NOT guarded with to_regclass the way the WhatsApp statements are: this path exists only on a database that
# has the deletion-request table, which is newer than both link tables, and a guard here would turn a missing table into
# a silent skip - the failure this repository keeps paying for. A missing table fails the transaction, loudly.
# The last line it prints is "organizer_links|member_links|sessions", the counts of what THIS run changed.
REVOKE_TELEGRAM_LINKS = """BEGIN;
SELECT count(*) FROM (SELECT id FROM control_plane.telegram_organizer_trip_links WHERE trip_id = '{id}' ORDER BY id FOR UPDATE) l;
SELECT count(*) FROM (SELECT id FROM control_plane.telegram_member_links WHERE trip_id = '{id}' ORDER BY id FOR UPDATE) l;
WITH organizer AS (
  UPDATE control_plane.telegram_organizer_trip_links
     SET revoked_at = now(), revoked_reason = 'membership_ended'
   WHERE trip_id = '{id}' AND revoked_at IS NULL RETURNING 1),
member AS (
  UPDATE control_plane.telegram_member_links
     SET revoked_at = now(), revoked_reason = 'membership_ended'
   WHERE trip_id = '{id}' AND revoked_at IS NULL RETURNING 1),
sessions AS (
  UPDATE control_plane.web_sessions
     SET revoked_at = now()
   WHERE revoked_at IS NULL AND telegram_link_id IN (
           SELECT id FROM control_plane.telegram_organizer_trip_links WHERE trip_id = '{id}'
           UNION
           SELECT id FROM control_plane.telegram_member_links WHERE trip_id = '{id}') RETURNING 1)
SELECT (SELECT count(*) FROM organizer) || '|' || (SELECT count(*) FROM member) || '|' || (SELECT count(*) FROM sessions);
COMMIT;"""

RENAME_SLUG = """UPDATE control_plane.trips SET slug = '{new}', updated_at = now()
 WHERE id = '{id}' AND slug = '{slug}'"""

#: The database step's statements, IN THE ORDER THEY RUN, by name. The transaction is built from this list and nothing
#: else, so a test that reads it (AC-16) is reading what runs. Why each position is where it is is on the statement's own
#: comment above: the code expiry, the token revoke, the invite revoke and the interview-link revoke come FIRST (the lock
#: order redemption takes, issue #175, #387, #661), the closes after those, `trips` after all of them, the pin clear LAST (#349/#461). The owner's request's Telegram
#: link revoke is NOT in this list: it is the step after "database", in a transaction of its own (see REVOKE_TELEGRAM_LINKS).
DB_ORDER = ("expire_codes", "revoke_group_tokens", "revoke_site_invites", "revoke_enrollments", "close_sessions",
            "close_whatsapp", "close_all_bindings", "clear_runtime_route", "rename_slug", "clear_pin")
DB_SQL = {
    "expire_codes": EXPIRE_CHAT_BINDING_CODES, "revoke_group_tokens": REVOKE_GROUP_TOKENS,
    "revoke_site_invites": REVOKE_SITE_INVITES, "revoke_enrollments": REVOKE_ENROLLMENTS, "close_sessions": CLOSE_SESSIONS,
    "close_whatsapp": CLOSE_WHATSAPP_BINDINGS, "close_all_bindings": CLOSE_ALL_BINDINGS,
    "clear_runtime_route": CLEAR_RUNTIME_ROUTE, "rename_slug": RENAME_SLUG, "clear_pin": CLEAR_TEARDOWN_PIN,
}


def db_statements(*, already_retired: bool) -> tuple[str, ...]:
    """DB_ORDER minus what this trip does not run: a slug already `retired-...` is not renamed again."""
    return tuple(name for name in DB_ORDER if not (name == "rename_slug" and already_retired))


def revoke_telegram_links(trip_id: str) -> dict:
    """The owner's request only: end the Telegram links of the trip and the sessions they minted, in a transaction of its own.
    Returns what this run changed. Safe to run again."""
    if not TRIP_ID.fullmatch(trip_id):
        raise Refused("unsafe trip id", "unsafe_trip_id")
    said = [line for line in psql(REVOKE_TELEGRAM_LINKS.format(id=trip_id)).splitlines()
            if re.fullmatch(r"[0-9]+\|[0-9]+\|[0-9]+", line.strip())]
    if len(said) != 1:      # psql also prints command tags (BEGIN, COMMIT) around the one line that matters
        raise RuntimeError("the link revoke did not say what it changed")
    organizer, member, sessions = (int(p) for p in said[0].strip().split("|"))
    return {"organizer_links": organizer, "member_links": member, "sessions": sessions}


def retire_in_db(trip: dict) -> str:
    # LOCK ORDER (issue #387), both branches: group-binding tokens, site invites,
    # interview links (enrollments), intake sessions, chat bindings, the gateway
    # route (CLEAR_RUNTIME_ROUTE),
    # `trips` (rename branch), then the teardown-pin
    # clear LAST. It must agree with `executeClear` (control-plane/api/src/
    # trip-clear.ts: tokens, enrollments, sessions, bindings, `trips` LAST) and
    # `redeemGroupBindingToken` (token row first). The sessions used to be
    # closed AFTER the `trips` slug update - the opposite of executeClear - and
    # the two met in a real 40P01 on a trip with a live unconfirmed session.
    # The pin clear touches `companion_gateways` only and has no order against
    # `trips`; keep it the last statement (#349/#461).
    #
    # One transaction, not bare calls: separate `psql()` calls can die between
    # any two of them, and a process that dies between the binding-close and
    # the token-revoke leaves exactly the gap this whole task exists to close -
    # bindings and sessions gone, a live group-binding token still sitting in
    # the table. The revoke runs FIRST - see REVOKE_GROUP_TOKENS's comment for
    # why the order avoids a real deadlock against redeemGroupBindingToken. The
    # statements, and their order, are DB_ORDER.
    retired = trip["slug"].startswith("retired-")
    new = trip["slug"]
    if not retired:
        base = f"retired-{trip['orig']}-{datetime.now():%Y%m%d}"
        new = base
        for n in range(2, 20):
            if psql(f"SELECT count(*) FROM control_plane.trips WHERE slug = '{new}'") == "0":
                break
            new = f"{base}-{n}"
    body = ";\n".join(DB_SQL[name].format(id=trip["id"], new=new, slug=trip["slug"])
                      for name in db_statements(already_retired=retired))
    psql(f"BEGIN;\n{body};\nCOMMIT;")
    return new


#: The advisory lock the worker's gateway reconciler, vm-release.py and this
#: script all take, named to hashtext() by this exact text.
GATEWAY_LOCK_TEXT = "control_plane.companion_gateways"


def pin_gateway_off(trip: dict) -> str:
    """Pin the trip's companion gateway OFF (reason TEARDOWN) in the control
    plane's own record, under the same advisory lock the reconciler holds for a
    sweep. Returns "pinned", or "no-table" on a database from before the
    companion_gateways migration (nothing there decides which gateways run).

    WHY FIRST, AND WHY UNDER THE LOCK. The reconciler (control_plane_worker/
    gateway_reconcile.py) starts a gateway that should run. This script stops
    the gateway, and then the database step retires the trip - and between the
    two a sweep that has not yet seen the retirement would start it again, and
    the allowlist/uninstall work above it would be undone by a process nobody is
    watching. The pin is the decision "this one is down" written where the
    reconciler reads it; taking the lock means any sweep that read the facts
    before the pin landed has FINISHED before the pin does, and every sweep after
    it sees the pin. A pin that cannot be written within 120s raises: teardown
    stops here, before it has torn anything down.

    One transaction: the lock is a transaction lock, released by COMMIT or by
    the connection ending, so a crash cannot leave it held.
    """
    profile = trip["profile"]
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{1,62}", profile) or not TRIP_ID.fullmatch(trip["id"]):
        raise Refused(f"unsafe profile or trip id for the gateway pin: {profile!r} {trip['id']!r}", "unsafe_profile")
    if not table_exists("companion_gateways"):
        return "no-table"
    psql(f"""BEGIN;
SET LOCAL lock_timeout = '120s';
SELECT pg_advisory_xact_lock(hashtext('{GATEWAY_LOCK_TEXT}'));
INSERT INTO control_plane.companion_gateways
  (hermes_profile, trip_id, kind, desired, reason, pin, pin_trip_id, pin_set_at)
VALUES ('{profile}', '{trip['id']}', 'companion', 'stopped', 'TEARDOWN', 'teardown', '{trip['id']}', now())
ON CONFLICT (hermes_profile) DO UPDATE
  SET trip_id = excluded.trip_id, desired = 'stopped', reason = 'TEARDOWN', pin = 'teardown',
      pin_trip_id = excluded.pin_trip_id, pin_set_at = now(),
      decided_at = CASE WHEN companion_gateways.desired = 'stopped' AND companion_gateways.reason = 'TEARDOWN'
                        THEN companion_gateways.decided_at ELSE now() END,
      justified_by = '{{}}', confirmations = 1, updated_at = now();
INSERT INTO control_plane.companion_gateway_events (event, hermes_profile, trip_id, pin)
VALUES ('PIN', '{profile}', '{trip['id']}', 'teardown');
COMMIT;""")
    return "pinned"


def confirm_gateway_down(profile: str, *, seconds: float = 30.0, loaded=None, stop=None,
                         sleep=time.sleep, monotonic=time.monotonic) -> bool:
    """The LAST gateway step of a teardown: is the gateway really down now?

    The reconciler's start can be in flight on the host for minutes (the sweep
    does not hold its lock while it waits), and a start that was already running
    when the pin landed can finish AFTER this script stopped the gateway. The
    pin makes the reconciler stop such a gateway at once when it notices; this
    is the other half - the teardown does not report success while a gateway is
    still up. Polls for `seconds`, issuing a stop whenever it is still loaded,
    and returns whether it ended down. Best effort at the very end: the profile
    may already be deleted, in which case there is nothing for a stop to reach
    and the answer is whatever the process table says."""
    loaded = loaded or gateway_loaded
    stop = stop or _stop_gateway
    deadline = monotonic() + seconds
    while True:
        if not loaded(profile):
            return True
        stop(profile)
        if monotonic() >= deadline:
            return not loaded(profile)
        sleep(2)


def _stop_gateway(profile: str) -> None:
    if MACOS:
        subprocess.run(["launchctl", "bootout", f"gui/{os.getuid()}/ai.hermes.gateway-{profile}"],
                       capture_output=True)
    else:
        subprocess.run([hermes(), "-p", profile, "gateway", "stop"], capture_output=True, text=True,
                       stdin=subprocess.DEVNULL)



# ── what the request-driven path adds: the interviewer's quiet, and the group notice ──────────────────────────────────

class LeaseLost(Exception):
    """The request's lease ended while a step was waiting. Nothing after that step may run under it."""


#: Spec, "How it runs" point 6. The allowlist step restarts the interviewer, which serves EVERY organizer's interview;
#: an operator picks the moment, an organizer's click does not. So, on the request-driven path only and only when the
#: profile is on the list: wait until no OTHER trip's interview has had a turn in the last five minutes, for up to an
#: hour, then go ahead and say the wait was cut short. (Whether a restart loses a turn in flight is S3's to verify; until
#: then the wait is the safe side.)
INTERVIEWER_QUIET_SECONDS = 300
INTERVIEWER_WAIT_LIMIT = 3600
INTERVIEWER_POLL_SECONDS = 15


def interviewer_busy(trip_id: str) -> int:
    """Open, unconfirmed interviews of OTHER trips with a turn inside the quiet window (`updated_at` moves on every turn).
    This trip's own interview is closed by the database step a moment later, so it never holds the wait."""
    if not TRIP_ID.fullmatch(trip_id):
        raise Refused("unsafe trip id", "unsafe_trip_id")
    return int(psql(
        "SELECT count(*) FROM control_plane.intake_sessions "
        f"WHERE trip_id <> '{trip_id}' AND expired_at IS NULL AND state <> 'confirmed' "
        f"AND updated_at > now() - interval '{INTERVIEWER_QUIET_SECONDS} seconds'") or 0)


def wait_for_quiet_interviewer(trip_id: str, *, sleep: Callable[[float], None], monotonic: Callable[[], float],
                               recheck: Callable[[], bool] | None = None) -> dict:
    """Counts for the step: seconds waited, and whether the hour ran out first. `recheck` is asked on every poll and
    once more at the end: a wait of up to an hour outlives a lease unless somebody renews it, and a step must not
    restart the interviewer for a request that no longer holds one."""
    started = monotonic()
    while interviewer_busy(trip_id) > 0:
        waited = monotonic() - started
        if waited >= INTERVIEWER_WAIT_LIMIT:
            return {"waited_s": int(waited), "gave_up": 1}
        sleep(min(INTERVIEWER_POLL_SECONDS, INTERVIEWER_WAIT_LIMIT - waited))
        if recheck is not None and not recheck():
            raise LeaseLost()
    if recheck is not None and not recheck():
        raise LeaseLost()
    return {"waited_s": int(monotonic() - started), "gave_up": 0}


#: Owner's wording, spec "The dashboard flow" (group.notice and group.notice.archive), Hebrew singular and gender-neutral.
#: One line, in the trip's language, to each open Telegram GROUP binding. Nothing to a private chat, nothing to WhatsApp
#: (owner, 2026-12-25: "yes, one line to Telegram, nothing to WhatsApp").
GROUP_NOTICE = {
    ("remove", "en"): "This trip was removed. Its site and companion are closed.",
    ("remove", "he"): "הטיול הוסר. האתר והעוזר שלו נסגרו.",
    ("archive", "en"): "This trip was moved to the archive. Its site and companion are closed.",
    ("archive", "he"): "הטיול הועבר לארכיון. האתר והעוזר שלו נסגרו.",
}
TELEGRAM_GROUP_CHAT_ID = re.compile(r"^-[0-9]{1,20}$")
_TELEGRAM_TOKEN = re.compile(r"^[0-9]{3,20}:[A-Za-z0-9_-]{20,100}$")
# The sender's URL receives the bot token. Telegram's own API, or this machine's loopback (a stand-in): nothing else, and no
# other https host, whoever wrote the variable (a provisioning.env line sets it for the process too).
_TELEGRAM_ROOT = re.compile(r"https://api\.telegram\.org|http://(127\.0\.0\.1|localhost|\[::1\])(:[0-9]{1,5})?")


def notice_text(choice: str, language: str) -> str:
    return GROUP_NOTICE[("archive" if choice == "archive" else "remove", "he" if language == "he" else "en")]


class SenderUnavailable(Exception):
    """No way to send. The message is a closed code, never a path or a value."""


def telegram_sender(environ=None, *, urlopen=None) -> Callable[[str, str], None]:
    """`send(chat_id, text)` for one Telegram sendMessage, or SenderUnavailable. The bot token is read from the file the
    deployment names in KINERARY_TELEGRAM_TOKEN_FILE and exists only inside the closure: it is never on an argv, never in
    a log line and never in an exception's text (a urllib error can carry the URL, and the URL carries the token, so
    callers log the exception's CLASS only). Unset means no sender: the notice is then reported as not sent, loudly, and
    the close goes on."""
    environ = os.environ if environ is None else environ
    urlopen = urlopen or urllib.request.urlopen
    token_file = (environ.get("KINERARY_TELEGRAM_TOKEN_FILE") or "").strip()
    if not token_file:
        raise SenderUnavailable("no_token_file")
    try:
        token = Path(token_file).read_text(encoding="utf-8").strip()
    except OSError:
        raise SenderUnavailable("token_unreadable") from None
    if not _TELEGRAM_TOKEN.fullmatch(token):
        raise SenderUnavailable("token_malformed")
    root = (environ.get("TELEGRAM_API_ROOT") or "https://api.telegram.org").rstrip("/")
    if not _TELEGRAM_ROOT.fullmatch(root):
        raise SenderUnavailable("api_root_refused")   # it receives the token: Telegram's own API, or this machine's own loopback

    def send(chat_id: str, text: str) -> None:
        request = urllib.request.Request(
            f"{root}/bot{token}/sendMessage", method="POST", headers={"Content-Type": "application/json"},
            data=json.dumps({"chat_id": int(chat_id), "text": text}).encode("utf-8"))
        with urlopen(request, timeout=15) as response:
            payload = json.loads(response.read().decode("utf-8"))
        if payload.get("ok") is not True:
            raise RuntimeError("telegram_refused")
    return send


def open_telegram_groups(trip_id: str) -> list[str]:
    if not TRIP_ID.fullmatch(trip_id):
        raise Refused("unsafe trip id", "unsafe_trip_id")
    rows = psql(
        "SELECT chat_id FROM control_plane.telegram_chat_bindings "
        f"WHERE trip_id = '{trip_id}' AND platform = 'telegram' AND chat_id ~ '^-[0-9]{{1,20}}$' AND closed_at IS NULL "
        "ORDER BY created_at, id")
    return [row for row in rows.splitlines() if TELEGRAM_GROUP_CHAT_ID.fullmatch(row)]


def trip_language(trip_id: str) -> str:
    """The trip's language, "he" or "en", read the way the router reads it (chat-router.ts tripLanguage): a group has no
    language of its own, and anything that is not "he" is English."""
    if not TRIP_ID.fullmatch(trip_id):
        raise Refused("unsafe trip id", "unsafe_trip_id")
    return "he" if psql(f"SELECT companion_intro ->> 'language' FROM control_plane.trips WHERE id = '{trip_id}'") == "he" else "en"


def log(message: str) -> None:
    """stderr only, and only closed codes and counts: the host's log is not a place for names."""
    sys.stderr.write(f"trip-teardown: {message}\n")
    sys.stderr.flush()


# ── what a run holds, and what a step says ────────────────────────────────────────────────────────────────────────────

DONE, NOTHING, FAILED = "done", "nothing to do", "failed"
OK, BAD, QUIET = "ok", "bad", "quiet"
_MARKS = {OK: f"{GREEN}✓{RESET}", BAD: f"{RED}✗{RESET}", QUIET: f"{DIM}·{RESET}"}


# Plain classes, not @dataclass: this module is also loaded by path without being registered in sys.modules (the tests
# and the scripts that wrap it do), and a dataclass under `from __future__ import annotations` looks its own module up there.
class Outcome:
    """One step's answer. `result` is DONE, NOTHING or FAILED. `counts` holds numbers only and `code` a fixed word: the
    forced command reports these and never a name, a path, a chat id or a secret. `fails_cli` is for the one step
    (gateway) whose own failure the command line has always left to the final confirmation: None means "as `result`".
    `abort` is the command line's refusal text; the run stops there."""

    def __init__(self, result: str = NOTHING, counts: dict | None = None, code: str | None = None,
                 fails_cli: bool | None = None, abort: str | None = None) -> None:
        self.result, self.counts, self.code, self.fails_cli, self.abort = result, counts or {}, code, fails_cli, abort


class Run:
    """One teardown in progress: the trip, who is asking, what prepare() found and what the steps leave behind.
    `mode` is "cli" (the operator's command) or "request" (the owner's confirmed deletion request); `out` is where the
    command line prints, and the request path leaves it None so nothing but the forced command's one JSON object is
    ever written to stdout. `built` False means nothing was ever built on this host, so no host step makes a call (AC-24)."""

    def __init__(self, trip: dict, mode: str = "cli", keep_container: bool = False, settle_seconds: int = 70,
                 choice: str | None = None) -> None:
        self.trip, self.mode, self.keep_container, self.settle_seconds, self.choice = (
            trip, mode, keep_container, settle_seconds, choice)
        # injectable, so a test needs no network, no clock and no sleep
        self.out: Callable[[str], None] | None = None
        self.send_telegram: Callable[[str, str], None] | None = None
        self.recheck: Callable[[], bool] | None = None
        self.sleep: Callable[[float], None] | None = None
        self.monotonic: Callable[[], float] | None = None
        # what prepare() finds
        self.trip_dir: Path | None = None
        self.topology_path: Path | None = None
        self.topo = self.prov = self.container = self.cinfo = None
        self.topo_vmid = ""
        self.b: tuple | None = None
        self.agents: list = []
        self.shared_route: Path | None = None
        self.store: Path | None = None
        self.nfs_root = ""
        self.originals = 0
        self.store_entries = 0          # everything in the document directory, hidden files and subfolders too (request path)
        self.prior_steps: list = []     # the request row's own record of earlier runs' steps (request path)
        self.requested_at: float | None = None   # when the request was made (epoch seconds; request path)
        # Set when another trip's row holds the slug this trip's resources are named by (request path, R2.1): nothing under
        # that name is this trip's, so the steps that name it are refused and the steps keyed by the trip's id still run.
        self.slug_conflict: Refused | None = None
        self.built = True
        # what the steps leave
        self.stamp = ""
        self.dest: Path | None = None
        self.kept: dict | None = None
        self.failed = False

    @property
    def profile(self) -> str:
        return self.trip["profile"]

    @property
    def orig(self) -> str:
        return self.trip["orig"]

    def say(self, mark: str, text: str) -> None:
        if self.out:
            self.out(f"  {_MARKS[mark]} {text}")

    def raw(self, text: str) -> None:
        if self.out:
            self.out(text)


def _earlier_run_did(prior_steps: list, names: tuple) -> bool:
    """Did an earlier run of this very request record one of these steps as done? The request row's own `steps` is the only
    memory a re-run has; an entry that is not a step record is ignored."""
    return any(isinstance(e, dict) and e.get("name") in names and e.get("result") == DONE for e in prior_steps)


def _infra_known_gone(prior_steps: list) -> bool:
    """Did an earlier run take the infrastructure down, with no later run finding it still there? A run that failed AT infra
    after one that did it saw something, so the old "done" no longer proves anything. `slug_taken` never looked."""
    looked = [e for e in prior_steps if isinstance(e, dict) and e.get("name") == "infra"
              and (e.get("result") == DONE or (e.get("result") == FAILED and e.get("code") != "slug_taken"))]
    if looked and looked[-1].get("result") == FAILED:
        return False
    return _earlier_run_did(prior_steps, ("infra", "deploy dir"))


def _last_earlier(prior_steps: list, name: str) -> dict | None:
    found = [e for e in prior_steps if isinstance(e, dict) and e.get("name") == name]
    return found[-1] if found else None


def _count(entry: dict, key: str) -> int:
    value = (entry.get("counts") or {}).get(key, 0) if isinstance(entry.get("counts"), dict) else 0
    return value if isinstance(value, int) and not isinstance(value, bool) else 0


def check_slug_is_not_anothers(trip: dict) -> None:
    """Both callers. A RETIRED trip still names its directories, container and profile by its old slug, and once that slug
    is free a new trip may take it: everything under that name is then the NEW trip's. A re-run of the old trip's teardown
    would remove it (the container by name, the deploy directory, the profile). So a trip whose row no longer holds the
    slug its resources are named by is refused while anybody else's row holds it (H1)."""
    orig = trip["orig"]
    if orig == trip["slug"]:
        return
    if not SLUG.fullmatch(orig):
        raise Refused("unsafe original slug", "unsafe_slug")
    other = psql(f"SELECT count(*) FROM control_plane.trips WHERE slug = '{orig}' AND id <> '{trip['id']}'")
    if other and int(other) > 0:
        raise Refused(f"another trip now holds the slug {orig!r} that this retired trip's resources were named by; "
                      "what is under that name is not this trip's", "slug_taken")


def check_topology_is_this_trips(trip: dict, topo, *, legacy_ok: bool = True) -> None:
    """Both callers, an LXC topology. Its data directory names the trip it was built for: by id (every trip built since the
    id naming) or by slug (earlier trips). A directory named by ANOTHER trip's id is that trip's (H1); one named by anything
    else is not a name this trip ever had. A slug-named one is this trip's only while nobody else holds the slug, which
    check_slug_is_not_anothers has asked; `legacy_ok` False (a topology found in retired-trips/) takes the id only."""
    named = str(topo.lxc.nfs_host_dir).rstrip("/").rsplit("/", 1)[-1]
    if named == trip["id"] or (legacy_ok and named == trip["orig"]):
        return
    raise Refused(f"the topology's data directory is named {named!r}, which is neither this trip's id nor its slug",
                  "topology_not_this_trip")


def _load_topology(run: "Run", trip: dict, path: Path, *, keep_container: bool, mode: str, legacy_ok: bool = True) -> None:
    """Read the topology at `path` into `run` and refuse what is not this trip's. Raises Refused. Used for the deploy
    directory's own topology and, on the request path, for the one a half-finished run left in retired-trips/."""
    import yaml
    orig = trip["orig"]
    put_repo_on_path()
    from provisioning.models import load_topology
    raw = yaml.safe_load(path.read_text())
    run.topo = topo = load_topology(raw)
    if is_vm_container(topo):
        # No Proxmox, NPM or Cloudflare: nothing here builds the provisioner (and its credentials). Everything that
        # can be refused is refused NOW, before the backup, the pin or any stop: a keep that has nothing to keep, a host
        # this machine cannot reach, a topology that is not this trip's.
        if keep_container:
            raise Refused(f"--keep-container does not apply to a vm-container trip ({orig}): its site is a "
                          "Docker container with nothing to rename, and its directory on the document store is kept anyway. "
                          "Run the teardown without it.", "keep_container_not_applicable")
        load_provisioning_env()      # the bridge-route step reads vm.env's KINERARY_SHARED_BRIDGE_ROUTES_DIR
        try:
            run.cinfo = _client().container_info(raw, orig)
        except _client().ClientConfigError as exc:
            raise Refused(f"{path} does not describe {orig} ({exc})", "topology_mismatch") from None
        if run.cinfo.trip_id != trip["id"] or not topo.public_host.startswith(f"{orig}."):
            raise Refused(f"{path} does not describe {orig} (its directory is "
                          f"{run.cinfo.trip_id}, its host {topo.public_host}); not this trip's container",
                          "topology_mismatch")
        run.container = container_adapter()
    else:
        if mode == REQUEST:
            # The command line falls back to this house's addresses; the forced command must not (hard rule 6).
            load_provisioning_env()
            if not all(_setting(name) for name in LXC_ENV):
                raise Refused("the Proxmox host settings are not all set for this host", "provisioner_unconfigured")
        # Built for THIS topology: no NPM or Cloudflare adapter (or credential)
        # for one that has no such section.
        run.prov = build_provisioner(topo)
        if topo.lxc.name != expected_lxc_name(orig) or not topo.public_host.startswith(f"{orig}."):
            raise Refused(f"{path} does not describe {orig} ({topo.lxc.name}, {topo.public_host})",
                          "topology_mismatch")
        check_topology_is_this_trips(trip, topo, legacy_ok=legacy_ok)
        run.topo_vmid = str((raw.get("proxmox") or {}).get("vmid") or "")
    run.topology_path = path


_RETIRED_STAMP = re.compile(r"\d{8}-\d{6}")
#: A directory's stamp is read to the second, and a clock can be a little apart from the database's.
STAMP_SLACK_SECONDS = 5


def _stamp_epoch(stamp: str) -> float | None:
    try:
        return datetime.strptime(stamp, "%Y%m%d-%H%M%S").timestamp()        # the host's own local time, as execute() wrote it
    except ValueError:
        return None


def retired_topologies(orig: str) -> list[tuple[str, Path]]:
    """(stamp, topology.yaml) of every directory `retired-trips/<orig>-<stamp>/` that holds one, newest first. The deploy
    directory step moves a trip's directory there; a run cut off right after it left that directory as the only record of
    where the trip was built. A symlink is not evidence of anything and is skipped."""
    root = DEPLOY_ROOT / "retired-trips"
    if root.is_symlink() or not root.is_dir():
        return []
    found = []
    for d in root.iterdir():
        stamp = d.name[len(orig) + 1:]
        if not d.name.startswith(orig + "-") or not _RETIRED_STAMP.fullmatch(stamp):
            continue
        topology = d / "topology.yaml"
        if d.is_symlink() or not d.is_dir() or topology.is_symlink() or not topology.is_file():
            continue
        found.append((stamp, topology))
    return sorted(found, reverse=True)


def recover_retired_topology(run: "Run", trip: dict) -> bool:
    """A built trip whose own deploy directory is gone: is the proof of where it was built on disk in retired-trips/?
    The proof is a topology that names THIS trip: by its id (a vm-container's trip_id, an LXC's data directory), or, for an
    earlier trip whose data directory is named by its slug, only when the directory was made at or after the request (so it
    is not an older trip's under the same name) - and nobody else holds the slug, which prepare() has already asked.
    True when one was found and loaded into `run`; the steps then ask the host again whether the container is still there."""
    for stamp, path in retired_topologies(trip["orig"]):
        made = _stamp_epoch(stamp)
        legacy_ok = bool(run.requested_at is not None and made is not None
                         and made >= run.requested_at - STAMP_SLACK_SECONDS)
        try:
            _load_topology(run, trip, path, keep_container=False, mode=REQUEST, legacy_ok=legacy_ok)
            return True
        except Refused:
            run.topo = run.prov = run.container = run.cinfo = None
            run.topo_vmid = ""
    return False


def prepare(trip: dict, *, mode: str = "cli", keep_container: bool = False, settle_seconds: int = 70,
            choice: str | None = None, prior_steps: list | None = None, requested_at: float | None = None) -> Run:
    """Everything that can be refused BEFORE the plan, the backup, the pin or any stop. Raises Refused; changes nothing."""
    run = Run(trip, mode=mode, keep_container=keep_container, settle_seconds=settle_seconds, choice=choice)
    run.prior_steps = list(prior_steps or [])
    run.requested_at = requested_at
    orig = trip["orig"]
    try:
        check_slug_is_not_anothers(trip)
    except Refused as exc:
        if mode != REQUEST:
            raise
        run.slug_conflict = exc
    run.trip_dir = DEPLOY_ROOT / "trips" / orig
    run.topology_path = run.trip_dir / "topology.yaml"
    if run.slug_conflict is not None:
        pass        # whatever is under this name is the other trip's: it is not read, and the steps that name it are refused
    elif run.topology_path.is_file():
        _load_topology(run, trip, run.topology_path, keep_container=keep_container, mode=mode)

    elif mode == REQUEST and choice == "remove_all" and not _infra_known_gone(run.prior_steps):
        # A built trip with no topology on disk cannot say WHERE it was built, so every host step would answer "nothing to
        # do" over a container that may be running (a deploy root that is set but wrong looks exactly like this). Unless an
        # earlier run of this very request already took the infrastructure down, that is a failure, not an answer (H5).
        counts = psql(f"SELECT count(*) FILTER (WHERE state = 'succeeded') || '|' || count(*) FROM control_plane.jobs "
                      f"WHERE trip_id = '{trip['id']}' AND job_type = 'provision'")
        succeeded, _, total = (counts or "0|0").partition("|")
        # A trip registered by hand has no job, but only a site that is up reaches these states.
        built = int(succeeded or 0) > 0 or trip["lifecycle_state"] in REFUSED_STATES | {"ready_private"}
        if built:
            # A run cut off after the deploy directory moved, before anything was recorded, left the proof in retired-trips/:
            # without it a re-run would be refused for ever. The topology there is asked what the topology here is asked.
            if not recover_retired_topology(run, trip):
                raise Refused("this trip was provisioned but its topology is not on this host; where it was built is unknown",
                              "topology_missing")
        elif int(total or 0) > 0 and not (DEPLOY_ROOT / "trips").is_dir():
            # Every build failed, so nothing says a container exists - but this host has no `trips` directory at all, which is
            # what a deploy root that is set and wrong looks like, and a container may be up under it.
            raise Refused("the deploy root holds no trips directory, and this trip was built at least once; it is not "
                          "this host's deploy root", "deploy_root_unrecognised")

    if run.slug_conflict is None:
        run.b = bridge(run.trip_dir)
        run.agents = bridge_launch_agents(run.trip_dir)
        run.shared_route = shared_bridge_route(orig)
    run.store = document_store(trip)
    run.nfs_root = os.environ.get("KINERARY_NFS_ROOT", "").strip()
    if run.cinfo is not None and run.store is not None and run.nfs_root:
        # The documents step removes the kept originals' directory with rmtree. For a vm-container trip the trip's
        # own directory on the store is the one thing a teardown keeps: if the two are the same place, refuse now.
        trip_store = Path(run.nfs_root) / run.cinfo.trip_id
        if run.store.resolve() == trip_store.resolve() or trip_store.resolve() in run.store.resolve().parents:
            raise Refused(f"the document store for kept originals ({run.store}) is, or is inside, the trip's own "
                          f"directory ({trip_store}); removing the originals would remove the trip's data. Nothing was torn down.",
                          "document_store_overlap")
    run.originals = kept_originals(run.store)
    if mode == REQUEST:
        run.store_entries = len(list(run.store.iterdir())) if run.store is not None and run.store.is_dir() else 0
    if mode == REQUEST and choice == "delete_draft":
        # AC-24: a DRAFT is a trip that was never built, and what this trip owns on THIS host is read from the local
        # filesystem only. A draft with no deploy directory, companion profile or bridge has nothing for any host step to do,
        # and asking the companion host or the Proxmox host "is anything of it there?" is the call AC-24 forbids. An
        # uploaded document is NOT a trace of a build: it is in this machine's document store, the documents step removes it
        # without calling anything, and it must not make the run pin a gateway or ask a host. It is NOT done for
        # `remove_all`: a trip that was built and is half torn down by a failed run has lost these local traces already,
        # and a re-run that read "never built" from their absence would report every host step "nothing to do" with a
        # gateway or a container still up. A removal asks the hosts, as the command line always did.
        run.built = bool(run.trip_dir.is_dir() or (PROFILES / trip["profile"]).is_dir()
                         or run.b is not None or run.agents or run.shared_route is not None)
    if run.slug_conflict is not None:
        run.built = False       # what is under the slug is not this trip's: no host step may be asked about it
    return run


def check_live_infra(run: Run, state: dict) -> None:
    """The refusals that need what is running now: the live container is the topology's, NPM forwards to this trip's host."""
    topo = run.topo
    if state["lxc"] and run.topo_vmid and str(state["lxc"].get("vmid")) != run.topo_vmid:
        raise Refused(f"live vmid {state['lxc'].get('vmid')} is not topology's {run.topo_vmid}", "vmid_mismatch")
    if topo.proxy is not None and state["npm"] and state["npm"].get("forward_host") != topo.proxy.forward_host:
        raise Refused(f"NPM forwards {topo.proxy.hostname} to {state['npm'].get('forward_host')}, "
                      f"not {topo.proxy.forward_host} — someone else's host", "npm_foreign_host")


def check_keep_container(run: Run, state: dict | None) -> None:
    kept_dir = DEPLOY_ROOT / "trips" / reference_name(run.orig)
    if not run.topo or not (state and state["lxc"]):
        raise Refused(f"--keep-container needs a running container for {run.orig}; there is none", "keep_needs_container")
    if kept_dir.exists():
        raise Refused(f"{kept_dir} already exists — one kept site per slug", "kept_dir_exists")


def ensure_still_this_trips(run: Run) -> None:
    """The owner's request, IMMEDIATELY before something is removed (the container, the deploy directory): ask again what
    prepare() asked at the start. A run can be minutes long and a lease can be lost in it; the slug can be taken and a new
    trip built under it in that time, and the name the resources were found under is then the new trip's (H1, H2)."""
    check_slug_is_not_anothers(run.trip)
    if run.topo is None:
        return
    if not run.topology_path.is_file():
        raise Refused("the topology this run read is no longer there", "topology_missing")
    import yaml
    put_repo_on_path()
    from provisioning.models import load_topology
    raw = yaml.safe_load(run.topology_path.read_text())
    topo = load_topology(raw)
    if is_vm_container(topo):
        if _client().container_info(raw, run.orig).trip_id != run.trip["id"]:
            raise Refused("the topology on disk now describes another trip's container", "topology_mismatch")
    else:
        check_topology_is_this_trips(run.trip, topo)


# ── the steps ─────────────────────────────────────────────────────────────────────────────────────────────────────────
# Each step reads what is there NOW (not what the plan saw), so a run that is repeated after a partial failure carries on
# where the last one stopped: every step is idempotent. A step says DONE, NOTHING or FAILED and, on the request path, never
# lets a name out in doing so.

def step_backup(run: Run) -> Outcome:
    # A trip with uploaded originals is backed up even when nothing was ever built for it (a draft): the documents step
    # removes them, and the backup is local (a tarball and the control plane's own rows), so it asks no host.
    if not run.built and not run.originals and not run.store_entries:
        return Outcome(NOTHING)
    run.dest = DEPLOY_ROOT / "profile-backups" / f"teardown-{run.orig}-{run.stamp}"
    backup(run.trip, run.trip_dir, run.dest, all_entries=run.mode == REQUEST)
    run.say(OK, f"backup     {run.dest}")
    return Outcome(DONE)


def step_pin(run: Run) -> Outcome:
    """FIRST, before anything is stopped: see pin_gateway_off. A pin that cannot be written stops the teardown here, with
    nothing torn down."""
    if not run.built:
        return Outcome(NOTHING)
    try:
        pinned = pin_gateway_off(run.trip)
    except (RuntimeError, Refused) as exc:
        return Outcome(FAILED, code="pin_failed",
                       abort=f"could not pin {run.profile}'s gateway off ({exc}) - nothing was torn down")
    run.say(OK if pinned == "pinned" else QUIET,
            "pin        gateway pinned OFF (TEARDOWN) under the companion-gateway lock" if pinned == "pinned"
            else "pin        (this database has no companion_gateways table: nothing decides which gateways run)")
    return Outcome(DONE if pinned == "pinned" else NOTHING)


def step_allowlist(run: Run) -> Outcome:
    """The allowlist entry goes, and the interviewer restarts, BEFORE the profile is deleted (2026-09-11: the interviewer's
    cron ticker recreated profiles/japan2026/ minutes after `hermes profile delete`). STEPS puts this before "profile".

    On the request path a restart that fails is a FAILED step, and a re-run whose earlier record says it failed restarts the
    interviewer again even though the entry is already gone (the file was rewritten, the interviewer never took it up)."""
    if not run.built:
        return Outcome(NOTHING)
    on_list = interviewer_allows(run.profile)
    last = _last_earlier(run.prior_steps, "allowlist") if run.mode == REQUEST else None
    retry = not on_list and bool(last and last.get("result") == FAILED)
    if not on_list and not retry:
        return Outcome(NOTHING)
    counts: dict = {}
    if run.mode == REQUEST:
        try:
            counts = wait_for_quiet_interviewer(run.trip["id"], sleep=run.sleep or time.sleep,
                                                monotonic=run.monotonic or time.monotonic, recheck=run.recheck)
        except LeaseLost:
            return Outcome(FAILED, code="lease_lost")
    restarted = narrow_allowlist(run.profile) if on_list else restart_interviewer()
    if run.mode == REQUEST and restarted is False:
        return Outcome(FAILED, counts, code="interviewer_restart_failed")
    run.say(OK, "allowlist  narrowed, interviewer restarted")
    return Outcome(DONE, counts)


def step_gateway(run: Run) -> Outcome:
    profile = run.profile
    if not run.built or not gateway_installed(profile):
        return Outcome(NOTHING)
    subprocess.run([hermes(), "-p", profile, "gateway", "uninstall"], capture_output=True, text=True,
                   stdin=subprocess.DEVNULL)
    for _ in range(20):
        if not gateway_loaded(profile):
            break
        time.sleep(1)
    if gateway_loaded(profile) and MACOS:  # the uninstall's own bootout can lag
        subprocess.run(["launchctl", "bootout", f"gui/{os.getuid()}/ai.hermes.gateway-{profile}"],
                       capture_output=True)
        time.sleep(3)
    elif gateway_loaded(profile):  # s6: stop the slot, then let svscan drop it
        subprocess.run([hermes(), "-p", profile, "gateway", "stop"], capture_output=True, text=True,
                       stdin=subprocess.DEVNULL)
        s6_rescan()
        time.sleep(3)
    down = not gateway_loaded(profile)
    run.say(OK if down else BAD, "gateway    uninstalled")
    # The command line has always left a gateway that is still up here to the last step's confirmation (which stops it
    # again and waits), so a ✗ here does not by itself make the run fail. The request path has no such leniency.
    return Outcome(DONE if down else FAILED, code=None if down else "gateway_still_loaded", fails_cli=False)


def step_bridge(run: Run) -> Outcome:
    if not run.built:
        return Outcome(NOTHING)
    touched, failed = False, False
    # The agent first: launchd's KeepAlive would restart a pid killed under it.
    for label, unloaded in unload_bridge_agents(run.trip_dir):
        touched = True
        if unloaded:
            run.say(OK, f"bridge     unloaded LaunchAgent {label}")
        else:
            failed = True
            run.say(BAD, f"bridge     LaunchAgent {label} is still loaded after bootout; its plist is kept")
    if run.b:
        touched = True
        pid, port = run.b
        listener = listeners(port)
        cmd = subprocess.run(["ps", "-o", "command=", "-p", pid], capture_output=True, text=True).stdout
        if pid in listener and "mcp.js" in cmd:
            subprocess.run(["kill", pid])
        # The observable, whatever shape the agent had: is anything listening on the
        # bridge's port once it should be gone? A KeepAlive respawn shows up here.
        for _ in range(10):
            if not listeners(port):
                break
            time.sleep(0.5)
        still = listeners(port)
        if not still:
            run.say(OK, f"bridge     nothing listening on :{port}")
        else:
            failed = True
            run.say(BAD, f"bridge     :{port} is still served (pid {', '.join(still)}) — a respawn, or not this trip's bridge")
    if not touched:
        return Outcome(NOTHING)
    return Outcome(FAILED if failed else DONE, code="bridge_still_up" if failed else None)


def step_bridge_route(run: Run) -> Outcome:
    """The shared bridge's route for this trip. Its token is the companion profile's way in, and the profile is going; the
    file is deleted by name only (see shared_bridge_route), and a route that stays would keep serving a trip that no
    longer exists."""
    route = run.shared_route
    if route is None:
        return Outcome(NOTHING)
    try:
        route.unlink()
    except OSError as exc:
        run.say(BAD, f"bridge     could not remove shared-bridge route {route} ({type(exc).__name__})")
        return Outcome(FAILED, code="route_not_removed")
    run.say(OK, f"bridge     removed shared-bridge route {route.name}")
    return Outcome(DONE)


def step_infra(run: Run) -> Outcome:
    topo, orig = run.topo, run.orig
    if not topo:
        return Outcome(NOTHING)          # never provisioned
    if run.keep_container:
        delete_public_names(run.prov, topo)
        run.kept = keep_container(run.prov, topo, orig)
        kept = run.kept
        after = infra_state(run.prov, topo)
        renamed = run.prov.proxmox.inspect(dataclasses.replace(topo.lxc, name=kept["name"]))
        public_gone = not after["npm"] and not after["dns"] and not after["ingress"]
        site_host, site_port = site_address(topo)
        answers = site_answers(site_host, site_port)
        ok = public_gone and not after["lxc"] and bool(renamed) and answers
        run.say(OK if ok else BAD,
                f"infra      public hostname gone={public_gone}; CT {kept['vmid']} is {kept['name']} "
                f"({(renamed or {}).get('status')}), data at {kept['nfs_host_dir']}, "
                f"site answers on http://{site_host}:{site_port}/ = {answers}")
        return Outcome(DONE if ok else FAILED, code=None if ok else "infra_not_gone")
    if run.cinfo is not None:
        if run.mode == REQUEST:
            ensure_still_this_trips(run)
        try:
            answer = run.container.remove(run.trip["id"], orig)
        except _client().worker_module().TripContainerError as exc:
            run.say(BAD, f"container  {run.cinfo.name} was NOT removed: {exc}")
            return Outcome(FAILED, code="container_not_removed")
        run.say(OK, f"container  {run.cinfo.name} removed via the trip-container host" if answer.get("removed")
                else f"container  {run.cinfo.name} already gone (nothing to remove)")
        if run.nfs_root:
            kept_dir = Path(run.nfs_root) / run.cinfo.trip_id
            if kept_dir.is_dir():
                run.say(OK, f"store      {kept_dir} kept")
            else:
                run.say(QUIET, f"store      {kept_dir} is not there (nothing was kept)")
        else:
            run.say(QUIET, "store      KINERARY_NFS_ROOT is not set here: not checked")
        return Outcome(DONE if answer.get("removed") else NOTHING, {"container_removed": 1 if answer.get("removed") else 0})
    if run.mode == REQUEST:
        # The moment of deletion, not the start of the run: the container that answers to this name NOW is this trip's
        # (its vmid is the topology's) and the name is still this trip's to remove (H2).
        ensure_still_this_trips(run)
        check_live_infra(run, infra_state(run.prov, topo))
    delete_public_names(run.prov, topo)
    run.prov.proxmox.delete(topo.lxc)
    after = infra_state(run.prov, topo)
    gone = not after["lxc"] and not after["npm"] and not after["dns"] and not after["ingress"]
    run.say(OK if gone else BAD, f"infra      {'all gone' if gone else after}")
    return Outcome(DONE if gone else FAILED, code=None if gone else "infra_not_gone")


def step_group_notice(run: Run) -> Outcome:
    """One line to each open Telegram GROUP binding, BEFORE the database step closes it (AC-23). Nothing to a private chat,
    nothing to WhatsApp. A send that fails is logged (its class, never the chat or the token) and does not stop the close:
    the family's group hearing about it is not worth leaving the trip half removed.

    A re-run after a failure BETWEEN this step and the database commit would send the line again, because the groups are
    still open then; the request row's `steps` (the worker appends each run's) says whether one did, and then it does not."""
    trip_id = run.trip["id"]
    if any((_count(e, "sent") >= 1 and e.get("result") == DONE) or _count(e, "already_sent") >= 1
           for e in run.prior_steps if isinstance(e, dict) and e.get("name") == "group notice"):
        # The request row's own record says a run already sent it. The counts do not say WHICH groups got it, so a run that
        # reached some of them is not repeated for the rest: one line twice to a family is worse than one that did not
        # arrive (it is logged, and the groups close with the trip either way).
        return Outcome(NOTHING, {"already_sent": 1})
    groups = open_telegram_groups(trip_id)
    if not groups:
        return Outcome(NOTHING)
    text = notice_text(run.choice or "remove_all", trip_language(trip_id))
    code = None
    try:
        send = run.send_telegram or telegram_sender()
    except SenderUnavailable as exc:
        send, code = None, str(exc)
    sent = 0
    for chat_id in groups:
        try:
            if send is None:
                raise SenderUnavailable(code or "no_sender")
            send(chat_id, text)
            sent += 1
        except Exception as exc:  # noqa: BLE001 — logged by class, never by text: a transport error can hold the URL, and the URL the token
            code = code or "send_failed"
            log(f"group notice not sent to 1 of {len(groups)} group(s): {type(exc).__name__}")
    return Outcome(DONE, {"groups": len(groups), "sent": sent, "failed": len(groups) - sent}, code=code)


def step_database(run: Run) -> Outcome:
    trip = run.trip
    needed = (trip["open_bindings"] > 0 or trip["live_group_tokens"] > 0 or trip.get("live_whatsapp_codes", 0) > 0
              or trip.get("live_site_invites", 0) > 0 or trip.get("live_interview_links", 0) > 0
              or not trip["slug"].startswith("retired-"))
    new_slug = retire_in_db(trip)
    run.say(OK, f"database   bindings closed, slug -> {new_slug}")
    return Outcome(DONE if needed else NOTHING,
                   {"bindings": trip["open_bindings"], "group_tokens": trip["live_group_tokens"],
                    "whatsapp_codes": trip.get("live_whatsapp_codes", 0),
                    "site_invites": trip.get("live_site_invites", 0),
                    "interview_links": trip.get("live_interview_links", 0)})


def step_telegram_links(run: Run) -> Outcome:
    """The owner's request only: the Telegram links of the trip's people end, and the sessions they minted. A step and a
    transaction of their own, after "database" (see REVOKE_TELEGRAM_LINKS for why it is not in that transaction)."""
    counts = revoke_telegram_links(run.trip["id"])
    changed = any(counts.values())
    return Outcome(DONE if changed else NOTHING, counts)


def archive_documents_by_id(run: Run) -> Path:
    """The documents alone, archived under a directory named by the trip's id (never by the slug another trip may hold)."""
    dest = DEPLOY_ROOT / "profile-backups" / f"teardown-{run.trip['id']}-{run.stamp}"
    dest.mkdir(parents=True, exist_ok=True)
    os.chmod(dest, 0o700)
    archive = dest / "documents.tar.gz"
    with tarfile.open(archive, "w:gz") as tar:
        tar.add(run.store, arcname=f"documents/{run.trip['id']}")
    os.chmod(archive, 0o600)
    return dest


def step_documents(run: Run) -> Outcome:
    originals, store = run.originals, run.store
    if run.mode == REQUEST:
        # What `originals` does not count: hidden files and subfolders. A directory that is left behind with them in it is a
        # "nothing to do" that is not true, so the request path takes the whole directory, and says how much was not an
        # original (counts only).
        if store is None or not store.is_dir():
            return Outcome(NOTHING)
    elif not originals:
        return Outcome(NOTHING)
    if run.mode == REQUEST and run.slug_conflict is not None and run.dest is None \
            and not _earlier_run_did(run.prior_steps, ("backup",)):
        # The backup step names the slug and was refused, so nothing has archived these documents: archive them HERE, keyed by
        # the trip's id, before they are removed (R2.1 must not turn "the steps keyed by id still run" into data loss).
        run.dest = archive_documents_by_id(run)
    # Rows first, bytes second. If removing the files fails halfway, the
    # registry already says the bytes are not kept and the leftovers are
    # harmless; the other order could leave rows promising files that are
    # gone. The rows themselves stay — intake versions still name these
    # documents, and a reference to a document is not the document.
    if table_exists("trip_documents"):
        psql(f"UPDATE control_plane.trip_documents SET ingest_state = 'unstored', storage_key = NULL, "
             f"stored_at = NULL WHERE trip_id = '{run.trip['id']}' AND ingest_state = 'stored'")
    shutil.rmtree(store)
    gone = not store.exists()
    counts = {"originals": originals}
    if run.mode == REQUEST:
        counts["other_entries"] = max(0, run.store_entries - originals)
    archived = f" — archived in {run.dest.name}" if run.dest else ""
    run.say(OK if gone else BAD, f"documents  {originals} original(s) {'removed' if gone else 'NOT fully removed'}{archived}")
    return Outcome(DONE if gone else FAILED, counts, code=None if gone else "documents_not_removed")


def step_deploy_dir(run: Run) -> Outcome:
    trip_dir, orig = run.trip_dir, run.orig
    if run.mode == REQUEST and trip_dir.is_dir():
        ensure_still_this_trips(run)       # immediately before the directory moves: it is still this trip's to move
    if trip_dir.is_dir() and run.kept:
        import yaml
        kept_dir = DEPLOY_ROOT / "trips" / run.kept["name"]
        trip_dir.rename(kept_dir)
        raw = yaml.safe_load((kept_dir / "topology.yaml").read_text())
        (kept_dir / "topology.yaml").write_text(yaml.safe_dump(reference_topology(raw, orig), sort_keys=False))
        run.say(OK, f"deploy dir {kept_dir} (its IP stays claimed)")
        return Outcome(DONE)
    if trip_dir.is_dir():
        retired = DEPLOY_ROOT / "retired-trips"
        retired.mkdir(exist_ok=True)
        trip_dir.rename(retired / f"{orig}-{run.stamp}")
        run.say(OK, f"deploy dir {retired / f'{orig}-{run.stamp}'}")
        return Outcome(DONE)
    return Outcome(NOTHING)


def step_profile(run: Run) -> Outcome:
    profile = run.profile
    home = PROFILES / profile
    if not home.is_dir():
        return Outcome(NOTHING)
    def check_still_this_trips() -> None:
        # Asked before the first delete and before EACH re-delete in the watch below (R3): no other trip's row holds the slug,
        # no other trip's open chat or live row names this profile (H2, H4), and nothing has been built under the slug again.
        # A new build leaves its deploy directory before any row of its own holds the slug, so the database alone does not
        # see it, and what comes back in the watch window may be that build's profile.
        if os.path.lexists(DEPLOY_ROOT / "trips" / run.orig):
            raise Refused("a deploy directory has appeared under this trip's old slug; what is built there is not this trip's",
                          "slug_taken")
        check_slug_is_not_anothers(run.trip)
        check_profile_not_shared(run.trip)

    if run.mode == REQUEST:
        check_still_this_trips()

    def _delete_profile() -> None:
        if run.mode == REQUEST:
            check_still_this_trips()
        subprocess.run([hermes(), "profile", "delete", "-y", profile], capture_output=True, text=True,
                       stdin=subprocess.DEVNULL)
        s6_rescan()

    failure = None
    if run.settle_seconds > 0:
        run.raw(f"    {DIM}watching {run.settle_seconds}s for the profile coming back…{RESET}")
    ok, redeletes = delete_profile_and_watch(home, settle_seconds=run.settle_seconds, delete=_delete_profile)
    if redeletes:
        run.raw(f"    {DIM}profile came back {redeletes}x mid-window — deleted it again each time{RESET}")
    if not ok:
        failure = "profile_came_back"
        run.say(BAD, f"profile    {home} CAME BACK — something still ticks it; nothing removed it again"
                + (f" ({redeletes} re-delete(s) all lost the race)" if redeletes else ""))
    elif redeletes:
        run.say(OK, f"profile    deleted, and stayed gone (recreated {redeletes}x mid-window, re-deleted each time)")
    else:
        run.say(OK, "profile    deleted, and stayed gone")
    if not MACOS:
        s6_rescan()
        time.sleep(2)
        if s6_slot(profile) or gateway_loaded(profile):
            failure = failure or "supervisor_still_running"
            run.say(BAD, f"s6         a {profile} supervisor is still running after a rescan")
        else:
            run.say(OK, "s6         no supervisor left for it")
    return Outcome(FAILED if failure else DONE, {"redeletes": redeletes}, code=failure)


def step_confirm_down(run: Run) -> Outcome:
    """Last: nothing above may have let a gateway come back (an in-flight start of the reconciler's, a cron tick). See
    confirm_gateway_down."""
    if not run.built:
        return Outcome(NOTHING)
    down = confirm_gateway_down(run.profile)
    run.say(OK if down else BAD,
            "gateway    confirmed down" if down else f"gateway    {run.profile} is STILL RUNNING after the teardown")
    return Outcome(DONE if down else FAILED, code=None if down else "gateway_still_running")


class Step(NamedTuple):
    name: str
    run: Callable[[Run], Outcome]
    modes: tuple[str, ...]
    #: True when the step finds what it acts on by the trip's ID. When another trip's row holds the slug this trip's resources
    #: were named by, the steps that find them by NAME are refused and these still run (R2.1).
    by_id: bool = False


CLI, REQUEST = "cli", "request"

#: THE ORDER OF A TEARDOWN, as data. Both callers run exactly this list (execute() iterates it), so a test that reads it
#: (tests/scripts/test_trip_teardown_order.py, AC-16) is reading what runs. What must not move, and why:
#:   - "allowlist" before "profile": the interviewer's cron ticker recreates a profile it still has an allowlist entry for.
#:   - "pin" before everything that stops something: the reconciler would otherwise start the gateway again (#349).
#:   - "group notice" before "database": the line goes to a group while the group is still bound; the database step closes it.
#:   - "database" revokes group-binding tokens, site invites, interview links and WhatsApp codes BEFORE it closes bindings and renames the slug: that is
#:     DB_ORDER, which the one transaction is built from (#175, #387, #661).
#:   - "telegram links" after "database", in a transaction of its own: inside the database transaction it deadlocked with a
#:     member's removal and an invite redemption (H3). The links, and the sessions they minted, stay valid a moment longer
#:     than the bindings. Which control-plane routes still accept a link of a retired trip is those routes' business, not
#:     this module's to assume; so this step is not optional and a failure in it is a failed step, not a harmless one.
#:   - "confirm down" last: nothing above may have let a gateway come back.
#: "group notice" and "telegram links" exist only on the owner's request path; the operator's command never runs them.
STEPS: tuple[Step, ...] = (
    Step("backup", step_backup, (CLI, REQUEST)),
    Step("pin", step_pin, (CLI, REQUEST)),
    Step("allowlist", step_allowlist, (CLI, REQUEST)),
    Step("gateway", step_gateway, (CLI, REQUEST)),
    Step("bridge", step_bridge, (CLI, REQUEST)),
    Step("bridge route", step_bridge_route, (CLI, REQUEST)),
    Step("infra", step_infra, (CLI, REQUEST)),
    Step("group notice", step_group_notice, (REQUEST,), by_id=True),
    Step("database", step_database, (CLI, REQUEST), by_id=True),
    Step("telegram links", step_telegram_links, (REQUEST,), by_id=True),
    Step("documents", step_documents, (CLI, REQUEST), by_id=True),
    Step("deploy dir", step_deploy_dir, (CLI, REQUEST)),
    Step("profile", step_profile, (CLI, REQUEST)),
    Step("confirm down", step_confirm_down, (CLI, REQUEST)),
)


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _exception_code(exc: BaseException) -> str:
    if isinstance(exc, Refused):
        return exc.code
    if isinstance(exc, ProbeFailed):
        return "host_probe_failed"
    name = type(exc).__name__
    return f"exception:{name}" if re.fullmatch(r"[A-Za-z0-9_]{1,64}", name) else "exception"


class Execution:
    """`steps`: {name, result, counts, at[, code]} for each step that ran. `failed_step`: the one that stopped a request.
    `abort`: the command line's refusal, when the pin could not be written."""

    def __init__(self) -> None:
        self.steps: list = []
        self.failed_step: str | None = None
        self.abort: str | None = None


def _request_still_valid(run: Run) -> bool:
    if run.recheck is None:
        return False
    try:
        return bool(run.recheck())
    except Exception:  # noqa: BLE001 — a database that cannot be asked is not a yes
        return False


def execute(run: Run, *, catch: bool = False) -> Execution:
    """Run STEPS for this caller, in order.

    The operator's command line (catch=False) behaves as it always has: a step's exception ends the run with its traceback,
    a failed step is shown and the rest still run, and only a pin that cannot be written stops it early (`abort`).
    The request path (catch=True) turns a step's exception into a FAILED result with a code, and STOPS at the first failed
    step: the next re-run starts again from there, safely, because every step reads what is left before it acts."""
    run.stamp = f"{datetime.now():%Y%m%d-%H%M%S}"
    done = Execution()
    for step in STEPS:
        if run.mode not in step.modes:
            continue
        try:
            if run.mode == REQUEST and run.slug_conflict is not None and not step.by_id:
                # Another trip's row holds the slug this trip's resources are named by (R2.1): everything under that name is
                # that trip's. This step is refused, and the ones keyed by the trip's id still run.
                outcome = Outcome(FAILED, code=run.slug_conflict.code)
            elif run.mode == REQUEST and not _request_still_valid(run):
                # BEFORE EVERY STEP, not once at the start: the lease, the request's state, its owner and its confirmation
                # are asked again each time (H2). A run that outlives its lease, or whose request was put on hold, stops
                # here with a fixed code and nothing of the next step done. No recheck given is the same as "no".
                outcome = Outcome(FAILED, code="request_not_valid")
                log(f"step {step.name!r} not started: the request is no longer valid")
            else:
                outcome = step.run(run)
        except Exception as exc:  # noqa: BLE001
            if not catch:
                raise
            outcome = Outcome(FAILED, code=_exception_code(exc))
            log(f"step {step.name!r} failed: {outcome.code}")
        entry = {"name": step.name, "result": outcome.result, "counts": dict(outcome.counts), "at": _now()}
        if outcome.code:
            entry["code"] = outcome.code
        done.steps.append(entry)
        fails = outcome.result == FAILED if outcome.fails_cli is None else outcome.fails_cli
        if run.mode == REQUEST:
            fails = outcome.result == FAILED
        run.failed |= fails
        if outcome.abort and run.mode == CLI:
            done.abort = outcome.abort
            return done
        if outcome.result == FAILED and run.mode == REQUEST:
            done.failed_step = done.failed_step or step.name
            if run.slug_conflict is None or outcome.code != run.slug_conflict.code:
                return done
    return done


#: Settings that name a path the request path reads or writes. Each, when set, is an absolute path with no `..` and no
#: control character: a value that is not is refused, not normalised.
PATH_SETTINGS = ("KINERARY_TELEGRAM_TOKEN_FILE", "KINERARY_TEARDOWN_LOCK_DIR", "DOCUMENT_STORE_DIR", "KINERARY_NFS_ROOT",
                 "KINERARY_SHARED_BRIDGE_ROUTES_DIR")


def clean_path(value: str) -> bool:
    return bool(re.fullmatch(r"/[^\x00-\x1f\x7f]*", value)) and ".." not in value.split("/")


def check_path_settings() -> None:
    for name in PATH_SETTINGS:
        value = os.environ.get(name, "")
        if value and not clean_path(value):
            raise Refused(f"{name} is not an absolute path without '..'", "env_malformed")


@contextlib.contextmanager
def request_lock(trip_id: str):
    """ONE run of a trip's teardown at a time on this host, for the whole run (H2): an exclusive, non-blocking lock on a file
    per trip. A second run - the same request claimed again after a lease ran out, or two requests for one trip - is refused
    `already_running` instead of racing the first one's removals. The kernel drops the lock when the process ends, however
    it ends. The directory is KINERARY_TEARDOWN_LOCK_DIR, else under the deploy root."""
    if not TRIP_ID.fullmatch(trip_id):
        raise Refused("unsafe trip id", "unsafe_trip_id")
    configured = os.environ.get("KINERARY_TEARDOWN_LOCK_DIR", "").strip()
    directory = Path(configured) if configured else DEPLOY_ROOT / ".teardown-locks"
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd = os.open(directory / f"{trip_id}.lock", os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0), 0o600)
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Refused("another run of this trip's teardown is in progress", "already_running") from None
        yield
    finally:
        os.close(fd)


def run_request(trip_id: str, choice: str, *, prior_steps: list | None = None,
                send_telegram: Callable[[str, str], None] | None = None, recheck: Callable[[], bool] | None = None,
                sleep: Callable[[float], None] | None = None, monotonic: Callable[[], float] | None = None,
                requested_at: float | None = None) -> Execution:
    """The owner's confirmed deletion request, run. The caller (scripts/trip-teardown-host.py) has ALREADY checked the
    request row against the database; the one thing this lifts is REFUSED_STATES, for this trip only. Raises Refused for
    everything that protects another trip or this host (before any step), and returns what each step said.

    `recheck` is asked before every step (see execute), and `prior_steps` is the request row's own record of the steps of
    earlier runs (the worker APPENDS each run's steps to it, never replaces them): a re-run reads it to know whether the
    notice went out (a step that says `sent` or `already_sent` counts), whether the infrastructure is already down and
    whether an interviewer restart is still owed. `requested_at` (epoch seconds) is when the request was made: a topology
    left in retired-trips/ that names the trip only by its slug counts only if it is not older than that.

    Not here, on purpose: renaming the store directory (`retire-store`) and the purge are slice S3, and the backup's
    purge-pending directory goes with them. There is no step for them, not a stub that reports success."""
    load_provisioning_env()
    check_path_settings()
    with request_lock(trip_id), strict_probes():
        trip = resolve(trip_id, lift_refused_states=True, request_driven=True)
        run = prepare(trip, mode=REQUEST, choice=choice, prior_steps=prior_steps, requested_at=requested_at)
        run.send_telegram, run.recheck, run.sleep, run.monotonic = send_telegram, recheck, sleep, monotonic
        if run.topo and run.cinfo is None:
            check_live_infra(run, infra_state(run.prov, run.topo))
        return execute(run, catch=True)


# ── the operator's command ────────────────────────────────────────────────────────────────────────────────────────────

def _refuse(exc: Refused) -> int:
    print(f"{RED}refused{RESET}: {exc}")
    return 2


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter,
                                 allow_abbrev=False)  # --exec must not mean --execute (the deploy prompt reads the word)
    ap.add_argument("--trip", required=True, help="trip id (trip_...) or slug")
    ap.add_argument("--execute", action="store_true", help="actually tear down (default: print the plan)")
    ap.add_argument("--keep-container", action="store_true",
                    help="keep the site running on the LAN as ref-<slug> (see above) instead of destroying it")
    ap.add_argument("--settle-seconds", type=int, default=70,
                    help="how long to watch for the profile directory coming back (one cron tick)")
    args = ap.parse_args()
    reexec_with_yaml()

    try:
        trip = resolve(args.trip)
    except Refused as exc:
        return _refuse(exc)

    with contextlib.ExitStack() as stack:
        if args.execute:
            # The same lock the owner's deletion request holds for its whole run: two teardowns of one trip at once would race
            # each other's removals. The plan (no --execute) changes nothing and does not take it.
            try:
                stack.enter_context(request_lock(trip["id"]))
            except Refused:
                return _refuse(Refused("the owner's deletion request, or another run of this command, is tearing this trip "
                                       "down on this host right now; wait for it to end, then look at the plan again",
                                       "already_running"))
            except OSError as exc:
                return _refuse(Refused(f"could not take this trip's teardown lock ({type(exc).__name__}); nothing was "
                                       "torn down", "lock_unavailable"))
        return _operate(args, trip)


def _operate(args: argparse.Namespace, trip: dict) -> int:
    profile, orig = trip["profile"], trip["orig"]
    mode = "EXECUTE" if args.execute else "dry run"
    print(f"\n{trip['id']}  {trip['slug']}  ({trip['lifecycle_state']})  profile={profile}  [{mode}]\n")

    try:
        run = prepare(trip, mode=CLI, keep_container=args.keep_container, settle_seconds=args.settle_seconds)
    except Refused as exc:
        return _refuse(exc)
    run.out = print
    topo, cinfo, b, agents = run.topo, run.cinfo, run.b, run.agents
    trip_dir, shared_route, originals, nfs_root = run.trip_dir, run.shared_route, run.originals, run.nfs_root
    plan = [
        ("pin", table_exists("companion_gateways"),
         f"pin {profile}'s gateway OFF (TEARDOWN) in the control plane under its lock, so the reconciler "
         "cannot restart it between the stop and the retirement"),
        ("allowlist", interviewer_allows(profile), f"drop {profile} from the interviewer's allowlist, restart it"),
        ("gateway", gateway_installed(profile), f"uninstall the {profile} gateway"),
        ("bridge", b is not None or bool(agents), "; ".join(
            ([f"unload LaunchAgent {label}" for label, _ in agents])
            + ([f"stop trip-mcp pid {b[0]} on :{b[1]}"] if b else [])) or "no bridge"),
        ("bridge route", shared_route is not None, f"delete the shared trip-mcp bridge's route file {shared_route}"),
        ("infra", topo is not None,
         (f"container: remove {cinfo.name} via the trip-container host (store kept)" if cinfo is not None else
          f"{public_steps(topo)} for {orig}; KEEP the container as {reference_name(orig)} "
          f"on http://{site_address(topo)[0]}:{site_address(topo)[1]}/" if args.keep_container
          else f"{public_steps(topo)} + LXC for {orig}") if topo else "never provisioned"),
        ("database", trip["open_bindings"] > 0 or trip["live_group_tokens"] > 0
         or trip.get("live_whatsapp_codes", 0) > 0 or trip.get("live_site_invites", 0) > 0
         or trip.get("live_interview_links", 0) > 0
         or not trip["slug"].startswith("retired-"),
         f"close {trip['open_bindings']} binding(s), revoke {trip['live_group_tokens']} live "
         f"group-binding token(s)"
         + (f" and expire {trip['live_whatsapp_codes']} live WhatsApp code(s)" if trip.get("live_whatsapp_codes") else "")
         + (f" and revoke {trip['live_site_invites']} unused site invite(s)" if trip.get("live_site_invites") else "")
         + (f" and revoke {trip['live_interview_links']} unused interview link(s)" if trip.get("live_interview_links") else "")
         + f", retire slug {trip['slug']}"),
        ("documents", originals > 0,
         f"archive and remove {originals} kept original(s); registry rows stay, marked unstored"),
        ("deploy dir", trip_dir.is_dir(),
         f"move {trip_dir} to trips/{reference_name(orig)} (keeps its IP claimed)" if args.keep_container
         else f"move {trip_dir} to retired-trips/"),
        ("profile", (PROFILES / profile).is_dir(), f"hermes profile delete {profile}"),
    ]
    state = infra_state(run.prov, topo) if topo and cinfo is None else None
    if cinfo is not None:
        say(DIM + "·" + RESET, "KINERARY_NFS_ROOT is not set here, so the trip's directory on the store is not checked after the removal"
            if not nfs_root else f"the trip's directory {Path(nfs_root) / cinfo.trip_id} stays on the document store")
    for name, needed, what in plan:
        say(f"{YELLOW}→{RESET}" if needed else f"{DIM}·{RESET}", f"{name:<10} {what if needed else '(nothing to do)'}")
    try:
        if state:
            say(DIM + "·" + RESET, f"infra now: lxc={state['lxc']} npm={bool(state['npm'])} dns={len(state['dns'])} "
                f"ingress={state['ingress']}")
            check_live_infra(run, state)
        if args.keep_container:
            check_keep_container(run, state)
    except Refused as exc:
        return _refuse(exc)
    if not args.execute:
        print(f"\n{DIM}dry run — re-run with --execute to do this{RESET}")
        return 0

    print()
    done = execute(run)
    if done.abort:
        print(f"{RED}refused{RESET}: {done.abort}")
        return 2

    kept = run.kept
    if run.failed:
        print(f"\n{RED}✗ something remains{RESET}")
    elif kept:
        print(f"\n{GREEN}✓ {orig} torn down; its site is kept as {kept['name']} on "
              f"http://{site_address(topo)[0]}:{site_address(topo)[1]}/{RESET}")
    else:
        print(f"\n{GREEN}✓ {orig} torn down{RESET}")
    return 1 if run.failed else 0
