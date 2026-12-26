#!/usr/bin/env bash
# Materialize one trip companion on this host, from a handoff supplied on stdin.
#
# THIS IS A TRUST BOUNDARY. It is the forced command for a dedicated SSH key
# used by the provisioning worker, and it is written on the assumption that
# everything arriving from the other side is untrusted:
#
#   - `$SSH_ORIGINAL_COMMAND` is IGNORED, deliberately and completely. That
#     string is whatever the caller typed after `ssh host …`, and honouring any
#     part of it is what turns a single-purpose key into general host
#     execution. It is not read, not logged, not branched on.
#   - Which KIND of bridge a companion is wired to (one `mcp.js` per trip, or the
#     one shared process) is this host's own decision, read from this script's
#     environment (KINERARY_SHARED_BRIDGE_ROUTES_DIR and _URL; see "The SHARED
#     trip-mcp bridge" below). No request field can turn it on or choose where it
#     writes or what it talks to.
#   - No arguments are accepted. Invocation shape is fixed.
#   - Every host-side path is derived here. The handoff names a profile; it
#     does not choose where anything is written.
#   - The profile name is charset-checked BEFORE it is ever used as a path
#     component, because it becomes a directory under ~/.hermes/profiles.
#
# Why SSH at all: the Hermes install this must create a profile in is a macOS
# arm64 venv (`~/.hermes/hermes-agent/venv` — Mach-O, pinned to absolute host
# paths, 1.5G), and the profiles it creates are served by the gateway running
# on this host. A containerised Hermes could neither execute nor create
# profiles for the build that actually runs them.
#
# This is a BRIDGE, not a foundation. The durable contract is the adapter's:
# "materialize this companion from this validated handoff". Under the planned
# K3s direction a trip companion becomes an orchestrated deployable unit and
# this path disappears without the provisioning contract changing. Do not
# spread SSH-to-this-Mac into any other layer, and do not let an already
# provisioned trip depend on it at runtime — nothing here is on the path of a
# live trip, its routing, or its chat binding.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RENDER="$REPO_ROOT/profile-templates/familytrip-companion/render_profile.py"

# A forced command runs with a non-interactive, non-login PATH — no shell rc is
# sourced — so `hermes` at ~/.local/bin is not found the way it is in a
# terminal. `render_profile.py` shells `hermes profile create` itself, so the
# child needs this too, not just the check below. Set explicitly here rather
# than depending on the caller: the wrapper deriving its own environment is the
# same principle as it deriving its own paths.
PATH="$HOME/.local/bin:/usr/local/bin:/opt/homebrew/bin:$PATH"
export PATH

die() { printf 'companion-install-host: %s\n' "$1" >&2; exit 2; }

[ -f "$RENDER" ] || die "render_profile.py not found at $RENDER"
command -v hermes >/dev/null 2>&1 || die "hermes CLI not on PATH for $(whoami)"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/companion-install.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
chmod 700 "$WORK"

# The handoff, and nothing else, comes from the caller.
HANDOFF="$WORK/handoff.json"
umask 077
# At most 64 KiB, whatever the request kind: the largest real handoff is a few
# KiB, and an unbounded read is a way to fill the disk through the forced
# command. One byte more than the cap is read so an oversize request is REFUSED,
# not silently truncated into something that might still parse.
head -c 65537 > "$HANDOFF"
[ -s "$HANDOFF" ] || die "empty handoff on stdin"
[ "$(wc -c < "$HANDOFF" | tr -d ' ')" -le 65536 ] || die "request larger than 64 KiB refused"

# Validate before use. `render_profile.py` does its own strict schema check and
# forbidden-key scan; this is the narrower question of whether the values that
# become filesystem paths are safe to treat as ones.
#
# Three requests arrive on this key: a companion handoff (the default); since
# 2026-09-11 a `trip_mcp_bridge_request`; and since 2026-09-28 a
# `trip_mcp_bridge_probe` (issue #119). The last two carry NOTHING but a trip
# slug and a profile name. Everything the bridge needs beyond those two (the
# site's address, the container, the port) is read from this host's own
# kinerary-deploy files below, never from the request.
#
# Since 2026-10-21 (issue #349) three more, all about which gateways run:
# `companion_gateway_status` (READ-ONLY: a list of profile NAMES) and
# `companion_gateway_backfill` (a list of NAMES to mark as managed), neither of
# which carries a `profile` object and so both are validated separately; and
# `companion_gateway_action`, one profile name, a verb from the closed set
# start|stop, and optionally the trip slug whose bridge to check first.
#
# Since 2026-12-05 (owner dashboard slice S2b) one more READ-ONLY request:
# `companion_usage_read`, a list of profile NAMES and a `since_epoch`. It answers
# with each profile's Hermes token COUNTERS (numbers, a model id, a provider id)
# and nothing a person wrote: the one table it opens is `session_model_usage`, in
# `state.db` opened read-only, with a hash made here in place of the session id.
# See write_usage_probe below.
#
# Since 2026-11-16 (#568 slice R2) one more: `companion_profile_rerender`, which
# brings an EXISTING companion's SOUL.md and skills to the release a rollout is
# bringing its trip to. It carries a profile name, a mode (check|apply), whether
# an edited profile may be overwritten, the release's id and commit, and the
# handoff the render needs. It is the one request that is not self-contained:
# the render code and templates it uses are the RELEASE's, in a directory the
# caller hands over through the environment (KINERARY_RELEASE_TREE). An SSH
# forced command cannot set an environment variable, so the worker's key can
# never point this at a tree of its own choosing; only a process already running
# on this host as this user can, which is the rollout command. Without the
# variable the request is refused (see rerender_profile below).
#
# Since 2026-12-21 (owner dashboard F2, docs/specs/sprint-10/x-owner-f2-companion-delivery.md) two more, both about the three
# model keys of a profile's config.yaml. `companion_model_read` (READ-ONLY, open to the worker's key, like `companion_usage_read`):
# a list of profile NAMES; it answers with each profile's model chain as provider and model NAMES, re-serialised from values
# checked against a pattern, and nothing else a config.yaml holds. `companion_model_apply` WRITES: one profile name and the chain
# the control plane wants it to run. Like the re-render it is refused unless KINERARY_RELEASE_TREE is set, so the worker's key
# can never use it, and the chain is checked HERE (a closed provider list, a model pattern, one to four entries, every provider
# signed in to Hermes on this host): the database that supplied it is not trusted. See write_model_config below.
VALIDATED="$(
  /usr/bin/python3 - "$HANDOFF" <<'PY'
import json, re, sys
try:
    d = json.load(open(sys.argv[1]))
except Exception as e:
    print(f"handoff is not valid JSON: {e}", file=sys.stderr); raise SystemExit(2)
if not isinstance(d, dict):
    print("refusing a request that is not a JSON object", file=sys.stderr); raise SystemExit(2)
kind = d.get("record_type") or "trip_assistant_profile_input"
if kind not in ("trip_assistant_profile_input", "trip_mcp_bridge_request", "trip_mcp_bridge_probe",
                "companion_gateway_status", "companion_gateway_backfill", "companion_gateway_action",
                "companion_profile_rerender", "companion_usage_read", "companion_model_read", "companion_model_apply"):
    print(f"refusing unknown request type: {kind!r}", file=sys.stderr); raise SystemExit(2)
if kind == "companion_usage_read":
    # Profile NAMES and one integer, nothing else (owner dashboard S2b). Same name pattern as every other request, because the probe
    # below turns each name into a directory under ~/.hermes/profiles.
    names = d.get("profiles")
    since = d.get("since_epoch")
    if (not isinstance(names, list) or not 1 <= len(names) <= 200 or len(set(map(str, names))) != len(names)
            or not all(isinstance(n, str) and re.fullmatch(r"[a-z0-9][a-z0-9-]{1,62}", n) for n in names)
            or type(since) is not int or not 0 <= since <= 4102444800
            or d.get("schema_version", 1) not in (1, 2) or type(d.get("schema_version", 1)) is not int):
        print("refusing an unsafe usage read request", file=sys.stderr); raise SystemExit(2)
    print(f"{kind}\t\t\t"); raise SystemExit(0)
if kind == "companion_model_read":
    # Profile NAMES and nothing else (owner dashboard F2). The reader below turns each name into a directory under ~/.hermes/profiles.
    names = d.get("profiles")
    version = d.get("schema_version", 1)
    if (not isinstance(names, list) or not 1 <= len(names) <= 200 or len(set(map(str, names))) != len(names)
            or not all(isinstance(n, str) and re.fullmatch(r"[a-z0-9][a-z0-9-]{1,62}", n) for n in names)
            or type(version) is not int or version != 1):
        print("refusing an unsafe model read request", file=sys.stderr); raise SystemExit(2)
    print(f"{kind}\t\t\t"); raise SystemExit(0)
if kind in ("companion_gateway_status", "companion_gateway_backfill"):
    # A list of profile NAMES and nothing else (issue 349). Each one is checked
    # with the same pattern as every other name that reaches this host, because
    # the status handler below reads a directory and matches a process by it.
    names = d.get("profiles")
    if (not isinstance(names, list) or not 1 <= len(names) <= 200 or len(set(map(str, names))) != len(names)
            or not all(isinstance(n, str) and re.fullmatch(r"[a-z0-9][a-z0-9-]{1,62}", n) for n in names)):
        print("refusing an unsafe gateway status request", file=sys.stderr); raise SystemExit(2)
    print(f"{kind}\t\t\t"); raise SystemExit(0)
profile = d.get("profile") or {}
name = profile.get("name") if isinstance(profile, dict) else None
# Conservative on purpose: this becomes ~/.hermes/profiles/<name>. No dots (no
# traversal), no separators, no spaces, bounded length.
if not isinstance(name, str) or not re.fullmatch(r"[a-z0-9][a-z0-9-]{1,62}", name):
    print(f"refusing unsafe profile name: {name!r}", file=sys.stderr); raise SystemExit(2)
if kind == "companion_model_apply":
    # An unsafe profile name or envelope is refused here (exit 2, like every other request). A CHAIN that fails its checks is not: it
    # is the verdict `refused_invalid`, so a caller can tell that a chain is not one apart from a request that did not run. The chain
    # that passes is written to its own mode-600 file (umask 077 is already set), re-serialised from the checked values, for the
    # model_config.py below: nothing of the request text reaches that file or the line printed here.
    import os
    version = d.get("schema_version", 1)
    if type(version) is not int or version != 1:
        print("refusing a model apply request with an unknown schema_version", file=sys.stderr); raise SystemExit(2)
    PROVIDERS = ("anthropic", "openai-codex", "openrouter")
    MODEL = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}")
    # A model id never looks like a credential: a key pasted into a model field must not travel on as a "model name".
    KEYLIKE = re.compile(r"(?:^|/)(?:(?:sk|rk|pk)[-_]|ghp_|gho_|xox|AKIA|eyJ)|[A-Za-z0-9]{40,}")

    def entry(x):
        if (isinstance(x, dict) and set(x) == {"provider", "model"} and isinstance(x["provider"], str) and x["provider"] in PROVIDERS
                and isinstance(x["model"], str) and MODEL.fullmatch(x["model"]) and not KEYLIKE.search(x["model"])):
            return {"provider": x["provider"], "model": x["model"]}
        return None

    checked = None
    wanted = d.get("wanted")
    if isinstance(wanted, dict) and set(wanted) <= {"chain", "delegation"} and isinstance(wanted.get("chain"), list) and 1 <= len(wanted["chain"]) <= 4:
        items = [entry(x) for x in wanted["chain"]]
        pairs = [(i["provider"], i["model"]) for i in items if i]
        delegation = wanted.get("delegation")
        picked = None if delegation is None else entry(delegation)
        if all(items) and len(set(pairs)) == len(pairs) and (delegation is None or picked):
            checked = {"chain": items, "delegation": picked}
    if checked is not None:
        fd = os.open(os.path.join(os.path.dirname(sys.argv[1]), "model-wanted.json"), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w") as fh:
            json.dump(checked, fh)
    state = "checked" if checked is not None else "refused_invalid"
    print(f"{kind}\t{name}\t\t{state}")
    raise SystemExit(0)
slug = ""
action = ""
if kind == "companion_gateway_action":
    action = d.get("action")
    if action not in ("start", "stop"):
        print(f"refusing unknown gateway action: {action!r}", file=sys.stderr); raise SystemExit(2)
if kind in ("trip_mcp_bridge_request", "trip_mcp_bridge_probe", "companion_gateway_action"):
    # Absent or a string, nothing else: 0, false, [] and {} are not "no slug".
    raw = d.get("slug")
    if raw is not None and not isinstance(raw, str):
        print(f"refusing unsafe trip slug: {raw!r}", file=sys.stderr); raise SystemExit(2)
    slug = raw or ""
    # Becomes ~/kinerary-deploy/trips/<slug>: the trip-slug grammar, no more.
    if slug != "" and (not re.fullmatch(r"[a-z0-9]+(-[a-z0-9]+)*", slug) or len(slug) > 80):
        print(f"refusing unsafe trip slug: {slug!r}", file=sys.stderr); raise SystemExit(2)
    if slug == "" and kind != "companion_gateway_action":
        print(f"refusing unsafe trip slug: {slug!r}", file=sys.stderr); raise SystemExit(2)
if kind == "companion_profile_rerender":
    # Every value that reaches the tab-separated line below is matched against an
    # ASCII pattern first: a tab or a newline in one would be a second, forged field.
    mode = d.get("mode")
    if mode not in ("check", "apply"):
        print(f"refusing unknown re-render mode: {mode!r}", file=sys.stderr); raise SystemExit(2)
    allow = d.get("allow_edited")
    if allow is not True and allow is not False:
        print("refusing a re-render whose allow_edited is not true or false", file=sys.stderr); raise SystemExit(2)
    release = d.get("release")
    rid = release.get("id") if isinstance(release, dict) else None
    commit = release.get("commit") if isinstance(release, dict) else None
    if (not isinstance(rid, str) or not re.fullmatch(r"[A-Za-z0-9_.-]{1,80}", rid)
            or not isinstance(commit, str) or not re.fullmatch(r"[a-f0-9]{40}", commit)):
        print("refusing a re-render that does not name its release", file=sys.stderr); raise SystemExit(2)
    handoff = d.get("handoff")
    if (not isinstance(handoff, dict) or handoff.get("record_type") != "trip_assistant_profile_input"
            or not isinstance(handoff.get("profile"), dict) or handoff["profile"].get("name") != name):
        print("refusing a re-render whose handoff is not the profile's own", file=sys.stderr); raise SystemExit(2)
    # The handoff goes to its own file, mode 600 (umask 077 is already set), for render_profile.py.
    import os
    fd = os.open(os.path.join(os.path.dirname(sys.argv[1]), "rerender-handoff.json"), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w") as fh:
        json.dump(handoff, fh, ensure_ascii=False)
    print(f"{kind}\t{name}\t\t{mode}\t{1 if allow else 0}\t{rid}\t{commit}")
    raise SystemExit(0)
print(f"{kind}\t{name}\t{slug}\t{action}")
PY
)" || die "handoff validation failed"
REQUEST_KIND="$(printf '%s' "$VALIDATED" | cut -f1)"
PROFILE_NAME="$(printf '%s' "$VALIDATED" | cut -f2)"
TRIP_SLUG="$(printf '%s' "$VALIDATED" | cut -f3)"
GATEWAY_ACTION="$(printf '%s' "$VALIDATED" | cut -f4)"
RERENDER_ALLOW="$(printf '%s' "$VALIDATED" | cut -f5)"
RERENDER_RELEASE_ID="$(printf '%s' "$VALIDATED" | cut -f6)"
RERENDER_RELEASE_COMMIT="$(printf '%s' "$VALIDATED" | cut -f7)"

# ── Which companion gateways run on THIS host (issue #349) ────────────────────
#
# The control plane decides which companions run; to decide it has to see, and
# to enforce it has to start and stop. Three request kinds, all naming PROFILES
# and nothing else the caller controls:
#
#   companion_gateway_status    READ-ONLY. For each name asked: running, duplicate,
#                               stopped or absent.
#   companion_gateway_backfill  writes the provenance marker into profiles that
#                               exist and are not on the deny list.
#   companion_gateway_action    start|stop one profile's gateway (handler below,
#                               after the bridge helpers it uses).
#
# A gateway is recognised the way scripts/e2e-full-cycle.py already does, by its
# command line: `-p|--profile <name> gateway run`, which launchd runs on a Mac and
# an s6 slot in the Hermes container runs on the VM (visible to this host's ps).
# A supervisor wrapper whose own arguments repeat that command line is ONE
# gateway, not two: a match whose parent is also a match for the same profile is
# not counted, so `duplicate` means two independent starters, the thing the
# upgrade precondition worries about.
#
# Written to a file, not inlined: macOS /bin/bash 3.2 mis-parses quotes inside a
# here-document inside a command substitution. Modes:
#   status <handoff> <profiles dir>   the GATEWAY lines and STATUS_END
#   count <name>                      the number of independent gateways, alone
write_gateway_probe() {
  cat > "$WORK/gateway_probe.py" <<'PYPROBE'
import json, os, re, subprocess, sys

NAME = re.compile(r"[a-z0-9][a-z0-9-]{1,62}")
GATEWAY = re.compile(r"(?:^|\s)(?:-p|--profile)(?:\s+|=)([a-z0-9][a-z0-9-]{1,62})\s+gateway\s+run(?:\s|$)")
ROW = re.compile(r"\s*([0-9]+)\s+([0-9]+)\s+([0-9]+)\s+(.*)")
# `-c` followed by a launcher that imports Hermes's own entry point and exits with it.
LAUNCHER = re.compile(r"\s-c\s.*\bfrom hermes_cli\.main import main;\s*sys\.exit\(main\(\)\)(?:\s|$)")


def hermes_process(args):
    """Is this command line a Hermes process, not any process whose arguments
    happen to read like one? Argument text alone is what a decoy supplies for
    free; together with the uid filter in top_level_counts() it takes the account
    itself to fake a gateway. Shapes that count:

      hermes -p NAME gateway run ...                      the CLI itself
      <venv>/python3 <venv>/bin/hermes -p NAME gateway run --replace
                                                          the shape the VM ran under
                                                          Hermes ab0d98414 (observed
                                                          on the VM: uid 10000,
                                                          /opt/hermes/.venv/bin/python3
                                                          /opt/hermes/.venv/bin/hermes
                                                          -p <profile> gateway run, plus flags)
      <python> ... -m hermes_cli.main|stderr_timestamp ... a module invocation, -m anywhere in argv
      <venv>/bin/python -P -c "<launcher>" -p NAME gateway run --replace
                                                          the shape Hermes 4097709b0 runs
                                                          (observed on the VM 2026-11-26: uid
                                                          10000; the launcher is the one-line
                                                          `import os, site, sys;
                                                          sys.argv[0]='hermes'; ...;
                                                          from hermes_cli.main import main;
                                                          sys.exit(main())`, so there is no
                                                          `hermes` argv entry and no -m)

    Until 2026-11-26 the third shape was unknown and every gateway of it read as
    stopped (the reconciler recorded observed=stopped for four running gateways).
    A gateway of any other shape still reads as stopped; the confirming stop is
    therefore a REAL `hermes gateway stop`, so a mis-read never leaves a running
    gateway merely "confirmed"."""
    tokens = args.split()
    if not tokens:
        return False
    exe = os.path.basename(tokens[0])
    if exe == "hermes":
        return True
    if not exe.startswith("python"):
        return False
    rest = tokens[1:]
    if any(os.path.basename(t) == "hermes" for t in rest):
        return True
    if any(t == "-m" and i + 1 < len(rest) and rest[i + 1].startswith("hermes_cli")
           for i, t in enumerate(rest)):
        return True
    return LAUNCHER.search(args) is not None


def fail(message):
    print("companion-install-host: " + message, file=sys.stderr)
    raise SystemExit(2)


def top_level_counts():
    try:
        listing = subprocess.run(["ps", "axww", "-o", "pid=,ppid=,uid=,args="], capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.SubprocessError):
        listing = None
    if listing is None or listing.returncode != 0:
        fail("could not list processes")
    matches = {}
    for line in listing.stdout.splitlines():
        row = ROW.fullmatch(line)
        # Only this account's processes (the hermes user, on the VM the same uid
        # as the container's), and only ones that are Hermes.
        mine = row is not None and int(row.group(3)) == os.getuid()
        found = GATEWAY.search(row.group(4)) if mine and hermes_process(row.group(4)) else None
        if found:
            matches[int(row.group(1))] = (int(row.group(2)), found.group(1))
    counts = {}
    for pid, (ppid, profile) in matches.items():
        parent = matches.get(ppid)
        if parent is None or parent[1] != profile:
            counts[profile] = counts.get(profile, 0) + 1
    return counts


mode = sys.argv[1]
if mode == "count":
    if not NAME.fullmatch(sys.argv[2]):
        fail("refusing an unsafe profile name")
    print(top_level_counts().get(sys.argv[2], 0))
    raise SystemExit(0)

names = json.load(open(sys.argv[2])).get("profiles")
if not isinstance(names, list) or not names or not all(isinstance(n, str) and NAME.fullmatch(n) for n in names):
    fail("refusing an unsafe gateway status request")
counts = top_level_counts()
for name in names:
    n = counts.get(name, 0)
    if n >= 2:
        state = "duplicate"
    elif n == 1:
        state = "running"
    elif os.path.isdir(os.path.join(sys.argv[3], name)):
        state = "stopped"
    else:
        state = "absent"
    print(f"GATEWAY {name} {state} {min(n, 99)}")
print(f"STATUS_END {len(names)}")
PYPROBE
}

# The provenance marker. A Hermes host also runs profiles that are not this
# product's companions (an operator's own, with their own bot tokens), and the
# control plane must never start or stop one of those. A profile this system
# INSTALLED carries the marker, and a profile without it is refused by every
# action. The marker is written only (1) by a fresh install here, never on an
# ALREADY_PRESENT retry - a profile that was there before this system touched it
# is exactly what the marker exists to exclude - and (2) by the backfill, which
# needs host-side evidence that this system installed it (the trip's
# companion-provenance.json, written when the bridge was wired, names the
# profile). It is created exclusively and never through a symlink, and a profile
# directory that is a symlink is not a profile.
#
# The deny list is the belt to that braces: names never touched even if somebody
# puts a marker in them. ONE list, scripts/protected-profiles.txt, which
# teardown-trip.py reads too (it adds only the interviewer). A missing or
# malformed list refuses everything: no list is not "nothing is protected".
GATEWAY_MARKER="kinerary-managed"
PROTECTED_FILE="$REPO_ROOT/scripts/protected-profiles.txt"
GATEWAY_DENY=""
load_gateway_deny() {
  local line out=" "
  [ -f "$PROTECTED_FILE" ] || die "no protected-profiles list at $PROTECTED_FILE: refusing to touch any gateway"
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in ''|'#'*) continue ;; esac
    case "$line" in *[!a-z0-9-]*) die "malformed entry in $PROTECTED_FILE: refusing to touch any gateway" ;; esac
    out="$out$line "
  done < "$PROTECTED_FILE"
  GATEWAY_DENY="$out"
}
gateway_denied() {
  [ -n "$GATEWAY_DENY" ] || load_gateway_deny
  case "$GATEWAY_DENY" in *" $1 "*) return 0 ;; esac
  return 1
}
# Written to a file for the same bash 3.2 reason as the probe. Modes:
#   mark <profiles dir> <name>     marked | already | refused
#   backfill <handoff> <profiles dir> <deploy root> <deny list> <refuse-all 0|1>
#                                  one BACKFILL line per name, then BACKFILL_END
write_gateway_mark() {
  cat > "$WORK/gateway_mark.py" <<'PYMARK'
import json, os, re, stat, sys

MARKER = "kinerary-managed"
NAME = re.compile(r"[a-z0-9][a-z0-9-]{1,62}")


def mark(base, name):
    """Exclusive, no-follow create of the marker in a real profile directory."""
    path = os.path.join(base, name)
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        return "absent"
    if not stat.S_ISDIR(st.st_mode):          # a symlink to a directory is not a directory here
        return "refused"
    try:
        dir_fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    except OSError:
        return "refused"
    try:
        try:
            existing = os.lstat(MARKER, dir_fd=dir_fd)
            return "already" if stat.S_ISREG(existing.st_mode) else "refused"
        except FileNotFoundError:
            pass
        try:
            fd = os.open(MARKER, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644, dir_fd=dir_fd)
        except OSError:
            return "refused"
        with os.fdopen(fd, "w") as handle:
            handle.write(MARKER + "\n")
        return "marked"
    finally:
        os.close(dir_fd)


def peek(base, name):
    """What is there, without writing: absent | refused (a symlink or not a
    directory, or a marker that is not a regular file) | already | none."""
    path = os.path.join(base, name)
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        return "absent"
    if not stat.S_ISDIR(st.st_mode):
        return "refused"
    try:
        marker = os.lstat(os.path.join(path, MARKER))
    except FileNotFoundError:
        return "none"
    return "already" if stat.S_ISREG(marker.st_mode) else "refused"


def evidenced(deploy_root):
    """Profiles some trip's companion-provenance.json names: written by the bridge
    wiring this system performs, in a directory only this system's key writes."""
    found = set()
    trips = os.path.join(deploy_root, "trips")
    try:
        entries = sorted(os.scandir(trips), key=lambda e: e.name)
    except OSError:
        return found
    for entry in entries:
        if not entry.is_dir(follow_symlinks=False):
            continue
        path = os.path.join(entry.path, "companion-provenance.json")
        try:
            st = os.lstat(path)
            if not stat.S_ISREG(st.st_mode) or st.st_size > 65536:
                continue
            data = json.load(open(path))
        except (OSError, ValueError):
            continue
        if isinstance(data, dict) and isinstance(data.get("profile"), str) and NAME.fullmatch(data["profile"]):
            found.add(data["profile"])
    return found


mode = sys.argv[1]
if mode == "mark":
    print(mark(sys.argv[2], sys.argv[3]))
    raise SystemExit(0)

handoff, base, deploy_root, deny, refuse_all = sys.argv[2:7]
names = json.load(open(handoff)).get("profiles")
if not isinstance(names, list) or not all(isinstance(n, str) and NAME.fullmatch(n) for n in names):
    print("companion-install-host: refusing an unsafe backfill request", file=sys.stderr)
    raise SystemExit(2)
proof = evidenced(deploy_root)
denied = set(deny.split())
for name in names:
    if refuse_all == "1" or name in denied:
        outcome = "refused"
    elif name not in proof:
        state = peek(base, name)
        outcome = state if state in ("already", "absent") else "refused"
        if outcome == "refused":
            print(f"companion-install-host: {name} not marked: no trip's provenance record names it", file=sys.stderr)
    else:
        outcome = mark(base, name)
    print(f"BACKFILL {name} {outcome}")
print(f"BACKFILL_END {len(names)}")
PYMARK
}
mark_managed() {
  gateway_denied "$1" && return 0
  write_gateway_mark
  /usr/bin/python3 "$WORK/gateway_mark.py" mark "$HOME/.hermes/profiles" "$1" >/dev/null || true
}

if [ "$REQUEST_KIND" = "companion_gateway_status" ]; then
  write_gateway_probe
  /usr/bin/python3 "$WORK/gateway_probe.py" status "$HANDOFF" "$HOME/.hermes/profiles" || die "gateway status failed"
  exit 0
fi

# ── Companion token usage (owner dashboard slice S2b) ─────────────────────────
#
# READ-ONLY and NUMBERS-ONLY. A companion's Hermes keeps, per profile, a SQLite `state.db` that also holds every message the family
# wrote. This request opens exactly one table of it, `session_model_usage` (cumulative counters per session, model, provider and
# task), through a read-only connection (`mode=ro`, `PRAGMA query_only`), and selects only: the session id (HASHED here, together
# with the profile and the series, so the id never leaves this host), the model and provider ids (each kept only if it has the shape
# of an identifier, else `-`), and integer counters. It never touches `messages`, `sessions.title`, `system_prompts` or any other
# table, and no request field names a path, a table or a column: the request is a list of profile names (charset-checked above) and a
# lower bound for `last_seen`.
#
# A profile on the deny list, one WITHOUT the `kinerary-managed` marker (only a companion this system installed is read, as for every
# other action), a profile directory or `state.db` that is a symlink, a `session_model_usage` that is a view and not a table, a
# counter or time that is not a plain bounded number, and a Hermes whose table lacks any column asked for are each REFUSED OUT LOUD (`PROFILE <name> refused|unsupported`), never read as zero.
#
# Answer: one `PROFILE <name> <ok|absent|refused|unsupported|unreadable>` per name asked, then `USAGE <name> <series> <last_seen>
# <calls> <input> <output> <cache_read> <cache_write> <provider|-> <model|-> [<actual|-> <estimated|->]` lines (only for a profile
# that said ok), then `USAGE_END <number of USAGE lines>`.
#
# THE COST (owner dashboard slice S2c). Only when the request says `schema_version: 2` (a worker from before S2c asks with 1 and gets
# the line it always did), each line ends with two more words: the cumulative cost Hermes has booked for the series as a whole number
# of MILLIONTHS of a dollar, `actual` (what a provider billed) and `estimated` (Hermes's own estimate from a price snapshot), each `-`
# when there is nothing to say. The four columns it takes them from (`estimated_cost_usd`, `actual_cost_usd`, `cost_status`,
# `billing_mode`) are read like the counters, with these rules, each seen in a real Hermes database:
#   - Hermes writes 0 where it worked nothing out (both cost columns are NOT NULL DEFAULT 0), so 0 is `-`, never a free call;
#   - a series whose `billing_mode` begins with `subscription`, or whose `cost_status` is `included`, is paid by a flat subscription:
#     `-` for both, whatever estimate Hermes kept (an estimate there is what the calls WOULD cost, not what was spent);
#   - `actual` is sent only when `cost_status` is `actual`; `estimated` only when it is `estimated` or `actual`; any other status
#     (`unknown`, empty, NULL) is `-`. Hermes overwrites `cost_status` with the LATEST write's, so it describes the last call, not the series;
#   - a figure that is not a plain finite number from 0 up to one million dollars, or a status or mode that is not text, refuses the
#     profile (`unsupported`) exactly as a bad counter does; a Hermes whose table lacks one of the four columns still answers, with `-` `-`.
# The status and the mode are compared here and never sent: the answer carries only integers and the closed word `-`.
write_usage_probe() {
  cat > "$WORK/usage_probe.py" <<'PYUSAGE'
import hashlib, json, math, os, re, sqlite3, stat, sys, urllib.parse

NAME = re.compile(r"[a-z0-9][a-z0-9-]{1,62}")
PROVIDER = re.compile(r"[a-z0-9][a-z0-9_.-]{0,39}")
MODEL = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:/@+-]{0,99}")
COLUMNS = ("session_id", "model", "billing_provider", "task", "api_call_count", "input_tokens", "output_tokens",
           "cache_read_tokens", "cache_write_tokens", "last_seen")
COST_COLUMNS = ("estimated_cost_usd", "actual_cost_usd", "cost_status", "billing_mode")
MAX_ROWS = 5000
MARKER = "kinerary-managed"
# At most 15 digits, the same bound the worker's parser holds: a counter past it is not a counter, and the profile is `unsupported`.
COUNTER_LIMIT = 10 ** 15
LAST_SEEN_LIMIT = 4102444800
# A cost is whole millionths of a dollar below this many dollars: at most 12 digits, the bound the worker's parser holds.
COST_LIMIT_USD = 1_000_000


def counter(value):
    # sqlite stores whatever it is given: only a plain non-negative integer is a counter.
    return type(value) is int and 0 <= value < COUNTER_LIMIT


def moment(value):
    # A REAL column can hold inf, nan or a year 292 million: only a finite time between 1970 and 2100 is a time.
    return type(value) in (int, float) and math.isfinite(value) and 0 <= value < LAST_SEEN_LIMIT


def micros(value):
    """None when there is no figure (NULL, or 0: what Hermes writes where it worked nothing out); False when it is not a cost at all."""
    if value is None:
        return None
    if type(value) not in (int, float) or not math.isfinite(value) or value < 0 or value >= COST_LIMIT_USD:
        return False
    whole = int(round(value * 1_000_000))
    if whole >= COST_LIMIT_USD * 1_000_000:
        return False
    return whole if whole > 0 else None


def cost_words(estimated, actual, status, mode):
    """(actual, estimated) as the two words sent, or None when a value is not what its column holds (the profile is then unsupported)."""
    figures = (micros(actual), micros(estimated))
    if False in figures or not all(v is None or isinstance(v, str) for v in (status, mode)):
        return None
    actual_m, estimated_m = figures
    status = (status or "").strip().lower()
    if (mode or "").strip().lower().startswith("subscription") or status == "included":
        return "-", "-"
    return (str(actual_m) if actual_m is not None and status == "actual" else "-",
            str(estimated_m) if estimated_m is not None and status in ("estimated", "actual") else "-")


def fetch(db, since, with_cost):
    busy = False
    """The rows, read read-only. A database last closed cleanly in WAL mode has no -shm or -wal file, and a read-only connection
    cannot create them, so the first open fails: then it is opened `immutable=1` (nothing is written, no lock is taken), which is
    exact for a database nobody has open. Never a copy, never a write.

    The fallback is taken ONLY when neither `-wal` nor `-shm` exists (nobody has the database open, so the file is the whole truth)
    and the first failure was not a busy or locked one: a writer that is running holds a lock and has pages in its -wal, and an
    immutable read of the main file then returns an OLD snapshot as if it were current."""
    for query in ("?mode=ro", "?mode=ro&immutable=1"):
        if "immutable" in query and (os.path.exists(db + "-wal") or os.path.exists(db + "-shm") or busy):
            break
        try:
            conn = sqlite3.connect("file:" + urllib.parse.quote(db) + query, uri=True, timeout=5)
            try:
                conn.execute("PRAGMA query_only = 1")
                # A TABLE, not a view: a view named like it could select a message's text into the model column.
                kind = conn.execute("SELECT type FROM sqlite_master WHERE name = ?", ("session_model_usage",)).fetchone()
                if kind is None or kind[0] != "table":
                    return "unsupported", [], False
                present = {row[1] for row in conn.execute("PRAGMA table_info(session_model_usage)")}
                if not set(COLUMNS) <= present:
                    return "unsupported", [], False
                # The cost columns are optional: a Hermes without them still reports its counters, with the cost words `-`.
                costed = with_cost and set(COST_COLUMNS) <= present
                return "ok", conn.execute(
                    "SELECT " + ", ".join(COLUMNS + (COST_COLUMNS if costed else ())) + " FROM session_model_usage WHERE last_seen >= ? ORDER BY session_id, model LIMIT ?",
                    (since, MAX_ROWS + 1)).fetchall(), costed
            finally:
                conn.close()
        except sqlite3.Error as error:
            busy = busy or "locked" in str(error).lower() or "busy" in str(error).lower()
    return "unreadable", [], False


def read_profile(base, name, since, with_cost):
    """(status, rows). Never raises for a profile's own state."""
    path = os.path.join(base, name)
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        return "absent", []
    if not stat.S_ISDIR(st.st_mode):
        return "refused", []
    # Like every other action here: only a profile THIS system installed (it carries the marker, a plain file in the profile directory).
    try:
        marked = stat.S_ISREG(os.lstat(os.path.join(path, MARKER)).st_mode)
    except OSError:
        marked = False
    if not marked:
        return "refused", []
    db = os.path.join(path, "state.db")
    try:
        dst = os.lstat(db)
    except FileNotFoundError:
        return "absent", []
    if not stat.S_ISREG(dst.st_mode):
        return "refused", []
    status, fetched, costed = fetch(db, since, with_cost)
    if status != "ok":
        return status, []
    if len(fetched) > MAX_ROWS:
        return "unsupported", []
    rows = []
    for row in fetched:
        session_id, model, provider, task, calls, i, o, cr, cw, seen = row[:10]
        if not (isinstance(session_id, str) and isinstance(model, str) and isinstance(provider, str) and isinstance(task, str)
                and all(counter(v) for v in (calls, i, o, cr, cw)) and moment(seen)):
            return "unsupported", []
        words = ()
        if with_cost:
            words = cost_words(*row[10:14]) if costed else ("-", "-")
            if words is None:
                return "unsupported", []
        series = hashlib.sha256("\x1f".join([name, session_id, model, provider, task]).encode()).hexdigest()[:32]
        shown_provider = provider.lower() if PROVIDER.fullmatch(provider.lower()) else "-"
        shown_model = model if MODEL.fullmatch(model) else "-"
        rows.append((series, int(seen), calls, i, o, cr, cw, shown_provider, shown_model) + tuple(words))
    return "ok", rows


request = json.load(open(sys.argv[1]))
base, deny = sys.argv[2], sys.argv[3]
names = request.get("profiles")
since = request.get("since_epoch")
with_cost = request.get("schema_version") == 2
if (not isinstance(names, list) or not names or not all(isinstance(n, str) and NAME.fullmatch(n) for n in names)
        or type(since) is not int):
    print("companion-install-host: refusing an unsafe usage read request", file=sys.stderr)
    raise SystemExit(2)
usage = []
for name in names:
    if (" " + name + " ") in deny:
        print(f"PROFILE {name} refused")
        continue
    status, rows = read_profile(base, name, since, with_cost)
    print(f"PROFILE {name} {status}")
    usage.extend((name,) + row for row in rows)
for row in usage:
    print("USAGE " + " ".join(str(v) for v in row))
print(f"USAGE_END {len(usage)}")
PYUSAGE
}

if [ "$REQUEST_KIND" = "companion_usage_read" ]; then
  gateway_denied none || true     # load (and validate) the protected list before anything is read
  # Fail closed: a list with no entry in it (every line a comment, or a truncated file) protects nothing, and is not "nothing to protect".
  [ "$GATEWAY_DENY" != " " ] || die "the protected-profiles list at $PROTECTED_FILE has no entries: refusing to read any usage"
  write_usage_probe
  /usr/bin/python3 "$WORK/usage_probe.py" "$HANDOFF" "$HOME/.hermes/profiles" "$GATEWAY_DENY" || die "usage read failed"
  exit 0
fi

# Backfill: mark profiles that exist, were installed by this system (a trip's
# provenance record names them) and are not protected. Exactly one
# `BACKFILL <name> <marked|already|refused|absent>` line per name, then
# `BACKFILL_END <n>`. A Mac refuses every name: launchd is its supervisor.
if [ "$REQUEST_KIND" = "companion_gateway_backfill" ]; then
  gateway_denied none || true     # load (and validate) the protected list before anything else
  write_gateway_mark
  refuse_all=0
  if [ "$(uname -s)" = Darwin ]; then
    refuse_all=1
    printf 'companion-install-host: backfill refused: this platform runs launchd agents and is observe-only\n' >&2
  fi
  /usr/bin/python3 "$WORK/gateway_mark.py" backfill "$HANDOFF" "$HOME/.hermes/profiles" \
    "${KINERARY_DEPLOY_ROOT:-$HOME/kinerary-deploy}" "$GATEWAY_DENY" "$refuse_all" || die "gateway backfill failed"
  exit 0
fi


# render_profile.py refuses to overwrite an existing profile, so a retried job
# after a partial success is a safe error rather than a silent clobber. Report
# it as already-present instead of failing the whole provisioning run: the
# profile from the earlier attempt is still there and still correct.
#
# ── Which python this script RUNS (security finding 2026-11-28) ───────────────
#
# On the VM the host user that runs this script and the Hermes container share a
# uid, and ~/.hermes is the data directory the companions can write. This script
# used to run `~/.hermes/hermes-agent/venv/bin/python3` FIRST, on every install,
# and then `python3` from a PATH that begins with ~/.local/bin: a companion able
# to create either file would get code execution as the host user (docker group,
# root-equivalent) at the next install. So a python is run only when ROOT owns
# every component of its path and nothing in the path is writable by a group or
# by others:
#
#   - the candidates are fixed, not looked up on PATH: /usr/bin/python3,
#     /usr/local/bin/python3 and /opt/homebrew/bin/python3, or ONLY
#     $KINERARY_YAML_PYTHON when this script's environment sets it (a deployment's
#     own forced command or provisioning env; never the handoff, which is JSON on
#     stdin and cannot set an environment variable). Set, it is the single
#     candidate and nothing falls back from it.
#   - KINERARY_TRUSTED_INTERPRETER_UIDS (digits and commas, from the same
#     environment) names further uids whose files are trusted as root's are: a
#     host with no root-owned PyYAML, and a single-user Mac, sets its own uid
#     here, in its own environment. Unset it is root alone. Anything that is not
#     digits and commas refuses every candidate.
#   - whatever the setting, a path under $HOME/.hermes, as written or once its
#     symlinks are resolved, is never run.
#   - it is run with -I (no user site, no PYTHONPATH, no script directory on the
#     path), so a trusted python cannot be made to import a planted module.
#
# A host with no trusted interpreter that has PyYAML says so on the WARN channel
# (merge_overlay, below) instead of quietly leaving a companion with no config.
# The check is a file of its own, not a here-document inside $( ... ): macOS
# /bin/bash 3.2 mis-parses quotes in one (see write_gateway_probe).
write_interpreter_check() {
  cat > "$WORK/interpreter_check.py" <<'PYTRUST'
import os, re, stat, sys

home, uids, candidate = sys.argv[1:4]


def refuse(code):
    print(code)
    raise SystemExit(1)


if uids and not re.fullmatch(r"[0-9]+(,[0-9]+)*", uids):
    refuse("bad_trusted_uids")
trusted = {0} | {int(u) for u in uids.split(",") if u}
if not candidate.startswith("/") or os.path.normpath(candidate) != candidate:
    refuse("not_a_normalised_absolute_path")
hermes_dirs = {os.path.join(home, ".hermes"), os.path.join(os.path.realpath(home), ".hermes")}


def under(path, base):
    return path == base or path.startswith(base.rstrip("/") + "/")


def walk(path):
    """Every component from / down: its owner is trusted, and nothing but a sticky
    directory is writable by a group or by others. A sticky one is accepted
    because the NEXT component's owner is held to the same rule, and in a sticky
    directory only that owner (or the directory's) can replace it."""
    parts = [p for p in path.split("/") if p]
    here = "/"
    for i in range(len(parts) + 1):
        st = os.lstat(here)
        if st.st_uid not in trusted:
            refuse("owner_not_trusted")
        last = i == len(parts)
        if not stat.S_ISLNK(st.st_mode) and st.st_mode & (stat.S_IWGRP | stat.S_IWOTH):
            if last or not (stat.S_ISDIR(st.st_mode) and st.st_mode & stat.S_ISVTX):
                refuse("writable_by_group_or_others")
        if not last:
            here = os.path.join(here, parts[i])


try:
    real = os.path.realpath(candidate)
    if any(under(p, d) for p in (candidate, real) for d in hermes_dirs):
        refuse("under_the_hermes_data_dir")
    walk(candidate)
    walk(real)
    if not stat.S_ISREG(os.stat(real).st_mode) or not os.access(candidate, os.X_OK):
        refuse("not_an_executable_file")
except OSError:
    refuse("unreadable")
print("OK")
PYTRUST
}

# The first candidate that is trusted AND can read YAML, printed. Each existing
# candidate that is refused says why on stderr: the operator's only clue that a
# host's python is not the one being used.
find_yaml_python() {
  local candidate verdict trusted_uids="${KINERARY_TRUSTED_INTERPRETER_UIDS:-}"
  local -a candidates
  if [ -n "${KINERARY_YAML_PYTHON+x}" ]; then
    candidates=("$KINERARY_YAML_PYTHON")
  else
    candidates=(/usr/bin/python3 /usr/local/bin/python3 /opt/homebrew/bin/python3)
  fi
  [ -f "$WORK/interpreter_check.py" ] || write_interpreter_check
  for candidate in "${candidates[@]}"; do
    [ -e "$candidate" ] || continue
    verdict="$(/usr/bin/python3 -I "$WORK/interpreter_check.py" "$HOME" "$trusted_uids" "$candidate" 2>/dev/null || true)"
    if [ "$verdict" != OK ]; then
      printf 'companion-install-host: not running %s: %s\n' "$candidate" "${verdict:-check_failed}" >&2
      continue
    fi
    "$candidate" -I -c 'import yaml' >/dev/null 2>&1 && { printf '%s' "$candidate"; return 0; }
    printf 'companion-install-host: %s is trusted but has no PyYAML\n' "$candidate" >&2
  done
  return 1
}

# ── Which model a companion runs: `companion_model_read` and `companion_model_apply` (owner dashboard F2) ──────────────────────
#
# A companion's model lives in its own profile's config.yaml: `model`, `fallback_providers` and `delegation`. The overlay merge
# below lets a profile's own top-level keys win, so a template change never reaches a running companion; these two requests are
# how the control plane learns what a profile holds and, when the owner has saved a chain, how a rollout's companion step puts it
# there. The gateway reads its model at start: neither request starts, stops or restarts anything.
#
#   read    READ-ONLY, open to the worker's key. One `MODEL <name> <status> <json>` line per profile, then `MODEL_READ <count>`.
#           The status is ok|absent|refused|unsupported|unreadable and the json `{"chain":[{"provider","model"}...],
#           "delegation":{"provider","model"}|null}`, re-serialised from values matched against a pattern: a provider id, a model
#           id, nothing else a config.yaml holds (a base_url or an api_key in it is never read into any output). An entry that
#           fails its pattern is dropped and the status is `unreadable`; no entry is ever guessed. A host with no trusted python
#           that has PyYAML answers `unsupported` for every profile (YAML is read only through the library, by the interpreter
#           merge_overlay trusts), saying so on stderr.
#   apply   WRITES, so it is refused unless KINERARY_RELEASE_TREE is set (only a rollout on this host sets it, never the worker's
#           key), for a profile on the deny list, a symlink, or one this system did not install. The last stdout line is
#           `MODEL_APPLY <name> applied|unchanged|refused_provider_not_signed_in|refused_invalid`. The chain is checked again by
#           the validation block above and by model_config.py (closed provider list, model pattern, 1 to 4 entries, no entry twice)
#           and every provider it names must hold a credential in Hermes' own store ($HOME/.hermes/auth.json, `credential_pool`):
#           PRESENCE of the provider's key only, no credential value is read into anything that is printed or passed on. Exactly
#           three top-level keys change, and nothing else:
#             model               {default, provider} of the first entry (the old block's other keys belong to the old provider and go);
#             fallback_providers  the other entries as {provider, model}, or removed when there are none;
#             delegation          only when a delegation model is wanted: model and provider set, base_url, api_key and api_mode
#                                 emptied where present, every other key of the block kept.
#           The file is copied to $HOME/.hermes/profile-backups/<name>/model-<stamp>/config.yaml first (mode 600; the newest three
#           `model-*` copies kept). The re-render's own backups there are directories named by a bare UTC stamp, and
#           render_profile.py prunes only those: neither side's retention can delete the other's directories. A profile that
#           already holds the wanted values is neither copied nor written. The write is a temp file beside config.yaml and a rename.
write_model_config() {
  cat > "$WORK/model_config.py" <<'PYMODEL'
import copy, json, os, re, shutil, stat, sys, tempfile, time
from datetime import datetime, timezone

import yaml

NAME = re.compile(r"[a-z0-9][a-z0-9-]{1,62}")
WRITE_PROVIDERS = ("anthropic", "openai-codex", "openrouter")
# What a profile may HOLD is wider than what may be written: live profiles name providers outside the write list.
READ_PROVIDER = re.compile(r"[a-z0-9][a-z0-9-]{0,39}")
MODEL = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}")
# A model id never looks like a credential. A profile that holds a key where a model name belongs is `unreadable`: the
# string is not printed, so it reaches neither the worker, the database nor the owner's page.
KEYLIKE = re.compile(r"(?:^|/)(?:(?:sk|rk|pk)[-_]|ghp_|gho_|xox|AKIA|eyJ)|[A-Za-z0-9]{40,}")
MAX_FALLBACKS = 8
MAX_BYTES = 1024 * 1024
AUTH_MAX_BYTES = 16 * 1024 * 1024
KEEP_BACKUPS = 3
BACKUP = re.compile(r"model-[0-9]{8}T[0-9]{12}Z")
MARKER = "kinerary-managed"
EMPTY_CHAIN = '{"chain":[],"delegation":null}'


def say(text):
    # Fixed words only: a YAML or JSON error quotes the offending line, which can be a credential.
    print("companion-install-host: " + text, file=sys.stderr)


def plain_file(path, limit):
    """The path is a regular file (not a link) no bigger than `limit`: its size, else None."""
    try:
        st = os.lstat(path)
    except OSError:
        return None
    return st.st_size if stat.S_ISREG(st.st_mode) and st.st_size <= limit else None


def load_yaml(path):
    """(document, ok). The document is a mapping ({} for an empty file); ok is False for anything else, with no text of the error."""
    if plain_file(path, MAX_BYTES) is None:
        return None, False
    try:
        with open(path, "rb") as fh:
            doc = yaml.safe_load(fh.read().decode("utf-8"))
    except Exception as exc:
        say(f"config.yaml is not readable as YAML ({type(exc).__name__})")
        return None, False
    if doc is None:
        doc = {}
    return (doc, True) if isinstance(doc, dict) else (None, False)


def signed_in(hermes):
    """The providers that hold at least one credential in Hermes' own store, by presence of the key alone. A missing, oversized or
    unparseable file means no provider is signed in. The file's values are dropped before this returns and never printed."""
    path = os.path.join(hermes, "auth.json")
    if plain_file(path, AUTH_MAX_BYTES) is None:
        return set()
    try:
        with open(path, "rb") as fh:
            data = json.loads(fh.read().decode("utf-8"))
        pool = data.get("credential_pool") if isinstance(data, dict) else None
        found = {k for k, v in pool.items() if isinstance(k, str) and isinstance(v, list) and len(v) > 0} if isinstance(pool, dict) else set()
    except Exception:
        return set()
    return found


# ── read ─────────────────────────────────────────────────────────────────────

def chain_entry(block, providers):
    """{provider, model} from a mapping, or None when it is not that."""
    if not isinstance(block, dict):
        return None
    provider, model = block.get("provider"), block.get("model", block.get("default"))
    if (isinstance(provider, str) and providers.fullmatch(provider) and isinstance(model, str) and MODEL.fullmatch(model)
            and not KEYLIKE.search(model)):
        return {"provider": provider, "model": model}
    return None


def read_profile(base, name, deny):
    """(status, chain, delegation). Never raises for a profile's own state."""
    if (" " + name + " ") in deny:
        return "refused", [], None
    path = os.path.join(base, name)
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        return "absent", [], None
    except OSError:
        return "refused", [], None
    if not stat.S_ISDIR(st.st_mode):
        return "refused", [], None
    try:
        marked = stat.S_ISREG(os.lstat(os.path.join(path, MARKER)).st_mode)
    except OSError:
        marked = False
    if not marked:
        return "refused", [], None
    config = os.path.join(path, "config.yaml")
    try:
        cst = os.lstat(config)
    except FileNotFoundError:
        return "absent", [], None
    except OSError:
        return "unreadable", [], None
    if not stat.S_ISREG(cst.st_mode) or cst.st_size > MAX_BYTES:
        return "unreadable", [], None
    doc, ok = load_yaml(config)
    if not ok:
        return "unreadable", [], None
    model = doc.get("model")
    if model is None or isinstance(model, str):
        # No model block, or the one-word form: nothing this reader can express as {provider, model}.
        return "unsupported", [], None
    bad = False
    chain = []
    first = chain_entry({"provider": model.get("provider"), "model": model.get("default")}, READ_PROVIDER) if isinstance(model, dict) else None
    if first is None:
        bad = True
    else:
        chain.append(first)
    fallbacks = doc.get("fallback_providers")
    if fallbacks is None:
        fallbacks = []
    if not isinstance(fallbacks, list) or len(fallbacks) > MAX_FALLBACKS:
        bad = True
    else:
        for item in fallbacks:
            entry = chain_entry(item, READ_PROVIDER)
            if entry is None:
                bad = True
            else:
                chain.append(entry)
    delegation = None
    block = doc.get("delegation")
    if isinstance(block, dict):
        d_model, d_provider = block.get("model"), block.get("provider")
        if d_model in (None, "") and d_provider in (None, ""):
            delegation = None
        else:
            delegation = chain_entry(block, READ_PROVIDER)
            if delegation is None:
                bad = True
    elif block is not None:
        bad = True
    return ("unreadable" if bad else "ok"), chain, delegation


def run_read(handoff, base, deny):
    names = json.load(open(handoff)).get("profiles")
    if not isinstance(names, list) or not names or not all(isinstance(n, str) and NAME.fullmatch(n) for n in names):
        say("refusing an unsafe model read request")
        raise SystemExit(2)
    for name in names:
        status, chain, delegation = read_profile(base, name, deny)
        body = json.dumps({"chain": chain, "delegation": delegation}, separators=(",", ":")) if status in ("ok", "unreadable") else EMPTY_CHAIN
        print(f"MODEL {name} {status} {body}")
    print(f"MODEL_READ {len(names)}")


# ── apply ────────────────────────────────────────────────────────────────────

def wanted_entry(x):
    if (isinstance(x, dict) and set(x) == {"provider", "model"} and isinstance(x["provider"], str) and x["provider"] in WRITE_PROVIDERS
            and isinstance(x["model"], str) and MODEL.fullmatch(x["model"])):
        return {"provider": x["provider"], "model": x["model"]}
    return None


def checked_wanted(path):
    """The wanted chain as the validation block wrote it, checked again here, or None."""
    try:
        wanted = json.load(open(path))
    except Exception:
        return None
    if not isinstance(wanted, dict) or set(wanted) != {"chain", "delegation"} or not isinstance(wanted["chain"], list) or not 1 <= len(wanted["chain"]) <= 4:
        return None
    chain = [wanted_entry(x) for x in wanted["chain"]]
    pairs = [(c["provider"], c["model"]) for c in chain if c]
    delegation = None if wanted["delegation"] is None else wanted_entry(wanted["delegation"])
    if not all(chain) or len(set(pairs)) != len(pairs) or (wanted["delegation"] is not None and delegation is None):
        return None
    return chain, delegation


def with_wanted(existing, chain, delegation):
    """The document after Behaviour 4 of the spec: the loaded mapping, copied and changed in place, so every other top-level key keeps
    its value and its position, and a key that was absent is appended."""
    new = copy.deepcopy(existing)
    new["model"] = {"default": chain[0]["model"], "provider": chain[0]["provider"]}
    rest = [{"provider": c["provider"], "model": c["model"]} for c in chain[1:]]
    if rest:
        new["fallback_providers"] = rest
    elif new.get("fallback_providers"):
        del new["fallback_providers"]
    if delegation is not None:
        block = new.get("delegation")
        block = dict(block) if isinstance(block, dict) else {}
        block["model"], block["provider"] = delegation["model"], delegation["provider"]
        for key in ("base_url", "api_key", "api_mode"):
            if key in block and block[key] not in (None, ""):
                block[key] = ""
        new["delegation"] = block
    return new


def real_dir(path, create):
    """The directory exists (made owner-only when `create`) and is not a link."""
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        if not create:
            return False
        os.mkdir(path, 0o700)
        return True
    return stat.S_ISDIR(st.st_mode)


def back_up(config, hermes, name):
    """Copy config.yaml to <hermes>/profile-backups/<name>/model-<stamp>/config.yaml (owner-only), then keep the newest three
    `model-*` copies. Returns False, with nothing copied, when a directory on the way is a link or not a directory."""
    root = os.path.join(hermes, "profile-backups")
    parent = os.path.join(root, name)
    if not real_dir(root, True) or not real_dir(parent, True):
        return False
    for attempt in range(5):
        dest = os.path.join(parent, "model-" + datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ"))
        try:
            os.mkdir(dest, 0o700)
            break
        except FileExistsError:
            time.sleep(0.002)
    else:
        return False
    target = os.path.join(dest, "config.yaml")
    shutil.copyfile(config, target)
    os.chmod(target, 0o600)
    # Only `model-<stamp>` directories (real ones, never a link) are ever deleted: render_profile.py's own copies are a bare stamp.
    mine = sorted(e for e in os.listdir(parent) if BACKUP.fullmatch(e) and stat.S_ISDIR(os.lstat(os.path.join(parent, e)).st_mode))
    for old in mine[:-KEEP_BACKUPS]:
        shutil.rmtree(os.path.join(parent, old), ignore_errors=True)
    return True


def write_atomically(config, document):
    mode = stat.S_IMODE(os.lstat(config).st_mode)
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(config), prefix=".config.yaml.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            yaml.safe_dump(document, fh, sort_keys=False, allow_unicode=True)
            fh.flush()
            os.fsync(fh.fileno())
        os.chmod(tmp, mode)
        os.replace(tmp, config)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def run_apply(wanted_path, base, hermes, name):
    got = checked_wanted(wanted_path)
    if got is None:
        say("the wanted chain is not one this host will write")
        return "refused_invalid"
    chain, delegation = got
    named = {c["provider"] for c in chain} | ({delegation["provider"]} if delegation else set())
    if not named <= signed_in(hermes):
        say("a provider in the chain holds no credential in Hermes on this host: nothing was written")
        return "refused_provider_not_signed_in"
    home = os.path.join(base, name)
    config = os.path.join(home, "config.yaml")
    existing, ok = load_yaml(config)
    if not ok:
        say("config.yaml is missing, not a plain file, too large or not a mapping: nothing was written")
        return "refused_invalid"
    new = with_wanted(existing, chain, delegation)
    if new == existing:
        return "unchanged"
    if not back_up(config, hermes, name):
        say("the backup directory is not a plain directory: nothing was written")
        return "refused_invalid"
    write_atomically(config, new)
    return "applied"


def main():
    mode = sys.argv[1]
    try:
        if mode == "read":
            run_read(sys.argv[2], sys.argv[3], sys.argv[4])
        elif mode == "apply":
            print(run_apply(sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5]))
        else:
            raise SystemExit(2)
    except SystemExit:
        raise
    except Exception as exc:
        say(f"model {mode} failed ({type(exc).__name__})")
        raise SystemExit(2)


main()
PYMODEL
}

if [ "$REQUEST_KIND" = "companion_model_read" ]; then
  gateway_denied none || true     # load (and validate) the protected list before anything is read
  [ "$GATEWAY_DENY" != " " ] || die "the protected-profiles list at $PROTECTED_FILE has no entries: refusing to read any model"
  if py="$(find_yaml_python)"; then
    write_model_config
    "$py" -I "$WORK/model_config.py" read "$HANDOFF" "$HOME/.hermes/profiles" "$GATEWAY_DENY" || die "model read failed"
  else
    # No trusted python with PyYAML: YAML is not read any other way, so every profile is `unsupported`, said once on stderr.
    printf 'companion-install-host: no trusted python with PyYAML (see KINERARY_YAML_PYTHON in this script): no model could be read\n' >&2
    /usr/bin/python3 -I - "$HANDOFF" <<'PYNOREAD'
import json, sys
names = json.load(open(sys.argv[1]))["profiles"]
for name in names:
    print(f'MODEL {name} unsupported {{"chain":[],"delegation":null}}')
print(f"MODEL_READ {len(names)}")
PYNOREAD
  fi
  exit 0
fi

if [ "$REQUEST_KIND" = "companion_model_apply" ]; then
  gateway_denied none || true     # load (and validate) the protected list before anything else
  tree="${KINERARY_RELEASE_TREE:-}"
  [ -n "$tree" ] || die "a model apply is a rollout's: KINERARY_RELEASE_TREE is not set (only a rollout on this host sets it)"
  case "$tree" in /*) ;; *) die "KINERARY_RELEASE_TREE is not an absolute path" ;; esac
  [ -d "$tree" ] && [ ! -L "$tree" ] && [ -O "$tree" ] || die "KINERARY_RELEASE_TREE is not a real directory this user owns"
  # An emptied list protects nothing: refuse, as the read does, before any profile is judged against it.
  [ "$GATEWAY_DENY" != " " ] || die "the protected-profiles list at $PROTECTED_FILE has no entries: refusing to write any model"
  if gateway_denied "$PROFILE_NAME"; then die "$PROFILE_NAME is not a profile this system manages"; fi
  model_home="$HOME/.hermes/profiles/$PROFILE_NAME"
  [ ! -L "$model_home" ] || die "$PROFILE_NAME: its profile directory is a symlink"
  [ -d "$model_home" ] || die "no companion profile $PROFILE_NAME on this host"
  if [ -L "$model_home/$GATEWAY_MARKER" ] || [ ! -f "$model_home/$GATEWAY_MARKER" ]; then
    die "$PROFILE_NAME carries no provenance marker: this system did not install it (run the backfill for it)"
  fi
  if [ "$GATEWAY_ACTION" != checked ]; then
    printf 'companion-install-host: the wanted chain is not one this host will write: nothing was written\n' >&2
    printf 'MODEL_APPLY %s refused_invalid\n' "$PROFILE_NAME"
    exit 0
  fi
  py="$(find_yaml_python)" || die "no trusted python with PyYAML (see KINERARY_YAML_PYTHON in this script): nothing was written to $PROFILE_NAME"
  write_model_config
  model_verdict="$("$py" -I "$WORK/model_config.py" apply "$WORK/model-wanted.json" "$HOME/.hermes/profiles" "$HOME/.hermes" "$PROFILE_NAME")" \
    || die "model apply failed for $PROFILE_NAME"
  case "$model_verdict" in
    applied|unchanged|refused_provider_not_signed_in|refused_invalid) printf 'MODEL_APPLY %s %s\n' "$PROFILE_NAME" "$model_verdict" ;;
    *) die "model apply gave no verdict this host recognises" ;;
  esac
  exit 0
fi

# ACTIVATE, not just materialize.
#
# `render_profile.py` writes `config.overlay.yaml` and an INSTALL.md that says
# to "deliberately merge" it. Nothing did. A profile created by the automated
# path therefore had NO config.yaml at all, and the first message routed to it
# died with "No LLM provider configured" — the trip provisioned, the companion
# installed, the binding opened, and the organizer got an error. Found live
# 2026-09-06 on japan20262.
#
# "Deliberately" is why the template refuses to do this itself: the overlay
# carries `SET_VIA_SECURE_CONFIG` placeholders for things only a real
# deployment can fill (trip-mcp's URL, set later by the MCP bridge). So the
# merge is deliberate here rather than blind: any subtree still holding a
# placeholder is DROPPED, never written. A missing key is a capability the
# companion does not have yet; a placeholder key is one it thinks it has.
#
# Existing config wins at the top level, with one exception: `mcp_servers` is merged per server, so a profile that
# predates a server the overlay carries (`trip-control`) gets it, and a server the profile already has is never
# changed. A server is dropped for a placeholder on its own, not together with the servers beside it.
merge_overlay() {
  local name="$1"
  local home="$HOME/.hermes/profiles/$name"
  local overlay="$home/config.overlay.yaml"
  local config="$home/config.yaml"
  [ -f "$overlay" ] || { printf 'companion-install-host: no overlay to merge\n' >&2; return 0; }

  local py
  py="$(find_yaml_python)" || {
    # LOUD: a companion with no config.yaml has no model and answers every message with an error. The WARN line
    # reaches the worker's log; the sentence is for whoever runs the install by hand.
    install_warn YAML_PYTHON_UNTRUSTED "$name" no_trusted_python "no trusted python with PyYAML; the overlay was not merged, so $name has no config.yaml (see KINERARY_YAML_PYTHON in this script)"
    return 0
  }

  "$py" -I - "$overlay" "$config" <<'PYMERGE'
import copy, sys, yaml
overlay_path, config_path = sys.argv[1], sys.argv[2]
PLACEHOLDER = "SET_VIA_SECURE_CONFIG"

def has_placeholder(node):
    if isinstance(node, dict):
        return any(has_placeholder(v) for v in node.values())
    if isinstance(node, list):
        return any(has_placeholder(v) for v in node)
    return isinstance(node, str) and PLACEHOLDER in node


def strip(node):
    """Drop any subtree still carrying an unresolved placeholder.

    The WHOLE subtree, not just the offending key. `mcp_servers.trip-mcp` with
    its url removed is not a safer trip-mcp — it is a server entry that cannot
    connect, which is the "thinks it has a capability" state this exists to
    prevent. The MCP bridge writes that entry properly when it runs."""
    if isinstance(node, dict):
        return {k: strip(v) for k, v in node.items() if not has_placeholder(v)}
    if isinstance(node, list):
        return [strip(v) for v in node if not has_placeholder(v)]
    return node

overlay = yaml.safe_load(open(overlay_path)) or {}
# mcp_servers is judged one server at a time. Stripping the whole subtree would drop the entire block as soon as one
# server in it (the trip-site one, whose url is a placeholder until the bridge sets it) carries a placeholder, and
# every server beside it with it: a companion would never get trip-control from the overlay.
if isinstance(overlay.get("mcp_servers"), dict):
    overlay["mcp_servers"] = {n: s for n, s in overlay["mcp_servers"].items() if not has_placeholder(s)}
    if not overlay["mcp_servers"]:
        del overlay["mcp_servers"]
overlay = strip(overlay) or {}
try:
    existing = yaml.safe_load(open(config_path)) or {}
except FileNotFoundError:
    existing = {}

# The profile's own config wins: this fills gaps, it does not overwrite a
# choice someone already made in the target profile.
merged = dict(overlay)
merged.update(existing)

# The one block merged below the top level: mcp_servers, per server. A server the overlay carries and the profile
# lacks is added (a copy: no overlay object is shared into the output); a server the profile already has is never
# changed, whatever the overlay says about it. A null block (every entry commented out) counts as empty. A block that
# is neither null nor a mapping is left exactly as it is and reported, not guessed at. A server a person removed on
# purpose is added again: there is no opt-out, the overlay is what every companion is meant to have.
added = []
overlay_servers = overlay.get("mcp_servers")
if overlay_servers:
    own = existing.get("mcp_servers")
    if own is None:
        added = list(overlay_servers)
        merged["mcp_servers"] = copy.deepcopy(overlay_servers)
    elif isinstance(own, dict):
        added = [n for n in overlay_servers if n not in own]
        if added:
            merged["mcp_servers"] = dict(own)
            for n in added:
                merged["mcp_servers"][n] = copy.deepcopy(overlay_servers[n])
    else:
        print(f"companion-install-host: mcp_servers in {config_path} is not a mapping; left as it is, so the overlay servers were not added", file=sys.stderr)
with open(config_path, "w") as fh:
    yaml.safe_dump(merged, fh, sort_keys=False, allow_unicode=True)
if added:
    print("added mcp_servers: " + ", ".join(str(n) for n in added), file=sys.stderr)
print(f"merged overlay -> {config_path} (model={merged.get('model', {}).get('default', 'NONE')})", file=sys.stderr)
PYMERGE
}

# ── Hermes plugins, and the check that a retired config key is really applied (#493) ──
#
# Hermes at the pinned revision stopped resetting a conversation on a timer: it reads nothing
# under `session_reset`, which the overlay above still sets, so every companion's conversation
# grew without bound and nothing said so. A catalog plugin brings the behaviour back. It is
# vendored in this repo (.agents/hermes-plugins/session-reset-policy/, with a PIN naming the
# upstream commit and the digest of what is copied) and copied into the profile's OWN plugin
# directory, so nothing is fetched here and another profile is never touched.
#
# A failure here never fails the install: the companion still answers, it just does not reset.
# It is REPORTED, on stdout as `WARN <CODE> <profile> <detail>` lines BEFORE the verdict, because
# the worker and the rollout read the LAST stdout line as the verdict (`INSTALLED`,
# `ALREADY_PRESENT`, `RERENDER ...`, and since #718 `RELAY_UNENROLLED <profile> <token>`
# with exit 3: see enroll_relay) and must keep doing so.
PLUGIN_LIST="$REPO_ROOT/profile-templates/familytrip-companion/hermes-plugins.txt"
NOTICE_STEMS="$REPO_ROOT/profile-templates/familytrip-companion/hermes-notice-stems.txt"
PLUGIN_SOURCES="$REPO_ROOT/.agents/hermes-plugins"
INSTALL_WARNINGS=()
GATEWAY_STARTED=0
# The whole line a plugin logs when it is armed, as an extended regex, for the plugin this run installed and enabled; empty
# when none needs one. Set by enable_hermes_plugins, read by check_plugin_armed once the gateway has started.
ARMED_PLUGIN=""
ARMED_LINE_RE=""
# 1 once check_ignored_config has seen the gateway's own startup line in the log it wrote since the start.
STARTUP_LOG_SEEN=0

install_warn() {  # CODE profile detail [human sentence]
  INSTALL_WARNINGS+=("WARN $1 $2 $3")
  printf 'companion-install-host: WARN %s %s %s%s\n' "$1" "$2" "$3" "${4:+ ($4)}" >&2
}

# Printed just before the verdict line. Empty array under `set -u`: bash 3.2 (macOS) needs the +-guard.
flush_install_warnings() {
  local line
  for line in ${INSTALL_WARNINGS[@]+"${INSTALL_WARNINGS[@]}"}; do printf '%s\n' "$line"; done
  INSTALL_WARNINGS=()
}

# The vendored directory whose plugin.yaml says `name: <plugin>`.
plugin_source_dir() {
  local want="$1" d
  for d in "$PLUGIN_SOURCES"/*/; do
    [ -f "${d}plugin.yaml" ] || continue
    if grep -qx "name: $want" "${d}plugin.yaml" 2>/dev/null; then printf '%s' "${d%/}"; return 0; fi
  done
  return 1
}

# Same algorithm as tests/scripts/test_session_reset_plugin.py and PIN's `files_sha256`: the names and
# bytes of exactly the files this copies, nothing else in the directory.
plugin_digest() {
  /usr/bin/python3 - "$1" <<'PYDIGEST'
import hashlib, sys
from pathlib import Path
d = Path(sys.argv[1]); h = hashlib.sha256()
for n in ("__init__.py", "plugin.yaml", "LICENSE"):
    h.update(n.encode() + b"\0"); h.update((d / n).read_bytes() + b"\0")
print(h.hexdigest())
PYDIGEST
}

# Record <plugin> under `plugins.enabled` in the profile's config.yaml (and drop it from `plugins.disabled`),
# atomically, leaving every other key as it is.
#
# NOT `hermes plugins enable`. At the pinned revision that command runs Hermes's dependency resolver
# (hermes_cli/plugins_admission.py -> pm.client.sync_venv) and COMMITS a fresh dependency environment
# under $HERMES_HOME/installs/<id>/ for the whole install, built from the lockfile without the image's
# optional extras. Every Hermes process started afterwards, in every profile, boots on it
# (pm/environments.py activate_dependencies). On 2026-11-28 that environment had no `mcp` package, so
# every companion restarted after one `plugins enable` lost all its trip tools ("is not a known tool
# name") while still answering in chat. This plugin declares no Python dependencies, so there is nothing
# for the resolver to do; writing the config is what `enable` would have saved, and the gateway reads it
# at boot. tests/scripts/test_companion_install_plugins.py fails if the CLI call comes back.
record_plugin_enabled() {
  local name="$1" plugin="$2" config="$HOME/.hermes/profiles/$1/config.yaml" py
  py="$(find_yaml_python)" || { printf 'no python with PyYAML to write %s\n' "$config" > "$WORK/plugin-enable.err"; return 1; }
  "$py" -I - "$config" "$plugin" 2>"$WORK/plugin-enable.err" <<'PYENABLE'
import os, sys, tempfile, yaml
config_path, plugin = sys.argv[1], sys.argv[2]
try:
    with open(config_path) as fh:
        config = yaml.safe_load(fh) or {}
except FileNotFoundError:
    config = {}
except yaml.YAMLError as exc:
    sys.exit(f"config.yaml does not parse, left as it is: {exc}".replace("\n", " "))
if not isinstance(config, dict):
    sys.exit("config.yaml is not a mapping, left as it is")
plugins = config.get("plugins")
if plugins is None:
    plugins = config["plugins"] = {}
if not isinstance(plugins, dict):
    sys.exit("`plugins` in config.yaml is not a mapping, left as it is")
enabled = plugins.get("enabled") or []
disabled = plugins.get("disabled") or []
if not isinstance(enabled, list) or not isinstance(disabled, list):
    sys.exit("`plugins.enabled`/`plugins.disabled` in config.yaml is not a list, left as it is")
if plugin not in enabled:
    enabled.append(plugin)
plugins["enabled"] = enabled
plugins["disabled"] = [p for p in disabled if p != plugin]
directory = os.path.dirname(config_path) or "."
fd, tmp = tempfile.mkstemp(prefix=".config.yaml.", dir=directory)
try:
    with os.fdopen(fd, "w") as fh:
        yaml.safe_dump(config, fh, sort_keys=False, allow_unicode=True)
    if os.path.exists(config_path):
        os.chmod(tmp, os.stat(config_path).st_mode & 0o777)
    os.replace(tmp, config_path)
except BaseException:
    if os.path.exists(tmp):
        os.unlink(tmp)
    raise
PYENABLE
}

# The line the private-conversation guard's register() logs, whole, as Hermes writes it to agent.log:
# `%(asctime)s %(levelname)s%(session_tag)s %(name)s: %(message)s` (hermes_logging.py _LOG_FORMAT). Level INFO (agent.log keeps what
# `logging.level` in config.yaml lets through, INFO by default: a profile set above INFO gets the warning, loudly); the logger is
# the module name Hermes gives a directory plugin, `hermes_plugins.<key with - as _>` (plugins_loader.py
# _directory_module_name, which adds `__home_<12 hex>` when a second Hermes home in one process took the bare name); the message
# is exact, version included, through `(pre_tool_call, transform_tool_result)` at the end of the line. A line from another
# logger, or one that only quotes these words, does not match. companion-refresh-prompts.sh has the same function, word for
# word: tests/scripts/test_private_conversation_guard.py fails when the two differ.
private_guard_armed_pattern() {  # <version, digits and dots>
  printf '%s' "^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2},[0-9]{3} INFO( \[[A-Za-z0-9_.:-]+\])? hermes_plugins[.]hermes_private_conversation_guard(__home_[0-9a-f]{12})?: private-conversation-guard v$(printf '%s' "$1" | sed 's/[.]/[.]/g') armed \(pre_tool_call, transform_tool_result\)\$"
}

# Install and enable every plugin the companion template lists, in THIS profile, then read it back from
# Hermes. `hermes plugins list` (read-only: it never runs the resolver) is the answer Hermes itself gives
# to "is it enabled", so it is asked, not inferred from the file this script wrote. Called after
# merge_overlay and BEFORE the gateway starts: a gateway reads its plugin set at boot, so a plugin enabled
# afterwards does nothing until the next restart.
# A plugin that did not take is named by what it was for: the private-conversation guard's code is PRIVATE_GUARD_INACTIVE (a private
# conversation is then not protected), every other plugin's SESSION_RESET_INACTIVE (the one the code was made for, #493).
plugin_warn() {  # plugin profile detail sentence
  case "$1" in
    hermes-private-conversation-guard) install_warn PRIVATE_GUARD_INACTIVE "$2" "$3" "$4: a private conversation is not protected" ;;
    *) install_warn SESSION_RESET_INACTIVE "$2" "$3" "$4: conversations will not reset on a timer" ;;
  esac
}

enable_hermes_plugins() {
  local name="$1" home="$HOME/.hermes/profiles/$1" plugin src pinned actual target listing version guard_seen=0
  ARMED_PLUGIN=""; ARMED_LINE_RE=""
  if [ ! -f "$PLUGIN_LIST" ]; then
    # Neither plugin is installed: both are said, the guard included (the template lists it).
    install_warn SESSION_RESET_INACTIVE "$name" list_missing "$PLUGIN_LIST is not there: conversations will not reset on a timer"
    install_warn PRIVATE_GUARD_INACTIVE "$name" list_missing "$PLUGIN_LIST is not there: a private conversation is not protected"
    return 0
  fi
  while IFS= read -r plugin || [ -n "$plugin" ]; do
    case "$plugin" in ''|'#'*) continue ;; esac
    if ! printf '%s' "$plugin" | grep -Eq '^[a-z0-9][a-z0-9-]{1,62}$'; then
      # A damaged line that still carries the guard's name (a Windows line ending, a trailing space) is the guard not installed.
      case "$plugin" in
        *hermes-private-conversation-guard*)
          guard_seen=1
          install_warn PRIVATE_GUARD_INACTIVE "$name" plugin_name_invalid "the plugin list's line for the guard is damaged, so it was not installed: a private conversation is not protected" ;;
        *) install_warn SESSION_RESET_INACTIVE "$name" plugin_name_invalid "a line in the plugin list is not a plugin name" ;;
      esac
      continue
    fi
    [ "$plugin" = hermes-private-conversation-guard ] && guard_seen=1
    if ! src="$(plugin_source_dir "$plugin")"; then
      plugin_warn "$plugin" "$name" source_missing "no vendored copy of $plugin under .agents/hermes-plugins"
      continue
    fi
    if [ ! -f "$src/PIN" ]; then
      plugin_warn "$plugin" "$name" pin_missing "the vendored $plugin has no PIN, so it cannot be checked; it was not installed"
      continue
    fi
    pinned="$(sed -n 's/^files_sha256=//p' "$src/PIN" 2>/dev/null | head -1 || true)"
    actual="$(plugin_digest "$src" 2>/dev/null || true)"
    if [ -z "$pinned" ] || [ "$pinned" != "$actual" ]; then
      plugin_warn "$plugin" "$name" digest_mismatch "the vendored $plugin differs from its PIN; it was not installed"
      continue
    fi
    target="$home/plugins/$plugin"
    if [ -L "$home/plugins" ] || [ -L "$target" ]; then
      plugin_warn "$plugin" "$name" target_is_symlink "refusing to write $plugin through a symlink"
      continue
    fi
    # A refresh replaces the directory whole: the plugin keeps no state of its own in it.
    if ! { rm -rf "$target" && mkdir -p "$target" && cp "$src/__init__.py" "$src/plugin.yaml" "$src/LICENSE" "$target/"; }; then
      plugin_warn "$plugin" "$name" copy_failed "could not write $target"
      continue
    fi
    if ! record_plugin_enabled "$name" "$plugin"; then
      plugin_warn "$plugin" "$name" enable_failed "could not record $plugin as enabled ($(head -c 200 "$WORK/plugin-enable.err" 2>/dev/null | tr -c '[:print:]' ' '))"
      continue
    fi
    listing="$(hermes -p "$name" plugins list --plain --no-bundled </dev/null 2>/dev/null || true)"
    if ! printf '%s\n' "$listing" | awk -v p="$plugin" '$1 == "enabled" && $NF == p { found = 1 } END { exit !found }'; then
      plugin_warn "$plugin" "$name" not_enabled "hermes does not list $plugin as enabled"
      continue
    fi
    printf 'companion-install-host: plugin %s enabled for %s\n' "$plugin" "$name" >&2
    # "Enabled" is what Hermes lists; it is not "loaded and running". The private-conversation guard logs one line when its
    # hooks are registered (its register(): "private-conversation-guard v<version> armed"), so the profile's agent.log, read
    # after the start, is where that is checked: check_plugin_armed, against the whole line (private_guard_armed_pattern).
    # The version is the vendored manifest's, whose digest was checked above, so a gateway that armed an older copy does not pass.
    case "$plugin" in
      hermes-private-conversation-guard)
        version="$(sed -n 's/^version: *//p' "$src/plugin.yaml" 2>/dev/null | head -1 | tr -d ' \r')"
        if printf '%s' "$version" | grep -Eq '^[0-9]+[.][0-9]+[.][0-9]+$'; then
          ARMED_PLUGIN="$plugin"; ARMED_LINE_RE="$(private_guard_armed_pattern "$version")"
        else
          install_warn PRIVATE_GUARD_INACTIVE "$name" version_unreadable "the vendored $plugin has no readable version, so whether it armed cannot be checked"
        fi ;;
    esac
  done < "$PLUGIN_LIST"
  # Every companion carries the guard (the template lists it): a list that is empty or does not name it leaves it out, silently
  # before (review of #964).
  [ "$guard_seen" = 1 ] || install_warn PRIVATE_GUARD_INACTIVE "$name" not_listed "$PLUGIN_LIST does not name hermes-private-conversation-guard: a private conversation is not protected"
  return 0
}

# Remember how long each of the gateway's logs is NOW, so what is read after the start is only what the
# start wrote. A line from yesterday's run must not read as today's.
GATEWAY_LOG_FILES="errors.log gateway.error.log gateway.log agent.log"
snapshot_gateway_logs() {
  local home="$HOME/.hermes/profiles/$1" f size
  : > "$WORK/log-offsets"
  for f in $GATEWAY_LOG_FILES; do
    size=0
    [ -f "$home/logs/$f" ] && size="$(wc -c < "$home/logs/$f" | tr -d ' ')"
    printf '%s %s\n' "$f" "$size" >> "$WORK/log-offsets"
  done
}

# What the gateway's logs gained since snapshot_gateway_logs: all of them, or only <file> when one is named.
new_gateway_log_text() {
  local home="$HOME/.hermes/profiles/$1" only="${2:-}" f off size
  while read -r f off; do
    [ -z "$only" ] || [ "$f" = "$only" ] || continue
    [ -f "$home/logs/$f" ] || continue
    size="$(wc -c < "$home/logs/$f" | tr -d ' ')"
    [ "$size" -ge "$off" ] || off=0    # rotated or truncated since the snapshot: all of it is new
    tail -c "+$((off + 1))" "$home/logs/$f" 2>/dev/null || true
  done < "$WORK/log-offsets"
}

# After the gateway is up: did Hermes say a config key is ignored, in a log line written since the start?
# A scan that ran before the gateway had logged anything would report "clean" for a gateway that never
# looked, so it only counts as a look when a startup marker (`started` in the stems file) is seen. Not
# seeing one is said out loud ("unverified") and is NOT a warning on stdout: it is the absence of an answer.
check_ignored_config() {
  local name="$1" home="$HOME/.hermes/profiles/$1" ignored started text line key
  local waited=0 max="${KINERARY_GATEWAY_LOG_WAIT:-20}" give_up
  if [ "$GATEWAY_STARTED" != 1 ]; then
    printf 'companion-install-host: %s: the gateway was not started, so session_reset is unverified\n' "$name" >&2
    return 0
  fi
  ignored="$(awk -F'\t' '$1 == "ignored" { print $2; exit }' "$NOTICE_STEMS" 2>/dev/null || true)"
  started="$(awk -F'\t' '$1 == "started" { print $2; exit }' "$NOTICE_STEMS" 2>/dev/null || true)"
  if [ -z "$ignored" ] || [ -z "$started" ]; then
    printf 'companion-install-host: %s: no notice stems at %s, so session_reset is unverified\n' "$name" "$NOTICE_STEMS" >&2
    return 0
  fi
  case "$max" in ''|*[!0-9]*) max=20 ;; esac
  give_up=$max; [ "$give_up" -le 5 ] || give_up=5   # nothing writing logs at all: do not wait the full time for it
  while :; do
    text="$(new_gateway_log_text "$name")"
    case "$text" in *"$ignored"*) key=ignored; break ;; esac
    case "$text" in *"$started"*) key=started; break ;; esac
    [ "$waited" -lt "$max" ] || break
    if [ ! -d "$home/logs" ] && [ "$waited" -ge "$give_up" ]; then break; fi
    sleep 1
    waited=$((waited + 1))
  done
  case "${key:-}" in ignored|started) STARTUP_LOG_SEEN=1 ;; esac
  case "${key:-}" in
    ignored)
      line="$(printf '%s\n' "$text" | grep -m1 -F -- "$ignored" | tr -c '[:print:]' '?' | cut -c1-300)"
      # "...<path>: <value> is no longer applied...": the word before the value, without its colon.
      key="$(printf '%s\n' "$line" | awk -v stem="$ignored" '{ i = index($0, stem); if (i) { pre = substr($0, 1, i - 1); sub(/ +$/, "", pre); n = split(pre, w, " "); p = w[n - 1]; sub(/:$/, "", p); print p; exit } }')"
      printf '%s' "$key" | grep -Eq '^[A-Za-z0-9_.-]{1,60}$' || key=unknown
      install_warn CONFIG_KEY_IGNORED "$name" "$key" "Hermes: $line"
      ;;
    started) : ;;
    *)
      printf 'companion-install-host: %s: the gateway wrote no startup log within %ss, so session_reset is unverified\n' "$name" "$waited" >&2
      ;;
  esac
  return 0
}

# After the gateway is up: did the plugin say it was armed? `enabled` in Hermes' listing and a copy in the profile's plugin
# directory do not show that the gateway LOADED it (an import error, a manifest Hermes refused, a hook that failed to register
# all leave it enabled and doing nothing), and a guard that is not running protects nothing. Looks only at the log written
# since the start (the offsets snapshot_gateway_logs took) in agent.log, for the whole line the plugin logs: level, logger and
# version included, not a line that contains the words. It is agent.log and not gateway.log because Hermes loads plugins while the
# command line starts, before the gateway opens gateway.log (gateway/run.py setup_logging(mode="gateway")): measured on a real
# gateway, the line is in agent.log alone. Hermes has no plugin hook that fires once per gateway start and never in a command, so
# the line cannot be moved into gateway.log. What it does not prove: another hermes command that loads plugins (`hermes status`,
# `hermes tools list`) on the same profile after the snapshot writes the same line to the same file; `hermes plugins list`, `gateway
# status` and `gateway stop` do not load the plugin and write none. Like
# check_ignored_config, a gateway that was not started is "unverified", said on stderr and not a warning: it is the absence of an
# answer (and the installer has already said NOT RUNNING). A gateway that started and wrote no startup line is that note AND
# `WARN PRIVATE_GUARD_INACTIVE <profile> no_startup_log`; one that started and logged no armed line within the wait is
# `WARN PRIVATE_GUARD_INACTIVE <profile> not_armed`.
check_plugin_armed() {
  local name="$1" waited=0 max="${KINERARY_GATEWAY_LOG_WAIT:-20}" text
  [ -n "$ARMED_LINE_RE" ] || return 0
  if [ "$GATEWAY_STARTED" != 1 ]; then
    printf 'companion-install-host: %s: the gateway was not started, so whether %s armed is unverified\n' "$name" "$ARMED_PLUGIN" >&2
    return 0
  fi
  if [ "$STARTUP_LOG_SEEN" != 1 ]; then
    # Started, and silent: nothing says the guard is running, so it is a warning and not only a note (review of 1.3.2).
    printf 'companion-install-host: %s: the gateway did not show a startup log, so whether %s armed is unverified\n' "$name" "$ARMED_PLUGIN" >&2
    install_warn PRIVATE_GUARD_INACTIVE "$name" no_startup_log "the gateway wrote no startup log, so nothing shows that $ARMED_PLUGIN is armed: a private conversation is not protected until a refresh ends REFRESHED"
    return 0
  fi
  case "$max" in ''|*[!0-9]*) max=20 ;; esac
  while :; do
    text="$(new_gateway_log_text "$name" agent.log)"
    # no -q: grep reads it all, so the pipe is never closed on the writer
    if printf '%s\n' "$text" | grep -E -- "$ARMED_LINE_RE" >/dev/null; then
      printf 'companion-install-host: plugin %s armed for %s\n' "$ARMED_PLUGIN" "$name" >&2; return 0
    fi
    [ "$waited" -lt "$max" ] || break
    sleep 1
    waited=$((waited + 1))
  done
  install_warn PRIVATE_GUARD_INACTIVE "$name" not_armed "the gateway did not log that $ARMED_PLUGIN is armed within ${waited}s: a private conversation is not protected until it does"
  return 0
}

# Everything the relay half needs is derived HERE, host-side, from the same
# architecture profile the relay itself reads. Nothing about it comes from the
# handoff — that is the untrusted side of this boundary, and a caller that
# could name the relay could point a trip's companion at one it controls.
ARCH_PROFILE="${KINERARY_ARCHITECTURE_PROFILE:-$REPO_ROOT/control-plane/deployment/.local-secrets/architecture.relay-host.json}"

# ENROLL, not just activate.
#
# A companion with a rendered profile, a merged config and a working trip-mcp
# still does not speak as itself. The relay routes by gateway IDENTITY, and a
# gateway carrying no identity falls through to `multiplex_gateway_id` — which
# is the INTERVIEWER. That failure is not silence, which is exactly why it
# survived so long: on 2026-09-10 japan-2026's organizer was answered in the
# interviewer's voice, out of the interviewer's profile, about their own trip.
# It was fixed by hand with an `echo` into the profile's .env, and nothing
# wrote it down — so italy-2026, provisioned hours later, shipped unenrolled
# too.
#
# Enrollment against THIS relay is three env stamps, not `hermes gateway
# enroll`: that subcommand redeems a single-use token against the hosted Nous
# connector and needs a portal login. Ours authenticates a gateway with a
# shared secret and takes its identity from the id, so per-trip enrollment is
# "same secret, distinct id" — and the id is the profile name, which is the
# rule docs/per-trip-gateway-architecture.md already states.
#
# THE VERDICT (#718). Whether a companion that is NOT enrolled is a failure depends on whether this host
# has a relay for it to be enrolled in:
#
#   (a) NO RELAY IS CONFIGURED: the architecture profile file is absent, or it parses and names no `relay`
#       (absent, null or {}). A deployment that does not use the relay is not failing to enrol anything.
#       Informational: the RELAY UNENROLLED line below, exit 0, INSTALLED / ALREADY_PRESENT as before.
#   (b) A RELAY IS CONFIGURED AND ENROLMENT DID NOT HAPPEN: a profile that cannot be parsed or whose
#       `relay` is not an object, an unreadable secret or master, a refused key mode, a hook that is
#       wrong or fails, and so on. Every one of those sets RELAY_UNENROLLED_CODE to ONE closed token
#       ([a-z_]), and the script finishes with `RELAY_UNENROLLED <profile> <token>` as its last stdout
#       line and exit 3 (finish_install, at the bottom) instead of INSTALLED / ALREADY_PRESENT. The
#       rest of the install still ran (marker, plugins, gateway), so a retry that finds the cause fixed
#       takes the ALREADY_PRESENT path, enrols, and ends 0. The worker reads the token, never the prose.
#       A refusal writes no secret, which is why the retry still enrols: a profile that already holds one is
#       enrolled and is left alone (#846, the first block in the function).
#
# enroll_relay itself still returns 0 in every case: under `set -e` a return here would stop the install
# before mark_managed, and the retry (ALREADY_PRESENT) never marks.
RELAY_UNENROLLED_CODE=""
enroll_relay() {
  local name="$1"
  RELAY_UNENROLLED_CODE=""
  # Every refusal says so on ONE fixed, greppable line (stderr), prose for a person. Case (b) also sets the
  # closed token the verdict is built from: `relay_unenrolled <profile> <token> <sentence>`.
  # tests/scripts/test_enroll_relay.py counts the call sites and requires each to pass a token.
  relay_unenrolled() { RELAY_UNENROLLED_CODE="$2"; printf 'companion-install-host: RELAY UNENROLLED %s: %s\n' "$1" "$3" >&2; }
  # Case (a): the same line, no token, so the verdict is unchanged.
  relay_not_configured() { printf 'companion-install-host: RELAY UNENROLLED %s: %s\n' "$1" "$2" >&2; }
  local profile_dir="$HOME/.hermes/profiles/$name"
  local env_file="$profile_dir/.env"

  # AN ENROLLED PROFILE KEEPS ITS CREDENTIALS (#846). A profile whose .env already names this gateway id and holds a
  # relay secret is enrolled, and a plain install never changes that id, that secret or a control token it holds.
  # Everything below derives a key from THIS run's environment (key mode, hook, master): on 2026-12-06 a rollout whose
  # key mode did not match the relay's overwrote a working Thailand .env that way, and the gateway lost its relay
  # connection and trip-control answered 401. This is decided first, before the key mode or the key hook are looked
  # at: none of them is needed to leave credentials alone, so none of their refusals applies to a profile that has
  # them. What is MISSING is still added, and nothing else is touched:
  #   - a control token (the `trip-control` connection refers to it by name), signed with the secret the .env already
  #     holds, never with this run's key;
  #   - GATEWAY_RELAY_URL, from the architecture profile's relay bind_host and port (no key mode is involved in that).
  #     A URL that is there is left alone even if it looks stale: which relay it should name is a decision for an
  #     enrolment, not for a repair. If it cannot be derived the repair is skipped with a line on stderr;
  #   - HERMES_WRITE_SAFE_ROOT and its write-sandbox directory.
  # The .env is read with python-dotenv rules, which is what Hermes loads it with (`export `, quotes, a trailing
  # ` # comment`, the last duplicate wins, a leading BOM ignored), so the token is signed over the secret Hermes holds.
  # NOT reproduced, and a known follow-up: `${VAR}` expansion inside a value, and python-dotenv's latin-1 fallback
  # (a file that is not UTF-8 stops the install, below). Changes are appended (a BOM and every byte already there are
  # kept) and written atomically (a temp file beside it, fsync, rename, mode 600). Whether there is a .env at all is
  # this block's own lstat to decide, not a shell test that reads "cannot look" as "absent": a .env that is a symlink,
  # or that cannot be examined, read or written, STOPS the install (exit 2, .env as it was, no key fetched). It is
  # never read as "not enrolled", which would re-mint.
  # The retry of a refused install is not affected: a refusal wrote no secret, so that profile is not enrolled yet.
  # Re-minting is a decision, made on the host and never in a request: KINERARY_RELAY_REENROL set to exactly 1.
  if [ "${KINERARY_RELAY_REENROL-}" != 1 ]; then
    local held
    held="$(/usr/bin/python3 - "$env_file" "$name" "$ARCH_PROFILE" "$profile_dir/write-sandbox" <<'PY'
import base64, codecs, hashlib, hmac, json, os, re, stat, sys, tempfile
path, gid, arch, sandbox = sys.argv[1:5]


def say(text):
    print("companion-install-host: " + text, file=sys.stderr)


def refuse(why):
    say("%s: its .env %s; nothing was changed and the install stopped" % (gid, why))
    sys.exit(2)


SQ, DQ = chr(39), chr(34)
BINDING = re.compile(
    r"(?:export[^\S\r\n]+)?"
    r"(?:" + SQ + r"(?P<qkey>[^" + SQ + r"]+)" + SQ + r"|(?P<key>[^=\#\s]+))"
    r"[^\S\r\n]*"
    r"(?:=[^\S\r\n]*(?:" + SQ + r"(?P<sq>(?:\\" + SQ + r"|[^" + SQ + r"])*)" + SQ
    + r"|" + DQ + r"(?P<dq>(?:\\" + DQ + r"|[^" + DQ + r"])*)" + DQ
    + r"|(?![" + SQ + DQ + r"])(?P<raw>[^\r\n]*)))?"
    r"[^\S\r\n]*(?:\#[^\r\n]*)?(?:\r\n|\n|\r|$)")
ESC_SQ = "\\\\[\\\\" + SQ + "]"
ESC_DQ = "\\\\[\\\\" + SQ + DQ + "abfnrtv]"
SKIP_WS = re.compile(r"\s*")
SKIP_LINE = re.compile(r"[^\r\n]*(?:\r\n|\n|\r)?")


def unescape(value, pattern):
    return re.sub(pattern, lambda m: codecs.decode(m.group(0), "unicode-escape"), value)


def parse(text):
    # The python-dotenv rules (Hermes loads this file with python-dotenv). A line that is not a binding is skipped.
    out, pos = {}, 0
    while True:
        pos = SKIP_WS.match(text, pos).end()
        if pos >= len(text):
            return out
        if text[pos] == "#":
            pos = SKIP_LINE.match(text, pos).end()
            continue
        m = BINDING.match(text, pos)
        if not m:
            pos = SKIP_LINE.match(text, pos).end()
            continue
        pos = m.end()
        key = m.group("qkey") or m.group("key")
        if m.group("sq") is not None:
            out[key] = unescape(m.group("sq"), ESC_SQ)
        elif m.group("dq") is not None:
            out[key] = unescape(m.group("dq"), ESC_DQ)
        elif m.group("raw") is not None:
            out[key] = re.sub(r"\s+#.*", "", m.group("raw")).rstrip()
        else:
            out[key] = None


try:
    st = os.lstat(path)
except FileNotFoundError:
    print("NOT"); sys.exit(0)
except OSError as exc:
    refuse("cannot be examined (%s)" % type(exc).__name__)
if stat.S_ISLNK(st.st_mode):
    refuse("is a symlink")
if not stat.S_ISREG(st.st_mode):
    refuse("is not a regular file")
try:
    with open(path, encoding="utf-8", newline="") as fh:
        text = fh.read()
    # A leading BOM is not part of the first key (python-dotenv drops it), and stays in the file as it is.
    held = parse(text[1:] if text.startswith(chr(0xFEFF)) else text)
except Exception as exc:
    refuse("cannot be read (%s)" % type(exc).__name__)
secret = held.get("GATEWAY_RELAY_SECRET") or ""
if held.get("GATEWAY_RELAY_ID") != gid or not secret:
    print("NOT"); sys.exit(0)

add, added = [], []
if not held.get("COMPANION_CONTROL_TOKEN"):
    signed = "%s:0" % gid
    sig = hmac.new(secret.encode(), signed.encode(), hashlib.sha256).hexdigest()
    add.append("COMPANION_CONTROL_TOKEN=" + base64.urlsafe_b64encode(("%s:%s" % (signed, sig)).encode()).decode().rstrip("="))
    added.append("a control token from the secret it holds")
if not held.get("GATEWAY_RELAY_URL"):
    url = ""
    try:
        relay = json.load(open(arch)).get("relay") or {}
        host, port = relay.get("bind_host"), relay.get("port")
        # Whatever is derived here becomes a LINE of .env, and the last line of a key wins: a host with a newline in
        # it would write a secret of its own. Only a plain host (letters, digits, dot, colon, brackets, dash,
        # underscore) and a real port number make a url; anything else is not derived.
        if (isinstance(host, str) and re.fullmatch(r"[A-Za-z0-9._:\[\]-]{1,253}", host)
                and type(port) is int and 1 <= port <= 65535):
            url = "http://%s:%d" % (host, port)
    except Exception:
        url = ""
    if url:
        add.append("GATEWAY_RELAY_URL=" + url)
        added.append("the relay url")
    else:
        say("%s: GATEWAY_RELAY_URL is missing and could not be derived from the architecture profile; left as it is" % gid)
try:
    os.makedirs(sandbox, exist_ok=True)
    sandbox_ok = os.path.isdir(sandbox)
except OSError:
    sandbox_ok = False
if not held.get("HERMES_WRITE_SAFE_ROOT"):
    if sandbox_ok:
        add.append("HERMES_WRITE_SAFE_ROOT=" + sandbox)
        added.append("the write sandbox")
    else:
        say("%s: HERMES_WRITE_SAFE_ROOT is missing and its directory could not be made; left as it is" % gid)

if add:
    new = text + ("" if not text or text.endswith("\n") else "\n") + "\n".join(add) + "\n"
    tmp = None
    try:
        fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), prefix=".env.")
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as fh:
            os.fchmod(fh.fileno(), 0o600)
            fh.write(new)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
        tmp = None
    except Exception as exc:
        if tmp:
            try:
                os.unlink(tmp)
            except OSError:
                pass
        refuse("could not be updated (%s)" % type(exc).__name__)
say("%s already holds its relay credentials; left as they are%s" % (gid, " (added: " + ", ".join(added) + ")" if added else ""))
print("ENROLLED")
PY
    )" || die "$name: its relay credentials could not be checked or completed; the install stopped with nothing changed (see the line above)"
    [ "$held" != ENROLLED ] || return 0
  fi

  if [ ! -f "$ARCH_PROFILE" ]; then
    relay_not_configured "$name" "no architecture profile at $ARCH_PROFILE (it would answer as the interviewer)"
    return 0
  fi

  local relay_state
  relay_state="$(/usr/bin/python3 - "$ARCH_PROFILE" <<'PY'
import json, sys
try:
    d = json.load(open(sys.argv[1]))
except Exception:
    print("INVALID"); sys.exit(0)
if not isinstance(d, dict):
    print("INVALID"); sys.exit(0)
r = d.get("relay")
print("NONE" if r is None or r == {} else "CONFIGURED" if isinstance(r, dict) else "INVALID")
PY
  )" || relay_state="INVALID"
  case "$relay_state" in
    NONE)
      relay_not_configured "$name" "no relay in $ARCH_PROFILE (this deployment has none for a companion to enrol in)"
      return 0 ;;
    CONFIGURED) ;;
    *)
      relay_unenrolled "$name" arch_profile_invalid "$ARCH_PROFILE is not a JSON object whose relay is an object"
      return 0 ;;
  esac

  local relay_url secret_file
  relay_url="$(/usr/bin/python3 - "$ARCH_PROFILE" <<'PY'
import json, sys
r = json.load(open(sys.argv[1])).get("relay") or {}
host, port = r.get("bind_host"), r.get("port")
print(f"http://{host}:{port}" if host and port else "")
PY
  )" || relay_url=""
  secret_file="$(/usr/bin/python3 - "$ARCH_PROFILE" <<'PY'
import json, sys
r = json.load(open(sys.argv[1])).get("relay") or {}
refs = r.get("gateway_secret_refs") or []
ref = refs[0] if refs else ""
print(ref[len("file://"):] if ref.startswith("file://") else "")
PY
  )" || secret_file=""

  # A deployment whose installer user must not read the derivation master names
  # a hook instead (KINERARY_RELAY_GATEWAY_KEY_HOOK, an absolute path, set by the
  # deployment's forced command and never by the handoff): `<hook> <gateway id>`
  # prints the one derived key, see scripts/relay-gateway-key-store.py. SET is the
  # test, not non-empty: a hook that is named and wrong is a refusal, never a
  # reason to fall back to the file master or to the shared secret.
  local key_hook=""
  if [ -n "${KINERARY_RELAY_GATEWAY_KEY_HOOK+x}" ]; then
    key_hook="$KINERARY_RELAY_GATEWAY_KEY_HOOK"
    case "$key_hook" in
      /*) if [ ! -f "$key_hook" ] || [ ! -x "$key_hook" ]; then key_hook=""; fi ;;
      *) key_hook="" ;;
    esac
    if [ -z "$key_hook" ]; then
      relay_unenrolled "$name" key_hook_unusable "KINERARY_RELAY_GATEWAY_KEY_HOOK is not an absolute path to an executable file"
      return 0
    fi
  fi

  # With a hook the shared secret is not what is written, so it need not be readable here.
  if [ -z "$relay_url" ] || { [ -z "$key_hook" ] && { [ -z "$secret_file" ] || [ ! -r "$secret_file" ]; }; }; then
    relay_unenrolled "$name" relay_unresolvable "relay url/secret not resolvable from $ARCH_PROFILE"
    return 0
  fi

  # `relay.gateway_key_mode` (#597 K1) from the SAME profile the relay reads, so
  # what is written here and what the relay accepts cannot be set apart. Absent
  # is `shared`: the shared secret itself, as before. `both` and `derived` write
  # derive(DERIVATION master, this profile's id) instead, where the derivation
  # master is `relay.gateway_key_master_refs[0]`: a secret no gateway profile has
  # held, never the shared secret, and it never reaches a profile's .env. Anything
  # else is refused rather than guessed at: writing the shared secret under a mode
  # this script does not know is the downgrade to avoid, and the relay refuses to
  # load such a profile anyway.
  #
  # KINERARY_RELAY_GATEWAY_KEY_MODE, when SET, RAISES the profile's mode: a host
  # whose default profile carries no mode (the relay's own was edited elsewhere)
  # states what the relay runs, in the same three words (shared < both < derived).
  # Set to anything else, including empty, it is refused, never read as `shared`;
  # set LOWER than the profile names it is refused too, since the relay would 401
  # the key that mode writes. An invalid profile mode is refused either way.
  local key_mode=""
  if [ -n "${KINERARY_RELAY_GATEWAY_KEY_MODE+x}" ]; then
    case "$KINERARY_RELAY_GATEWAY_KEY_MODE" in
      shared|both|derived) key_mode="$KINERARY_RELAY_GATEWAY_KEY_MODE" ;;
      *)
        relay_unenrolled "$name" key_mode_invalid "KINERARY_RELAY_GATEWAY_KEY_MODE is not shared, both or derived"
        return 0 ;;
    esac
  fi
  local profile_mode
  profile_mode="$(/usr/bin/python3 - "$ARCH_PROFILE" <<'PY'
import json, sys
r = json.load(open(sys.argv[1])).get("relay") or {}
mode = r["gateway_key_mode"] if "gateway_key_mode" in r else "shared"
print(mode if mode in ("shared", "both", "derived") else "INVALID")
PY
  )" || profile_mode="INVALID"
  if [ "$profile_mode" = INVALID ]; then
    relay_unenrolled "$name" key_mode_invalid "relay.gateway_key_mode in $ARCH_PROFILE is not shared, both or derived"
    return 0
  fi
  if [ -z "$key_mode" ]; then
    key_mode="$profile_mode"
  else
    # The environment may only RAISE the mode (shared < both < derived). Lowering what the profile names
    # writes a key the relay refuses: `shared` over a `derived` profile hands out the shared secret and the
    # companion is answered 401, with nothing in the install to say so.
    local rank_profile=0 rank_env=0
    case "$profile_mode" in both) rank_profile=1 ;; derived) rank_profile=2 ;; esac
    case "$key_mode" in both) rank_env=1 ;; derived) rank_env=2 ;; esac
    if [ "$rank_env" -lt "$rank_profile" ]; then
      relay_unenrolled "$name" key_mode_lowered "KINERARY_RELAY_GATEWAY_KEY_MODE ($key_mode) is lower than relay.gateway_key_mode ($profile_mode) in $ARCH_PROFILE; the environment may only raise the mode"
      return 0
    fi
  fi
  # A hook is how a derived key is fetched. Named while the relay is `shared` is a
  # deployment that thinks it is deriving and is not: the shared secret would go
  # out under a hook's name, which is the downgrade this script exists to refuse.
  if [ -n "$key_hook" ] && [ "$key_mode" = shared ]; then
    relay_unenrolled "$name" key_hook_with_shared_mode "KINERARY_RELAY_GATEWAY_KEY_HOOK is set but the relay key mode is shared (set KINERARY_RELAY_GATEWAY_KEY_MODE to both or derived)"
    return 0
  fi

  # In `both` and `derived` the key is derived from the derivation master, not
  # from the shared secret every profile holds. Refused, with nothing written,
  # when it is missing, unreadable, not a file:// reference, or EQUAL to a shared
  # secret (the relay refuses to start on that too). Only paths go on argv here;
  # the values are compared inside the Python and never printed. A gateway id the
  # derivation does not accept (a ':' in it, or one beginning with the label) is
  # refused the same way. With a hook the master is the hook's business and none
  # of this reads it; the key it prints is held to its own checks further down.
  if [ "$key_mode" != shared ] && [ -z "$key_hook" ]; then
    local master_check master_verdict
    master_check="$(/usr/bin/python3 - "$ARCH_PROFILE" <<'PY'
import json, sys
r = json.load(open(sys.argv[1])).get("relay") or {}
refs = [x for x in (r.get("gateway_key_master_refs") or []) if isinstance(x, str)]
if not refs:
    print("MISSING"); sys.exit(0)
if not refs[0].startswith("file://"):
    print("NOTFILE"); sys.exit(0)


def read(ref):
    try:
        with open(ref[len("file://"):]) as fh:
            return fh.read().strip()
    except OSError:
        return None


import os


def read_shared(ref):
    if isinstance(ref, str) and ref.startswith("env://"):
        return os.environ.get(ref[len("env://"):], "").strip() or None
    return read(ref) if isinstance(ref, str) and ref.startswith("file://") else None


masters = [read(x) if x.startswith("file://") else None for x in refs]
if not masters[0]:
    print("UNREADABLE"); sys.exit(0)
# Every master and every shared secret must be READ before a key is written, as
# relay-rekey.py does: one that cannot be read here (vault://, an unset variable,
# an unreadable file) cannot be proved different, and a master equal to a shared
# secret writes a key no running relay accepts.
if not all(masters):
    print("MASTERUNREADABLE"); sys.exit(0)
shared_refs = r.get("gateway_secret_refs")
shared = [read_shared(x) for x in (shared_refs if isinstance(shared_refs, list) else [])]
if not all(shared):
    print("SHAREDUNREADABLE"); sys.exit(0)
if any(m == s for m in masters for s in shared):
    print("EQUAL"); sys.exit(0)
print("OK")
print(refs[0][len("file://"):])
PY
    )" || master_check="UNREADABLE"
    master_verdict="${master_check%%$'\n'*}"
    case "$master_verdict" in
      OK) secret_file="${master_check#*$'\n'}" ;;
      MISSING)
        relay_unenrolled "$name" master_missing "relay.gateway_key_mode is $key_mode but relay.gateway_key_master_refs is missing in $ARCH_PROFILE"
        return 0 ;;
      SHAREDUNREADABLE)
        relay_unenrolled "$name" shared_secret_unreadable "a relay.gateway_secret_refs entry in $ARCH_PROFILE cannot be read here (only file:// and env:// can), so the derivation master cannot be proved different from it"
        return 0 ;;
      EQUAL)
        relay_unenrolled "$name" master_equals_shared "a relay.gateway_key_master_refs secret equals a relay.gateway_secret_refs secret in $ARCH_PROFILE (the derivation master must be one no gateway profile has held)"
        return 0 ;;
      *)
        relay_unenrolled "$name" master_unreadable "relay.gateway_key_master_refs in $ARCH_PROFILE is not readable file:// references ($master_verdict)"
        return 0 ;;
    esac
  fi
  if [ "$key_mode" != shared ]; then
    case "$name" in
      *:*|kinerary-relay-gateway:*)
        relay_unenrolled "$name" gateway_id_underivable "gateway id $name cannot take a derived key"
        return 0 ;;
    esac
  fi

  # THE HOOK'S KEY. Fetched into a file of its own in a 0700 directory, so it is
  # never a command-line argument, a shell variable or a log line, and judged
  # BEFORE anything of the profile is touched: one line, 64 lowercase hex, and
  # not the shared secret. Anything else (a non-zero exit, nothing, garbage, more
  # than a key) leaves the companion UNENROLLED with its .env as it was. The hook
  # runs with no stdin and its stderr discarded; a runaway one is cut at 4 KiB
  # and, under pipefail, counted as failed.
  local key_dir="" prederived=0
  if [ -n "$key_hook" ] && [ "$key_mode" != shared ]; then
    local hook_verdict
    key_dir="$(mktemp -d "${WORK:-${TMPDIR:-/tmp}}/relay-key.XXXXXX")" || {
      relay_unenrolled "$name" no_tempdir "no temporary directory for the relay key"
      return 0
    }
    # Bounded: a hook that waits on sudo or a lock must not hang the install. coreutils `timeout` (or Homebrew's
    # `gtimeout` on a Mac) kills it after 30 s, and that counts as a failed hook. Neither present: no bound, said so.
    local hook_timeout="" bound
    bound=()
    if command -v timeout >/dev/null 2>&1; then bound=(timeout 30); hook_timeout=30
    elif command -v gtimeout >/dev/null 2>&1; then bound=(gtimeout 30); hook_timeout=30
    else printf 'companion-install-host: no timeout command on this host: the relay key hook for %s runs without a time bound\n' "$name" >&2
    fi
    if ! ( umask 077; set -o pipefail; ${bound[@]+"${bound[@]}"} "$key_hook" "$name" < /dev/null 2>/dev/null | head -c 4097 > "$key_dir/key" ); then
      rm -rf "$key_dir"
      relay_unenrolled "$name" key_hook_failed "KINERARY_RELAY_GATEWAY_KEY_HOOK failed (non-zero exit, a time bound of ${hook_timeout:-none}s exceeded, or output over 4 KiB)"
      return 0
    fi
    hook_verdict="$(/usr/bin/python3 - "$key_dir/key" "$secret_file" <<'PY'
import re, sys
try:
    data = open(sys.argv[1], "rb").read()
except OSError:
    print("BAD"); sys.exit(0)
if not re.fullmatch(rb"[0-9a-f]{64}\n?", data):
    print("BAD"); sys.exit(0)
key = data.strip().decode()
try:
    shared = open(sys.argv[2]).read().strip() if sys.argv[2] else ""
except OSError:
    shared = ""   # not readable here: the hook is how this host avoids needing it
print("EQUAL" if shared and shared == key else "OK")
PY
    )" || hook_verdict="BAD"
    if [ "$hook_verdict" != OK ]; then
      rm -rf "$key_dir"
      relay_unenrolled "$name" key_hook_bad_key "KINERARY_RELAY_GATEWAY_KEY_HOOK did not print one 64-hex key that differs from the shared secret ($hook_verdict)"
      return 0
    fi
    secret_file="$key_dir/key"
    prederived=1
  else
    # The key itself is read from its file by the Python below and never passes
    # through a shell variable or a command line: argv is visible to `ps`.
    [ -n "$(tr -d '[:space:]' < "$secret_file")" ] || {
      relay_unenrolled "$name" secret_empty "relay secret file is empty"
      return 0
    }
  fi

  # Companions write nothing on purpose (see the `skills:` block
  # config.overlay.yaml.tpl adds), but write_file/patch stay technically
  # reachable through the toolset — they are not what skill_manage's
  # write_approval gate covers (tools/skill_manager_tool.py writes via
  # atomic_write_text, a different code path). HERMES_WRITE_SAFE_ROOT scopes
  # them to a directory of this profile's own that nothing legitimate ever
  # writes into, so a prompt-injected document or a wrong inference that
  # tries to write another profile's config.yaml, or this profile's own
  # skill files, is hard-denied by Hermes itself (agent/file_safety.py)
  # rather than merely discouraged. Created here so the value in .env always
  # names a directory that exists.
  local sandbox_dir="$profile_dir/write-sandbox"
  mkdir -p "$sandbox_dir"

  # Rewritten in place, not appended: this runs again on a retry of a refused install, or on a deliberate
  # KINERARY_RELAY_REENROL=1, and three copies of GATEWAY_RELAY_ID with different values is a worse state than none.
  umask 077
  touch "$env_file"
  local write_mode="$key_mode"
  [ "$prederived" != 1 ] || write_mode=prederived
  /usr/bin/python3 - "$env_file" "$relay_url" "$name" "$secret_file" "$sandbox_dir" "$write_mode" "$ARCH_PROFILE" <<'PY'
import base64, hashlib, hmac, json, os, sys
env_path, url, gid, secret_file, sandbox_dir, key_mode, arch_path = sys.argv[1:8]
with open(secret_file) as fh:
    # `shared`: the shared secret. `both`/`derived`: the DERIVATION master
    # (relay.gateway_key_master_refs[0]), chosen by the caller above.
    master = fh.read().strip()
if not master:
    sys.exit("relay secret file is empty")


def derive_gateway_key(master_key, gateway_id):
    # hex(HMAC-SHA256(master, "kinerary-relay-gateway:v1:" + id)): the same
    # function as deriveGatewayKey in control-plane/api/src/relay/protocol.ts,
    # pinned to it by control-plane/api/test/fixtures/relay-key-vectors.json. The
    # hex string is then used as the HMAC KEY STRING, exactly as the master was.
    # An id with ':' has no derived key (derived keys and token signatures are
    # kept in separate domains), and neither does one that begins with the label.
    label = "kinerary-relay-gateway:v1:"
    if not gateway_id or ":" in gateway_id:
        sys.exit("a gateway id with ':' has no derived key")
    return hmac.new(master_key.encode(), (label + gateway_id).encode(), hashlib.sha256).hexdigest()


# `shared` hands the shared secret out; `both` and `derived` hand out only the
# key derived for this id, so neither the shared secret nor the derivation master
# is added to a profile's .env by this script in those modes.
#
# `prederived`: the key a deployment hook printed (already validated by the caller
# as 64 lowercase hex), used as it is. It is NOT derived again.
secret = master if key_mode in ("shared", "prederived") else derive_gateway_key(master, gid)

# AN ENROLLED PROFILE KEEPS ITS KEY. A plain install request on a profile that already holds a relay secret is a repair, not a
# rotation (scripts/relay-rekey.py rotates). Re-deriving here from whatever this host's architecture profile says wrote a key the
# running relay did not accept: on 2026-12-06 the VM's installer profile carried no key mode, so it wrote the SHARED secret over a
# derived key and the gateway lost the relay until the old .env was restored. The one value that is always replaced is the
# master itself (a profile that holds the shared secret or the derivation master is the leak this function exists to remove).
existing_secret = ""
try:
    with open(env_path) as fh:
        for ln in fh.read().splitlines():
            if ln.split("=", 1)[0].strip() == "GATEWAY_RELAY_SECRET":
                existing_secret = ln.split("=", 1)[1].strip()
except OSError:
    pass
shared_values = set()
try:
    for ref in (json.load(open(arch_path)).get("relay") or {}).get("gateway_secret_refs") or []:
        if isinstance(ref, str) and ref.startswith("file://"):
            shared_values.add(open(ref[len("file://"):]).read().strip())
        elif isinstance(ref, str) and ref.startswith("env://"):
            shared_values.add((os.environ.get(ref[len("env://"):]) or "").strip())
except (OSError, ValueError):
    pass
if existing_secret and existing_secret != master and existing_secret not in shared_values and existing_secret != secret:
    secret = existing_secret
    print("kept this profile's existing relay key (a plain install does not rotate it)", file=sys.stderr)


def control_token(gateway_id, key):
    # The relay's own gateway-token format (protocol.ts makeUpgradeToken):
    # base64url("<id>:<exp>:<hmac-sha256 hex of '<id>:<exp>'>"), exp 0 = no
    # expiry. companion-mcp verifies it with the relay's verifyUpgradeToken, so
    # this is the relay credential the companion already holds, in the one
    # shape a static MCP header can carry — not a new secret.
    signed = f"{gateway_id}:0"
    sig = hmac.new(key.encode(), signed.encode(), hashlib.sha256).hexdigest()
    return base64.urlsafe_b64encode(f"{signed}:{sig}".encode()).decode().rstrip("=")
managed = {
    "GATEWAY_RELAY_URL": url,
    "GATEWAY_RELAY_ID": gid,
    "GATEWAY_RELAY_SECRET": secret,
    # The companion's `trip-control` MCP connection (companion-mcp.ts): the one
    # way it can rename itself so the router hears the new name.
    "COMPANION_CONTROL_TOKEN": control_token(gid, secret),
    # Confines write_file/patch to this profile's own sandbox subdirectory —
    # see the comment above this block. Only newly enrolled companions get
    # this; a profile enrolled before this line existed is not retrofitted
    # (this whole function only runs at install/repair time, never on a
    # schedule against a live profile).
    "HERMES_WRITE_SAFE_ROOT": sandbox_dir,
}
with open(env_path) as fh:
    lines = fh.read().splitlines()
kept = [ln for ln in lines if ln.split("=", 1)[0].strip() not in managed]
while kept and not kept[-1].strip():
    kept.pop()
kept.append("")
kept.append("# Relay identity for this trip's gateway, written by companion-install-host.sh.")
kept.append("# The id IS the profile name: the relay routes to a gateway by it, and a")
kept.append("# gateway without one is served the interviewer's traffic instead of its own.")
kept += [f"{k}={v}" for k, v in managed.items()]
with open(env_path, "w") as fh:
    fh.write("\n".join(kept) + "\n")
PY
  chmod 600 "$env_file"
  [ -z "$key_dir" ] || rm -rf "$key_dir"
  printf 'companion-install-host: enrolled %s with the relay at %s\n' "$name" "$relay_url" >&2
}

# START it. A gateway that exists and is enrolled but is not running is still
# a companion that never answers.
#
# launchd rather than a bare background process because this outlives the SSH
# session that created it and has to come back after a reboot — the 2026-09-02
# power-cut evening was spent on a bridge that had simply died and nothing
# brought back. KeepAlive/ThrottleInterval/ExitTimeOut mirror the plist that
# was written by hand for japan2026, which is the only per-trip gateway that
# has actually run.
#
# This is the one thing here that leaves a process behind, so it is also the
# one thing that must be safe to repeat: `bootout` before `bootstrap` makes a
# retry a restart rather than a second copy fighting for the same socket.
start_gateway() {
  local name="$1"
  GATEWAY_STARTED=0   # set only by a start that is READ BACK as running; check_ignored_config asks
  if [ "$(uname -s)" != Darwin ]; then
    start_gateway_supervised "$name"
    return 0
  fi
  local home="$HOME/.hermes/profiles/$name"
  local label="ai.hermes.gateway-${name}"
  local plist="$HOME/Library/LaunchAgents/${label}.plist"
  local py="$HOME/.hermes/hermes-agent/venv/bin/python"

  if [ ! -x "$py" ]; then
    printf 'companion-install-host: no Hermes venv python; %s installed but NOT RUNNING\n' "$name" >&2
    return 0
  fi

  mkdir -p "$HOME/Library/LaunchAgents" "$home/logs"
  cat > "$plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${label}</string>
    <key>ProgramArguments</key>
    <array>
        <string>${py}</string>
        <string>-m</string>
        <string>hermes_cli.stderr_timestamp</string>
        <string>--error-log</string>
        <string>${home}/logs/gateway.error.log</string>
        <string>--</string>
        <string>${py}</string>
        <string>-m</string>
        <string>hermes_cli.main</string>
        <string>--profile</string>
        <string>${name}</string>
        <string>gateway</string>
        <string>run</string>
        <string>--external-supervisor</string>
    </array>
    <key>WorkingDirectory</key>
    <string>${home}</string>
    <key>EnvironmentVariables</key>
    <dict>
        <key>PATH</key>
        <string>${HOME}/.hermes/hermes-agent/venv/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:${HOME}/.hermes/node/bin:${HOME}/.local/bin</string>
        <key>VIRTUAL_ENV</key>
        <string>${HOME}/.hermes/hermes-agent/venv</string>
        <key>HERMES_HOME</key>
        <string>${home}</string>
    </dict>
    <key>LimitLoadToSessionType</key>
    <array>
        <string>Aqua</string>
        <string>Background</string>
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <dict>
        <key>SuccessfulExit</key>
        <false/>
    </dict>
    <key>ThrottleInterval</key>
    <integer>30</integer>
    <key>ExitTimeOut</key>
    <integer>25</integer>
    <key>SoftResourceLimits</key>
    <dict>
        <key>NumberOfFiles</key>
        <integer>4096</integer>
    </dict>
    <key>StandardOutPath</key>
    <string>${home}/logs/gateway.log</string>
    <key>StandardErrorPath</key>
    <string>${home}/logs/gateway.error.log</string>
</dict>
</plist>
PLIST

  launchctl bootout "gui/$(id -u)/${label}" >/dev/null 2>&1 || true
  # WAIT FOR THE OLD ONE TO ACTUALLY BE GONE before asking whether a new one is
  # up. `bootout` returns immediately and the gateway takes ~3s to drain, so
  # "is a gateway running?" answered now describes the process being killed.
  # That false positive is not hypothetical: on 2026-09-18 this function
  # reported "started" while reading the PID of the gateway it had just
  # terminated, the fallback below never ran, and the install ended with
  # nothing running at all.
  local waited=0
  while gateway_pids "$name" >/dev/null && [ "$waited" -lt 20 ]; do
    sleep 2
    waited=$((waited + 2))
  done

  # The error is KEPT, not sent to /dev/null. Three runs on 2026-09-18 ended
  # with no gateway and nothing in any log saying why, because this command's
  # own complaint was the only evidence and it was being discarded.
  local boot_err
  boot_err="$(launchctl bootstrap "gui/$(id -u)" "$plist" 2>&1)" || true

  # LAUNCHD SAYING YES IS NOT THE GATEWAY RUNNING, and over SSH the two come
  # apart. `bootstrap` into `gui/$UID` from a forced-command session does not
  # take: the plist is written, `launchctl list` shows nothing, no launchd log
  # line is emitted, and the gateway started during the install is torn down
  # with the session. What made it invisible is that the install had already
  # printed "started" by then. So: read it back.
  if gateway_alive "$name"; then
    printf 'companion-install-host: gateway %s started (launchd)\n' "$name" >&2
    GATEWAY_STARTED=1
    return 0
  fi

  # NO FALLBACK STARTER. There used to be a detached gateway started with the replace flag here
  # for when launchd would not take the agent from an SSH session, and it is the
  # double starter that put two processes on one profile and made Hermes warn
  # "another profile's standalone gateway owns this host" (2026-10-13). One
  # supervisor per profile: if launchd did not start it, say so, and say what to
  # run. The agent is installed (RunAtLoad), so the next login starts it too.
  printf 'companion-install-host: launchctl did not start %s (%s); it is NOT RUNNING. From your own Terminal: launchctl bootstrap gui/%s %s\n' \
    "$name" "${boot_err:-no error reported}" "$(id -u)" "$plist" >&2
}

# The gateway processes for this profile, if any. `pgrep -f` because the
# profile name only appears in the arguments.
gateway_pids() {
  pgrep -f -- "--profile $1 gateway run" 2>/dev/null
}

# Is there actually a gateway process for this profile? Waits, because a
# gateway takes a few seconds to come up and answering too early would send the
# fallback after a launchd start that was going to work.
#
# Only ever asked once the previous gateway has exited — see start_gateway —
# so a match here is a gateway that is starting, never one that is stopping.
gateway_alive() {
  local name="$1" waited=0
  while [ "$waited" -lt 12 ]; do
    if gateway_pids "$name" >/dev/null; then
      return 0
    fi
    sleep 2
    waited=$((waited + 2))
  done
  return 1
}

# Linux (the Proxmox VM, compose.vm.yml): Hermes runs in a container whose
# per-profile gateways are s6 services, and `hermes` on PATH is a wrapper that
# execs into it. There, Hermes's own lifecycle command IS the supervisor: the
# gateway outlives this SSH session, the run intent it records is what the
# container reads on the next boot (hermes_cli/container_boot.py), and
# stop-then-start is the s6 twin of bootout-then-bootstrap above — a retry
# restarts the gateway rather than starting a second copy on the same socket.
# stdin is closed explicitly: the wrapper's `docker exec -i` would otherwise
# forward whatever this script's stdin still holds.
start_gateway_supervised() {
  local name="$1"
  if ! command -v hermes >/dev/null 2>&1; then
    printf 'companion-install-host: no hermes on PATH; %s installed but NOT RUNNING\n' "$name" >&2
    return 0
  fi
  hermes -p "$name" gateway stop </dev/null >/dev/null 2>&1 || true
  if hermes -p "$name" gateway start </dev/null >/dev/null 2>&1; then
    printf 'companion-install-host: gateway %s started\n' "$name" >&2
    GATEWAY_STARTED=1
  else
    printf 'companion-install-host: hermes gateway start failed for %s; profile installed but NOT RUNNING\n' "$name" >&2
  fi
}

# Did the RUNNING gateway pick the bridge up? Read off its own log, not assumed.
#
# mcp_tool parks a server after three failed connects ("parking until a
# reconnect is requested") and nothing ever requests one — so a gateway that
# was started before trip-mcp existed stays toolless for the life of the
# process, silently. Same discipline as interview-stack-deploy's check for the
# interviewer's `*_for_chat` tools: grep the gateway's own registration line,
# because an upstream process being alive proves nothing about what it loaded.
# CAN THE BRIDGE REACH THE TRIP, not merely "is it listening".
#
# `gateway_registered_trip_mcp` below proves the agent can see the tools. That
# is one hop of two, and on 2026-09-18 the other one was the broken one: a
# freshly provisioned trip's bridge registered 50 tools and then failed every
# single call with `connect EHOSTUNREACH` on its way to the trip's own site.
# The companion told the organizer "I can't retrieve the trip plan right now",
# politely, indefinitely. Provisioning had reported success, because nothing
# upstream had ever asked the bridge the question that mattered.
#
# /health asks it: the bridge fetches its own trip's config and says whether it
# arrived. Local to this host, so it needs no key and reveals no address.
# The commit this script is running from — "unknown" rather than empty when
# the checkout is not a git tree, so the field is always present and a missing
# answer is never mistaken for a matching one.
repo_commit() {
  git -C "$REPO_ROOT" rev-parse --short HEAD 2>/dev/null || printf 'unknown'
}

companion_provenance() {
  local trip_dir="$1" profile="$2" out="$1/companion-provenance.json"
  printf '{"repo_root":"%s","commit":"%s","branch":"%s","profile":"%s","wired_at":"%s"}\n' \
    "$REPO_ROOT" "$(repo_commit)" \
    "$(git -C "$REPO_ROOT" rev-parse --abbrev-ref HEAD 2>/dev/null || printf 'unknown')" \
    "$profile" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$out" 2>/dev/null || true
}

# BRIDGE_HEALTH is the operator-facing sentence for the install path's stderr;
# BRIDGE_HEALTH_CODE is the one token the probe path prints. The code is the
# only part of the bridge's answer that ever crosses back to the worker, and
# only in the shape [A-Za-z0-9_]{1,40}: the body is another process's output,
# and a newline or a space in it would otherwise be a forged second verdict.
#   HTTP_<n>      the trip refused the bridge's key (HTTP_401 = key mismatch)
#   E<errno>      the bridge could not reach the trip (EHOSTUNREACH is the Mac
#                 Local Network grant, staging only — see CLAUDE.md)
#   BRIDGE_401    the bridge refused the key in its own mcp/.env
#   NO_KEY        no MCP_API_KEY beside the trip, so nothing could be asked
#   NO_HEALTH_ROUTE  the running bridge's mcp.js predates /health (#127), so it
#                 cannot be verified either way — NOT evidence that it is broken
#   none          no answer at all: the bridge is not running
#   UNRECOGNIZED  an answer, but not one of the above
bridge_health_code() {
  local body="$1" code=""
  if [ -z "$body" ]; then printf 'none'; return 0; fi
  code=$(printf '%s\n' "$body" \
           | sed -n 's/^{.*"code":"\([A-Za-z0-9_]\{1,40\}\)"[,}].*$/\1/p' | head -1)
  if [ -n "$code" ] && [ "$(printf '%s\n' "$body" | wc -l | tr -d ' ')" = 1 ]; then
    printf '%s' "$code"; return 0
  fi
  case "$body" in
    '{"error":"unauthorized"}') printf 'BRIDGE_401' ;;
    *'Cannot GET /health'*) printf 'NO_HEALTH_ROUTE' ;;
    *) printf 'UNRECOGNIZED' ;;
  esac
}

bridge_reaches_trip() {
  local port="$1" trip_dir="$2" key="" body=""
  BRIDGE_HEALTH_CODE=""
  # /health is behind the MCP key like every other route on that server. We are
  # on the host, beside the trip's own mcp/.env, so the key is simply here —
  # which is why the endpoint never needed an exemption in the first place.
  key=$(sed -n 's/^MCP_API_KEY=//p' "$trip_dir/mcp/.env" 2>/dev/null | head -1 | tr -d '"\r')
  if [ -z "$key" ]; then
    BRIDGE_HEALTH="no MCP_API_KEY in $trip_dir/mcp/.env"
    BRIDGE_HEALTH_CODE="NO_KEY"
    return 1
  fi
  # `--config -` so the key arrives on stdin and never on the command line,
  # where `ps` would show it to every user on the box. Same reason the release
  # notifier feeds curl its token this way.
  #
  # Deliberately not `curl -f`: a 503 here carries the verdict we want to read
  # back to the operator, and -f would throw the body away with it.
  body=$(printf 'url = "http://127.0.0.1:%s/health"\nheader = "X-API-Key: %s"\nsilent\nshow-error\nmax-time = 15\n' \
           "$port" "$key" | curl --config - 2>/dev/null || true)
  case "$body" in
    *'"ok":true'*) return 0 ;;
  esac
  BRIDGE_HEALTH="${body:-no answer from the bridge}"
  BRIDGE_HEALTH_CODE="$(bridge_health_code "$body")"
  return 1
}

gateway_registered_trip_mcp() {
  local name="$1" from_line="$2" waited=0
  local log="$HOME/.hermes/profiles/$name/logs/agent.log"
  while [ "$waited" -lt 60 ]; do
    if [ -f "$log" ] && tail -n "+$from_line" "$log" 2>/dev/null \
         | grep -q "MCP server 'trip-mcp'.*registered [1-9][0-9]* tool"; then
      return 0
    fi
    sleep 3
    waited=$((waited + 3))
  done
  return 1
}

# ── The SHARED trip-mcp bridge (docs/specs/sprint-9/x-wildcard-host-and-shared-bridge.md, B2) ──
#
# One `mcp.js` process (MCP_ROUTES_DIR set) serves every trip. Wiring a companion
# to it starts no process and allocates no port: it writes ONE route file into
# the directory that process reads (the trip's site address and agent key, and
# only the HASH of the companion's token) and ONE `mcp_servers.trip-mcp` entry
# into the profile, whose header names the token rather than holding it.
#
# WHETHER THIS HOST DOES THAT IS THIS HOST'S DECISION, never the request's: it is
# on only when this script's own environment sets BOTH variables below. A request
# can name a slug and a profile; it cannot name a mode, a directory or a URL. Set
# the variables for the forced command in authorized_keys the same way
# KINERARY_DEPLOY_ROOT is.
#
#   KINERARY_SHARED_BRIDGE_ROUTES_DIR  an absolute path to an existing directory
#                                      (not a symlink) the shared bridge reads
#   KINERARY_SHARED_BRIDGE_URL         http://127.0.0.1:<port> or http://localhost:<port>
#
# Loopback only, and that is a security rule rather than a convenience: the
# companion's token and every health probe travel on this URL in the clear, so it
# must never be a hop on a network. A shared bridge on another machine needs a
# transport this script does not pretend to have.
#
# One variable without the other is NOT shared mode and is said so, loudly: an
# unset flag that quietly downgrades a path is this repository's recurring bug
# class. A bad value for both is a refusal, never a fallback to per-trip wiring.
SHARED_BRIDGE_STATE=""     # "" = not decided yet, then "on" or "off"
SHARED_ROUTES_DIR=""
SHARED_URL=""

shared_bridge_decide() {
  local dir="${KINERARY_SHARED_BRIDGE_ROUTES_DIR:-}" url="${KINERARY_SHARED_BRIDGE_URL:-}" re port
  SHARED_BRIDGE_STATE=off
  [ -n "$dir" ] || [ -n "$url" ] || return 0
  if [ -z "$dir" ] || [ -z "$url" ]; then
    printf 'companion-install-host: only one of KINERARY_SHARED_BRIDGE_ROUTES_DIR and KINERARY_SHARED_BRIDGE_URL is set; shared mode is OFF and companions are wired per trip\n' >&2
    return 0
  fi
  case "$dir" in
    /*) ;;
    *) die "KINERARY_SHARED_BRIDGE_ROUTES_DIR is not an absolute path" ;;
  esac
  # The directory becomes a path argument and a log fragment: ASCII path
  # characters and the space a macOS home directory may hold, nothing a line
  # break or a quote could use.
  case "$dir" in
    *[!A-Za-z0-9._/' '-]*) die "KINERARY_SHARED_BRIDGE_ROUTES_DIR holds a character a path here may not" ;;
  esac
  if [ -L "$dir" ] || [ ! -d "$dir" ]; then
    die "KINERARY_SHARED_BRIDGE_ROUTES_DIR is not an existing directory, or is a symlink"
  fi
  [ -w "$dir" ] || die "KINERARY_SHARED_BRIDGE_ROUTES_DIR is not writable by this user"
  # The pattern lives in a variable: bash 3.2 (the macOS /bin/bash) treats a quoted
  # right-hand side of =~ as a literal string.
  re='^http://(127\.0\.0\.1|localhost):([0-9]{1,5})$'
  if ! [[ "$url" =~ $re ]]; then
    die "KINERARY_SHARED_BRIDGE_URL must be http://127.0.0.1:<port> or http://localhost:<port> (loopback only: the token travels on it in the clear)"
  fi
  port="${BASH_REMATCH[2]}"
  if [ "$((10#$port))" -lt 1 ] || [ "$((10#$port))" -gt 65535 ]; then
    die "KINERARY_SHARED_BRIDGE_URL has a port outside 1-65535"
  fi
  SHARED_ROUTES_DIR="$dir"
  SHARED_URL="$url"
  SHARED_BRIDGE_STATE=on
}

# Call at top level (`if shared_bridge_on; then`), never inside $( ): a die in a
# command substitution would end only the substitution.
shared_bridge_on() {
  [ -n "$SHARED_BRIDGE_STATE" ] || shared_bridge_decide
  [ "$SHARED_BRIDGE_STATE" = on ]
}

# The shared bridge's own "is the process up" question. No key: /ready is the
# route that exists so a supervisor holding no token can ask it.
shared_bridge_ready() {
  local body
  body="$(curl -sS --max-time 5 "$SHARED_URL/ready" 2>/dev/null || true)"
  case "$body" in
    *'"ok":true'*) return 0 ;;
  esac
  return 1
}

# The companion's token, from ITS profile's .env, if there and well formed; empty
# otherwise. Well formed matters beyond tidiness: the value is placed inside a
# curl config file, where a quote would end the string it sits in.
shared_profile_token() {
  local t
  t="$(sed -n 's/^TRIP_MCP_TOKEN=//p' "$HOME/.hermes/profiles/$PROFILE_NAME/.env" 2>/dev/null | head -1 | tr -d "\"'\\r" || true)"
  case "$t" in
    ''|*[!A-Za-z0-9._~+/=-]*) return 0 ;;
  esac
  if [ "${#t}" -ge 16 ] && [ "${#t}" -le 256 ]; then printf '%s' "$t"; fi
  return 0
}

# CAN THE SHARED BRIDGE REACH THIS TRIP, asked with THIS trip's token. Sets
# BRIDGE_HEALTH / BRIDGE_HEALTH_CODE like bridge_reaches_trip does, so the install
# path and the probe read one vocabulary, plus two codes of its own:
#   NO_ROUTE   there is no route file for the trip in the bridge's directory
#   NO_KEY     the profile holds no (well-formed) TRIP_MCP_TOKEN to ask with
# BRIDGE_401 here means the bridge does not know the token: the route file is not
# the one it is reading, or has not been picked up yet (it rescans once a second).
shared_bridge_health() {
  local token body
  BRIDGE_HEALTH_CODE=""
  if [ ! -f "$SHARED_ROUTES_DIR/$TRIP_SLUG.json" ]; then
    BRIDGE_HEALTH="no route file for $TRIP_SLUG"
    BRIDGE_HEALTH_CODE="NO_ROUTE"
    return 1
  fi
  token="$(shared_profile_token)"
  if [ -z "$token" ]; then
    BRIDGE_HEALTH="no TRIP_MCP_TOKEN in the profile for $TRIP_SLUG"
    BRIDGE_HEALTH_CODE="NO_KEY"
    return 1
  fi
  # `--config -`: the token arrives on stdin and never on a command line.
  body="$(printf 'url = "%s/health"\nheader = "X-API-Key: %s"\nsilent\nshow-error\nmax-time = 15\n' \
            "$SHARED_URL" "$token" | curl --config - 2>/dev/null || true)"
  case "$body" in
    *'"ok":true'*) return 0 ;;
  esac
  BRIDGE_HEALTH="${body:-no answer from the shared bridge}"
  BRIDGE_HEALTH_CODE="$(bridge_health_code "$body")"
  return 1
}

# The trip's agent key, into $WORK/trip-key (a file in the 0700 temp dir, so it
# is never a command-line argument and never printed). A deployment hook first:
# it lives in the deployment's own repository, outside this one, because where
# trip keys are kept is that deployment's business. A hook that exists and fails
# is a failure, NOT a reason to fall back to whatever an old mcp/.env still holds:
# that is how a rotated key silently stays the old one. Without the hook, the
# trip's own mcp/.env (TRIP_API_KEY, then MCP_API_KEY).
shared_trip_key_file() {
  local hook="$DEPLOY_ROOT/trip-agent-key.sh" envf="$TRIP_DIR/mcp/.env" name k=""
  if [ -f "$hook" ] && [ -x "$hook" ]; then
    # At most 4 KiB: the validator below refuses anything long, and a runaway hook
    # must not fill the disk through the forced command.
    "$hook" "$TRIP_SLUG" < /dev/null 2>/dev/null | head -c 4097 > "$WORK/trip-key" \
      || die "trip-agent-key.sh failed for $TRIP_SLUG"
    return 0
  fi
  for name in TRIP_API_KEY MCP_API_KEY; do
    k="$(sed -n "s/^${name}=//p" "$envf" 2>/dev/null | head -1 | tr -d "\"'\\r" || true)"
    [ -z "$k" ] || break
  done
  [ -n "$k" ] || die "no agent key for $TRIP_SLUG: there is no executable trip-agent-key.sh in $DEPLOY_ROOT, and no TRIP_API_KEY or MCP_API_KEY in $envf"
  printf '%s\n' "$k" > "$WORK/trip-key"
}

# Written to a file for the same macOS bash 3.2 reason as the topology reader.
# Every value that matters arrives as a FILE or an argument that is not a secret:
# the key from $WORK/trip-key, the token from (and into) the profile's .env.
write_shared_wire_script() {
  cat > "$WORK/shared_wire.py" <<'PYWIRE'
import hashlib, json, os, re, secrets, sys, tempfile
import yaml

KEY_RE = re.compile(r"[A-Za-z0-9._~+/=-]{16,256}")
routes_dir, slug, api_base, keyfile, profile_dir, bridge_url = sys.argv[1:7]


def fail(message):
    print("companion-install-host: " + message, file=sys.stderr)
    raise SystemExit(2)


def atomic_write(path, text, mode):
    """Temp file in the SAME directory (so the rename cannot cross a filesystem),
    created 0600 and exclusively, then renamed over the target."""
    fd, tmp = tempfile.mkstemp(prefix="." + os.path.basename(path) + ".", suffix=".tmp", dir=os.path.dirname(path))
    try:
        with os.fdopen(fd, "w") as fh:
            fh.write(text)
            fh.flush()
            os.fsync(fh.fileno())
        os.chmod(tmp, mode)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


# 1. The trip's agent key: one line, in the allowed alphabet, and nothing else.
raw = open(keyfile, "rb").read()
try:
    text = raw.decode("ascii")
except UnicodeDecodeError:
    fail("the agent key is not plain ASCII")
if text.endswith("\n"):
    text = text[:-1]
if "\n" in text or "\r" in text:
    fail("the agent key is not a single line")
if not KEY_RE.fullmatch(text):
    fail("the agent key is not 16-256 characters of [A-Za-z0-9._~+/=-]")
trip_key = text

# 2. The companion's token: the one its profile already holds, else a new one.
env_path = os.path.join(profile_dir, ".env")
if os.path.islink(env_path):
    fail("the profile's .env is a symlink")
token = None
env_text = ""
if os.path.exists(env_path):
    env_text = open(env_path, encoding="utf-8", errors="replace").read()
    for line in env_text.splitlines():
        if line.startswith("TRIP_MCP_TOKEN="):
            token = line.split("=", 1)[1].strip().strip("\"'")
            break
if token is not None and not KEY_RE.fullmatch(token):
    fail("TRIP_MCP_TOKEN in the profile's .env is malformed; remove that line to have a new token made")
if token is None:
    token = secrets.token_hex(32)
    lead = "\n" if env_text and not env_text.endswith("\n") else ""
    fd = os.open(env_path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
    with os.fdopen(fd, "a") as fh:
        fh.write(f"{lead}TRIP_MCP_TOKEN={token}\n")
    os.chmod(env_path, 0o600)

# 3. The route file: only the hash of the token, mode 0600, replaced atomically.
if os.path.islink(routes_dir) or not os.path.isdir(routes_dir):
    fail("the routes directory is not a real directory")
route = {
    "schema_version": 1,
    "trip": slug,
    "api_base_url": api_base,
    "trip_api_key": trip_key,
    "token_sha256": hashlib.sha256(token.encode()).hexdigest(),
}
atomic_write(os.path.join(routes_dir, slug + ".json"), json.dumps(route) + "\n", 0o600)

# 4. The profile's trip-mcp entry, replacing any earlier one and touching nothing
# else. The header holds the NAME of the token, which Hermes reads from the
# profile's .env; the token itself is not written here.
cfg_path = os.path.join(profile_dir, "config.yaml")
if os.path.islink(cfg_path):
    fail("the profile's config.yaml is a symlink")
try:
    cfg = yaml.safe_load(open(cfg_path)) or {}
    mode = os.stat(cfg_path).st_mode & 0o777
except FileNotFoundError:
    cfg, mode = {}, 0o600
if not isinstance(cfg, dict):
    fail("the profile's config.yaml is not a mapping")
servers = cfg.get("mcp_servers")
if servers is None:
    servers = {}
if not isinstance(servers, dict):
    fail("mcp_servers in the profile's config.yaml is not a mapping")
servers["trip-mcp"] = {
    "transport": "sse",
    "url": bridge_url + "/sse",
    "headers": {"X-API-Key": "${TRIP_MCP_TOKEN}"},
}
cfg["mcp_servers"] = servers
atomic_write(cfg_path, yaml.safe_dump(cfg, sort_keys=False, allow_unicode=True), mode)
PYWIRE
}

# What every successful wiring ends with, per trip or shared: the provenance
# record and the WIRED line the worker parses.
#
# WHICH CHECKOUT BUILT THIS COMPANION. The forced command in authorized_keys
# decides that, and on 2026-09-20 it named a feature branch 12 commits behind —
# so a run reported on two branches at once and nothing anywhere said so. Printed
# on the WIRED line because that is what the worker already reads, and written
# beside the trip because a log line ages out.
# The provenance record is the evidence the backfill trusts to mark a profile as
# this system's, so it is written only for a profile that already carries the
# marker (a fresh install writes the marker first). A bridge request naming
# somebody's own, unmarked profile must not be able to mint that evidence.
finish_wired() {
  if [ -f "$HOME/.hermes/profiles/$PROFILE_NAME/$GATEWAY_MARKER" ] \
       && [ ! -L "$HOME/.hermes/profiles/$PROFILE_NAME/$GATEWAY_MARKER" ] \
       && [ ! -L "$HOME/.hermes/profiles/$PROFILE_NAME" ] && ! gateway_denied "$PROFILE_NAME"; then
    companion_provenance "$TRIP_DIR" "$PROFILE_NAME"
  else
    printf 'companion-install-host: provenance not recorded: %s carries no provenance marker\n' "$PROFILE_NAME" >&2
  fi
  printf 'WIRED %s %s\n' "$PROFILE_NAME" "$(repo_commit)"
  exit 0
}

# Wire one companion to the shared bridge (read_trip_wiring has already run).
# Order: ask whether the bridge is up BEFORE writing anything; write the route and
# the profile entry; wait until the bridge has picked the route up BEFORE the
# gateway is started (a gateway refused three times parks its trip-mcp for life,
# and the bridge rescans only once a second); restart the gateway; wait for it to
# register the tools; then ask the bridge, with the trip's own token, whether it
# can reach the trip.
wire_shared_bridge() {
  local py api profile_dir limit waited=0
  api="http://$SITE_IP:$SITE_PORT"
  profile_dir="$HOME/.hermes/profiles/$PROFILE_NAME"
  py="$(find_yaml_python)" || die "no python with PyYAML to write $PROFILE_NAME's trip-mcp entry"
  shared_bridge_ready || die "the shared bridge is not answering /ready at $SHARED_URL; nothing was written"
  shared_trip_key_file
  write_shared_wire_script
  "$py" -I "$WORK/shared_wire.py" "$SHARED_ROUTES_DIR" "$TRIP_SLUG" "$api" "$WORK/trip-key" "$profile_dir" "$SHARED_URL" \
    || die "could not write the shared-bridge route and profile entry for $TRIP_SLUG"
  rm -f "$WORK/trip-key"

  limit="${KINERARY_SHARED_BRIDGE_ROUTE_WAIT_SECONDS:-10}"
  case "$limit" in ''|*[!0-9]*) limit=10 ;; esac
  while :; do
    shared_bridge_health && break
    [ "$BRIDGE_HEALTH_CODE" = BRIDGE_401 ] || break   # any other answer means the bridge knows the token
    [ "$waited" -lt "$limit" ] || die "the shared bridge does not accept the route written for $TRIP_SLUG after ${limit}s: is it reading the directory KINERARY_SHARED_BRIDGE_ROUTES_DIR names?"
    sleep 1
    waited=$((waited + 1))
  done

  GATEWAY_LOG="$HOME/.hermes/profiles/$PROFILE_NAME/logs/agent.log"
  LOG_FROM=$(( $(wc -l < "$GATEWAY_LOG" 2>/dev/null || echo 0) + 1 ))
  start_gateway "$PROFILE_NAME"
  if gateway_registered_trip_mcp "$PROFILE_NAME" "$LOG_FROM"; then
    # BOTH HOPS, as for a per-trip bridge: the agent can see the tools; now prove
    # the tools can see the trip.
    if ! shared_bridge_health; then
      printf 'companion-install-host: the shared trip-mcp bridge cannot reach %s — /health said: %s\n' \
        "$TRIP_SLUG" "$BRIDGE_HEALTH" >&2
      die "trip-mcp (shared bridge) wired for $TRIP_SLUG but it cannot reach the trip site"
    fi
    # The other direction is not this host's to wire: booking extraction and enrichment go FROM the trip's
    # container TO the bridge (the site's HERMES_URL), and this host has no access to the container. The
    # worker writes that address into a new trip's .env and checks it from inside the container.
    printf 'companion-install-host: shared mode wires the companion side only; the trip site calls the bridge itself (HERMES_URL, for booking extraction and enrichment), which the worker wires and checks from inside the trip container, not this host\n' >&2
    finish_wired
  fi
  printf 'companion-install-host: %s gateway registered no trip-mcp tools after restart\n' "$PROFILE_NAME" >&2
  tail -5 "$GATEWAY_LOG" >&2 2>/dev/null || true
  die "trip-mcp wired for $TRIP_SLUG but $PROFILE_NAME's gateway did not register its tools"
}

# ── The trip-mcp bridge, wired on THIS host ──────────────────────────────────
#
# The bridge is `node mcp.js` plus a `hermes mcp add` into the companion's
# profile, so it can only be set up where node and Hermes are — here. The
# worker used to run setup-mcp.sh inside its own container, which has neither:
# "env: can't execute 'node'", every provision, found by the first automated
# full cycle (2026-09-11). Every companion shipped blind unless someone started
# its bridge by hand.
#
# The request names a slug and a profile. The site's address, the container
# and the port come from this host's own topology.yaml for that slug, and the
# profile must already be one this key installed.
#
# Shared by the bridge request and the bridge probe, so the two kinds cannot
# drift in what they accept or where they look. Sets TRIP_DIR, VMID, SITE_IP,
# SITE_PORT, MCP_PORT; dies (exit 2) on anything it cannot vouch for.
read_trip_wiring() {
  DEPLOY_ROOT="${KINERARY_DEPLOY_ROOT:-$HOME/kinerary-deploy}"
  TRIP_DIR="$DEPLOY_ROOT/trips/$TRIP_SLUG"
  [ -f "$TRIP_DIR/topology.yaml" ] || die "no topology for $TRIP_SLUG on this host"
  [ -d "$HOME/.hermes/profiles/$PROFILE_NAME" ] || die "no companion profile $PROFILE_NAME on this host"
  local py
  py="$(find_yaml_python)" || die "no python with PyYAML to read the topology"
  # Into a file, not "$( ... <<HEREDOC )": macOS /bin/bash 3.2 — which is what
  # sshd runs a forced command with — mis-parses quotes inside a here-document
  # inside a command substitution, and one apostrophe in a comment made this
  # whole script unparseable.
  # Whether this host runs the SHARED bridge is its own decision (the two
  # KINERARY_SHARED_BRIDGE_* variables), taken before anything of the request is
  # trusted, and called here at top level, not in a command substitution, so a
  # bad value dies the script instead of a subshell.
  local mode=per_trip
  if shared_bridge_on; then mode=shared; fi
  "$py" -I - "$TRIP_DIR/topology.yaml" "$TRIP_SLUG" "$mode" > "$WORK/wiring" <<'PYTOPO' || die "could not read $TRIP_SLUG's topology"
import re, sys, yaml
topo = yaml.safe_load(open(sys.argv[1])) or {}
slug = sys.argv[2]
shared = sys.argv[3] == "shared"
placement = topo.get("placement") or "lxc"
if placement not in ("lxc", "vm-container"):
    print(f"topology for {slug} records a placement this script does not know", file=sys.stderr); raise SystemExit(2)
if placement == "vm-container":
    # A site that is one Docker container on the control-plane host (docs/specs/sprint-9/
    # x-trip-vm-container-placement.md): no proxmox section, so no vmid and no per-trip bridge port. It exists
    # only on the shared bridge. The site's address is the container section's, under the same ASCII validation
    # below, and the name rule is the one the worker writes (compute.py: `trip-<slug>`, not cut at 63).
    if not shared:
        print(f"{slug} is a vm-container trip: it is served by the shared trip-mcp bridge only, and this host has "
              "shared mode off (KINERARY_SHARED_BRIDGE_ROUTES_DIR and KINERARY_SHARED_BRIDGE_URL)", file=sys.stderr)
        raise SystemExit(2)
    container = topo.get("container") or {}
    if not isinstance(container, dict) or topo.get("name") != slug or container.get("name") != f"trip-{slug}":
        print(f"topology does not describe {slug}", file=sys.stderr); raise SystemExit(2)
    lxc = container
else:
    lxc = ((topo.get("proxmox") or {}).get("lxc") or {})
    if topo.get("name") != slug or lxc.get("name") != f"trip-{slug}":
        print(f"topology does not describe {slug}", file=sys.stderr); raise SystemExit(2)
vmid = str((topo.get("proxmox") or {}).get("vmid") or "")
ipv4 = str(lxc.get("ipv4") or "")
fport = str((topo.get("npm") or {}).get("forward_port") or "")
if shared:
    # A wildcard-routed trip has no npm section: the site port is the LXC's own,
    # with the npm one as the fallback for a topology written before that.
    fport = str(lxc.get("forward_port") or "") or fport
# EVERY VALUE IS CHECKED AGAINST AN ASCII PATTERN before it is printed. These
# travel tab-separated, and the fourth field is the port the bridge's KEY is
# sent to: an address carrying a tab once shifted the fields so the trip
# site's own port became the "MCP port". `isdigit()`/`int()` are not enough
# either — both accept non-ASCII digits. `[0-9]` is ASCII only; fullmatch,
# because `$` would allow a trailing newline. The values are never echoed.
OCTET = r"(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])"
ok = (
    re.fullmatch(rf"{OCTET}(\.{OCTET}){{3}}(/[0-9]{{1,2}})?", ipv4) is not None
    and re.fullmatch(r"[0-9]{1,5}", fport) is not None and 1 <= int(fport) <= 65535
)
if shared:
    # No bridge port is derived: one process serves every trip, so the
    # 3000 + vmid window (and the vmid it needs) does not apply.
    if not ok:
        print(f"topology for {slug} lacks a usable ip/port", file=sys.stderr); raise SystemExit(2)
    print(f"\t{ipv4.split('/')[0]}\t{fport}\t")
    raise SystemExit(0)
ok = (
    ok
    and re.fullmatch(r"[0-9]{1,4}", vmid) is not None
    # The port rule is mcp_bridge.mcp_port_for_vmid's: 3000 + vmid, inside
    # 3100-3999, clear of the hand-provisioned bridges below 3100.
    and 3100 <= 3000 + int(vmid) <= 3999
)
if not ok:
    print(f"topology for {slug} lacks a usable vmid/ip/port", file=sys.stderr); raise SystemExit(2)
print(f"{vmid}\t{ipv4.split('/')[0]}\t{fport}\t{3000 + int(vmid)}")
PYTOPO
  local wiring
  wiring="$(cat "$WORK/wiring")"
  VMID="$(printf '%s' "$wiring" | cut -f1)"; SITE_IP="$(printf '%s' "$wiring" | cut -f2)"
  SITE_PORT="$(printf '%s' "$wiring" | cut -f3)"; MCP_PORT="$(printf '%s' "$wiring" | cut -f4)"
  # Belt and braces on the one value the key follows: exactly four ASCII
  # digits, spelled out rather than [0-9], which some locales widen. Not asked
  # of the shared bridge, which has no per-trip port (MCP_PORT is empty there).
  if [ "$mode" = per_trip ]; then
    case "$MCP_PORT" in
      [0123456789][0123456789][0123456789][0123456789]) ;;
      *) die "topology for $TRIP_SLUG gave no usable bridge port" ;;
    esac
  fi
}

# ── The bridge probe: is an already-wired bridge still reaching its trip? ─────
#
# Issue #119. /health used to be asked exactly once, at install, and a bridge
# whose key was replaced afterwards — or whose host lost its route to the trip —
# then failed every call for good while its companion answered politely that it
# could not read the plan. The provisioner worker asks this on its idle poll
# loop and records the answer as the trip's reachability.
#
# READ-ONLY, deliberately. It runs no setup-mcp.sh, restarts no bridge and no
# gateway, writes nothing outside its own temp dir: repair is an operator's
# decision (hard rule 2), and
# an automatic re-wire would re-read whatever key is on disk, which is exactly
# the thing that may be wrong. The key is read here, beside the trip, and sent
# to the bridge on curl's stdin; it is never printed, and the worker never
# sees it. Stdout is EXACTLY one line, `HEALTH ok` or `HEALTH fail <code>`
# (codes: bridge_health_code). A refusal is exit 2 with no HEALTH line, so the
# worker can tell "the bridge failed" from "the question could not be asked".
# ── Gateway action: start or stop ONE companion's gateway ────────────────────
#
# Issue #349. The control plane's reconciler asks; this host decides whether it
# may. It answers EXACTLY one line, `ACTION <name> <start|stop> <ok|refused|failed>`,
# with the reason on stderr (prefixed, bounded): `refused` is a rule, `failed` is
# the host trying and not getting there, and neither is ever dressed as `ok`.
#
# What this host refuses, whatever it is asked:
#   - any profile on the deny list, and any profile without the provenance marker
#     (a profile this system did not install may belong to somebody's own bot);
#   - to stop the interviewer (`trip-intake`): it is always up;
#   - anything on a Mac. A Mac runs one launchd agent per profile, and launchd
#     (KeepAlive) is that platform's supervisor: this verb must not become a
#     second starter. The Mac stays observe-only.
#
# It never restarts. A start of a gateway that is already up is `ok`, a stop of
# one that is down is `ok`, and either way nothing is touched: the old install
# path's stop-then-start is exactly the double-starter this work removes.
#
# Waits are bounded and the bound is this host's own (KINERARY_GATEWAY_WAIT_SECONDS,
# default 45), never the request's.
gateway_note() { printf 'companion-install-host: %s\n' "$1" >&2; }
gateway_result() {  # name verb outcome reason
  gateway_note "$1 $2: $3 ($4)"
  printf 'ACTION %s %s %s\n' "$1" "$2" "$3"
}
run_bounded() {  # seconds command... — returns 124 when it had to be killed
  local limit="$1" pid waited=0
  shift
  "$@" >/dev/null 2>&1 </dev/null &
  pid=$!
  while kill -0 "$pid" 2>/dev/null; do
    if [ "$waited" -ge "$limit" ]; then
      kill "$pid" 2>/dev/null || true
      wait "$pid" 2>/dev/null || true
      return 124
    fi
    sleep 1
    waited=$((waited + 1))
  done
  wait "$pid"
}
gateway_count() {
  /usr/bin/python3 "$WORK/gateway_probe.py" count "$1" || die "could not read the gateway state of $1"
}
# Wait (bounded) for the gateway count to satisfy `want`: up or down.
gateway_wait_for() {  # name up|down
  local name="$1" want="$2" waited=0 limit="${KINERARY_GATEWAY_WAIT_SECONDS:-45}" n
  case "$limit" in ''|*[!0-9]*) limit=45 ;; esac
  while :; do
    n="$(gateway_count "$name")"
    if [ "$want" = up ] && [ "$n" -ge 1 ]; then return 0; fi
    if [ "$want" = down ] && [ "$n" -eq 0 ]; then return 0; fi
    [ "$waited" -ge "$limit" ] && return 1
    sleep 1
    waited=$((waited + 1))
  done
}

# Q8: a gateway started before its trip-mcp bridge is up parks the bridge after
# three failed connects and stays toolless for the life of the process, so a DEAD
# bridge is brought back first. Only the trip's own bridge, only for a trip that
# has one configured, and only when it is not answering at all (or predates
# /health); a bridge that answers but cannot reach the trip is the probe's to
# report, not a reason to withhold the companion. Returns 1 if it could not be
# brought back: starting the gateway would only repeat the silent failure.
revive_bridge_before_start() {  # slug
  local slug="$1" root="${KINERARY_DEPLOY_ROOT:-$HOME/kinerary-deploy}" shared=0
  [ -n "$slug" ] || return 0
  # Shared mode (AC-B2.5): there is no per-trip bridge to bring back, so this
  # starts and restarts NOTHING. A trip "has a bridge" when it has a route file in
  # the shared bridge's directory; one without just starts, as a per-trip trip with
  # no mcp/.env does.
  if shared_bridge_on; then
    shared=1
    [ -f "$root/trips/$slug/topology.yaml" ] && [ -f "$SHARED_ROUTES_DIR/$slug.json" ] || return 0
  else
    [ -f "$root/trips/$slug/topology.yaml" ] && [ -f "$root/trips/$slug/mcp/.env" ] || return 0
  fi
  # The slug came from the caller: it must be THIS profile's trip before anything
  # of that trip is touched. The provenance record the bridge wiring writes names
  # the profile; a trip that does not, or is reached through a symlink, is refused.
  if [ -L "$root/trips/$slug" ] || [ -L "$root/trips/$slug/companion-provenance.json" ] \
       || ! grep -Fq "\"profile\":\"$PROFILE_NAME\"" "$root/trips/$slug/companion-provenance.json" 2>/dev/null; then
    gateway_note "trip $slug has no provenance record naming $PROFILE_NAME"
    return 2
  fi
  if [ "$shared" -eq 1 ]; then
    # A gateway started while the shared bridge is down is refused three times and
    # parks its trip-mcp for the life of the process, so the start waits on the
    # bridge rather than racing it. Whether it can reach this trip is the probe's
    # to report, exactly as for a per-trip bridge that answers.
    shared_bridge_ready && return 0
    gateway_note "the shared bridge is not answering /ready; not starting $PROFILE_NAME's gateway without it"
    return 1
  fi
  TRIP_SLUG="$slug"
  read_trip_wiring
  bridge_reaches_trip "$MCP_PORT" "$TRIP_DIR" && return 0
  case "$BRIDGE_HEALTH_CODE" in
    none|NO_HEALTH_ROUTE) ;;
    *) gateway_note "trip-mcp for $slug answers but cannot reach its trip ($BRIDGE_HEALTH_CODE); starting the gateway anyway"
       return 0 ;;
  esac
  [ -x "$DEPLOY_ROOT/setup-mcp.sh" ] || { gateway_note "no setup-mcp.sh to restart the bridge for $slug"; return 1; }
  gateway_note "trip-mcp for $slug is not answering; restarting it before the gateway"
  if ! REPO_ROOT="$REPO_ROOT" KINERARY_DEPLOY_ROOT="$DEPLOY_ROOT" "$DEPLOY_ROOT/setup-mcp.sh" \
         --restart-only --trip-dir "$TRIP_DIR" < /dev/null > "$WORK/restart-mcp.log" 2>&1; then
    tail -5 "$WORK/restart-mcp.log" >&2
    return 1
  fi
  bridge_reaches_trip "$MCP_PORT" "$TRIP_DIR" && return 0
  case "$BRIDGE_HEALTH_CODE" in
    none|NO_HEALTH_ROUTE) return 1 ;;
  esac
  return 0
}

if [ "$REQUEST_KIND" = "companion_gateway_action" ]; then
  write_gateway_probe
  verb="$GATEWAY_ACTION"
  name="$PROFILE_NAME"
  home="$HOME/.hermes/profiles/$name"
  if [ "$(uname -s)" = Darwin ]; then
    gateway_result "$name" "$verb" refused "this platform runs launchd agents and is observe-only"; exit 0
  fi
  if gateway_denied "$name"; then
    gateway_result "$name" "$verb" refused "not a profile this system manages"; exit 0
  fi
  if [ "$verb" = stop ] && [ "$name" = trip-intake ]; then
    gateway_result "$name" "$verb" refused "the interviewer is never stopped"; exit 0
  fi
  [ -L "$home" ] && { gateway_result "$name" "$verb" refused "its profile directory is a symlink"; exit 0; }
  [ -d "$home" ] || { gateway_result "$name" "$verb" refused "no such profile on this host"; exit 0; }
  if [ -L "$home/$GATEWAY_MARKER" ] || [ ! -f "$home/$GATEWAY_MARKER" ]; then
    gateway_result "$name" "$verb" refused "no provenance marker; run the backfill for it"; exit 0
  fi
  limit="${KINERARY_GATEWAY_WAIT_SECONDS:-45}"
  case "$limit" in ''|*[!0-9]*) limit=45 ;; esac
  now_running="$(gateway_count "$name")"
  if [ "$verb" = start ]; then
    if [ "$now_running" -ge 1 ]; then gateway_result "$name" start ok "already running"; exit 0; fi
    revive_bridge_before_start "$TRIP_SLUG" && bridge_status=0 || bridge_status=$?
    if [ "$bridge_status" -eq 2 ]; then
      gateway_result "$name" start refused "that trip's provenance record does not name this profile"; exit 0
    elif [ "$bridge_status" -ne 0 ]; then
      if shared_bridge_on; then
        gateway_result "$name" start failed "the shared trip-mcp bridge is down"; exit 0
      fi
      gateway_result "$name" start failed "its trip-mcp bridge is down and could not be restarted"; exit 0
    fi
    run_bounded "$limit" hermes -p "$name" gateway start || true
    if gateway_wait_for "$name" up; then gateway_result "$name" start ok "gateway is running"
    else gateway_result "$name" start failed "no gateway appeared within ${limit}s"; fi
  else
    # ALWAYS a real `hermes gateway stop`, even when the process table shows
    # nothing: it is idempotent, it also writes Hermes's own desired state (so a
    # boot does not bring the gateway back), and if this host mis-reads a
    # gateway's command line a running one is still stopped instead of being
    # reported "already stopped". It never restarts anything.
    run_bounded "$limit" hermes -p "$name" gateway stop || true
    if gateway_wait_for "$name" down; then gateway_result "$name" stop ok "gateway is stopped"
    else gateway_result "$name" stop failed "the gateway was still running after ${limit}s"; fi
  fi
  exit 0
fi

if [ "$REQUEST_KIND" = "trip_mcp_bridge_probe" ]; then
  read_trip_wiring
  if shared_bridge_on; then
    # Asked of the shared bridge with THIS trip's token, still one line. It never
    # asks /ready (that is the process, not the trip) and never needs the agent key.
    if shared_bridge_health; then
      printf 'HEALTH ok\n'
    else
      printf 'HEALTH fail %s\n' "${BRIDGE_HEALTH_CODE:-UNRECOGNIZED}"
    fi
    exit 0
  fi
  if bridge_reaches_trip "$MCP_PORT" "$TRIP_DIR"; then
    printf 'HEALTH ok\n'
  else
    printf 'HEALTH fail %s\n' "${BRIDGE_HEALTH_CODE:-UNRECOGNIZED}"
  fi
  exit 0
fi

if [ "$REQUEST_KIND" = "trip_mcp_bridge_request" ]; then
  read_trip_wiring
  if shared_bridge_on; then
    wire_shared_bridge
  fi
  [ -x "$DEPLOY_ROOT/setup-mcp.sh" ] || die "no setup-mcp.sh in $DEPLOY_ROOT"
  # REPO_ROOT: the bridge runs this checkout's mcp.js, the same checkout whose
  # templates rendered the companion. stdin from /dev/null so the backgrounded
  # bridge does not hold this SSH session open after the script returns.
  # Where the gateway's log stands BEFORE the restart, so the check below reads
  # this connection attempt rather than an older one.
  GATEWAY_LOG="$HOME/.hermes/profiles/$PROFILE_NAME/logs/agent.log"
  LOG_FROM=$(( $(wc -l < "$GATEWAY_LOG" 2>/dev/null || echo 0) + 1 ))

  if REPO_ROOT="$REPO_ROOT" "$DEPLOY_ROOT/setup-mcp.sh" "$PROFILE_NAME" "http://$SITE_IP:$SITE_PORT" \
       --vmid "$VMID" --trip-dir "$TRIP_DIR" --port "$MCP_PORT" < /dev/null > "$WORK/setup-mcp.log" 2>&1; then
    # RESTART, because the gateway is already running by now and read its
    # config before this entry existed.
    #
    # The provisioner installs the companion (which starts its gateway) and
    # THEN wires the bridge, so the gateway's first trip-mcp attempt is always
    # too early: either the entry is absent, or it is there without the
    # `transport: sse` that setup-mcp.sh patches in afterwards. On the wrong
    # transport mcp_tool POSTs to the URL, mcp.js serves SSE only (GET /sse +
    # POST /messages), the POST 404s, and after three of those the server is
    # PARKED for the life of the process.
    #
    # Live on 2026-09-12, `japan2026`: POST /sse 404 ×3 at 14:11:23-30 →
    # parked; the very next handshake at 14:11:32, made by setup-mcp.sh's own
    # `hermes mcp test`, succeeded. The test passing is exactly why nobody
    # noticed — the bridge was fine, the gateway just never reconnected. The
    # family's companion answered questions about their trip with no trip
    # tools at all, and tried to shell out to reach them.
    start_gateway "$PROFILE_NAME"
    if gateway_registered_trip_mcp "$PROFILE_NAME" "$LOG_FROM"; then
      # BOTH HOPS, before anyone is handed a companion. The agent can see the
      # tools; now prove the tools can see the trip. Same stance as the check
      # above — a failure here is reported as a failure, not as a WIRED with an
      # asterisk, because a companion that cannot read its own trip is the one
      # state that looks healthy from every other angle.
      if ! bridge_reaches_trip "$MCP_PORT" "$TRIP_DIR"; then
        printf 'companion-install-host: trip-mcp on :%s cannot reach %s — /health said: %s\n' \
          "$MCP_PORT" "$TRIP_SLUG" "$BRIDGE_HEALTH" >&2
        die "trip-mcp wired for $TRIP_SLUG but it cannot reach the trip site"
      fi
      # Provenance record and the WIRED line: finish_wired (above), shared with
      # the shared-bridge path so the two cannot drift.
      finish_wired
    fi
    # Wired but not reachable BY THE AGENT, which is the only sense that
    # matters. Reported as a failure rather than a WIRED with an asterisk: the
    # provisioner treats a bridge failure as non-fatal and logs it, so the trip
    # still finishes — with the one fact that would otherwise be invisible.
    printf 'companion-install-host: %s gateway registered no trip-mcp tools after restart\n' "$PROFILE_NAME" >&2
    tail -5 "$GATEWAY_LOG" >&2 2>/dev/null || true
    die "trip-mcp wired for $TRIP_SLUG but $PROFILE_NAME's gateway did not register its tools"
  fi
  tail -20 "$WORK/setup-mcp.log" >&2
  die "setup-mcp.sh failed for $TRIP_SLUG"
fi

# ── Re-render an existing companion from a release (#568 slice R2) ─────────────
#
# `render_profile.py` refuses an existing profile and the install path below
# answers ALREADY_PRESENT and leaves SOUL.md as it was, so until now a companion
# could never follow its trip to a newer release: the site and the bridge moved
# and its instructions did not. This brings the files a RENDER OWNS (SOUL.md,
# profile.yaml, INSTALL.md, config.overlay.yaml, references/, skills/) to a fresh
# render of the release's templates for this trip, in place, and nothing else:
# conversation history (state.db), memory, sessions, logs, the relay identity in
# .env and the profile's own config.yaml are not read or written, except that the
# overlay is merged into config.yaml exactly as an install merges it (the profile's
# own settings win).
#
#   check   READ-ONLY. RERENDER <name> clean|edited|unknown_provenance
#   apply   RERENDER <name> applied|unchanged, or the same two refusals with nothing written
#
# A profile somebody edited in place, or one installed before what was rendered
# was recorded (so there is nothing to tell an edit from the original), is
# REFUSED and reported, never overwritten (spec Decision 2). `allow_edited` is
# the plan's explicit permission to overwrite it, and the edited files are copied
# to $HOME/.hermes/profile-backups/<name>/<stamp>/ first (capture before deploy).
#
# What this refuses, whatever it is asked: a profile on the deny list, one that
# is a symlink, one this system did not install (no provenance marker; the backfill
# marks the ones it can prove), and any request when the release's tree is not a
# real directory this user owns holding the release's render_profile.py. The tree
# is the caller's environment, never the request's: see the header of the
# validation block.
#
# It does NOT start, stop or restart the gateway and it enrols nothing: the caller
# clears the saved prompts and restarts the gateway afterwards
# (scripts/companion-refresh-prompts.sh), which is what makes a running
# conversation follow the new SOUL.
rerender_profile() {
  local name="$PROFILE_NAME" home="$HOME/.hermes/profiles/$PROFILE_NAME" tree="${KINERARY_RELEASE_TREE:-}"
  local render flags out code status
  [ -n "$tree" ] || die "a re-render renders from a release: KINERARY_RELEASE_TREE is not set (only a rollout on this host sets it)"
  case "$tree" in /*) ;; *) die "KINERARY_RELEASE_TREE is not an absolute path" ;; esac
  render="$tree/profile-templates/familytrip-companion/render_profile.py"
  [ -d "$tree" ] && [ ! -L "$tree" ] && [ -O "$tree" ] || die "KINERARY_RELEASE_TREE is not a real directory this user owns"
  [ -f "$render" ] && [ ! -L "$render" ] && [ -O "$render" ] || die "the release carries no render_profile.py (a release built before the companion templates were part of it cannot re-render a companion)"
  if gateway_denied "$name"; then die "$name is not a profile this system manages"; fi
  [ ! -L "$home" ] || die "$name: its profile directory is a symlink"
  [ -d "$home" ] || die "no companion profile $name on this host"
  if [ -L "$home/$GATEWAY_MARKER" ] || [ ! -f "$home/$GATEWAY_MARKER" ]; then
    die "$name carries no provenance marker: this system did not install it (run the backfill for it)"
  fi

  flags=(--reinstall-profile "$name" --release-id "$RERENDER_RELEASE_ID" --release-commit "$RERENDER_RELEASE_COMMIT")
  if [ "$GATEWAY_ACTION" = check ]; then flags+=(--check); fi
  # An apply always has a place to copy aside what it replaces or deletes (the newest three backups per profile are kept).
  if [ "$GATEWAY_ACTION" = apply ]; then flags+=(--backup-root "$HOME/.hermes/profile-backups"); fi
  if [ "$RERENDER_ALLOW" = 1 ] && [ "$GATEWAY_ACTION" = apply ]; then flags+=(--allow-edited); fi
  out="$WORK/rerender.out"
  code=0
  /usr/bin/python3 -I "$render" --input "$WORK/rerender-handoff.json" --output "$WORK/rerender-bundle" "${flags[@]}" \
    > "$out" 2> "$WORK/rerender.err" || code=$?
  if [ "$code" -ne 0 ] && [ "$code" -ne 3 ]; then
    # The release's own renderer said no. The usual cause is the handoff's SHAPE: this host builds it with the
    # control plane's current builder, and a release older than that shape refuses a key it does not know (or lacks one it
    # requires). Name that, with the renderer's own one-line reason, rather than a bare exit code.
    reason="$(grep -m1 '^ERROR:' "$WORK/rerender.err" | tr -c '[:print:]' '?' | cut -c1-240)"
    tail -5 "$WORK/rerender.err" | tr -c '[:print:]\n' '?' >&2
    die "the release's render_profile.py refused this trip's handoff for $name (exit $code): ${reason:-no reason given}. A release older than the handoff shape the control plane builds now cannot render it; roll the companion forward to a later release, or leave the companion step out"
  fi
  # The verdict is JSON written by the release's render_profile.py, i.e. by code that came from a
  # release but is still another program's output: read through a closed set, one word out.
  status="$(/usr/bin/python3 - "$out" <<'PYVERDICT'
import json, re, sys
try:
    v = json.loads(open(sys.argv[1]).read().strip().splitlines()[-1])
except Exception:
    print("invalid"); raise SystemExit(0)
status = v.get("status") if isinstance(v, dict) else None
print(status if status in ("clean", "edited", "unknown_provenance", "applied", "unchanged") else "invalid")
if isinstance(v, dict):
    names = [n for n in (v.get("edited") or []) if isinstance(n, str) and re.fullmatch(r"[A-Za-z0-9._/-]{1,200}", n)][:20]
    if names:
        print("edited: " + ", ".join(names), file=sys.stderr)
    backup = v.get("backup")
    if isinstance(backup, str) and re.fullmatch(r"[A-Za-z0-9._/ -]{1,300}", backup):
        print("the edited files were copied to " + backup, file=sys.stderr)
PYVERDICT
  )" || status=invalid
  [ "$status" != invalid ] || die "$name: the release's render_profile.py gave no verdict this host recognises"
  case "$status" in
    edited) printf 'companion-install-host: %s was edited in place; nothing was overwritten\n' "$name" >&2 ;;
    unknown_provenance) printf 'companion-install-host: %s predates the record of what was rendered, so an edit cannot be told from the original; nothing was overwritten\n' "$name" >&2 ;;
  esac
  case "$status" in applied|unchanged)
    if [ "$GATEWAY_ACTION" = apply ] && [ "$status" = applied ]; then merge_overlay "$name"; fi
    # The rollout's companion step is this request and then the prompt refresh, which restarts the gateway. The
    # plugin has to be in place before that restart or a rollout never reaches a companion that predates it (#493).
    # Never on a refusal (nothing is written then) and never on `check` (it is read-only).
    if [ "$GATEWAY_ACTION" = apply ]; then enable_hermes_plugins "$name"; fi ;;
  esac
  flush_install_warnings
  printf 'RERENDER %s %s\n' "$name" "$status"
}

if [ "$REQUEST_KIND" = "companion_profile_rerender" ]; then
  gateway_denied none || true     # load (and validate) the protected list before anything else
  rerender_profile
  exit 0
fi

# The verdict of an install (INSTALLED or ALREADY_PRESENT), the last stdout line. WARN lines come first. A companion
# whose enrolment was refused with a relay configured (enroll_relay, case (b)) is not reported as installed: the last line
# is `RELAY_UNENROLLED <profile> <token>` and the exit is 3, which no other path of this script uses for an install
# (die is 2). The token is one of the closed set enroll_relay names, never free text.
RELAY_UNENROLLED_EXIT=3
finish_install() {  # VERB profile
  flush_install_warnings
  if [ -n "$RELAY_UNENROLLED_CODE" ]; then
    printf 'RELAY_UNENROLLED %s %s\n' "$2" "$RELAY_UNENROLLED_CODE"
    exit "$RELAY_UNENROLLED_EXIT"
  fi
  printf '%s %s\n' "$1" "$2"
}

if [ -d "$HOME/.hermes/profiles/$PROFILE_NAME" ]; then
  # Idempotent, and it repairs: a profile installed before the merge existed
  # is still missing its provider, and a retry should fix that rather than
  # report success and change nothing.
  merge_overlay "$PROFILE_NAME"
  enroll_relay "$PROFILE_NAME"
  # The plugin that makes `session_reset` mean something goes in BEFORE the restart below: this is the
  # refresh that brings an existing companion to it (#493, AC-2).
  enable_hermes_plugins "$PROFILE_NAME"
  # NOT marked here: a profile that was already present was not installed by
  # this run, and "this system installed it" is what the marker asserts. Only the
  # backfill, with provenance evidence, marks a profile from before the marker.
  snapshot_gateway_logs "$PROFILE_NAME"
  start_gateway "$PROFILE_NAME"
  check_ignored_config "$PROFILE_NAME"
  check_plugin_armed "$PROFILE_NAME"
  finish_install ALREADY_PRESENT "$PROFILE_NAME"
  exit 0
fi

/usr/bin/python3 -I "$RENDER" \
  --input "$HANDOFF" \
  --output "$WORK/rendered" \
  --install-profile "$PROFILE_NAME" >/dev/null

merge_overlay "$PROFILE_NAME"
enroll_relay "$PROFILE_NAME"
mark_managed "$PROFILE_NAME"
enable_hermes_plugins "$PROFILE_NAME"
snapshot_gateway_logs "$PROFILE_NAME"
start_gateway "$PROFILE_NAME"
check_ignored_config "$PROFILE_NAME"
check_plugin_armed "$PROFILE_NAME"

finish_install INSTALLED "$PROFILE_NAME"
