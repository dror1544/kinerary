#!/usr/bin/env python3
"""kinerary-cp-release — upgrade the production control plane, and go back.

Installed on the control-plane VM as /usr/local/sbin/kinerary-cp-release —
outside /opt/kinerary, because upgrading and rolling back switch that checkout,
and the first rollback target predates this file.

    kinerary-cp-release status
    kinerary-cp-release plan <rev|main>
    kinerary-cp-release upgrade <rev|main> [--hermes-rev R] [--force-live] [--dry-run]
    kinerary-cp-release rollback [--to REV] [--restore-db|--keep-db] [--restore-hermes] [--force-live] [--dry-run]
    kinerary-cp-release verify
    kinerary-cp-release restart-bridges [--dry-run]
    kinerary-cp-release prune [--dry-run]
    kinerary-cp-release trip-image <release-id|digest|available> [--rebuild] [--dry-run]
    kinerary-cp-release history | snapshots
    kinerary-cp-release install [--gate-pubkey-file F] [--dry-run]
    kinerary-cp-release gate <verb> …       the agent path (trip-monitor), see GATE below

THREE WAYS BACK, CHEAPEST FIRST (docs/control-plane-vm-deployment.md):

  1. rollback              the previous version's images and checkout, keeping
                           the newer database — when every migration since is
                           declared `-- rollback: compatible`.
  2. rollback --restore-db the pre-upgrade dump too. Loses DB writes since the
                           upgrade, and refuses when a trip was built since.
  3. vm-restore-snapshot.sh (from the Mac, a person only) the whole VM.

Every upgrade takes a pg_dump and a Proxmox snapshot of this VM first. The
snapshot is taken by proxmox-snapshot-runner.sh ON the Proxmox host, which
also undoes a snapshot that stalls — the guest cannot thaw itself while frozen.
KINERARY_RELEASE_SNAPSHOT=off in vm.env turns the snapshot (and the host's
preflight with its disk worst-case check) off; unset or `on` keeps it, and any
other value is refused. The pg_dump is taken either way.

--dry-run runs every guard and preflight for real, prints each step with its
command and what it costs, and changes nothing (it may `git fetch`).

THE SWITCH RESTARTS EVERY GATEWAY, AND VERIFY CHECKS EACH. A Hermes gateway keeps the
MCP connections it opened at boot, so after the containers come up every gateway
running in the Hermes container (discovered from its supervisor; retired and
leftover slots skipped) is restarted once, and verify reads, per gateway, the MCP
servers in its own config.yaml against the registration lines it logged AFTER that
restart. Bridges must answer /health, not just listen. Guards takes a baseline of the
same checks; a failure in a class the upgrade does not own (a bridge, a companion's
relay connection) that failed the same way before is reported and does not fail the
upgrade. Everything the switch restarts or replaces always counts.

GATE. `gate` is what the trip-monitor agent reaches, through the `cprelease`
user's forced command and one sudoers line. It can read, plan, dry-run and
REQUEST; it can never approve. A request sends Dror a one-time code through
the trip bot; only a code he types into the trip-monitor chat approves it, and
it approves exactly the action frozen at request time.
"""
from __future__ import annotations

import datetime as dt
import fcntl
import hashlib
import hmac
import io
import json
import os
import pwd
import re
import secrets
import select
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from contextlib import contextmanager
from pathlib import Path
from stat import S_ISREG
from typing import Callable, Dict, Iterable, List, Mapping, NamedTuple, Optional, Sequence, Set, Tuple, Union

# --------------------------------------------------------------------------- #
# Where things are. Environment overrides exist for tests and the rehearsal
# clone; sudo resets the environment, so the agent path always gets these.
# --------------------------------------------------------------------------- #
ENV = os.environ
VM_REPO, VM_DEPLOY_ROOT = "/opt/kinerary", "/opt/kinerary-deploy"
REPO = Path(ENV.get("KINERARY_CP_REPO", VM_REPO))
DEPLOYMENT_DIR = REPO / "control-plane" / "deployment"
DEPLOY_ROOT = Path(ENV.get("KINERARY_CP_DEPLOY_ROOT", VM_DEPLOY_ROOT))
# Pointed at the VM's own checkout and deploy root — as opposed to a rehearsal
# somewhere else, which owns nothing this tool would need root for and where the
# filesystem refuses anything it may not touch anyway.
ON_THE_VM = (REPO, DEPLOY_ROOT) == (Path(VM_REPO), Path(VM_DEPLOY_ROOT))
PROVISIONING_ENV = DEPLOY_ROOT / "provisioning.env"
VM_ENV = DEPLOY_ROOT / "vm.env"
STATE_DIR = Path(ENV.get("KINERARY_CP_STATE_DIR", "/var/lib/kinerary-cp-release"))
BACKUP_DIR = Path(ENV.get("KINERARY_CP_BACKUP_DIR", "/var/backups/kinerary-cp"))
LOG_DIR = Path(ENV.get("KINERARY_CP_LOG_DIR", "/var/log/kinerary"))
LIB_DIR = Path(ENV.get("KINERARY_CP_LIB_DIR", "/usr/local/lib/kinerary-cp-release"))
HERMES_DATA = Path(ENV.get("KINERARY_CP_HERMES_DATA", "/opt/hermes-data"))
INSTALLED_TOOL = Path("/usr/local/sbin/kinerary-cp-release")
INSTALLED_GATE = Path("/usr/local/sbin/kinerary-cp-release-gate")
SECRETS_DIR = DEPLOYMENT_DIR / ".local-secrets"
# The ops chat for informational release notices: the SAME vm.env key the control
# plane reads for its operator notices (#649/#656). A Telegram chat id is a number,
# negative for a group (-100… for a supergroup).
OPERATOR_CHAT_KEY = "CONTROL_PLANE_OPERATOR_CHAT_ID"
CHAT_ID_SHAPE = re.compile(r"^-?[0-9]{5,20}$")

# This deployment's infrastructure — the VMID, the Proxmox host, the keys that
# reach it, the bot's name — is deliberately NOT in this file: the kinerary repo
# is public. It lives in the private kinerary-deploy repo as control-plane.env,
# with PROXMOX_HOST / PROXMOX_SSH_USER read from provisioning.env (their one
# home), and without it nothing that needs it runs. There are no defaults.
SITE_FILE = Path(ENV.get("KINERARY_CP_SITE_FILE", str(DEPLOY_ROOT / "control-plane.env")))
SITE_REQUIRED = ("CP_VMID", "CP_EXPECT_BOT", "CP_PROXMOX_SSH_KEY_ON_VM", "CP_PROXMOX_KNOWN_HOSTS_ON_VM",
                 "PROXMOX_HOST", "PROXMOX_SSH_USER")

COMPOSE_PROJECT = "kinerary-cp"
PG_CONTAINER = ENV.get("KINERARY_CP_PG_CONTAINER", "kinerary-cp-postgres-1")
RELAY_CONTAINER = "kinerary-cp-relay-1"
# The file that says a document store is the real share (#733). Created once on the mounted share by
# scripts/bootstrap-document-store.sh; the relay and the worker refuse the store without it. Must equal
# DOCUMENT_STORE_MARKER in control-plane/api/src/document-store.ts and control_plane_worker/document_handoff.py;
# tests/scripts/test_vm_release.py pins the three together.
DOCUMENT_STORE_MARKER = ".kinerary-document-store"
DOCUMENT_STORE_SERVICES = ("relay", "worker")
# Run INSIDE a container with `sh -c <this> sh <marker>`: reads the container's own DOCUMENT_STORE_DIR and says
# `unset`, `present <dir>` or `absent <dir>`. Plain POSIX sh, present in the relay's and the worker's images.
DOCUMENT_STORE_PROBE = ('d="$DOCUMENT_STORE_DIR"; if [ -z "$d" ]; then echo unset; '
                        'elif [ -e "$d/$1" ]; then echo "present $d"; else echo "absent $d"; fi')
HERMES_CONTAINER = "hermes"
# Hermes runs one s6-supervised gateway per profile: a service directory named
# gateway-<profile> in the container's scan directory (the Hermes image's layout,
# not this deployment's). The interview's profile is the one every install has.
S6_SCANDIR = "/run/service"
GATEWAY_SLOT_PREFIX = "gateway-"
INTERVIEW_PROFILE = "trip-intake"
# Same rule as RETIRED_SLUG_PREFIX in control-plane/api/src/trip-retirement.ts, which the
# relay's gateway wait uses; tests/scripts/test_vm_release.py pins the two together.
RETIRED_SLUG_PREFIX = "retired-"
# The worker's own profile-name shape (gateway_reconcile.PROFILE_RE): a name from the
# supervisor or the database is matched against it before it reaches an argv.
PROFILE_NAME = re.compile(r"[a-z0-9][a-z0-9-]{1,62}")
GATEWAY_WAIT_POLLS, GATEWAY_WAIT_STEP_SECONDS = 30, 2   # a restarted gateway has 60 s to re-register its tools
# The optional organizer portal and runtime gateway: compose profile `web`, off
# unless COMPOSE_PROFILES in vm.env/provisioning.env names it. They are images of
# their own (kinerary-cp/<service>:<rev>), built beside the three above.
WEB_PROFILE = "web"
WEB_SERVICES = ("portal", "runtime-gateway")
DB_USER = DB_NAME = "kinerary_control_plane"
READYZ = ENV.get("KINERARY_CP_READYZ", "http://127.0.0.1:4310/readyz")

# Limits (docs/control-plane-vm-deployment.md, "Upgrades and rollback").
# The VM's own floor. A rehearsal elsewhere is not the VM: it holds a scratch
# database and no images, and the machine running it (a Mac) has its own idea of
# free space — so the floor follows the paths, and is not settable by anyone.
MIN_ROOT_FREE_GB = 10 if ON_THE_VM else 1
BACKUP_KEEP = 10
BACKUP_MAX_TOTAL_GB = 5
IMAGE_KEEP_HISTORY_ROWS = 5
SNAPSHOT_MAX_AGE_DAYS = 14
SNAPSHOT_WARN_AGE_DAYS = 7
BUILD_CACHE_KEEP = "5GB"
LOCAL_FS_TYPES = {"ext2", "ext3", "ext4", "xfs", "btrfs", "zfs"}
BUILT_STATES = ("provisioning", "ready_private", "activation_approved", "active", "completed", "sealed")

# Gate limits.
REQUEST_TTL_SECONDS = 600
REQUEST_MAX_ATTEMPTS = 3
REQUESTS_PER_HOUR = 5
GATE_TOKEN = re.compile(r"^[A-Za-z0-9._:-]{1,64}$")
REV_TOKEN = re.compile(r"^(main|[0-9a-f]{7,40})$")
REQUEST_ID = re.compile(r"^r-[0-9]{1,6}$")
CODE_TOKEN = re.compile(r"^[0-9]{6}$")

ROLLBACK_HEADER = re.compile(r"^--\s*rollback:\s*(compatible|breaking)\s*[—-]\s*(\S.*)$", re.M)
MIGRATION_FILE = re.compile(r"^\d+_.+\.sql$")


class Refused(Exception):
    """A guard said no. Nothing was changed by the step that raised it."""


class MigrateFailed(Refused):
    """migrate failed during a switch; the checkout and vm.env were put back, but
    migrations before the failing one may have committed."""


# --------------------------------------------------------------------------- #
# Output
# --------------------------------------------------------------------------- #
class Report:
    def __init__(self, stream=None, color: Optional[bool] = None):
        self.stream = stream or sys.stdout
        self.color = self.stream.isatty() if color is None and hasattr(self.stream, "isatty") else bool(color)
        self.failures = 0
        self.facts: Dict[str, str] = {}

    def _mark(self, code: str, mark: str) -> str:
        return f"\033[{code}m{mark}\033[0m" if self.color else mark

    def line(self, text: str = "") -> None:
        print(text, file=self.stream, flush=True)

    def head(self, text: str) -> None:
        self.line(); self.line(f"── {text} ──")

    def ok(self, text: str) -> None:
        self.line(f"  {self._mark('32', '✓')} {text}")

    def fail(self, text: str) -> None:
        self.failures += 1
        self.line(f"  {self._mark('31', '✗')} {text}")

    def note(self, text: str) -> None:
        self.line(f"  {self._mark('33', '!')} {text}")

    def step(self, text: str) -> None:
        self.line(f"  → {text}")

    def fact(self, key: str, value: str) -> None:
        self.facts[key] = value


# --------------------------------------------------------------------------- #
# Running things. read() always runs; act() is what --dry-run replaces with a
# description, so a dry run can never change anything by accident.
# --------------------------------------------------------------------------- #
class Shell:
    def __init__(self, report: Report, dry_run: bool = False):
        self.report = report
        self.dry_run = dry_run

    def read(self, argv: Sequence[str], *, input: Optional[bytes] = None, timeout: Optional[float] = 120,
             check: bool = False) -> subprocess.CompletedProcess:
        proc = subprocess.run(list(argv), input=input, capture_output=True, timeout=timeout)
        if check and proc.returncode != 0:
            raise Refused(f"{shlex.join(argv)} exited {proc.returncode}: {proc.stderr.decode(errors='replace')[-400:]}")
        return proc

    def text(self, argv: Sequence[str], **kwargs) -> str:
        return self.read(argv, **kwargs).stdout.decode(errors="replace")

    def act(self, argv: Sequence[str], *, describe: str = "", input: Optional[bytes] = None,
            timeout: Optional[float] = None, check: bool = True, env: Optional[Dict[str, str]] = None,
            stream_output: bool = False) -> subprocess.CompletedProcess:
        shown = describe or shlex.join(argv)
        if self.dry_run:
            self.report.step(f"would run: {shown}")
            return subprocess.CompletedProcess(list(argv), 0, b"", b"")
        self.report.step(shown)
        run_env = {**os.environ, **env} if env else None
        if stream_output:
            proc = subprocess.run(list(argv), input=input, timeout=timeout, env=run_env,
                                  stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
            for text_line in proc.stdout.decode(errors="replace").splitlines()[-30:]:
                self.report.line(f"      {text_line}")
        else:
            proc = subprocess.run(list(argv), input=input, capture_output=True, timeout=timeout, env=run_env)
        if check and proc.returncode != 0:
            err = (proc.stderr or b"").decode(errors="replace")[-600:] if not stream_output else ""
            raise Refused(f"{shown} exited {proc.returncode}{': ' + err if err else ''}")
        return proc


# --------------------------------------------------------------------------- #
# Pure helpers (tested in tests/scripts/test_vm_release.py)
# --------------------------------------------------------------------------- #
# Where the trip-container host script keeps its root-owned configuration (scripts/trip-container-host.py,
# CONFIG_PATH): the release tool reads one key from it, TRIP_CONTAINER_MOUNT_ROOT, and nothing else.
TRIP_HOST_CONF = Path("/etc/kinerary/trip-container-host.conf")
# A trip's bind mount point is <TRIP_CONTAINER_MOUNT_ROOT>/<trip id>; the name is the host script's TRIP_ID_RE.
TRIP_BIND_NAME = re.compile(r"trip_[0-9a-f]{8,64}")


def trip_mount_root(conf_path: Optional[Path] = None) -> Optional[str]:
    """TRIP_CONTAINER_MOUNT_ROOT from the host script's configuration, or None when there is none to trust.

    None for a missing file, one that is not a plain file owned by root (or by the user running this tool, so a
    dry run by a developer or in a test reads it too), or one anyone else can write, or in such a directory: the
    answer widens what the network-mount guard tolerates, so the file is held to the host script's own rules
    (scripts/trip-container-host.py read_config, minus its link-count check). None means "no trip binds are
    tolerated", the guard's behaviour before trips had containers; the guard then says why when it refuses."""
    path = str(conf_path or TRIP_HOST_CONF)
    trusted = {0, os.geteuid()}
    try:
        parent = os.stat(os.path.dirname(path))
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        return None
    try:
        st = os.fstat(fd)
        if not S_ISREG(st.st_mode) or st.st_size > 65536:
            return None
        for entry in (st, parent):
            if entry.st_uid not in trusted or entry.st_mode & 0o022:
                return None
        text = os.read(fd, 65537).decode("utf-8", "replace")
    finally:
        os.close(fd)
    found = [line.partition("=")[2] for line in text.splitlines() if line.partition("=")[0] == "TRIP_CONTAINER_MOUNT_ROOT"]
    value = found[0] if len(found) == 1 else ""
    if not value.startswith("/") or value != os.path.normpath(value) or value == "/":
        return None
    return value


def is_trip_bind(target: str, mount_root: Optional[str]) -> bool:
    """A trip container's store bind: exactly <mount root>/<trip id>, one level, nothing deeper."""
    if not mount_root:
        return False
    parent, _, name = target.rstrip("/").rpartition("/")
    return parent == mount_root.rstrip("/") and TRIP_BIND_NAME.fullmatch(name) is not None


def foreign_network_mounts(findmnt_targets: str, documents_mount: Optional[str],
                           trip_mount_root_path: Optional[str] = None) -> List[str]:
    """The network mounts a release still refuses: every one except the documents mount vm.env names, and the
    trip containers' binds of it.

    The guard exists because a snapshot's filesystem freeze could hang on a network filesystem (and on
    2026-09-13 a vzdump onto the trips' NFS share froze this VM). The document store is the one network
    mount the product needs here (KINERARY_NFS_ROOT: originals hard-linked into the trips' directories on
    the same export), so it is tolerated by its exact path and nothing else is: a mount below it, or any
    second share, is still refused. With no documents mount configured, every network mount is refused,
    as before. A stalled freeze is still thawed host-side by the snapshot step's own limit.

    A vm-container trip adds one bind mount per trip, `<TRIP_CONTAINER_MOUNT_ROOT>/<trip id>`, of that trip's
    directory on the same export (the host script binds an open descriptor, so the daemon never holds a store
    path). findmnt reports each as a network mount. It is the documents mount seen through another door, not a
    second share, so it is tolerated on the same terms: by exact shape (one level under the configured root,
    named like a trip id), and only when vm.env names a documents mount at all. Anything else under the root,
    deeper or differently named, is refused like any other network mount.
    """
    allowed = (documents_mount or "").rstrip("/")
    targets = [t.strip() for t in findmnt_targets.splitlines() if t.strip()]
    return [t for t in targets
            if (not allowed or t.rstrip("/") != allowed)
            and not (allowed and is_trip_bind(t, trip_mount_root_path))]


def read_env_text(text: str) -> Dict[str, str]:
    values: Dict[str, str] = {}
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        values[key.strip()] = value.strip()
    return values


def update_env_text(text: str, updates: Dict[str, str]) -> str:
    """Replace KEY= lines in place; append keys that are absent. Nothing else moves."""
    seen = set()
    out = []
    for raw in text.splitlines():
        key = raw.split("=", 1)[0].strip() if "=" in raw and not raw.lstrip().startswith("#") else None
        if key in updates:
            out.append(f"{key}={updates[key]}")
            seen.add(key)
        else:
            out.append(raw)
    for key, value in updates.items():
        if key not in seen:
            out.append(f"{key}={value}")
    return "\n".join(out) + "\n"


def site_from_texts(control_plane_env: Optional[str], provisioning_env: str, vm_env: str) -> Dict[str, str]:
    """The deployment's facts from kinerary-deploy's files. Refuses rather than guesses.

    Only the keys this tool needs are kept from provisioning.env, which also
    holds credentials. vm.env overrides it, in the order compose reads them.
    Every value that ends up in an ssh command line is checked here.
    """
    if control_plane_env is None:
        raise Refused(f"{SITE_FILE} is missing — this deployment's infrastructure facts (VMID, Proxmox keys, bot) "
                      "live in the private kinerary-deploy repo as control-plane.env, not in this public tool")
    site = read_env_text(control_plane_env)
    for source in (read_env_text(provisioning_env), read_env_text(vm_env)):
        for key in ("PROXMOX_HOST", "PROXMOX_SSH_USER"):
            if source.get(key):
                site[key] = source[key]
    missing = [key for key in SITE_REQUIRED if not site.get(key)]
    if missing:
        raise Refused(f"control-plane.env / provisioning.env lack: {', '.join(missing)}")
    checks = {
        "CP_VMID": r"^[0-9]{1,9}$",
        "CP_EXPECT_BOT": r"^[A-Za-z0-9_]{5,64}$",
        "CP_PROXMOX_SSH_KEY_ON_VM": r"^[A-Za-z0-9_./~-]+$",
        "CP_PROXMOX_KNOWN_HOSTS_ON_VM": r"^[A-Za-z0-9_./~-]+$",
        "PROXMOX_HOST": r"^[A-Za-z0-9.:-]+$",
        "PROXMOX_SSH_USER": r"^[a-z_][a-z0-9_-]{0,31}$",
        "CP_REFUSE_STORAGE": r"^[A-Za-z0-9._ -]*$",
    }
    for key, pattern in checks.items():
        if key in site and not re.match(pattern, site[key]):
            raise Refused(f"{key} has characters it may not: {site[key][:40]!r}")
    return {key: site[key] for key in (*SITE_REQUIRED, "CP_REFUSE_STORAGE") if key in site}


def compose_profiles(*env_texts: str) -> List[str]:
    """COMPOSE_PROFILES as compose itself reads it from the env files: the last file to set it wins."""
    value = ""
    for text in env_texts:
        value = read_env_text(text).get("COMPOSE_PROFILES", value)
    return [p.strip().strip("\"'") for p in value.split(",") if p.strip()]


def compose_defines_web(compose_text: str) -> bool:
    """Whether a compose.vm.yml carries both web services. Looked up in the TARGET
    revision's file: a rollback to a version from before the portal existed has none,
    and must neither expect its images nor start it."""
    return all(re.search(rf"^  {re.escape(name)}:\s*$", compose_text, re.M) for name in WEB_SERVICES)


# --------------------------------------------------------------------------- #
# WhatsApp through the relay: an OPTIONAL overlay (compose.vm.whatsapp.yml) that adds the
# bridge sidecar and gives the relay its two secrets. Off unless vm.env says
# WHATSAPP_BRIDGE_ENABLED=1; off, nothing below changes a single command, image or line
# of output. It is an overlay and not a profile because a secret cannot be attached to
# the relay conditionally (docs/control-plane-vm-deployment.md, "WhatsApp").
#
# Every compose call this tool makes carries the overlay or none of them do: the relay is
# recreated by vm-relay-restart.sh, and a relay recreated from compose.vm.yml alone has no
# WhatsApp secrets (it logs relay.whatsapp_disabled, Telegram looks fine), while a bridge
# left out of a `up --remove-orphans` is removed as an orphan.
# --------------------------------------------------------------------------- #
WHATSAPP_FLAG = "WHATSAPP_BRIDGE_ENABLED"
WHATSAPP_OVERLAY = "compose.vm.whatsapp.yml"
# Trip sites as containers (docs/specs/sprint-9/x-trip-vm-container-placement.md): an OPTIONAL overlay that puts the
# runtime gateway on the trips network and gives the worker its trip-container key. On exactly when vm.env sets
# TRIP_CONTAINER_NETWORK (non-empty) and the checked-out version carries the file; in EVERY compose call or in none.
TRIPS_NETWORK_VAR = "TRIP_CONTAINER_NETWORK"
TRIPS_OVERLAY = "compose.vm.trips.yml"
WHATSAPP_SERVICE = "whatsapp-bridge"
WHATSAPP_SECRET_NAMES = ("whatsapp_bridge_secret", "whatsapp_sender_id_key")
WHATSAPP_DEFAULT_PORT = "4340"
WHATSAPP_BRIDGE_UID = 1000   # the image's `node` user; the overlay pins it, and the relay (also node) reads the same secret file
#: What the bridge's /health may say about itself; anything else is reported as unrecognised, never echoed.
WHATSAPP_STATES = ("starting", "connecting", "connected", "disconnected", "logged_out", "replaced", "unpaired")
WHATSAPP_STATE_POLLS, WHATSAPP_STATE_STEP_SECONDS = 10, 3   # a bridge that is still connecting gets 30 s


def truthy(value: str) -> bool:
    # A trailing ` # comment` is dropped (vm.env.example once carried one on this line): reading `1   # on`
    # as "not on" would silently leave the overlay out.
    value = re.sub(r"\s+#.*$", "", value.strip())
    return value.strip().strip("\"'").strip().lower() in ("1", "true", "yes", "on")


#: The deployment's switch for the pre-upgrade Proxmox snapshot (vm.env). Unset or empty means ON, the behaviour
#: before the switch existed. Only the two words below are understood: a typo is a refusal, never "off".
SNAPSHOT_SETTING = "KINERARY_RELEASE_SNAPSHOT"
SNAPSHOT_OFF_TEXT = f"snapshot: off ({SNAPSHOT_SETTING})"
#: What history records in the snapshot column of an upgrade made with the snapshot off.
SNAPSHOT_OFF_RECORD = "off"


def release_snapshot_enabled(value: Optional[str]) -> bool:
    """KINERARY_RELEASE_SNAPSHOT as written in vm.env: True = take the snapshot (the default), False = skip it.

    Fails CLOSED: anything but `on` / `off` (any case, quotes and a trailing comment allowed) is refused, so a
    misspelling ("of", "0", "false", "no") can never switch the snapshot off by accident. Off is the one
    setting that removes a safety net, and it has to be spelled out."""
    cleaned = re.sub(r"\s+#.*$", "", (value or "").strip()).strip().strip("\"'").strip().lower()
    if cleaned in ("", "on"):
        return True
    if cleaned == "off":
        return False
    raise Refused(f"{SNAPSHOT_SETTING}={value!r} in vm.env is not 'on' or 'off' - refusing rather than guess "
                  f"(an unrecognised value is never read as off). Set it to on or off, or remove the line to keep "
                  f"taking the snapshot. Nothing was changed.")


def whatsapp_flag(*env_texts: str) -> bool:
    """WHATSAPP_BRIDGE_ENABLED as vm-compose-files.sh reads it: the last env file to set it wins."""
    value = ""
    for text in env_texts:
        value = read_env_text(text).get(WHATSAPP_FLAG, value)
    return truthy(value)


def compose_defines_whatsapp(overlay_text: str) -> bool:
    """Whether a compose.vm.whatsapp.yml defines the bridge. Looked up in the TARGET revision's
    file, like the portal: a rollback to a version from before the overlay has none."""
    return bool(re.search(rf"^  {re.escape(WHATSAPP_SERVICE)}:\s*$", overlay_text, re.M))


def whatsapp_profile_problems(env: Dict[str, str], profile: Optional[Dict]) -> List[str]:
    """Why the architecture profile would leave the relay without a working WhatsApp even though the
    bridge runs. Names only, never a value. These disable WhatsApp, not the relay, so they are warnings."""
    port = env.get("WHATSAPP_BRIDGE_PORT") or WHATSAPP_DEFAULT_PORT
    if profile is None:
        return ["the architecture profile named by KINERARY_ARCHITECTURE_PROFILE could not be read, so relay.whatsapp was not checked"]
    block = (profile.get("relay") or {}).get("whatsapp")
    if not isinstance(block, dict):
        return ["the architecture profile has no relay.whatsapp block: the bridge would run and the relay would not use it"]
    problems = []
    if block.get("bridge_url") != f"http://127.0.0.1:{port}":
        problems.append(f"relay.whatsapp.bridge_url is not http://127.0.0.1:{port} (WHATSAPP_BRIDGE_PORT)")
    for key, secret in (("bridge_secret_ref", WHATSAPP_SECRET_NAMES[0]), ("sender_id_secret_ref", WHATSAPP_SECRET_NAMES[1])):
        if block.get(key) != f"file:///run/secrets/{secret}":
            problems.append(f"relay.whatsapp.{key} is not file:///run/secrets/{secret}, the file the overlay mounts in the relay")
    if not re.fullmatch(r"[0-9]{6,15}", str(block.get("number", ""))):
        problems.append("relay.whatsapp.number is not digits only, country code first")
    return problems


def whatsapp_secret_problems(directory: Path) -> List[str]:
    """What is wrong with the two secret files, by name; a value is never read into a message."""
    problems = []
    values: Dict[str, str] = {}
    for name in WHATSAPP_SECRET_NAMES:
        path = directory / name
        try:
            mode = path.stat().st_mode & 0o777
            values[name] = path.read_text().strip()
        except OSError:
            problems.append(f"{path} is missing or unreadable")
            continue
        if mode & 0o077:
            problems.append(f"{name} is readable by group or others (mode {mode:04o}); the bridge refuses such a secret file: chmod 0600")
    secret, key = values.get(WHATSAPP_SECRET_NAMES[0]), values.get(WHATSAPP_SECRET_NAMES[1])
    if secret is not None and (len(secret) < 32 or re.search(r"\s", secret)):
        problems.append(f"{WHATSAPP_SECRET_NAMES[0]} must be at least 32 characters with no whitespace")
    if key is not None and len(key.encode()) < 32:
        problems.append(f"{WHATSAPP_SECRET_NAMES[1]} must be at least 32 bytes")
    if secret and key and secret == key:
        problems.append("the two WhatsApp secrets hold the same value; they must differ")
    return problems


def whatsapp_session_problems(session_dir: str, uid: int) -> Tuple[List[str], bool]:
    """(problems, paired) for the host session directory. The bridge's own refusal to run inside a git
    work tree cannot see past the mount point inside its container, so it is enforced here."""
    if not session_dir:
        return ["WHATSAPP_SESSION_DIR is not set in vm.env"], False
    path = Path(session_dir)
    if not path.is_absolute():
        return ["WHATSAPP_SESSION_DIR must be an absolute path (it is a host path)"], False
    if not path.is_dir():
        return ["WHATSAPP_SESSION_DIR does not exist or is not a directory: create it (mode 0700, owned by the bridge's uid), then pair"], False
    problems = []
    real = path.resolve()
    for candidate in (path, real):
        for parent in (candidate, *candidate.parents):
            if (parent / ".git").exists():
                problems.append("WHATSAPP_SESSION_DIR is inside a git work tree: the session is a credential and must live outside every checkout")
                break
        else:
            continue
        break
    stat = real.stat()
    if stat.st_mode & 0o077:
        problems.append(f"WHATSAPP_SESSION_DIR is readable by group or others (mode {stat.st_mode & 0o777:04o}): chmod 0700")
    if stat.st_uid != uid:
        problems.append(f"WHATSAPP_SESSION_DIR is owned by uid {stat.st_uid}, not {uid} (the uid the bridge runs as): it could not write its session")
    return problems, (real / "creds.json").is_file()


# The env:// targets compose.vm.yml gives the api for the `web` block's secret references.
WEB_API_ENV =("RUNTIME_EXCHANGE_KEY", "PORTAL_EMAIL_API_KEY")
WEB_REQUIRED_ENV = ("RUNTIME_EXCHANGE_KEY", "RUNTIME_COOKIE_SECRET", "PORTAL_ORIGIN", "RUNTIME_ORIGIN",
                    "KINERARY_ARCHITECTURE_PROFILE")


def registrable_domain(hostname: str, public_suffixes: Sequence[str] = ()) -> str:
    """The same approximation runtime-gateway/server.js makes (its comment explains it):
    the last two labels, three when the last two are a listed public suffix; an IP or a
    single-label host is its own site."""
    hostname = hostname.lower()
    labels = hostname.split(".")
    if len(labels) < 2 or re.fullmatch(r"[\d.]+", hostname) or ":" in hostname or hostname.startswith("["):
        return hostname
    tail2 = ".".join(labels[-2:])
    return ".".join(labels[-3:]) if tail2 in public_suffixes and len(labels) >= 3 else tail2


def relay_key_problems(env: Dict[str, str], profile: Dict) -> List[str]:
    """The relay's per-gateway key setting, found BEFORE anything is switched (#597 K1).
    In `both` and `derived` the profile must name `relay.gateway_key_master_refs`, and no
    derivation master may hold the same value as a shared secret in
    `relay.gateway_secret_refs`: the master has to be one no gateway profile has held, and
    the relay and the companion control MCP refuse to start otherwise. Only references this
    host can read are compared (`env://` from vm.env, `file://` when the file is here);
    names of fields only, never a value."""
    relay = profile.get("relay")
    if not isinstance(relay, dict):
        return []
    mode = relay.get("gateway_key_mode", "shared")
    if mode not in ("shared", "both", "derived"):
        return ["relay.gateway_key_mode is not shared, both or derived"]
    if mode == "shared":
        return []
    masters = [r for r in (relay.get("gateway_key_master_refs") or []) if isinstance(r, str)]
    if not masters:
        return [f"relay.gateway_key_mode is {mode} but relay.gateway_key_master_refs is missing: per-gateway keys "
                f"are derived from a secret no gateway profile has held, not from relay.gateway_secret_refs"]

    def value(ref: str) -> Optional[str]:
        if ref.startswith("env://"):
            return env.get(ref[len("env://"):]) or None
        if ref.startswith("file://"):
            try:
                return Path(ref[len("file://"):]).read_text().strip() or None
            except OSError:
                return None
        return None

    shared_refs = [r for r in (relay.get("gateway_secret_refs") or []) if isinstance(r, str)]
    problems = []
    if any(m in shared_refs for m in masters):
        problems.append("a relay.gateway_key_master_refs reference is also in relay.gateway_secret_refs")
    shared_values = {v for v in (value(r) for r in shared_refs) if v}
    if any(v in shared_values for v in (value(m) for m in masters) if v):
        problems.append("a relay.gateway_key_master_refs secret equals a relay.gateway_secret_refs secret; "
                        "the derivation master must be one no gateway profile has held")
    return problems


def web_config_problems(env: Dict[str, str], profile: Optional[Dict]) -> List[str]:
    """What would stop the portal and gateway from working, found BEFORE anything is
    switched. Names only, never values: the env holds the exchange key and cookie secret.

    The gateway and the api's `web` block each state the two public origins; they must
    agree or every sign-in and every launch is refused at runtime, in a way that points
    nowhere near the cause."""
    problems = [f"{name} is not set in vm.env" for name in WEB_REQUIRED_ENV if not env.get(name)]
    if env.get("PORTAL_ORIGIN") and env.get("RUNTIME_ORIGIN") and env.get("RUNTIME_SAME_SITE_OK") != "1":
        # The gateway refuses to start across sites (its trip cookie is SameSite=Strict).
        # Found here, that is a refused plan; found there, it is a failed upgrade.
        suffixes = [s.strip().lower() for s in env.get("RUNTIME_PUBLIC_SUFFIXES", "").split(",") if s.strip()]
        try:
            hosts = [urllib.parse.urlparse(env[name]).hostname or "" for name in ("PORTAL_ORIGIN", "RUNTIME_ORIGIN")]
        except ValueError:
            hosts = []
        if len(hosts) != 2 or not all(hosts):
            problems.append("PORTAL_ORIGIN and RUNTIME_ORIGIN must be origins with a host name")
        elif registrable_domain(hosts[0], suffixes) != registrable_domain(hosts[1], suffixes):
            problems.append("PORTAL_ORIGIN and RUNTIME_ORIGIN are not the same site (the trip cookie is SameSite=Strict, so every "
                            "launch would loop and the gateway refuses to start); put both under one registrable domain, "
                            "or list a public suffix in RUNTIME_PUBLIC_SUFFIXES")
    # Per-trip keys are a rotation (docs/runtime-session-exchange.md, "Rolling it out"):
    # with the master set, the gateway refuses to start when any two of these hold one
    # value, and the worker (fed RUNTIME_TRIP_KEY_MASTER and RUNTIME_EXCHANGE_KEY by
    # compose.vm.yml) refuses the same. Found here, that is a refused plan instead of a
    # failed upgrade. Names only, never values.
    if env.get("RUNTIME_TRIP_KEY_MASTER"):
        keys = [name for name in ("RUNTIME_EXCHANGE_KEY", "RUNTIME_TRIP_KEY_MASTER", "RUNTIME_LEGACY_TRIP_KEY") if env.get(name)]
        for i, first in enumerate(keys):
            for second in keys[i + 1:]:
                if env[first] == env[second]:
                    problems.append(f"{first} and {second} hold the same value; with RUNTIME_TRIP_KEY_MASTER set they must "
                                    f"all differ (rotate RUNTIME_EXCHANGE_KEY: the current value becomes "
                                    f"RUNTIME_LEGACY_TRIP_KEY and a new one goes to the api and the gateway)")
    if env.get("KINERARY_ARCHITECTURE_PROFILE") and profile is None:
        problems.append("KINERARY_ARCHITECTURE_PROFILE does not name a readable JSON file")
    elif profile is not None:
        problems.extend(relay_key_problems(env, profile))
        web = profile.get("web")
        if not isinstance(web, dict):
            problems.append("the architecture profile has no `web` block, so the api would serve no portal routes")
        else:
            for env_name, key in (("PORTAL_ORIGIN", "public_origin"), ("RUNTIME_ORIGIN", "runtime_origin")):
                have, want = env.get(env_name, "").rstrip("/"), str(web.get(key, "")).rstrip("/")
                if have and want and have != want:
                    problems.append(f"{env_name} differs from the profile's web.{key}")
            # Google sign-in is the Identity Services ID-token flow: ONE public string, no secret, no env variable. The
            # old secret-ref pair is refused by the api's config loader at boot; found here it is a refused plan instead.
            for retired in ("google_client_id_secret_ref", "google_client_secret_ref"):
                if retired in web:
                    problems.append(f"web.{retired} is no longer supported: replace the pair with web.google_client_id "
                                    f"(the OAuth client ID, a string ending in .apps.googleusercontent.com)")
            google_id = web.get("google_client_id")
            if google_id is not None and not (isinstance(google_id, str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*\.apps\.googleusercontent\.com", google_id)):
                problems.append("web.google_client_id is not an OAuth client ID (it must end in .apps.googleusercontent.com)")
            # An env:// reference can only be satisfied by a variable compose.vm.yml hands the
            # api; anything else is empty there and stops the api at boot.
            for key, ref in sorted(web.items()):
                if key in ("google_client_id_secret_ref", "google_client_secret_ref"):
                    continue  # already reported above, with the instruction
                if key.endswith("_secret_ref") and isinstance(ref, str) and ref.startswith("env://"):
                    name = ref[len("env://"):]
                    if name not in WEB_API_ENV:
                        problems.append(f"web.{key} names env://{name}, which compose.vm.yml does not pass to the api "
                                        f"(it passes {', '.join(WEB_API_ENV)})")
                    elif not env.get(name):
                        problems.append(f"web.{key} names env://{name}, which is not set in vm.env")
    return problems


def rollback_declaration(sql: str) -> Optional[Tuple[str, str]]:
    """(`compatible`|`breaking`, reason) from a migration's first 20 lines, or None."""
    match = ROLLBACK_HEADER.search("\n".join(sql.splitlines()[:20]))
    return (match.group(1), match.group(2).strip()) if match else None


def classify_migrations(files: Iterable[str], declaration: Callable[[str], Optional[Tuple[str, str]]]
                        ) -> Tuple[str, List[Tuple[str, str, str]]]:
    """Verdict over a set of migrations: `compatible` only if EVERY one says so.

    An undeclared migration is `breaking` — fail safe, so a missing header can
    never make keeping the newer database look safe.
    """
    details: List[Tuple[str, str, str]] = []
    verdict = "compatible"
    for name in sorted(files):
        declared = declaration(name)
        kind, reason = declared if declared else ("breaking", "no `-- rollback:` header — treated as breaking")
        if kind != "compatible":
            verdict = "breaking"
        details.append((name, kind, reason))
    return verdict, details


def extract_agent_tools(interview_mcp_source: str) -> List[str]:
    """The *_for_chat tools interview-mcp.ts registers behind AGENT_KEY.

    Same extraction as interview-stack-deploy/deploy.sh: from `if (AGENT_KEY)`
    to the end, newlines collapsed, `mcp.tool( "name"`.
    """
    start = interview_mcp_source.find("if (AGENT_KEY)")
    if start < 0:
        return []
    body = interview_mcp_source[start:].replace("\n", " ")
    return re.findall(r'mcp\.tool\( *"([a-z_]+)"', body)


def extract_companion_tools(companion_mcp_source: str) -> List[str]:
    """The tools companion-mcp.ts registers (the `trip-control` server every
    companion's gateway connects to): every `mcp.tool( "name"` in the file."""
    return re.findall(r'mcp\.tool\(\s*"([a-z_]+)"', companion_mcp_source)


# The MCP servers whose containers the switch recreates, and the source file that says
# which tools each must offer. A gateway holds its connection to one of these from before
# the switch until it is restarted, so these are the servers a failed restart leaves STALE.
MCP_SERVER_SOURCES: Dict[str, Tuple[str, Callable[[str], List[str]]]] = {
    "interview": ("interview-mcp.ts", extract_agent_tools),
    "trip-control": ("companion-mcp.ts", extract_companion_tools),
}


def mcp_server_names(config_text: str) -> List[str]:
    """The MCP servers a Hermes profile is configured to use: the keys under the
    top-level `mcp_servers:` of its config.yaml, minus any marked `enabled: false`.
    The tool carries no YAML parser, and needs only this one shape."""
    lines = config_text.splitlines()
    names: List[str] = []
    for index, raw in enumerate(lines):
        if not re.match(r"^mcp_servers\s*:\s*(#.*)?$", raw):
            continue
        indent: Optional[int] = None
        current: Optional[str] = None
        for line in lines[index + 1:]:
            if not line.strip() or line.lstrip().startswith("#"):
                continue
            lead = len(line) - len(line.lstrip(" "))
            if lead == 0:
                break
            if indent is None:
                indent = lead
            if lead == indent:
                match = re.match(r"^\s*(?:\"([^\"]+)\"|'([^']+)'|([A-Za-z0-9_.-]+))\s*:", line)
                current = next((g for g in match.groups() if g), None) if match else None
                if current:
                    names.append(current)
            elif current and re.match(r"^\s*enabled\s*:\s*(false|no|off)\s*(#.*)?$", line, re.I) and current in names:
                names.remove(current)
        break
    return names


class Registration(NamedTuple):
    count: int
    tools: str   # what the gateway logged after "tool(s):"


REGISTERED_LINE = re.compile(r"MCP server '([^']+)'.*?registered (\d+) tool(?:\(s\))?:?(.*)$")


def log_lines(path: Path) -> List[str]:
    return path.read_text(errors="replace").splitlines() if path.exists() else []


def registrations(lines: Sequence[str], server: str) -> List[Registration]:
    """Every line where a gateway registered `server`'s tools, oldest first."""
    found = []
    for raw in lines:
        match = REGISTERED_LINE.search(raw)
        if match and match.group(1) == server:
            found.append(Registration(int(match.group(2)), match.group(3)))
    return found


def missing_tools(registered: Registration, expected: Sequence[str]) -> List[str]:
    """Expected tool names the registration line does not carry. Whole names only:
    `answer_for_chat` is not there because `collect_answer_for_chat` is."""
    return [name for name in expected
            if not re.search(rf"(?<![A-Za-z0-9_])(?:mcp__[A-Za-z0-9_-]+?__)?{re.escape(name)}(?![A-Za-z0-9_])", registered.tools)]


# --------------------------------------------------------------------------- #
# Verify's vocabulary: checks, and what an upgrade did to them
# --------------------------------------------------------------------------- #
class Check(NamedTuple):
    """One thing verify looked at. `id` is stable between runs (it is what a baseline is
    compared on), `code` is `ok` or a short reason, `text` is the line a person reads and
    is never saved."""
    id: str
    ok: bool
    code: str
    text: str = ""


class Findings:
    """What a verify run found, in the order it should be printed: Checks, and plain notes."""

    def __init__(self, items: Iterable[Union[Check, str]] = ()):
        self.items: List[Union[Check, str]] = list(items)
        self.bridge_of: Dict[str, str] = {}   # companion profile -> the trip slug whose bridge it uses

    def check(self, check_id: str, ok: bool, code: str, text: str) -> None:
        self.items.append(Check(check_id, bool(ok), "ok" if ok else code, text))

    def note(self, text: str) -> None:
        self.items.append(text)

    @property
    def checks(self) -> List[Check]:
        return [item for item in self.items if isinstance(item, Check)]


class VerifyResult(NamedTuple):
    checks: List[Check]
    caused: List[Check]         # failing now, and the upgrade's doing (or its to own)
    preexisting: List[Check]    # failing the same way before the upgrade, in a class it does not own
    unknown: List[Check]        # failing, with no baseline to say where it came from
    unverifiable: List[Check]   # a bridge too old to answer /health: listed, never a failure

    @property
    def ok(self) -> bool:
        return not self.caused and not self.unknown


class Gateways(NamedTuple):
    """What the Hermes supervisor says is running, and what to do about each slot."""
    running: List[str]                  # up, with a profile, not retired: the set to restart
    skipped: List[Tuple[str, str]]      # (profile, why it is left alone)
    expected: List[str]                 # the interview's profile and every live companion's
    not_running: List[str]              # expected and not running: reported, never started here
    error: Optional[str]                # the supervisor could not be read


#: The classes of check an upgrade does not own, and so may find already failing. Everything the
#: switch restarts or replaces (readyz, migrations, image tags, the relay, the gateways and
#: their tools) is its own work and always counts. The one derived exemption: a companion's
#: site-connection tools while its bridge is pre-existing (see classify()).
#: `docstore:` is exemptable because an unmounted share is not the upgrade's doing: a store that was missing
#: before and is missing the same way after is pre-existing, and a store that WAS there and is not now (the
#: restart lost it) still counts against the upgrade.
EXEMPTABLE = ("bridge:", "companion-connected:", "docstore:")
UNVERIFIABLE_CODE = "NO_HEALTH_ROUTE"


def classify(baseline: Optional[Sequence[Check]], now: Sequence[Check],
             bridge_of: Optional[Mapping[str, str]] = None) -> VerifyResult:
    """Sort the failures of a verify run by origin.

    With a baseline (the same checks, taken before anything changed):
      - a failure in an exemptable class that failed the SAME WAY before is pre-existing;
      - anything else that fails is caused: it passed before, did not exist, failed
        differently (the safe reading), or is the switch's own work;
      - `tools:<profile>:<server>` for a companion's site connection (a server the switch
        does not replace) follows its trip's bridge: pre-existing exactly when that
        bridge is;
      - a bridge too old to have /health is "cannot be verified": caused only if it
        answered /health in the baseline.
    Without one, every failure is of unknown origin. `bridge_of` maps companion profile to
    the trip slug whose `bridge:<slug>` check governs it."""
    now = list(now)
    order = {check.id: index for index, check in enumerate(now)}
    failing = [c for c in now if not c.ok]
    unverifiable = [c for c in failing if c.id.startswith("bridge:") and c.code == UNVERIFIABLE_CODE]
    rest = [c for c in failing if c not in unverifiable]
    if baseline is None:
        return VerifyResult(now, [], [], rest, unverifiable)
    before = {c.id: c for c in baseline}
    caused, pre = [], []
    for c in unverifiable[:]:
        if before.get(c.id) is not None and before[c.id].ok:
            unverifiable.remove(c)
            caused.append(c)
    pending: List[Check] = []
    for c in rest:
        earlier = before.get(c.id)
        if c.id.startswith(EXEMPTABLE) and earlier is not None and not earlier.ok and earlier.code == c.code:
            pre.append(c)
        else:
            pending.append(c)
    bridges_before = {c.id for c in pre if c.id.startswith("bridge:")}
    for c in pending:
        parts = c.id.split(":", 2)
        slug = (bridge_of or {}).get(parts[1]) if len(parts) == 3 and parts[0] == "tools" else None
        if slug and parts[2] not in MCP_SERVER_SOURCES and f"bridge:{slug}" in bridges_before:
            pre.append(c)
        else:
            caused.append(c)
    key = lambda c: order[c.id]  # noqa: E731
    return VerifyResult(now, sorted(caused, key=key), sorted(pre, key=key), [], sorted(unverifiable, key=key))


def preexisting_summary(result: VerifyResult) -> str:
    """The line the notification carries for failures the upgrade did not cause."""
    if not result.preexisting:
        return ""
    shown = [f"{c.id} ({c.code})" for c in result.preexisting[:10]]
    more = len(result.preexisting) - len(shown)
    return ("Not caused by this upgrade (already failing before this upgrade): " + ", ".join(shown)
            + (f", and {more} more" if more > 0 else ""))


def save_baseline(checks: Sequence[Check], path: Path) -> None:
    """{id, ok, code} per check and nothing else: no text, so nothing a bridge or a log said."""
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd = os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as handle:
        json.dump([{"id": c.id, "ok": c.ok, "code": c.code} for c in checks], handle, indent=1)
        handle.write("\n")


def load_baseline(path: Path) -> List[Check]:
    return [Check(item["id"], bool(item["ok"]), str(item["code"])) for item in json.loads(path.read_text())]


# The bridge's /health answers in the shapes scripts/companion-install-host.sh
# (bridge_health_code) reads; the codes are the same words, so one vocabulary serves both.
BRIDGE_CODE = re.compile(r'^\{.*"code":"([A-Za-z0-9_]{1,40})"[,}]')


def bridge_health_code(body: str) -> str:
    """`ok` or the one short word a /health body amounts to. The body is another
    process's output: only a single line, and only a code in [A-Za-z0-9_]{1,40}, gets through,
    so a body cannot forge a second line of the report."""
    body = body.strip()
    if not body:
        return "none"
    if len(body.splitlines()) == 1:
        if '"ok":true' in body:
            return "ok"
        match = BRIDGE_CODE.match(body)
        if match and match.group(1) != "ok":
            return match.group(1)
    if body == '{"error":"unauthorized"}':
        return "BRIDGE_401"
    if "Cannot GET /health" in body:
        return "NO_HEALTH_ROUTE"
    return "UNRECOGNIZED"


def bridge_health(port: str, key: str, timeout: float = 15) -> str:
    """Ask a trip-mcp bridge on loopback whether it can reach its trip. The key travels in
    a request header from this process: never in an argv, where `ps` would show it."""
    if not key:
        return "NO_KEY"
    if not re.fullmatch(r"[0-9]{1,5}", port or ""):
        return "none"
    request = urllib.request.Request(f"http://127.0.0.1:{port}/health", headers={"X-API-Key": key})
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            body = response.read(4096).decode(errors="replace")
    except urllib.error.HTTPError as error:   # 401/404/503 carry the verdict in their body
        body = error.read(4096).decode(errors="replace")
    except Exception:  # noqa: BLE001 - refused, reset, timed out: no answer
        return "none"
    return bridge_health_code(body)



# The shared trip-mcp bridge (mcp/README.md "Shared mode"): one process for every trip whose route file
# it reads. Named in vm.env with the same two variables scripts/companion-install-host.sh reads, so the
# install path and this check agree on what "shared" means. Both set, or it is not shared mode.
SHARED_BRIDGE_ENV = ("KINERARY_SHARED_BRIDGE_ROUTES_DIR", "KINERARY_SHARED_BRIDGE_URL")
SHARED_BRIDGE_URL = re.compile(r"http://(?:127\.0\.0\.1|localhost):([0-9]{1,5})")


def shared_bridge_of(env: Mapping[str, str]) -> Tuple[Optional[Path], Optional[str], str]:
    """(routes dir, loopback port, problem) from vm.env. Neither variable: (None, None, "").
    One alone, or a URL off loopback: a problem, said aloud; never a guess at the other half.
    Loopback only because the companion's token travels on it in the clear."""
    routes, url = (env.get(name, "").strip() for name in SHARED_BRIDGE_ENV)
    if not routes and not url:
        return None, None, ""
    if not routes or not url:
        missing = SHARED_BRIDGE_ENV[1] if routes else SHARED_BRIDGE_ENV[0]
        return None, None, f"vm.env sets only one of {' and '.join(SHARED_BRIDGE_ENV)} ({missing} is unset): shared trip-mcp bridge checks are off"
    match = SHARED_BRIDGE_URL.fullmatch(url.rstrip("/"))
    if not match:
        return Path(routes), None, f"{SHARED_BRIDGE_ENV[1]} is not http://127.0.0.1:<port>: the shared bridge is not asked"
    return Path(routes), match.group(1), ""


def profile_trip_mcp_token(profile_env: Path) -> str:
    """The companion's TRIP_MCP_TOKEN, the key the shared bridge knows it by; empty when absent or
    malformed. Read here and sent only as a request header, like the per-trip key."""
    try:
        values = read_env_text(profile_env.read_text())
    except OSError:
        return ""
    token = values.get("TRIP_MCP_TOKEN", "").replace('"', "").replace("'", "").replace("\r", "")
    return token if re.fullmatch(r"[A-Za-z0-9._~+/=-]{16,256}", token) else ""


def parse_runner_output(text: str) -> Tuple[Dict[str, str], List[Tuple[str, str]], List[Tuple[str, int, str]]]:
    """proxmox-snapshot-runner.sh output → (values, checks, snapshots)."""
    values: Dict[str, str] = {}
    checks: List[Tuple[str, str]] = []
    snapshots: List[Tuple[str, int, str]] = []
    for line in text.splitlines():
        if "=" not in line:
            continue
        key, value = line.split("=", 1)
        if key.startswith("check."):
            checks.append((key[len("check."):], value))
        elif key == "snapshot":
            parts = value.split("\t")
            name = parts[0]
            snaptime = int(parts[1]) if len(parts) > 1 and parts[1].isdigit() else 0
            snapshots.append((name, snaptime, parts[2] if len(parts) > 2 else ""))
        else:
            values[key] = value
    return values, checks, snapshots


def snapshots_to_prune(snapshots: Sequence[Tuple[str, int, str]], now: float, *, keep_newest: int,
                       max_age_days: Optional[int]) -> List[str]:
    """Release (pre-*) snapshots to delete: beyond the newest `keep_newest`, or
    (when max_age_days is set) older than that — but never the newest one."""
    releases = sorted([s for s in snapshots if s[0].startswith("pre-")], key=lambda s: s[1], reverse=True)
    doomed = []
    for index, (name, snaptime, _desc) in enumerate(releases):
        if index == 0:
            continue
        too_many = index >= keep_newest
        too_old = max_age_days is not None and (now - snaptime) > max_age_days * 86400
        if too_many or too_old:
            doomed.append(name)
    return doomed


def backups_to_prune(backups: Sequence[Tuple[str, int]], *, keep: int, max_total_bytes: int) -> List[str]:
    """Backup dirs (name, bytes), names sortable by time. Newest always kept."""
    ordered = sorted(backups, key=lambda b: b[0], reverse=True)
    doomed = [name for name, _ in ordered[keep:]]
    kept = [b for b in ordered[:keep]]
    total = sum(size for _, size in kept)
    while len(kept) > 1 and total > max_total_bytes:
        name, size = kept.pop()
        doomed.append(name)
        total -= size
    return doomed


TRIP_SITE_IMAGE = "trip-site"
#: What `trip-image` accepts: `available`, a digest, or a release id. Letters, digits and `_.-` only: it is put
#: into one SQL string (and is never a flag, a path or a docker argument).
TRIP_IMAGE_TARGET = re.compile(r"^(?:available|sha256:[0-9a-f]{64}|[0-9a-f]{64}|[A-Za-z0-9][A-Za-z0-9_.-]{0,79})$")
TRIP_SITE_DIGEST = re.compile(r"^(?:sha256:)?([0-9a-f]{64})$")
TRIP_SITE_TAG = re.compile(r"^trip-site:([0-9a-f]{64})$")


def trip_site_tag(digest: str) -> str:
    """`trip-site:<hex>` for a release's artifact digest (`sha256:<hex>` or the bare hex). A tag cannot hold the
    colon, and nothing but 64 lowercase hex digits may reach a docker argv from a database or a request."""
    match = TRIP_SITE_DIGEST.match(digest or "")
    if not match:
        raise Refused(f"{digest!r} is not a release digest (sha256:<64 hex>)")
    return f"{TRIP_SITE_IMAGE}:{match.group(1)}"


def trip_site_build_argv(digest: str, tool_root: Path, release_tree: Path) -> List[str]:
    """The build of one trip's site image: the release tree is the context (server/, site/, shared/), and the
    deployment's own files (the entrypoint, the shared nginx config) come from a checkout of this repository,
    named context `tool`. See the header of trip-site.Dockerfile."""
    return ["docker", "build",
            "-f", str(tool_root / "control-plane" / "deployment" / "trip-site.Dockerfile"),
            "--build-context", f"tool={tool_root}",
            "-t", trip_site_tag(digest),
            str(release_tree)]


def images_to_prune(tags: Iterable[str], keep_revs: Iterable[str],
                    trip_site_protected: Optional[Iterable[str]] = None) -> List[str]:
    """kinerary-cp/{api,worker,agent-runtime,portal,runtime-gateway,whatsapp-bridge}:<rev> images not in keep_revs,
    and trip-site:<digest> images no trip names.

    Hermes images are never pruned here: building one is a manual step.

    `trip_site_protected` is the release digests that a trip's current or previous release names (the way back
    must still run). None means "not known": no trip-site image is pruned at all, so a caller that could not
    read the set fails safe. An empty set means "known, and no trip names any". A tag that is not
    `trip-site:<64 hex>` is not ours and is never pruned.
    """
    keep = {r for r in keep_revs if r}
    protected = None
    if trip_site_protected is not None:
        protected = set()
        for digest in trip_site_protected:
            match = TRIP_SITE_DIGEST.match(digest or "")
            if match:
                protected.add(match.group(1))
    doomed = []
    for tag in tags:
        match = re.match(r"^kinerary-cp/(api|worker|agent-runtime|portal|runtime-gateway|whatsapp-bridge):([0-9a-f]{7,40})$", tag)
        if match and match.group(2) not in keep:
            doomed.append(tag)
            continue
        site = TRIP_SITE_TAG.match(tag)
        if site and protected is not None and site.group(1) not in protected:
            doomed.append(tag)
    return sorted(doomed)


# --------------------------------------------------------------------------- #
# History
# --------------------------------------------------------------------------- #
HISTORY_FIELDS = ["utc", "action", "from_rev", "to_rev", "hermes_from", "hermes_to", "snapshot",
                  "backup_dir", "verdict", "result", "actor", "baseline"]


def history_path() -> Path:
    return STATE_DIR / "history.tsv"


def read_history(path: Optional[Path] = None) -> List[Dict[str, str]]:
    path = path or history_path()
    if not path.exists():
        return []
    rows = []
    for raw in path.read_text().splitlines()[1:]:
        parts = raw.split("\t")
        if len(parts) < len(HISTORY_FIELDS):
            parts += [""] * (len(HISTORY_FIELDS) - len(parts))
        rows.append(dict(zip(HISTORY_FIELDS, parts)))
    return rows


def append_history(row: Dict[str, str], path: Optional[Path] = None) -> None:
    path = path or history_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    new = not path.exists()
    with path.open("a") as handle:
        if new:
            handle.write("\t".join(HISTORY_FIELDS) + "\n")
        handle.write("\t".join(str(row.get(f, "")).replace("\t", " ").replace("\n", " ") for f in HISTORY_FIELDS) + "\n")


# An upgrade with one of these results changed something that may need undoing,
# and its row carries the way back: the version it came from, the dump, the
# snapshot. `switching` is written BEFORE the switch starts, so a run that dies
# mid-switch still leaves one; the row written when it ends supersedes it.
SWITCHED_RESULTS = ("ok", "verify-failed", "switch-failed", "switching")
RECOVERABLE_RESULTS = SWITCHED_RESULTS + ("migrate-failed",)


def recovery_point(rows: Sequence[Dict[str, str]], current_rev: str, to: Optional[str] = None) -> Optional[Dict[str, str]]:
    """The upgrade whose way back applies to what is running now, or None.

    It must describe the running version: a switched upgrade landed on its
    to_rev; a migrate-failed one was put back on its from_rev, possibly with some
    of the new migrations committed. `to` picks the upgrade that came from that
    version. Without `to`, a rollback recorded after the latest upgrade means
    that upgrade was already undone.
    """
    def matches(rev: str, wanted: str) -> bool:
        return bool(rev) and bool(wanted) and (rev.startswith(wanted) or wanted.startswith(rev))

    for row in reversed(rows):
        if row["action"] == "rollback" and row["result"] in ("ok", "verify-failed") and to is None:
            return None
        if row["action"] != "upgrade" or row["result"] not in RECOVERABLE_RESULTS:
            continue
        running = row["to_rev"] if row["result"] in SWITCHED_RESULTS else row["from_rev"]
        if not matches(running, current_rev):
            if to is None:
                return None
            continue
        if to is None or matches(row["from_rev"], to):
            return row
    return None


class Swap(NamedTuple):
    """A --restore-db that replaced the live database: the copy set aside (the
    state the rollback discards) and the stamp both copies are named after.
    It is what makes the swap undoable until the target's services start."""
    aside: str
    stamp: str


def remote_runner_command(mode: str, vmid: str, args: Sequence[str] = (), *,
                          ignore_snapshots: Sequence[str] = (), refuse_storage: str = "") -> str:
    """The snapshot runner's command line, as ONE argument for ssh.

    ssh joins whatever argv it is given with spaces and hands the result to a
    shell on the far side, so an unquoted argument is shell source there. A
    snapshot description is "aa61f6e -> 8c89e30": unquoted, that `>` redirected
    the runner's output into a file named after the target revision on the
    Proxmox host, and the caller saw none of its checks or recovery lines.
    """
    remote = ["env"]
    if ignore_snapshots:
        remote.append("IGNORE_SNAPSHOTS=" + " ".join(n for n in ignore_snapshots if re.match(r"^pre-[A-Za-z0-9_-]{1,36}$", n)))
    if refuse_storage:
        remote.append("REFUSE_STORAGE=" + refuse_storage)
    remote += ["bash", "-s", "--", mode, str(vmid), *args]
    return shlex.join(remote)


class Undo(NamedTuple):
    """One thing a rollback changed before its point of no return: what it was,
    how to put it back, and what to run by hand if putting it back fails."""
    what: str
    put_back: Callable[[], None]
    by_hand: str


def databases_to_prune(names: Iterable[str]) -> List[str]:
    """Scratch databases this tool leaves (verify/restore copies, and a restore
    that was undone) always go; of the databases a --restore-db replaced, the
    newest is kept for inspection."""
    scratch = sorted(n for n in names if re.match(rf"^{DB_NAME}_(verify|restore|restore_failed)_[0-9t]+z$", n))
    replaced = sorted(n for n in names if re.match(rf"^{DB_NAME}_pre_rollback_[0-9t]+z$", n))
    return scratch + replaced[:-1]


def utcnow() -> dt.datetime:
    return dt.datetime.now(dt.timezone.utc).replace(microsecond=0)


def iso(moment: dt.datetime) -> str:
    return moment.strftime("%Y-%m-%dT%H:%M:%SZ")


# --------------------------------------------------------------------------- #
# The gate's requests (tested without a VM)
# --------------------------------------------------------------------------- #
class GateRefusal(Exception):
    pass


def parse_gate(tokens: Sequence[str]) -> Tuple[str, List[str]]:
    """Validate a gate command. Returns (verb, args). Flags a person reserves are refused."""
    if not tokens:
        raise GateRefusal("no verb — try: gate help")
    for token in tokens:
        if not GATE_TOKEN.match(token):
            raise GateRefusal(f"refused token {token[:20]!r}: letters, digits, . _ : - only")
    verb, rest = tokens[0], list(tokens[1:])
    if verb in ("status", "help", "history", "snapshots", "verify"):
        if rest:
            raise GateRefusal(f"{verb} takes no arguments")
        return verb, []
    if verb == "plan":
        if len(rest) != 1 or not REV_TOKEN.match(rest[0]):
            raise GateRefusal("plan <main|commit>")
        return verb, rest
    if verb in ("dry-run", "request"):
        return verb, parse_gate_action(rest)
    if verb == "approve":
        if len(rest) != 2 or not REQUEST_ID.match(rest[0]) or not CODE_TOKEN.match(rest[1]):
            raise GateRefusal("approve r-<n> <6-digit code>")
        return verb, rest
    if verb in ("cancel", "result"):
        if len(rest) != 1 or not REQUEST_ID.match(rest[0]):
            raise GateRefusal(f"{verb} r-<n>")
        return verb, rest
    raise GateRefusal(f"unknown verb {verb!r} — try: gate help")


def parse_gate_action(rest: Sequence[str]) -> List[str]:
    if not rest:
        raise GateRefusal("which action: upgrade <rev> | rollback | prune | restart-bridges")
    action, args = rest[0], list(rest[1:])
    reserved = {"--force-live", "--keep-db", "--restore-hermes", "--force", "--dry-run"}
    for arg in args:
        if arg in reserved:
            raise GateRefusal(f"{arg} is reserved for a person at the VM's terminal")
    if action == "upgrade":
        if not args or not REV_TOKEN.match(args[0]):
            raise GateRefusal("upgrade <main|commit> [--hermes-rev <rev>]")
        out = ["upgrade", args[0]]
        extra = args[1:]
        if extra:
            if len(extra) != 2 or extra[0] != "--hermes-rev" or not re.match(r"^[0-9a-f]{7,40}$", extra[1]):
                raise GateRefusal("upgrade <main|commit> [--hermes-rev <rev>]")
            out += extra
        return out
    if action == "rollback":
        out = ["rollback"]
        i = 0
        while i < len(args):
            if args[i] == "--restore-db":
                out.append("--restore-db"); i += 1
            elif args[i] == "--to" and i + 1 < len(args) and re.match(r"^[0-9a-f]{7,40}$", args[i + 1]):
                out += ["--to", args[i + 1]]; i += 2
            else:
                raise GateRefusal("rollback [--to <commit>] [--restore-db]")
        return out
    if action in ("prune", "restart-bridges"):
        if args:
            raise GateRefusal(f"{action} takes no arguments")
        return [action]
    raise GateRefusal(f"unknown action {action!r}")


class Requests:
    """One-time-code approvals, stored root-only. The code itself is never stored."""

    def __init__(self, directory: Path, clock: Callable[[], float] = time.time):
        self.directory = directory
        self.clock = clock

    def _path(self, request_id: str) -> Path:
        if not REQUEST_ID.match(request_id):
            raise GateRefusal("bad request id")
        return self.directory / f"{request_id}.json"

    @contextmanager
    def _lock(self, request_id: str):
        """Serialize a complete read-modify-write for one request."""
        self._path(request_id)  # validate before using the id in a lock-file name
        self.directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        lock_path = self.directory / f".{request_id}.lock"
        with os.fdopen(os.open(lock_path, os.O_RDWR | os.O_CREAT, 0o600), "r+") as handle:
            fcntl.flock(handle, fcntl.LOCK_EX)
            yield

    @contextmanager
    def _creation_lock(self):
        """Protect rate limiting and allocation of the next request id."""
        self.directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        lock_path = self.directory / ".create.lock"
        with os.fdopen(os.open(lock_path, os.O_RDWR | os.O_CREAT, 0o600), "r+") as handle:
            fcntl.flock(handle, fcntl.LOCK_EX)
            yield

    def _all(self) -> List[Dict]:
        if not self.directory.exists():
            return []
        items = []
        for path in sorted(self.directory.glob("r-*.json")):
            try:
                items.append(json.loads(path.read_text()))
            except (OSError, ValueError):
                continue
        return items

    def _save(self, request: Dict) -> None:
        self.directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        path = self._path(request["id"])
        fd, tmp_name = tempfile.mkstemp(prefix=f".{request['id']}.", suffix=".tmp", dir=self.directory)
        tmp = Path(tmp_name)
        try:
            os.fchmod(fd, 0o600)
            with os.fdopen(fd, "w") as handle:
                json.dump(request, handle, indent=2)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(tmp, path)
        finally:
            tmp.unlink(missing_ok=True)

    def _get_unlocked(self, request_id: str) -> Dict:
        path = self._path(request_id)
        if not path.exists():
            raise GateRefusal(f"no request {request_id}")
        request = json.loads(path.read_text())
        if request["status"] == "pending" and self.clock() > request["expires_at"]:
            request["status"] = "expired"
            self._save(request)
        return request

    def get(self, request_id: str) -> Dict:
        with self._lock(request_id):
            return self._get_unlocked(request_id)

    def pending(self) -> List[Dict]:
        return [r for r in (self.get(i["id"]) for i in self._all()) if r["status"] == "pending"]

    @staticmethod
    def _digest(salt: str, code: str) -> str:
        return hashlib.sha256(f"{salt}:{code}".encode()).hexdigest()

    def create(self, action: List[str], summary: str) -> Tuple[Dict, str]:
        with self._creation_lock():
            now = self.clock()
            recent = [r for r in self._all() if now - r.get("created_at", 0) < 3600]
            if len(recent) >= REQUESTS_PER_HOUR:
                raise GateRefusal(f"{REQUESTS_PER_HOUR} requests in the last hour — wait before asking again")
            for item in self._all():
                with self._lock(item["id"]):
                    older = self._get_unlocked(item["id"])
                    if older["status"] == "pending":
                        older["status"] = "superseded"
                        self._save(older)
            numbers = [int(r["id"].split("-")[1]) for r in self._all()]
            code = f"{secrets.randbelow(10 ** 6):06d}"
            salt = secrets.token_hex(16)
            request = {
                "id": f"r-{(max(numbers) + 1) if numbers else 1}",
                "action": action,
                "summary": summary,
                "created_at": now,
                "expires_at": now + REQUEST_TTL_SECONDS,
                "salt": salt,
                "code_sha256": self._digest(salt, code),
                "attempts": 0,
                "status": "pending",
            }
            with self._lock(request["id"]):
                self._save(request)
            return request, code

    def approve(self, request_id: str, code: str) -> Dict:
        with self._lock(request_id):
            request = self._get_unlocked(request_id)
            if request["status"] != "pending":
                raise GateRefusal(f"{request_id} is {request['status']}, not pending")
            if not hmac.compare_digest(self._digest(request["salt"], code), request["code_sha256"]):
                request["attempts"] += 1
                if request["attempts"] >= REQUEST_MAX_ATTEMPTS:
                    request["status"] = "locked"
                self._save(request)
                left = REQUEST_MAX_ATTEMPTS - request["attempts"]
                raise GateRefusal(f"wrong code for {request_id}" + (f" — {left} tr{'y' if left == 1 else 'ies'} left" if left > 0 else " — request locked"))
            request["status"] = "approved"
            request["approved_at"] = self.clock()
            self._save(request)
            return request

    def cancel(self, request_id: str) -> Dict:
        with self._lock(request_id):
            request = self._get_unlocked(request_id)
            if request["status"] != "pending":
                raise GateRefusal(f"{request_id} is {request['status']}, not pending")
            request["status"] = "cancelled"
            self._save(request)
            return request

    def mark(self, request_id: str, **fields) -> Dict:
        with self._lock(request_id):
            request = self._get_unlocked(request_id)
            request.update(fields)
            self._save(request)
            return request

    @staticmethod
    def public(request: Dict) -> Dict:
        """What may be shown to the agent: never the salt or the digest."""
        return {k: v for k, v in request.items() if k not in ("salt", "code_sha256")}


# --------------------------------------------------------------------------- #
# The live system
# --------------------------------------------------------------------------- #
class ControlPlane:
    def __init__(self, report: Report, dry_run: bool = False, actor: str = "human"):
        self.r = report
        self.sh = Shell(report, dry_run)
        self.dry_run = dry_run
        self.actor = actor
        self._site: Optional[Dict[str, str]] = None
        self.target_full: Optional[str] = None
        # What the switch did to the gateways, kept for verify() to judge it by:
        self.gateway_offsets: Dict[str, int] = {}      # profile -> agent.log lines before its restart
        self.gateway_restarted: Set[str] = set()       # restarted by the switch, so expected up again
        self.gateway_restart_failed: Set[str] = set()  # `s6-svc -r` was tried and did not succeed
        self.switch_gateway_error: Optional[str] = None  # the supervisor could not be read during the switch
        self.baseline: Optional[List[Check]] = None    # taken in Guards, before anything changed

    @property
    def site(self) -> Dict[str, str]:
        if self._site is None:
            read = lambda path: path.read_text() if path.exists() else ""  # noqa: E731
            self._site = site_from_texts(SITE_FILE.read_text() if SITE_FILE.exists() else None,
                                         read(PROVISIONING_ENV), read(VM_ENV))
        return self._site

    @property
    def vmid(self) -> str:
        return self.site["CP_VMID"]

    # ------------------------------------------------------------ basics --
    def web_enabled(self) -> bool:
        """Is the optional `web` profile switched on in this VM's env files? Read from
        the files alone — the same two compose reads — never from the caller's
        environment, which sudo resets and a rehearsal sets differently."""
        read = lambda path: path.read_text() if path.exists() else ""  # noqa: E731
        return WEB_PROFILE in compose_profiles(read(PROVISIONING_ENV), read(VM_ENV))

    def compose(self, *args: str) -> List[str]:
        # `--profile web` is passed explicitly rather than left to COMPOSE_PROFILES:
        # every command this tool builds then agrees with web_enabled(), whatever
        # an older compose does with the variable in an --env-file.
        profile = ["--profile", WEB_PROFILE] if self.web_enabled() else []
        # The WhatsApp overlay is in EVERY compose call or in none (see the comment above
        # WHATSAPP_FLAG). Off, this is the argv it always was.
        overlay = ["-f", str(DEPLOYMENT_DIR / WHATSAPP_OVERLAY)] if self.whatsapp_active() else []
        overlay += ["-f", str(DEPLOYMENT_DIR / TRIPS_OVERLAY)] if self.trips_active() else []
        return ["docker", "compose", "-f", str(DEPLOYMENT_DIR / "compose.vm.yml"), *overlay,
                "--env-file", str(PROVISIONING_ENV), "--env-file", str(VM_ENV), *profile, *args]

    # ---------------------------------------------------------- whatsapp --
    def merged_env(self) -> Dict[str, str]:
        """provisioning.env then vm.env, the order compose reads them: vm.env wins."""
        read = lambda path: path.read_text() if path.exists() else ""  # noqa: E731
        return {**read_env_text(read(PROVISIONING_ENV)), **read_env_text(read(VM_ENV))}

    def whatsapp_enabled(self) -> bool:
        """Is WhatsApp switched on in this VM's env files? Read from the files alone, like web_enabled()."""
        read = lambda path: path.read_text() if path.exists() else ""  # noqa: E731
        return whatsapp_flag(read(PROVISIONING_ENV), read(VM_ENV))

    def trips_network_set(self) -> bool:
        """TRIP_CONTAINER_NETWORK non-empty in the env files (vm.env wins), as vm-compose-files.sh reads it."""
        return bool(self.merged_env().get(TRIPS_NETWORK_VAR, "").strip().strip("\"'").strip())

    def trips_active(self) -> bool:
        """Is the trips overlay part of this checkout's compose file set right now? Set in vm.env AND the checked-out
        version carries the file (a rollback to a version from before it has none, and `-f <missing file>` would fail
        every compose call). A dry run never checks the target out, so it asks git about the target instead."""
        if not self.trips_network_set():
            return False
        if self.dry_run and self.target_full:
            proc = self.sh.read(self.git_argv("show", f"{self.target_full}:control-plane/deployment/{TRIPS_OVERLAY}"), timeout=60)
            return proc.returncode == 0
        return (DEPLOYMENT_DIR / TRIPS_OVERLAY).exists()

    def whatsapp_in_compose(self, full: str) -> bool:
        proc = self.sh.read(self.git_argv("show", f"{full}:control-plane/deployment/{WHATSAPP_OVERLAY}"), timeout=60)
        return proc.returncode == 0 and compose_defines_whatsapp(proc.stdout.decode(errors="replace"))

    def whatsapp_active(self) -> bool:
        """Is the overlay part of this checkout's compose file set right now? On in vm.env AND
        the checked-out version carries it (a rollback to a version from before the overlay
        has none, and `-f <missing file>` would fail every compose call, Telegram included).
        A dry run never checks the target out, so it asks git about the target instead."""
        if not self.whatsapp_enabled():
            return False
        if self.dry_run and self.target_full:
            return self.whatsapp_in_compose(self.target_full)
        overlay = DEPLOYMENT_DIR / WHATSAPP_OVERLAY
        return overlay.exists() and compose_defines_whatsapp(overlay.read_text())

    def whatsapp_wanted(self, full: Optional[str]) -> bool:
        """The bridge image belongs to a release only when WhatsApp is on AND that revision carries
        the overlay: a stack that never enabled it builds, checks and prunes what it always did."""
        return bool(full) and self.whatsapp_enabled() and self.whatsapp_in_compose(full)

    def web_in_compose(self, full: str) -> bool:
        proc = self.sh.read(self.git_argv("show", f"{full}:control-plane/deployment/compose.vm.yml"), timeout=60)
        return proc.returncode == 0 and compose_defines_web(proc.stdout.decode(errors="replace"))

    def web_services(self) -> List[str]:
        """The web services to start now: those the checked-out compose.vm.yml defines,
        when the profile is on. Empty when it is off — and also, with a note, when the
        profile is on but this version predates the portal (a rollback), because naming
        a service compose does not know fails the whole `up`."""
        if not self.web_enabled():
            return []
        if self.dry_run and self.target_full:
            has_web = self.web_in_compose(self.target_full)
        else:
            compose_file = DEPLOYMENT_DIR / "compose.vm.yml"
            has_web = compose_file.exists() and compose_defines_web(compose_file.read_text())
        if has_web:
            return list(WEB_SERVICES)
        self.r.note(f"{WEB_PROFILE} is on in vm.env but this version's compose.vm.yml has no portal or runtime gateway — "
                    "they are not started (a running pair from a newer version is removed with the other orphans)")
        return []

    def vm_env(self) -> Dict[str, str]:
        return read_env_text(VM_ENV.read_text())

    def release_snapshot_enabled(self) -> bool:
        """Whether this upgrade takes the pre-upgrade VM snapshot (KINERARY_RELEASE_SNAPSHOT in vm.env; default on)."""
        return release_snapshot_enabled(self.vm_env().get(SNAPSHOT_SETTING))

    def set_vm_env(self, updates: Dict[str, str]) -> None:
        described = " ".join(f"{k}={v}" for k, v in updates.items())
        if self.dry_run:
            self.r.step(f"would set in {VM_ENV}: {described}")
            return
        stat = VM_ENV.stat()
        text = update_env_text(VM_ENV.read_text(), updates)
        fd, tmp = tempfile.mkstemp(dir=str(VM_ENV.parent), prefix=".vm.env.")
        with os.fdopen(fd, "w") as handle:
            handle.write(text)
        os.chmod(tmp, stat.st_mode & 0o777)
        os.chown(tmp, stat.st_uid, stat.st_gid)
        os.replace(tmp, VM_ENV)
        self.r.step(f"set in {VM_ENV}: {described}")

    def repo_owner(self) -> str:
        return pwd.getpwuid(REPO.stat().st_uid).pw_name

    def git_argv(self, *args: str) -> List[str]:
        base = ["git", "-c", f"safe.directory={REPO}", "-C", str(REPO), *args]
        if os.geteuid() == 0 and self.repo_owner() != "root":
            return ["sudo", "-u", self.repo_owner(), "-H", *base]
        return base

    def git(self, *args: str, check: bool = True) -> str:
        proc = self.sh.read(self.git_argv(*args), timeout=180)
        if check and proc.returncode != 0:
            raise Refused(f"git {' '.join(args)}: {proc.stderr.decode(errors='replace').strip()[-300:]}")
        return proc.stdout.decode(errors="replace").strip()

    def fetch(self) -> None:
        # Remote-tracking refs only; the one side effect a dry run allows.
        self.git("fetch", "--quiet", "origin")

    def resolve(self, rev: str) -> Tuple[str, str]:
        ref = "origin/main" if rev == "main" else rev
        full = self.git("rev-parse", "--verify", f"{ref}^{{commit}}")
        return full, full[:7]

    def subject(self, rev: str) -> str:
        return self.git("log", "-1", "--format=%s", rev, check=False)[:90]

    def psql(self, sql: str, check: bool = True, db: str = DB_NAME) -> str:
        proc = self.sh.read(["docker", "exec", PG_CONTAINER, "psql", "-U", DB_USER, "-d", db, "-At",
                             "-v", "ON_ERROR_STOP=1", "-c", sql], timeout=120)
        if check and proc.returncode != 0:
            raise Refused(f"psql: {proc.stderr.decode(errors='replace').strip()[-300:]}")
        return proc.stdout.decode(errors="replace").strip()

    def readyz(self) -> Tuple[bool, str]:
        try:
            with urllib.request.urlopen(READYZ, timeout=5) as response:
                body = response.read().decode()
            return '"status":"ready"' in body.replace(" ", ""), body[:200]
        except Exception as error:  # noqa: BLE001 - any failure is "not ready"
            return False, str(error)[:200]

    # -------------------------------------------------------- migrations --
    def migration_files(self, rev: str) -> List[str]:
        listing = self.git("ls-tree", "--name-only", f"{rev}:control-plane/db/migrations")
        return sorted(name for name in listing.splitlines() if MIGRATION_FILE.match(name))

    def migration_sql(self, rev: str, name: str) -> Optional[str]:
        proc = self.sh.read(self.git_argv("show", f"{rev}:control-plane/db/migrations/{name}"), timeout=60)
        return proc.stdout.decode(errors="replace") if proc.returncode == 0 else None

    def applied_migrations(self) -> List[str]:
        return sorted(v for v in self.psql("SELECT version FROM public.control_plane_schema_migrations").splitlines() if v)

    def declaration_from(self, revs: Sequence[str]) -> Callable[[str], Optional[Tuple[str, str]]]:
        def lookup(name: str) -> Optional[Tuple[str, str]]:
            for rev in revs:
                if not rev:
                    continue
                sql = self.migration_sql(rev, name)
                if sql is not None:
                    return rollback_declaration(sql)
            return None
        return lookup

    def show_migration_verdict(self, title: str, verdict: str, details: List[Tuple[str, str, str]]) -> None:
        if not details:
            self.r.ok(f"{title}: none")
            return
        for name, kind, reason in details:
            (self.r.ok if kind == "compatible" else self.r.note)(f"{name}: {kind} — {reason}")
        self.r.fact("migrations", f"{len(details)} {title.lower()}, {verdict}")

    # ------------------------------------------------------------ guards --
    def guard_jobs(self) -> None:
        inflight = self.psql("SELECT count(*) FROM control_plane.jobs WHERE state NOT IN ('succeeded','failed','cancelled')")
        if inflight != "0":
            self.r.fail(f"{inflight} provisioning job(s) in flight — recreating the worker would cut one off")
        else:
            self.r.ok("no provisioning job in flight")

    def guard_interview(self, force_live: bool) -> None:
        live = self.psql(
            "SELECT telegram_chat_id FROM control_plane.intake_sessions WHERE state <> 'confirmed' "
            "AND awaiting = 'machine' AND awaiting_since > now() - interval '5 minutes' LIMIT 1")
        if not live:
            self.r.ok("no interview mid-turn")
        elif force_live:
            self.r.note(f"an interview is mid-turn (chat {live}) — continuing because --force-live")
        else:
            self.r.fail(f"an interview is mid-turn (chat {live}) — the relay restart would drop its message")

    def guard_checkout_clean(self) -> None:
        dirty = self.git("status", "--porcelain", "--untracked-files=no")
        if dirty:
            self.r.fail(f"{REPO} has tracked changes — a version has to be a commit you can name:\n      {dirty[:300]}")
        else:
            self.r.ok(f"{REPO} has no tracked changes")

    def fs_type(self, path: Path) -> str:
        probe = path
        while not probe.exists() and probe != probe.parent:
            probe = probe.parent
        return self.sh.text(["findmnt", "-n", "-o", "FSTYPE", "--target", str(probe)]).strip()

    def guard_storage(self, extra_bytes: int = 0) -> None:
        fstype = self.fs_type(BACKUP_DIR)
        if fstype in LOCAL_FS_TYPES:
            self.r.ok(f"backups go to {BACKUP_DIR} on local {fstype}, never NFS")
        else:
            self.r.fail(f"{BACKUP_DIR} is on '{fstype or 'unknown'}' — backups are only written to a local filesystem")
        netfs = self.sh.text(["findmnt", "-rn", "-t", "nfs,nfs4,cifs,smb3,fuse.sshfs", "-o", "TARGET"]).strip()
        documents = self.vm_env().get("KINERARY_NFS_ROOT") if VM_ENV.exists() else None
        mount_root = trip_mount_root()
        foreign = foreign_network_mounts(netfs, documents, mount_root)
        if foreign:
            self.r.fail(f"this VM has network filesystems mounted ({', '.join(foreign)}) — a snapshot freeze could hang on them")
            if mount_root is None and any(TRIP_BIND_NAME.fullmatch(t.rstrip("/").rpartition("/")[2]) for t in foreign):
                self.r.note(f"some of these look like trip container binds, but TRIP_CONTAINER_MOUNT_ROOT could not be read from "
                            f"{TRIP_HOST_CONF} (missing, not a plain file, not owned by root, or writable by others), "
                            "so no bind is tolerated")
        elif netfs:
            binds = sum(1 for t in netfs.splitlines() if is_trip_bind(t.strip(), mount_root))
            self.r.ok(f"only the documents mount is a network filesystem ({documents}, KINERARY_NFS_ROOT)"
                      + (f", seen again through {binds} trip container bind(s) under {mount_root}" if binds else ""))
        else:
            self.r.ok("no network filesystem mounted in this VM")
        free = shutil.disk_usage("/").free
        need = MIN_ROOT_FREE_GB * 1024 ** 3 + extra_bytes
        if free < need:
            self.r.fail(f"/ has {free / 1024 ** 3:.1f} GB free; need {need / 1024 ** 3:.1f} GB — run: kinerary-cp-release prune --dry-run")
        else:
            self.r.ok(f"/ has {free / 1024 ** 3:.1f} GB free (need {need / 1024 ** 3:.1f} GB)")
        backups = self.backup_dirs()
        total = sum(size for _, size in backups)
        self.r.ok(f"{len(backups)} backup dir(s), {total / 1024 ** 3:.2f} GB (limits: {BACKUP_KEEP} and {BACKUP_MAX_TOTAL_GB} GB, pruned after an upgrade)")

    def refuse_if_failed(self, what: str) -> None:
        if self.r.failures:
            raise Refused(f"{self.r.failures} check(s) failed — {what}")

    # --------------------------------------------------------- proxmox --
    def proxmox(self, mode: str, *args: str, timeout: float = 90, ignore_snapshots: Sequence[str] = ()) -> Tuple[int, str]:
        script = (LIB_DIR / "proxmox-snapshot-runner.sh")
        if not script.exists():
            script = DEPLOYMENT_DIR / "proxmox-snapshot-runner.sh"
        site = self.site
        argv = ["ssh", "-i", site["CP_PROXMOX_SSH_KEY_ON_VM"], "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes",
                "-o", "StrictHostKeyChecking=yes", "-o", f"UserKnownHostsFile={site['CP_PROXMOX_KNOWN_HOSTS_ON_VM']}",
                "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15",
                f"{site['PROXMOX_SSH_USER']}@{site['PROXMOX_HOST']}",
                remote_runner_command(mode, self.vmid, args, ignore_snapshots=ignore_snapshots,
                                      refuse_storage=site.get("CP_REFUSE_STORAGE", ""))]
        # Output is held in memory, never written to disk, while this call is
        # open: during a snapshot this VM's filesystems are frozen.
        try:
            proc = subprocess.run(argv, input=script.read_bytes(), capture_output=True, timeout=timeout)
        except subprocess.TimeoutExpired:
            return 124, "result=failed ssh to the Proxmox host timed out"
        return proc.returncode, proc.stdout.decode(errors="replace") + proc.stderr.decode(errors="replace")

    def show_runner(self, output: str, *, only_failures: bool = False) -> None:
        values, checks, _ = parse_runner_output(output)
        for name, value in checks:
            status, _, detail = value.partition(" ")
            if status == "pass":
                if not only_failures:
                    self.r.ok(f"host: {detail or name}")
            else:
                self.r.fail(f"host: {detail or name}")
        for key, value in values.items():
            if key.startswith("pool.") and not key.startswith("pool.after"):
                self.r.fact("pool", f"{key[5:]} {value}")
            if key.startswith("recovery."):
                self.r.note(f"host recovery — {key[9:]}: {value}")

    def snapshot_list(self) -> List[Tuple[str, int, str]]:
        code, output = self.proxmox("list")
        if code != 0:
            raise Refused(f"could not list snapshots of VM {self.vmid}: {output.strip()[-300:]}")
        return parse_runner_output(output)[2]

    def delete_snapshot(self, name: str) -> None:
        if self.dry_run:
            self.r.step(f"would delete snapshot {name} of VM {self.vmid} (on the Proxmox host)")
            return
        self.r.step(f"deleting snapshot {name} of VM {self.vmid}")
        code, output = self.proxmox("delete", name, timeout=300)
        if code != 0:
            self.show_runner(output)
            raise Refused(f"could not delete snapshot {name}: {output.strip().splitlines()[-1] if output.strip() else code}")

    # --------------------------------------------------------- backups --
    def backup_dirs(self) -> List[Tuple[str, int]]:
        if not BACKUP_DIR.exists():
            return []
        out = []
        for entry in sorted(BACKUP_DIR.iterdir()):
            if entry.is_dir():
                size = sum(f.stat().st_size for f in entry.rglob("*") if f.is_file())
                out.append((entry.name, size))
        return out

    def db_size_bytes(self) -> int:
        try:
            return int(self.psql("SELECT pg_database_size(current_database())"))
        except (Refused, ValueError):
            return 0

    def table_counts(self, db: str = DB_NAME) -> Dict[str, int]:
        tables = self.psql("SELECT table_schema||'.'||table_name FROM information_schema.tables "
                           "WHERE table_type='BASE TABLE' AND (table_schema='control_plane' "
                           "OR (table_schema='public' AND table_name='control_plane_schema_migrations')) ORDER BY 1", db=db)
        counts = {}
        for table in tables.splitlines():
            if table:
                counts[table] = int(self.psql(f"SELECT count(*) FROM {table}", db=db))
        return counts

    # A dump is only trusted once it has been restored. Every backup is restored
    # into a scratch database when it is taken, and its row counts are read THERE —
    # so they describe the dump itself, not the live database a moment later,
    # which keeps accepting writes. And --restore-db never drops the live
    # database on a hope: it restores into a new one, checks it, and swaps.

    def dump_database(self, path: Path) -> None:
        with path.open("wb") as handle:
            proc = subprocess.run(["docker", "exec", PG_CONTAINER, "pg_dump", "-U", DB_USER, "-d", DB_NAME, "-Fc"],
                                  stdout=handle, stderr=subprocess.PIPE, timeout=900)
        if proc.returncode != 0:
            raise Refused(f"pg_dump failed: {proc.stderr.decode(errors='replace')[-300:]}")

    def drop_database(self, name: str) -> None:
        if name in (DB_NAME, "postgres", "template0", "template1") or not re.match(rf"^{DB_NAME}_[a-z_]+_[0-9t]+z$", name):
            raise Refused(f"refusing to drop database {name!r}: only this tool's own copies are ever dropped")
        self.psql(f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)', db="postgres")

    def restore_dump_into(self, dump: Path, name: str) -> None:
        """Restore a dump into a NEW database. pg_restore's exit status is the verdict:
        one transaction, stop at the first error, and nothing is left behind on failure."""
        self.drop_database(name)
        self.psql(f'CREATE DATABASE "{name}" TEMPLATE template0', db="postgres")
        try:
            with dump.open("rb") as handle:
                proc = subprocess.run(["docker", "exec", "-i", PG_CONTAINER, "pg_restore", "-U", DB_USER, "-d", name,
                                       "--no-owner", "--exit-on-error", "--single-transaction"],
                                      stdin=handle, capture_output=True, timeout=1800)
        except BaseException:
            # A timeout kills the docker client, not pg_restore inside the
            # container; DROP ... WITH (FORCE) ends its session too.
            try:
                self.drop_database(name)
            except BaseException as error:  # noqa: BLE001 - Ctrl-C too: the original failure is the one to report
                self.r.note(f"could not drop {name} ({type(error).__name__}: {error}); "
                            "`kinerary-cp-release prune` removes it")
            raise
        if proc.returncode != 0:
            detail = proc.stderr.decode(errors="replace").strip()[-400:]
            self.drop_database(name)
            raise Refused(f"pg_restore of {dump} failed (exit {proc.returncode}): {detail}")

    def prepare_restored_database(self, dump_dir: Path, stamp: str) -> str:
        """The dump restored into a new database and proven to match it. The live
        database is not touched, and services keep running."""
        scratch = f"{DB_NAME}_restore_{stamp}"
        if self.dry_run:
            self.r.step(f"would restore {dump_dir}/db.dump into a new database {scratch} and compare every table's "
                        "count with db.counts.json — the live database untouched, no downtime")
            return scratch
        self.r.step(f"restore {dump_dir.name}/db.dump into {scratch} (the live database is not touched)")
        self.restore_dump_into(dump_dir / "db.dump", scratch)
        expected = json.loads((dump_dir / "db.counts.json").read_text())
        actual = self.table_counts(db=scratch)
        mismatched = sorted(t for t in set(expected) | set(actual) if expected.get(t) != actual.get(t))
        if mismatched:
            self.drop_database(scratch)
            raise Refused(f"the restored copy does not match the dump's counts for: {', '.join(mismatched)} — nothing was changed")
        self.r.ok(f"restored copy matches the dump: {len(expected)} tables, every row count equal")
        return scratch

    def swap_in_database(self, scratch: str, stamp: str) -> str:
        """Put the restored copy in the live database's place and keep the replaced
        one as <db>_pre_rollback_<stamp>. Needs its clients stopped."""
        aside = f"{DB_NAME}_pre_rollback_{stamp}"
        if self.dry_run:
            self.r.step(f"would rename {DB_NAME} to {aside} and {scratch} to {DB_NAME}")
            return Swap(aside, stamp)
        live = f'"{DB_NAME}"'
        self.psql(f"ALTER DATABASE {live} ALLOW_CONNECTIONS false", db="postgres")
        self.psql(f"SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '{DB_NAME}' "
                  "AND pid <> pg_backend_pid()", db="postgres")
        try:
            self.psql(f'ALTER DATABASE {live} RENAME TO "{aside}"', db="postgres")
        except Refused:
            self.psql(f"ALTER DATABASE {live} ALLOW_CONNECTIONS true", db="postgres")
            raise
        try:
            self.psql(f'ALTER DATABASE "{scratch}" RENAME TO {live}', db="postgres")
        except Refused as error:
            try:
                self.psql(f'ALTER DATABASE "{aside}" RENAME TO {live}', db="postgres")
                self.psql(f"ALTER DATABASE {live} ALLOW_CONNECTIONS true", db="postgres")
            except Refused:
                raise Refused(f"CRITICAL: the live database is now named {aside} and could not be renamed back. "
                              f"Rename it by hand: ALTER DATABASE \"{aside}\" RENAME TO {live}; "
                              f"ALTER DATABASE {live} ALLOW_CONNECTIONS true") from error
            raise
        try:
            self.psql(f'ALTER DATABASE "{aside}" ALLOW_CONNECTIONS true', db="postgres")
        except Refused as error:
            # The swap itself is done; this only matters to someone inspecting the old copy.
            self.r.note(f"{aside} still refuses connections ({error}); ALTER DATABASE \"{aside}\" ALLOW_CONNECTIONS true")
        self.r.ok(f"database replaced by the restored copy; the replaced one is kept as {aside}")
        return Swap(aside, stamp)

    def undo_swap(self, swap: Swap) -> None:
        """Put the database that was replaced back under the live name.

        The clients have been stopped since the pre-rollback backup, so the copy
        set aside is exactly the live state and this loses nothing. The restored
        copy is kept as _restore_failed_<stamp> until `prune`.
        """
        failed = f"{DB_NAME}_restore_failed_{swap.stamp}"
        if self.dry_run:
            self.r.step(f"would rename {DB_NAME} to {failed} and {swap.aside} back to {DB_NAME}")
            return
        live = f'"{DB_NAME}"'
        self.psql(f"ALTER DATABASE {live} ALLOW_CONNECTIONS false", db="postgres")
        self.psql(f"SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '{DB_NAME}' "
                  "AND pid <> pg_backend_pid()", db="postgres")
        self.psql(f'ALTER DATABASE {live} RENAME TO "{failed}"', db="postgres")
        self.psql(f'ALTER DATABASE "{swap.aside}" RENAME TO {live}', db="postgres")
        self.psql(f"ALTER DATABASE {live} ALLOW_CONNECTIONS true", db="postgres")
        self.r.ok(f"the database that was replaced is live again; the copy the rollback restored is kept as {failed}")

    def stop_database_clients(self) -> None:
        self.sh.act(self.compose("stop", "worker", "relay", "interview-mcp", "companion-mcp", "api"),
                    describe="compose stop worker relay interview-mcp companion-mcp api  (downtime: bot and signups pause)",
                    timeout=300)

    def start_database_clients(self) -> None:
        """Bring the stopped clients back on whatever version is checked out now.

        Both commands are checked: this runs where a caller is about to report
        whether production is back, and a restart that failed silently would
        turn that report into "the rollback was undone" over a stopped bot.
        """
        self.sh.act(self.compose("up", "-d", "--wait", "api", "worker", "interview-mcp", "companion-mcp"),
                    describe="compose up -d --wait api worker interview-mcp companion-mcp", timeout=900)
        self.sh.act([str(DEPLOYMENT_DIR / "vm-relay-restart.sh"), "--force-live"], describe="vm-relay-restart.sh",
                    env={"KINERARY_RELAY_READY_SECONDS": "120"}, timeout=300)

    def take_backup(self, label: str, include_hermes: bool) -> Path:
        stamp = utcnow().strftime("%Y%m%dT%H%M%SZ")
        target = BACKUP_DIR / f"{stamp}-{label}"
        if self.dry_run:
            self.r.step(f"would dump the database ({self.db_size_bytes() / 1024 ** 2:.0f} MB live) to {target}/db.dump, "
                        f"restore it into a scratch database to prove it restores and count its rows there, "
                        f"record vm.env and the Hermes profile list"
                        + (" and tar hermes-data without auth.json" if include_hermes else ""))
            return target
        BACKUP_DIR.mkdir(parents=True, exist_ok=True, mode=0o700)
        target.mkdir(mode=0o700)
        try:
            self.r.step(f"pg_dump → {target}/db.dump")
            dump_started = iso(utcnow())
            self.dump_database(target / "db.dump")
            verify = f"{DB_NAME}_verify_{stamp.lower()}"
            self.r.step(f"restore the dump into {verify} to prove it restores, and count its rows there")
            self.restore_dump_into(target / "db.dump", verify)
            try:
                counts = self.table_counts(db=verify)
            finally:
                self.drop_database(verify)
            (target / "db.counts.json").write_text(json.dumps(counts, indent=2, sort_keys=True))
            (target / "taken_at").write_text(dump_started + "\n")
        except BaseException:
            # A directory without a proven dump must never look like a backup —
            # a rollback would find its db.dump and no counts to check it against.
            # Ctrl-C leaves one just as easily as a failure does.
            shutil.rmtree(target, ignore_errors=True)
            raise
        shutil.copy2(VM_ENV, target / "vm.env")
        profiles = sorted(p.name for p in (HERMES_DATA / "profiles").iterdir() if p.is_dir()) if (HERMES_DATA / "profiles").exists() else []
        (target / "profiles.txt").write_text("\n".join(profiles) + "\n")
        if include_hermes:
            self.r.step(f"tar hermes-data (without auth.json) → {target}/hermes-data.tar.gz")
            proc = subprocess.run(["tar", "-C", str(HERMES_DATA), "--exclude=./auth.json", "--exclude=./auth.lock",
                                   "--exclude=*.sock", "--exclude=*.pid", "-czf", str(target / "hermes-data.tar.gz"), "."],
                                  capture_output=True, timeout=900)
            if proc.returncode not in (0, 1):  # 1 = files changed while reading; a live profile writes
                raise Refused(f"tar of hermes-data failed: {proc.stderr.decode(errors='replace')[-300:]}")
        for path in target.iterdir():
            os.chmod(path, 0o600)
        self.r.ok(f"backup written: {target} ({sum(f.stat().st_size for f in target.iterdir()) / 1024 ** 2:.1f} MB)")
        return target

    # ----------------------------------------------------------- images --
    def image_exists(self, tag: str) -> bool:
        return self.sh.read(["docker", "image", "inspect", tag], timeout=30).returncode == 0

    def trip_site_protected_digests(self) -> set:
        """The release digests a trip's current or previous release names: the images a trip runs, and the way
        back it keeps. Raises Refused when they cannot be read, so a caller prunes nothing rather than guessing."""
        # Also every `available` release: that is what the planner gives the NEXT trip, and `trip-image` builds its
        # image ahead of that trip. Pruned in between, the first container provision would find no image.
        out = self.psql(
            "SELECT DISTINCT r.artifact_digest FROM control_plane.releases r "
            "WHERE r.status = 'available' OR EXISTS (SELECT 1 FROM control_plane.trips t "
            "WHERE r.id IN (t.current_release_id, t.previous_release_id))")
        return {line.strip() for line in out.splitlines() if line.strip()}

    def build_trip_site_image(self, digest: str, release_tree: Path, force: bool = False) -> None:
        """Build `trip-site:<digest>` from a sealed release tree unless it already exists. The tag is the
        release's identity, so an existing one is the same code and is left alone. `force` builds over it
        (the tag then names the new image; a container keeps running its old one until `deploy`)."""
        tag = trip_site_tag(digest)
        if self.image_exists(tag) and not force:
            self.r.ok(f"{tag} already built")
            return
        self.sh.act(trip_site_build_argv(digest, REPO, release_tree), describe=f"build {tag} from {release_tree}",
                    timeout=3600)
        self.r.ok(f"built {tag}")

    def release_row(self, target: str) -> Tuple[str, str, str]:
        """(release id, source revision, artifact digest) of the release a `trip-image` target names: a release
        id, a digest (`sha256:<hex>` or bare), or `available` for the newest release the planner may pick."""
        if not TRIP_IMAGE_TARGET.match(target or ""):
            raise Refused(f"{target!r} is not a release id, a release digest (sha256:<64 hex>) or `available`")
        digest = TRIP_SITE_DIGEST.match(target)
        if target == "available":
            where = "status = 'available' ORDER BY created_at DESC LIMIT 1"
        elif digest:
            where = f"artifact_digest = 'sha256:{digest.group(1)}'"
        else:
            where = f"id = '{target}'"            # TRIP_IMAGE_TARGET allows letters, digits and _.- only
        out = self.psql(f"SELECT id, source_revision, artifact_digest FROM control_plane.releases WHERE {where}")
        rows = [line.split("|") for line in out.splitlines() if line.strip()]
        if len(rows) != 1 or len(rows[0]) != 3:
            raise Refused(f"no release matches {target!r}" if not rows else f"{target!r} names more than one release")
        return rows[0][0], rows[0][1], rows[0][2]

    def web_images_wanted(self, full: Optional[str]) -> bool:
        """The portal and gateway images belong to a release only when the profile is on
        AND that revision's compose.vm.yml defines them — so a stack that never enabled
        the web builds, checks and prunes exactly what it did before."""
        return bool(full) and self.web_enabled() and self.web_in_compose(full)

    def kinerary_images(self, rev: str, full: Optional[str] = None) -> List[str]:
        images = [f"kinerary-cp/api:{rev}", f"kinerary-cp/worker:{rev}", f"kinerary-cp/agent-runtime:{rev}"]
        if self.web_images_wanted(full):
            images += [f"kinerary-cp/{name}:{rev}" for name in WEB_SERVICES]
        if self.whatsapp_wanted(full):
            images.append(f"kinerary-cp/{WHATSAPP_SERVICE}:{rev}")
        return images

    def rollback_image_plan(self, short: str, full: str) -> Tuple[List[str], List[str]]:
        """(images that must already exist, images to build) for a rollback target. The optional bridge
        image is the one that may be built: the target revision may never have been built while WhatsApp
        was on, and its absence must not stop Telegram's rollback. Everything else missing refuses it."""
        bridge = f"kinerary-cp/{WHATSAPP_SERVICE}:{short}"
        required: List[str] = []
        build: List[str] = []
        for tag in self.kinerary_images(short, full):
            (build if tag == bridge and not self.image_exists(tag) else required).append(tag)
        return required, build

    def build_images(self, full: str, short: str, only: Optional[Sequence[str]] = None) -> None:
        """Build what is missing for this revision. `only` narrows it to those tags (a rollback that
        finds just the optional bridge image absent builds that and nothing else)."""
        wanted = [t for t in self.kinerary_images(short, full) if only is None or t in only]
        missing = [t for t in wanted if not self.image_exists(t)]
        if not missing:
            self.r.ok(f"images for {short} already built")
            return
        worktree = Path(f"/var/tmp/kinerary-build-{short}")
        builds = [
            ["docker", "build", "-f", "control-plane/api/Dockerfile", "-t", f"kinerary-cp/api:{short}", "."],
            ["docker", "build", "-f", "control-plane/worker/Dockerfile", "-t", f"kinerary-cp/worker:{short}", "."],
            ["docker", "build", "-f", "control-plane/deployment/agent-runtime.Dockerfile",
             "--build-arg", f"BASE=kinerary-cp/api:{short}", "-t", f"kinerary-cp/agent-runtime:{short}", "."],
        ]
        if self.web_images_wanted(full):
            # Each image's own build context, as compose.vm.yml's `build:` blocks name them.
            builds += [
                ["docker", "build", "-f", "web/Dockerfile", "-t", f"kinerary-cp/portal:{short}", "."],
                ["docker", "build", "-f", "control-plane/runtime-gateway/Dockerfile",
                 "-t", f"kinerary-cp/runtime-gateway:{short}", "control-plane/runtime-gateway"],
            ]
        if self.whatsapp_wanted(full):
            builds.append(["docker", "build", "-f", "control-plane/whatsapp-bridge/Dockerfile",
                           "-t", f"kinerary-cp/{WHATSAPP_SERVICE}:{short}", "control-plane/whatsapp-bridge"])
        if only is not None:
            builds = [argv for argv in builds if argv[argv.index("-t") + 1] in only]
        if self.dry_run:
            self.r.step(f"would build {len(builds)} images for {short} in a worktree at {worktree} (~1.6 GB, before the snapshot so builds do not grow it)")
            return
        if worktree.exists():
            self.sh.read(self.git_argv("worktree", "remove", "--force", str(worktree)))
        self.sh.act(self.git_argv("worktree", "add", "--detach", str(worktree), full), describe=f"git worktree add {worktree} {short}")
        try:
            for argv in builds:
                proc = subprocess.run(argv, cwd=str(worktree), stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=3600)
                self.r.step(shlex.join(argv))
                if proc.returncode != 0:
                    tail = proc.stdout.decode(errors="replace").splitlines()[-20:]
                    raise Refused("image build failed:\n      " + "\n      ".join(tail))
        finally:
            self.sh.read(self.git_argv("worktree", "remove", "--force", str(worktree)))
        self.r.ok(f"built {', '.join(wanted)}")

    def validate_compose(self, full: str) -> None:
        text = self.sh.read(self.git_argv("show", f"{full}:control-plane/deployment/compose.vm.yml"), check=True).stdout
        with tempfile.NamedTemporaryFile(prefix="kinerary-compose.", suffix=".yml", delete=False) as handle:
            handle.write(text)
            temp = handle.name
        overlay_temp: Optional[str] = None
        trips_temp: Optional[str] = None
        try:
            profile = ["--profile", WEB_PROFILE] if self.web_enabled() else []
            overlay: List[str] = []
            if self.whatsapp_wanted(full):
                # The target's own overlay, checked with its own compose.vm.yml: the same file set
                # compose() will use once the target is checked out.
                text = self.sh.read(self.git_argv("show", f"{full}:control-plane/deployment/{WHATSAPP_OVERLAY}"), check=True).stdout
                with tempfile.NamedTemporaryFile(prefix="kinerary-compose-whatsapp.", suffix=".yml", delete=False) as handle:
                    handle.write(text)
                    overlay_temp = handle.name
                overlay = ["-f", overlay_temp]
            if self.trips_network_set():
                shown = self.sh.read(self.git_argv("show", f"{full}:control-plane/deployment/{TRIPS_OVERLAY}"))
                if shown.returncode == 0:
                    with tempfile.NamedTemporaryFile(prefix="kinerary-compose-trips.", suffix=".yml", delete=False) as handle:
                        handle.write(shown.stdout)
                        trips_temp = handle.name
                    overlay += ["-f", trips_temp]
            proc = self.sh.read(["docker", "compose", "--project-directory", str(DEPLOYMENT_DIR), "-f", temp, *overlay,
                                 "--env-file", str(PROVISIONING_ENV), "--env-file", str(VM_ENV), *profile, "config", "-q"], timeout=60)
        finally:
            os.unlink(temp)
            if overlay_temp:
                os.unlink(overlay_temp)
            if trips_temp:
                os.unlink(trips_temp)
        if proc.returncode != 0:
            self.r.fail(f"the target's compose.vm.yml does not validate against this VM's env files and secrets: "
                        f"{proc.stderr.decode(errors='replace').strip()[-300:]}")
        else:
            self.r.ok("the target's compose.vm.yml validates against this VM's env files and secrets")

    def guard_web(self, full: str) -> None:
        """With the `web` profile on and the target carrying the portal, its configuration
        must be whole BEFORE the switch: a gateway missing a value exits at start and an
        api whose profile names a variable it was never given stops at boot — the second
        takes the interview with it. Nothing is checked, and nothing printed, when the
        profile is off."""
        if not self.web_images_wanted(full):
            return
        read = lambda path: path.read_text() if path.exists() else ""  # noqa: E731
        env = {**read_env_text(read(PROVISIONING_ENV)), **read_env_text(read(VM_ENV))}
        profile: Optional[Dict] = None
        if env.get("KINERARY_ARCHITECTURE_PROFILE"):
            try:
                profile = json.loads((DEPLOYMENT_DIR / env["KINERARY_ARCHITECTURE_PROFILE"]).read_text())
            except (OSError, ValueError):
                profile = None
        problems = web_config_problems(env, profile)
        for problem in problems:
            self.r.fail(f"{WEB_PROFILE} profile: {problem}")
        if not problems:
            self.r.ok(f"{WEB_PROFILE} profile: the portal and gateway are configured (names checked, no values shown)")

    def guard_whatsapp(self, full: str, *, rollback: bool = False) -> None:
        """With WhatsApp on and the target carrying the overlay, its files must be whole BEFORE the
        switch: the relay is recreated with the overlay's two secrets, and `up` fails for the relay
        (Telegram with it) when one is missing. Nothing is checked, and nothing printed, when it is
        off. Names only; no value is shown. A profile that leaves the bridge unused disables WhatsApp
        and nothing else, so that is a warning, not a refused plan. A ROLLBACK refuses only for the two secret files (the relay is recreated
        with them, and cannot be without): a session directory problem there is a warning, because the
        bridge alone is affected and Telegram's way back must not wait on it."""
        if not self.whatsapp_wanted(full):
            return
        env = self.merged_env()
        problems = whatsapp_secret_problems(SECRETS_DIR)
        session, paired = whatsapp_session_problems(env.get("WHATSAPP_SESSION_DIR", ""), WHATSAPP_BRIDGE_UID)
        if rollback:
            for problem in session:
                self.r.note(f"whatsapp: {problem} — the bridge may not start; Telegram's rollback goes on")
        else:
            problems += session
        for problem in problems:
            self.r.fail(f"whatsapp: {problem}")
        if not problems:
            self.r.ok("whatsapp: the two secrets and the session directory are in place (names checked, no values shown)")
            if not paired:
                self.r.note("whatsapp: the session is not paired yet — the bridge will not serve until vm-whatsapp-pair.sh has linked the phone "
                            "(WhatsApp stays down, Telegram is unaffected)")
        profile: Optional[Dict] = None
        if env.get("KINERARY_ARCHITECTURE_PROFILE"):
            try:
                profile = json.loads((DEPLOYMENT_DIR / env["KINERARY_ARCHITECTURE_PROFILE"]).read_text())
            except (OSError, ValueError):
                profile = None
        else:
            try:
                profile = json.loads((DEPLOYMENT_DIR / "../config/architecture.local.example.json").read_text())
            except (OSError, ValueError):
                profile = None
        for problem in whatsapp_profile_problems(env, profile):
            self.r.note(f"whatsapp: {problem} — WhatsApp stays off on the relay (Telegram is unaffected)")

    # ---------------------------------------------------------- switch --
    def switch_to(self, full: str, short: str, hermes_rev: Optional[str], previous: Dict[str, str],
                  *, restart_hermes: bool, force_live_note: bool = True) -> None:
        """Checkout, vm.env, migrate, services, relay, hermes. Reverts on a failed migrate."""
        self.switch_code(full, short, hermes_rev, previous)
        self.start_switched(hermes_rev, restart_hermes=restart_hermes)

    def switch_code(self, full: str, short: str, hermes_rev: Optional[str], previous: Dict[str, str]) -> None:
        """Checkout, vm.env, migrate — nothing that is running is touched yet, and a
        failed migrate puts the checkout and vm.env back. Everything here is still
        undoable, which is what lets a failed rollback put its database back too."""
        self.target_full = full  # a dry run never checks it out; web_services() asks git instead
        self.sh.act(self.git_argv("checkout", "--quiet", "--detach", full), describe=f"git checkout --detach {short}")
        self.sh.act(self.git_argv("tag", "-f", f"deployed/{short}", full), describe=f"git tag deployed/{short}")
        updates = {"KINERARY_REV": short}
        if hermes_rev:
            updates["HERMES_REV"] = hermes_rev
        self.set_vm_env(updates)

        before = set(self.applied_migrations()) if not self.dry_run else set()
        try:
            self.sh.act(self.compose("run", "--rm", "--no-deps", "migrate"), describe=f"migrate with kinerary-cp/api:{short}", timeout=900,
                        stream_output=True)
        except Refused:
            committed = sorted(set(self.applied_migrations()) - before)
            self.r.fail("migrate failed — putting the checkout and vm.env back; no running container was touched")
            if committed:
                self.r.note(f"these migrations DID commit before the failure: {', '.join(committed)}")
            self.git("checkout", "--quiet", "--detach", previous["full"])
            self.set_vm_env({"KINERARY_REV": previous["KINERARY_REV"], "HERMES_REV": previous["HERMES_REV"]})
            raise MigrateFailed(f"migrate with {short} failed; running {previous['KINERARY_REV']} again"
                                + (f", with these new migrations committed: {', '.join(committed)}" if committed else ""))

    # ------------------------------------------------------- gateways --
    # A Hermes gateway reads its MCP servers' tool lists once, when it boots, and does not
    # re-establish a connection when the server's container is recreated underneath it.
    # So after a switch every gateway is restarted (#420) and judged from what it logs
    # afterwards (#294). The set is read off the supervisor, not typed into the tool.
    def agent_log(self, profile: str) -> Path:
        return HERMES_DATA / "profiles" / profile / "logs" / "agent.log"

    def expected_profiles(self) -> List[str]:
        """The gateways that should be running: the interview's, and every live companion's.
        Which ones SHOULD run is the reconciler's decision (#349), already in live_companions()."""
        names = [INTERVIEW_PROFILE]
        try:
            names += [profile for _slug, profile in self.live_companions()]
        except Refused as error:
            self.r.note(f"could not read the live companions ({error}): only the interview's gateway is expected")
        return list(dict.fromkeys(names))

    def retired_profiles(self) -> Set[str]:
        """Profiles recorded on retired trips and on no other: a running slot of one is a
        teardown that did not finish, not a gateway to bring back."""
        rows = self.psql(
            "SELECT b.hermes_profile FROM control_plane.telegram_chat_bindings b "
            "JOIN control_plane.trips t ON t.id = b.trip_id WHERE b.hermes_profile IS NOT NULL "
            f"GROUP BY b.hermes_profile HAVING bool_and(t.slug LIKE '{RETIRED_SLUG_PREFIX}%')", check=False)
        return set(rows.split())

    def running_gateways(self) -> Gateways:
        """What is running in the Hermes container, and what to do about each slot."""
        expected = self.expected_profiles()
        unreadable = "could not read the Hermes supervisor"
        try:
            listing = self.sh.read(["docker", "exec", HERMES_CONTAINER, "ls", S6_SCANDIR], timeout=30)
        except (subprocess.TimeoutExpired, OSError) as error:
            return Gateways([], [], expected, [], f"{unreadable} ({type(error).__name__})")
        if listing.returncode != 0:
            detail = (listing.stderr or listing.stdout or b"").decode(errors="replace").strip()[-160:]
            return Gateways([], [], expected, [], f"{unreadable}: {detail or 'exit ' + str(listing.returncode)}")
        slots = sorted(n for n in listing.stdout.decode(errors="replace").split() if n.startswith(GATEWAY_SLOT_PREFIX))
        if not slots:
            return Gateways([], [], expected, [], f"{unreadable}: it lists no {GATEWAY_SLOT_PREFIX}* service in {S6_SCANDIR}")
        retired = self.retired_profiles()
        running: List[str] = []
        skipped: List[Tuple[str, str]] = []
        for slot in slots:
            profile = slot[len(GATEWAY_SLOT_PREFIX):]
            if not PROFILE_NAME.fullmatch(profile):
                skipped.append((profile, "not a profile name"))
            elif not (HERMES_DATA / "profiles" / profile).is_dir():
                skipped.append((profile, "supervisor without a profile (teardown leftover)"))
            elif profile in retired:
                skipped.append((profile, "retired trip"))
            else:
                state = self.sh.text(["docker", "exec", HERMES_CONTAINER, "/command/s6-svstat", f"{S6_SCANDIR}/{slot}"], timeout=30)
                if state.split()[:1] == ["up"]:
                    running.append(profile)
                else:
                    skipped.append((profile, "the supervisor says it is down"))
        return Gateways(running, skipped, expected, [p for p in expected if p not in running], None)

    def restart_gateway(self, profile: str) -> bool:
        """The one place a gateway restart is issued. `s6-svc -r`, not `gateway stop/start`:
        a restart keeps the recorded intent, so a failure cannot leave a gateway persistently
        stopped. Remembers where the profile's log stood, so verify reads only what the
        restarted gateway wrote. Never raises: this is after the point of no return, and
        verify judges the result."""
        self.gateway_offsets[profile] = len(log_lines(self.agent_log(profile)))
        detail = ""
        try:
            proc = self.sh.act(["docker", "exec", HERMES_CONTAINER, "/command/s6-svc", "-r", f"{S6_SCANDIR}/{GATEWAY_SLOT_PREFIX}{profile}"],
                               describe=f"restart gateway {profile} (s6-svc -r)", timeout=60, check=False)
            restarted = proc.returncode == 0
            detail = (proc.stderr or b"").decode(errors="replace").strip()[-160:]
        except (subprocess.TimeoutExpired, OSError) as error:
            restarted, detail = False, type(error).__name__
        if restarted:
            self.gateway_restarted.add(profile)
            self.gateway_restart_failed.discard(profile)
            if not self.dry_run:
                self.r.ok(f"{profile}: restarted")
        else:
            self.gateway_restart_failed.add(profile)
            self.r.fail(f"{profile}: the restart FAILED{': ' + detail if detail else ''} — the others were still restarted; verify judges this one")
        return restarted

    def restart_gateways(self, found: Gateways) -> None:
        for profile, why in found.skipped:
            self.r.note(f"{profile}: {why} — not restarted")
        for profile in found.not_running:
            self.r.note(f"{profile}: expected, and not running — the switch does not start gateways (the reconciler decides); verify will fail it")
        if found.error:
            self.switch_gateway_error = found.error
            self.r.fail(f"{found.error} — no gateway was restarted; verify will fail this")
            return
        for profile in found.running:
            self.restart_gateway(profile)

    def record_gateway_offsets(self) -> None:
        """Before Hermes itself is recreated: where every profile's log stands now."""
        profiles = HERMES_DATA / "profiles"
        for home in sorted(profiles.iterdir()) if profiles.is_dir() else []:
            if home.is_dir():
                self.gateway_offsets[home.name] = len(log_lines(self.agent_log(home.name)))

    def profile_servers(self, profile: str) -> Optional[List[str]]:
        """The MCP servers the profile's config.yaml names; None when it cannot be read."""
        try:
            return mcp_server_names((HERMES_DATA / "profiles" / profile / "config.yaml").read_text(errors="replace"))
        except OSError:
            return None

    def fresh_registrations(self, profile: str, server: str, lines: Sequence[str]) -> List[Registration]:
        """The registrations of `server` the profile's gateway logged since its restart."""
        offset = self.gateway_offsets.get(profile)
        fresh = lines[offset:] if offset is not None and offset <= len(lines) else lines   # a shorter log was rotated
        return registrations(fresh, server)

    def wait_for_registrations(self, profiles: Sequence[str]) -> None:
        """Wait (bounded) until each restarted gateway has re-registered every server it is
        configured for. Giving up is only said here; verify is what fails it."""
        if self.dry_run or not profiles:
            return

        def waiting() -> Dict[str, List[str]]:
            out = {}
            for profile in profiles:
                lines = log_lines(self.agent_log(profile))
                missing = [s for s in self.profile_servers(profile) or [] if not self.fresh_registrations(profile, s, lines)]
                if missing:
                    out[profile] = missing
            return out

        pending = waiting()
        for _ in range(GATEWAY_WAIT_POLLS):
            if not pending:
                break
            time.sleep(GATEWAY_WAIT_STEP_SECONDS)
            pending = waiting()
        if not pending:
            self.r.ok(f"{len(profiles)} gateway(s) re-registered their tools")
        for profile, servers in pending.items():
            self.r.note(f"{profile} did not log a new registration for {', '.join(servers)} within "
                        f"{GATEWAY_WAIT_POLLS * GATEWAY_WAIT_STEP_SECONDS}s — verify will say what is missing")

    def start_whatsapp(self) -> None:
        """Bring the bridge up on this revision's image, when WhatsApp is on. Its restart pauses
        WhatsApp only. A bridge that cannot start is a warning here and in verify: WhatsApp being
        down never fails a release, because the rollback that follows would take Telegram with it."""
        if not self.whatsapp_active():
            return
        proc = self.sh.act(self.compose("up", "-d", "--no-deps", WHATSAPP_SERVICE), check=False, timeout=300,
                           describe=f"compose up -d --no-deps {WHATSAPP_SERVICE}  (downtime: WhatsApp pauses while it restarts; Telegram is untouched)")
        if proc.returncode != 0:
            self.r.note(f"WARNING: the WhatsApp bridge did not start ({proc.stderr.decode(errors='replace').strip()[-200:]}) — "
                        "the release goes on; WhatsApp stays down and verify will say so")

    def start_switched(self, hermes_rev: Optional[str], *, restart_hermes: bool) -> None:
        """The point of no return: the target's containers start. From here a failure
        rolls forward (verify, then rollback), because putting an older database back
        under running newer code would strand it."""
        # The portal and gateway follow the api in the same command, so --wait covers
        # them and they come up on the new revision's images; the api is recreated
        # first, and the portal's resolver (web/nginx.conf) finds its new address.
        services = ["api", "worker", "interview-mcp", "companion-mcp", *self.web_services()]
        self.sh.act(self.compose("up", "-d", "--wait", "--remove-orphans", *services),
                    describe=f"compose up -d --wait {' '.join(services)}  (downtime: none for trips)", timeout=900,
                    stream_output=True)
        # WhatsApp's bridge comes up on the new image BEFORE the relay restarts, so the relay meets
        # a bridge that is already connecting. Not in the `--wait` list above: an unpaired or
        # logged-out bridge is not a failed release, and `--wait` would make it one.
        self.start_whatsapp()
        relay_restart = lambda: self.sh.act(  # noqa: E731
            [str(DEPLOYMENT_DIR / "vm-relay-restart.sh"), "--force-live"],
            describe="vm-relay-restart.sh --force-live  (downtime: the Telegram bot pauses; messages wait at Telegram)",
            env={"KINERARY_RELAY_READY_SECONDS": "120"}, timeout=300, stream_output=True)
        if restart_hermes:
            # Recreating the container restarts every gateway in it. Their logs outlive it, so
            # where each one stands is taken first.
            relay_restart()
            self.record_gateway_offsets()
            self.sh.act(self.compose("up", "-d", "--wait", "hermes"),
                        describe="compose up -d hermes  (downtime: companions and site AI features restart)", timeout=900)
            wait_for = self.expected_profiles()
        else:
            # Every running gateway is restarted - not only those whose servers changed, which
            # is how a gateway comes to run unchanged for a month - while the relay is stopped,
            # so Telegram holds the messages instead of answering "companion pending".
            # `s6-svc -r` returns without waiting, so issuing them one after another still
            # restarts them all at once.
            stopped = self.sh.act(self.compose("stop", "relay"), check=False, timeout=120,
                                  describe="compose stop relay  (downtime: the bot pauses while the gateways restart; messages wait at Telegram)")
            if stopped.returncode != 0:
                self.r.note("the relay did not stop: gateways restart while it answers, so a message may meet a companion that is starting")
            self.restart_gateways(self.running_gateways())
            relay_restart()
            self.r.ok("Hermes untouched — its gateways were restarted one by one")
            wait_for = sorted(self.gateway_restarted)
        self.wait_for_registrations(wait_for)

    # ---------------------------------------------------------- verify --
    def relay_log(self) -> List[Dict]:
        proc = self.sh.read(["docker", "logs", RELAY_CONTAINER], timeout=60)
        text = proc.stdout.decode(errors="replace") + "\n" + proc.stderr.decode(errors="replace")
        events = []
        for raw in text.splitlines():
            start = raw.find("{")
            if start < 0:
                continue
            try:
                events.append(json.loads(raw[start:]))
            except ValueError:
                events.append({"raw": raw})
        return events

    def live_companions(self) -> List[Tuple[str, str]]:
        # A trip marked TRIP_MCP_BRIDGE_FAILED still counts as live here: its
        # companion answers, only the trip-mcp bridge is down, and that is the
        # exact case `restart-bridges` and `verify` exist to repair (issue
        # #193). Genuinely `unreachable` for any other reason is still
        # excluded — waiting on those would cost every trip the full timeout
        # for a companion that was never coming back.
        #
        #
        # A DORMANT companion is not live either (issue #349): one the control
        # plane's reconciler has actually STOPPED on purpose and the host
        # confirmed stopped, so "NOT connected to the relay" is the right state
        # and must neither fail a verify nor have its bridge restarted. Dormant is
        # what HAPPENED, not what was decided: desired 'stopped' AND the last
        # action a successful stop AND the host last saying stopped/absent. A
        # decision alone is not enough - in observe mode the reconciler decides
        # and never acts, and a running (or later crashed) gateway must stay
        # expected. No row (not decided about) or no table (a database from before
        # the migration) means NOT dormant: when in doubt a companion is expected up.
        #
        # The same two special cases, for the same reasons, live in
        # control-plane/api/src/relay/gateway-wait.ts's expectedGatewayProfiles
        # — if another UNREACHABLE_REASONS value ever needs the same
        # treatment, update both queries together. The retired-slug filter is
        # the same NOT_RETIRED_SQL (trip-retirement.ts) that file uses (#288).
        dormant = ""
        if self.psql("SELECT to_regclass('control_plane.companion_gateways') IS NOT NULL") == "t":
            dormant = (" AND NOT EXISTS (SELECT 1 FROM control_plane.companion_gateways g "
                       "WHERE g.hermes_profile = b.hermes_profile AND g.desired = 'stopped' AND g.last_action = 'stop' AND g.last_result = 'ok' AND g.observed IN ('stopped', 'absent'))")
        rows = self.psql(
            "SELECT DISTINCT t.slug || '|' || b.hermes_profile FROM control_plane.telegram_chat_bindings b "
            "JOIN control_plane.trips t ON t.id = b.trip_id WHERE b.closed_at IS NULL AND b.hermes_profile IS NOT NULL "
            "AND (t.reachability <> 'unreachable' OR t.unreachable_reason = 'TRIP_MCP_BRIDGE_FAILED') "
            f"AND t.slug NOT LIKE '{RETIRED_SLUG_PREFIX}%'"
            + dormant + " ORDER BY 1")
        return [tuple(row.split("|", 1)) for row in rows.splitlines() if "|" in row]  # type: ignore[misc]

    def probe_in(self, container: str, url: str) -> Tuple[bool, str]:
        """GET a URL from INSIDE a container — the question is whether that service answers,
        not whether the interface it is published on is reachable from here."""
        proc = self.sh.read(["docker", "exec", container, "wget", "-q", "-O", "-", url], timeout=30)
        return proc.returncode == 0, (proc.stdout or proc.stderr).decode(errors="replace").strip()[:200]

    def verify_web(self, f: Findings, running: Dict[str, str], rev: str) -> None:
        """The optional portal and gateway. Off means not looked at — except to say so when
        they are running anyway, because turning the profile off does not stop them."""
        names = {service: f"{COMPOSE_PROJECT}-{service}-1" for service in WEB_SERVICES}
        if not self.web_enabled():
            leftover = [name for name in names.values() if name in running]
            if leftover:
                f.note(f"profile {WEB_PROFILE} is off in vm.env but {', '.join(leftover)} is still running — "
                       "see 'Organizer portal and runtime gateway' in docs/control-plane-vm-deployment.md to remove it")
            return
        compose_file = DEPLOYMENT_DIR / "compose.vm.yml"
        if not (compose_file.exists() and compose_defines_web(compose_file.read_text())):
            f.note(f"profile {WEB_PROFILE} is on in vm.env but this version has no portal or runtime gateway — not checked")
            return
        for service, container in names.items():
            image = running.get(container, "")
            f.check(f"web:{service}", image.endswith(f":{rev}"), "NOT_RUNNING" if not image else "WRONG_REV",
                    f"{container}: {image or 'NOT RUNNING'}")
        # Through the portal's own nginx to the api: proves the same-origin /v1 proxy and
        # the api behind it in one request.
        ok, body = self.probe_in(names["portal"], "http://127.0.0.1/v1/auth/capabilities")
        ok = ok and '"emailPassword"' in body
        f.check("web:portal-proxy", ok, "NO_ANSWER",
                "portal: /v1/auth/capabilities answers through its proxy" if ok else f"portal: /v1/auth/capabilities did not answer through its proxy: {body or 'no output'}")
        ok, body = self.probe_in(names["runtime-gateway"], "http://127.0.0.1:4320/health")
        ok = ok and '"ok":true' in body.replace(" ", "")
        f.check("web:gateway-health", ok, "NO_ANSWER",
                "runtime gateway: /health answers" if ok else f"runtime gateway: /health did not answer: {body or 'no output'}")

    def bridge_health(self, env: Dict[str, str]) -> Tuple[Optional[str], str]:
        """(state, problem) from the bridge's /health, read in this process: the bearer secret goes
        from its file to one request header and nowhere else. Only `state`, and only one of the
        words the bridge uses, is taken from the answer: the rest of it (`own` is the bot's full
        number) is dropped here and never printed, logged or kept."""
        try:
            secret = (SECRETS_DIR / WHATSAPP_SECRET_NAMES[0]).read_text().strip()
        except OSError:
            return None, "its secret file cannot be read"
        port = env.get("WHATSAPP_BRIDGE_PORT") or WHATSAPP_DEFAULT_PORT
        if not re.fullmatch(r"[0-9]{1,5}", port):
            return None, "WHATSAPP_BRIDGE_PORT is not a port number"
        request = urllib.request.Request(f"http://127.0.0.1:{port}/health", headers={"Authorization": f"Bearer {secret}"})
        try:
            with urllib.request.urlopen(request, timeout=5) as response:
                body = response.read(65536)
        except urllib.error.HTTPError as error:
            # The bridge answers some states with a non-200 and a JSON body; a refusal (401/403) is a wrong secret.
            if error.code in (401, 403):
                return None, f"/health refused the bearer secret (HTTP {error.code}): the relay's secret and the bridge's differ"
            body = error.read(65536)
        except (OSError, ValueError) as error:
            return None, f"/health did not answer ({type(error).__name__})"
        try:
            state = json.loads(body.decode(errors="replace")).get("state")
        except (ValueError, AttributeError):
            return None, "/health did not return JSON"
        return (state if state in WHATSAPP_STATES else "unrecognised"), ""

    def verify_whatsapp(self, f: Findings, running: Dict[str, str], rev: str, events: List[Dict]) -> None:
        """The optional WhatsApp bridge. Off means not looked at, and not mentioned. On, EVERYTHING here is
        a note: an unpaired, logged-out or missing bridge is a loud WARNING, never a failed check, because
        a failed verify rolls the release back and WhatsApp being down must not take Telegram with it."""
        if not self.whatsapp_enabled():
            return
        overlay = DEPLOYMENT_DIR / WHATSAPP_OVERLAY
        if not (overlay.exists() and compose_defines_whatsapp(overlay.read_text())):
            f.note("WARNING: WhatsApp is on in vm.env but this version has no WhatsApp bridge — not checked")
            return
        container = f"{COMPOSE_PROJECT}-{WHATSAPP_SERVICE}-1"
        image = running.get(container, "")
        if not image:
            f.note(f"WARNING: the WhatsApp bridge is NOT RUNNING ({container}) — WhatsApp is down, Telegram is not. "
                   f"If it is unpaired run vm-whatsapp-pair.sh; otherwise start it: docker compose up -d --no-deps {WHATSAPP_SERVICE} "
                   "(with the same -f files as the release tool)")
            return
        if not image.endswith(f":{rev}"):
            f.note(f"WARNING: the WhatsApp bridge runs {image}, not revision {rev}")
        env = self.merged_env()
        state, problem = self.bridge_health(env)
        for _ in range(WHATSAPP_STATE_POLLS):
            if state not in ("starting", "connecting"):
                break
            time.sleep(WHATSAPP_STATE_STEP_SECONDS)
            state, problem = self.bridge_health(env)
        if state is None:
            f.note(f"WARNING: the WhatsApp bridge is up but {problem} — WhatsApp is down, Telegram is not")
        elif state == "connected":
            f.note(f"whatsapp: bridge {image} is connected")
        elif state == "unpaired":
            f.note("WARNING: the WhatsApp bridge is unpaired — link the phone with vm-whatsapp-pair.sh. WhatsApp is down, Telegram is not")
        elif state == "logged_out":
            f.note("WARNING: the WhatsApp bridge is LOGGED OUT (the phone unlinked this device, or the account was restricted) — "
                   "unlink and pair again with vm-whatsapp-pair.sh. WhatsApp is down, Telegram is not")
        else:
            f.note(f"WARNING: the WhatsApp bridge's state is {state}, not connected — WhatsApp is down, Telegram is not")
        configured = [e for e in events if e.get("event") == "relay.whatsapp"]
        disabled = [e for e in events if e.get("event") == "relay.whatsapp_disabled"]
        if configured and configured[-1].get("configured") is True:
            f.note("whatsapp: the relay is configured for it (relay.whatsapp configured:true)")
        else:
            why = ""
            if disabled:
                field = str(disabled[-1].get("field", ""))
                reason = str(disabled[-1].get("reason", ""))
                if re.fullmatch(r"[a-z_.]{1,80}", field):
                    why = f" ({field} {reason[:100]})"
            f.note("WARNING: the relay did not log relay.whatsapp configured:true" + why +
                   " — it runs without WhatsApp; check relay.whatsapp in the architecture profile and the two secrets, then restart the relay")
            return
        seen = [e for e in events if e.get("event") == "whatsapp.bridge_state"]
        last = str(seen[-1].get("state", "")) if seen else ""
        if last == "connected":
            f.note("whatsapp: the relay logged whatsapp.bridge_state connected")
        elif seen:
            f.note(f"WARNING: the relay's last whatsapp.bridge_state is {last if re.fullmatch(r'[a-z_]{1,30}', last) else 'unrecognised'}, not connected")
        else:
            f.note("WARNING: the relay has not logged whatsapp.bridge_state yet — it has not reached the bridge (check bridge_url's port against WHATSAPP_BRIDGE_PORT)")

    def versions_in_env(self) -> Tuple[str, str]:
        try:
            env = self.vm_env()
        except OSError:
            return "", ""
        return env.get("KINERARY_REV", ""), env.get("HERMES_REV", "")

    def core_checks(self, f: Findings, events: List[Dict]) -> None:
        """The checks that do not depend on which gateways run: the control plane itself."""
        env = self.vm_env()
        rev, hermes_rev = env.get("KINERARY_REV", ""), env.get("HERMES_REV", "")
        ready, body = self.readyz()
        f.check("readyz", ready, "NOT_READY", f"readyz: {'ready' if ready else body}")
        head = self.git("rev-parse", "--short=7", "HEAD", check=False)
        f.check("checkout", head == rev, "HEAD_MISMATCH", f"checkout HEAD {head} {'matches' if head == rev else 'does not match'} KINERARY_REV")
        try:
            files = set(self.migration_files("HEAD"))
            applied = set(self.applied_migrations())
            missing = sorted(files - applied)
            extra = sorted(applied - files)
            f.check("migrations", not missing, "NOT_APPLIED",
                    f"{len(files)} migration(s) in the checkout {'all applied' if not missing else 'NOT applied: ' + ', '.join(missing)}")
            if extra:
                f.note(f"the database carries {len(extra)} newer migration(s) this version does not know: {', '.join(extra)}")
        except Refused as error:
            f.check("migrations", False, "UNREADABLE", f"migrations: {error}")

        ps = self.sh.text(["docker", "ps", "--format", "{{.Names}}\t{{.Image}}"])
        running = dict(line.split("\t", 1) for line in ps.splitlines() if "\t" in line)
        for name in ("api", "worker", "relay", "interview-mcp", "companion-mcp"):
            container = f"{COMPOSE_PROJECT}-{name}-1"
            image = running.get(container, "")
            f.check(f"image:{container}", image.endswith(f":{rev}"), "NOT_RUNNING" if not image else "WRONG_REV",
                    f"{container}: {image or 'NOT RUNNING'}")
        image = running.get(HERMES_CONTAINER, "")
        f.check(f"image:{HERMES_CONTAINER}", image.endswith(f":{hermes_rev}"), "NOT_RUNNING" if not image else "WRONG_REV",
                f"{HERMES_CONTAINER}: {image or 'NOT RUNNING'}")
        self.verify_web(f, running, rev)
        self.verify_whatsapp(f, running, rev, events)

        identity = [e for e in events if e.get("event") == "relay.bot_identity"]
        bot = identity[-1].get("username") if identity else None
        expected_bot = self.site["CP_EXPECT_BOT"]
        f.check("relay:bot", bot == expected_bot, "WRONG_BOT", f"relay bot: @{bot or 'unknown'} (expected @{expected_bot})")
        polling = [e for e in events if e.get("event") == "relay.ready"]
        f.check("relay:ready", bool(polling and polling[-1].get("polling")), "NOT_READY", "relay reported relay.ready with polling")
        conflicts = [e for e in events if e.get("event") == "telegram_api.get_updates_failed" and e.get("status") == 409]
        f.check("relay:409", not conflicts, "CONFLICT",
                "no 409/Conflict — this relay is the only getUpdates loop" if not conflicts else f"{len(conflicts)} 409/Conflict line(s) — a second poller exists")

        self.document_store_checks(f, running)

        creds = self.sh.text(["sudo", "-u", "hermes", "-H", "hermes", "auth", "list"], timeout=60)
        count = len(re.findall(r"openai-codex|anthropic|openrouter|ollama", creds))
        f.check("hermes:credentials", bool(count), "NO_CREDENTIALS", f"Hermes has {count} provider credential entr{'y' if count == 1 else 'ies'}")

    def document_store_checks(self, f: Findings, running: Dict[str, str]) -> None:
        """Whether the relay and the worker can SEE the document store's marker from inside their own containers (#733).

        Both services bind the share at start; if it mounted after Docker did, they sit on the empty directory
        beneath it and write nothing anyone will find. The marker is what tells the two apart, so it is read
        where the service reads it: through `docker exec`, at the path the container's own DOCUMENT_STORE_DIR
        names (never one this tool guesses). One id and one stable code per service: `docstore:<service>`,
        NO_MARKER / NOT_CONFIGURED / UNREADABLE / NOT_RUNNING, because classify() compares codes between the
        baseline and now. A worker that is restart-looping because the marker is missing answers
        NO_MARKER, or UNREADABLE when it cannot be exec'd into at all: a failed check, never an exception."""
        for service in DOCUMENT_STORE_SERVICES:
            container = f"{COMPOSE_PROJECT}-{service}-1"
            check_id = f"docstore:{service}"
            if container not in running:
                f.check(check_id, False, "NOT_RUNNING", f"{container}: NOT RUNNING — its document store cannot be read")
                continue
            try:
                proc = self.sh.read(["docker", "exec", container, "sh", "-c", DOCUMENT_STORE_PROBE, "sh", DOCUMENT_STORE_MARKER], timeout=30)
                answer = proc.stdout.decode(errors="replace").strip()
                rc = proc.returncode
            except (subprocess.TimeoutExpired, OSError):
                rc, answer = 1, ""
            state, _, where = answer.partition(" ")
            if rc == 0 and state == "present":
                f.check(check_id, True, "ok", f"{service}: document store marker present ({where})")
            elif rc == 0 and state == "absent":
                f.check(check_id, False, "NO_MARKER",
                        f"{service}: document store marker {DOCUMENT_STORE_MARKER} is MISSING at {where} — the share was not "
                        "mounted when this container started; mount it, then restart the service")
            elif rc == 0 and state == "unset":
                f.check(check_id, False, "NOT_CONFIGURED", f"{service}: DOCUMENT_STORE_DIR is not set in the container")
            else:
                f.check(check_id, False, "UNREADABLE", f"{service}: its document store marker could not be read (the container may be restarting)")

    def server_expectations(self, f: Findings) -> Dict[str, List[str]]:
        """The tools each switch-recreated server must offer, from the checkout's own source."""
        out: Dict[str, List[str]] = {}
        for server, (filename, extract) in MCP_SERVER_SOURCES.items():
            source = REPO / "control-plane" / "api" / "src" / filename
            tools = extract(source.read_text()) if source.exists() else []
            if tools:
                out[server] = tools
            else:
                f.note(f"could not extract the tool list of '{server}' from {filename} — only that it registers a tool is checked")
        return out

    def tool_check(self, f: Findings, profile: str, server: str, lines: Sequence[str], expected: Dict[str, List[str]]) -> None:
        check_id = f"tools:{profile}:{server}"
        offset = self.gateway_offsets.get(profile)
        fresh = self.fresh_registrations(profile, server, lines)
        if offset is not None and not fresh:
            # The gateway was restarted (or Hermes was recreated) and has not registered this server since.
            older = registrations(lines, server)
            if profile in self.gateway_restart_failed and older and server in MCP_SERVER_SOURCES:
                f.check(check_id, False, "STALE_REGISTRATION",
                        f"{profile}: stale registration — its restart failed, and its {server} connection predates the switch that "
                        f"recreated {server}; restart the gateway")
                return
            if profile in self.gateway_restart_failed and older:
                fresh = older   # a server the switch did not replace: the connection it has still stands
        if not fresh:
            f.check(check_id, False, "NOT_REGISTERED", f"{profile}: '{server}' has not registered any tool since its gateway started")
            return
        latest = fresh[-1]
        wanted = expected.get(server)
        if wanted:
            gone = missing_tools(latest, wanted)
            f.check(check_id, not gone, "MISSING:" + ",".join(gone),
                    f"{profile}: '{server}' registered all {len(wanted)} expected tool(s)" if not gone
                    else f"{profile}: '{server}' is MISSING tools: {', '.join(gone)}")
        else:
            f.check(check_id, latest.count >= 1, "NO_TOOLS",
                    f"{profile}: '{server}' registered {latest.count} tool(s)" if latest.count >= 1
                    else f"{profile}: '{server}' registered no tools")

    def gateway_checks(self, f: Findings) -> None:
        """Every gateway that should be, or is, running, against the MCP servers in its own
        config.yaml and the lines it logged since the switch restarted it."""
        found = self.running_gateways()
        error = self.switch_gateway_error or found.error
        if error:
            f.check("gateways:discovery", False, "SUPERVISOR_UNREADABLE", f"gateways: {error} — they cannot be checked")
            return
        f.check("gateways:discovery", True, "ok", f"gateways: {len(found.running)} running in the supervisor")
        expected = list(dict.fromkeys([*found.expected, *sorted(self.gateway_restarted)]))
        for profile in expected:
            up = profile in found.running
            f.check(f"gateway:{profile}", up, "NOT_RUNNING", f"gateway {profile}: {'running' if up else 'NOT RUNNING'}")
        wanted = self.server_expectations(f)
        for profile in list(dict.fromkeys([*[p for p in expected if p in found.running], *found.running])):
            servers = self.profile_servers(profile)
            if servers is None:
                f.check(f"tools:{profile}:config", False, "NO_CONFIG", f"{profile}: its config.yaml cannot be read — its tools cannot be checked")
                continue
            if profile == INTERVIEW_PROFILE and "interview" not in servers:
                f.check(f"tools:{profile}:interview", False, "NOT_CONFIGURED", f"{profile}: its config.yaml does not name the 'interview' server")
            lines = log_lines(self.agent_log(profile))
            for server in servers:
                self.tool_check(f, profile, server, lines, wanted)

    def companion_checks(self, f: Findings, events: List[Dict]) -> None:
        awaited = [e for e in events if e.get("event") == "relay.gateways_awaited"]
        connected_ids = {e.get("gateway_id") for e in events if e.get("event") == "relay.gateway_connected"}
        shared_routes, shared_port, problem = shared_bridge_of(self.vm_env())
        if problem:
            f.note(problem)
        for slug, profile in self.live_companions():
            if awaited:
                gone = profile in (awaited[-1].get("missing") or [])
                ok = not gone or profile in connected_ids
            else:
                ok = profile in connected_ids
            f.check(f"companion-connected:{profile}", ok, "NOT_CONNECTED",
                    f"trip {slug}: companion {profile} {'connected to the relay' if ok else 'NOT connected to the relay'}")
            if shared_routes is not None and (shared_routes / f"{slug}.json").is_file():
                f.bridge_of[profile] = slug
                self.shared_bridge_check(f, slug, profile, shared_port)
                continue
            env_file = DEPLOY_ROOT / "trips" / slug / "mcp" / ".env"
            if not env_file.exists():
                f.note(f"trip {slug}: no trip-mcp bridge configured")
                continue
            f.bridge_of[profile] = slug
            values = read_env_text(env_file.read_text())
            port = values.get("MCP_PORT", "")
            key = values.get("MCP_API_KEY", "").replace('"', "").replace("\r", "")
            listening = bool(port) and bool(self.sh.text(["ss", "-ltnH", f"sport = :{port}"]).strip())
            code = bridge_health(port, key) if listening else "none"
            repair = " — run: kinerary-cp-release restart-bridges"
            if code == "ok":
                text = f"trip {slug}: trip-mcp bridge answers /health on :{port}"
            elif not listening:
                text = f"trip {slug}: trip-mcp bridge NOT listening on :{port or '?'}{repair}"
            elif code == UNVERIFIABLE_CODE:
                text = f"trip {slug}: trip-mcp bridge on :{port} cannot be verified — its mcp.js predates /health"
            else:
                text = f"trip {slug}: trip-mcp bridge on :{port} is not healthy ({code}){repair}"
            f.check(f"bridge:{slug}", code == "ok", code, text)

    def shared_bridge_check(self, f: Findings, slug: str, profile: str, port: Optional[str]) -> None:
        """A trip on the shared bridge, asked with its companion's own token. restart-bridges does not
        restart that process (systemd supervises it), so no repair line points there."""
        if port is None:
            f.check(f"bridge:{slug}", False, "BAD_SHARED_URL", f"trip {slug}: on the shared trip-mcp bridge, whose URL in vm.env is not loopback — not asked")
            return
        token = profile_trip_mcp_token(HERMES_DATA / "profiles" / profile / ".env")
        listening = bool(self.sh.text(["ss", "-ltnH", f"sport = :{port}"]).strip())
        code = "none" if not listening else bridge_health(port, token)
        if code == "ok":
            text = f"trip {slug}: shared trip-mcp bridge answers /health on :{port} for it"
        elif not listening:
            text = f"trip {slug}: shared trip-mcp bridge NOT listening on :{port} — check its service"
        else:
            text = f"trip {slug}: shared trip-mcp bridge on :{port} is not healthy for it ({code})"
        f.check(f"bridge:{slug}", code == "ok", code, text)

    def trip_container_client(self):
        """The worker's client of the trip-container host's forced command (scripts/trip_container_client.py, one
        implementation shared with the lifecycle scripts), over this host's own loopback and the pinned key. The settings
        are vm.env's. Refused, naming every unset one, when the host is not set up for it."""
        module = trip_container_client_module()
        try:
            return module.adapter(self.vm_env(), repo=REPO)
        except module.ClientConfigError as error:
            raise Refused(str(error))

    def container_checks(self, f: Findings) -> None:
        """Every `placement: vm-container` trip under the deploy root, asked through the host's `check` verb (AC-12 of
        docs/specs/sprint-9/x-trip-vm-container-placement.md). Listed by topology, not by chat binding: a trip with no
        companion yet still has a container that must serve. Nothing is asked, and nothing is required of vm.env, while
        no such trip exists.

        A container that is STOPPED is a note, not a failure: `trip-autostart.py --off` holds a trip down on purpose, and
        failing for it would block every upgrade after. One that is absent, or runs and does not answer /api/health, or
        whose host cannot be asked, fails."""
        trips: List[Tuple[str, str]] = []
        try:
            directories = sorted(p for p in (DEPLOY_ROOT / "trips").iterdir() if p.is_dir())
        except OSError:
            return
        for directory in directories:
            try:
                text = (directory / "topology.yaml").read_text(errors="replace")
            except OSError:
                continue
            # A top-level line, as the client reads it; spelled here too because a ROLLBACK to a version that predates
            # the client must still notice that such a trip exists, rather than fail the whole verify with a missing file.
            if re.search(r"^placement:\s*['\"]?vm-container['\"]?\s*$", text, re.M):
                trips.append((directory.name, text))
        if not trips:
            return
        try:
            module = trip_container_client_module()
        except Refused as error:
            f.check("container:client", False, "NOT_CONFIGURED",
                    f"vm-container trips exist ({', '.join(slug for slug, _ in trips)}) and this version cannot ask about them: {error}")
            return
        try:
            client = self.trip_container_client()
        except Refused as error:
            names = ", ".join(slug for slug, _ in trips)
            f.check("container:client", False, "NOT_CONFIGURED",
                    f"vm-container trips exist ({names}) and this host cannot ask about them: {error}")
            return
        for slug, text in trips:
            check_id = f"container:{slug}"
            try:
                info = module.container_info(module.parse_topology_text(text), slug)
            except module.ClientConfigError as error:
                f.check(check_id, False, "BAD_TOPOLOGY", f"trip {slug}: its topology is not a vm-container trip's ({error})")
                continue
            try:
                answer = client.check(info.trip_id, slug)
            except Exception as error:  # noqa: BLE001 - one trip's host error must not hide the others
                unreachable = getattr(error, "safe_error_code", "") == "TRIP_CONTAINER_UNREACHABLE"
                f.check(check_id, False, "HOST_UNREACHABLE" if unreachable else "HOST_ERROR",
                        f"trip {slug}: the trip-container host could not be asked ({type(error).__name__}: {str(error)[:160]})")
                continue
            if answer.get("ok") is True and answer.get("healthy") is True:
                f.check(check_id, True, "ok", f"trip {slug}: its container serves /api/health")
            elif answer.get("running") is False:
                f.note(f"trip {slug}: its container is stopped (held down; `trip-autostart.py --trip {slug} --on` starts it) "
                       "- not counted as a failure")
            elif answer.get("running") is True:
                f.check(check_id, False, "UNHEALTHY",
                        f"trip {slug}: its container runs and /api/health does not answer 200 (status {answer.get('status')})")
            else:
                f.check(check_id, False, "NOT_PRESENT",
                        f"trip {slug}: the trip-container host has no container for it ({str(answer.get('reason') or 'no reason given')[:120]})")

    def collect_checks(self) -> Findings:
        f = Findings()
        events = self.relay_log()
        self.core_checks(f, events)
        self.gateway_checks(f)
        self.companion_checks(f, events)
        self.container_checks(f)
        return f

    def take_baseline(self, action: str) -> Optional[Path]:
        """The same checks as verify, run in Guards before anything changes. Saved as {id, ok,
        code} so the verify that follows the switch can tell a failure the upgrade caused from
        one it found. Returns where it was saved (None for a dry run, which writes nothing, or
        when it could not be taken, which is said and means every failure will count)."""
        self.baseline = None
        try:
            checks = self.collect_checks().checks
        except Exception as error:  # noqa: BLE001 - whatever stopped it is reported, then the upgrade goes on without one
            self.r.note(f"the baseline could not be taken ({type(error).__name__}: {error}) — nothing will tell this {action}'s "
                        "failures from older ones, so every failure after the switch counts against it")
            return None
        self.baseline = checks
        failing = [c for c in checks if not c.ok]
        self.r.ok(f"baseline: {len(checks)} checks taken before anything changes, {len(failing)} failing already")
        for c in failing:
            self.r.note(f"already failing: {c.id} ({c.code})" + ("" if c.id.startswith(EXEMPTABLE) else
                        " — the switch owns this class, so it counts against the " + action + " whatever it was before"))
        if self.dry_run:
            self.r.step("would save the baseline next to the history")
            return None
        path = STATE_DIR / f"baseline-{utcnow().strftime('%Y%m%dT%H%M%SZ')}.json"
        save_baseline(checks, path)
        self.r.ok(f"baseline saved: {path}")
        return path

    def verify(self, baseline: Optional[Sequence[Check]] = None) -> VerifyResult:
        """Run every check and sort the failures by origin. With the baseline an upgrade or
        rollback took in Guards, a failure it did not cause is listed and does not fail it;
        without one (standalone verify, restart-bridges) every failure is of unknown origin."""
        rev, hermes_rev = self.versions_in_env()
        self.r.head(f"Verify — KINERARY_REV={rev} HERMES_REV={hermes_rev}")
        findings = self.collect_checks()
        result = classify(baseline, findings.checks, findings.bridge_of)
        caused, pre = {c.id for c in result.caused}, {c.id for c in result.preexisting}
        unknown, unverifiable = {c.id for c in result.unknown}, {c.id for c in result.unverifiable}
        for item in findings.items:
            if isinstance(item, str):
                self.r.note(item)
            elif item.ok:
                self.r.ok(item.text or item.id)
            else:
                text = item.text or f"{item.id}: {item.code}"
                if item.id in caused:
                    self.r.fail(text + "  [caused by this change]")
                elif item.id in unknown:
                    self.r.fail(text + "  [origin unknown: no baseline was taken]")
                elif item.id in pre:
                    self.r.note(text + "  [already failing before this upgrade — does not fail it]")
                elif item.id in unverifiable:
                    self.r.note(text + "  [not counted as a failure]")
                else:
                    self.r.fail(text)
        return result

    # ----------------------------------------------------------- notify --
    def operator_chat(self, private_chat: Optional[str]) -> Optional[str]:
        """The ops chat for INFORMATIONAL notices, or None to use the private chat.

        The same setting the control plane reads (CONTROL_PLANE_OPERATOR_CHAT_ID in
        vm.env, #649/#656), so there is one place to set it. Unset or empty is the
        behaviour from before the setting existed. A value equal to the super-admin
        chat is a mistake and is ignored, as the control plane ignores it; a value
        that is not a Telegram chat id is ignored too, but says so — a notice is
        never dropped, and the chat id is never written into the report."""
        try:
            value = self.vm_env().get(OPERATOR_CHAT_KEY, "").strip().strip("\"'").strip()
        except OSError:
            return None
        if not value:
            return None
        if not CHAT_ID_SHAPE.match(value):
            self.r.note(f"{OPERATOR_CHAT_KEY} in vm.env is not a Telegram chat id (a number; -100… for a group) — "
                        "release notices go to the private chat")
            return None
        if private_chat is not None and value == private_chat:
            self.r.note(f"{OPERATOR_CHAT_KEY} in vm.env is the same chat as the private one — "
                        "release notices go to the private chat")
            return None
        return value

    def notify(self, text: str, audience: str = "ops") -> bool:
        """Tell Dror through the trip bot. sendMessage only — never getUpdates,
        which belongs to the relay. The token stays in this process's memory.

        `audience` says where the notice goes:
          "ops"     informational: the operator chat when one is configured, else the
                    private chat; if the operator chat cannot be reached, the private
                    chat once, so the notice is not lost.
          "both"    a notice an operator must not miss (verify failed, a failed
                    request): the operator chat AND the private chat.
          "private" the private chat only, whatever is configured. For the message
                    that carries a one-time approval code: it must reach only the
                    person who approves, never a group other people or agents can
                    read (the same reason the control plane keeps its approval DM
                    on the super-admin chat, #656).
        True only when at least one send was delivered."""
        if audience not in ("ops", "both", "private"):
            raise ValueError(f"unknown notice audience: {audience}")
        private_chat: Optional[str] = None
        try:
            private_chat = (SECRETS_DIR / "telegram_super_admin_chat_id").read_text().strip()
        except OSError:
            pass
        ops = None if audience == "private" else self.operator_chat(private_chat)
        if self.dry_run:
            where = "his private chat" if ops is None else ("the operator chat and his private chat" if audience == "both"
                                                          else "the operator chat")
            self.r.step(f"would send Dror a Telegram message through the trip bot, to {where}")
            return True
        try:
            token = (SECRETS_DIR / "telegram_creds").read_text().strip()
        except OSError:
            return False
        if private_chat is None:
            return False
        if ops is None:
            return self._send(token, private_chat, text)
        delivered_ops = self._send(token, ops, text)
        if audience == "both":
            delivered_private = self._send(token, private_chat, text)
            if not delivered_ops:
                self.r.note("the operator chat did not take the notice; it went to the private chat")
            return delivered_ops or delivered_private
        if delivered_ops:
            return True
        self.r.note("the operator chat did not take the notice (is the bot in the group?); sending it to the private chat")
        return self._send(token, private_chat, text)

    @staticmethod
    def _send(token: str, chat: str, text: str) -> bool:
        try:
            data = urllib.parse.urlencode({"chat_id": chat, "text": text, "disable_web_page_preview": "true"}).encode()
            request = urllib.request.Request(f"https://api.telegram.org/bot{token}/sendMessage", data=data)
            with urllib.request.urlopen(request, timeout=15) as response:
                return json.loads(response.read().decode()).get("ok") is True
        except Exception:  # noqa: BLE001 - the error text could carry the URL, and with it the token
            return False


# --------------------------------------------------------------------------- #
# Commands
# --------------------------------------------------------------------------- #
def current_versions(cp: ControlPlane) -> Dict[str, str]:
    env = cp.vm_env()
    return {"KINERARY_REV": env.get("KINERARY_REV", ""), "HERMES_REV": env.get("HERMES_REV", ""),
            "full": cp.git("rev-parse", "HEAD", check=False)}


#: The text the worker's reconciler, scripts/teardown-trip.py and this tool all
#: pass to hashtext() to name ONE advisory lock. tests/scripts pins that the
#: three spell it identically.
GATEWAY_LOCK_TEXT = "control_plane.companion_gateways"


class GatewayLock:
    """Holds the companion-gateway advisory lock for the length of a release
    action that stops or starts gateways (upgrade, rollback, restart-bridges).

    The worker's reconciler takes the same lock for every sweep and skips the
    sweep when it is held, so it cannot start a gateway this tool just stopped,
    or stop one it is waiting for, halfway through an upgrade. The lock lives as
    long as one database SESSION, so a `psql` is kept open in the Postgres
    container with its stdin as the lease: closing the pipe ends the session
    and releases the lock, whatever happens to this process.

    If the lock cannot be had within WAIT_SECONDS something else (a sweep, a
    teardown, an operator pin) is mid-flight: the action is REFUSED, not run
    unguarded. If the DATABASE cannot be reached at all it is noted and the
    action goes on — a rollback must stay possible when the database is the
    thing that is broken, and with it down no reconciler can act either.
    `--restore-db` kills this session by design; the lock is gone by then and
    that is fine, the swap replaces the database it was held in."""

    WAIT_SECONDS = 120

    def __init__(self, cp: "ControlPlane") -> None:
        self.cp = cp
        self.proc: Optional["subprocess.Popen[bytes]"] = None

    def __enter__(self) -> "GatewayLock":
        cp = self.cp
        if cp.dry_run:
            cp.r.step("would hold the companion-gateway lock while this runs (the reconciler pauses)")
            return self
        argv = ["docker", "exec", "-i", PG_CONTAINER, "psql", "-U", DB_USER, "-d", DB_NAME, "-q", "-At",
                "-v", "ON_ERROR_STOP=1"]
        try:
            self.proc = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            assert self.proc.stdin is not None and self.proc.stdout is not None
            self.proc.stdin.write((f"SET lock_timeout = '{int(self.WAIT_SECONDS)}s';\n"
                                   f"SELECT pg_advisory_lock(hashtext('{GATEWAY_LOCK_TEXT}'));\n"
                                   "SELECT 'LOCKED';\n").encode())
            self.proc.stdin.flush()
            deadline = time.monotonic() + self.WAIT_SECONDS + 15
            # Unbuffered reads on the pipe's descriptor: select() on a descriptor
            # whose data a BufferedReader has already pulled in never fires, and
            # psql's blank line and 'LOCKED' can arrive in one chunk.
            fd, seen = self.proc.stdout.fileno(), b""
            while True:
                remaining = deadline - time.monotonic()
                ready = select.select([fd], [], [], remaining)[0] if remaining > 0 else []
                if not ready:
                    self._release()
                    raise Refused("the companion-gateway lock is held by something else (a reconcile sweep, a "
                                  "teardown or a pin): retry in a few minutes")
                chunk = os.read(fd, 4096)
                seen += chunk
                if b"LOCKED" in seen.split():
                    cp.r.ok("holding the companion-gateway lock: the reconciler pauses until this finishes")
                    return self
                if chunk == b"":
                    self.proc.wait(timeout=10)
                    err = (self.proc.stderr.read() if self.proc.stderr else b"").decode(errors="replace")
                    self._release()
                    if "lock timeout" in err:
                        raise Refused("the companion-gateway lock is held by something else (a reconcile sweep, a "
                                      "teardown or a pin): retry in a few minutes")
                    reason = err.strip().splitlines()[-1][:160] if err.strip() else "no reason given"
                    cp.r.note(f"could not take the companion-gateway lock ({reason}): continuing without it — "
                              "with the database unreachable no reconciler can act either")
                    return self
        except OSError as error:
            cp.r.note(f"could not take the companion-gateway lock ({type(error).__name__}): continuing without it")
            self.proc = None
            return self

    def _release(self) -> None:
        proc, self.proc = self.proc, None
        if proc is None:
            return
        try:
            if proc.stdin:
                proc.stdin.close()
            proc.wait(timeout=10)
        except (subprocess.TimeoutExpired, OSError):
            proc.kill()
        for stream in (proc.stdout, proc.stderr):
            if stream:
                stream.close()

    def __exit__(self, *exc: object) -> bool:
        self._release()
        return False


def holds_gateway_lock(fn):  # type: ignore[no-untyped-def]
    """Run a release action that moves gateways under the companion-gateway lock."""
    import functools

    @functools.wraps(fn)
    def wrapper(cp, *args, **kwargs):  # type: ignore[no-untyped-def]
        if not isinstance(cp, ControlPlane):
            return fn(cp, *args, **kwargs)
        with GatewayLock(cp):
            return fn(cp, *args, **kwargs)

    return wrapper


def cmd_status(cp: ControlPlane) -> int:
    r = cp.r
    versions = current_versions(cp)
    r.head("Running")
    r.ok(f"KINERARY_REV={versions['KINERARY_REV']}  HERMES_REV={versions['HERMES_REV']}  checkout {versions['full'][:7]} \"{cp.subject('HEAD')}\"")
    ready, body = cp.readyz()
    (r.ok if ready else r.fail)(f"readyz {'ready' if ready else body}")
    r.head("History (latest 5)")
    rows = read_history()
    for row in rows[-5:]:
        r.line(f"  {row['utc']}  {row['action']:<9} {row['from_rev']} → {row['to_rev']}  {row['result']}  {row['actor']}  {row['snapshot']}")
    if rows and rows[-1]["result"] == "switching":
        # Written before the switch and superseded when it ends: still there means
        # the run died mid-switch (killed, or the VM went down under it).
        r.note(f"the {rows[-1]['action']} of {rows[-1]['utc']} never finished — run `kinerary-cp-release verify`. "
               "If it was a --restore-db rollback, the database it replaced is the newest "
               f"{DB_NAME}_pre_rollback_* copy (`prune --dry-run` lists them) and nothing has been dropped.")
    r.head(f"Snapshots of VM {cp.vmid}")
    try:
        now = time.time()
        for name, snaptime, desc in cp.snapshot_list():
            age = (now - snaptime) / 86400
            if not name.startswith("pre-"):
                r.note(f"{name}  {age:.1f} days  {desc}  — made by hand: never pruned here, but it grows as the disk "
                       "changes and counts toward the pool's worst case; delete it when it is no longer needed")
            else:
                (r.note if age > SNAPSHOT_WARN_AGE_DAYS else r.ok)(f"{name}  {age:.1f} days  {desc}")
    except Refused as error:
        r.note(str(error))
    r.head("Storage")
    code, output = cp.proxmox("preflight")
    values, _, _ = parse_runner_output(output)
    for key, value in values.items():
        if key.startswith("pool."):
            r.ok(f"{key[5:]}: {value}")
    cp.guard_storage()
    pending = Requests(STATE_DIR / "requests").pending()
    r.head("Pending agent requests")
    if not pending:
        r.ok("none")
    for request in pending:
        r.note(f"{request['id']}: {' '.join(request['action'])} (expires {iso(dt.datetime.fromtimestamp(request['expires_at'], dt.timezone.utc))})")
    return 0


def cmd_plan(cp: ControlPlane, rev: str) -> int:
    r = cp.r
    cp.fetch()
    full, short = cp.resolve(rev)
    versions = current_versions(cp)
    r.head(f"Plan: {versions['KINERARY_REV']} → {short}")
    r.ok(f"target {short} \"{cp.subject(full)}\"")
    ahead = cp.git("rev-list", "--count", f"{versions['full']}..{full}", check=False)
    r.ok(f"{ahead or '?'} commit(s) ahead of the running checkout")
    applied = set(cp.applied_migrations())
    files = set(cp.migration_files(full))
    unknown = sorted(applied - files)
    if unknown:
        r.fail(f"the database has migrations {short} does not contain ({', '.join(unknown)}) — that is a downgrade, use rollback")
    verdict, details = classify_migrations(files - applied, cp.declaration_from([full]))
    cp.show_migration_verdict("New migrations", verdict, details)
    if details:
        (r.ok if verdict == "compatible" else r.note)(
            "a later rollback can keep the database" if verdict == "compatible"
            else "a later rollback will need --restore-db (or --keep-db after reading the reasons)")
    for tag in cp.kinerary_images(short, full):
        (r.ok if cp.image_exists(tag) else r.note)(f"{tag} {'present' if cp.image_exists(tag) else 'will be built'}")
    cp.guard_web(full)
    cp.guard_whatsapp(full)
    if cp.release_snapshot_enabled():
        r.ok("snapshot: on")
    else:
        r.note(SNAPSHOT_OFF_TEXT)
    return 1 if r.failures else 0


@holds_gateway_lock
def cmd_upgrade(cp: ControlPlane, rev: str, hermes_rev: Optional[str], force_live: bool) -> int:
    r = cp.r
    r.head("1/5 Prepare" + ("  [DRY RUN — nothing will change]" if cp.dry_run else ""))
    # Read first: an unrecognised value refuses before anything is fetched, built or changed.
    snapshot_on = cp.release_snapshot_enabled()
    if snapshot_on:
        r.fact("snapshot", "on")
    else:
        r.note(f"{SNAPSHOT_OFF_TEXT} - no Proxmox snapshot of VM {cp.vmid} will be taken, and the disk worst-case "
               "check is skipped. The way back is rollback (--keep-db, or --restore-db from the pre-upgrade dump), "
               "not a whole-VM restore.")
        r.fact("snapshot", f"off ({SNAPSHOT_SETTING})")
    cp.fetch()
    full, short = cp.resolve(rev)
    versions = current_versions(cp)
    previous = {**versions}
    if short == versions["KINERARY_REV"] and (not hermes_rev or hermes_rev == versions["HERMES_REV"]):
        r.ok(f"already running {short}")
        return 0
    r.ok(f"{versions['KINERARY_REV']} → {short} \"{cp.subject(full)}\"")
    r.fact("target", f"{versions['KINERARY_REV']} -> {short} \"{cp.subject(full)}\"")
    cp.guard_checkout_clean()
    applied = set(cp.applied_migrations())
    files = set(cp.migration_files(full))
    unknown = sorted(applied - files)
    if unknown:
        r.fail(f"the database has migrations {short} lacks ({', '.join(unknown)}) — refusing a downgrade; use rollback")
    verdict, details = classify_migrations(files - applied, cp.declaration_from([full]))
    cp.show_migration_verdict("New migrations", verdict, details)
    r.fact("rollback", "code-only rollback keeps the database" if verdict == "compatible" else "rollback would need --restore-db")
    hermes_changes = bool(hermes_rev) and hermes_rev != versions["HERMES_REV"]
    if hermes_changes:
        tag = f"kinerary-cp/hermes:{hermes_rev}"
        (r.ok if cp.image_exists(tag) else r.fail)(f"{tag} {'present' if cp.image_exists(tag) else 'missing — build it first (runbook: Hermes)'}")
    cp.validate_compose(full)
    cp.guard_web(full)
    cp.guard_whatsapp(full)
    cp.guard_storage(extra_bytes=cp.db_size_bytes() + (2 * 1024 ** 3))
    cp.refuse_if_failed("nothing was changed")
    cp.build_images(full, short)

    r.head("2/5 Guards")
    cp.guard_jobs()
    cp.guard_interview(force_live)
    # The same checks verify will run after the switch, taken now: whatever already fails is
    # then told apart from what this upgrade breaks. Read-only, and it cannot fail the guards.
    baseline_path = cp.take_baseline("upgrade")
    doomed_snapshots: List[str] = []
    if snapshot_on:
        doomed_snapshots = snapshots_to_prune(cp.snapshot_list(), time.time(), keep_newest=1, max_age_days=None)
        if doomed_snapshots:
            r.ok(f"will delete older release snapshot(s) before taking a new one: {', '.join(doomed_snapshots)}")
        code, output = cp.proxmox("preflight", ignore_snapshots=doomed_snapshots)
        cp.show_runner(output)
        if code != 0 and not parse_runner_output(output)[1]:
            r.fail(f"could not run the snapshot preflight on the Proxmox host: {output.strip()[-200:]}")
    else:
        # Not a pass: the host's preflight (VM state, tasks, freeze, pool and the worst case a snapshot could
        # grow to) is not run at all, so nothing below can read as if it had been checked.
        r.note(f"{SNAPSHOT_OFF_TEXT}: the Proxmox preflight and its disk worst-case check are skipped")
    cp.refuse_if_failed("nothing was changed")

    r.head("3/5 Safety point (no downtime)")
    for name in doomed_snapshots:
        cp.delete_snapshot(name)
    backup = cp.take_backup(f"{versions['KINERARY_REV']}-to-{short}", include_hermes=hermes_changes)
    snapshot = f"pre-{short}-{utcnow().strftime('%Y%m%d%H%M')}" if snapshot_on else SNAPSHOT_OFF_RECORD
    if not snapshot_on:
        r.step(f"{SNAPSHOT_OFF_TEXT}: no snapshot taken. The pre-upgrade dump above is the way back for the database.")
    elif cp.dry_run:
        r.step(f"would snapshot VM {cp.vmid} as {snapshot} on the Proxmox host: --vmstate 0, 120 s limit, "
               f"host-side thaw/unlock/cleanup if it stalls; a thin volume in the VM's own pool, nothing on NFS")
    else:
        r.step(f"snapshot VM {cp.vmid} as {snapshot} (the guest's filesystems freeze for a moment)")
        code, output = cp.proxmox("create", snapshot, f"{versions['KINERARY_REV']} -> {short}", timeout=420)
        cp.show_runner(output, only_failures=True)
        if code != 0:
            append_history({"utc": iso(utcnow()), "action": "upgrade", "from_rev": versions["KINERARY_REV"], "to_rev": short,
                            "hermes_from": versions["HERMES_REV"], "hermes_to": hermes_rev or versions["HERMES_REV"],
                            "backup_dir": str(backup), "verdict": verdict, "result": "snapshot-failed", "actor": cp.actor})
            raise Refused(f"snapshot failed — nothing was switched; the dump is kept at {backup}")
        r.ok(f"snapshot {snapshot} taken")

    r.head("4/5 Switch")
    record = {"action": "upgrade", "from_rev": versions["KINERARY_REV"], "to_rev": short,
              "hermes_from": versions["HERMES_REV"], "hermes_to": hermes_rev if hermes_changes else versions["HERMES_REV"],
              "snapshot": snapshot, "backup_dir": str(backup), "verdict": verdict, "actor": cp.actor,
              "baseline": str(baseline_path or "")}
    if not cp.dry_run:
        # Before anything switches: if this process dies mid-switch, the way back
        # (from_rev, dump, snapshot) is already on record.
        append_history({**record, "utc": iso(utcnow()), "result": "switching"})
    try:
        cp.switch_to(full, short, hermes_rev if hermes_changes else None, previous, restart_hermes=hermes_changes)
    except MigrateFailed:
        if not cp.dry_run:
            append_history({**record, "utc": iso(utcnow()), "result": "migrate-failed"})
            r.line(f"The way back from any migrations that committed: kinerary-cp-release rollback --restore-db")
        raise
    except Refused:
        if not cp.dry_run:
            append_history({**record, "utc": iso(utcnow()), "result": "switch-failed"})
            r.line(f"Switched to {short} but a service did not come up. The way back: kinerary-cp-release rollback"
                   + ("" if verdict == "compatible" else " --restore-db"))
        raise

    r.head("5/5 Verify")
    if cp.dry_run:
        r.step("would verify: readyz, migrations, image tags, relay bot + polling + no 409, the document store's marker inside the relay and the worker, every running gateway's tools "
               "(against its own config.yaml, from lines newer than its restart), Hermes credentials, every live trip's "
               "companion and trip-mcp bridge (/health)"
               + (", the portal's /v1 proxy and the runtime gateway" if cp.web_enabled() else "")
               + (", the WhatsApp bridge's /health (state only; its answer's number is never shown) and the relay's WhatsApp lines — "
                  "problems there are warnings, never a failed release" if cp.whatsapp_enabled() else ""))
        r.line()
        r.line(f"Dry run complete: {r.failures} problem(s). Nothing was changed.")
        return 1 if r.failures else 0
    result = cp.verify(cp.baseline)
    ok = result.ok
    append_history({**record, "utc": iso(utcnow()), "result": "ok" if ok else "verify-failed"})
    back = "kinerary-cp-release rollback" + ("" if verdict == "compatible" else " --restore-db")
    already = preexisting_summary(result)
    if ok:
        install_tool_files(cp, quiet=True)
        prune_after_upgrade(cp)
        r.line(); r.line(f"Upgraded to {short}. The way back: {back}")
        if already:
            r.note(already)
        cp.notify(f"Kinerary control plane upgraded {versions['KINERARY_REV']} -> {short} ({cp.actor}). Verify passed.\nWay back: {back}"
                  + (f"\n{already}" if already else ""))
        return 0
    r.line(); r.line(f"Upgraded to {short}, but verify FAILED. To go back: {back}")
    cp.notify(f"Kinerary control plane upgraded {versions['KINERARY_REV']} -> {short} ({cp.actor}) but VERIFY FAILED.\n"
              f"Failing: {', '.join(f'{c.id} ({c.code})' for c in result.caused[:10] + result.unknown[:10])}\nTo go back: {back}"
              + (f"\n{already}" if already else ""), audience="both")  # the one notice not to miss: ops chat AND private
    return 2


@holds_gateway_lock
def cmd_rollback(cp: ControlPlane, to: Optional[str], restore_db: bool, keep_db: bool, restore_hermes: bool, force_live: bool) -> int:
    r = cp.r
    r.head("1/5 Target" + ("  [DRY RUN — nothing will change]" if cp.dry_run else ""))
    rows = read_history()
    versions = current_versions(cp)
    upgrade = recovery_point(rows, versions["KINERARY_REV"], to=to)
    if to:
        known = {row["from_rev"] for row in rows} | {row["to_rev"] for row in rows}
        target_short = next((k for k in known if k and (k.startswith(to) or to.startswith(k))), None)
        if not target_short:
            raise Refused(f"{to} is not a version this VM has run (see: kinerary-cp-release history)")
    else:
        if not upgrade:
            raise Refused("no recorded upgrade describes what is running now — name the version: rollback --to <rev>")
        target_short = upgrade["from_rev"]
        if upgrade["result"] != "ok":
            r.note(f"recovering from an upgrade that ended '{upgrade['result']}' ({upgrade['utc']})")
    full = cp.git("rev-parse", "--verify", f"{target_short}^{{commit}}")
    short = full[:7]
    hermes_target = upgrade["hermes_from"] if upgrade and upgrade.get("hermes_from") else versions["HERMES_REV"]
    hermes_changes = hermes_target != versions["HERMES_REV"]
    r.ok(f"{versions['KINERARY_REV']} → {short} \"{cp.subject(full)}\"" + (f", Hermes {versions['HERMES_REV']} → {hermes_target}" if hermes_changes else ""))
    r.fact("target", f"{versions['KINERARY_REV']} -> {short} \"{cp.subject(full)}\"")
    required, build_bridge = cp.rollback_image_plan(short, full)
    for tag in build_bridge:
        r.note(f"{tag} not built — it will be built from {short} before the switch (WhatsApp is on in vm.env)")
    for tag in required:
        (r.ok if cp.image_exists(tag) else r.fail)(f"{tag} {'present' if cp.image_exists(tag) else 'MISSING — pruned? rebuild it or pick another target'}")
    if hermes_changes:
        (r.ok if cp.image_exists(f"kinerary-cp/hermes:{hermes_target}") else r.fail)(f"kinerary-cp/hermes:{hermes_target}")

    if upgrade and upgrade.get("snapshot") == SNAPSHOT_OFF_RECORD:
        r.note(f"the upgrade being undone was made with {SNAPSHOT_OFF_TEXT}: there is no whole-VM snapshot for it "
               "(vm-restore-snapshot.sh has nothing to restore). This rollback is unaffected: --keep-db keeps the "
               "database as it is, and --restore-db uses the pre-upgrade dump, not a snapshot.")
    r.head("2/5 What happens to the database")
    applied = set(cp.applied_migrations())
    files = set(cp.migration_files(full))
    newer = applied - files
    verdict, details = classify_migrations(newer, cp.declaration_from(["HEAD"] + [row["to_rev"] for row in reversed(rows)]))
    cp.show_migration_verdict("Migrations newer than the target", verdict, details)
    dump_dir = Path(upgrade["backup_dir"]) if upgrade and upgrade.get("backup_dir") else None
    if restore_db:
        if not dump_dir or not (dump_dir / "db.dump").exists():
            r.fail("no pre-upgrade dump recorded for this version change — --restore-db is not possible")
        else:
            since = (dump_dir / "taken_at").read_text().strip() if (dump_dir / "taken_at").exists() else upgrade["utc"]
            r.ok(f"will restore {dump_dir}/db.dump, taken {since}")
            built = cp.psql(f"SELECT string_agg(slug || ' (' || lifecycle_state || ')', ', ') FROM control_plane.trips "
                            f"WHERE updated_at > '{since}' AND lifecycle_state IN {BUILT_STATES}")
            jobs = cp.psql(f"SELECT count(*) FROM control_plane.jobs WHERE created_at > '{since}'")
            profiles_then = set((dump_dir / "profiles.txt").read_text().split()) if (dump_dir / "profiles.txt").exists() else set()
            profiles_now = {p.name for p in (HERMES_DATA / "profiles").iterdir() if p.is_dir()} if (HERMES_DATA / "profiles").exists() else set()
            new_profiles = sorted(profiles_now - profiles_then) if profiles_then else []
            if built or jobs != "0" or new_profiles:
                r.fail("refused: trips were built since the dump — their container, DNS, proxy host and companion would outlive a "
                       f"database that no longer knows them. Built: {built or 'none'}; jobs since: {jobs}; new profiles: "
                       f"{', '.join(new_profiles) or 'none'}. Tear those trips down first, or roll back without --restore-db.")
            lost = []
            for table in ("trips", "intake_sessions", "intake_versions", "telegram_chat_bindings", "jobs"):
                count = cp.psql(f"SELECT count(*) FROM control_plane.{table} WHERE created_at > '{since}'", check=False)
                if count and count != "0":
                    lost.append(f"{count} {table}")
            (r.note if lost else r.ok)("rows created since the dump that the restore discards: " + (", ".join(lost) or "none"))
    elif newer and verdict != "compatible":
        if keep_db:
            r.note("keeping the newer database although a migration is not declared compatible (--keep-db): read the reasons above")
        else:
            r.fail("a newer migration is not declared compatible — choose --restore-db, or --keep-db after reading the reasons above")
    else:
        r.ok("keeping the database as it is — every newer migration is declared compatible" if newer else "no newer migrations — keeping the database")
    newest = cp.psql("SELECT source_revision FROM control_plane.releases WHERE status='available' ORDER BY created_at DESC LIMIT 1", check=False)
    if newest and cp.sh.read(cp.git_argv("merge-base", "--is-ancestor", newest, full)).returncode != 0:
        r.note(f"the newest available site release ({newest[:7]}) is newer than {short}: trips provisioned after this rollback "
               "pair this older worker with newer site code")
    if restore_hermes and not (hermes_changes and dump_dir and (dump_dir / "hermes-data.tar.gz").exists()):
        r.fail("--restore-hermes needs an upgrade that changed HERMES_REV and a hermes-data backup")

    r.head("3/5 Guards")
    cp.guard_jobs()
    cp.guard_interview(force_live)
    cp.guard_whatsapp(full, rollback=True)
    baseline_path = cp.take_baseline("rollback")
    cp.guard_storage(extra_bytes=cp.db_size_bytes())
    cp.refuse_if_failed("nothing was changed")
    if build_bridge:
        try:
            cp.build_images(full, short, only=build_bridge)
        except Refused as error:
            # A bridge that cannot be built must not hold Telegram's rollback hostage: it is left out of this
            # switch and verify says so.
            r.note(f"WARNING: the WhatsApp bridge image for {short} could not be built, WhatsApp stays down: {error}")

    r.head("4/5 Switch")
    pre_label = f"{versions['KINERARY_REV']}-before-rollback-to-{short}"
    record = {"action": "rollback", "from_rev": versions["KINERARY_REV"], "to_rev": short,
              "hermes_from": versions["HERMES_REV"], "hermes_to": hermes_target, "backup_dir": str(dump_dir or ""),
              "verdict": "restore-db" if restore_db else ("keep-db" if newer else "no-newer-migrations"), "actor": cp.actor,
              "baseline": str(baseline_path or "")}
    if not cp.dry_run:
        # Before anything changes: a run that dies mid-rollback still leaves a row.
        append_history({**record, "utc": iso(utcnow()), "result": "switching"})
    undo = prepare_rollback(cp, restore_db=restore_db, dump_dir=dump_dir, pre_label=pre_label,
                            restore_hermes=restore_hermes, hermes_changes=hermes_changes)
    previous = {**versions}
    hermes_rev = hermes_target if hermes_changes else None
    result = "switch-failed"

    def undone() -> None:
        nonlocal result
        result = "undone"

    try:
        switch_with_undo(cp, undo, lambda: cp.switch_code(full, short, hermes_rev, previous),
                         lambda: cp.start_switched(hermes_rev, restart_hermes=hermes_changes or restore_hermes),
                         on_undone=undone)
    except BaseException:
        if not cp.dry_run:
            append_history({**record, "utc": iso(utcnow()), "result": result})
        raise

    r.head("5/5 Verify")
    if cp.dry_run:
        r.step("would verify: readyz, migrations, image tags, relay, the document store's marker in the relay and the worker, every running gateway's tools, Hermes credentials, live trips and their bridges"
               + (", the portal's /v1 proxy and the runtime gateway" if cp.web_enabled() else "")
               + (", the WhatsApp bridge's /health (state only) and the relay's WhatsApp lines — warnings only" if cp.whatsapp_enabled() else ""))
        r.line(); r.line(f"Dry run complete: {r.failures} problem(s). Nothing was changed.")
        return 1 if r.failures else 0
    result = cp.verify(cp.baseline)
    ok = result.ok
    append_history({**record, "utc": iso(utcnow()), "result": "ok" if ok else "verify-failed"})
    already = preexisting_summary(result)
    cp.notify(f"Kinerary control plane rolled back {versions['KINERARY_REV']} -> {short} ({cp.actor})"
              f"{' with the database restored' if restore_db else ''}. Verify {'passed' if ok else 'FAILED'}."
              + (f"\n{already}" if already else ""), audience="ops" if ok else "both")
    return 0 if ok else 2


def restore_database_for_rollback(cp: ControlPlane, dump_dir: Path, pre_label: str) -> Swap:
    """--restore-db without ever betting the live database on the restore.

    1. Restore the dump into a new database and prove it matches (services up).
    2. Stop the database's clients.
    3. Back the live database up, now that nothing writes to it — the exact
       state the rollback discards, itself proven restorable.
    4. Swap the restored copy in; the replaced database is kept aside.
    If 2-4 fail, the copy is dropped and the clients come back on the untouched
    database. Nothing is switched until this returns, and what it returns is what
    undoes the swap if the switch then fails.
    """
    stamp = utcnow().strftime("%Y%m%dt%H%M%Sz")
    scratch = cp.prepare_restored_database(dump_dir, stamp)
    try:
        cp.stop_database_clients()
        cp.take_backup(pre_label, include_hermes=False)
        return cp.swap_in_database(scratch, stamp)
    except BaseException as failure:
        # Whatever stopped it — a refusal, a pg_dump past its timeout, a full
        # disk, Ctrl-C — the clients this stopped come back before the failure
        # goes any further, and nothing in the cleanup may keep them down.
        try:
            cp.drop_database(scratch)
        except BaseException as error:  # noqa: BLE001 - Ctrl-C included: a leftover copy is prune's job, the services are not
            cp.r.note(f"could not drop {scratch} ({type(error).__name__}: {error}); "
                      "`kinerary-cp-release prune` removes it")
        try:
            cp.start_database_clients()
        except BaseException as error:  # noqa: BLE001 - Ctrl-C included: stopped services must be reported, never silently left
            restart = shlex.join(cp.compose("up", "-d", "--wait", "api", "worker", "interview-mcp", "companion-mcp"))
            raise Refused(f"--restore-db failed ({type(failure).__name__}: {failure}), and the services it had stopped "
                          f"could not be started again ({type(error).__name__}: {error}). The bot and signups are "
                          f"STOPPED on the untouched database. Start them: {restart} && "
                          f"{DEPLOYMENT_DIR / 'vm-relay-restart.sh'} --force-live") from failure
        raise


def switch_with_undo(cp: ControlPlane, undo: Sequence[Undo], switch_code: Callable[[], None],
                     start_services: Callable[[], None], *, on_undone: Optional[Callable[[], None]] = None) -> None:
    """Switch to the target, with one point of no return: the moment its services start.

    Before it, everything this rollback already changed is put back — each entry
    in `undo`, newest first — and the previous version comes back up on it. The
    database loses nothing (its clients have been stopped since the pre-rollback
    backup) and neither does hermes-data (Hermes has been stopped since it was
    moved aside). After the services start, the target is running: an older
    database or profile directory underneath it would strand it, so that failure
    rolls forward (`verify`, then `rollback`).
    """
    try:
        switch_code()
    except BaseException as failure:
        if not undo:  # nothing had been changed yet
            raise
        run_undo(cp, undo, failure,
                 "the rollback was undone: the version, the database and Hermes from before it are back, "
                 "and nothing was lost")
        if on_undone:
            on_undone()
        raise
    start_services()


def run_undo(cp: ControlPlane, undo: Sequence[Undo], failure: BaseException, note: str) -> None:
    """Put back everything in the journal, newest first.

    Every entry is attempted even after one fails, because they are independent
    and each one left undone is production left broken; the problems are then
    reported together, each with the commands to finish it by hand.

    That includes Ctrl-C. Everywhere else in a rollback an interrupt is a
    recoverable failure, and someone pressing it wants out of the ROLLBACK, not
    out of putting production back — so it is recorded like any other failure
    and the remaining entries still run.
    """
    problems = []
    for entry in reversed(list(undo)):
        try:
            entry.put_back()
        except BaseException as error:  # noqa: BLE001 - Ctrl-C too: collected, not raised, so the rest still run
            problems.append(f"{entry.what} ({type(error).__name__}: {error}) — by hand: {entry.by_hand}")
    if problems:
        raise Refused(f"the rollback failed ({type(failure).__name__}: {failure}) and undoing it did not finish: "
                      + "; ".join(problems)) from failure
    cp.r.note(note)


def database_undo(cp: ControlPlane, swap: Swap) -> Undo:
    def put_back() -> None:
        cp.undo_swap(swap)
        cp.start_database_clients()

    restart = shlex.join(cp.compose("up", "-d", "--wait", "api", "worker", "interview-mcp", "companion-mcp"))
    return Undo("the database", put_back,
                f'on {PG_CONTAINER}: ALTER DATABASE "{DB_NAME}" RENAME TO "{DB_NAME}_restore_failed_{swap.stamp}"; '
                f'ALTER DATABASE "{swap.aside}" RENAME TO "{DB_NAME}"; '
                f'ALTER DATABASE "{DB_NAME}" ALLOW_CONNECTIONS true — then {restart} '
                f"&& {DEPLOYMENT_DIR / 'vm-relay-restart.sh'} --force-live")


def hermes_undo(cp: ControlPlane, aside: Path) -> Undo:
    return Undo("Hermes's data", lambda: undo_hermes_data(cp, aside),
                f"rm -rf {HERMES_DATA} && mv {aside} {HERMES_DATA} && "
                + shlex.join(cp.compose("up", "-d", "--wait", "hermes")))


def prepare_rollback(cp: ControlPlane, *, restore_db: bool, dump_dir: Optional[Path], pre_label: str,
                     restore_hermes: bool, hermes_changes: bool) -> List[Undo]:
    """Everything a rollback changes before it switches anything, and how to put
    each of them back. Returned newest last, which is the order they are undone
    in reverse."""
    undo: List[Undo] = []
    try:
        if restore_db and dump_dir:
            undo.append(database_undo(cp, restore_database_for_rollback(cp, dump_dir, pre_label)))
        else:
            cp.take_backup(pre_label, include_hermes=False)
        if restore_hermes and dump_dir and hermes_changes:
            # Registered BEFORE anything moves: from the `docker stop` onwards
            # Hermes is down, and every path out of here has to bring it back.
            aside = HERMES_DATA.with_name(f"{HERMES_DATA.name}.before-rollback-{utcnow().strftime('%Y%m%dT%H%M%SZ')}")
            undo.append(hermes_undo(cp, aside))
            restore_hermes_data(cp, dump_dir, aside)
    except BaseException as failure:
        # A step that fails here is no different from one that fails during the
        # switch: what this already changed goes back before the failure is
        # reported. The database is swapped and its clients stopped before
        # hermes-data is touched, so a tar that fails must not escape past it.
        if undo:
            run_undo(cp, undo, failure, "nothing was switched, and what this rollback had already changed is back")
        raise
    return undo


def restore_hermes_data(cp: ControlPlane, dump_dir: Path, aside: Path) -> None:
    """hermes-data from the upgrade's backup, keeping the CURRENT auth.json (refresh
    tokens are single-use).

    Hermes stops here and stays down until something starts it again, and the
    live directory is kept at `aside`. Putting either back is `undo_hermes_data`,
    which the caller registers before calling this — a failure in the middle of
    it is recovered the same way as a failure after it.
    """
    cp.sh.act(["docker", "stop", HERMES_CONTAINER], describe="docker stop hermes")
    cp.sh.act(["mv", str(HERMES_DATA), str(aside)], describe=f"keep current hermes-data at {aside}")
    cp.sh.act(["install", "-d", "-o", "10000", "-g", "10000", "-m", "0700", str(HERMES_DATA)], describe=f"recreate {HERMES_DATA}")
    cp.sh.act(["tar", "-C", str(HERMES_DATA), "-xzf", str(dump_dir / "hermes-data.tar.gz")], describe="restore hermes-data from the upgrade's backup")
    cp.sh.act(["cp", "-p", str(aside / "auth.json"), str(HERMES_DATA / "auth.json")],
              describe="carry the CURRENT auth.json across (refresh tokens are single-use)")
    cp.sh.act(["chown", "-R", "10000:10000", str(HERMES_DATA)], describe="chown hermes-data to the hermes uid")


def undo_hermes_data(cp: ControlPlane, aside: Path) -> None:
    """Put back the hermes-data a rollback replaced, and start Hermes on it.

    Nothing is lost: Hermes has been stopped since the directory was moved aside,
    so the copy kept there is the live one, and what this removes came out of a
    backup that is still on disk."""
    if not cp.dry_run and not aside.is_dir():
        # Nothing was moved (or it is already back): the live directory is what
        # it was, and all Hermes needs is to be started again.
        if not HERMES_DATA.is_dir():
            raise Refused(f"neither {HERMES_DATA} nor {aside} is there — Hermes cannot be started on a profile "
                          "directory that is gone; restore it from the rollback's hermes-data.tar.gz")
    else:
        cp.sh.act(["rm", "-rf", str(HERMES_DATA)], describe="remove the hermes-data this rollback restored")
        cp.sh.act(["mv", str(aside), str(HERMES_DATA)], describe=f"put {aside.name} back as {HERMES_DATA.name}")
    cp.sh.act(cp.compose("up", "-d", "--wait", "hermes"),
              describe="compose up -d hermes  (companions and site AI features come back)", timeout=900)


@holds_gateway_lock
def cmd_restart_bridges(cp: ControlPlane) -> int:
    r = cp.r
    r.head("Restart trip-mcp bridges and their companions" + ("  [DRY RUN]" if cp.dry_run else ""))
    trips = cp.live_companions()
    if not trips:
        r.ok("no live trip has a companion")
    shared_routes, _port, problem = shared_bridge_of(cp.vm_env())
    if problem:
        r.note(problem)
    for slug, profile in trips:
        trip_dir = DEPLOY_ROOT / "trips" / slug
        if shared_routes is not None and (shared_routes / f"{slug}.json").is_file():
            # Its old per-trip bridge, if one is still described beside the trip, is NOT started again.
            r.note(f"{slug}: on the shared trip-mcp bridge (its own service); restarting only its companion")
        elif not (trip_dir / "mcp" / ".env").exists():
            r.note(f"{slug}: no bridge configured")
            continue
        else:
            cp.sh.act(["sudo", "-u", "hermes", "-H", "env", f"REPO_ROOT={REPO}", f"KINERARY_DEPLOY_ROOT={DEPLOY_ROOT}",
                       str(DEPLOY_ROOT / "setup-mcp.sh"), "--restart-only", "--trip-dir", str(trip_dir)],
                      describe=f"{slug}: setup-mcp.sh --restart-only", timeout=180, check=False)
        # Where the log stands before the gateway goes, so verify asks for a registration written after it.
        cp.gateway_offsets[profile] = len(log_lines(cp.agent_log(profile)))
        cp.gateway_restarted.add(profile)
        cp.sh.act(["sudo", "-u", "hermes", "-H", "hermes", "-p", profile, "gateway", "stop"], describe=f"{profile}: gateway stop",
                  timeout=120, check=False)
        cp.sh.act(["sudo", "-u", "hermes", "-H", "hermes", "-p", profile, "gateway", "start"], describe=f"{profile}: gateway start",
                  timeout=120, check=False)
    if not cp.dry_run:
        time.sleep(20)
        cp.wait_for_registrations(sorted(cp.gateway_restarted))
        cp.verify()
    return 1 if r.failures else 0


def prune_after_upgrade(cp: ControlPlane) -> None:
    try:
        doomed = backups_to_prune(cp.backup_dirs(), keep=BACKUP_KEEP, max_total_bytes=BACKUP_MAX_TOTAL_GB * 1024 ** 3)
        for name in doomed:
            cp.sh.act(["rm", "-rf", str(BACKUP_DIR / name)], describe=f"remove old backup {name}")
    except Refused as error:
        cp.r.note(f"backup pruning skipped: {error}")


def cmd_prune(cp: ControlPlane) -> int:
    r = cp.r
    r.head("Prune" + ("  [DRY RUN — nothing will change]" if cp.dry_run else ""))
    now = time.time()
    try:
        snapshots = cp.snapshot_list()
        doomed = snapshots_to_prune(snapshots, now, keep_newest=2, max_age_days=SNAPSHOT_MAX_AGE_DAYS)
        releases = [s for s in snapshots if s[0].startswith("pre-")]
        r.ok(f"{len(releases)} release snapshot(s); removing {len(doomed)} (older than {SNAPSHOT_MAX_AGE_DAYS} days or beyond 2; never the newest)")
        for name in doomed:
            cp.delete_snapshot(name)
    except Refused as error:
        r.fail(str(error))
    backups = cp.backup_dirs()
    doomed_backups = backups_to_prune(backups, keep=BACKUP_KEEP, max_total_bytes=BACKUP_MAX_TOTAL_GB * 1024 ** 3)
    r.ok(f"{len(backups)} backup dir(s); removing {len(doomed_backups)}")
    for name in doomed_backups:
        cp.sh.act(["rm", "-rf", str(BACKUP_DIR / name)], describe=f"remove backup {name}")
    rows = read_history()
    keep = {cp.vm_env().get("KINERARY_REV", "")}
    for row in rows[-IMAGE_KEEP_HISTORY_ROWS:]:
        keep |= {row["from_rev"], row["to_rev"]}
    tags = cp.sh.text(["docker", "images", "--format", "{{.Repository}}:{{.Tag}}"]).split()
    try:
        trip_site_protected: Optional[set] = cp.trip_site_protected_digests()
    except Refused as error:
        # Not knowing which images a trip's current or previous release names is not "none": prune none of them.
        trip_site_protected = None
        r.note(f"trip-site images not pruned: {error}")
    doomed_images = images_to_prune(tags, keep, trip_site_protected)
    r.ok(f"keeping images for {', '.join(sorted(k for k in keep if k))}; removing {len(doomed_images)} image tag(s)")
    for tag in doomed_images:
        cp.sh.act(["docker", "image", "rm", tag], describe=f"docker image rm {tag}", check=False)
    help_text = cp.sh.text(["docker", "builder", "prune", "--help"])
    flag = "--keep-storage" if "--keep-storage" in help_text else "--max-used-space"
    cp.sh.act(["docker", "builder", "prune", "-f", flag, BUILD_CACHE_KEEP], describe=f"docker builder prune {flag} {BUILD_CACHE_KEEP}", check=False)
    cp.sh.act(cp.git_argv("worktree", "prune"), describe="git worktree prune", check=False)
    try:
        names = cp.psql("SELECT datname FROM pg_database ORDER BY 1", db="postgres").splitlines()
        doomed_databases = databases_to_prune(names)
        r.ok(f"removing {len(doomed_databases)} database copies (scratch restores, and replaced databases beyond the newest)")
        for name in doomed_databases:
            if cp.dry_run:
                r.step(f"would drop database {name}")
            else:
                cp.drop_database(name)
                r.step(f"dropped database {name}")
    except Refused as error:
        r.fail(f"could not prune database copies: {error}")
    for path in (STATE_DIR / "requests").glob("r-*.json") if (STATE_DIR / "requests").exists() else []:
        if now - path.stat().st_mtime > 7 * 86400:
            cp.sh.act(["rm", "-f", str(path)], describe=f"remove old request {path.name}")
    return 1 if r.failures else 0


def trip_container_client_module():
    """scripts/trip_container_client.py of THIS checkout, loaded by path: the one client of the trip-container host
    (the worker's own, over ssh to this host's loopback), shared with the lifecycle scripts. Standard library only; this
    tool is installed outside the checkout and must not grow a second copy of it."""
    import importlib.util
    if "trip_container_client" in sys.modules:
        return sys.modules["trip_container_client"]
    path = REPO / "scripts" / "trip_container_client.py"
    if not path.is_file():
        raise Refused(f"{path} is not in this checkout: cannot ask the trip-container host")
    spec = importlib.util.spec_from_file_location("trip_container_client", path)
    module = importlib.util.module_from_spec(spec)          # type: ignore[arg-type]
    sys.modules["trip_container_client"] = module
    spec.loader.exec_module(module)                         # type: ignore[union-attr]
    return module


def release_source_module():
    """control_plane_worker/release_source.py of THIS checkout, loaded by path: the one implementation of
    "this tree at that revision hashes to the release's digest" (both seals), standard library only. This tool is
    installed outside the checkout and must not grow a second copy of it."""
    import importlib.util
    path = REPO / "control-plane" / "worker" / "control_plane_worker" / "release_source.py"
    if not path.is_file():
        raise Refused(f"{path} is not in this checkout: cannot verify a release tree")
    spec = importlib.util.spec_from_file_location("kinerary_release_source", path)
    module = importlib.util.module_from_spec(spec)          # type: ignore[arg-type]
    spec.loader.exec_module(module)                         # type: ignore[union-attr]
    return module


def cmd_trip_image(cp: ControlPlane, target: str, rebuild: bool) -> int:
    """Build the image a `vm-container` trip runs: `trip-site:<release digest>`, from the release's own sealed tree.

    The trip-container host never builds (a request naming an image it lacks is refused), so this is the step
    between promoting a release and provisioning a container trip on it; a provision that finds no image stops
    with this command's name in its error and retries once it exists. The release's tree is checked out at its
    source revision and must hash to the digest the release recorded, as the worker verifies it, before docker
    sees it. An image that exists is left alone (the tag is the release's identity); --rebuild builds over it,
    which is what a change to the image's own files (trip-site.Dockerfile, its entrypoint, its nginx config)
    needs, since those are not in the digest. A running container keeps its old image until its next `deploy`."""
    r = cp.r
    r.head("Trip site image" + ("  [DRY RUN — nothing will be built]" if cp.dry_run else ""))
    release_id, revision, digest = cp.release_row(target)
    tag = trip_site_tag(digest)
    r.fact("release", f"{release_id} at {revision[:12]}")
    r.fact("image", tag)
    if not rebuild and cp.image_exists(tag):
        r.ok(f"{tag} already built (--rebuild builds over it)")
        return 0
    if cp.dry_run:
        r.step(f"would check out {revision[:12]} from {REPO}, verify it hashes to {digest}, and build {tag}")
        return 0
    module = release_source_module()
    try:
        tree = Path(module.materialize_release_source(str(REPO), revision, digest))
    except module.ReleaseSourceError as error:
        raise Refused(f"cannot build {tag}: {error} ({getattr(error, 'safe_error_code', 'unknown')})")
    try:
        cp.build_trip_site_image(digest, tree, force=rebuild)
    finally:
        shutil.rmtree(tree, ignore_errors=True)
    return 1 if r.failures else 0


def install_tool_files(cp: ControlPlane, quiet: bool = False) -> None:
    sources = {
        DEPLOYMENT_DIR / "vm-release.py": INSTALLED_TOOL,
        DEPLOYMENT_DIR / "vm-release-gate.sh": INSTALLED_GATE,
        DEPLOYMENT_DIR / "proxmox-snapshot-runner.sh": LIB_DIR / "proxmox-snapshot-runner.sh",
    }
    for source, target in sources.items():
        if not source.exists():
            if not quiet:
                cp.r.note(f"{source} not in this checkout — keeping the installed {target}")
            continue
        if target.exists() and target.read_bytes() == source.read_bytes():
            continue
        cp.sh.act(["install", "-D", "-o", "root", "-g", "root", "-m", "0755", str(source), str(target)], describe=f"install {target}")


def cmd_install(cp: ControlPlane, gate_pubkey_file: Optional[str]) -> int:
    r = cp.r
    r.head("Install" + ("  [DRY RUN]" if cp.dry_run else ""))
    if os.geteuid() != 0 and not cp.dry_run:
        raise Refused("install runs as root")
    install_tool_files(cp)
    for directory, mode in ((STATE_DIR, "0700"), (STATE_DIR / "requests", "0700"), (BACKUP_DIR, "0700"), (LOG_DIR, "0750")):
        cp.sh.act(["install", "-d", "-o", "root", "-g", "root", "-m", mode, str(directory)], describe=f"mkdir {directory} ({mode})")
    if not history_path().exists():
        env = cp.vm_env()
        row = {"utc": iso(utcnow()), "action": "baseline", "from_rev": "", "to_rev": env.get("KINERARY_REV", ""),
               "hermes_from": "", "hermes_to": env.get("HERMES_REV", ""), "result": "ok", "actor": "install"}
        if cp.dry_run:
            r.step(f"would seed history with the running version {row['to_rev']} / Hermes {row['hermes_to']}")
        else:
            append_history(row)
            r.ok(f"history seeded with {row['to_rev']} / Hermes {row['hermes_to']}")
    if gate_pubkey_file:
        key = Path(gate_pubkey_file).read_text().strip()
        if not re.match(r"^ssh-ed25519 [A-Za-z0-9+/=]+( [^\n]*)?$", key):
            raise Refused("the gate key must be one ssh-ed25519 public key")
        if cp.sh.read(["id", "cprelease"]).returncode != 0:
            cp.sh.act(["useradd", "--system", "--create-home", "--shell", "/bin/sh", "cprelease"], describe="useradd cprelease")
        home = Path("/home/cprelease")
        line = f'restrict,command="{INSTALLED_GATE}" {key}\n'
        sudoers = f"cprelease ALL=(root) NOPASSWD: {INSTALLED_TOOL} gate *\n"
        if cp.dry_run:
            r.step(f"would write {home}/.ssh/authorized_keys: {line.strip()[:90]}…")
            r.step(f"would write /etc/sudoers.d/kinerary-cp-release (validated with visudo): {sudoers.strip()}")
        else:
            (home / ".ssh").mkdir(mode=0o700, exist_ok=True)
            (home / ".ssh" / "authorized_keys").write_text(line)
            os.chmod(home / ".ssh" / "authorized_keys", 0o600)
            subprocess.run(["chown", "-R", "cprelease:cprelease", str(home / ".ssh")], check=True)
            with tempfile.NamedTemporaryFile("w", delete=False) as handle:
                handle.write(sudoers)
            if subprocess.run(["visudo", "-cf", handle.name], capture_output=True).returncode != 0:
                os.unlink(handle.name)
                raise Refused("the sudoers line did not validate — nothing installed")
            shutil.move(handle.name, "/etc/sudoers.d/kinerary-cp-release")
            os.chmod("/etc/sudoers.d/kinerary-cp-release", 0o440)
            r.ok("gate user cprelease: forced command + one sudoers line")
    return 0


# --------------------------------------------------------------------------- #
# The gate (trip-monitor's path)
# --------------------------------------------------------------------------- #
GATE_HELP = """kinerary-cp-release gate — what trip-monitor can do on the production control plane

  status | history | snapshots | verify | help         read-only
  plan <main|commit>                                     what an upgrade would change
  dry-run upgrade <main|commit> [--hermes-rev <rev>]     every check, nothing changed
  dry-run rollback [--to <commit>] [--restore-db]
  dry-run prune | dry-run restart-bridges
  request <same action as dry-run>                       passes the dry-run, then sends Dror a code
  approve r-<n> <code>                                   only with the code Dror typed to you
  result r-<n> | cancel r-<n>

Only `main` commits. --force-live, --keep-db and --restore-hermes are a person's call.
Restoring the whole VM from a snapshot is Dror's, from his Mac — never through here."""


def run_action(cp: ControlPlane, action: Sequence[str]) -> int:
    verb, args = action[0], list(action[1:])
    if verb == "upgrade":
        hermes = args[args.index("--hermes-rev") + 1] if "--hermes-rev" in args else None
        return cmd_upgrade(cp, args[0], hermes, force_live=False)
    if verb == "rollback":
        to = args[args.index("--to") + 1] if "--to" in args else None
        return cmd_rollback(cp, to, "--restore-db" in args, False, False, force_live=False)
    if verb == "prune":
        return cmd_prune(cp)
    if verb == "restart-bridges":
        return cmd_restart_bridges(cp)
    raise Refused(f"unknown action {verb}")


def resolve_agent_revs(cp: ControlPlane, action: List[str]) -> List[str]:
    """Pin `main` to a hash and require every commit to be on origin/main."""
    cp.fetch()
    resolved = list(action)
    for index, value in enumerate(resolved):
        if index == 1 and resolved[0] == "upgrade" or (index > 0 and resolved[index - 1] == "--to"):
            full, short = cp.resolve(value)
            if cp.sh.read(cp.git_argv("merge-base", "--is-ancestor", full, "origin/main")).returncode != 0:
                raise GateRefusal(f"{short} is not on origin/main — only main commits are deployed through the gate")
            resolved[index] = short
    return resolved


def cmd_gate(tokens: Sequence[str]) -> int:
    out = sys.stdout
    try:
        verb, args = parse_gate(tokens)
    except GateRefusal as error:
        print(f"refused: {error}", file=out)
        return 2
    audit(f"gate {verb} {' '.join(args)}")
    requests = Requests(STATE_DIR / "requests")
    report = Report(out, color=False)
    try:
        if verb == "help":
            print(GATE_HELP, file=out); return 0
        if verb == "history":
            for row in read_history()[-10:]:
                print(f"{row['utc']}  {row['action']:<9} {row['from_rev']} -> {row['to_rev']}  {row['result']}  {row['actor']}", file=out)
            return 0
        cp = ControlPlane(report, dry_run=verb in ("dry-run", "request", "plan"), actor="agent")
        if verb == "status":
            return cmd_status(cp)
        if verb == "snapshots":
            for name, snaptime, desc in cp.snapshot_list():
                print(f"{name}  {iso(dt.datetime.fromtimestamp(snaptime, dt.timezone.utc))}  {desc}", file=out)
            return 0
        if verb == "verify":
            return 0 if cp.verify().ok else 1
        if verb == "plan":
            return cmd_plan(ControlPlane(report, dry_run=True, actor="agent"), args[0])
        if verb == "dry-run":
            action = resolve_agent_revs(cp, args)
            return run_action(cp, action)
        if verb == "request":
            action = resolve_agent_revs(cp, args)
            buffer = io.StringIO()
            capture = Report(buffer, color=False)
            code = run_action(ControlPlane(capture, dry_run=True, actor="agent"), action)
            print(buffer.getvalue(), file=out)
            if code != 0:
                print("refused: the dry-run did not pass — no request created, nothing sent", file=out)
                return 1
            summary = "; ".join(f"{k}: {v}" for k, v in capture.facts.items())
            request, secret = requests.create(action, summary)
            expires = dt.datetime.fromtimestamp(request["expires_at"], dt.timezone.utc).strftime("%H:%M UTC")
            sent = ControlPlane(report, actor="agent").notify(
                f"Kinerary release request {request['id']} from trip-monitor\n"
                f"{' '.join(action)}\n{summary}\n\n"
                f"Code: {secret}  (expires {expires}, {REQUEST_MAX_ATTEMPTS} tries)\n"
                f"To approve, send to trip-monitor:  approve {request['id']} {secret}\n"
                f"Do not reply here. Ignore this message to let it expire.",
                # Private chat ONLY, whatever CONTROL_PLANE_OPERATOR_CHAT_ID says: this text carries the
                # one-time approval code, and the code must not land in a group other people or agents
                # can read. The control plane keeps its approval DM on the super-admin chat for the same
                # reason (#656); the requesting agent's own channel never carries the code either.
                audience="private")
            del secret
            if not sent:
                requests.mark(request["id"], status="cancelled", reason="could not reach Dror on Telegram")
                print(f"refused: could not deliver the code to Dror — {request['id']} cancelled", file=out)
                return 1
            print(f"requested {request['id']}: {' '.join(action)}. Dror has the code (expires {expires}). "
                  f"Wait for him to send you: approve {request['id']} <code>", file=out)
            return 0
        if verb == "approve":
            request = requests.approve(args[0], args[1])
            launch_request(request["id"])
            print(f"approved {request['id']}: {' '.join(request['action'])} started. Follow it with: result {request['id']}", file=out)
            return 0
        if verb == "cancel":
            request = requests.cancel(args[0])
            print(f"cancelled {request['id']}", file=out)
            return 0
        if verb == "result":
            request = Requests.public(requests.get(args[0]))
            print(json.dumps({k: request[k] for k in ("id", "action", "status", "exit_code") if k in request}), file=out)
            log = LOG_DIR / f"release-{args[0]}.log"
            if log.exists():
                print("\n".join(log.read_text(errors="replace").splitlines()[-40:]), file=out)
            return 0
    except (GateRefusal, Refused) as error:
        if verb == "approve" and "locked" in str(error):
            ControlPlane(Report(io.StringIO()), actor="agent").notify(f"Kinerary release request {args[0]} locked after {REQUEST_MAX_ATTEMPTS} wrong codes.")
        audit(f"gate {verb} refused: {error}")
        print(f"refused: {error}", file=out)
        return 1
    return 2


def launch_request(request_id: str) -> None:
    argv = [str(INSTALLED_TOOL), "run-request", request_id]
    if shutil.which("systemd-run"):
        subprocess.run(["systemd-run", f"--unit=kinerary-cp-release-{request_id}", "--collect", "--quiet", *argv], check=True)
    else:
        subprocess.Popen(argv, start_new_session=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def cmd_run_request(request_id: str) -> int:
    """Run an APPROVED request's frozen action, detached from the ssh session."""
    requests = Requests(STATE_DIR / "requests")
    request = requests.get(request_id)
    if request["status"] != "approved":
        print(f"refused: {request_id} is {request['status']}", file=sys.stderr)
        return 2
    requests.mark(request_id, status="running", started_at=time.time())
    LOG_DIR.mkdir(parents=True, exist_ok=True)
    log_path = LOG_DIR / f"release-{request_id}.log"
    with log_path.open("a") as log:
        report = Report(log, color=False)
        cp = ControlPlane(report, actor=f"agent:{request_id}")
        try:
            with lock():
                code = run_action(cp, request["action"])
        except Refused as error:
            report.line(f"STOPPED: {error}")
            code = 1
        except Exception as error:  # noqa: BLE001 - recorded, then reported to Dror
            report.line(f"CRASHED: {type(error).__name__}: {error}")
            code = 3
    requests.mark(request_id, status="done" if code == 0 else "failed", exit_code=code, finished_at=time.time())
    tail = "\n".join(log_path.read_text(errors="replace").splitlines()[-12:])
    ControlPlane(Report(io.StringIO()), actor="agent").notify(
        f"Kinerary release {request_id} ({' '.join(request['action'])}) {'finished' if code == 0 else 'FAILED'} (exit {code}).\n{tail}",
        # Informational: the tail is the run's own report lines (steps, verify results), no code and no
        # secret. A FAILED run is one not to miss, so it also goes to the private chat.
        audience="ops" if code == 0 else "both")
    return code


def audit(text: str) -> None:
    try:
        LOG_DIR.mkdir(parents=True, exist_ok=True)
        with (LOG_DIR / "release-gate.log").open("a") as handle:
            handle.write(f"{iso(utcnow())} {text}\n")
    except OSError:
        pass


class nolock:
    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class lock:
    """One release action at a time, whoever started it."""

    def __enter__(self):
        STATE_DIR.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.handle = (STATE_DIR / "lock").open("w")
        try:
            fcntl.flock(self.handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Refused("another kinerary-cp-release action is running")
        return self

    def __exit__(self, *exc):
        fcntl.flock(self.handle, fcntl.LOCK_UN)
        self.handle.close()


# --------------------------------------------------------------------------- #
def main(argv: Sequence[str]) -> int:
    if not argv or argv[0] in ("-h", "--help", "help"):
        print(__doc__)
        return 0
    command, rest = argv[0], list(argv[1:])
    if command == "gate":
        return cmd_gate(rest)
    if command == "run-request":
        if os.geteuid() != 0 or len(rest) != 1:
            print("run-request <id> runs as root, started by an approval", file=sys.stderr)
            return 2
        return cmd_run_request(rest[0])

    dry_run = "--dry-run" in rest
    rest = [a for a in rest if a != "--dry-run"]
    report = Report()

    def flag(name: str) -> bool:
        if name in rest:
            rest.remove(name)
            return True
        return False

    def option(name: str) -> Optional[str]:
        if name in rest:
            index = rest.index(name)
            if index + 1 >= len(rest):
                raise Refused(f"{name} needs a value")
            value = rest[index + 1]
            del rest[index:index + 2]
            return value
        return None

    read_only = command in ("status", "plan", "verify", "history", "snapshots")
    if ON_THE_VM and os.geteuid() != 0 and not (read_only and command == "history"):
        print("kinerary-cp-release runs as root (sudo)", file=sys.stderr)
        return 2
    try:
        cp = ControlPlane(report, dry_run=dry_run or read_only)
        if command == "status":
            return cmd_status(cp)
        if command == "history":
            for row in read_history():
                print("\t".join(row[f] for f in HISTORY_FIELDS))
            return 0
        if command == "snapshots":
            for name, snaptime, desc in cp.snapshot_list():
                print(f"{name}\t{iso(dt.datetime.fromtimestamp(snaptime, dt.timezone.utc))}\t{desc}")
            return 0
        if command == "verify":
            return 0 if ControlPlane(report).verify().ok else 1
        if command == "plan":
            if len(rest) != 1:
                raise Refused("plan <rev|main>")
            return cmd_plan(cp, rest[0])
        if command == "install":
            key_file = option("--gate-pubkey-file")
            return cmd_install(cp, key_file)
        with (nolock() if dry_run else lock()):
            if command == "upgrade":
                hermes = option("--hermes-rev")
                force_live = flag("--force-live")
                if len(rest) != 1:
                    raise Refused("upgrade <rev|main> [--hermes-rev R] [--force-live] [--dry-run]")
                return cmd_upgrade(cp, rest[0], hermes, force_live)
            if command == "rollback":
                to = option("--to")
                restore_db, keep_db = flag("--restore-db"), flag("--keep-db")
                restore_hermes, force_live = flag("--restore-hermes"), flag("--force-live")
                if restore_db and keep_db:
                    raise Refused("--restore-db and --keep-db are opposites")
                if rest:
                    raise Refused(f"unexpected: {' '.join(rest)}")
                return cmd_rollback(cp, to, restore_db, keep_db, restore_hermes, force_live)
            if command == "restart-bridges":
                return cmd_restart_bridges(cp)
            if command == "prune":
                return cmd_prune(cp)
            if command == "trip-image":
                rebuild = flag("--rebuild")
                if len(rest) != 1:
                    raise Refused("trip-image <release-id|digest|available> [--rebuild] [--dry-run]")
                return cmd_trip_image(cp, rest[0], rebuild)
        print(f"unknown command {command!r}\n\n{__doc__}", file=sys.stderr)
        return 2
    except Refused as error:
        report.line()
        report.line(f"STOPPED: {error}")
        return 1
    except (subprocess.TimeoutExpired, OSError) as error:
        report.line()
        report.line(f"STOPPED: {type(error).__name__}: {error}")
        return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
