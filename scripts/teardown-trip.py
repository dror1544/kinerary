#!/usr/bin/env python3
"""Tear a provisioned TEST trip all the way down: the operator's command line.

The teardown itself, its step order and this command's `--help` text live in scripts/trip_teardown.py, which the owner's
deletion request (scripts/trip-teardown-host.py) runs too. This file is the command, and the one thing the module may not
carry: the addresses and key names this house's provisioner falls back to when the environment sets none
(BACKLOG in .preflight-allow, hard rule 6). The forced command has no such fallback and refuses when they are unset.

    scripts/teardown-trip.py --trip italy-2026                      # the plan
    scripts/teardown-trip.py --trip trip_1e35d697ca... --execute    # do it
"""
import importlib.util
import sys
from pathlib import Path


def _module():
    """scripts/trip_teardown.py, loaded by path: this file may be run, or imported, from anywhere."""
    if "trip_teardown" not in sys.modules:
        spec = importlib.util.spec_from_file_location("trip_teardown", Path(__file__).with_name("trip_teardown.py"))
        module = importlib.util.module_from_spec(spec)
        sys.modules["trip_teardown"] = module
        spec.loader.exec_module(module)
    return sys.modules["trip_teardown"]


trip_teardown = _module()
trip_teardown.DEPLOYMENT_DEFAULTS.update({
    "PROXMOX_HOST": "192.168.0.40", "PROXMOX_SSH_USER": "root",
    "KINERARY_PROXMOX_SSH_KEY": "~/.ssh/id_ed25519_proxmox_hermes",
    "RPI_HOST": "192.168.0.41", "RPI_SSH_USER": "dror",
    "KINERARY_RPI_SSH_KEY": "~/.ssh/id_ed25519_rpi4_hermes",
})

if __name__ == "__main__":
    raise SystemExit(trip_teardown.main())
