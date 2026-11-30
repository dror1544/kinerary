"""A python the install host will agree to run, for the tests that need PyYAML.

scripts/companion-install-host.sh runs a python only when root (or a uid its own environment names) owns every
component of its path and nothing in the path is writable by a group or by others, and never one under the sandbox's
~/.hermes (security finding 2026-11-28; see find_yaml_python). The sandboxes here used to plant a symlink to
sys.executable at ~/.hermes/hermes-agent/venv/bin/python3 for it to find, which is exactly the file it now refuses.

`install(home)` writes a stand-in OUTSIDE ~/.hermes (a two-line shell script that runs this test's own interpreter,
which has PyYAML) and returns the two environment entries a deployment would set to name it. A test merges them
into the environment it hands the script: `{**trust_env, "HOME": ..., "PATH": ...}`.
"""
from __future__ import annotations

import os
import stat
import sys
from pathlib import Path


def install(home: Path) -> dict[str, str]:
    directory = home / "trusted-python"
    directory.mkdir(parents=True, exist_ok=True)
    directory.chmod(0o755)
    shim = directory / "python3"
    shim.write_text(f'#!/bin/sh\nexec "{sys.executable}" "$@"\n')
    shim.chmod(0o755 & ~(stat.S_IWGRP | stat.S_IWOTH))
    return {
        "KINERARY_YAML_PYTHON": str(shim),
        "KINERARY_TRUSTED_INTERPRETER_UIDS": str(os.getuid()),
    }
