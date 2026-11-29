#!/usr/bin/python3 -I
"""Print the relay key for ONE gateway id, derived from a root-only master.  (#597 K1)

    relay-gateway-key-store.py <gateway id>      ->  one line: 64 lowercase hex

    key = hex(HMAC-SHA256(master, "kinerary-relay-gateway:v1:" + id))

the same function as deriveGatewayKey in control-plane/api/src/relay/protocol.ts,
pinned to it by control-plane/api/test/fixtures/relay-key-vectors.json.

WHY IT EXISTS. A relay running `relay.gateway_key_mode: derived` accepts only
derived keys. The installer (companion-install-host.sh) runs as a user that a
companion's own user can read the files of, so the derivation master must not be
somewhere that user can read. This helper is the one thing allowed to read it: a
deployment installs it root-owned, keeps the master in a root-only file, and lets
the installer's user (and nobody else: never the companion's) run it through a
sudoers line that fixes the full command. The installer reads the one derived key
from stdout (KINERARY_RELAY_GATEWAY_KEY_HOOK in companion-install-host.sh). A
derived key opens one gateway id only; the master opens all of them.

THE CONTRACT. Exactly one argument, a gateway id in the profile-name alphabet
(which excludes ':', so also anything beginning with the derivation label). On
anything else — a bad id, a master file that is missing, empty, not a regular
file, a symlink, not owned by root, readable or writable by anyone else, or equal
to the shared secret when that file exists — it prints NOTHING on stdout and exits
non-zero. It prints only the key, never the master, and its messages (stderr) name
the reason, never a value or a path's contents.

WHERE THE FILES ARE. Constants below, fixed at install time by the deployment's
copy of this file: not an argument and not an environment variable, because the
caller of a sudoers-granted helper must not choose which file it reads.
"""
from __future__ import annotations

import hashlib
import hmac
import os
import re
import stat
import sys

#: The derivation master (relay.gateway_key_master_refs[0]'s value): root:root 0600.
MASTER_FILE = "/etc/kinerary/relay-gateway-key-master"
#: The relay's shared secret (relay.gateway_secret_refs[0]), when this host has it. When the file exists the master
#: must differ from it: a master equal to a shared secret writes keys no running relay accepts. Absent is skipped,
#: because a derived-only host need not keep the shared secret at all.
SHARED_SECRET_FILE = "/etc/kinerary/relay-gateway-secret"
#: Who must own those files. A module constant so a test can set it; there is deliberately no override outside the file.
REQUIRED_UID = 0

GATEWAY_KEY_LABEL = "kinerary-relay-gateway:v1:"
#: The same rule the installer applies before a name becomes a path component. No ':' fits it.
PROFILE_NAME = re.compile(r"[a-z0-9][a-z0-9-]{1,62}")
MAX_SECRET_BYTES = 4096


class Refusal(Exception):
    """A reason to print nothing. The message never contains a secret."""


def read_root_file(path: str, what: str) -> str:
    """The stripped text of a root-owned file, opened without following a symlink and judged on the open
    descriptor, not on the path (so nothing can be swapped in between the check and the read)."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    except FileNotFoundError:
        raise Refusal(f"the {what} file does not exist")
    except OSError:
        raise Refusal(f"the {what} file cannot be opened (a symlink, or no permission)")
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            raise Refusal(f"the {what} file is not a regular file")
        if info.st_uid != REQUIRED_UID:
            raise Refusal(f"the {what} file is not owned by the required user")
        if info.st_mode & 0o077:
            raise Refusal(f"the {what} file is readable or writable by group or others (it must be 0600)")
        raw = os.read(fd, MAX_SECRET_BYTES + 1)
    finally:
        os.close(fd)
    if len(raw) > MAX_SECRET_BYTES:
        raise Refusal(f"the {what} file is too long to be a secret")
    try:
        value = raw.decode("utf-8").strip()
    except UnicodeDecodeError:
        raise Refusal(f"the {what} file is not text")
    if not value:
        raise Refusal(f"the {what} file is empty")
    return value


def derive_gateway_key(master: str, gateway_id: str) -> str:
    return hmac.new(master.encode(), (GATEWAY_KEY_LABEL + gateway_id).encode(), hashlib.sha256).hexdigest()


def key_for(gateway_id: str) -> str:
    if not PROFILE_NAME.fullmatch(gateway_id) or ":" in gateway_id or gateway_id.startswith(GATEWAY_KEY_LABEL):
        raise Refusal("the gateway id is not a profile name")
    master = read_root_file(MASTER_FILE, "master")
    if os.path.lexists(SHARED_SECRET_FILE):
        # Present means checked: a shared-secret file that cannot be read is a refusal, not a skip.
        shared = read_root_file(SHARED_SECRET_FILE, "shared secret")
        if hmac.compare_digest(master.encode(), shared.encode()):
            raise Refusal("the master equals the shared secret (the derivation master must be one no gateway has held)")
    return derive_gateway_key(master, gateway_id)


def main(argv: list[str]) -> int:
    if len(argv) != 2:
        print("relay-gateway-key-store: exactly one argument, a gateway id", file=sys.stderr)
        return 2
    try:
        key = key_for(argv[1])
    except Refusal as why:
        print(f"relay-gateway-key-store: refused: {why}", file=sys.stderr)
        return 1
    except Exception:  # noqa: BLE001 - anything unforeseen is still a refusal with nothing on stdout
        print("relay-gateway-key-store: refused: unexpected error", file=sys.stderr)
        return 1
    sys.stdout.write(key + "\n")
    sys.stdout.flush()
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
