"""Private operator CLI: read-only inventory and dry-run test cleanup."""
from __future__ import annotations

import argparse
import json
import logging
import os
from pathlib import Path
import re
import time
from typing import Any, Callable

from .cleanup import UnsafeCleanupError, load_test_resource_name_prefix, select_test_resources
from .inventory import ProxmoxHttpTransport, ProxmoxInventory


def _required_env(name: str) -> str:
    value = os.environ.get(name)
    if not value:
        raise ValueError(f"environment variable {name} is required")
    return value


def _optional_env(name: str) -> str:
    return os.environ.get(name) or ""


def safe_failure_message(exc: BaseException) -> str:
    """Describe an unexpected failure without echoing driver text.

    Database drivers embed the connection string, password included, in both
    ``str(exc)`` and the traceback, so neither may reach stderr. The exception
    class and SQLSTATE are enough to act on and cannot carry a credential.
    """
    sqlstate = getattr(exc, "sqlstate", None)
    if isinstance(sqlstate, str) and re.fullmatch(r"[0-9A-Z]{5}", sqlstate):
        return f"{type(exc).__name__} (sqlstate {sqlstate})"
    return f"{type(exc).__name__}: operation failed, details suppressed"


def poll_loop(
    worker_obj: Any,
    bridge_sweep: Any,
    poll_seconds: float,
    is_stopping: Callable[[], bool],
    *,
    sleep: Callable[[float], None] = time.sleep,
    monotonic: Callable[[], float] = time.monotonic,
    gateway_sweep: Any = None,
    usage_sweep: Any = None,
    delete_sweep: Any = None,
) -> None:
    """The provisioner's loop: one job at a time; when there is none, the
    bridge probe (if due), the gateway reconcile (if due), the companion usage
    read (if due), one trip-deletion request (if one is waiting), then a sleep.

    The deletion run is last because it can take as long as the host does, up to
    an hour and more while an interview is in progress; a build queued meanwhile
    waits for it.

    The probe runs ONLY on an idle poll, in this same thread, so it can never
    race a provision re-wiring the same trip's bridge (issue #119). A failed
    sweep has its own handler so the loop still sleeps after it rather than
    spinning straight back to run_once.
    """
    while not is_stopping():
        try:
            found = worker_obj.run_once()
            if not found:
                try:
                    bridge_sweep.maybe_run(should_stop=is_stopping)
                except Exception as exc:
                    print(json.dumps({"event": "provisioner.bridge_probe_sweep_failed",
                                      "error": safe_failure_message(exc)}), flush=True)
                if gateway_sweep is not None:
                    # Its own handler: a reconcile failure must neither skip the
                    # sleep nor be mistaken for a bridge-probe failure.
                    try:
                        gateway_sweep.maybe_run(should_stop=is_stopping)
                    except Exception as exc:
                        print(json.dumps({"event": "provisioner.gateway_reconcile_failed",
                                          "error": safe_failure_message(exc)}), flush=True)
                if usage_sweep is not None:
                    # Its own handler again: the owner's cost ledger must never be why a provision or a reconcile is skipped.
                    try:
                        usage_sweep.maybe_run(should_stop=is_stopping)
                    except Exception as exc:
                        print(json.dumps({"event": "provisioner.companion_usage_failed",
                                          "error": safe_failure_message(exc)}), flush=True)
                if delete_sweep is not None:
                    try:
                        delete_sweep.maybe_run(should_stop=is_stopping)
                    except Exception as exc:
                        print(json.dumps({"event": "provisioner.trip_delete_failed",
                                          "error": safe_failure_message(exc)}), flush=True)
                end = monotonic() + poll_seconds
                while not is_stopping() and monotonic() < end:
                    sleep(min(0.25, max(0, end - monotonic())))
        except Exception as exc:
            print(json.dumps({"event": "provisioner.error", "error": safe_failure_message(exc)}), flush=True)


def _non_negative_minutes(raw: str) -> float:
    """An interval in minutes: a number, 0 or more. Anything else refuses at
    startup rather than silently becoming a default — an unreadable value
    quietly turning a check off is the failure this flag exists to end."""
    try:
        value = float(raw)
    except (TypeError, ValueError):
        raise argparse.ArgumentTypeError(f"not a number of minutes: {raw!r}") from None
    if value < 0 or value != value or value == float("inf"):
        raise argparse.ArgumentTypeError(f"must be 0 (off) or a positive number of minutes: {raw!r}")
    return value


def _reconcile_mode(raw: str) -> str:
    """observe | enforce | off. Anything else REFUSES at startup: a typo that
    quietly became `observe` or `off` would leave the operator believing the
    control plane was deciding which gateways run when it was not."""
    from .gateway_reconcile import MODES

    value = (raw or "").strip().lower()
    if value not in MODES:
        raise argparse.ArgumentTypeError(f"must be one of {', '.join(MODES)}: {raw!r}")
    return value


def _choice_of(name: str, allowed: tuple[str, ...]) -> Callable[[str], str]:
    """An exact, lower-case member of `allowed`. An empty value means the
    variable was passed through unset (compose's `${NAME:-}`) and is the
    default; anything else that is not exactly a member REFUSES at startup. A
    typo that quietly became `host` would leave the operator believing new
    trips were being built without per-trip DNS and proxy records, and one that
    became `wildcard` would stop creating the records existing hostnames need."""
    def parse(raw: str) -> str:
        if raw == "":
            return allowed[0]
        if raw not in allowed:
            raise argparse.ArgumentTypeError(f"{name} must be exactly one of {', '.join(allowed)}: {raw!r}")
        return raw
    return parse


TRIP_ROUTINGS = ("host", "wildcard")
# Where a NEW trip's site runs. `lxc` first: `_choice_of` reads an empty value as the first member.
TRIP_PLACEMENTS = ("lxc", "vm-container")
TRIP_MCP_BRIDGES = ("per_trip", "shared")

# TRIP_MCP_SHARED_SITE_URL: where a TRIP CONTAINER reaches the shared bridge. A plain http(s) origin and
# nothing else: it is written into a new trip's .env and used by the site as the base of its /extract,
# /enrich and /health calls, so a path, credentials, a query or a stray character must never get that far.
_SHARED_SITE_URL = re.compile(
    r"https?://[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*(:[0-9]{1,5})?"
)


def _shared_site_url(raw: str, name: str = "TRIP_MCP_SHARED_SITE_URL") -> str:
    """"" (unset, or passed through empty by compose) or a plain http(s) origin with a valid port."""
    if raw == "":
        return ""
    port = raw.rsplit(":", 1)[-1] if re.search(r":[0-9]+$", raw) else ""
    if not _SHARED_SITE_URL.fullmatch(raw) or (port and not 0 < int(port) < 65536):
        raise argparse.ArgumentTypeError(
            f"{name} must be a plain http(s) origin, http(s)://<host>[:<port>], "
            "with no path, credentials, query or fragment"
        )
    return raw


def _container_bridge_url(raw: str) -> str:
    return _shared_site_url(raw, "TRIP_CONTAINER_BRIDGE_URL")


def _refuse_unsafe_key_and_bridge_settings(args: argparse.Namespace) -> None:
    """Start-up refusals for the two settings that are otherwise silently half-made.

    1. Per-trip keys on (`CONTROL_PLANE_TRIP_KEY_MASTER`) with the master EQUAL to the control-plane key
       (`CONTROL_PLANE_EXCHANGE_KEY`): every derived key would be a function of a key the API and the
       gateway already share, and rotation - a required step of the rollout - would not have happened.
       Names the variables, never a value.
    2. The shared bridge: `TRIP_MCP_SHARED_SITE_URL` is required with `TRIP_MCP_BRIDGE=shared` (a new trip's
       site would otherwise keep calling a per-trip bridge port that mode never starts) and refused
       without it (so it cannot be half-set and believed to be in force)."""
    master = os.environ.get("CONTROL_PLANE_TRIP_KEY_MASTER", "")
    if master and master == os.environ.get("CONTROL_PLANE_EXCHANGE_KEY", ""):
        raise ValueError(
            "CONTROL_PLANE_TRIP_KEY_MASTER and CONTROL_PLANE_EXCHANGE_KEY hold the same value; with per-trip "
            "keys on they must differ (rotate the control-plane key first: docs/runtime-session-exchange.md, "
            "\"Rolling it out\")"
        )
    shared = args.trip_mcp_bridge == "shared"
    container_settings = _container_settings(args)
    if args.trip_placement == "vm-container":
        # Every setting that is missing is named at once: an operator who fixed the first and restarted would
        # otherwise be told about the second only now.
        missing = [text for ok, text in (
            (args.trip_routing == "wildcard", f"TRIP_ROUTING=wildcard (now {args.trip_routing})"),
            (shared, f"TRIP_MCP_BRIDGE=shared (now {args.trip_mcp_bridge})"),
            (args.enable_compute, "PROVISIONER_COMPUTE_ENABLED=1 (the container path is the compute adapter's)"),
            (bool(os.environ.get("PROVISIONER_TRIP_NFS_LOCAL_BASE")),
             "PROVISIONER_TRIP_NFS_LOCAL_BASE (the document store as this worker sees it: it writes each trip's "
             "trip/ directory there)"),
        ) if not ok]
        missing += [f"{name}" for name, value in container_settings.items() if not value]
        if missing:
            raise ValueError(f"TRIP_PLACEMENT=vm-container requires {' and '.join(missing)}")
    elif any(container_settings.values()) and not all(container_settings.values()):
        # Configured for re-provisioning the containers a vm-container worker built, but not completely: the
        # trip-container host would be reachable for some trips and silently not for others.
        raise ValueError(
            "TRIP_CONTAINER_* is set but incomplete; it needs "
            + ", ".join(name for name, value in container_settings.items() if not value)
        )
    if shared and not args.trip_mcp_shared_site_url:
        raise ValueError(
            "TRIP_MCP_SHARED_SITE_URL is required with TRIP_MCP_BRIDGE=shared: the address trip containers "
            "use to reach the shared bridge, http(s)://<host>:<port>"
        )
    if args.trip_mcp_shared_site_url and not shared:
        raise ValueError("TRIP_MCP_SHARED_SITE_URL is set but TRIP_MCP_BRIDGE is not shared; unset one of them")


def _container_settings(args: argparse.Namespace) -> "dict[str, str]":
    """The trip-container host settings, by the name an operator sets them under. An unset one is ""."""
    return {
        "TRIP_CONTAINER_SSH_HOST": args.trip_container_ssh_host or "",
        "TRIP_CONTAINER_SSH_USER": args.trip_container_ssh_user or "",
        "TRIP_CONTAINER_SSH_KEY": args.trip_container_ssh_key or "",
        "TRIP_CONTAINER_SSH_KNOWN_HOSTS": args.trip_container_ssh_known_hosts or "",
        "TRIP_CONTAINER_IP_POOL": args.trip_container_ip_pool or "",
        "TRIP_CONTAINER_BRIDGE_URL": args.trip_container_bridge_url or "",
    }


def _container_adapter_arguments(args: argparse.Namespace) -> "dict[str, object]":
    """What LxcProvisionAdapter is told about the trip-container host: nothing at all for a worker with no
    TRIP_CONTAINER_* and the default placement (its construction is then exactly what it always was), the
    client and the pool otherwise. With TRIP_PLACEMENT=vm-container the host is asked once, now, whether its
    forced command answers, so a missing key, a wrong pin or an uninstalled sudoers line stops the worker at
    start instead of failing the first organizer's provision."""
    settings = _container_settings(args)
    if args.trip_placement != "vm-container" and not any(settings.values()):
        return {}
    from .trip_container import DockerSiteAdapter, TripContainerError, ssh_transport, validate_ip_pool
    try:
        pool = validate_ip_pool(json.loads(settings["TRIP_CONTAINER_IP_POOL"]))
    except (ValueError, TypeError) as exc:
        raise ValueError(f"TRIP_CONTAINER_IP_POOL is not a usable pool: {exc}") from None
    if not pool:
        raise ValueError("TRIP_CONTAINER_IP_POOL must be a non-empty JSON array of IPv4 addresses")
    client = DockerSiteAdapter(
        ssh_transport(
            settings["TRIP_CONTAINER_SSH_HOST"], settings["TRIP_CONTAINER_SSH_USER"],
            os.path.expanduser(settings["TRIP_CONTAINER_SSH_KEY"]), settings["TRIP_CONTAINER_SSH_KNOWN_HOSTS"],
        ),
        bridge_url=settings["TRIP_CONTAINER_BRIDGE_URL"],
    )
    if args.trip_placement == "vm-container":
        try:
            client.preflight()
        except TripContainerError as exc:
            # Composed from the host's own reason, never from a request value: safe to print, and the one thing the
            # operator needs. (main() shows a ValueError's text and suppresses any other exception's.)
            raise ValueError(f"the trip-container host failed its start-up check: {exc}") from None
        print(f"trip container host: ssh -> {settings['TRIP_CONTAINER_SSH_USER']}@{settings['TRIP_CONTAINER_SSH_HOST']} "
              "(forced-command key, pinned host key)", flush=True)
    return {
        "placement": args.trip_placement,
        "container_site": client,
        "container_ip_pool": pool,
        "nfs_local_base": os.environ.get("PROVISIONER_TRIP_NFS_LOCAL_BASE", ""),
    }


def _add_companion_ssh_arguments(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--companion-ssh-host", default=os.environ.get("PROVISIONER_COMPANION_SSH_HOST"))
    parser.add_argument("--companion-ssh-user", default=os.environ.get("PROVISIONER_COMPANION_SSH_USER"))
    parser.add_argument("--companion-ssh-key", default=os.environ.get("PROVISIONER_COMPANION_SSH_KEY"))
    parser.add_argument("--companion-ssh-known-hosts", default=os.environ.get("PROVISIONER_COMPANION_SSH_KNOWN_HOSTS"))


def _gateway_adapter(args: argparse.Namespace) -> Any:
    """The adapter that asks the companion host about gateways, or None.

    Independent of whether PROVISIONING is switched on: the VM keeps companion
    provisioning off outside a test run, and the control plane still has to
    know which gateways are running there."""
    if not (args.companion_ssh_host and args.companion_ssh_user and args.companion_ssh_key):
        return None
    from .gateway_reconcile import SshGatewayAdapter

    return SshGatewayAdapter(
        host=args.companion_ssh_host, user=args.companion_ssh_user, key_path=args.companion_ssh_key,
        known_hosts=args.companion_ssh_known_hosts,
    )


def _usage_adapter(args: argparse.Namespace) -> Any:
    """The adapter that reads the companions' token counters over the same forced-command key, or None (no companion SSH host)."""
    if not (args.companion_ssh_host and args.companion_ssh_user and args.companion_ssh_key):
        return None
    from .companion_usage import SshUsageAdapter

    return SshUsageAdapter(
        host=args.companion_ssh_host, user=args.companion_ssh_user, key_path=args.companion_ssh_key,
        known_hosts=args.companion_ssh_known_hosts,
    )


def teardown_adapter(args: argparse.Namespace) -> Any:
    """The channel to the host's trip teardown (trip_delete.py), or None when none of its four settings is set. A
    half-set one, or a key or pin that is not a file, raises: a worker that started anyway would leave every removal
    request waiting with nothing to say why."""
    from .trip_delete import transport_from_settings

    return transport_from_settings({
        "TRIP_TEARDOWN_SSH_HOST": args.trip_teardown_ssh_host or "",
        "TRIP_TEARDOWN_SSH_USER": args.trip_teardown_ssh_user or "",
        "TRIP_TEARDOWN_SSH_KEY": args.trip_teardown_ssh_key or "",
        "TRIP_TEARDOWN_SSH_KNOWN_HOSTS": args.trip_teardown_ssh_known_hosts or "",
    })


def build_parser() -> argparse.ArgumentParser:
    """The CLI surface, separated from main() so the defaults are testable.

    Several of these flags decide whether a provisioning job touches real
    infrastructure, and two of them changed from off to on — that is worth a
    test that reads the default rather than a comment claiming it.
    """
    parser = argparse.ArgumentParser(description=__doc__)
    subparsers = parser.add_subparsers(dest="command", required=True)
    inventory = subparsers.add_parser("inventory", help="read Proxmox inventory without allocating resources")
    inventory.add_argument("--node", required=True)
    cleanup = subparsers.add_parser("cleanup", help="select labelled test resources; Sprint 0 is dry-run only")
    cleanup.add_argument("--inventory", required=True)
    cleanup.add_argument("--test-run-id", required=True)
    cleanup.add_argument(
        "--architecture-profile",
        default=os.environ.get("CONTROL_PLANE_ARCHITECTURE_PROFILE"),
    )
    cleanup.add_argument("--dry-run", action="store_true", required=True)
    worker = subparsers.add_parser("run", help="observe the private PostgreSQL queue")
    worker.add_argument("--database-url-file", default=os.environ.get("CONTROL_PLANE_DATABASE_URL_FILE"))
    worker.add_argument("--poll-seconds", type=float, default=10.0)
    provision = subparsers.add_parser("provision", help="run the provisioner worker loop")
    provision.add_argument(
        "--reconcile-companion", metavar="TRIP_ID",
        help="instead of the loop: give this live trip the companion its provisioning run could not build, "
             "then exit. Refuses unless its latest confirmed intake names exactly one traveller as organizer; "
             "safe to repeat (see ProvisionerWorker.reconcile_companion)",
    )
    provision.add_argument("--database-url-file", default=os.environ.get("CONTROL_PLANE_DATABASE_URL_FILE"))
    provision.add_argument("--deploy-root", default=os.environ.get("PROVISIONER_DEPLOY_ROOT"),
                           help="path to kinerary-deploy directory (PROVISIONER_DEPLOY_ROOT)")
    provision.add_argument("--repo-root", default=os.environ.get("REPO_ROOT"),
                           help="path to kinerary repo (REPO_ROOT / PROVISIONER_REPO_ROOT)")
    provision.add_argument("--vmid-map", default=os.environ.get("PROVISIONER_VMID_MAP"),
                           help='JSON dict of slug→vmid e.g. {"japan-2025":"201"} (PROVISIONER_VMID_MAP)')
    # Both of these default ON. They used to default off, which meant every
    # trip onboarded through the pipeline landed with a live site, no companion
    # profile and no MCP bridge — a "no bridge" row in bring-up.sh's status
    # table was almost never an operator forgetting, it was the default. The
    # pipeline already knew how to do both; nothing turned them on.
    #
    # The templates dir defaults to the one inside --repo-root rather than to a
    # literal path, so "on by default" needs no new configuration on any
    # deployment that already sets a repo root. Resolved after parsing, since
    # repo_root itself may come from the environment.
    provision.add_argument("--companion-templates-dir", default=os.environ.get("PROVISIONER_COMPANION_TEMPLATES_DIR"),
                           help="path to profile-templates/familytrip-companion. Defaults to the copy inside "
                                "--repo-root; pass --no-companion-profile to skip companion-profile creation "
                                "entirely (PROVISIONER_COMPANION_TEMPLATES_DIR)")
    # Host-side companion materialization. Present because the Hermes install a
    # profile must be created in is macOS-native and serves those profiles from
    # the host, so a containerised worker cannot do it locally. Provisioning /
    # install time ONLY — nothing about an already-provisioned trip, its
    # routing, its binding or the Hermes runtime touches this. Expected to be
    # replaced wholesale by the K3s orchestrator path; the adapter contract is
    # what is durable, not the transport.
    provision.add_argument("--companion-ssh-host", default=os.environ.get("PROVISIONER_COMPANION_SSH_HOST"),
                           help="host to materialize companion profiles on, over a forced-command SSH key "
                                "(PROVISIONER_COMPANION_SSH_HOST). Unset keeps the local render_profile.py path.")
    provision.add_argument("--companion-ssh-user", default=os.environ.get("PROVISIONER_COMPANION_SSH_USER"),
                           help="user for --companion-ssh-host (PROVISIONER_COMPANION_SSH_USER)")
    provision.add_argument("--companion-ssh-key", default=os.environ.get("PROVISIONER_COMPANION_SSH_KEY"),
                           help="private key for --companion-ssh-host (PROVISIONER_COMPANION_SSH_KEY)")
    provision.add_argument("--companion-ssh-known-hosts", default=os.environ.get("PROVISIONER_COMPANION_SSH_KNOWN_HOSTS"),
                           help="known_hosts file; without one the first connection is accept-new "
                                "(PROVISIONER_COMPANION_SSH_KNOWN_HOSTS)")
    provision.add_argument("--no-companion-profile", action="store_true",
                           default=os.environ.get("PROVISIONER_COMPANION_PROFILE_ENABLED") == "0",
                           help="skip companion-profile creation, restoring the pre-2026-09 behaviour of deploying "
                                "the site alone (PROVISIONER_COMPANION_PROFILE_ENABLED=0)")
    provision.add_argument("--enable-mcp-bridge", action=argparse.BooleanOptionalAction,
                           default=os.environ.get("PROVISIONER_MCP_BRIDGE_ENABLED", "1") != "0",
                           help="wire each new companion profile to its trip-mcp bridge via setup-mcp.sh — a real "
                                "SSH/Proxmox/hermes-CLI action. On by default; requires a companion templates dir, "
                                "since wiring trip-mcp for a profile that was never created makes no sense "
                                "(PROVISIONER_MCP_BRIDGE_ENABLED=0 to disable)")
    provision.add_argument("--enable-compute", action="store_true",
                           default=os.environ.get("PROVISIONER_COMPUTE_ENABLED") == "1",
                           help="create a fresh LXC (+ NPM proxy host + Cloudflare tunnel DNS) for any slug missing "
                                "from --vmid-map — pct over SSH into Proxmox, real NPM/Cloudflare API calls — "
                                "requires PROXMOX_NODE/PROXMOX_LXC_TEMPLATE/PROXMOX_STORAGE/PROXMOX_BRIDGE, "
                                "NPM_URL and (NPM_API_TOKEN or NPM_IDENTITY+NPM_SECRET), "
                                "CLOUDFLARE_ZONE_ID/CLOUDFLARE_API_TOKEN, and "
                                "PROVISIONER_LXC_IP_POOL/PROVISIONER_LXC_HOSTNAME_DOMAIN/PROVISIONER_LXC_TUNNEL_ID "
                                "(PROVISIONER_COMPUTE_ENABLED=1)")
    # How a NEW trip's public hostname reaches its container. `host` (default):
    # one NPM proxy host, one Cloudflare DNS record and one tunnel ingress rule
    # per trip - the only behaviour that existed before this flag. `wildcard`:
    # none of those; the operator's wildcard record sends every trip hostname
    # to the runtime gateway and the worker records the trip's hostname and LAN
    # address in runtime_routes. Trips that already have a topology.yaml keep
    # what it says whichever this is. Compose passes `${TRIP_ROUTING:-}`, so an
    # unset variable arrives as "" and means `host`.
    # Where a NEW trip's site runs. `lxc` (default): one Proxmox LXC per trip, as always. `vm-container`:
    # one Docker container on the control-plane host; it needs TRIP_ROUTING=wildcard, TRIP_MCP_BRIDGE=shared and
    # the TRIP_CONTAINER_* settings below. A trip's own topology.yaml
    # records its placement and always wins. Compose passes `${TRIP_PLACEMENT:-}`, so an unset variable
    # arrives as "" and means `lxc`.
    provision.add_argument("--trip-placement", type=_choice_of("TRIP_PLACEMENT", TRIP_PLACEMENTS),
                           default=os.environ.get("TRIP_PLACEMENT") or "lxc",
                           help="lxc (default) | vm-container — see above (TRIP_PLACEMENT)")
    # The trip-container host: a forced-command SSH key (scripts/trip-container-host.sh) on the control-plane
    # host, which runs each vm-container trip's site as a Docker container. The worker never holds the Docker
    # socket. All six are needed together (TRIP_PLACEMENT=vm-container requires them; set without it, they only
    # let this worker re-provision containers it built before, and then must be complete too). The key is its
    # own - never the companion one - and the host key is pinned: this channel carries each site's secrets.
    provision.add_argument("--trip-container-ssh-host", default=os.environ.get("TRIP_CONTAINER_SSH_HOST"),
                           help="the control-plane host's address as the worker reaches it (TRIP_CONTAINER_SSH_HOST)")
    provision.add_argument("--trip-container-ssh-user", default=os.environ.get("TRIP_CONTAINER_SSH_USER"),
                           help="the host user whose authorized_keys line forces trip-container-host.sh "
                                "(TRIP_CONTAINER_SSH_USER)")
    provision.add_argument("--trip-container-ssh-key", default=os.environ.get("TRIP_CONTAINER_SSH_KEY"),
                           help="the private key for that user (TRIP_CONTAINER_SSH_KEY)")
    provision.add_argument("--trip-container-ssh-known-hosts", default=os.environ.get("TRIP_CONTAINER_SSH_KNOWN_HOSTS"),
                           help="a known_hosts file pinning the host; required, there is no trust-on-first-use "
                                "(TRIP_CONTAINER_SSH_KNOWN_HOSTS)")
    provision.add_argument("--trip-container-ip-pool", default=os.environ.get("TRIP_CONTAINER_IP_POOL"),
                           help="JSON array of addresses inside the trip network's subnet, one per container, "
                                "never the gateway Docker takes (TRIP_CONTAINER_IP_POOL)")
    provision.add_argument("--trip-container-bridge-url", type=_container_bridge_url,
                           default=os.environ.get("TRIP_CONTAINER_BRIDGE_URL") or "",
                           help="http(s)://<host>[:<port>] of the shared bridge as a trip CONTAINER reaches it; "
                                "exactly the host's own TRIP_CONTAINER_BRIDGE_URL (TRIP_CONTAINER_BRIDGE_URL)")
    # Trip deletion (docs/specs/sprint-10/x-trip-delete.md): a forced-command SSH key (scripts/trip-teardown-host.py) on
    # the control-plane host, which removes a trip an owner asked to remove. All four or none; none means no request is
    # ever run, and the worker says so at start. The key is its own, and the host key is pinned: this channel removes trips.
    provision.add_argument("--trip-teardown-ssh-host", default=os.environ.get("TRIP_TEARDOWN_SSH_HOST"),
                           help="the control-plane host's address as the worker reaches it (TRIP_TEARDOWN_SSH_HOST)")
    provision.add_argument("--trip-teardown-ssh-user", default=os.environ.get("TRIP_TEARDOWN_SSH_USER"),
                           help="the host user whose authorized_keys line forces trip-teardown-host.py "
                                "(TRIP_TEARDOWN_SSH_USER)")
    provision.add_argument("--trip-teardown-ssh-key", default=os.environ.get("TRIP_TEARDOWN_SSH_KEY"),
                           help="the private key for that user (TRIP_TEARDOWN_SSH_KEY)")
    provision.add_argument("--trip-teardown-ssh-known-hosts", default=os.environ.get("TRIP_TEARDOWN_SSH_KNOWN_HOSTS"),
                           help="a known_hosts file pinning the host; required (TRIP_TEARDOWN_SSH_KNOWN_HOSTS)")
    provision.add_argument("--trip-routing", type=_choice_of("TRIP_ROUTING", TRIP_ROUTINGS),
                           default=os.environ.get("TRIP_ROUTING") or "host",
                           help="host (default) | wildcard — see above (TRIP_ROUTING)")
    # Where the trip-mcp bridge runs. `per_trip` (default): one process per trip
    # on a port derived from its vmid, as always. `shared`: one bridge serves
    # every trip, so a vmid that gives no sane port no longer stops the worker
    # asking for a bridge. The request the worker sends is the same either way.
    provision.add_argument("--trip-mcp-bridge", type=_choice_of("TRIP_MCP_BRIDGE", TRIP_MCP_BRIDGES),
                           default=os.environ.get("TRIP_MCP_BRIDGE") or "per_trip",
                           help="per_trip (default) | shared (TRIP_MCP_BRIDGE)")
    # The shared bridge as a trip CONTAINER reaches it. The trip site calls its bridge for booking extraction
    # and enrichment (HERMES_URL), the opposite direction from the companion's connection, and a shared
    # bridge has no per-trip port, so a new trip's .env is written with this address and the worker checks,
    # from inside the container, that the bridge answers there. Required with `shared`, refused without it.
    provision.add_argument("--trip-mcp-shared-site-url", type=_shared_site_url,
                           default=os.environ.get("TRIP_MCP_SHARED_SITE_URL") or "",
                           help="http(s)://<host>[:<port>] of the shared bridge as trip containers reach it "
                                "(TRIP_MCP_SHARED_SITE_URL); required with --trip-mcp-bridge shared")
    provision.add_argument("--poll-seconds", type=float, default=10.0)
    # Issue #119. ON by default, like the bridge itself: a bridge that stops
    # reaching its trip after provisioning is otherwise found by an organizer,
    # not by anyone who can fix it. Two consecutive failed probes mark the trip,
    # so at 30 minutes one is found within about an hour. It only ever runs
    # where the SSH bridge adapter is configured (see BridgeProbeSweep).
    # `or "30"`: compose passes `${PROVISIONER_BRIDGE_PROBE_MINUTES:-}`, so an
    # unset variable arrives as "" — which must mean the default, not a refusal
    # that crash-loops the worker and stops provisioning. A value that IS set
    # but is not a number of minutes still refuses at startup.
    provision.add_argument("--bridge-probe-minutes", type=_non_negative_minutes,
                           default=os.environ.get("PROVISIONER_BRIDGE_PROBE_MINUTES") or "30",
                           help="when idle, re-ask every live trip's trip-mcp bridge whether it still reaches its "
                                "trip at most this often, and record the answer as the trip's reachability — "
                                "alert only, nothing is restarted. 0 turns it off "
                                "(PROVISIONER_BRIDGE_PROBE_MINUTES, default 30)")
    # #349. The control plane decides which companion gateways run. OBSERVE by
    # default: it records every decision and every observation and acts on
    # nothing, so shipping the code changes no running gateway. `enforce` is a
    # deliberate switch; an unreadable value refuses rather than falling back.
    # `or "observe"`: compose passes `${GATEWAY_RECONCILE_MODE:-}`, so an unset
    # variable arrives as "" and means the default.
    provision.add_argument("--gateway-reconcile-mode", type=_reconcile_mode,
                           default=os.environ.get("GATEWAY_RECONCILE_MODE") or "observe",
                           help="observe (default): record which companion gateways should run and what the host "
                                "reports, act on nothing. enforce: also start and stop them. off: do not run "
                                "(GATEWAY_RECONCILE_MODE)")
    provision.add_argument("--gateway-reconcile-minutes", type=_non_negative_minutes,
                           default=os.environ.get("GATEWAY_RECONCILE_MINUTES") or "5",
                           help="how often the gateway reconcile sweeps when idle; a switch of an organizer's "
                                "trip or a lost family message runs one sooner. 0 turns it off "
                                "(GATEWAY_RECONCILE_MINUTES, default 5)")
    provision.add_argument("--companion-usage-minutes", type=_non_negative_minutes,
                           default=os.environ.get("COMPANION_USAGE_MINUTES") or "5",
                           help="how often the worker reads the companions' Hermes token counters into the owner's usage ledger "
                                "when idle; 0 turns it off. It also needs USAGE_LEDGER_ENABLED=1 and a companion SSH host, and "
                                "says at startup which of them is missing (COMPANION_USAGE_MINUTES, default 5)")
    reconcile = subparsers.add_parser(
        "reconcile-gateways",
        help="operator: run one gateway reconcile sweep, show what it would do, or pin a gateway on/off")
    reconcile.add_argument("--database-url-file", default=os.environ.get("CONTROL_PLANE_DATABASE_URL_FILE"))
    _add_companion_ssh_arguments(reconcile)
    which = reconcile.add_mutually_exclusive_group(required=True)
    which.add_argument("--once", action="store_true",
                       help="one sweep now, in --mode (observe unless you say otherwise), then exit")
    which.add_argument("--dry-run", action="store_true",
                       help="decide, ask the host, print what would be started and stopped; write and act on nothing")
    which.add_argument("--pin", nargs=2, metavar=("PROFILE", "on|off|clear"),
                       help="override the decision for one gateway, under the same lock the sweep takes; "
                            "the next enforce sweep applies it")
    which.add_argument("--backfill-markers", action="store_true",
                       help="ask the companion host to write its provenance marker into every managed gateway "
                            "profile that exists (the host refuses any profile it does not manage). Needed once "
                            "for profiles installed before the marker existed, before `enforce` can act on them")
    reconcile.add_argument("--mode", type=_reconcile_mode, default="observe",
                           help="with --once: observe (default) or enforce")
    check = subparsers.add_parser("check-database", help="verify the private worker database connection")
    check.add_argument("--database-url-file", default=os.environ.get("CONTROL_PLANE_DATABASE_URL_FILE"))
    return parser


def _configure_logging() -> None:
    """Without this the worker inherits Python's default root level, WARNING,
    and every logger.info in the package is discarded.

    That is not a cosmetic loss. `provisioner.mcp_bridge_wired` and
    `mcp_bridge_skipped` are both INFO, so on 2026-09-19 a trip came up with no
    trip-mcp and the worker's entire log for that provision was four lines —
    none of them about the bridge. Whether the step ran, declined or was never
    reached could not be established afterwards, because the two outcomes that
    say which are exactly the two that were silent. The failure path
    (`mcp_bridge_failed`) was visible the whole time, which is why nothing
    looked broken.

    INFO is the default because this is a background service whose actions are
    only ever reconstructed from its log, and it emits a handful of lines per
    provision rather than a stream. WORKER_LOG_LEVEL overrides it; an
    unrecognised value falls back to INFO rather than silently disabling
    logging, which would reintroduce the thing this exists to prevent.
    """
    requested = (os.environ.get("WORKER_LOG_LEVEL") or "INFO").upper()
    level = getattr(logging, requested, None)
    if not isinstance(level, int):
        level = logging.INFO
    logging.basicConfig(level=level, format=LOG_FORMAT)


#: The worker's log line. It prints the message and NOTHING from `extra`, so a
#: fact passed only as an extra field is invisible in the log (#292 tracks the
#: worker-wide fix). Named so tests can render lines exactly as the worker does.
LOG_FORMAT = "%(levelname)s %(name)s %(message)s"


def _warn_if_retired_seed_password_is_set() -> None:
    """PROVISIONER_SEED_PASSWORD used to become the login of EVERY new trip site.
    It is gone: each site generates its own. A deployment that still has it set
    would otherwise believe it was in force - nothing would error, the new trips
    would just have different passwords - so say, at startup, that it is
    ignored. Names the variable, never its value."""
    if os.environ.get("PROVISIONER_SEED_PASSWORD"):
        logging.getLogger("control_plane_worker").warning(
            "PROVISIONER_SEED_PASSWORD is set but ignored: every new trip site now generates its "
            "own login password and the organizer is told it. Remove the variable from the "
            "deployment's environment."
        )


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    _configure_logging()
    try:
        if args.command in {"run", "check-database", "provision", "reconcile-gateways"} and not args.database_url_file:
            raise ValueError("--database-url-file or CONTROL_PLANE_DATABASE_URL_FILE is required")
        if args.command == "provision":
            if not args.deploy_root:
                raise ValueError("--deploy-root or PROVISIONER_DEPLOY_ROOT is required")
            if not args.vmid_map:
                raise ValueError("--vmid-map or PROVISIONER_VMID_MAP is required")
            vmid_map = json.loads(args.vmid_map)
            if not isinstance(vmid_map, dict):
                raise ValueError("--vmid-map must be a JSON object of slug→vmid")
            # Originals cannot be rebuilt, so this is the FIRST thing the worker
            # decides, before a secret is read or an adapter built (#733). A store
            # that is REQUIRED (DOCUMENT_STORE_REQUIRED=1, compose.vm.yml) but is
            # not the real volume - an empty directory under an unmounted share
            # - stops the worker here, with the path in the message; the
            # container exits non-zero and Docker's restart policy retries until
            # the share is there, as a trip container does for TRIP.txt. An
            # optional store that is not ready is simply not used. (The relay
            # does NOT exit: it keeps the chats up and refuses each write.)
            from .document_handoff import resolve_document_store
            store_dir = resolve_document_store(os.environ)
            from .companion_profile import NullCompanionProfileAdapter, RenderProfileAdapter
            from .compute import LxcProvisionAdapter, NullComputeAdapter
            from .mcp_bridge import NullMcpBridgeAdapter, ShellMcpBridgeAdapter, SshMcpBridgeAdapter
            from .provisioner import ProvisionerWorker, ShellDeployAdapter
            from .runtime import read_secret_file
            db_url = read_secret_file(args.database_url_file)
            _warn_if_retired_seed_password_is_set()
            _refuse_unsafe_key_and_bridge_settings(args)
            teardown = teardown_adapter(args)
            # Said at every start, because both are chosen by an environment
            # variable and neither shows in a conversation: `wildcard` means a
            # new trip gets no DNS record or proxy host, `shared` means the
            # trip-mcp bridge is not this worker's to start.
            print(f"trip routing: {args.trip_routing}; trip-mcp bridge: {args.trip_mcp_bridge}; "
                  f"trip placement: {args.trip_placement}", flush=True)
            # Off by default: an unconfigured deployment keeps the pre-Phase-G
            # behavior exactly (a slug missing from --vmid-map fails loudly
            # instead of a real LXC/NPM/Cloudflare create happening).
            if args.enable_compute:
                # A vm-container worker needs none of Proxmox's variables or the LXC address pool (it places NEW
                # trips on the control-plane host); they stay optional so it can still re-provision an LXC trip
                # it finds with its own topology, and are required when LXCs are what new trips get.
                lxc_placement = args.trip_placement == "lxc"
                lxc_env = _required_env if lxc_placement else _optional_env
                ip_pool = json.loads(lxc_env("PROVISIONER_LXC_IP_POOL") or "[]")
                if not isinstance(ip_pool, list) or (lxc_placement and not ip_pool):
                    raise ValueError("PROVISIONER_LXC_IP_POOL must be a non-empty JSON array of IPv4 addresses")
                container_extra = _container_adapter_arguments(args)
                # The public-infrastructure variables are required only where a
                # new trip creates public infrastructure: `host` routing. In
                # `wildcard` they may all be unset - and a worker that does
                # still carry them keeps being able to re-provision the host-
                # routed trips that exist (compute._build_provisioner).
                host_routing = args.trip_routing == "host"
                if host_routing and not os.environ.get("NPM_API_TOKEN") and not (
                    os.environ.get("NPM_IDENTITY") and os.environ.get("NPM_SECRET")
                ):
                    raise ValueError(
                        "NPM auth: set NPM_API_TOKEN, or NPM_IDENTITY + NPM_SECRET "
                        "(preferred — the worker then mints a fresh token per job)"
                    )
                compute_adapter = LxcProvisionAdapter(
                    deploy_root=args.deploy_root,
                    node=lxc_env("PROXMOX_NODE"),
                    template=lxc_env("PROXMOX_LXC_TEMPLATE"),
                    storage=lxc_env("PROXMOX_STORAGE"),
                    bridge=lxc_env("PROXMOX_BRIDGE"),
                    ip_pool=ip_pool,
                    hostname_domain=_required_env("PROVISIONER_LXC_HOSTNAME_DOMAIN"),
                    tunnel_id=(_required_env if host_routing else _optional_env)("PROVISIONER_LXC_TUNNEL_ID"),
                    npm_url=(_required_env if host_routing else _optional_env)("NPM_URL"),
                    # NPM tokens expire in ~1 day. Prefer identity/secret so the
                    # worker mints a fresh token per job (compute._mint_npm_token);
                    # a static NPM_API_TOKEN still works but goes stale.
                    npm_api_token=os.environ.get("NPM_API_TOKEN", ""),
                    npm_identity=os.environ.get("NPM_IDENTITY", ""),
                    npm_secret=os.environ.get("NPM_SECRET", ""),
                    cloudflare_zone_id=(_required_env if host_routing else _optional_env)("CLOUDFLARE_ZONE_ID"),
                    cloudflare_api_token=(_required_env if host_routing else _optional_env)("CLOUDFLARE_API_TOKEN"),
                    # Proxmox itself and the RPi4 that runs cloudflared —
                    # confirmed live (2026-08-25) at these defaults; override
                    # via env only if either box ever changes. No Proxmox API
                    # token: pct over the same SSH key kinerary-deploy's
                    # scripts already use for pct exec/pct config.
                    proxmox_host=os.environ.get("PROXMOX_HOST", "192.168.0.40"),
                    proxmox_ssh_user=os.environ.get("PROXMOX_SSH_USER", "root"),
                    proxmox_ssh_key=os.environ.get("PROXMOX_SSH_KEY", "~/.ssh/id_ed25519_proxmox_hermes"),
                    rpi_host=os.environ.get("RPI_HOST", "192.168.0.41"),
                    rpi_ssh_user=os.environ.get("RPI_SSH_USER", "dror"),
                    rpi_ssh_key=os.environ.get("RPI_SSH_KEY", "~/.ssh/id_ed25519_rpi4_hermes"),
                    cloudflare_ingress_service=os.environ.get(
                        "PROVISIONER_CLOUDFLARE_INGRESS_SERVICE", "http://127.0.0.1:8080"
                    ),
                    gateway=os.environ.get("PROXMOX_GATEWAY", "192.168.0.1"),
                    nameserver=os.environ.get("PROXMOX_NAMESERVER", "192.168.0.41"),
                    # No site password is configured here: each new site
                    # generates its own at bootstrap (provisioning.adapters),
                    # and the worker reads it back to tell the organizer.
                    control_plane_exchange_key=os.environ.get("CONTROL_PLANE_EXCHANGE_KEY", ""),
                    # Optional. Set: a new trip's site gets derive(master, trip_id) as its
                    # key and its route says `derived`. Unset: the shared key, as before.
                    # The master goes to no site and no log (compute.derive_trip_key).
                    trip_key_master=os.environ.get("CONTROL_PLANE_TRIP_KEY_MASTER", ""),
                    nfs_host_base=os.environ.get("PROVISIONER_NFS_HOST_BASE", "/mnt/pve/truenas-nfs"),
                    nfs_mount_base=os.environ.get("PROVISIONER_NFS_MOUNT_BASE", "/nfs"),
                    routing=args.trip_routing,
                    # Set only with TRIP_MCP_BRIDGE=shared (refused above otherwise): a new trip's
                    # .env gets HERMES_URL=<this> and its site is checked against the bridge from
                    # inside its own container.
                    shared_bridge_site_url=args.trip_mcp_shared_site_url,
                    **container_extra,
                )
            else:
                compute_adapter = NullComputeAdapter()
            deploy_adapter = ShellDeployAdapter(
                deploy_root=args.deploy_root,
                vmid_map=vmid_map,
                repo_root=args.repo_root,
                compute=compute_adapter,
                # The trips' NFS export as this worker sees it: originals are
                # hard-linked into <slug>/documents instead of travelling with
                # the deploy. Unset keeps the deploy copy.
                trip_nfs_local_base=os.environ.get("PROVISIONER_TRIP_NFS_LOCAL_BASE") or None,
            )
            # Both default ON, so a trip onboarded through the pipeline is
            # born complete: site, companion profile, MCP bridge. The bridge
            # still requires a templates dir, since wiring trip-mcp for a
            # profile that was never created makes no sense — that dependency
            # is the reason the two were ever coupled, and it survives.
            #
            # An explicit opt-out (--no-companion-profile) restores the old
            # behaviour; so does a repo root the templates are not under, which
            # is why the resolution below is quiet rather than fatal. A
            # provisioning job that cannot find templates should still deploy a
            # site, exactly as it did before.
            companion_templates_dir = args.companion_templates_dir
            if not companion_templates_dir and args.repo_root:
                candidate = os.path.join(args.repo_root, "profile-templates", "familytrip-companion")
                if os.path.isdir(candidate):
                    companion_templates_dir = candidate
            if args.no_companion_profile:
                companion_templates_dir = None
            args.companion_templates_dir = companion_templates_dir

            # Host-side wins when configured: a worker that CAN reach a host
            # with the real Hermes install should not fall back to a local
            # render that cannot work from inside a container.
            ssh_configured = bool(
                args.companion_ssh_host and args.companion_ssh_user and args.companion_ssh_key
            )
            if ssh_configured and not args.no_companion_profile:
                from .companion_profile import SshCompanionProfileAdapter
                companion_adapter = SshCompanionProfileAdapter(
                    host=args.companion_ssh_host,
                    user=args.companion_ssh_user,
                    key_path=args.companion_ssh_key,
                    known_hosts=args.companion_ssh_known_hosts,
                )
                # Loudly, at startup. The whole point is not to discover a
                # missing capability one organizer's trip at a time.
                companion_adapter.preflight()
                print(
                    f"companion adapter: ssh -> {args.companion_ssh_user}@{args.companion_ssh_host}"
                    " (provisioning only; forced-command key)",
                    flush=True,
                )
                # The bridge goes where the companion went: node and Hermes are
                # on that host, not in this container (setup-mcp.sh here died
                # on "can't execute 'node'" every provision until 2026-09-11).
                mcp_bridge_adapter = (
                    SshMcpBridgeAdapter(
                        host=args.companion_ssh_host,
                        user=args.companion_ssh_user,
                        key_path=args.companion_ssh_key,
                        known_hosts=args.companion_ssh_known_hosts,
                    )
                    if args.enable_mcp_bridge else NullMcpBridgeAdapter()
                )
            elif args.companion_templates_dir:
                companion_adapter = RenderProfileAdapter(templates_dir=args.companion_templates_dir)
                mcp_bridge_adapter = (
                    ShellMcpBridgeAdapter(
                        deploy_root=args.deploy_root, vmid_map=vmid_map,
                        shared_bridge=args.trip_mcp_bridge == "shared",
                    )
                    if args.enable_mcp_bridge else NullMcpBridgeAdapter()
                )
            else:
                companion_adapter = NullCompanionProfileAdapter()
                mcp_bridge_adapter = NullMcpBridgeAdapter()
            from .enrichment import enrich_config
            import re as _re

            def _consular_lookup(destination: str, home_country: str):
                """Read-only view of control_plane.country_reference, populated
                by interview-mcp's lookup_consular_contacts. A miss (or any DB
                error) returns None and enrich_config just skips the contacts."""
                from .country_key import normalise_country_key
                dest = normalise_country_key(destination)
                home = normalise_country_key(home_country)
                if not dest or not home:
                    return None
                try:
                    import psycopg
                    with psycopg.connect(db_url) as conn:
                        with conn.cursor() as cur:
                            cur.execute(
                                "SELECT contacts FROM control_plane.country_reference "
                                "WHERE destination_country = %s AND home_country = %s",
                                (dest, home),
                            )
                            row = cur.fetchone()
                    if row and isinstance(row[0], list):
                        return row[0]
                except Exception:
                    return None
                return None

            def _venue_lookup(destination: str, names: list):
                """Read-only view of control_plane.venue_links (resolved rows
                only), populated by interview-mcp / the API's retry drain. Fills
                a venue's ticket/official URL when the interview-time search was
                rate-limited. A miss or any DB error returns None."""
                dest = _re.sub(r"\s+", " ", destination).strip().lower()
                wanted = [_re.sub(r"\s+", " ", str(n)).strip().lower() for n in names if str(n).strip()]
                if not dest or not wanted:
                    return None
                try:
                    import psycopg
                    with psycopg.connect(db_url) as conn:
                        with conn.cursor() as cur:
                            cur.execute(
                                "SELECT venue_name, url FROM control_plane.venue_links "
                                "WHERE destination = %s AND url IS NOT NULL "
                                "AND venue_name = ANY(%s)",
                                (dest, wanted),
                            )
                            rows = cur.fetchall()
                    return {name: url for name, url in rows}
                except Exception:
                    return None

            def _destination_info_lookup(destination: str):
                """Read-only view of control_plane.country_reference's
                destination_info, written monthly by the API's refresh job
                (destination-info-store.ts). Keyed by DESTINATION ALONE — the
                same value is duplicated across every home_country row for that
                destination, so any row answers; the freshest is taken in case a
                fan-out was interrupted partway. A miss (or any DB error)
                returns None and enrich_config keeps only the deterministic
                lines it derives itself.

                The key comes from the shared helper, NOT open-coded here: the
                writers bound it at 80 characters and a reader that does not
                would look up a key no row can hold. See country_key.py.

                ERRORS ARE DELIBERATELY NOT SWALLOWED HERE. Returning None on a
                DB failure would make a broken database indistinguishable from a
                destination nobody has refreshed yet: both would produce the
                same `destination_info_miss` line, so rotated credentials or a
                network partition would log something harmless-looking on every
                provision and nothing would say the cache was unreachable. The
                exception propagates one frame to _enrich_destination_info,
                which logs it as `destination_info_failed` WITH the traceback
                and suppresses the miss line. Enrichment still cannot fail a
                provision — enrich_config wraps the whole pass.

                (The `_consular_lookup` above still swallows, which is the same
                blind spot on the older path. Left alone deliberately: it is
                pre-existing and feeds a live trip's embassy numbers.)"""
                from .country_key import normalise_country_key
                dest = normalise_country_key(destination)
                if not dest:
                    return None
                import psycopg
                with psycopg.connect(db_url) as conn:
                    with conn.cursor() as cur:
                        cur.execute(
                            "SELECT destination_info, destination_info_source "
                            "FROM control_plane.country_reference "
                            "WHERE destination_country = %s "
                            "AND destination_info_fetched_at IS NOT NULL "
                            "ORDER BY destination_info_fetched_at DESC LIMIT 1",
                            (dest,),
                        )
                        row = cur.fetchone()
                if row and isinstance(row[0], dict):
                    # ONLY THE PROSE CROSSES THIS LINE. `destination_info_source`
                    # is selected because the query is the reference read shared
                    # with destination-info-store.ts, but it is deliberately NOT
                    # copied into the returned dict: it holds `hermes:<profile>`,
                    # an internal profile identifier, and anything in this dict
                    # is one hop from a trip config and from GET /api/config,
                    # which every authenticated family member can read.
                    # Reviewed on #156 — it used to be copied here as
                    # `info["source"]`. Which profile wrote a line is answered
                    # server-side from the column itself, not on the wire.
                    return dict(row[0])
                return None

            def _enrich(config, destination):
                return enrich_config(
                    config, destination,
                    consular_lookup=_consular_lookup,
                    venue_lookup=_venue_lookup,
                    destination_info_lookup=_destination_info_lookup,
                )

            worker_obj = ProvisionerWorker(
                db_url=db_url, deploy=deploy_adapter,
                companion=companion_adapter, mcp_bridge=mcp_bridge_adapter,
                # Live destination enrichment (currency/emergency/coords/hero,
                # plus consular contacts from the cross-trip reference store).
                # Always on in a real run: it self-guards and degrades to "no
                # enrichment", never a failure.
                enrich=_enrich,
                # Same checkout the deploy adapter tars from; the worker uses it
                # to materialize the promoted release's source_revision.
                repo_root=args.repo_root,
                # Operator's chat id for the provisioning-outcome DM. Same chat
                # as the control-plane API's approval notification, so the two
                # halves of one run land in one place. Unset simply enqueues no
                # operator rows.
                operator_chat_id=os.environ.get("CONTROL_PLANE_OPERATOR_CHAT_ID", ""),
                # The relay's document store. Unset provisions without source
                # documents, which is what every trip before them had.
                document_store_dir=store_dir,
            )
            if args.reconcile_companion:
                print(json.dumps(worker_obj.reconcile_companion(args.reconcile_companion), sort_keys=True), flush=True)
                return 0
            # The bridge probe (issue #119) rides the same loop, in the same
            # thread, only when no job was found — so it can never race a
            # provision that is re-wiring the same trip's bridge. Off, and said
            # so at startup, wherever the adapter cannot probe (the bridge flag
            # off, or no companion SSH host).
            from .mcp_bridge import BridgeProbeSweep
            bridge_sweep = BridgeProbeSweep(db_url, mcp_bridge_adapter, interval_minutes=args.bridge_probe_minutes)
            print(bridge_sweep.describe(), flush=True)
            from .gateway_reconcile import GatewayReconcileSweep
            gateway_sweep = GatewayReconcileSweep(
                db_url, _gateway_adapter(args),
                mode=args.gateway_reconcile_mode, interval_minutes=args.gateway_reconcile_minutes,
            )
            print(gateway_sweep.describe(), flush=True)
            # The owner's usage ledger, companion half (companion_usage.py): off, and said so, without USAGE_LEDGER_ENABLED=1.
            from .companion_usage import CompanionUsageSweep
            usage_sweep = CompanionUsageSweep(
                db_url, _usage_adapter(args), interval_minutes=args.companion_usage_minutes,
            )
            print(usage_sweep.describe(), flush=True)
            # An owner's removal requests (trip_delete.py): off, and said so, until the teardown channel is configured.
            from .trip_delete import TripDeleteSweep
            delete_sweep = TripDeleteSweep(db_url, teardown,
                                           operator_chat_id=os.environ.get("CONTROL_PLANE_OPERATOR_CHAT_ID", ""))
            print(delete_sweep.describe(), flush=True)
            import signal
            stopping = False
            def _stop(_sig: int, _frame: object) -> None:
                nonlocal stopping
                stopping = True
            signal.signal(signal.SIGTERM, _stop)
            signal.signal(signal.SIGINT, _stop)
            poll_loop(worker_obj, bridge_sweep, args.poll_seconds, lambda: stopping, gateway_sweep=gateway_sweep, usage_sweep=usage_sweep,
                      delete_sweep=delete_sweep)
            return 0
        if args.command == "reconcile-gateways":
            from .gateway_reconcile import GatewayReconcileSweep, format_plan, set_pin
            from .runtime import read_secret_file
            db_url = read_secret_file(args.database_url_file)
            adapter = _gateway_adapter(args)
            if adapter is None:
                raise ValueError("a companion SSH host, user and key are required "
                                 "(--companion-ssh-host/-user/-key or PROVISIONER_COMPANION_SSH_*)")
            if args.pin:
                profile, state = args.pin
                print(json.dumps(set_pin(db_url, adapter, profile, state), sort_keys=True), flush=True)
                return 0
            if args.backfill_markers:
                import psycopg
                from psycopg.rows import dict_row
                from .gateway_reconcile import load_facts
                from datetime import datetime, timezone
                with psycopg.connect(db_url, row_factory=dict_row, autocommit=True, connect_timeout=10) as conn:
                    names = list(dict.fromkeys(f.profile for f in load_facts(conn, datetime.now(timezone.utc)) if not f.retired))
                result = adapter.backfill(names)
                for name in names:
                    print(f"{name}: {result[name]}", flush=True)
                return 0
            sweep = GatewayReconcileSweep(db_url, adapter, mode=args.mode, interval_minutes=5)
            summary = sweep.run(dry_run=args.dry_run)
            print(format_plan(summary), flush=True)
            return 0 if summary["result"] == "ok" else 1
        if args.command == "run":
            from .runtime import run
            return run(args.database_url_file, args.poll_seconds)
        if args.command == "check-database":
            from .runtime import database_status, read_secret_file
            print(json.dumps(database_status(read_secret_file(args.database_url_file)), sort_keys=True))
            return 0
        if args.command == "inventory":
            authorization = "PVEAPIToken=" + _required_env("PROXMOX_TOKEN_ID") + "=" + _required_env("PROXMOX_TOKEN_SECRET")
            transport = ProxmoxHttpTransport(
                _required_env("PROXMOX_URL"), authorization, os.environ.get("PROXMOX_CA_BUNDLE")
            )
            print(json.dumps(ProxmoxInventory(transport, args.node).inspect(), indent=2, sort_keys=True))
            return 0
        if not args.architecture_profile:
            raise ValueError("--architecture-profile or CONTROL_PLANE_ARCHITECTURE_PROFILE is required")
        resources = json.loads(Path(args.inventory).read_text(encoding="utf-8"))
        allowed_name_prefix = load_test_resource_name_prefix(args.architecture_profile)
        selected = select_test_resources(resources, args.test_run_id, allowed_name_prefix)
        print(json.dumps({"dry_run": True, "test_run_id": args.test_run_id, "selected": selected}, indent=2, sort_keys=True))
        return 0
    except (OSError, ValueError, UnsafeCleanupError, json.JSONDecodeError) as exc:
        parser.error(str(exc))
    except Exception as exc:  # psycopg and any other driver land here
        parser.error(safe_failure_message(exc))


if __name__ == "__main__":
    raise SystemExit(main())
