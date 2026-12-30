"""Provisioner worker: claims approved provision jobs from PostgreSQL and
deploys Kinerary trip instances via the kinerary-deploy shell scripts.

The worker operates exclusively over the private PostgreSQL queue — it has no
public HTTP listener and no inbound network surface. The only privileged entry
point is the database connection.

The deploy adapter interface is injectable so tests can use a fake that writes
config to a temp directory without touching Proxmox. The real adapter calls
kinerary-deploy/deploy.sh via subprocess.
"""
from __future__ import annotations

import dataclasses
import ipaddress
import json
import logging
import os
import re
import secrets
import shutil
import subprocess
import threading
import time
import urllib.parse
from pathlib import Path
from typing import Any, Callable, Mapping, Optional, Protocol, Sequence

import psycopg
import psycopg.errors
import yaml
from psycopg.rows import dict_row

from .companion_profile import (
    CompanionProfileAdapter,
    NullCompanionProfileAdapter,
    build_companion_handoff,
)
from .compute import ComputeAdapter, NullComputeAdapter
from .feature_block import resolve_features, with_features
from .mcp_bridge import McpBridgeAdapter, NullMcpBridgeAdapter, log_fields
from .trip_timezone import warn_if_unresolved
from .release_source import ReleaseSourceError, materialize_release_source
from . import verification
from .transformer import (
    derive_bookings,
    derive_trip_slug,
    intake_destination,
    transform_intake,
)
from .document_handoff import (
    TripDocumentFile,
    build_document_links,
    documents_manifest,
    load_trip_documents,
    publish_document,
)

# (config, destination) -> config. See ProvisionerWorker.__init__ for why this
# defaults to a passthrough rather than the live enrich_config.
EnrichFn = Callable[[dict[str, Any], str], dict[str, Any]]

# (source_revision, artifact_digest | None) -> a directory holding site/ server/
# shared/ checked out at that revision. Injectable so tests do not need a git
# repo; None means "use the real release_source.materialize_release_source".
MaterializeFn = Callable[[str, Optional[str]], str]

logger = logging.getLogger(__name__)

# Slug assigned at signup approval, before the interview reveals the trip.
DRAFT_SLUG_PREFIX = "draft-"
# Bounded so a pathological base cannot spin the worker.
SLUG_COLLISION_LIMIT = 100

# Retry backoff for a failed job attempt: mirrors RETRY_BACKOFF_* in
# job-queue.ts (change both or neither; its comment has the full reasoning).
# Short version: a requeued job used to be claimable on the next poll, so
# max_attempts=3 was spent in ~3 seconds, and a few-second outage of the
# reverse proxy's admin API (2026-11-08) failed a trip's build for good. The
# delay after the Nth failed attempt is BASE * FACTOR^(N-1), capped: 30s, then
# 120s. Held in `lease_expires_at`, which is NULL on every other queued job: on
# a queued row it means "not claimable before". No migration.
RETRY_BACKOFF_BASE_SECONDS = 30
RETRY_BACKOFF_FACTOR = 4
RETRY_BACKOFF_MAX_SECONDS = 600


def retry_backoff_seconds(attempt: int) -> float:
    """Seconds a job that just failed its Nth attempt waits before it may be claimed again."""
    return min(
        RETRY_BACKOFF_MAX_SECONDS,
        RETRY_BACKOFF_BASE_SECONDS * RETRY_BACKOFF_FACTOR ** max(0, attempt - 1),
    )

# #review 2026-10-03: found live — gate_ready_private's runtime_health/
# rendered_data probes used to run the instant deploy() returned, with no
# grace period for ordinary DNS/NPM/Cloudflare propagation lag behind a
# freshly deployed, genuinely-healthy trip. Up to a minute of retrying
# before a hard-gate failure is accepted as real; see verification.py's
# `_retrying` for why only these two checks get this at all.
VERIFICATION_RETRY_ATTEMPTS = 6
VERIFICATION_RETRY_DELAY_S = 10.0


class DeployAdapter(Protocol):
    """Deploys a trip config and returns the private URL."""

    def deploy(
        self,
        slug: str,
        config: dict[str, Any],
        *,
        first_provision: bool = False,
        sidecars: Mapping[str, Any] | None = None,
        source_dir: str | None = None,
        documents: Sequence[TripDocumentFile] | None = None,
        trip_id: str | None = None,
        release_digest: str | None = None,
    ) -> str: ...


# ── Where a trip's site is, for the runtime gateway ─────────────────────────

#: A lower-case DNS name of two or more labels - the shape the runtime_routes
#: public_host column accepts. A value that does not match is not recorded.
_PUBLIC_HOST = re.compile(r"[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+")


@dataclasses.dataclass(frozen=True)
class TripRoute:
    """What the runtime gateway needs to reach one trip's site.

    `public_host` is the hostname the family uses; `upstream_url` is where the
    site listens on the LAN, `http://<container address>:<port>`. `routing` is
    the topology's own (`host` or `wildcard`): in `wildcard` nothing else makes
    the hostname reach the container, so the route is not optional there.
    """

    public_host: str
    upstream_url: str
    routing: str = "host"


def _placement_of(raw: Mapping[str, Any]) -> str | None:
    """The topology's placement: `lxc` when the file says nothing, None when it
    says something this code does not know (nothing is guessed from it)."""
    placement = raw.get("placement", "lxc")
    return placement if placement in ("lxc", "vm-container") else None


def topology_public_hostname(raw: Any) -> str | None:
    """The trip's own public hostname from a parsed topology.yaml, or None.

    `container.public_hostname` for a `vm-container` trip; for an LXC trip
    `proxmox.lxc.public_hostname` when the topology has no proxy host (wildcard
    routing), otherwise `npm.hostname`, as every older file records it. A
    placement picks its own section and never falls back to the other's. An
    unresolved `${VAR}` placeholder is not a hostname."""
    if not isinstance(raw, Mapping):
        return None
    placement = _placement_of(raw)
    if placement is None:
        return None
    if placement == "vm-container":
        sources = [(raw.get("container"), "public_hostname")]
    else:
        lxc = (raw.get("proxmox") or {}).get("lxc") if isinstance(raw.get("proxmox"), Mapping) else None
        sources = [(lxc, "public_hostname"), (raw.get("npm"), "hostname")]
    for source, key in sources:
        if isinstance(source, Mapping):
            value = source.get(key)
            if isinstance(value, str) and value.strip() and not value.strip().startswith("$"):
                return value.strip()
    return None


def topology_route(raw: Any) -> TripRoute | None:
    """The route a parsed topology.yaml describes, or None when it does not
    describe one (a hand-written topology with no usable address or port, a
    DHCP container, an unresolved placeholder, a placement this code does not
    know). Nothing is guessed: every part is checked, and a part that fails
    makes the whole answer None.

    A `vm-container` trip reads its address and port from `container:` and is
    always routed `wildcard`: the gateway is the only way to it, so a file
    that says otherwise describes no route."""
    hostname = topology_public_hostname(raw)
    if hostname is None:
        return None
    hostname = hostname.lower()
    if not _PUBLIC_HOST.fullmatch(hostname):
        return None
    vm_container = raw.get("placement") == "vm-container"
    if vm_container:
        site = raw.get("container") if isinstance(raw.get("container"), Mapping) else {}
        npm: Mapping[str, Any] = {}
    else:
        proxmox = raw.get("proxmox") if isinstance(raw.get("proxmox"), Mapping) else {}
        site = proxmox.get("lxc") if isinstance(proxmox.get("lxc"), Mapping) else {}
        npm = raw.get("npm") if isinstance(raw.get("npm"), Mapping) else {}
    ipv4 = site.get("ipv4")
    if not isinstance(ipv4, str):
        return None
    try:
        address = ipaddress.IPv4Address(ipv4.split("/", 1)[0].strip())
    except ValueError:
        return None
    port = site.get("forward_port", npm.get("forward_port"))
    if isinstance(port, bool) or not isinstance(port, int) or not 1 <= port <= 65535:
        return None
    routing = raw.get("routing", "host")
    if vm_container and routing != "wildcard":
        return None
    return TripRoute(
        public_host=hostname, upstream_url=f"http://{address}:{port}",
        routing=routing if routing in ("host", "wildcard") else "host",
    )


#: The two database objects that can refuse a route's hostname (migration runtime_route_hosts).
#: The slug teardown gives a trip (scripts/teardown-trip.py: `retired-<slug>-<yyyymmdd>`, plus `-N` on a second
#: teardown the same day). A POSIX regex for `~`; a slug that merely STARTS with "retired-" is a live trip's.
_RETIRED_SLUG = r"^retired-.+-[0-9]{8}(-[0-9]+)?$"
_PUBLIC_HOST_KEY = "runtime_routes_public_host_key"
_PUBLIC_HOST_DNS = "runtime_routes_public_host_dns"


def _violated_constraint(error: psycopg.Error) -> str | None:
    """The name of the constraint a refused statement violated, as the server reported it."""
    return getattr(getattr(error, "diag", None), "constraint_name", None)


class RouteHostError(RuntimeError):
    """A wildcard-routed trip's hostname could not be recorded. `safe_error_code` is what the job keeps; the
    message (never the database's own text) is what the log keeps."""

    def __init__(self, safe_error_code: str, message: str) -> None:
        super().__init__(message)
        self.safe_error_code = safe_error_code


# ── Reachability ─────────────────────────────────────────────────────────────

#: Why a provisioned trip cannot be reached from Telegram. A closed set on
#: purpose: an operator reading `unreachable_reason` needs to know which
#: component to retry, and free text does not answer that.
UNREACHABLE_REASONS = {
    # The organizer's answer matched no participant, or matched more than one.
    # `_resolve_organizers` refuses to guess, so there is no organizer to give
    # a private channel to. This is what actually happened on 2026-09-06.
    "ORGANIZER_UNRESOLVED",
    # The assistant questions were never answered, so there is no companion to
    # name. Legitimate for a trip whose organizer skipped them.
    "ASSISTANT_UNCONFIGURED",
    # This deployment has no companion templates directory, so the Null
    # adapter is in play and no profile was ever going to be created.
    "COMPANION_TEMPLATES_ABSENT",
    # `render_profile.py` failed — today, because the worker image carries
    # neither `hermes` nor `node` (activation-scope.md B1).
    "COMPANION_INSTALL_FAILED",
    # A companion exists but there is no organizer chat id to bind it to.
    "NO_ORGANIZER_CHAT",
    # The chat is already bound to a different trip; moving it is a reviewed
    # organizer action this job has no standing to perform.
    "BINDING_REFUSED",
    # The binding write itself failed — a technical, retriable fault.
    "BINDING_FAILED",
    # The trip has been torn down (`teardown-trip.py`, slug renamed
    # `retired-<slug>-<yyyymmdd>`). Distinct from BINDING_FAILED on purpose:
    # that one implies retrying might help, and retrying THIS one cannot —
    # the deploy directory, container and Hermes profile are already gone.
    # See TripRetired and issue #105.
    "TRIP_RETIRED",
    # The companion is installed but its trip-mcp bridge could not be wired —
    # every trip tool will fail while the companion answers normally.
    "TRIP_MCP_BRIDGE_FAILED",
}


def _record_reachability(
    conn: Any,
    trip_id: str,
    *,
    reachable: bool,
    reason: str | None = None,
    consequence: str = "",
) -> None:
    """Records whether this trip can be reached, and logs it if it cannot.

    Two things this deliberately is NOT. It is not part of `lifecycle_state`:
    `activation_approved`/`active` sit unused in that enum and
    `docs/activation-scope.md` says not to implement them merely because they
    exist. And it is never DERIVED — not from an open binding row, not from
    `assistant_names` being populated. A binding can outlive the profile it
    points at, which is exactly the false-healthy state that makes an
    independent retry impossible to reason about.

    Unreachable logs at WARNING because the whole failure this addresses was
    an `info` line nobody saw: the successful run of 2026-09-06 emitted one
    log line in total, and none of them said the trip was unreachable.
    """
    assert reachable or reason in UNREACHABLE_REASONS, f"unknown reason {reason!r}"
    try:
        with conn.transaction():
            with conn.cursor() as cur:
                cur.execute(
                    """UPDATE control_plane.trips
                          SET reachability = %s,
                              unreachable_reason = %s,
                              reachability_checked_at = now()
                        WHERE id = %s""",
                    ("reachable" if reachable else "unreachable",
                     None if reachable else reason, trip_id),
                )
    except Exception:
        # Never fail a provisioning run over its own observability.
        logger.warning("provisioner.reachability_write_failed",
                       extra={"trip_id": trip_id}, exc_info=True)
        return

    if reachable:
        logger.info("provisioner.trip_reachable", extra={"trip_id": trip_id})
    else:
        logger.warning("provisioner.trip_unreachable", extra={
            "trip_id": trip_id,
            "reason": reason,
            "consequence": consequence or "the organizer cannot reach this trip from Telegram",
        })


#: /health codes that mean the trip SITE did not answer the bridge — the hop
#: after the bridge. mcp.js's /health fetches the site's /api/config (5s
#: timeout) and reports the fetch's own error code; these are the network
#: errnos Node and undici raise, plus ETIMEDOUT for its timeout.
_SITE_ERRNO = {"ETIMEDOUT", "ECONNREFUSED", "ECONNRESET", "ENOTFOUND", "EAI_AGAIN",
               "ENETUNREACH", "ENETDOWN", "EHOSTDOWN", "ECONNABORTED", "EPIPE"}


def _bridge_failure_class(code: str) -> str:
    """Which hop failed: "key", "site", "mac_route", "bridge", or "other"."""
    if code in ("HTTP_401", "HTTP_403"):
        return "key"
    if code == "EHOSTUNREACH":
        return "mac_route"
    if (code in _SITE_ERRNO or code.startswith("UND_ERR_")
            or (code.startswith("HTTP_5") and len(code) == 8 and code[5:].isdigit())):
        return "site"
    if code in ("none", "NO_KEY", "BRIDGE_401"):
        return "bridge"
    return "other"


def bridge_probe_consequence(code: str, trip_id: str, slug: str) -> str:
    """The alert text for a trip marked TRIP_MCP_BRIDGE_FAILED by the probe.

    CODE-AWARE, because /health is two hops (bridge -> site) and the right
    repair depends on which one failed. A site outage (container, NFS,
    Proxmox) fails /health exactly as a broken bridge does, and sending the
    operator to `restart-bridges` for it restarts a live companion and fixes
    nothing. Repair stays an operator's act; nothing here restarts anything.
    """
    trip_env = (
        f"Check first for a trips/{slug}/trip.env in the deploy directory: setup-mcp.sh prefers it over the "
        f"container's own key, so a stale one re-applies the wrong key on every repair"
    )
    rewire = (
        f"kinerary-cp-release restart-bridges on the control-plane VM; if it persists, re-wire from scratch "
        f"with python -m control_plane_worker provision --reconcile-companion {trip_id}"
    )
    kind = _bridge_failure_class(code)
    if kind == "key":
        what = (f"the trip refused the bridge's key ({code}): the key the bridge holds is not the one the "
                f"trip's container accepts. Repair by re-wiring the bridge: {rewire}. {trip_env}")
    elif kind == "site":
        what = (f"the trip's site did not answer through the bridge ({code}) — check the site first (its "
                f"container, its NFS mount, its Proxmox host); restarting the bridge will not fix a dead site. "
                f"If the site answers and this persists, the bridge is the next suspect")
    elif kind == "mac_route":
        what = (f"the bridge cannot route to the trip's address ({code}). On a Mac companion host this is the "
                f"Local Network permission a bridge started over SSH lacks, not the key: restart the bridge "
                f"from a Terminal (setup-mcp.sh --restart-only --trip-dir ./trips/{slug}). On a Linux host it "
                f"usually means the trip's container is down — check the site first")
    elif code == "none":
        what = (f"the bridge did not answer at all (none): it is not running. Restart it: {rewire}. {trip_env}")
    elif code == "NO_KEY":
        what = (f"the companion host has no MCP_API_KEY for this trip's bridge (NO_KEY): it was never wired "
                f"or its mcp/.env is gone. Re-wire it: {rewire}. {trip_env}")
    elif code == "BRIDGE_401":
        what = (f"the bridge refused the key in its own mcp/.env (BRIDGE_401): the file changed after the "
                f"bridge started. Restart it: {rewire}. {trip_env}")
    else:
        what = (f"the bridge's /health reported {code}. Check the site first, then the bridge "
                f"(kinerary-cp-release restart-bridges)")
    return f"the companion answers normally but cannot read this trip — {what}"


def record_bridge_probe(
    conn: Any,
    trip_id: str,
    *,
    ok: bool,
    code: str = "",
    confirmed: bool = False,
    slug: str = "",
) -> str:
    """Records one bridge-probe verdict (issue #119) — CONDITIONALLY, never the
    unconditional overwrite `_record_reachability` performs.

    - Every verdict stamps `reachability_checked_at`, so "when was this last
      looked at" is answerable from the row the fleet monitor already prints.
    - A failure marks the trip `unreachable`/`TRIP_MCP_BRIDGE_FAILED` only when
      `confirmed` (the caller counted two failed verdicts with no successful
      verdict between them — see BridgeProbeSweep) AND only when the row says
      `reachable` right now. Any other
      reason — NO_ORGANIZER_CHAT, BINDING_REFUSED, … — is the provisioning
      path's finding and is never replaced; `unknown` is the fail-safe default
      and a probe has no standing to decide it.
    - A success clears `unreachable` back to `reachable` only when the reason
      is TRIP_MCP_BRIDGE_FAILED. The provisioning path records that reason only
      when the chat binding beside it succeeded (a later binding failure
      replaces it), so clearing it cannot uncover a masked second fault.

    One reason for every failure code, not a TRIP_MCP_KEY_MISMATCH for
    HTTP_401: `restart-bridges`, `verify` and the relay's wait select
    TRIP_MCP_BRIDGE_FAILED trips (#193) and would silently skip a new reason.
    The code travels in the log line and the consequence text instead.

    The check-and-set is one UPDATE with the condition in its WHERE, so a
    concurrent writer (switch-trip-chat.py, a reconcile) is never overwritten
    by a stale read. Returns "marked", "cleared", "unchanged" or
    "write_failed"; never raises.
    """
    try:
        with conn.transaction():
            with conn.cursor() as cur:
                if ok:
                    cur.execute(
                        """UPDATE control_plane.trips
                              SET reachability = 'reachable',
                                  unreachable_reason = NULL,
                                  reachability_checked_at = now()
                            WHERE id = %s
                              AND reachability = 'unreachable'
                              AND unreachable_reason = 'TRIP_MCP_BRIDGE_FAILED'
                        RETURNING id""",
                        (trip_id,),
                    )
                    changed = cur.fetchone() is not None
                elif confirmed:
                    cur.execute(
                        """UPDATE control_plane.trips
                              SET reachability = 'unreachable',
                                  unreachable_reason = 'TRIP_MCP_BRIDGE_FAILED',
                                  reachability_checked_at = now()
                            WHERE id = %s
                              AND reachability = 'reachable'
                        RETURNING id""",
                        (trip_id,),
                    )
                    changed = cur.fetchone() is not None
                else:
                    changed = False
                if not changed:
                    cur.execute(
                        "UPDATE control_plane.trips SET reachability_checked_at = now() WHERE id = %s",
                        (trip_id,),
                    )
    except Exception as exc:
        # Class and SQLSTATE only, no traceback: a driver's text is not
        # something this line vouches for (__main__.safe_failure_message).
        sqlstate = getattr(exc, "sqlstate", None)
        logger.warning(log_fields(
            "provisioner.reachability_write_failed", slug=slug, trip_id=trip_id, source="bridge_probe",
            error=type(exc).__name__, sqlstate=sqlstate if isinstance(sqlstate, str) else None,
            effect="this verdict was not recorded; the next sweep asks again",
        ), extra={"trip_id": trip_id, "slug": slug, "source": "bridge_probe"})
        return "write_failed"

    if not changed:
        return "unchanged"
    if ok:
        logger.info(log_fields(
            "provisioner.trip_reachable", slug=slug, trip_id=trip_id, source="bridge_probe",
            cleared="TRIP_MCP_BRIDGE_FAILED",
        ), extra={"trip_id": trip_id, "slug": slug, "source": "bridge_probe"})
        return "cleared"
    consequence = bridge_probe_consequence(code, trip_id, slug)
    logger.warning(log_fields(
        "provisioner.trip_unreachable", slug=slug, trip_id=trip_id, source="bridge_probe",
        reason="TRIP_MCP_BRIDGE_FAILED", code=code, repair=consequence,
    ), extra={
        "trip_id": trip_id,
        "slug": slug,
        "source": "bridge_probe",
        "reason": "TRIP_MCP_BRIDGE_FAILED",
        "code": code,
        "consequence": consequence,
    })
    return "marked"


class ShellDeployAdapter:
    """Calls kinerary-deploy/deploy.sh via subprocess.

    Reads the private URL from the per-trip topology.yaml (npm.hostname).
    """

    def __init__(
        self,
        deploy_root: str,
        vmid_map: Mapping[str, str],
        repo_root: str | None = None,
        timeout: int = 300,
        compute: ComputeAdapter | None = None,
        trip_nfs_local_base: str | None = None,
    ) -> None:
        self._deploy_root = deploy_root
        self._vmid_map = vmid_map
        self._repo_root = repo_root or os.environ.get("REPO_ROOT", "")
        self._timeout = timeout
        self._compute = compute or NullComputeAdapter()
        # The trips' NFS export as THIS process sees it — the directory whose
        # per-trip subdirectories Proxmox mounts into each container, named by
        # slug or by trip id depending on when each trip's topology.yaml was
        # built (see `_trip_nfs_dirname`). Unset: the worker cannot reach trip
        # NFS directories, and documents travel with the deploy instead.
        self._trip_nfs_local_base = trip_nfs_local_base or os.environ.get("PROVISIONER_TRIP_NFS_LOCAL_BASE") or None
        # origin ("http://<container ip>:<port>") -> slug, for each vm-container trip deployed by this process:
        # what `http_get` answers from the host and the store instead of a network the worker is not on.
        self._container_origins: dict[str, str] = {}

    def _trip_nfs_dirname(self, slug: str) -> str | None:
        """The last path segment of this trip's `nfs_host_dir`, read from its
        own topology.yaml — the file `LxcProvisionAdapter._build_topology`
        calls the truth: "a later upgrade or redeploy reads that file, never
        this function" (compute.py). A trip provisioned before NFS
        directories moved to trip id has a slug-shaped directory there
        forever; one provisioned after has a trip-id-shaped one
        (`trip_<hex>`). Reconstructing the name from `trip_id` instead would
        get every already-provisioned trip wrong: `trip_id` is known on every
        deploy, but the directory is only actually trip-id-shaped for a
        topology built after that change.

        Hand-parsed line by line, like `_private_url` below, rather than
        through `provisioning.models.load_topology` — that raises on a
        legacy topology with no `nfs_host_dir` at all (pre-Phase-G trips
        hand-written before this field existed), which is exactly the file
        this has to tolerate.
        """
        topology_path = os.path.join(self._deploy_root, "trips", slug, "topology.yaml")
        try:
            with open(topology_path, encoding="utf-8") as fh:
                for line in fh:
                    stripped = line.strip()
                    if stripped.startswith("nfs_host_dir:"):
                        value = stripped.split(":", 1)[1].strip()
                        if value and not value.startswith("$"):
                            return value.rstrip("/").rsplit("/", 1)[-1]
                        return None
        except FileNotFoundError:
            pass
        return None

    def _trip_nfs_documents_dir(self, slug: str) -> str | None:
        """The trip's NFS documents directory as this worker sees it, or None."""
        if not self._trip_nfs_local_base:
            return None
        # The directory topology.yaml actually recorded, trip-id-shaped or
        # slug-shaped; falling back to the slug itself when there is no
        # topology yet to read — a vmid_map trip never gets one — or it names
        # nothing usable (an unresolved ${VAR}, say).
        dirname = self._trip_nfs_dirname(slug) or slug
        # A path component, never a path: the same guard as the NFS reset in
        # provisioning/adapters.py, widened for a trip-id name (which has an
        # underscore, so plain `.isalnum()` after stripping hyphens rejects it).
        if (
            not dirname
            or dirname != dirname.lower()
            or dirname in (".", "..")
            or dirname.startswith("-")
            or not dirname.replace("-", "").replace("_", "").isalnum()
        ):
            return None
        trip_nfs = os.path.join(self._trip_nfs_local_base, dirname)
        # The compute adapter creates the trip's NFS directory. One this worker
        # cannot see means it is not looking at the same export, and creating a
        # look-alike would publish documents the container never mounts.
        if not os.path.isdir(trip_nfs):
            logger.warning(
                "provisioner.trip_nfs_dir_not_visible", extra={"slug": slug, "dirname": dirname}
            )
            return None
        return os.path.join(trip_nfs, "documents")

    def site_login_password(self, slug: str) -> str | None:
        """The login password of a site this adapter's compute side built. A
        vmid_map trip is a hand-built box: nothing generated its password, so
        there is none to report (and none is guessed)."""
        if self._vmid_map.get(slug):
            return None
        return self._compute.site_login_password(slug)

    def site_trip_key(self, slug: str) -> str | None:
        """Which kind of exchange key this trip's site holds ("shared" or
        "derived"), as its own container reports it; None when nothing can say
        - a vmid_map trip (a hand-built box this worker never keyed), a compute
        adapter that does not read it back, or per-trip keys being off. None
        leaves the trip's route as it is."""
        if self._vmid_map.get(slug):
            return None
        reader = getattr(self._compute, "site_trip_key", None)
        return reader(slug) if callable(reader) else None

    def verify_site_bridge(self, slug: str) -> "tuple[bool, str] | None":
        """Ask the compute side to prove, from inside the trip's container, that the
        trip site reaches the shared bridge and the bridge knows its key. None: no
        shared bridge is configured, or this is a hand-built vmid_map box this worker
        never wrote a HERMES_URL into."""
        if self._vmid_map.get(slug):
            return None
        reader = getattr(self._compute, "verify_site_bridge", None)
        return reader(slug) if callable(reader) else None

    def deploy(
        self,
        slug: str,
        config: dict[str, Any],
        *,
        first_provision: bool = False,
        sidecars: Mapping[str, Any] | None = None,
        source_dir: str | None = None,
        documents: Sequence[TripDocumentFile] | None = None,
        trip_id: str | None = None,
        release_digest: str | None = None,
    ) -> str:
        # A static vmid_map entry (the two legacy, hand-provisioned trips)
        # always wins; a slug with no entry falls to the compute adapter —
        # NullComputeAdapter by default, which raises the same error this
        # used to raise unconditionally before Phase G existed. first_provision
        # only reaches the compute path (a vmid_map trip is a long-lived hand
        # box whose data is never reset here).
        vmid = self._vmid_map.get(slug)
        if not vmid and self._placement_of(slug) == "vm-container":
            # The trip's recorded placement decides (its topology.yaml), and only a trip with no topology
            # takes the worker's TRIP_PLACEMENT. No vmid, no deploy.sh, no pct: a container on the control-plane host.
            return self._deploy_container(
                slug, config, first_provision=first_provision, sidecars=sidecars, documents=documents,
                trip_id=trip_id, release_digest=release_digest,
            )
        vmid = vmid or self._compute.create_container(
            slug, first_provision=first_provision, trip_id=trip_id,
        )

        trip_dir = os.path.join(self._deploy_root, "trips", slug)
        os.makedirs(trip_dir, exist_ok=True)
        config_path = os.path.join(trip_dir, "trip.config.json")
        with open(config_path, "w", encoding="utf-8") as fh:
            json.dump(config, fh, ensure_ascii=False, indent=2)

        # bookings.json / trivia_questions.json sit beside trip.config.json;
        # deploy.sh tars the whole trip dir onto the container, so writing them
        # here is all that's needed — they are not deploy.sh arguments.
        for name, payload in (sidecars or {}).items():
            with open(os.path.join(trip_dir, name), "w", encoding="utf-8") as fh:
                json.dump(payload, fh, ensure_ascii=False, indent=2)

        self._publish_documents(slug, trip_dir, documents)

        deploy_sh = os.path.join(self._deploy_root, "deploy.sh")
        env = {**os.environ}
        # A materialized release checkout (site/ server/ shared/ at the promoted
        # revision) wins over the ambient repo — deploy.sh tars ${REPO_ROOT}/{server,site,shared}.
        repo_root = source_dir or self._repo_root
        if repo_root:
            env["REPO_ROOT"] = repo_root

        result = subprocess.run(
            [deploy_sh, slug, vmid, "--sync-config", "--restart", "--trip-dir", trip_dir],
            capture_output=True,
            text=True,
            timeout=self._timeout,
            env=env,
        )
        if result.returncode != 0:
            # BOTH streams, not `stderr or stdout`: deploy.sh reports progress
            # and its failure diagnostics (the health check's journalctl dump,
            # npm's build errors) on stdout, while stderr carries only ssh's
            # "Permanently added ... known hosts" warnings. Preferring stderr
            # therefore reported pure noise on every real failure. Tails are
            # kept because the failing command's own message comes last.
            detail = " | ".join(
                f"{name}: {text.strip()[-600:]}"
                for name, text in (("stdout", result.stdout), ("stderr", result.stderr))
                if text and text.strip()
            )
            raise RuntimeError(f"deploy.sh exited {result.returncode}: {detail or '(no output)'}")

        return self._private_url(trip_dir)

    # ── placement: vm-container ───────────────────────────────────────────────
    #
    # The trip's site is one Docker container on the control-plane host
    # (docs/specs/sprint-9/x-trip-vm-container-placement.md). The order is fixed:
    #
    #   1. prepare_container   `ensure`: the trip's directory on the store, its .env, the container
    #                          (nothing written by the worker may precede it: `ensure` hands each directory
    #                          it makes to the container's uid)
    #   2. the config, the sidecars and the documents, written into the trip's own directory
    #   3. activate_container  `deploy` on the release's image (the container is recreated, so it starts
    #                          on the config just written), then `check` until it is healthy
    #
    # No deploy.sh, no pct, no NPM, no DNS, no Proxmox.

    def _placement_of(self, slug: str) -> str:
        reader = getattr(self._compute, "placement_of", None)
        return reader(slug) if callable(reader) else "lxc"

    def _deploy_container(
        self,
        slug: str,
        config: dict[str, Any],
        *,
        first_provision: bool,
        sidecars: Mapping[str, Any] | None,
        documents: Sequence[TripDocumentFile] | None,
        trip_id: str | None,
        release_digest: str | None,
    ) -> str:
        compute = self._compute
        site = compute.prepare_container(  # type: ignore[attr-defined]
            slug, first_provision=first_provision, trip_id=trip_id, release_digest=release_digest,
        )
        files = {"trip.config.json": json.dumps(config, ensure_ascii=False, indent=2).encode("utf-8")}
        for name, payload in (sidecars or {}).items():
            files[name] = json.dumps(payload, ensure_ascii=False, indent=2).encode("utf-8")
        site.store.write_trip_files(files)
        # The worker's own copy beside topology.yaml, as for an LXC: what is read from this directory
        # (the e2e harness, a person) finds the same trip.config.json whichever placement it has.
        trip_dir = os.path.join(self._deploy_root, "trips", slug)
        os.makedirs(trip_dir, exist_ok=True)
        with open(os.path.join(trip_dir, "trip.config.json"), "wb") as fh:
            fh.write(files["trip.config.json"])
        self._publish_documents(slug, trip_dir, documents, fallback=False, store=site.store)
        compute.activate_container(site)  # type: ignore[attr-defined]
        self._container_origins[f"http://{site.ip}:{site.port}"] = slug
        return self._private_url(trip_dir)

    def http_get(self, url: str, timeout: float = 10.0) -> "tuple[int, str]":
        """The verification gate's GET (ProvisionerWorker prefers the deploy adapter's own).

        A real GET for every trip but a vm-container one. Its container is on a Docker network the worker is
        deliberately not on (the spec: the worker verifies a site through the host's `check` verb), so the three
        reads the gate makes are answered from what the host and the store can say:

          /api/health                    the host's `check`, which asks /api/health from INSIDE the labelled container
          /api/config/roster             the roster of the trip.config.json this worker wrote into the trip's store
          /api/config/deployment-identity  that file's meta.deploymentNonce

        The last two read the store copy back, they do not fetch what the site serves: no verb of the host's
        returns that (spec carry-forward). The container mounts exactly that directory (the host reads its
        mounts back after every run) and was recreated after the write, so this is the same file the site read;
        what it cannot catch is a site that loaded something else."""
        parts = urllib.parse.urlsplit(url)
        slug = self._container_origins.get(f"{parts.scheme}://{parts.netloc}")
        if slug is None:
            return verification.default_http_get(url, timeout)
        compute = self._compute
        if parts.path == "/api/health":
            healthy, evidence = compute.container_health(slug)  # type: ignore[attr-defined]
            if healthy:
                return 200, json.dumps({"ok": True, "source": "trip-container-host check, from inside the container"})
            return 503, json.dumps({"ok": False, "evidence": evidence})
        if parts.path in ("/api/config/roster", "/api/config/deployment-identity"):
            raw = compute.container_store(slug).read_trip_file("trip.config.json")  # type: ignore[attr-defined]
            if raw is None:
                return 404, "trip.config.json is not in the trip's store"
            try:
                config = json.loads(raw.decode("utf-8"))
            except ValueError:
                return 502, "trip.config.json in the trip's store is not JSON"
            source = "read back from the trip's store, not fetched from the site"
            if parts.path == "/api/config/roster":
                roster = [
                    {key: p.get(key) for key in ("username", "name", "name_en", "color")}
                    for p in (config.get("participants") or []) if isinstance(p, dict)
                ]
                return 200, json.dumps({"participants": roster, "source": source})
            meta = config.get("meta") if isinstance(config.get("meta"), dict) else {}
            return 200, json.dumps({"deploymentNonce": meta.get("deploymentNonce"), "source": source})
        return 404, "not found"

    def _publish_documents(
        self, slug: str, trip_dir: str, documents: Sequence[TripDocumentFile] | None, *, fallback: bool = True,
        store: "TripStore | None" = None,
    ) -> None:
        # The trip's source documents, under their content-addressed names.
        #
        # FIRST CHOICE: the trip's own NFS directory, which the container
        # already mounts. Hard-linked there from the control plane's store, both
        # names point at ONE physical copy on the export: no second copy, no
        # transfer, and the site reads it from its mount (TRIP_DOCUMENTS_DIR).
        # The container still sees only its own trip's directory; the store
        # stays outside every trip's mount.
        #
        # FALLBACK, per document: beside the config, which deploy.sh carries onto
        # the container — when this worker cannot see the trip's NFS directory,
        # or the export refuses the write (root squashing, say). A document that
        # cannot be published either way is logged and left out, never a failed
        # deploy.
        #
        # A vm-container trip passes its `store`: there the site runs as a fixed
        # non-root uid that cannot read a hard link to the original (the link
        # shares its owner and 0640 mode), and chmod on the link would change
        # the original, so each document is COPIED into the trip's documents/
        # through the store's directory descriptors and handed to the container's
        # uid. The LXC path is unchanged.
        if documents:
            nfs_documents_dir = None if store is not None else self._trip_nfs_documents_dir(slug)
            documents_dir = os.path.join(trip_dir, "documents")
            published: dict[str, int] = {}
            for document in documents:
                strategy: str | None = None
                if store is not None:
                    try:
                        strategy = f"nfs_{store.publish_document(document.file_name, document.source_path, document.content_digest)}"
                    except (OSError, ValueError, TripContainerError):
                        logger.warning(
                            "provisioner.document_nfs_publish_failed",
                            extra={"slug": slug, "document_id": document.document_id},
                            exc_info=True,
                        )
                elif nfs_documents_dir:
                    try:
                        strategy = f"nfs_{publish_document(document, nfs_documents_dir)}"
                    except (OSError, ValueError):
                        logger.warning(
                            "provisioner.document_nfs_publish_failed",
                            extra={"slug": slug, "document_id": document.document_id},
                            exc_info=True,
                        )
                if strategy is None and fallback:
                    try:
                        strategy = publish_document(document, documents_dir)
                    except (OSError, ValueError):
                        logger.warning(
                            "provisioner.document_not_published",
                            extra={"slug": slug, "document_id": document.document_id},
                            exc_info=True,
                        )
                        continue
                if strategy is None:
                    # A container has no "beside the config" to fall back to: the site mounts its own directory only.
                    logger.warning(
                        "provisioner.document_not_published",
                        extra={"slug": slug, "document_id": document.document_id},
                    )
                    continue
                published[strategy] = published.get(strategy, 0) + 1
            logger.info(
                "provisioner.documents_published",
                extra={"slug": slug, **{f"documents_{how}": count for how, count in published.items()}},
            )

    def _load_topology_dict(self, trip_dir: str) -> dict | None:
        """topology.yaml as plain data, or None when there is none to read.

        Not `provisioning.models.load_topology`: that raises on a hand-written
        legacy topology that lacks fields the compute adapter writes (see
        `_trip_nfs_dirname`), and that is exactly the file this has to read."""
        try:
            with open(os.path.join(trip_dir, "topology.yaml"), encoding="utf-8") as fh:
                raw = yaml.safe_load(fh)
        except (FileNotFoundError, yaml.YAMLError):
            return None
        return raw if isinstance(raw, dict) else None

    def _private_url(self, trip_dir: str) -> str:
        """https://<the trip's own hostname>, read from its topology.yaml.

        The topology's own hostname - `proxmox.lxc.public_hostname`, which a
        wildcard-routed trip has instead of an `npm:` section, else
        `npm.hostname`, which every older file has. A file the YAML reader
        cannot make a hostname from falls back to the old line scan, so a legacy
        file gives the value it always did."""
        hostname = topology_public_hostname(self._load_topology_dict(trip_dir))
        if hostname:
            return f"https://{hostname}"
        topology_path = os.path.join(trip_dir, "topology.yaml")
        try:
            with open(topology_path, encoding="utf-8") as fh:
                for line in fh:
                    stripped = line.strip()
                    if stripped.startswith("hostname:") and "npm:" not in stripped:
                        # The npm.hostname line — take the first indented hostname
                        hostname = stripped.split(":", 1)[1].strip()
                        if hostname and not hostname.startswith("$"):
                            return f"https://{hostname}"
        except FileNotFoundError:
            pass
        raise ValueError(f"could not determine private URL from {topology_path}")

    def route_for(self, slug: str) -> TripRoute | None:
        """The gateway route this trip's topology.yaml describes, or None.

        None for a trip whose topology cannot give a usable address and port -
        a vmid_map trip, say - which then keeps exactly the runtime_routes row
        it has always had. For a `wildcard` trip None is not an answer: nothing
        else makes its hostname reach the container, so it raises and the job
        fails where someone looks, instead of finishing as a trip whose
        hostname answers 404."""
        trip_dir = os.path.join(self._deploy_root, "trips", slug)
        raw = self._load_topology_dict(trip_dir)
        route = topology_route(raw) if raw is not None else None
        # A vm-container trip is reachable only through the gateway, whatever its `routing:` line says.
        wildcard = isinstance(raw, dict) and (
            raw.get("routing") == "wildcard" or raw.get("placement") == "vm-container")
        if route is None and wildcard:
            raise ValueError(
                f"{slug}'s topology.yaml is wildcard-routed but gives no usable hostname, "
                "container address and forward_port to record as its route"
            )
        return route


def _generate_notif_id() -> str:
    return f"notif_{secrets.token_hex(16)}"


def _generate_binding_id() -> str:
    return f"tcb_{secrets.token_hex(16)}"


def _generate_route_id() -> str:
    return f"route_{secrets.token_hex(16)}"


class BindingRefused(Exception):
    """A chat is already bound, in force, to a DIFFERENT trip.

    Retargeting it is a reassignment, and the sprint plan requires one to be
    confirmed by a signed organizer action and reviewed — none of which a
    background provisioning job has or can obtain. Silently rebinding would
    take a group that is actively using trip A and point it at trip B, so the
    provisioner refuses and leaves the existing binding untouched.
    """

    def __init__(self, chat_id: str, existing_trip_id: str, requested_trip_id: str) -> None:
        super().__init__("chat is already bound to another trip")
        self.chat_id = chat_id
        self.existing_trip_id = existing_trip_id
        self.requested_trip_id = requested_trip_id


class TripRetired(Exception):
    """The REQUESTED trip has been torn down.

    Sibling of `BindingRefused`, not a case of it: that exception is about a
    chat already committed to a different trip. This one fires even for a
    chat with no open binding at all — the trip itself is the problem, and no
    signed organizer action can retry it away, because `teardown-trip.py` has
    already deleted the deploy directory, the container and the Hermes
    profile behind it.

    `teardown-trip.py` renames the trip's slug to `retired-<orig-slug>-<yyyymmdd>`
    as the durable signal (issue #105) — `lifecycle_state` is not necessarily
    updated, so the slug prefix is what this checks. Production evidence,
    2026-09-18: a fourth binding was created against a trip eight minutes
    after its other three were closed with `closed_reason = 'trip_destroyed'`,
    silently re-routing a group's messages to a companion that no longer
    existed.
    """

    def __init__(self, chat_id: str, trip_id: str, slug: str) -> None:
        super().__init__("target trip has been torn down")
        self.chat_id = chat_id
        self.trip_id = trip_id
        self.slug = slug


def attach_profile_to_orphan_bindings(
    conn: psycopg.Connection, trip_id: str, hermes_profile: str
) -> int:
    """Gives the trip's companion to every open binding that has none.

    A binding can legitimately exist without a profile (migration 0043): routing
    and the assistant behind it are separate components. The gap is what happens
    when the profile arrives LATER — nothing went back for the bindings made
    before it.

    Live on 2026-09-07: the organizer bound their family group with a token
    while the companion did not yet exist, so the row stored NULL. The companion
    was installed twenty minutes later, on a retry, and bound only the
    organizer's DM. The group kept answering "I'm still finishing your
    assistant" — honestly, and permanently, because nothing was ever going to
    finish it for that chat.

    One companion serves every chat on its trip, so a binding orphaned by
    ordering is simply out of date. Scoped to this trip's OWN open bindings, and
    only those with no profile: a chat pointing at some other profile is a
    decision, not a gap, and is left alone.
    """
    with conn.cursor() as cur:
        cur.execute(
            """
            UPDATE control_plane.telegram_chat_bindings
               SET hermes_profile = %s
             WHERE trip_id = %s
               AND closed_at IS NULL
               AND hermes_profile IS NULL
            """,
            (hermes_profile, trip_id),
        )
        return cur.rowcount or 0


def link_organizer_person(
    conn: psycopg.Connection,
    trip_id: str,
    telegram_user_id: str,
    participant_username: str,
    display_name: str | None,
) -> bool:
    """Records WHO the chat being bound belongs to, not just where it routes.

    `bind_chat_to_trip` answers "which companion serves this chat". This
    answers "and whose chat is it" — the join that was missing, between the
    participant `_resolve_organizers` already picked out of the intake and the
    chat id the binding is about to use. Both are in hand in the same
    transaction; until 2026-09-12 nothing put them in the same row, so the
    assistant could route a message perfectly and still have no idea it was
    talking to the organizer (migration 0051 has the full story).

    Private-chat ids only. A group id is not a person, and the one place this
    is called from passes the organizer's own chat — but the schema and this
    guard both say so, because the next caller will be a family member binding
    themselves and "whoever spoke in the group" is exactly the mistake to make
    impossible rather than to avoid.

    Returns whether a row is now there. Non-fatal by construction: a trip whose
    identity link fails still routes, exactly as every trip did before this
    existed.
    """
    if not telegram_user_id.isdigit() or not participant_username:
        return False
    with conn.transaction():
        with conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO control_plane.trip_person_links
                  (id, trip_id, telegram_user_id, participant_username,
                   display_name, role, verified_via)
                VALUES (%s, %s, %s, %s, %s, 'organizer', 'interview_chat')
                ON CONFLICT (trip_id, telegram_user_id) DO UPDATE
                   SET participant_username = EXCLUDED.participant_username,
                       display_name = EXCLUDED.display_name,
                       role = EXCLUDED.role
                """,
                (
                    f"tpl_{secrets.token_hex(16)}",
                    trip_id,
                    telegram_user_id,
                    participant_username,
                    display_name,
                ),
            )
    return True


def _record_trip_companion(
    conn: psycopg.Connection, trip_id: str, hermes_profile: str
) -> None:
    """Writes the companion this trip was built with onto the trip itself.

    Separate from any binding on purpose (migration 20260922060000): routing can be
    refused, closed or moved, and none of that changes which profile was
    installed for this trip.
    """
    with conn.transaction():
        with conn.cursor() as cur:
            cur.execute(
                """
                UPDATE control_plane.trips
                SET    hermes_profile = %s, updated_at = now()
                WHERE  id = %s AND hermes_profile IS DISTINCT FROM %s
                """,
                (hermes_profile, trip_id, hermes_profile),
            )


def bind_chat_to_trip(
    conn: psycopg.Connection,
    chat_id: str,
    trip_id: str,
    hermes_profile: str | None,
    allow_retarget: bool = False,
) -> str:
    """Opens the binding that routes `chat_id` to `trip_id`, closing rather
    than overwriting whatever was there before.

    `hermes_profile` may be None: the chat belongs to the trip whether or not
    an assistant has been installed behind it yet (migration 0043). That is
    NOT a claim the trip is reachable — `trips.reachability` is, and it is
    written elsewhere. Binding an unserved chat is what lets the companion be
    retried later without first reconstructing routing.

    Returns the outcome as a short string for logging: "created", "unchanged",
    "profile_rebound" or "retargeted".

    Three cases, and the distinction between the last two is the whole point —
    plus a fourth that is checked before any of them, because it does not
    depend on whether a binding already exists at all:

      target trip retired -> refuse and log, always. See TripRetired. A trip
                              whose slug has been renamed `retired-<slug>-
                              <yyyymmdd>` by `teardown-trip.py` (issue #105)
                              has no deploy directory, container or Hermes
                              profile left behind it — binding a chat to it,
                              new or retargeted, only routes real messages to
                              nothing and costs every relay restart the full
                              gateway-wait timeout for a companion that can
                              never reconnect.
      no open binding      -> open one.
      same trip            -> not a reassignment. Identical profile is a
                              no-op (a re-provision of an unchanged trip);
                              a changed profile closes the old row and opens
                              a new one, so even this leaves a trail.
      a DIFFERENT trip     -> refuse, unless `allow_retarget`. See below and
                              BindingRefused.

    `allow_retarget` is the ORGANIZER'S OWN chat finishing a NEW interview, and
    only that. Dror, 2026-09-18: the newest trip is the one they just spent an
    interview on, so it is the one their chat should talk to. Before this, a
    second trip run from one chat got no introduction at all — no assistant
    name, no login, no group token — because the binding was refused and the
    introduction rides on the binding. The site link arrived alone and read
    like the assistant had simply not been built.

    NEWER ONLY, which is the safety rail: a re-provision or a repair of an
    OLDER trip must never steal the chat back from the trip the organizer moved
    on to. Compared on `trips.created_at`, so "newest" is a fact about the
    trips, not about which job happened to run last. A refusal still stands for
    every other chat — a family group actively using trip A is exactly what
    BindingRefused exists to protect, and no group binding passes this flag.

    On this branch the displaced trip is NOT stranded: `/trips` and `/switch`
    exist here, and `trips.hermes_profile` (migration 20260922060000) is what
    lets a switch back find the companion that serves it.

    Runs in one transaction and takes FOR UPDATE on the open row, so two
    provisions racing for the same chat serialise here instead of both
    believing they won. The partial unique index from migration 0029 is the
    backstop if they somehow don't.

    The retired-trip slug SELECT above has no equivalent lock: FOR UPDATE
    protects two `bind_chat_to_trip` calls racing each other, not this call
    racing a concurrent `teardown-trip.py` run — nothing here takes a lock on
    the TRIPS row, only on the binding row, so a teardown that renames the
    slug between this SELECT and the INSERT below would not be seen. Accepted
    as a narrow residual risk rather than closed: the production case this
    fix answers (issue #105) was an eight-minute gap between teardown and the
    stray binding, not a race decided by microseconds, and actually closing
    it would mean locking the trips row itself and `teardown-trip.py`
    cooperating with that lock — a bigger transactional change than this fix
    is meant to be.
    """
    with conn.transaction():
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                "SELECT slug FROM control_plane.trips WHERE id = %s",
                (trip_id,),
            )
            trip_row = cur.fetchone()
            if trip_row is not None and trip_row["slug"].startswith("retired-"):
                logger.error("provisioner.binding_refused_trip_retired", extra={
                    "chat_id": chat_id,
                    "trip_id": trip_id,
                    "slug": trip_row["slug"],
                    "consequence": "no binding opened; the trip was torn down",
                })
                raise TripRetired(chat_id, trip_id, trip_row["slug"])

            cur.execute(
                """
                SELECT id, trip_id, hermes_profile
                FROM control_plane.telegram_chat_bindings
                WHERE chat_id = %s AND closed_at IS NULL
                FOR UPDATE
                """,
                (chat_id,),
            )
            existing = cur.fetchone()

            retargeted = False
            if existing is not None:
                if existing["trip_id"] != trip_id:
                    if not (
                        allow_retarget
                        and _trip_is_newer(conn, trip_id, existing["trip_id"])
                    ):
                        raise BindingRefused(chat_id, existing["trip_id"], trip_id)
                    retargeted = True
                elif existing["hermes_profile"] == hermes_profile:
                    return "unchanged"

                cur.execute(
                    """
                    UPDATE control_plane.telegram_chat_bindings
                    SET closed_at = now(), closed_reason = %s
                    WHERE id = %s
                    """,
                    (
                        "retargeted_to_newer_trip" if retargeted else "profile_rebound",
                        existing["id"],
                    ),
                )
            cur.execute(
                """
                INSERT INTO control_plane.telegram_chat_bindings
                  (id, chat_id, trip_id, hermes_profile)
                VALUES (%s, %s, %s, %s)
                """,
                (_generate_binding_id(), chat_id, trip_id, hermes_profile),
            )
            if existing is None:
                return "created"
            return "retargeted" if retargeted else "profile_rebound"


def _bound_trip_id(conn: psycopg.Connection, chat_id: str) -> str | None:
    """The trip this chat routes to right now, for the record. Read before a
    retarget, because afterwards nothing remembers what it displaced."""
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            "SELECT trip_id FROM control_plane.telegram_chat_bindings "
            "WHERE chat_id = %s AND closed_at IS NULL",
            (chat_id,),
        )
        row = cur.fetchone()
    return row["trip_id"] if row else None


def _trip_is_newer(
    conn: psycopg.Connection, trip_id: str, than_trip_id: str
) -> bool:
    """Was `trip_id` created after `than_trip_id`?

    The question `allow_retarget` actually turns on. A trip whose row cannot be
    read is not newer — unknown is not a licence to take someone's chat.
    """
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            "SELECT id, created_at FROM control_plane.trips WHERE id IN (%s, %s)",
            (trip_id, than_trip_id),
        )
        created = {row["id"]: row["created_at"] for row in cur.fetchall()}
    mine, theirs = created.get(trip_id), created.get(than_trip_id)
    return mine is not None and theirs is not None and mine > theirs


class _LeaseHeartbeat:
    """Renews a claimed job's lease on a background thread while run_once()
    works the job.

    run_once() is single-threaded and blocks on multi-minute SSH subprocesses
    during a real provision — the container bootstrap alone has a 900s ceiling
    — so without this the lease can expire under a perfectly healthy run and
    recoverStaleLeases re-queues the job, producing a second provision. The
    thread renews every `interval_seconds`; if the renewing UPDATE ever matches
    no row the lease is no longer ours (stolen, or the job already moved on)
    and the thread stops. Transient DB errors are logged and retried until
    stop().

    Used as a context manager so start/stop is exception-safe.
    """

    def __init__(
        self,
        db_url: str,
        job_id: str,
        worker_id: str,
        lease_seconds: float,
        interval_seconds: float,
    ) -> None:
        self._db_url = db_url
        self._job_id = job_id
        self._worker_id = worker_id
        self._lease_seconds = lease_seconds
        self._interval_seconds = interval_seconds
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self.lease_lost = False

    def __enter__(self) -> "_LeaseHeartbeat":
        self._thread = threading.Thread(
            target=self._loop,
            name=f"lease-heartbeat-{self._job_id}",
            daemon=True,
        )
        self._thread.start()
        return self

    def __exit__(self, *_exc: object) -> None:
        self._stop.set()
        if self._thread is not None:
            self._thread.join(timeout=5)

    def _loop(self) -> None:
        # wait() at the top: the claim already set lease_expires_at and
        # last_heartbeat_at, so the first renewal is only due one interval in.
        # A fast job (every unit test) stops before this first wait returns and
        # never opens a connection here.
        while not self._stop.wait(self._interval_seconds):
            try:
                with psycopg.connect(self._db_url) as conn:
                    with conn.cursor() as cur:
                        cur.execute(
                            """
                            UPDATE control_plane.jobs
                            SET    lease_expires_at = now() + make_interval(secs => %s::float8),
                                   last_heartbeat_at = now(),
                                   updated_at = now()
                            WHERE  id = %s AND lease_owner = %s AND state = 'leased'
                            """,
                            (self._lease_seconds, self._job_id, self._worker_id),
                        )
                        if cur.rowcount == 0:
                            # The job is no longer 'leased' by us: either it
                            # just completed (a beat racing _complete/_fail at
                            # the tail — harmless) or the lease was stolen. The
                            # thread's job is only to renew, so either way it
                            # stops; _complete/_fail's own lease guards and
                            # recoverStaleLeases are the real safety net.
                            logger.info(
                                "provisioner.heartbeat_stopping_lease_not_held",
                                extra={"job_id": self._job_id},
                            )
                            self.lease_lost = True
                            return
            except Exception:  # transient DB blip — keep beating until stop()
                logger.warning(
                    "provisioner.heartbeat_failed",
                    exc_info=True,
                    extra={"job_id": self._job_id},
                )


def _organizer_chat_ids(cur: Any, trip_id: str) -> tuple[str | None, str | None]:
    """The chat a trip's organizer is reached in — see the preference order in `_complete`.

    One query for provisioning and for `reconcile_companion`, so a trip repaired
    later is introduced in exactly the chat a normal run would have chosen.
    `_fail` keeps its own, keyed by the job rather than the trip.
    """
    cur.execute(
        """
    SELECT ui.provider_subject_id,
           s.telegram_chat_id AS interview_chat_id,
           t.notification_chat_id_hint
    FROM control_plane.trip_memberships tm
    JOIN control_plane.trips t ON t.id = tm.trip_id
    LEFT JOIN control_plane.user_identities ui
      ON ui.user_id = tm.user_id AND ui.provider = 'telegram'
    LEFT JOIN LATERAL (
        SELECT telegram_chat_id
        FROM control_plane.intake_sessions
        WHERE trip_id = tm.trip_id AND telegram_chat_id IS NOT NULL
        ORDER BY updated_at DESC
        LIMIT 1
    ) s ON TRUE
    WHERE tm.trip_id = %s AND tm.role = 'owner' AND tm.status = 'active'
    LIMIT 1
    """,
        (trip_id,),
    )
    row = cur.fetchone()
    if not row:
        return None, None
    # Only these two values have authenticated provenance. The hint may receive
    # a notification, but must never establish a routing or person identity.
    verified = row["provider_subject_id"] or row["interview_chat_id"]
    return verified, verified or row["notification_chat_id_hint"]


def _organizer_recipient_chat_id(cur: Any, trip_id: str) -> str | None:
    """The delivery recipient, which may use the unverified hint as fallback."""
    return _organizer_chat_ids(cur, trip_id)[1]


_PORTAL_DNS_LABEL = r"[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?"
_PORTAL_PORT = r"(?::(?P<port>[1-9][0-9]{0,4}))?"
_PORTAL_OCTET = r"(?:0|[1-9][0-9]{0,2})"
_PORTAL_HTTPS = re.compile(rf"https://(?P<host>{_PORTAL_DNS_LABEL}(?:\.{_PORTAL_DNS_LABEL})*){_PORTAL_PORT}/?")
_PORTAL_LOOPBACK = re.compile(rf"http://(?P<host>localhost|127(?:\.{_PORTAL_OCTET}){{3}}|\[::1\]){_PORTAL_PORT}/?")


def normalize_portal_origin(value: str | None) -> str | None:
    """The portal's origin as a trip site may be told it (canonical form), or None.

    It is what the control plane calls `web.public_origin`, and it must be
    refused here for exactly the inputs the trip site refuses
    (`safePortalOrigin` in server/control-plane-auth.js), so that a bad value is
    reported by the worker's WARNING instead of being written and silently
    ignored at the site. The rule is decided on the raw text: https://<ASCII DNS
    name>[:port] or http://<loopback>[:port], at most one trailing slash. No
    userinfo, path, query, fragment, backslash, %-escape, whitespace, Unicode (a
    host or a digit), trailing dot or leading-zero port; the last label of a name
    is not all digits. Both validators are driven by
    tests/fixtures/portal-origin-cases.json. The canonical form is lower-case,
    with the default port and the slash dropped, and is not stripped of
    surrounding whitespace: whitespace is a refusal."""
    if not isinstance(value, str) or not value or len(value) > 2048:
        return None
    match = _PORTAL_HTTPS.fullmatch(value)
    secure = match is not None
    if not match:
        match = _PORTAL_LOOPBACK.fullmatch(value)
    if not match:
        return None
    host = match.group("host").lower()
    port = match.group("port")
    if secure and host.rsplit(".", 1)[-1].isdigit():
        return None
    if not secure and host.startswith("127."):
        if any(int(octet) > 255 for octet in host.split(".")):
            return None
    if port is not None and int(port) > 65535:
        return None
    default = "443" if secure else "80"
    suffix = f":{port}" if port is not None and port != default else ""
    return f"{'https' if secure else 'http'}://{host}{suffix}"


class ProvisionerWorker:
    """Claims one approved provision job at a time, transforms intake to
    trip.config.json, deploys via the deploy adapter, and records the result.

    All DB operations are direct PostgreSQL — the worker does not call the
    TypeScript API. The claim/complete/fail logic mirrors job-queue.ts exactly:
    approval is consumed only at terminal events (success or exhausted failure).
    """

    # Covers the 900s single-remote-command ceiling (SubprocessSshTransport in
    # provisioning/adapters.py) even if the heartbeat thread stalls. A running
    # job's lease is renewed every HEARTBEAT_INTERVAL_SECONDS on a side thread
    # (see _LeaseHeartbeat), so a genuinely long healthy provision never loses
    # its lease; a dead worker's lease still expires within LEASE_SECONDS of its
    # last beat and recoverStaleLeases reclaims it.
    LEASE_SECONDS = 900
    HEARTBEAT_INTERVAL_SECONDS = 60
    DEFAULT_WORKER_ID_PREFIX = "provisioner"

    def __init__(
        self,
        db_url: str,
        deploy: DeployAdapter,
        worker_id: str | None = None,
        companion: CompanionProfileAdapter | None = None,
        mcp_bridge: McpBridgeAdapter | None = None,
        enrich: EnrichFn | None = None,
        repo_root: str | None = None,
        materialize: MaterializeFn | None = None,
        operator_chat_id: str | None = None,
        document_store_dir: str | None = None,
        verification_http_get: "verification.HttpGetFn | None" = None,
        verification_retry_attempts: int | None = None,
        verification_retry_delay_s: float | None = None,
        verification_sleep: "verification.SleepFn | None" = None,
        portal_origin: str | None = None,
    ) -> None:
        self._db_url = db_url
        # The control plane's web.public_origin (CONTROL_PLANE_PORTAL_ORIGIN),
        # told to each trip site in its identity sidecar so an organizer who
        # opens the trip on its own hostname still has a way back to the
        # dashboard. Unset leaves it out (the site then shows no link for a
        # direct login); a value that is not a plain origin is dropped LOUDLY
        # rather than written, because the symptom of a missing link is silence.
        configured = portal_origin if portal_origin is not None else os.environ.get("CONTROL_PLANE_PORTAL_ORIGIN", "")
        self._portal_origin = normalize_portal_origin(configured)
        if configured.strip() and not self._portal_origin:
            logger.warning(
                "provisioner.portal_origin_invalid: CONTROL_PLANE_PORTAL_ORIGIN is not a plain https origin; "
                "trip sites will not show an organizer dashboard link to a direct login"
            )
        elif not configured.strip():
            logger.info(
                "provisioner.portal_origin_unset: CONTROL_PLANE_PORTAL_ORIGIN is not set; "
                "trip sites built or redeployed now will not show an organizer dashboard link to a direct login"
            )
        # Where the control plane keeps uploaded originals (DOCUMENT_STORE_DIR,
        # the same root the relay writes to). Unset: a trip is provisioned with
        # no source documents, exactly as before documents were kept at all.
        self._document_store_dir = document_store_dir or os.environ.get("DOCUMENT_STORE_DIR") or None
        self._deploy = deploy
        # Raw Telegram chat id for the operator's own copy of the provisioning
        # outcome. None (the default, and every existing test) enqueues no
        # operator row at all — the organizer notification is unaffected either
        # way, and nothing in the job path reads these rows back.
        self._operator_chat_id = operator_chat_id or None
        self._worker_id = worker_id or f"{self.DEFAULT_WORKER_ID_PREFIX}_{secrets.token_hex(8)}"
        self._companion = companion or NullCompanionProfileAdapter()
        self._mcp_bridge = mcp_bridge or NullMcpBridgeAdapter()
        # Default is a no-op passthrough: destination enrichment makes live
        # HTTP calls, so it stays off unless __main__ wires enrich_config in,
        # matching how compute/mcp_bridge default to their Null adapters.
        self._enrich = enrich or (lambda config, destination: config)
        # Where to check out a promoted release's source_revision from. Same
        # value ShellDeployAdapter uses as its fallback REPO_ROOT.
        self._repo_root = repo_root or os.environ.get("PROVISIONER_REPO_ROOT") or os.environ.get("REPO_ROOT", "")
        self._materialize = materialize or (
            lambda revision, digest: materialize_release_source(self._repo_root, revision, digest)
        )
        # Explicit override first, then whatever the deploy adapter itself
        # knows how to answer for the URL it just handed back (FakeDeployAdapter
        # in tests implements `http_get` for exactly this reason — it is the
        # one object that knows its own invented URL is not real), then a real
        # network GET. Unlike companion/mcp_bridge this signal needs no LAN/SSH
        # infra a deployment might lack — every `private_url` is reachable the
        # same way an organizer's own browser reaches it — so the real check is
        # ON by default in every deployment, with no extra wiring required.
        self._verification_http_get = (
            verification_http_get or getattr(deploy, "http_get", None) or verification.default_http_get
        )
        # #review 2026-10-03: injectable for the same reason verification_http_get
        # is — a FakeDeployAdapter's http_get answers instantly, in-memory, so a
        # test deliberately simulating an unhealthy site must not ALSO wait
        # through the real production retry budget (up to a minute of real
        # time.sleep) to prove the gate still fails. Defaults are the real
        # values; every existing test that does not override these keeps its
        # old, fast, unretried behavior.
        self._verification_retry_attempts = (
            verification_retry_attempts if verification_retry_attempts is not None else VERIFICATION_RETRY_ATTEMPTS
        )
        self._verification_retry_delay_s = (
            verification_retry_delay_s if verification_retry_delay_s is not None else VERIFICATION_RETRY_DELAY_S
        )
        self._verification_sleep = verification_sleep or time.sleep

    # ── public API ──────────────────────────────────────────────────────────────

    def run_once(self) -> bool:
        """Claim and process one provision job. Returns True if a job was found."""
        with psycopg.connect(self._db_url, row_factory=dict_row) as conn:
            claim = self._claim(conn)
            if claim is None:
                return False

            job_id = claim["job_id"]
            trip_id = claim["trip_id"]
            plan_id = claim["plan_id"]
            attempt = claim["attempt"]

            # Renew the lease on a side thread for the life of the job — the
            # body below blocks on multi-minute SSH subprocesses and must not
            # let a healthy run's lease lapse into a re-queue.
            with _LeaseHeartbeat(
                self._db_url, job_id, self._worker_id,
                self.LEASE_SECONDS, self.HEARTBEAT_INTERVAL_SECONDS,
            ):
                self._work_claimed_job(conn, job_id, trip_id, plan_id, attempt)

        return True

    def _work_claimed_job(
        self,
        conn: psycopg.Connection,
        job_id: str,
        trip_id: str,
        plan_id: str,
        attempt: int,
    ) -> None:
        try:
            # Load plan.desired to get intake_version_id.
            plan_desired = self._load_plan_desired(conn, plan_id)
            intake_version_id = plan_desired.get("intake_version_id")
            if not intake_version_id:
                raise ValueError("plan.desired missing intake_version_id")

            # Load trip slug.
            slug = self._load_trip_slug(conn, trip_id)

            # Load intake answers from intake_versions.data.
            answers = self._load_intake_data(conn, intake_version_id)
            # And the documents that version was confirmed with, with which
            # answer each one supports.
            manifest = self._load_intake_source_document(conn, intake_version_id)

            # Transform to trip.config.json. The language comes from the
            # intake VERSION, not the session — the session does not survive a
            # reset or a correction, and this runs long after either.
            # The trip's switches, read once and used twice: the transformer (whether a stored travel style reaches the
            # companion, `backpacker_trips`) and the deployed config's `features` block below.
            features = resolve_features(conn, trip_id)
            config = transform_intake(
                answers,
                language=self._load_intake_language(conn, intake_version_id),
                features=features,
            )

            # Deterministic destination enrichment (Sprint 4.5): currency /
            # emergency numbers for the country, lat-lng per phase, a hero
            # photo per phase — each from a keyless public API. The default
            # is a passthrough; __main__ injects the live enrich_config.
            # It self-guards, but a provision job must never fail on an
            # enrichment miss, so wrap it again here.
            try:
                config = self._enrich(config, intake_destination(answers))
            except Exception:  # pragma: no cover - enrich_config self-guards
                logger.warning("provisioner.enrichment_failed", exc_info=True)
            # A trip with no usable zone runs on UTC and looks complete; say so
            # here, where the trip id is known, whichever way enrichment went.
            warn_if_unresolved(config, trip_id=str(trip_id), destination=intake_destination(answers))

            # Sidecar files that live beside trip.config.json in the trip
            # dir. trivia_questions.json is always written empty: control-
            # plane trips ship without trivia (documented descope in
            # docs/onboarding-mvp-sprint-plan.md, Sprint 4.5), and an empty
            # file stops the trip server erroring on every boot.
            # bookings.json carries the phase hotels and the travel_anchors
            # the interview captured, which the config itself drops.
            sidecars: dict[str, Any] = {"trivia_questions.json": []}
            # Private identity sidecar: never part of the public trip config.
            # The transformer resolves organizer_identity to exactly one local
            # participant. Ambiguity disables portal handoff, never guesses.
            organizers = (config.get("agent") or {}).get("organizers", [])
            with conn.cursor(row_factory=dict_row) as identity_cur:
                identity_cur.execute(
                    "SELECT user_id FROM control_plane.trip_memberships "
                    "WHERE trip_id = %s AND role = 'owner' AND status = 'active'",
                    (trip_id,),
                )
                owners = identity_cur.fetchall()
            owner = ({"userId": owners[0]["user_id"], "username": organizers[0]}
                     if len(owners) == 1 and len(organizers) == 1 else None)
            sidecars["control-plane.identity.json"] = {
                "version": 1, "tripId": trip_id, "owner": owner,
                # Rewritten on every provision, so a trip built before this
                # existed learns it at its next redeploy. Absent when unset.
                **({"portalOrigin": self._portal_origin} if self._portal_origin else {}),
            }

            # The confirmed version's source documents: published beside the
            # config, the voucher that supplied a stay shown on its hotel card,
            # a ticket on its booking, and everything each document supports
            # in documents.json.
            trip_documents = load_trip_documents(conn, trip_id, manifest, self._document_store_dir)
            links = build_document_links(
                config, answers, manifest, {doc.document_id: doc for doc in trip_documents},
            )
            for phase in config.get("phases") or []:
                stay_file = links.for_phase(str(phase.get("id")))
                if stay_file and isinstance(phase.get("accommodation"), dict):
                    phase["accommodation"]["pdf"] = stay_file

            bookings = derive_bookings(config, answers, links)
            if bookings:
                sidecars["bookings.json"] = bookings
            if trip_documents:
                sidecars["documents.json"] = documents_manifest(links, bookings)

            # The slug assigned at signup approval is a placeholder — the
            # destination and dates were not known yet. Now that the intake
            # is confirmed, promote it to the one the family will see.
            slug = self._promote_draft_slug(conn, trip_id, slug, answers)

            # Deploy the exact source the promoted release was scanned at, not
            # whatever is in the worker's repo checkout. A manifest-backed
            # release (release_verified) is materialized and digest-verified; the
            # hand-seeded dev release has no manifest and no real digest, so it
            # falls back to REPO_ROOT with a warning.
            source_dir = self._materialize_release_if_verified(plan_desired, job_id)

            # Per-trip feature switches (#567 S2): what this deploy writes into the
            # trip's files carries a `features` block — exactly the registered
            # switches that are on for THIS trip, each the literal true. Resolved
            # once, before the transformer ran, and in SQL (one resolution, one answer).
            # Added to the DEPLOYED copy only: `config` stays what the transformer
            # built, which is what the plan snapshot, the verification gate and the
            # review read. A deploy overwrites the trip's config (--sync-config), so
            # without this a re-provision would silently switch every feature off.
            # A failed read is an empty block (every switch off), never a failed job.
            deploy_config = with_features(config, features)
            try:
                # first_provision (from plan.desired, computed by the planner)
                # tells the compute adapter whether this trip has ever been
                # provisioned successfully — if not, any leftover per-trip NFS
                # data is debris from a failed earlier attempt and is cleared so
                # the freshly seeded users/config take.
                private_url = self._deploy.deploy(
                    slug, deploy_config,
                    first_provision=bool(plan_desired.get("first_provision", False)),
                    sidecars=sidecars,
                    source_dir=source_dir,
                    documents=trip_documents,
                    # Names the trip's data directory on a FIRST provision; an
                    # existing trip's directory comes from its topology file.
                    trip_id=trip_id,
                    # The release's own digest, only when it is a verified one: a vm-container trip runs the
                    # image built from exactly that sealed tree, and the dev-seed release (a placeholder
                    # digest, no manifest) has none. An LXC trip ignores it.
                    release_digest=(
                        plan_desired.get("release_artifact_digest") if plan_desired.get("release_verified") else None
                    ),
                )
            finally:
                if source_dir:
                    shutil.rmtree(source_dir, ignore_errors=True)

            # The login password THIS trip's site was built with, read back from
            # the site itself so the organizer is told the value it accepts
            # (first provision: the one just generated; re-provision: the one
            # people already use). Per trip - there is no deployment-wide one.
            # Held in a local and passed on; never logged.
            site_password = self._site_login_password(slug)
            # Which kind of exchange key the site holds, as its container
            # reports it (None: not known, leave the route's as it is).
            trip_key = self._site_trip_key(slug)

            # Verification aggregator (Sprint 6, docs/sprint6-tracks.md:472):
            # a real gate before `ready_private`, not the unconditional UPDATE
            # that used to be here. Hard-gates on the three signals checkable
            # now that the site is actually deployed — release compatibility,
            # runtime health, rendered data — and records (never fabricates)
            # the other three. Raises VerificationFailed (safe_error_code
            # VERIFICATION_FAILED) on a hard-gate miss, caught by this
            # function's own handler below exactly like a materialize
            # failure: the job fails/retries and the trip stays where it was.
            # See verification.py's module docstring for why isolation,
            # messaging binding and backup checkpoint are not hard-gated yet.
            deployment_ref = plan_desired.get("release_source_revision") or plan_desired.get("release_id")
            # Where the gateway will reach this trip (None for a trip whose
            # topology gives no usable address, which keeps its old route row).
            route = self._route_for(slug)
            # A wildcard-routed trip is reachable by its hostname only THROUGH the
            # gateway, and the gateway routes only a trip whose runtime_routes row
            # says so - which is written below, in the transaction that marks the
            # trip ready. Probing the public name here would ask a door that
            # cannot open yet, so such a trip is verified at its own address: the
            # same /api/health, roster and deployment-nonce checks, one hop closer.
            verification_url = (
                route.upstream_url if route is not None and route.routing == "wildcard" else private_url
            )
            # #review 2026-10-03 [P2], round 1: rendered_data used to accept
            # ANY reachable trip's nonempty roster, so a misrouted
            # private_url (a stale ingress entry, two trips racing onto the
            # same address) could pass this check against another trip's
            # data entirely. expected_usernames is THIS deploy's own
            # participant list.
            # #review 2026-10-03 [P2], round 2: usernames alone do not
            # identify the TRIP -- a second trip for the same family shares
            # them. expected_deployment_nonce (THIS deploy's own
            # config["meta"]["deploymentNonce"], generated fresh per render
            # by transformer.py) cannot collide between two distinct real
            # trips, or two distinct deploys, the way a roster can. Carries
            # no information about the trip itself (#review 2026-10-06 [N1]
            # -- this used to be the deploy's own departure/returnDate,
            # served back by an unauthenticated route; see verification.py's
            # docstring for why that leaked real information and this
            # doesn't).
            expected_usernames = frozenset(
                p.get("username") for p in (config.get("participants") or [])
                if isinstance(p, dict) and p.get("username")
            )
            meta = config.get("meta") or {}
            verification.gate_ready_private(
                conn, trip_id=trip_id, deployment_ref=deployment_ref,
                plan_desired=plan_desired, private_url=verification_url,
                http_get=self._verification_http_get,
                expected_usernames=expected_usernames,
                expected_deployment_nonce=meta.get("deploymentNonce"),
                retry_attempts=self._verification_retry_attempts,
                retry_delay_s=self._verification_retry_delay_s,
                sleep=self._verification_sleep,
            )

            # Commit success.
            self._complete(
                conn, job_id, plan_id, trip_id, private_url,
                slug=slug, config=config, intake_version_id=intake_version_id,
                deployment_ref=deployment_ref, site_password=site_password,
                route=route, trip_key=trip_key,
            )

            # Hand the deployed plan to the post-deploy review pass
            # (control-plane/api/src/plan-review.ts). Deliberately AFTER
            # _complete and in its own transaction: this worker can be newer
            # than the schema it is talking to, and an UPDATE naming a column
            # that migration 0050 has not added yet would abort the
            # transaction that marks the job succeeded — turning a finished
            # deploy into a failed one over a nice-to-have. Same posture as
            # the enrichment call above: never fatal.
            self._record_plan_snapshot(conn, trip_id, config)
            self._record_release(conn, trip_id, plan_id)

            logger.info(
                "provisioner.job_succeeded",
                extra={"job_id": job_id, "trip_id": trip_id, "attempt": attempt},
            )

        except Exception as exc:
            error_code = getattr(exc, "safe_error_code", None) or "PROVISIONER_ERROR"
            logger.warning(
                "provisioner.job_failed",
                extra={"job_id": job_id, "error_code": error_code, "attempt": attempt},
                exc_info=True,
            )
            self._fail(conn, job_id, plan_id, error_code)

    def _site_login_password(self, slug: str) -> str | None:
        """Ask the deploy adapter for this trip's site password. An adapter that
        has no such notion (a fake, a hand-built trip) simply reports none."""
        reader = getattr(self._deploy, "site_login_password", None)
        return reader(slug) if callable(reader) else None

    def _site_trip_key(self, slug: str) -> str | None:
        """Ask the deploy adapter which kind of exchange key this trip's site
        holds. An adapter with no such notion (a fake, a hand-built trip) says
        nothing, and the route keeps the kind it has."""
        reader = getattr(self._deploy, "site_trip_key", None)
        answer = reader(slug) if callable(reader) else None
        return answer if answer in ("shared", "derived") else None

    def _site_bridge_check(self, slug: str) -> "tuple[bool, str] | None":
        """The trip site -> shared bridge check (verification.SITE_TO_BRIDGE), or None when the deploy
        adapter has none to make (a fake, a hand-built trip, no shared bridge configured)."""
        reader = getattr(self._deploy, "verify_site_bridge", None)
        return reader(slug) if callable(reader) else None

    def _materialize_release_if_verified(
        self, plan_desired: Mapping[str, Any], job_id: str,
    ) -> str | None:
        """A checkout dir for a manifest-backed release's source_revision, or
        None to deploy from REPO_ROOT. A materialize failure (unreachable
        revision, digest mismatch) is fatal — it carries a safe_error_code so
        the job records why rather than deploying unverified code."""
        revision = plan_desired.get("release_source_revision")
        if not revision:
            return None
        if not plan_desired.get("release_verified"):
            # The dev-seed release (migration 0016): no manifest, artifact_digest
            # is a placeholder. Deploy REPO_ROOT as before, but say so.
            logger.warning(
                "provisioner.release_unverified",
                extra={"job_id": job_id, "release_source_revision": revision},
            )
            return None
        digest = plan_desired.get("release_artifact_digest")
        try:
            return self._materialize(revision, digest)
        except ReleaseSourceError:
            raise
        except Exception as exc:  # pragma: no cover - defensive
            exc.safe_error_code = "RELEASE_MATERIALIZE_FAILED"  # type: ignore[attr-defined]
            raise

    # ── DB operations (mirror job-queue.ts) ────────────────────────────────────

    def _claim(self, conn: psycopg.Connection) -> dict | None:
        # Also excludes a suspended trip's jobs (`trips.suspended_at`,
        # migration 20261003060350, Sprint 6 slice 2 admin dashboard) — kept
        # identical to job-queue.ts's claimJob() per this class's own
        # docstring ("the claim/complete/fail logic mirrors job-queue.ts
        # exactly"), including the same fix: `t` is named in `FOR UPDATE OF`
        # alongside `j`/`pa` so `SKIP LOCKED` also covers it. Without `t`
        # here a concurrent suspendTrip()'s own `SELECT ... FOR UPDATE` on
        # the trips row would not block or skip this claim at all — proven
        # live (#review 2026-10-03): this exact query claimed a job in 0.05s
        # while a held suspend transaction on that trip was still 4s from
        # committing. With `t` locked too, that claim now SKIPs the row
        # instead while the suspend is in flight.
        with conn.transaction():
            with conn.cursor(row_factory=dict_row) as cur:
                cur.execute(
                    """
                    SELECT j.id AS job_id, j.trip_id, j.plan_id,
                           p.digest AS plan_digest, j.attempt, j.max_attempts
                    FROM   control_plane.jobs j
                    JOIN   control_plane.plans p ON p.id = j.plan_id
                    JOIN   control_plane.plan_approvals pa ON pa.plan_id = j.plan_id
                    JOIN   control_plane.trips t ON t.id = j.trip_id
                    WHERE  j.state = 'queued'
                      AND  j.job_type = 'provision'
                      AND  pa.used_at IS NULL
                      AND  pa.expires_at > now()
                      AND  pa.plan_digest = p.digest
                      AND  t.suspended_at IS NULL
                      -- its owner asked for it to be deleted (trip-deletion-request.ts)
                      AND  t.deletion_requested_at IS NULL
                      -- a requeued job waits out its retry backoff
                      -- (RETRY_BACKOFF_*); NULL for a job never yet failed
                      AND  (j.lease_expires_at IS NULL OR j.lease_expires_at <= now())
                    ORDER BY j.created_at
                    LIMIT  1
                    FOR UPDATE OF j, pa, t SKIP LOCKED
                    """,
                )
                row = cur.fetchone()
                if row is None:
                    return None

                lease_expires_at = time.time() + self.LEASE_SECONDS
                cur.execute(
                    """
                    UPDATE control_plane.jobs
                    SET    state = 'leased',
                           lease_owner = %s,
                           lease_expires_at = to_timestamp(%s),
                           last_heartbeat_at = now(),
                           attempt = attempt + 1,
                           updated_at = now()
                    WHERE  id = %s
                    """,
                    (self._worker_id, lease_expires_at, row["job_id"]),
                )
                return row

    def _load_plan_desired(self, conn: psycopg.Connection, plan_id: str) -> dict:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                "SELECT desired FROM control_plane.plans WHERE id = %s",
                (plan_id,),
            )
            row = cur.fetchone()
            if row is None:
                raise ValueError(f"plan {plan_id!r} not found")
            return row["desired"]

    def _load_trip_slug(self, conn: psycopg.Connection, trip_id: str) -> str:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                "SELECT slug FROM control_plane.trips WHERE id = %s",
                (trip_id,),
            )
            row = cur.fetchone()
            if row is None:
                raise ValueError(f"trip {trip_id!r} not found")
            return row["slug"]

    def _promote_draft_slug(
        self,
        conn: psycopg.Connection,
        trip_id: str,
        current_slug: str,
        answers: Mapping[str, Any],
    ) -> str:
        """Replace a placeholder draft slug with one derived from the intake.

        Only ever rewrites a `draft-` placeholder. Once a trip carries a real
        slug, deployment config may already point at it, so it is left alone.

        Commits in its own transaction so the slug survives a later deploy
        failure — a retry then reuses the same slug instead of allocating a new
        one on every attempt. Returns the slug to deploy under.

        A name is also taken while a trip that held it has a deletion that has not
        finished closing: what is left to remove on the host is keyed by that name.
        """
        if not current_slug.startswith(DRAFT_SLUG_PREFIX):
            return current_slug

        base = derive_trip_slug(answers)
        with conn.transaction():
            with conn.cursor(row_factory=dict_row) as cur:
                for attempt in range(SLUG_COLLISION_LIMIT):
                    candidate = base if attempt == 0 else f"{base}-{attempt + 1}"
                    cur.execute(
                        "SELECT 1 FROM control_plane.trips WHERE slug = %s AND id <> %s "
                        "UNION ALL "
                        "SELECT 1 FROM control_plane.trips t "
                        "  JOIN control_plane.trip_deletion_requests q ON q.trip_id = t.id "
                        " WHERE t.slug ~ %s AND q.closed_at IS NULL",
                        (candidate, trip_id, f"^retired-{re.escape(candidate)}-[0-9]{{8}}(-[0-9]+)?$"),
                    )
                    if cur.fetchone() is not None:
                        continue
                    cur.execute(
                        "UPDATE control_plane.trips SET slug = %s WHERE id = %s",
                        (candidate, trip_id),
                    )
                    logger.info(
                        "provisioner.slug_promoted",
                        extra={"trip_id": trip_id, "slug": candidate},
                    )
                    return candidate

        raise ValueError(
            f"no free slug for base {base!r} after {SLUG_COLLISION_LIMIT} attempts"
        )

    def _enqueue_companion_intro(
        self,
        conn: "psycopg.Connection",
        trip_id: str,
        recipient_chat_id: str,
        intro_facts: dict,
    ) -> None:
        """Queues the organizer's companion introduction.

        Separate from `provisioning_complete` on purpose: that one says the SITE
        is ready and is true the moment the deploy lands. This one says the
        ASSISTANT is ready and hands over a token for binding a group to it, so
        it must not exist until the companion does.
        """
        with conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO control_plane.notification_outbox
                  (id, trip_id, kind, recipient, payload, signup_request_id,
                   notification_type, adapter, state)
                VALUES (%s, %s, 'companion_ready', %s, %s::jsonb,
                        NULL, 'companion_ready', 'provisioner', 'pending')
                """,
                (_generate_notif_id(), trip_id, recipient_chat_id, json.dumps(intro_facts)),
            )

    def _companion_intro_queued(self, conn: "psycopg.Connection", trip_id: str) -> bool:
        with conn.cursor() as cur:
            cur.execute(
                "SELECT 1 FROM control_plane.notification_outbox "
                "WHERE trip_id = %s AND notification_type = 'companion_ready' LIMIT 1",
                (trip_id,),
            )
            return cur.fetchone() is not None

    def _load_intake_language(
        self, conn: psycopg.Connection, intake_version_id: str
    ) -> str | None:
        """The language the interview was held in (migration 0046).

        NULL for every version confirmed before that column existed, which the
        transformer reads as English — the behaviour those trips already have.
        """
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                "SELECT language FROM control_plane.intake_versions WHERE id = %s",
                (intake_version_id,),
            )
            row = cur.fetchone()
            return (row or {}).get("language")

    def _load_intake_data(self, conn: psycopg.Connection, intake_version_id: str) -> dict:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                "SELECT data FROM control_plane.intake_versions WHERE id = %s",
                (intake_version_id,),
            )
            row = cur.fetchone()
            if row is None:
                raise ValueError(f"intake version {intake_version_id!r} not found")
            data = row["data"]
            if not data:
                raise ValueError(
                    f"intake version {intake_version_id!r} has no data "
                    "(was it confirmed before migration 0013?)"
                )
            return data

    def _load_intake_source_document(
        self, conn: psycopg.Connection, intake_version_id: str
    ) -> dict[str, Any] | None:
        """The document manifest an intake version was confirmed with.

        NULL for a version confirmed with no documents, and a plain
        ``{filename, text}`` for one staged on the agent path — neither names
        registry documents, and both simply produce no links.
        """
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                "SELECT source_document FROM control_plane.intake_versions WHERE id = %s",
                (intake_version_id,),
            )
            row = cur.fetchone()
        value = (row or {}).get("source_document")
        return value if isinstance(value, dict) else None

    def _load_intake_provenance(self, conn: psycopg.Connection, intake_version_id: str) -> dict[str, Any]:
        """digest/confirmed_at/schema_version for the companion-profile
        handoff's `source` block — kept separate from _load_intake_data since
        most callers only need the answers, not this provenance metadata."""
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                "SELECT digest, confirmed_at, schema_version FROM control_plane.intake_versions WHERE id = %s",
                (intake_version_id,),
            )
            row = cur.fetchone()
            if row is None:
                raise ValueError(f"intake version {intake_version_id!r} not found")
            return {
                "digest": row["digest"],
                "confirmed_at": row["confirmed_at"].isoformat(),
                "schema_version": row["schema_version"],
            }

    def _record_plan_snapshot(
        self, conn: psycopg.Connection, trip_id: str, config: Mapping[str, Any],
    ) -> None:
        """Store the trip.config.json this deploy actually shipped.

        The post-deploy plan review needs three things at once — the built
        config, the confirmed intake and the uploaded document — and until now
        the only place all three existed together was ``_work_claimed_job``,
        mid-deploy. The other two are already stored; this is the one that was
        not, because it is derivable and re-deriving it means running the
        transformer, which only exists on this side.

        Never served to a client. Same rule, and the same reason, as the trip
        site's ``sanitizeConfig()``: no raw trip.config.json value reaches a
        reader. The review is read back as findings, never as config.

        Best-effort by construction — a snapshot that does not land costs a
        review, not a deploy, so every failure is swallowed with a warning.
        The column may simply not exist yet on a database this worker is newer
        than.
        """
        try:
            with conn.transaction():
                with conn.cursor() as cur:
                    cur.execute(
                        "UPDATE control_plane.trips "
                        "SET plan_snapshot = %s::jsonb, plan_snapshot_at = now(), updated_at = now() "
                        "WHERE id = %s",
                        (json.dumps(config), trip_id),
                    )
        except Exception:
            logger.warning(
                "provisioner.plan_snapshot_failed",
                extra={"trip_id": trip_id},
                exc_info=True,
            )

    def _record_release(self, conn: psycopg.Connection, trip_id: str, plan_id: str) -> None:
        """Record which release this trip's site now runs (#568).

        ``trips.current_release_id`` is what ``scripts/trip-rollout.py`` reads as
        "the version it runs now", so a trip built or rebuilt here must say so
        from its first day, or its first rollout would start from "unknown".
        A re-provision onto a DIFFERENT release moves the old one to
        ``previous_release_id`` (the way back); onto the same release it leaves
        ``previous_release_id`` alone.

        After ``_complete`` and in its own transaction, for the reason
        ``_record_plan_snapshot`` gives: this worker can be newer than the
        schema it talks to, and an UPDATE naming a column migration
        20261114130000 has not added must cost the record, never the deploy.
        Unlike the snapshot, the loss is LOUD: a record that silently does not
        land is the very gap this column closes, so every failure — and a plan
        that names no release — is a warning with the trip id in it.
        """
        try:
            with conn.transaction():
                with conn.cursor() as cur:
                    cur.execute(
                        """
                        UPDATE control_plane.trips t
                           SET previous_release_id = CASE
                                 WHEN t.current_release_id IS NOT NULL
                                  AND t.current_release_id IS DISTINCT FROM p.release_id
                                 THEN t.current_release_id
                                 ELSE t.previous_release_id END,
                               current_release_id = p.release_id
                          FROM control_plane.plans p
                         WHERE t.id = %s AND p.id = %s AND p.release_id IS NOT NULL
                        """,
                        (trip_id, plan_id),
                    )
                    if cur.rowcount == 0:
                        logger.warning(
                            "provisioner.release_unrecorded",
                            extra={"trip_id": trip_id, "plan_id": plan_id},
                        )
        except Exception:
            logger.warning(
                "provisioner.release_record_failed",
                extra={"trip_id": trip_id, "plan_id": plan_id},
                exc_info=True,
            )

    def _route_for(self, slug: str) -> TripRoute | None:
        """The deploy adapter's answer to "where is this trip's site", if it
        has one. An adapter without `route_for` (a test double, a future
        orchestrator) records no hosts and the route row is what it always was."""
        route_for = getattr(self._deploy, "route_for", None)
        return route_for(slug) if callable(route_for) else None

    def _register_runtime_route(
        self, conn: psycopg.Connection, cur: psycopg.Cursor, trip_id: str, route: TripRoute | None,
    ) -> None:
        """Register the runtime in the same transaction that marks the
        deployment successful. Migration 0034 backfilled old jobs, but without
        this writer every newly provisioned trip stayed permanently invisible
        to the gateway, invitations, and the dashboard's real launch path.
        Re-provisioning keeps the opaque route_ref stable and only restores
        readiness - and, with a route, rewrites the trip's host and upstream.

        `public_host` / `upstream_url` are what the gateway routes the trip's
        own hostname by. They come from migration `runtime_route_hosts`: a worker
        newer than its schema must not turn a finished deploy into a failed one
        over them, EXCEPT where they are the only thing that makes the hostname
        work (a wildcard-routed trip), which fails loudly instead.
        """
        legacy = """
            INSERT INTO control_plane.runtime_routes
              (trip_id, route_ref, state)
            VALUES (%s, %s, 'ready')
            ON CONFLICT (trip_id) DO UPDATE
            SET state = 'ready', updated_at = now()
        """
        if route is None:
            cur.execute(legacy, (trip_id, _generate_route_id()))
            return

        # A row's `upstream_url` means "this trip's public name is served THROUGH the gateway" (AC-R2.5): the
        # by-host lookup routes only a row that has one, and the by-trip lookup then answers with that LAN origin
        # (AC-R1.11). So a host-routed trip, which its own proxy host still serves, records its name and NOT its
        # address - unless it was already moved behind the gateway (scripts/trip-route.py --set), in which case a
        # rebuild keeps it there and refreshes the address from the same topology that command reads.
        upstream: str | None = None

        def behind_gateway_upstream() -> str | None:
            """The upstream_url this write records: the route's for a wildcard trip or one already behind the gateway,
            None otherwise. One LAN address is one trip (boundary review of #599, F2): another trip's row that holds
            the same address and is not in use gives it up; one that is in use refuses the write, because the gateway
            would send this trip's visitors - and its key - to that trip's container."""
            with conn.transaction():
                if route.routing != "wildcard":
                    cur.execute("SELECT upstream_url FROM control_plane.runtime_routes WHERE trip_id = %s", (trip_id,))
                    found = cur.fetchone()
                    had = (found["upstream_url"] if isinstance(found, Mapping) else found[0]) if found else None
                    if not had:
                        return None
                cur.execute(
                    """
                    UPDATE control_plane.runtime_routes r
                    SET    upstream_url = NULL, updated_at = now()
                    FROM   control_plane.trips t
                    WHERE  t.id = r.trip_id AND r.trip_id <> %s AND r.upstream_url = %s
                      AND  (r.state <> 'ready' OR t.slug ~ %s)
                    RETURNING r.trip_id
                    """,
                    (trip_id, route.upstream_url, _RETIRED_SLUG),
                )
                for row in cur.fetchall():
                    logger.warning(log_fields(
                        "provisioner.route_upstream_released", trip_id=trip_id,
                        released_from_trip_id=row["trip_id"] if isinstance(row, Mapping) else row[0],
                        effect="the other trip's route row no longer names this address",
                    ))
                cur.execute(
                    "SELECT trip_id FROM control_plane.runtime_routes WHERE upstream_url = %s AND trip_id <> %s LIMIT 1",
                    (route.upstream_url, trip_id),
                )
                holder = cur.fetchone()
            if holder is not None:
                other = holder["trip_id"] if isinstance(holder, Mapping) else holder[0]
                message = log_fields(
                    "provisioner.route_upstream_refused", trip_id=trip_id, conflicting_trip_id=other,
                    reason="upstream_in_use",
                    effect="another trip's live route has this LAN address; the job fails instead of routing "
                           "this trip's name to that trip's container (check both topology.yaml files)",
                )
                logger.warning(message)
                raise RouteHostError("ROUTE_UPSTREAM_IN_USE", message)
            return route.upstream_url

        def write_hosts() -> None:
            with conn.transaction():  # a savepoint: a refused statement leaves the outer transaction usable
                cur.execute(
                    """
                    INSERT INTO control_plane.runtime_routes
                      (trip_id, route_ref, state, public_host, upstream_url)
                    VALUES (%s, %s, 'ready', %s, %s)
                    ON CONFLICT (trip_id) DO UPDATE
                    SET state = 'ready', public_host = excluded.public_host,
                        upstream_url = excluded.upstream_url, updated_at = now()
                    """,
                    (trip_id, _generate_route_id(), route.public_host, upstream),
                )

        try:
            try:
                upstream = behind_gateway_upstream()
                write_hosts()
            except psycopg.errors.UniqueViolation as exc:
                if _violated_constraint(exc) != _PUBLIC_HOST_KEY:
                    raise
                # Another trip's row holds this hostname. One that is no longer in use (suspended, pending, or a
                # retired trip's) gives it up, and the write is made once more; one that is in use does not.
                if not self._release_stale_public_host(conn, cur, trip_id, route.public_host):
                    raise
                write_hosts()
        except psycopg.errors.UndefinedColumn:
            if route.routing == "wildcard":
                raise
            logger.warning(log_fields(
                "provisioner.route_hosts_not_recorded", trip_id=trip_id, host=route.public_host,
                reason="control_plane.runtime_routes has no public_host/upstream_url columns",
                effect="the route row is written as before; apply migration runtime_route_hosts "
                       "before moving this trip behind the gateway",
            ))
            cur.execute(legacy, (trip_id, _generate_route_id()))
        except psycopg.errors.UniqueViolation as exc:
            if _violated_constraint(exc) != _PUBLIC_HOST_KEY:
                raise
            self._host_not_recordable(cur, trip_id, route, "public_host_in_use", legacy)
        except psycopg.errors.CheckViolation as exc:
            if _violated_constraint(exc) != _PUBLIC_HOST_DNS:
                raise
            self._host_not_recordable(cur, trip_id, route, "public_host_invalid", legacy)

    def _release_stale_public_host(
        self, conn: psycopg.Connection, cur: psycopg.Cursor, trip_id: str, public_host: str,
    ) -> bool:
        """Clears `public_host` and `upstream_url` on every OTHER trip's row that holds this hostname and is not
        in use: its route is not `ready` (suspended or pending: the gateway does not answer it), or its trip was
        retired (teardown renames the slug `retired-<slug>-<yyyymmdd>[-N]`, which is the only way a trip is marked
        torn down; its lifecycle_state keeps whatever it had). The whole shape is matched, not the prefix: a trip
        to "Retired in Lisbon" is `retired-in-lisbon-2026` and is not torn down (boundary review of #599, F6). A
        `ready` route of a trip that is not retired is in use, and anything this cannot tell is treated as in use. Returns whether any row was released.

        Inside the caller's transaction, so the clear stands or falls with the write that follows it. The log line
        carries both trip ids and never the hostname or an address."""
        with conn.transaction():
            cur.execute(
                """
                UPDATE control_plane.runtime_routes r
                SET    public_host = NULL, upstream_url = NULL, updated_at = now()
                FROM   control_plane.trips t
                WHERE  t.id = r.trip_id AND r.trip_id <> %s AND r.public_host = %s
                  AND  (r.state <> 'ready' OR t.slug ~ %s)
                RETURNING r.trip_id, r.state, (t.slug ~ %s) AS retired
                """,
                (trip_id, public_host, _RETIRED_SLUG, _RETIRED_SLUG),
            )
            released = cur.fetchall()
        for row in released:
            other, state, retired = (row["trip_id"], row["state"], row["retired"]) if isinstance(row, Mapping) else row
            logger.warning(log_fields(
                "provisioner.route_host_released", trip_id=trip_id, released_from_trip_id=other,
                reason="trip_retired" if retired else f"route_{state}",
                effect="the other trip's route row no longer names this hostname",
            ))
        return bool(released)

    def _host_not_recordable(
        self, cur: psycopg.Cursor, trip_id: str, route: TripRoute, reason: str, legacy: str,
    ) -> None:
        """The hostname cannot be recorded for this trip: in use by another trip's live route, or not a name
        the column accepts. A host-routed trip does not need it recorded to work, so its job is not failed: the
        row is written without the host columns and the line says why. A wildcard trip has no other way in, so
        its job fails, naming the other trip when there is one. The refused statement was rolled back by its
        savepoint, so the outer transaction (the ready_private mark, the job's own success) is still usable."""
        other: str | None = None
        if reason == "public_host_in_use":
            cur.execute(
                "SELECT trip_id FROM control_plane.runtime_routes WHERE public_host = %s AND trip_id <> %s",
                (route.public_host, trip_id),
            )
            found = cur.fetchone()
            if found is not None:
                other = found["trip_id"] if isinstance(found, Mapping) else found[0]
        if route.routing == "wildcard":
            code = "ROUTE_PUBLIC_HOST_IN_USE" if reason == "public_host_in_use" else "ROUTE_PUBLIC_HOST_INVALID"
            message = log_fields(
                "provisioner.route_host_refused", trip_id=trip_id, reason=reason, conflicting_trip_id=other,
                effect="a wildcard-routed trip has no other route, so the job fails instead of finishing unrouted",
            )
            logger.warning(message)
            # `from None`: the database's DETAIL quotes the other row, upstream address included.
            raise RouteHostError(code, message) from None
        logger.warning(log_fields(
            "provisioner.route_hosts_not_recorded", trip_id=trip_id, reason=reason, conflicting_trip_id=other,
            effect="the route row is written as before, without its host and upstream; the trip works as a "
                   "host-routed one, and the gateway cannot route its hostname until this is resolved",
        ))
        cur.execute(legacy, (trip_id, _generate_route_id()))

    def _record_trip_key(
        self, conn: psycopg.Connection, cur: psycopg.Cursor, trip_id: str, trip_key: str | None,
    ) -> None:
        """Record which kind of exchange key the trip's site holds on its route
        (migration `runtime_route_trip_key`), in the transaction that marks the
        trip ready. `None` writes nothing: a re-provision that did not look, or
        could not tell, keeps the kind the route already has, and a new row
        holds the column's default, `shared`.

        The kind is what the site's own container reported, so a re-provision
        records the key the site holds, not the one this worker would have
        written: bootstrap never rewrites an existing .env.

        A worker newer than its schema: "shared" is what the missing column
        would have meant anyway, so that is a warning; "derived" is the only
        thing that tells the gateway which key to send, so that fails the job."""
        if trip_key is None:
            return
        try:
            with conn.transaction():  # a savepoint: a refused statement leaves the outer transaction usable
                cur.execute(
                    "UPDATE control_plane.runtime_routes SET trip_key = %s, updated_at = now() WHERE trip_id = %s",
                    (trip_key, trip_id),
                )
        except psycopg.errors.UndefinedColumn:
            if trip_key == "derived":
                raise
            logger.warning(log_fields(
                "provisioner.trip_key_not_recorded", trip_id=trip_id, trip_key=trip_key,
                reason="control_plane.runtime_routes has no trip_key column",
                effect="the route reads as shared, which is what this trip holds; apply migration "
                       "runtime_route_trip_key before giving any trip a derived key",
            ))

    def _complete(
        self,
        conn: psycopg.Connection,
        job_id: str,
        plan_id: str,
        trip_id: str,
        private_url: str,
        slug: str,
        config: dict[str, Any],
        intake_version_id: str,
        deployment_ref: str | None = None,
        site_password: str | None = None,
        route: TripRoute | None = None,
        trip_key: str | None = None,
    ) -> None:
        result_json = json.dumps({"private_url": private_url})
        with conn.transaction():
            with conn.cursor() as cur:
                cur.execute(
                    """
                    UPDATE control_plane.jobs
                    SET    state = 'succeeded',
                           result = %s::jsonb,
                           lease_owner = NULL,
                           lease_expires_at = NULL,
                           updated_at = now()
                    WHERE  id = %s AND lease_owner = %s AND state = 'leased'
                    """,
                    (result_json, job_id, self._worker_id),
                )
                if cur.rowcount == 0:
                    raise RuntimeError(f"could not mark job {job_id!r} succeeded (lease stolen?)")

                # Consume the approval — same as completeJob in TypeScript.
                cur.execute(
                    """
                    UPDATE control_plane.plan_approvals
                    SET    used_at = now()
                    WHERE  plan_id = %s AND used_at IS NULL
                    """,
                    (plan_id,),
                )

                # Retire the plan out of 'approved' — plans_trip_active_idx is a
                # partial unique index over (pending_approval, approved), so a
                # plan left approved after a terminal job permanently blocks
                # re-planning and correction for the trip.
                cur.execute(
                    """
                    UPDATE control_plane.plans
                    SET    status = 'executed', updated_at = now()
                    WHERE  id = %s AND status = 'approved'
                    """,
                    (plan_id,),
                )

                # Transition trip to ready_private.
                cur.execute(
                    """
                    UPDATE control_plane.trips
                    SET    lifecycle_state = 'ready_private', updated_at = now()
                    WHERE  id = %s
                    """,
                    (trip_id,),
                )

                # Register the runtime in the same transaction that marks the
                # deployment successful. Migration 0034 backfilled old jobs,
                # but without this writer every newly provisioned trip stayed
                # permanently invisible to the gateway, invitations, and the
                # dashboard's real launch path. Re-provisioning keeps the
                # opaque route_ref stable and only restores readiness.
                self._register_runtime_route(conn, cur, trip_id, route)
                self._record_trip_key(conn, cur, trip_id, trip_key)

                # Enqueue organizer notification. recipient is the owner's real,
                # sendable Telegram chat id when one is on file (added in
                # migration 0017 — provider_subject_id, never the identity
                # digest) so the API's outbox dispatcher can actually deliver
                # this. Falls back to trips.notification_chat_id_hint
                # (migration 0022 — an UNVERIFIED, best-effort id captured at
                # interview start, for organizers who signed up via a
                # non-Telegram identity such as the password stopgap) only
                # when no verified identity is on file; NULL if neither is
                # present, which the dispatcher treats as unsendable and marks
                # 'skipped' rather than retrying forever.
                # Preference order is by PROVENANCE, not convenience:
                #   1. a verified Telegram identity on the owner's account;
                #   2. the chat the interview was actually conducted in —
                #      equally verified, because Telegram gave us that id when
                #      the organizer opened the deep link there (chat_router
                #      passes it as `verifiedTelegramChatId`, and deliberately
                #      does NOT write it to the unverified hint column);
                #   3. the unverified hint from migration 0022, last.
                #
                # (2) was missing until 2026-09-06 and is the COMMON case: an
                # organizer using the password signup stopgap has no Telegram
                # identity, so a trip whose entire interview happened in a
                # known chat still ended with "no organizer chat id" and an
                # unbindable companion. The chat was never unknown — it was in
                # intake_sessions the whole time.
                verified_organizer_chat_id, recipient_chat_id = _organizer_chat_ids(cur, trip_id)

                # The facts the organizer's introduction is composed from
                # (docs/companion-introduction-design.md). Composed API-side,
                # from these — never by the agent, because every line is a fact
                # that is worse than useless if invented.
                #
                # `login_password` is this trip's own login (read back from the
                # site's .env after deploy; one per trip since 2026-10-15). It is
                # carried here so the organizer can be TOLD it rather than walked
                # through finding it. Absent - a site built before per-trip
                # passwords, whose value cannot be recovered - the wording falls
                # back to "log in from the site".
                agent_cfg = config.get("agent") or {}
                meta_cfg = config.get("meta") or {}
                # NOT enqueued here. See the companion block below: the
                # introduction hands over a group-binding token, and a token
                # that exists before the companion does is a race the organizer
                # loses — they bind a group to a trip with no assistant, and the
                # binding stores NULL forever. Enqueued after the companion is
                # actually bound instead.
                intro_facts = {
                    "private_url": private_url,
                    "assistant_name": agent_cfg.get("name"),
                    "trip_title": meta_cfg.get("title"),
                    "trip_slug": slug,
                    "language": meta_cfg.get("defaultLang")
                    if meta_cfg.get("defaultLang") in ("he", "en") else "en",
                    "login_password": site_password or None,
                    # WHO to log in as. The seed password is shared, so the
                    # username is the only thing telling two travellers apart —
                    # and it is derived from their name (`tali`, `ronmargolin`),
                    # not chosen, so it cannot be guessed from the site. The
                    # modern site has no name picker either, which on
                    # 2026-09-12 left an organizer with a password and no idea
                    # what to type beside it.
                    "login_usernames": [
                        {"name": p.get("name") or p.get("username"), "username": p.get("username")}
                        for p in (config.get("participants") or [])
                        if p.get("username")
                    ],
                    "proactive": agent_cfg.get("proactive") or {},
                }
                # The site-ready line only. Without `assistant_name` the
                # dispatcher words this as the plain "your trip site is ready",
                # which is exactly what is true at this point: the site is up,
                # the assistant is not yet.
                notif_payload = json.dumps({"private_url": private_url})

                # The same facts kept on the trip (migration 0044), because the
                # GROUP introduction cannot be composed now — there is no group
                # yet, and there may not be one for days. When the organizer
                # finally adds the bot to a family group, this run is long over
                # and the seed password exists nowhere else the control plane
                # can read.
                # `intro_facts`, NOT `notif_payload`. The two were transposed
                # here until 2026-09-12, and the failure was silent in exactly
                # the way a wrong variable is: the column existed, held valid
                # JSON, and carried one true fact. What it did not carry was
                # `assistant_name` — so when an organizer finally posted their
                # binding token in the family group, the dispatcher found no
                # name to greet with, fell through to the bare "this group is
                # connected to the trip", and pinned nothing. The arrival
                # message this column exists to make possible had never been
                # composable since the column was added.
                cur.execute(
                    "UPDATE control_plane.trips SET companion_intro = %s::jsonb WHERE id = %s",
                    (json.dumps(intro_facts), trip_id),
                )
                cur.execute(
                    """
                    INSERT INTO control_plane.notification_outbox
                      (id, trip_id, kind, recipient, payload, signup_request_id,
                       notification_type, adapter, state)
                    VALUES (%s, %s, 'provisioning_complete', %s, %s::jsonb,
                            NULL, 'provisioning_complete', 'provisioner', 'pending')
                    """,
                    (_generate_notif_id(), trip_id, recipient_chat_id, notif_payload),
                )

                self._enqueue_operator_notification(
                    cur, trip_id, "operator_provisioning_complete",
                    {"private_url": private_url},
                )

        self._attach_companion(
            conn, trip_id=trip_id, slug=slug, config=config,
            intake_version_id=intake_version_id, private_url=private_url,
            recipient_chat_id=recipient_chat_id, verified_organizer_chat_id=verified_organizer_chat_id,
            intro_facts=intro_facts, deployment_ref=deployment_ref,
        )

    def reconcile_companion(self, trip_id: str) -> dict[str, Any]:
        """Gives an already-live trip the companion its provisioning run could not build.

        The companion half of a provisioning run and nothing else: the site is
        not redeployed, "your trip site is ready" is not sent again, and nothing
        already in place is made twice — the profile install answers
        ALREADY_PRESENT, an unchanged binding is left alone, and the introduction
        (with its group-binding token) is queued at most once per trip.

        2026-09-15: a live trip whose organizer answer matched nobody on the
        roster provisioned with no companion. Once its intake is corrected, this is
        the repair; running it again changes nothing.

        Refuses rather than guesses: the trip must be live, and its latest
        confirmed intake must name exactly one traveller as its organizer. The
        site keeps the organizer list its own deploy wrote — a site that needs that
        list changed needs a re-provision, not this.
        """
        with psycopg.connect(self._db_url, row_factory=dict_row) as conn:
            # FOR KEY SHARE holds off a deletion request (which takes FOR UPDATE and answers "busy") until the
            # companion is attached and this transaction ends, so none is built for a trip being removed.
            trip = conn.execute(
                "SELECT slug, lifecycle_state, companion_intro, deletion_requested_at FROM control_plane.trips "
                "WHERE id = %s FOR KEY SHARE",
                (trip_id,),
            ).fetchone()
            if not trip:
                raise ValueError(f"trip {trip_id!r} not found")
            if trip["deletion_requested_at"] is not None:
                raise ValueError(f"trip {trip_id!r} is marked for deletion")
            if trip["lifecycle_state"] != "ready_private":
                raise ValueError(f"trip {trip_id!r} is {trip['lifecycle_state']}, not ready_private")
            job = conn.execute(
                "SELECT result->>'private_url' AS private_url FROM control_plane.jobs "
                "WHERE trip_id = %s AND job_type = 'provision' AND state = 'succeeded' "
                "ORDER BY updated_at DESC LIMIT 1",
                (trip_id,),
            ).fetchone()
            if not job or not job["private_url"]:
                raise ValueError(f"trip {trip_id!r} has no succeeded provision with a site URL")
            version = conn.execute(
                "SELECT id FROM control_plane.intake_versions WHERE trip_id = %s ORDER BY version DESC LIMIT 1",
                (trip_id,),
            ).fetchone()
            if not version:
                raise ValueError(f"trip {trip_id!r} has no confirmed intake")

            answers = self._load_intake_data(conn, version["id"])
            config = transform_intake(
                answers,
                language=self._load_intake_language(conn, version["id"]),
                features=resolve_features(conn, trip_id),
            )
            try:
                config = self._enrich(config, intake_destination(answers))
            except Exception:  # pragma: no cover - enrich_config self-guards
                logger.warning("provisioner.enrichment_failed", exc_info=True)
            # A trip with no usable zone runs on UTC and looks complete; say so
            # here, where the trip id is known, whichever way enrichment went.
            warn_if_unresolved(config, trip_id=str(trip_id), destination=intake_destination(answers))
            if not (config.get("agent") or {}).get("organizers"):
                raise ValueError(
                    f"trip {trip_id!r}: the latest confirmed intake names no traveller as organizer — correct it first"
                )

            with conn.cursor(row_factory=dict_row) as cur:
                verified_organizer_chat_id, recipient_chat_id = _organizer_chat_ids(cur, trip_id)
            hermes_profile = self._attach_companion(
                conn, trip_id=trip_id, slug=trip["slug"], config=config,
                intake_version_id=version["id"], private_url=job["private_url"],
                recipient_chat_id=recipient_chat_id, verified_organizer_chat_id=verified_organizer_chat_id,
                intro_facts=dict(trip["companion_intro"] or {}),
                introduce_once=True,
            )
            reach = conn.execute(
                "SELECT reachability, unreachable_reason FROM control_plane.trips WHERE id = %s",
                (trip_id,),
            ).fetchone()
        logger.info("provisioner.companion_reconciled", extra={
            "trip_id": trip_id, "hermes_profile": hermes_profile, "reachability": reach["reachability"],
        })
        return {
            "trip_id": trip_id,
            "hermes_profile": hermes_profile,
            "reachability": reach["reachability"],
            "unreachable_reason": reach["unreachable_reason"],
        }

    def _attach_companion(
        self,
        conn: psycopg.Connection,
        *,
        trip_id: str,
        slug: str,
        config: dict[str, Any],
        intake_version_id: str,
        private_url: str,
        recipient_chat_id: str | None,
        verified_organizer_chat_id: str | None,
        intro_facts: dict,
        introduce_once: bool = False,
        deployment_ref: str | None = None,
    ) -> str | None:
        """The companion half of provisioning: profile, trip tools, chat binding,
        organizer link, introduction, reachability. Returns the profile, or None.

        Shared by `_complete` and `reconcile_companion`, so a trip repaired after
        the fact gets exactly what a trip provisioned in one run gets.
        """
        # Companion-profile creation and its chat binding are best-effort
        # side effects performed after the transaction above durably commits
        # — the same "commit first, external side effect after" shape as
        # signup.ts's notification send. A failure here must never roll back
        # a successful provisioning run; it's logged and the trip is still
        # ready_private, just without an assigned companion yet.
        # The companion profile and the chat binding are two independent
        # components, attempted in that order and recovered separately (A4).
        # Until 2026-09-06 the binding sat inside `if hermes_profile`, so a
        # companion failure took routing down with it and left the organizer
        # with "I don't have a trip for this chat" — one broken component
        # presenting as two. `hermes_profile` stays None when the companion
        # did not install, and the binding is opened anyway.
        hermes_profile: str | None = None
        # Set when the trip-mcp bridge raised. Read where 'reachable' is
        # written, so a successful chat binding cannot overwrite the fact that
        # the companion cannot read its own trip (issue #119).
        bridge_failed = False
        # Set when the bridge request went through and the adapter said it wired the trip: only then is
        # there a route for the trip site's own call to be recognised by (the site -> shared bridge check).
        bridge_wired = False
        try:
            provenance = self._load_intake_provenance(conn, intake_version_id)
            handoff = build_companion_handoff(
                trip_id=trip_id,
                slug=slug,
                config=config,
                intake_version_id=intake_version_id,
                intake_schema_version=provenance["schema_version"],
                intake_digest=provenance["digest"],
                confirmed_at=provenance["confirmed_at"],
                canonical_site_url=private_url,
            )
            if handoff is None:
                # Two different failures wore one label until 2026-09-06, and
                # the distinction is the difference between "the organizer
                # skipped the assistant questions" (fine) and "we could not
                # work out which traveller they are" (a defect that cost a
                # trip its companion). Say which.
                agent_block = config.get("agent") or {}
                reason = (
                    "ORGANIZER_UNRESOLVED" if agent_block.get("name")
                    else "ASSISTANT_UNCONFIGURED"
                )
                logger.info("provisioner.companion_profile_skipped", extra={
                    "trip_id": trip_id, "reason": reason,
                })
                _record_reachability(
                    conn, trip_id, reachable=False, reason=reason,
                    consequence=(
                        "organizer_identity matched no participant, so no companion was created"
                        if reason == "ORGANIZER_UNRESOLVED"
                        else "the assistant questions were not answered, so there is no companion to create"
                    ),
                )
            else:
                hermes_profile = self._companion.install(handoff)
                if not hermes_profile:
                    # The Null adapter, or an adapter that declined. Nothing
                    # raised, so without this the run would report success
                    # with no companion and nothing said about it.
                    _record_reachability(
                        conn, trip_id, reachable=False,
                        reason="COMPANION_TEMPLATES_ABSENT",
                        consequence="no companion profile adapter is configured for this deployment",
                    )
                else:
                    # The trip's own record of its companion, written the
                    # moment the profile exists and BEFORE any chat is bound
                    # (migration 20260922060000). Until now this name lived only on a
                    # binding row, so a trip whose binding was refused — a
                    # returning organizer's second trip, every time — kept no
                    # record of the companion sitting installed on the host
                    # beside it, and `/switch` had nothing to bind to.
                    _record_trip_companion(conn, trip_id, hermes_profile)

                    # Independently gated and independently non-fatal: a
                    # trip-mcp wiring failure must not block the chat binding
                    # below — the organizer should still land in the right
                    # companion profile-home even if that profile can't reach
                    # trip-mcp tools yet.
                    try:
                        wired = self._mcp_bridge.setup(slug, hermes_profile)
                        bridge_wired = bool(wired)
                        built_from = getattr(self._mcp_bridge, "built_from", "unreported")
                        logger.info(
                            # built_from is in the MESSAGE too: LOG_FORMAT drops extra= (#127, #201).
                            "%s built_from=%s",
                            "provisioner.mcp_bridge_wired" if wired else "provisioner.mcp_bridge_skipped",
                            built_from,
                            extra={
                                "trip_id": trip_id,
                                "hermes_profile": hermes_profile,
                                # Which checkout built this companion. The
                                # install host chooses it through its own
                                # forced command, so this is the only place the
                                # worker can learn it.
                                "built_from": built_from,
                            },
                        )
                    except Exception:
                        bridge_failed = True
                        logger.warning(
                            "provisioner.mcp_bridge_failed",
                            extra={"trip_id": trip_id, "hermes_profile": hermes_profile},
                            exc_info=True,
                        )
                        # A FACT, not only a log line. The branch above, for a
                        # missing companion, records one for exactly this
                        # reason — "without this the run would report success
                        # with no companion and nothing said about it" — and
                        # this branch did not, so a companion that could not
                        # reach its own trip was handed over as ready and the
                        # only trace was a WARNING inside the worker's
                        # container. Found live 2026-09-20, after hours spent
                        # establishing by hand what this row would have said.
                        _record_reachability(
                            conn, trip_id, reachable=False,
                            reason="TRIP_MCP_BRIDGE_FAILED",
                            consequence=(
                                "the companion is installed but cannot read this trip: "
                                "every trip tool will fail while it answers normally"
                            ),
                        )

                    # The assistant's wake-words, recorded as a ROUTING fact
                    # (migration 0030). Under the relay the group relevance
                    # gate is the router's job, not Hermes's, so the router
                    # needs its own copy — it cannot read a Hermes profile
                    # directory from inside a container.
                    names = [
                        n for n in (
                            (handoff.get("assistant") or {}).get("name"),
                            (handoff.get("assistant") or {}).get("name_en"),
                        )
                        if isinstance(n, str) and n.strip()
                    ]
                    unique_names = list(dict.fromkeys(name.strip() for name in names))
                    if unique_names:
                        try:
                            with conn.transaction():
                                with conn.cursor() as cur:
                                    cur.execute(
                                        "UPDATE control_plane.trips SET assistant_names = %s WHERE id = %s",
                                        (unique_names, trip_id),
                                    )
                        except Exception:
                            logger.warning("provisioner.assistant_names_failed", extra={
                                "trip_id": trip_id,
                                "consequence": "group messages will fall back to @mention/reply only",
                            }, exc_info=True)
        except Exception:
            # Everything above raised past its own handler — in practice
            # `install()` itself, which is how B1 (no `hermes`/`node` reachable
            # from the worker) presents. Recorded with the reason an operator
            # would act on rather than left as a stack trace. Execution
            # continues to the binding below ON PURPOSE.
            logger.warning(
                "provisioner.companion_profile_failed",
                extra={"trip_id": trip_id},
                exc_info=True,
            )
            _record_reachability(
                conn, trip_id, reachable=False, reason="COMPANION_INSTALL_FAILED",
                consequence="the companion profile could not be created; the trip has no assistant",
            )

        # ── The chat binding, attempted whatever the companion did ──────────
        if not verified_organizer_chat_id:
            if hermes_profile:
                # A companion exists and nobody can talk to it. A different
                # retry from every other reason here: nothing is broken, an
                # organizer chat id is simply not known yet.
                _record_reachability(
                    conn, trip_id, reachable=False, reason="NO_ORGANIZER_CHAT",
                    consequence="a companion exists but no verified organizer chat id is known to bind it to",
                )
        else:
            try:
                # `allow_retarget`: this is the organizer's own chat, at the end
                # of the interview they just finished. See bind_chat_to_trip —
                # it still refuses unless THIS trip is the newer one, and no
                # group binding ever reaches here.
                #
                # Read BEFORE the call, unconditionally: bind_chat_to_trip
                # closes the displaced row, so afterwards this query would
                # find nothing (or the new trip) instead of what was lost.
                previous_trip_id = _bound_trip_id(conn, verified_organizer_chat_id)
                outcome = bind_chat_to_trip(
                    conn, verified_organizer_chat_id, trip_id, hermes_profile,
                    allow_retarget=True,
                )
                if outcome == "retargeted":
                    # Loud on purpose: another trip just lost this chat. Here
                    # they can take it back with /switch, and the introduction
                    # about to be sent says so — closing the binding already
                    # records that it happened, but previous_trip_id puts the
                    # displaced trip in the LOG LINE, so an operator reading
                    # logs does not have to go to the database to learn what
                    # was taken.
                    logger.warning("provisioner.organizer_chat_retargeted", extra={
                        "trip_id": trip_id,
                        "chat_id": verified_organizer_chat_id,
                        "previous_trip_id": previous_trip_id,
                        "consequence": "the organizer's chat now talks to this trip; /trips moves back to the previous one",
                    })
                # The same chat, as a PERSON. Deliberately here and not in its
                # own step: the two facts are one fact — this chat is the
                # organizer's — and separating them is how one of them came to
                # be recorded for months while the other was not.
                organizer_username = next(
                    iter((config.get("agent") or {}).get("organizers") or []), None
                )
                if organizer_username:
                    organizer_display = next(
                        (
                            p.get("name") or p.get("name_en")
                            for p in (config.get("participants") or [])
                            if p.get("username") == organizer_username
                        ),
                        None,
                    )
                    try:
                        linked = link_organizer_person(
                            conn, trip_id, verified_organizer_chat_id,
                            organizer_username, organizer_display,
                        )
                        logger.info(
                            "provisioner.organizer_person_linked" if linked
                            else "provisioner.organizer_person_link_skipped",
                            extra={"trip_id": trip_id, "participant": organizer_username},
                        )
                    except Exception:
                        # Routing is the load-bearing half and it is already
                        # done. A trip that cannot say who the organizer is
                        # behaves exactly as every trip did before this.
                        logger.warning(
                            "provisioner.organizer_person_link_failed",
                            extra={"trip_id": trip_id}, exc_info=True,
                        )
                if hermes_profile:
                    # Every OTHER chat already bound to this trip and still
                    # waiting for a companion — a family group bound by token
                    # before the profile existed, most often. Without this they
                    # answer COMPANION_PENDING for good.
                    adopted = attach_profile_to_orphan_bindings(conn, trip_id, hermes_profile)
                    if adopted:
                        logger.info("provisioner.orphan_bindings_adopted", extra={
                            "trip_id": trip_id, "count": adopted,
                        })
                    # NOW the introduction, because now there is something to
                    # introduce. It carries a group-binding token, and a token
                    # delivered before this point lets the organizer bind a
                    # group to a trip with no assistant — which stores NULL and
                    # answers COMPANION_PENDING for good. Live on 2026-09-07.
                    #
                    # A companion that never installs therefore sends no
                    # introduction at all: the organizer gets the site-ready
                    # message and nothing that claims an assistant is waiting
                    # for them.
                    # A repair queues it at most once per trip: it carries a
                    # group-binding token, and a second one is a second token.
                    if not (introduce_once and self._companion_intro_queued(conn, trip_id)):
                        self._enqueue_companion_intro(
                            conn, trip_id, verified_organizer_chat_id, intro_facts,
                        )
                    logger.info("provisioner.companion_profile_bound", extra={
                        "trip_id": trip_id,
                        "hermes_profile": hermes_profile,
                        "outcome": outcome,
                    })
                    # The ONE place 'reachable' is ever written, and it is
                    # written by the code that opened the binding to a profile
                    # that actually installed — never later, from the presence
                    # of a binding row. A binding can outlive the profile it
                    # points at, and can now legitimately exist without one.
                    #
                    # Except after a bridge that raised: that run already wrote
                    # TRIP_MCP_BRIDGE_FAILED, and a bound chat says nothing
                    # about whether the companion can read the trip. Writing
                    # 'reachable' here erased the fact in the common case, so
                    # the fleet monitor never saw it (issue #119).
                    if not bridge_failed:
                        _record_reachability(conn, trip_id, reachable=True)
                else:
                    logger.info("provisioner.chat_bound_without_companion", extra={
                        "trip_id": trip_id,
                        "outcome": outcome,
                        "consequence": "routing exists; the assistant behind it does not yet",
                    })
            except BindingRefused as refused:
                # Not a bug and not retryable: the chat legitimately belongs to
                # another trip, and moving it is a reviewed organizer action
                # this job has no standing to perform.
                logger.error("provisioner.companion_binding_refused", extra={
                    "trip_id": trip_id,
                    "existing_trip_id": refused.existing_trip_id,
                    "hermes_profile": hermes_profile,
                    "consequence": "trip is not reachable from this chat; reassignment needs an organizer action",
                })
                _record_reachability(
                    conn, trip_id, reachable=False, reason="BINDING_REFUSED",
                    consequence="the chat is bound to another trip; reassignment needs an organizer action",
                )
            except TripRetired as retired:
                # Not a bug and not retryable — and NOT the same as
                # BINDING_FAILED, which implies a technical, retriable fault.
                # This trip has been torn down; `bind_chat_to_trip` already
                # logged the refusal itself (issue #105), this only records
                # the distinct reason so an operator or trip-fleet-monitor
                # reading `unreachable_reason` does not treat a permanently
                # gone trip as a glitch worth re-provisioning.
                logger.error("provisioner.companion_binding_trip_retired", extra={
                    "trip_id": trip_id,
                    "slug": retired.slug,
                    "hermes_profile": hermes_profile,
                    "consequence": "trip was torn down; no binding was opened and none should be retried",
                })
                _record_reachability(
                    conn, trip_id, reachable=False, reason="TRIP_RETIRED",
                    consequence="the trip has been torn down; retrying will not help",
                )
            except Exception:
                logger.error("provisioner.companion_binding_failed", extra={
                    "trip_id": trip_id,
                    "hermes_profile": hermes_profile,
                    "consequence": "trip provisioned but is unroutable — no open chat binding",
                }, exc_info=True)
                _record_reachability(
                    conn, trip_id, reachable=False, reason="BINDING_FAILED",
                    consequence="the chat binding write failed; the trip has no routing",
                )

        # Real evidence for the two signals the pre-ready_private gate could
        # only record as `skipped` (verification.py's module docstring says
        # why): now that the companion/bridge/binding steps above have all
        # been attempted, mcp_isolation and messaging_binding can be checked
        # for real. Informational only — never reverts ready_private, and a
        # recording failure must not cost the trip its companion, so this is
        # best-effort like every other side effect in this function.
        try:
            results = verification.record_post_attach_evidence(
                conn, trip_id=trip_id, deployment_ref=deployment_ref,
                slug=slug, hermes_profile=hermes_profile, mcp_bridge_adapter=self._mcp_bridge,
                site_bridge_check=(lambda: self._site_bridge_check(slug)) if bridge_wired else None,
            )
            for result in results or []:
                if result.check_name == verification.SITE_TO_BRIDGE and result.outcome == "failed":
                    # The trip is already ready_private (the companion step runs after that commit, by
                    # design), so this cannot fail the job; it is a failed evidence row AND an error line
                    # naming what stops working, so it is read, not discovered by an organizer. The
                    # consequence is in the MESSAGE: LOG_FORMAT drops extra= (#127, #201).
                    logger.error(
                        "provisioner.site_bridge_check_failed trip_id=%s consequence=%s",
                        trip_id,
                        "booking extraction and enrichment on this trip's site will fail: the site cannot "
                        "use the shared bridge (see the site_to_bridge evidence)",
                        extra={"trip_id": trip_id},
                    )
        except Exception:
            logger.warning(
                "provisioner.post_attach_verification_failed",
                extra={"trip_id": trip_id}, exc_info=True,
            )
        return hermes_profile

    def _enqueue_operator_notification(
        self,
        cur: Any,
        trip_id: str,
        notification_type: str,
        extra: dict[str, Any] | None = None,
    ) -> None:
        """The operator's own copy of a provisioning outcome.

        Addressed to the configured operator chat, never to the organizer —
        which is why it may carry identifiers and a safe error code that the
        organizer-facing row deliberately withholds. Written in the same
        transaction as the outcome it reports, so the two cannot disagree.

        Observability only: nothing in the job path reads these rows back, and
        no operator chat id configured means no row at all rather than a row
        the dispatcher would mark 'skipped'.
        """
        if not self._operator_chat_id:
            return
        cur.execute(
            """
            SELECT t.title, t.destination_label, t.slug, u.display_name AS organizer_name
            FROM control_plane.trips t
            LEFT JOIN control_plane.trip_memberships tm
              ON tm.trip_id = t.id AND tm.role = 'owner' AND tm.status = 'active'
            LEFT JOIN control_plane.users u ON u.id = tm.user_id
            WHERE t.id = %s
            """,
            (trip_id,),
        )
        row = cur.fetchone() or {}
        payload: dict[str, Any] = {
            "trip_id": trip_id,
            "trip_title": row.get("title") or row.get("destination_label"),
            "trip_slug": row.get("slug"),
            "organizer": row.get("organizer_name"),
        }
        payload.update(extra or {})
        cur.execute(
            """
            INSERT INTO control_plane.notification_outbox
              (id, trip_id, kind, recipient, payload, signup_request_id,
               notification_type, adapter, state)
            VALUES (%s, %s, %s, %s, %s::jsonb, NULL, %s, 'provisioner', 'pending')
            """,
            (
                _generate_notif_id(), trip_id, notification_type,
                self._operator_chat_id, json.dumps(payload), notification_type,
            ),
        )

    def _fail(
        self,
        conn: psycopg.Connection,
        job_id: str,
        plan_id: str,
        error_code: str,
    ) -> None:
        """Re-queues the job if retries remain; marks it failed and consumes
        the approval if attempts are exhausted (mirrors failJob in TypeScript).
        A requeued job is held back by the retry backoff (RETRY_BACKOFF_*)."""
        with conn.transaction():
            with conn.cursor(row_factory=dict_row) as cur:
                cur.execute(
                    """
                    UPDATE control_plane.jobs
                    SET    state = CASE
                                     WHEN attempt >= max_attempts THEN 'failed'
                                     ELSE 'queued'
                                   END,
                           safe_error_code = CASE
                                     WHEN attempt >= max_attempts THEN %s
                                     ELSE NULL
                                   END,
                           lease_owner = NULL,
                           -- retriable: not claimable again before the
                           -- backoff (RETRY_BACKOFF_*) has passed; `attempt`
                           -- here is the pre-update count, including the
                           -- attempt that just failed
                           lease_expires_at = CASE
                                     WHEN attempt >= max_attempts THEN NULL
                                     ELSE now() + make_interval(
                                            secs => LEAST(%s::float8,
                                                          %s::float8 * power(%s::float8, GREATEST(attempt - 1, 0))))
                                   END,
                           updated_at = now()
                    WHERE  id = %s AND lease_owner = %s AND state = 'leased'
                    RETURNING attempt, max_attempts
                    """,
                    (
                        error_code,
                        RETRY_BACKOFF_MAX_SECONDS, RETRY_BACKOFF_BASE_SECONDS, RETRY_BACKOFF_FACTOR,
                        job_id, self._worker_id,
                    ),
                )
                row = cur.fetchone()
                if row is None:
                    return  # lease was stolen — nothing to do
                if row["attempt"] >= row["max_attempts"]:
                    cur.execute(
                        """
                        UPDATE control_plane.plan_approvals
                        SET    used_at = now()
                        WHERE  plan_id = %s AND used_at IS NULL
                        """,
                        (plan_id,),
                    )

                    # ...and retire the plan, for the same reason _complete
                    # does. Without this the trip keeps a spent approval, an
                    # unclaimable job and a plan still holding the active-plan
                    # index — no re-plan, no correction, no way forward.
                    cur.execute(
                        """
                        UPDATE control_plane.plans
                        SET    status = 'superseded', updated_at = now()
                        WHERE  id = %s AND status = 'approved'
                        """,
                        (plan_id,),
                    )

                    # Enqueue failure notification. Same real-chat-id lookup
                    # (with the same notification_chat_id_hint fallback) as
                    # _complete — see its comment for why 'organizer' (a role
                    # string, not an address) was never actually deliverable.
                    cur.execute(
                        """
                        SELECT ui.provider_subject_id,
                               s.telegram_chat_id AS interview_chat_id,
                               t.notification_chat_id_hint
                        FROM control_plane.jobs j
                        JOIN control_plane.trip_memberships tm
                          ON tm.trip_id = j.trip_id AND tm.role = 'owner' AND tm.status = 'active'
                        JOIN control_plane.trips t ON t.id = j.trip_id
                        LEFT JOIN control_plane.user_identities ui
                          ON ui.user_id = tm.user_id AND ui.provider = 'telegram'
                        LEFT JOIN LATERAL (
                            SELECT telegram_chat_id
                            FROM control_plane.intake_sessions
                            WHERE trip_id = j.trip_id AND telegram_chat_id IS NOT NULL
                            ORDER BY updated_at DESC
                            LIMIT 1
                        ) s ON TRUE
                        WHERE j.id = %s
                        LIMIT 1
                        """,
                        (job_id,),
                    )
                    owner_row = cur.fetchone()
                    # Preference order is by PROVENANCE, not convenience:
                    #   1. a verified Telegram identity on the owner's account;
                    #   2. the chat the interview was actually conducted in —
                    #      equally verified, because Telegram gave us that id when
                    #      the organizer opened the deep link there (chat_router
                    #      passes it as `verifiedTelegramChatId`, and deliberately
                    #      does NOT write it to the unverified hint column);
                    #   3. the unverified hint from migration 0022, last.
                    #
                    # (2) was missing until 2026-09-06 and is the COMMON case: an
                    # organizer using the password signup stopgap has no Telegram
                    # identity, so a trip whose entire interview happened in a
                    # known chat still ended with "no organizer chat id" and an
                    # unbindable companion. The chat was never unknown — it was in
                    # intake_sessions the whole time.
                    recipient_chat_id = (
                        (owner_row["provider_subject_id"]
                         or owner_row["interview_chat_id"]
                         or owner_row["notification_chat_id_hint"])
                        if owner_row else None
                    )

                    # The language the interview was held in, so the organizer's
                    # message ("tap Try again on the dashboard") is worded in it.
                    # Absent (older intake versions have none) reads as English.
                    cur.execute(
                        """
                        SELECT iv.language
                        FROM control_plane.jobs j
                        JOIN control_plane.intake_versions iv ON iv.trip_id = j.trip_id
                        WHERE j.id = %s
                        ORDER BY iv.version DESC
                        LIMIT 1
                        """,
                        (job_id,),
                    )
                    language_row = cur.fetchone()
                    failure_payload: dict[str, Any] = {"safe_error_code": error_code}
                    if language_row and language_row["language"]:
                        failure_payload["language"] = language_row["language"]
                    notif_payload = json.dumps(failure_payload)
                    cur.execute(
                        """
                        INSERT INTO control_plane.notification_outbox
                          (id, trip_id, kind, recipient, payload, signup_request_id,
                           notification_type, adapter, state)
                        VALUES (%s,
                                (SELECT trip_id FROM control_plane.jobs WHERE id = %s),
                                'provisioning_failed', %s, %s::jsonb,
                                NULL, 'provisioning_failed', 'provisioner', 'pending')
                        """,
                        (_generate_notif_id(), job_id, recipient_chat_id, notif_payload),
                    )

                    if self._operator_chat_id:
                        cur.execute(
                            "SELECT trip_id FROM control_plane.jobs WHERE id = %s",
                            (job_id,),
                        )
                        job_row = cur.fetchone()
                        if job_row:
                            self._enqueue_operator_notification(
                                cur, job_row["trip_id"], "operator_provisioning_failed",
                                {"safe_error_code": error_code},
                            )
